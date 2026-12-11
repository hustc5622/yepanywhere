/**
 * Antigravity CLI ACP provider (`agy acp`).
 *
 * Google's Antigravity CLI replaced Gemini CLI for personal Google accounts
 * (Free / Google AI Pro / Ultra). It ships a full ACP server: session/new,
 * session/load (history replay), session/resume, session/list,
 * session/close, session/cancel, `session/set_mode`
 * (default/accept-edits/auto/plan) and select config options for `model`
 * (family) and `thought_level` (low/medium/high/xhigh). Tool approvals use
 * `session/request_permission`; `ask_question` uses form elicitation.
 * Sending `session/prompt` during a running turn steers that turn.
 *
 * History is read from `~/.gemini/antigravity-cli` by AgySessionReader; this
 * provider only streams live turns. Editing a past prompt forks the
 * conversation natively first (agy-fork.ts) and continues in the fork.
 *
 * Protocol facts come from the installed CLI (references/antigravity/probe)
 * — agy is closed source, so never implement from memory.
 */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import type {
  ContentBlock,
  CreateElicitationRequest,
  CreateElicitationResponse,
  PromptResponse,
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
  SessionUpdate,
} from "@agentclientprotocol/sdk";
import type { BackgroundWorkItem, ModelInfo } from "@yep-anywhere/shared";
import { AcpCommandTracker } from "../../agent-commands/acp-commands.js";
import { readAgentCommandCache } from "../../agent-commands/command-cache.js";
import { getLogger } from "../../logging/logger.js";
import {
  type AgyTranscriptStep,
  agyTranscriptPath,
  readAgyRecentSystemMessages,
  readAgySystemAssignment,
  readAgyTranscriptStepsAfter,
  readAgyTranscriptTail,
  resolveAgyDataDir,
} from "../../sessions/agy-store.js";
import { listActiveAgySwarmBackgroundWorkSync } from "../../sessions/agy-swarm.js";
import {
  canonicalizeAgyToolName,
  cleanAgyToolOutput,
  normalizeAgyToolArguments,
  readAgyToolTiming,
  splitAgyToolCallTarget,
} from "../../sessions/agy-tools.js";
import { createAgySideConversation } from "../../side-conversations/agy.js";
import { SideConversationSession } from "../../side-conversations/session.js";
import { whichCommand } from "../cli-detection.js";
import { MessageQueue, getUserPromptProjection } from "../messageQueue.js";
import type {
  PermissionMode,
  QueuedUserMessage,
  SDKMessage,
  ToolApprovalResult,
  UserMessage,
} from "../types.js";
import { ACPClient } from "./acp/client.js";
import {
  AGY_AUTH_REQUIRED_MESSAGE,
  AGY_CLIENT_CAPABILITIES,
  agyNativeToolName,
  agyToolRawInput,
  agyToolResultText,
  applyAgyModel,
  isAgyAuthRequiredError as isAuthRequiredError,
  recordAgyToolNames,
  selectAgyConfigValues,
} from "./agy-acp-tools.js";
import {
  forkAgyConversation,
  forkAgyConversationOnServer,
  planAgyEditFork,
} from "./agy-fork.js";
import {
  closeAgyLanguageServerPool,
  getAgyLanguageServerPool,
  isAgyLocalConnectionError,
} from "./agy-ls-pool.js";
import {
  AGY_FALLBACK_MODELS,
  AGY_MODEL_CONFIG_ID,
  AGY_THOUGHT_CONFIG_ID,
  type AgyAccountIdentity,
  buildAgyModelCatalog,
  parseAgyModelsOutput,
  parseAgyUserStatusIdentity,
  parseAgyUserStatusModels,
} from "./agy-models.js";
import { getAgyUpstreamFailure, googleSplitProxyEnv } from "./agy-network.js";
import {
  type AgyLanguageServerLaunch,
  attachAgyClientLanguageServerFromLog,
  claimWarmAgyClient,
  cleanupAgyLanguageServerLaunch,
  getAgyClientLanguageServer,
  prepareAgyLanguageServerLaunch,
  waitForAgyMcpServersReady,
} from "./agy-prepare.js";
import {
  buildAgyElicitationContent,
  planAgyQuestionnaire,
} from "./agy-questions.js";
import type {
  AgentProvider,
  AgentSession,
  AuthStatus,
  ProviderName,
  StartSessionOptions,
} from "./types.js";

export {
  AGY_AUTH_REQUIRED_MESSAGE,
  agyToolResultText,
  recordAgyToolNames,
} from "./agy-acp-tools.js";

const execFileAsync = promisify(execFile);
const log = getLogger();

const MODEL_CATALOG_TTL_MS = 10 * 60_000;
const AUTH_OK_TTL_MS = 5 * 60_000;
const AUTH_MISSING_TTL_MS = 20_000;
const MODELS_TIMEOUT_MS = 30_000;

/**
 * agy answers "Authentication required" when it cannot refresh its token,
 * which also happens while the `YEP_AGY_PROXY` exit is down. Signing in
 * again would not help then, so say what actually failed.
 */
export function agyProxyUnavailableMessage(reason: string): string {
  return `Antigravity could not reach Google through YEP_AGY_PROXY (${reason}), so agy could not refresh its sign-in. The saved sign-in is likely still valid; check the proxy exit, then retry.`;
}

export type AgyModeId = "default" | "accept-edits" | "auto" | "plan";

/**
 * Map Yep's permission mode onto agy's execution mode. `auto` is not
 * available everywhere (business accounts, no terminal sandbox); callers
 * pass the advertised modes so we can fall back instead of failing.
 * `bypassPermissions` uses the most permissive native mode and lets Yep's
 * bypass policy answer whatever agy still asks.
 */
export function toAgyMode(
  mode: PermissionMode,
  available: readonly string[] | undefined,
): AgyModeId {
  const has = (id: AgyModeId) =>
    !available || available.length === 0 || available.includes(id);
  switch (mode) {
    case "acceptEdits":
      return "accept-edits";
    case "plan":
      return "plan";
    case "auto":
      return has("auto") ? "auto" : "default";
    case "bypassPermissions":
      return has("auto") ? "auto" : "accept-edits";
    default:
      return "default";
  }
}

/**
 * Inverse of {@link toAgyMode} for ACP `current_mode_update` and fallback
 * resolution, preserving `bypassPermissions` while agy stays in its backing
 * permissive mode (`auto` or `accept-edits`).
 */
export function fromAgyMode(
  modeId: string,
  currentMode: PermissionMode,
): PermissionMode {
  switch (modeId) {
    case "accept-edits":
      return currentMode === "bypassPermissions"
        ? "bypassPermissions"
        : "acceptEdits";
    case "auto":
      return currentMode === "bypassPermissions" ? "bypassPermissions" : "auto";
    case "plan":
      return "plan";
    case "default":
      return "default";
    default:
      return currentMode;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolUseMessage(
  sessionId: string,
  id: string,
  nativeName: string,
  rawInput: unknown,
  subagentId?: string,
): SDKMessage {
  return {
    type: "assistant",
    uuid: randomUUID(),
    session_id: sessionId,
    ...(subagentId
      ? { isSubagent: true, isSidechain: true, agentId: subagentId }
      : {}),
    message: {
      role: "assistant",
      content: [
        {
          type: "tool_use",
          id,
          name: canonicalizeAgyToolName(nativeName, rawInput),
          input: normalizeAgyToolArguments(nativeName, rawInput),
        },
      ],
    },
  } as SDKMessage;
}

function toolResultMessage(
  sessionId: string,
  id: string,
  update: { content?: unknown; rawOutput?: unknown },
  failed: boolean,
  startedAtMs?: number,
  subagentId?: string,
): SDKMessage {
  const raw = update.rawOutput;
  const timing = readAgyToolTiming(
    typeof raw === "string"
      ? raw
      : isRecord(raw) && typeof raw.output === "string"
        ? raw.output
        : undefined,
  );
  const durationMs =
    timing.durationMs ??
    (startedAtMs !== undefined
      ? Math.max(0, Date.now() - startedAtMs)
      : undefined);
  return {
    type: "user",
    uuid: randomUUID(),
    session_id: sessionId,
    ...(subagentId
      ? { isSubagent: true, isSidechain: true, agentId: subagentId }
      : {}),
    message: {
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: id,
          content: agyToolResultText(update),
          ...(failed ? { is_error: true } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
      ],
    },
  } as SDKMessage;
}

/**
 * Convert one non-text ACP update into SDK messages. `seen` remembers each
 * call's name and last input so in-flight status changes (pending approval
 * and back) do not re-emit an unchanged tool row.
 *
 * `agy acp` bridges child subagent / Swarm worker tool calls over the parent
 * session's update stream with `toolCallId = "<childConversationId>:<callId>"`.
 * Keep the raw composite id in `seen` / `names`, strip the prefix on the
 * emitted tool blocks so they match the child's persisted ids, and tag the
 * messages as subagent traffic so they never pollute the parent timeline.
 */
export function convertAgyUpdate(
  update: SessionUpdate,
  sessionId: string,
  seen: Map<string, { name: string; input: string }>,
  names?: ReadonlyMap<string, string>,
  startedAtMs?: number,
): SDKMessage[] {
  switch (update.sessionUpdate) {
    case "tool_call":
    case "tool_call_update": {
      const target = splitAgyToolCallTarget(update.toolCallId, sessionId);
      const previous = seen.get(update.toolCallId);
      const name =
        update.sessionUpdate === "tool_call" || !previous
          ? agyNativeToolName(update, names)
          : previous.name;
      const raw = agyToolRawInput(update);
      const messages: SDKMessage[] = [];
      const inputKey = raw === undefined ? "" : JSON.stringify(raw);
      if (!previous || (raw !== undefined && inputKey !== previous.input)) {
        seen.set(update.toolCallId, { name, input: inputKey });
        messages.push(
          toolUseMessage(
            sessionId,
            target.callId,
            name,
            raw,
            target.subagentId,
          ),
        );
      }
      if (update.status === "completed" || update.status === "failed") {
        messages.push(
          toolResultMessage(
            sessionId,
            target.callId,
            update,
            update.status === "failed",
            startedAtMs,
            target.subagentId,
          ),
        );
      }
      return messages;
    }
    default:
      // usage_update / session_info_update / available_commands_update /
      // current_mode_update / config_option_update are status metadata; the
      // persisted transcript remains the durable source.
      return [];
  }
}

function textMessage(
  sessionId: string,
  id: string | null,
  text: string,
): SDKMessage {
  return {
    type: "assistant",
    uuid: id ?? undefined,
    session_id: sessionId,
    message: { role: "assistant", content: text },
  } as SDKMessage;
}

function thinkingMessage(
  sessionId: string,
  id: string | null,
  thinking: string,
): SDKMessage {
  return {
    type: "assistant",
    uuid: id ?? undefined,
    session_id: sessionId,
    message: {
      role: "assistant",
      content: [{ type: "thinking", thinking }],
    },
  } as SDKMessage;
}

export interface AgyProviderConfig {
  /** Explicit agy binary path (auto-detected when omitted). */
  agyPath?: string;
  /** agy app data dir holding transcripts (default: `resolveAgyDataDir`). */
  dataDir?: string;
}

/**
 * Session updates that are conversation, not status metadata. Only these can
 * mean agy is working.
 */
const AGY_WORK_UPDATES = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
  "tool_call_update",
  "plan",
]);
/**
 * agy can resolve a prompt a few hundred ms before the turn's last text
 * chunks arrive. Text inside this window after a turn ends belongs to it.
 */
const AGY_STRAGGLER_GRACE_MS = 2_000;
/** An agent-initiated turn is over once the transcript yielded and ACP went quiet. */
const AGY_SETTLE_QUIET_MS = 1_500;
/**
 * Settle on a yielded transcript even if its step is not newer than the
 * baseline (the whole wake-up finished before Yep sampled it).
 */
const AGY_SETTLE_FALLBACK_QUIET_MS = 10_000;
/**
 * A background call this old without a completion is presumed lost; it no
 * longer keeps an idle process from being reclaimed.
 */
const AGY_BACKGROUND_WORK_MAX_AGE_MS = 6 * 60 * 60_000;
/**
 * agy native tools that can continue running in the background after a turn
 * returns `end_turn` and later wake the agent up. Synchronous tools whose
 * terminal ACP update was dropped must not keep `openCalls` non-empty.
 */
const AGY_BACKGROUND_CAPABLE_TOOLS = new Set([
  "run_command",
  "schedule",
  "invoke_subagent",
  "run_workflow",
  "swarm",
]);

function isAgyCancelledCallStatus(status: unknown): boolean {
  return status === "cancelled" || status === "canceled";
}

/**
 * Observe cancelled tool-call statuses directly on raw JSON-RPC frames:
 * `@agentclientprotocol/sdk` only permits `pending | in_progress | completed |
 * failed`, so a `"cancelled"` / `"canceled"` update is dropped before reaching
 * `sessionUpdate`. Keep `completed` and `failed` out of this hook so a
 * background task finishing inside `AGY_STRAGGLER_GRACE_MS` still sees its id
 * in `openCalls` when deciding whether to wake an agent-initiated turn.
 */
function recordAgyCancelledCalls(
  frame: Record<string, unknown>,
  openCalls: Map<string, number>,
  cancelledCalls: Set<string>,
): void {
  if (frame.method !== "session/update") return;
  const params = isRecord(frame.params) ? frame.params : undefined;
  const update = params && isRecord(params.update) ? params.update : undefined;
  if (!update) return;
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update"
  ) {
    return;
  }
  if (
    typeof update.toolCallId === "string" &&
    isAgyCancelledCallStatus(update.status)
  ) {
    cancelledCalls.add(update.toolCallId);
    openCalls.delete(update.toolCallId);
  }
}
/** Bound a wake-up whose end Yep never observed (agy hung or was killed). */
const AGY_SETTLE_MAX_QUIET_MS = 30 * 60_000;

function isAgyWorkUpdate(notification: SessionNotification): boolean {
  return AGY_WORK_UPDATES.has(notification.update.sessionUpdate);
}

function isAgyBridgedSubagentUpdate(
  notification: SessionNotification,
  parentSessionId: string | null,
): boolean {
  const update = notification.update;
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update"
  ) {
    return false;
  }
  return Boolean(
    splitAgyToolCallTarget(update.toolCallId, parentSessionId).subagentId,
  );
}

function isAgyTextUpdate(notification: SessionNotification): boolean {
  const kind = notification.update.sessionUpdate;
  return kind === "agent_message_chunk" || kind === "agent_thought_chunk";
}

interface PromptTracker {
  promise: Promise<PromptResponse>;
  done: boolean;
}

interface AgyBackgroundUnit {
  startedAt: number;
  kind: "command" | "workflow" | "schedule" | "subagent";
  label: string;
  detail?: string;
  nextRunAt?: string;
  recurring?: boolean;
  wakesSession?: boolean;
  syntheticId?: boolean;
  agentId?: string;
  /** Transcript step where this background unit was launched, once observed on disk. */
  createdStep?: number;
}

const AGY_BACKGROUND_WORK_MAX_ITEMS = 20;

function compactBackgroundText(
  value: unknown,
  maxLen: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const singleLine = value.replace(/\s+/gu, " ").trim();
  if (!singleLine) return undefined;
  return singleLine.length > maxLen
    ? `${singleLine.slice(0, maxLen - 1).trimEnd()}…`
    : singleLine;
}

function joinBackgroundDetails(
  parts: readonly (string | undefined)[],
  maxLen = 240,
): string | undefined {
  const unique: string[] = [];
  for (const part of parts) {
    const trimmed = part?.trim();
    if (!trimmed || unique.includes(trimmed)) continue;
    unique.push(trimmed);
  }
  if (unique.length === 0) return undefined;
  const joined = unique.join(" · ");
  return joined.length > maxLen
    ? `${joined.slice(0, maxLen - 1).trimEnd()}…`
    : joined;
}

function describeAgyBackgroundCall(
  id: string,
  nativeName: string,
  input: Record<string, unknown>,
  startedAt: number,
  explicitId?: string,
): BackgroundWorkItem {
  const startedAtIso = new Date(startedAt).toISOString();
  if (nativeName === "run_command") {
    const summary = compactBackgroundText(
      input.toolSummary ?? input.summary,
      80,
    );
    const commandShort = compactBackgroundText(
      input.CommandLine ?? input.command,
      80,
    );
    const commandFull = compactBackgroundText(
      input.CommandLine ?? input.command,
      200,
    );
    const isDaemon = input.IsDaemon === true;
    const label = summary || commandShort || "run_command";
    const detail = joinBackgroundDetails([
      commandFull && commandFull !== label ? commandFull : undefined,
      explicitId ? `#${explicitId}` : undefined,
    ]);
    return {
      id,
      kind: "command",
      label,
      ...(detail ? { detail } : {}),
      status: "running",
      startedAt: startedAtIso,
      ...(isDaemon ? { recurring: true } : {}),
      wakesSession: !isDaemon,
    };
  }

  if (nativeName === "run_workflow") {
    const description = compactBackgroundText(input.Description, 80);
    const scriptPath = compactBackgroundText(input.ScriptPath, 160);
    const scriptName =
      typeof input.ScriptPath === "string" && input.ScriptPath.trim()
        ? basename(input.ScriptPath.trim())
        : undefined;
    const label = description || scriptName || "run_workflow";
    const detail = joinBackgroundDetails([
      scriptPath && scriptPath !== label ? scriptPath : undefined,
      explicitId ? `#${explicitId}` : undefined,
    ]);
    return {
      id,
      kind: "workflow",
      label,
      ...(detail ? { detail } : {}),
      status: "running",
      startedAt: startedAtIso,
      wakesSession: true,
    };
  }

  if (nativeName === "schedule") {
    const cron = compactBackgroundText(input.CronExpression, 64);
    const durationSec =
      typeof input.DurationSeconds === "number" &&
      Number.isFinite(input.DurationSeconds) &&
      input.DurationSeconds > 0
        ? Math.round(input.DurationSeconds)
        : undefined;
    const maxIterations =
      typeof input.MaxIterations === "number" &&
      Number.isFinite(input.MaxIterations) &&
      input.MaxIterations > 0
        ? Math.round(input.MaxIterations)
        : undefined;
    const promptShort = compactBackgroundText(input.Prompt, 80);
    const promptFull = compactBackgroundText(input.Prompt, 200);
    const recurring = Boolean(cron) && input.MaxIterations !== 1;
    const label =
      promptShort ||
      (cron
        ? `cron ${cron}`
        : durationSec
          ? `${durationSec}s timer`
          : "schedule");
    const scheduleSpec = cron
      ? `cron ${cron}${maxIterations ? ` (max ${maxIterations})` : ""}`
      : durationSec
        ? `${durationSec}s`
        : undefined;
    const detail = joinBackgroundDetails([
      scheduleSpec,
      promptFull && promptFull !== label ? promptFull : undefined,
      explicitId ? `#${explicitId}` : undefined,
    ]);
    const nextRunAt =
      !cron && durationSec
        ? new Date(startedAt + durationSec * 1000).toISOString()
        : undefined;
    return {
      id,
      kind: "schedule",
      label,
      ...(detail ? { detail } : {}),
      status: "running",
      startedAt: startedAtIso,
      ...(nextRunAt ? { nextRunAt } : {}),
      ...(recurring ? { recurring: true } : {}),
      wakesSession: true,
    };
  }

  if (nativeName === "invoke_subagent") {
    const role = compactBackgroundText(input.Role, 80);
    const typeName = compactBackgroundText(input.TypeName, 40);
    const prompt = compactBackgroundText(input.Prompt, 200);
    const label = role || typeName || "subagent";
    const detail = joinBackgroundDetails([
      typeName && typeName !== label ? typeName : undefined,
      prompt && prompt !== label ? prompt : undefined,
    ]);
    const agentId =
      explicitId && AGY_UUID_RE.test(explicitId) ? explicitId : undefined;
    return {
      id,
      kind: "subagent",
      label,
      ...(detail ? { detail } : {}),
      status: "running",
      startedAt: startedAtIso,
      wakesSession: true,
      ...(agentId ? { target: { type: "subagent", agentId } } : {}),
    };
  }

  if (nativeName === "swarm") {
    const action = compactBackgroundText(input.action, 32);
    const name = compactBackgroundText(input.name, 48);
    const brief = compactBackgroundText(input.brief, 180);
    const label = ["swarm", action, name].filter(Boolean).join(" ") || "swarm";
    return {
      id,
      kind: "swarm",
      label,
      ...(brief ? { detail: brief } : {}),
      status: "running",
      startedAt: startedAtIso,
      wakesSession: true,
      target: { type: "swarm", tab: "workers" },
    };
  }

  const label = compactBackgroundText(nativeName, 64) || "tool";
  return {
    id,
    kind: "tool",
    label,
    status: "running",
    startedAt: startedAtIso,
    wakesSession: true,
  };
}

const AGY_BG_TASK_OUTPUT_RE =
  /running as a background task(?:\s+with\s+task\s+id:\s*([^\s\n"',}]+))?/iu;
const AGY_UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/iu;
const AGY_TASK_ID_FIELD_RE =
  /\b(?:task[_\s-]*id\s*[:=]?\s*|task\s*:\s*)["']?([A-Za-z0-9._/@:-]+)["']?/iu;

function parseSeenInput(rawJson: string | undefined): Record<string, unknown> {
  if (!rawJson) return {};
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function deleteMatchingTaskKey(
  units: Map<string, AgyBackgroundUnit>,
  target: string,
): void {
  const normalized = target.trim();
  if (!normalized) return;
  units.delete(normalized);
  for (const key of [...units.keys()]) {
    if (key.endsWith(`/${normalized}`) || normalized.endsWith(`/${key}`)) {
      units.delete(key);
    }
  }
}

function recordAgyBackgroundUnitOnCompletion(
  toolCallId: string,
  nativeName: string,
  rawInput: unknown,
  update: { content?: unknown; rawOutput?: unknown },
  units: Map<string, AgyBackgroundUnit>,
  turnUnits: Set<string>,
): void {
  const input = isRecord(rawInput) ? rawInput : {};
  const resultText = agyToolResultText(update);
  const rawOut = isRecord(update.rawOutput) ? update.rawOutput : undefined;
  const register = (key: string, unit: AgyBackgroundUnit) => {
    units.set(key, unit);
    turnUnits.add(key);
  };

  if (nativeName === "run_command" || nativeName === "run_workflow") {
    const bgMatch = AGY_BG_TASK_OUTPUT_RE.exec(resultText);
    const isDaemon = input.IsDaemon === true;
    if (bgMatch || isDaemon) {
      const explicitId = bgMatch?.[1]?.trim();
      const startedAt = Date.now();
      const key = explicitId || `task:${toolCallId}`;
      const described = describeAgyBackgroundCall(
        key,
        nativeName,
        input,
        startedAt,
        explicitId,
      );
      register(key, {
        startedAt,
        kind: nativeName === "run_workflow" ? "workflow" : "command",
        label: described.label,
        ...(described.detail ? { detail: described.detail } : {}),
        recurring: described.recurring,
        wakesSession: described.wakesSession,
        syntheticId: !explicitId,
      });
    }
    return;
  }

  if (nativeName === "schedule") {
    const explicitId =
      (typeof rawOut?.taskId === "string" && rawOut.taskId.trim()) ||
      (typeof rawOut?.id === "string" && rawOut.id.trim()) ||
      AGY_TASK_ID_FIELD_RE.exec(resultText)?.[1]?.trim();
    const startedAt = Date.now();
    const key = explicitId || `schedule:${toolCallId}`;
    const described = describeAgyBackgroundCall(
      key,
      nativeName,
      input,
      startedAt,
      explicitId,
    );
    register(key, {
      startedAt,
      kind: "schedule",
      label: described.label,
      ...(described.detail ? { detail: described.detail } : {}),
      ...(described.nextRunAt ? { nextRunAt: described.nextRunAt } : {}),
      recurring: described.recurring,
      wakesSession: described.wakesSession,
      syntheticId: !explicitId,
    });
    return;
  }

  if (nativeName === "invoke_subagent") {
    const explicitId =
      (typeof rawOut?.conversationId === "string" &&
        rawOut.conversationId.trim()) ||
      AGY_UUID_RE.exec(resultText)?.[0];
    const startedAt = Date.now();
    const key = explicitId || `subagent:${toolCallId}`;
    const described = describeAgyBackgroundCall(
      key,
      nativeName,
      input,
      startedAt,
      explicitId,
    );
    register(key, {
      startedAt,
      kind: "subagent",
      label: described.label,
      ...(described.detail ? { detail: described.detail } : {}),
      wakesSession: described.wakesSession,
      ...(explicitId && AGY_UUID_RE.test(explicitId)
        ? { agentId: explicitId }
        : {}),
      syntheticId: !explicitId,
    });
    return;
  }

  if (nativeName === "manage_task") {
    const action = input.Action ?? input.action;
    const taskId = input.TaskId ?? input.taskId;
    if (action === "kill" && typeof taskId === "string") {
      deleteMatchingTaskKey(units, taskId);
    }
    return;
  }

  if (nativeName === "manage_subagents") {
    const action = input.Action ?? input.action;
    if (action === "kill_all") {
      for (const [key, unit] of units) {
        if (unit.kind === "subagent") units.delete(key);
      }
      return;
    }
    const ids = input.ConversationIds ?? input.conversationIds;
    if (action === "kill" && Array.isArray(ids)) {
      for (const id of ids) {
        if (typeof id === "string") deleteMatchingTaskKey(units, id);
      }
    }
  }
}

function backgroundUnitKindForTool(
  nativeName: string,
): AgyBackgroundUnit["kind"] | null {
  switch (nativeName) {
    case "run_command":
      return "command";
    case "run_workflow":
      return "workflow";
    case "schedule":
      return "schedule";
    case "invoke_subagent":
      return "subagent";
    default:
      return null;
  }
}

function extractAgyTranscriptBackgroundId(
  kind: AgyBackgroundUnit["kind"],
  rawContent: string | undefined,
): string | undefined {
  if (!rawContent) return undefined;
  const text = cleanAgyToolOutput(rawContent);
  if (kind === "command" || kind === "workflow") {
    return AGY_BG_TASK_OUTPUT_RE.exec(text)?.[1]?.trim() || undefined;
  }
  if (kind === "schedule") {
    return AGY_TASK_ID_FIELD_RE.exec(text)?.[1]?.trim() || undefined;
  }
  if (kind === "subagent") {
    return AGY_UUID_RE.exec(text)?.[0] || undefined;
  }
  return undefined;
}

/**
 * Reconcile pending background units against newly appended transcript steps in
 * causal step order:
 * 1. Bind units launched in this slice to their persisted `createdStep` and
 *    upgrade synthetic keys (`subagent:call_...`) when the `GENERIC` receipt on
 *    disk carries the real conversation / task id omitted from the live ACP
 *    `tool_call_update(completed)` frame.
 * 2. Retire units whose `<SYSTEM_MESSAGE>` wake-up appears at a strictly later
 *    `stepIndex`, whether that wake-up happened inside the same `session/prompt`
 *    or in a subsequent agent-initiated turn.
 */
export function reconcileAgyBackgroundUnitsFromTranscript(
  steps: readonly AgyTranscriptStep[],
  units: Map<string, AgyBackgroundUnit>,
): void {
  if (units.size === 0 || steps.length === 0) return;

  for (let index = 0; index < steps.length; index++) {
    const step = steps[index];
    if (!step || step.type !== "PLANNER_RESPONSE" || !step.toolCalls.length) {
      continue;
    }
    const genericSteps: AgyTranscriptStep[] = [];
    for (let lookahead = index + 1; lookahead < steps.length; lookahead++) {
      const next = steps[lookahead];
      if (!next) continue;
      if (next.type === "GENERIC") {
        genericSteps.push(next);
        continue;
      }
      if (next.type === "SYSTEM_MESSAGE") continue;
      break;
    }
    for (let callIdx = 0; callIdx < step.toolCalls.length; callIdx++) {
      const call = step.toolCalls[callIdx];
      if (!call) continue;
      const kind = backgroundUnitKindForTool(call.name);
      if (!kind) continue;
      const generic = genericSteps[callIdx];
      if (
        (kind === "command" || kind === "workflow") &&
        call.args.IsDaemon !== true &&
        generic &&
        generic.status !== "RUNNING" &&
        !AGY_BG_TASK_OUTPUT_RE.test(generic.content ?? "")
      ) {
        continue;
      }
      const anchorStep = generic?.stepIndex ?? step.stepIndex;
      const explicitId = extractAgyTranscriptBackgroundId(
        kind,
        generic?.content,
      );
      if (explicitId) {
        const direct = units.get(explicitId);
        if (direct && direct.createdStep === undefined) {
          direct.createdStep = anchorStep;
          continue;
        }
      }
      for (const [oldKey, unit] of [...units.entries()]) {
        if (
          unit.createdStep !== undefined ||
          !unit.syntheticId ||
          unit.kind !== kind
        ) {
          continue;
        }
        unit.createdStep = anchorStep;
        if (explicitId && explicitId !== oldKey) {
          units.delete(oldKey);
          units.set(explicitId, {
            ...unit,
            syntheticId: false,
            ...(kind === "subagent" && AGY_UUID_RE.test(explicitId)
              ? { agentId: explicitId }
              : {}),
          });
        }
        break;
      }
    }
  }

  for (const step of steps) {
    if (step.type === "PLANNER_RESPONSE" && step.toolCalls.length > 0) {
      for (const call of step.toolCalls) {
        if (call.name === "manage_task") {
          const action = call.args.Action ?? call.args.action;
          const taskId = call.args.TaskId ?? call.args.taskId;
          if (action === "kill" && typeof taskId === "string") {
            const target = taskId.trim();
            for (const [key, unit] of [...units.entries()]) {
              if (
                unit.createdStep !== undefined &&
                unit.createdStep >= step.stepIndex
              ) {
                continue;
              }
              if (
                key === target ||
                key.endsWith(`/${target}`) ||
                target.endsWith(`/${key}`)
              ) {
                units.delete(key);
              }
            }
          }
        } else if (call.name === "manage_subagents") {
          const action = call.args.Action ?? call.args.action;
          if (action === "kill_all") {
            for (const [key, unit] of [...units.entries()]) {
              if (
                unit.kind === "subagent" &&
                (unit.createdStep === undefined ||
                  unit.createdStep < step.stepIndex)
              ) {
                units.delete(key);
              }
            }
          } else if (action === "kill") {
            const ids = call.args.ConversationIds ?? call.args.conversationIds;
            if (Array.isArray(ids)) {
              for (const rawId of ids) {
                if (typeof rawId !== "string") continue;
                const target = rawId.trim();
                const existing = units.get(target);
                if (
                  existing &&
                  (existing.createdStep === undefined ||
                    existing.createdStep < step.stepIndex)
                ) {
                  units.delete(target);
                }
              }
            }
          }
        }
      }
      continue;
    }
    if (step.type !== "SYSTEM_MESSAGE") continue;
    const msg = readAgySystemAssignment(step.content);
    if (!msg || msg.isSwarmDoorbell) continue;
    let matched = false;
    const sender = msg.sender?.trim();
    for (const [key, unit] of [...units.entries()]) {
      if (unit.syntheticId) continue;
      if (
        unit.createdStep !== undefined &&
        unit.createdStep >= step.stepIndex
      ) {
        continue;
      }
      const matchesSender =
        Boolean(sender) &&
        (sender === key ||
          sender?.endsWith(`/${key}`) ||
          key.endsWith(`/${sender}`));
      if (matchesSender || msg.text.includes(key)) {
        matched = true;
        if (!unit.recurring) units.delete(key);
      }
    }
    if (!matched) {
      for (const [key, unit] of units) {
        if (!unit.syntheticId || unit.recurring) continue;
        if (
          unit.createdStep !== undefined &&
          unit.createdStep >= step.stepIndex
        ) {
          continue;
        }
        units.delete(key);
        break;
      }
    }
  }

  const latestStep = steps.at(-1)?.stepIndex;
  if (latestStep !== undefined) {
    for (const unit of units.values()) {
      if (unit.createdStep === undefined) {
        unit.createdStep = latestStep;
      }
    }
  }
}

interface AgySessionState {
  sessionId: string | null;
  permissionMode: PermissionMode;
  permissionModeChanged?: boolean;
  /** Mode switch currently in flight via `session/set_mode`. */
  pendingMode?: { target: AgyModeId; effective: PermissionMode };
  /** True while a turn is streaming; steering is only valid then. */
  promptActive: boolean;
  /**
   * The ACP prompt that owns the rest of the running turn. A steering
   * prompt replaces it: agy resolves the earlier request right away and
   * reports the turn's outcome on the newest one.
   */
  prompt: PromptTracker | null;
  /** Native tool names by ACP call id, recorded from raw frames. */
  toolNames: Map<string, string>;
  /**
   * Tool calls already shown, by ACP call id. Session-wide: a background
   * command started in one turn reports its completion in a later one.
   */
  toolSeen: Map<string, { name: string; input: string }>;
  /** Calls reported started and not yet completed or failed, with start time. */
  openCalls: Map<string, number>;
  /** Start times of bridged child subagent tool calls (for duration only; never parent keepalive). */
  subagentOpenCalls: Map<string, number>;
  /**
   * Background commands, timers (`schedule`), and subagents (`invoke_subagent`)
   * whose initial ACP tool call already returned `"completed"`, while their
   * asynchronous wake-up (`<SYSTEM_MESSAGE>`) is still pending.
   */
  backgroundUnits: Map<string, AgyBackgroundUnit>;
  /** Calls cancelled in raw JSON-RPC frames (dropped by ACP schema validation). */
  cancelledCalls: Set<string>;
  /** When the last turn ended; straggling text is dropped right after. */
  turnEndedAt: number;
  /** Newest transcript step when the last turn ended, used to spot early wake-ups inside straggler grace. */
  turnEndStep: number | null;
  /**
   * A turn agy started on its own (background task or timer wake-up). No
   * prompt owns it, so its end is read from the transcript.
   */
  agentTurn: {
    /** Newest transcript step when the turn was noticed. */
    baselineStep: number | null;
    lastUpdateAt: number;
    cancelled: boolean;
  } | null;
  model?: string;
  reasoningEffort?: string;
}

function takePermissionModeChange(
  state: AgySessionState,
): SDKMessage | undefined {
  if (!state.permissionModeChanged || !state.sessionId) return undefined;
  state.permissionModeChanged = false;
  return {
    type: "system",
    subtype: "mode_change",
    session_id: state.sessionId,
    permissionMode: state.permissionMode,
  } as SDKMessage;
}

function trackPrompt(promise: Promise<PromptResponse>): PromptTracker {
  const tracker: PromptTracker = { promise, done: false };
  promise.then(
    () => {
      tracker.done = true;
    },
    () => {
      tracker.done = true;
    },
  );
  return tracker;
}

export class AgyProvider implements AgentProvider {
  readonly name: ProviderName = "agy";
  readonly displayName = "Antigravity";
  readonly supportsPermissionMode = true;
  readonly permissionModes = [
    "default",
    "acceptEdits",
    "auto",
    "plan",
    "bypassPermissions",
  ] as const;
  // Thinking depth is the per-model reasoning effort (agy `thought_level`).
  readonly supportsThinkingToggle = false;
  // `/` built-ins and skills come from ACP `available_commands_update`.
  readonly supportsSlashCommands = true;

  private readonly agyPath?: string;
  private readonly dataDir?: string;
  private catalog?: {
    at: number;
    models: ModelInfo[];
    authenticated: boolean;
    identity: AgyAccountIdentity;
  };
  private catalogInFlight?: Promise<{
    models: ModelInfo[];
    authenticated: boolean;
    identity: AgyAccountIdentity;
  }>;

  constructor(config: AgyProviderConfig = {}) {
    this.agyPath = config.agyPath;
    this.dataDir = config.dataDir;
  }

  async isInstalled(): Promise<boolean> {
    return (await this.findAgyPath()) !== null;
  }

  async isAuthenticated(): Promise<boolean> {
    return (await this.getAuthStatus()).authenticated;
  }

  /** Latest cached account email / display name / plan from `GetUserStatus`. */
  getAccountIdentity(): AgyAccountIdentity {
    return (
      this.catalog?.identity ?? {
        email: null,
        name: null,
        plan: null,
      }
    );
  }

  /**
   * agy keeps its credentials in the OS keyring, which Yep never reads.
   * Probing `GetUserStatus` on the warm Language Server (with `agy models`
   * fallback) yields auth state, account identity, and the model catalog in
   * one shot.
   */
  async getAuthStatus(): Promise<AuthStatus> {
    if (!(await this.isInstalled())) {
      return { installed: false, authenticated: false, enabled: false };
    }
    // Stale-while-revalidate: provider listings must not wait on a network
    // round trip except the very first time.
    const { authenticated, identity } = this.catalog
      ? this.cachedCatalogAndRefresh()
      : await this.loadCatalog();
    const user =
      authenticated && (identity.email || identity.name)
        ? {
            ...(identity.email ? { email: identity.email } : {}),
            ...(identity.name ? { name: identity.name } : {}),
          }
        : undefined;
    return {
      installed: true,
      authenticated,
      enabled: authenticated,
      ...(user ? { user } : {}),
    };
  }

  /**
   * Drop the cached sign-in state and probe again. Pass `closePool: true`
   * after a Yep-driven sign-in or sign-out so the warm Language Server reloads
   * keyring credentials; normal UI refreshes reuse the warm pool (~15 ms).
   */
  async refreshAuthStatus(
    options: { closePool?: boolean } = {},
  ): Promise<boolean> {
    this.catalog = undefined;
    if (options.closePool) {
      await closeAgyLanguageServerPool().catch(() => undefined);
    }
    if (this.catalogInFlight) await this.catalogInFlight.catch(() => undefined);
    this.catalog = undefined;
    return (await this.loadCatalog()).authenticated;
  }

  async getAvailableModels(options?: {
    waitForRefresh?: boolean;
  }): Promise<ModelInfo[]> {
    if (options?.waitForRefresh === false && this.catalog) {
      return this.cachedCatalogAndRefresh().models;
    }
    return (await this.loadCatalog()).models;
  }

  private isCatalogFresh(catalog: { at: number; authenticated: boolean }) {
    const ttl = catalog.authenticated
      ? Math.min(MODEL_CATALOG_TTL_MS, AUTH_OK_TTL_MS)
      : AUTH_MISSING_TTL_MS;
    return Date.now() - catalog.at < ttl;
  }

  private cachedCatalogAndRefresh(): {
    models: ModelInfo[];
    authenticated: boolean;
    identity: AgyAccountIdentity;
  } {
    const cached = this.catalog;
    if (!cached) throw new Error("Antigravity catalog is not loaded");
    if (!this.isCatalogFresh(cached)) {
      void this.loadCatalog().catch(() => undefined);
    }
    return cached;
  }

  private loadCatalog(): Promise<{
    models: ModelInfo[];
    authenticated: boolean;
    identity: AgyAccountIdentity;
  }> {
    const cached = this.catalog;
    if (cached && this.isCatalogFresh(cached)) return Promise.resolve(cached);
    if (!this.catalogInFlight) {
      this.catalogInFlight = this.probeCatalog()
        .then((result) => {
          this.catalog = { ...result, at: Date.now() };
          return result;
        })
        .finally(() => {
          this.catalogInFlight = undefined;
        });
    }
    return this.catalogInFlight;
  }

  private async probeCatalogViaLanguageServer(agyPath: string): Promise<{
    models: ModelInfo[];
    authenticated: boolean;
    identity: AgyAccountIdentity;
  } | null> {
    const pool = getAgyLanguageServerPool();
    try {
      const [{ data: statusBody }, authOutcome] = await Promise.all([
        pool.call(agyPath, "GetUserStatus", {}),
        pool.call(agyPath, "GetAuthStatus", {}).catch(() => null),
      ]);
      const authRecord = isRecord(authOutcome?.data) ? authOutcome.data : null;
      const authResult = isRecord(authRecord?.authResult)
        ? authRecord.authResult
        : null;
      const explicitAuthValid = authResult
        ? (authResult.hasValidAuth ?? authResult.has_valid_auth)
        : undefined;
      const authExplicitlyInvalid =
        explicitAuthValid === false ||
        (authResult !== null && Object.keys(authResult).length === 0);
      if (authExplicitlyInvalid) {
        await pool.close().catch(() => undefined);
        const upstreamFailure = getAgyUpstreamFailure();
        return {
          models: this.catalog?.models ?? AGY_FALLBACK_MODELS,
          authenticated: upstreamFailure
            ? (this.catalog?.authenticated ?? true)
            : false,
          identity: upstreamFailure
            ? (this.catalog?.identity ?? {
                email: null,
                name: null,
                plan: null,
              })
            : { email: null, name: null, plan: null },
        };
      }
      const rows = parseAgyUserStatusModels(statusBody);
      if (rows.length === 0) return null;
      return {
        models: buildAgyModelCatalog(rows),
        authenticated: true,
        identity: parseAgyUserStatusIdentity(statusBody),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (
        /please sign in|not logged in|not signed in|authentication required/i.test(
          message,
        )
      ) {
        await pool.close().catch(() => undefined);
        const upstreamFailure = getAgyUpstreamFailure();
        return {
          models: this.catalog?.models ?? AGY_FALLBACK_MODELS,
          authenticated: upstreamFailure
            ? (this.catalog?.authenticated ?? true)
            : false,
          identity: upstreamFailure
            ? (this.catalog?.identity ?? {
                email: null,
                name: null,
                plan: null,
              })
            : { email: null, name: null, plan: null },
        };
      }
      log.debug(
        { err: error },
        "Antigravity Language Server catalog probe failed; falling back to `agy models`",
      );
      return null;
    }
  }

  private async probeCatalog(): Promise<{
    models: ModelInfo[];
    authenticated: boolean;
    identity: AgyAccountIdentity;
  }> {
    const emptyIdentity: AgyAccountIdentity = {
      email: null,
      name: null,
      plan: null,
    };
    const agyPath = await this.findAgyPath();
    if (!agyPath) {
      return {
        models: AGY_FALLBACK_MODELS,
        authenticated: false,
        identity: emptyIdentity,
      };
    }

    const lsResult = await this.probeCatalogViaLanguageServer(agyPath);
    if (lsResult) return lsResult;

    try {
      const { stdout } = await execFileAsync(agyPath, ["models"], {
        timeout: MODELS_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, ...(await agySpawnEnv(agyPath)) },
      });
      const models = buildAgyModelCatalog(parseAgyModelsOutput(stdout));
      if (models.length > 0) {
        return {
          models,
          authenticated: true,
          identity: this.catalog?.identity ?? emptyIdentity,
        };
      }
      return {
        models: this.catalog?.models ?? AGY_FALLBACK_MODELS,
        authenticated: false,
        identity: emptyIdentity,
      };
    } catch (error) {
      const output = isRecord(error)
        ? `${String(error.stdout ?? "")}\n${String(error.stderr ?? "")}`
        : "";
      const signedOut = /sign in/i.test(output);
      // While the YEP_AGY_PROXY exit is down agy cannot refresh its token
      // and also prints "Please sign in"; that is not a sign-out.
      const upstreamFailure = getAgyUpstreamFailure();
      log.debug(
        { err: error, signedOut, upstreamFailure },
        "Antigravity `agy models` probe failed",
      );
      return {
        models: this.catalog?.models ?? AGY_FALLBACK_MODELS,
        // A transient network failure must not log a signed-in user out.
        authenticated:
          signedOut && !upstreamFailure
            ? false
            : (this.catalog?.authenticated ?? Boolean(upstreamFailure)),
        identity:
          signedOut && !upstreamFailure
            ? emptyIdentity
            : (this.catalog?.identity ?? emptyIdentity),
      };
    }
  }

  async startSession(options: StartSessionOptions): Promise<AgentSession> {
    const queue = new MessageQueue({ preserveAttachments: true });
    const abortController = new AbortController();
    const state: AgySessionState = {
      sessionId: null,
      permissionMode: options.permissionMode ?? "default",
      promptActive: false,
      prompt: null,
      toolNames: new Map(),
      toolSeen: new Map(),
      openCalls: new Map(),
      subagentOpenCalls: new Map(),
      backgroundUnits: new Map(),
      cancelledCalls: new Set(),
      turnEndedAt: 0,
      turnEndStep: null,
      agentTurn: null,
      model: options.model,
      reasoningEffort: options.reasoningEffort,
    };
    if (options.initialMessage) queue.push(options.initialMessage);

    const clientHolder: { client: ACPClient } = { client: new ACPClient() };
    const backgroundListeners = new Set<() => void>();
    const notifyBackgroundChange = () => {
      for (const listener of backgroundListeners) {
        try {
          listener();
        } catch {
          // Ignore listener errors to avoid disrupting provider state.
        }
      }
    };
    const commands = new AcpCommandTracker("agy", options.cwd);
    // Side conversations run in an `agy acp` of their own (see
    // side-conversations/agy.ts); this process is only read for the model.
    const sideConversations = new SideConversationSession({
      ready: () => Boolean(state.sessionId && clientHolder.client.isAlive()),
      parentId: () => state.sessionId ?? "",
      supportsImages: true,
      onStateChange: notifyBackgroundChange,
      create: async (context, emit) => {
        const agyPath = await this.findAgyPath();
        const parentSessionId = state.sessionId;
        if (!agyPath || !parentSessionId) {
          throw new Error("Antigravity is not ready");
        }
        const configOptions =
          clientHolder.client.getSessionConfigOptions(parentSessionId);
        return createAgySideConversation({
          agyPath,
          cwd: options.cwd,
          env: await agySpawnEnv(agyPath),
          parentSessionId,
          model:
            state.model ??
            selectAgyConfigValues(configOptions, AGY_MODEL_CONFIG_ID).current,
          reasoningEffort:
            state.reasoningEffort ??
            selectAgyConfigValues(configOptions, AGY_THOUGHT_CONFIG_ID).current,
          context,
          emit,
        });
      },
    });
    const runSession = this.runSession(
      clientHolder,
      options,
      queue,
      state,
      abortController.signal,
      commands,
    );
    // The side process outlives nothing: it ends with this session.
    const iterator = (async function* () {
      try {
        yield* runSession;
      } finally {
        void sideConversations.dispose("The parent provider stopped.");
      }
    })();

    const requireSession = (): string => {
      if (!state.sessionId) {
        throw new Error("Antigravity ACP session is not initialized yet");
      }
      return state.sessionId;
    };

    const getPendingBackgroundWork = (): BackgroundWorkItem[] => {
      if (!clientHolder.client.isAlive()) return [];
      const cutoff = Date.now() - AGY_BACKGROUND_WORK_MAX_AGE_MS;
      const items: BackgroundWorkItem[] = [];

      for (const [callId, startedAt] of state.openCalls) {
        if (startedAt < cutoff) continue;
        const seenEntry = state.toolSeen.get(callId);
        const nativeName =
          state.toolNames.get(callId) ?? seenEntry?.name ?? "tool";
        const input = parseSeenInput(seenEntry?.input);
        items.push(
          describeAgyBackgroundCall(
            `call:${callId}`,
            nativeName,
            input,
            startedAt,
          ),
        );
      }

      for (const [key, unit] of state.backgroundUnits) {
        if (unit.startedAt < cutoff) continue;
        items.push({
          id: key,
          kind: unit.kind,
          label: unit.label,
          ...(unit.detail ? { detail: unit.detail } : {}),
          status: "running",
          startedAt: new Date(unit.startedAt).toISOString(),
          ...(unit.nextRunAt ? { nextRunAt: unit.nextRunAt } : {}),
          ...(unit.recurring ? { recurring: true } : {}),
          ...(unit.wakesSession !== undefined
            ? { wakesSession: unit.wakesSession }
            : {}),
          ...(unit.agentId
            ? { target: { type: "subagent", agentId: unit.agentId } }
            : {}),
        });
      }

      if (state.sessionId) {
        items.push(
          ...listActiveAgySwarmBackgroundWorkSync(
            state.sessionId,
            this.dataDir ?? resolveAgyDataDir(),
          ),
        );
      }

      const sideItem = sideConversations.getBackgroundWorkItem();
      if (sideItem) items.push(sideItem);

      return items.slice(0, AGY_BACKGROUND_WORK_MAX_ITEMS);
    };

    return {
      iterator,
      queue,
      sideConversations,
      abort: () => {
        void sideConversations.dispose("The parent provider stopped.");
        abortController.abort();
        queue.close();
        if (state.sessionId) {
          void clientHolder.client
            .cancel(state.sessionId)
            .catch(() => undefined);
        }
        clientHolder.client.close();
      },
      isProcessAlive: () => clientHolder.client.isAlive(),
      // A background command or timer still running will wake agy, which
      // then works without a prompt. Stopping the idle process kills it.
      hasPendingBackgroundWork: () => getPendingBackgroundWork().length > 0,
      getPendingBackgroundWork,
      onBackgroundWorkChange: (listener: () => void) => {
        backgroundListeners.add(listener);
        return () => {
          backgroundListeners.delete(listener);
        };
      },
      get pid() {
        return clientHolder.client.pid;
      },
      interrupt: async () => {
        // An agent-initiated turn has no prompt to resolve as cancelled, and
        // agy goes silent once it stops, so end it here.
        if (state.agentTurn && !state.prompt) state.agentTurn.cancelled = true;
        if (state.sessionId) await clientHolder.client.cancel(state.sessionId);
      },
      steer: async (message: UserMessage) => {
        if (!state.sessionId || !state.promptActive) {
          return false;
        }
        const { internalPrompt } = getUserPromptProjection(message);
        const blocks = await this.buildPromptBlocks(message, internalPrompt);
        // Re-check: the turn may have ended while attachments were read.
        if (!state.promptActive) return false;
        // A prompt sent while agy works joins the running turn; agy resolves
        // it when that turn ends (also for a turn agy started on its own),
        // so it becomes the owner of the rest of the turn.
        state.prompt = trackPrompt(
          clientHolder.client.prompt(state.sessionId, blocks),
        );
        return { accepted: true };
      },
      setPermissionMode: async (mode) => {
        const sessionId = requireSession();
        const effective = await this.applyPermissionMode(
          clientHolder.client,
          sessionId,
          mode,
          state,
        );
        state.permissionMode = effective;
        state.permissionModeChanged = false;
        return effective;
      },
      setModel: async (model?: string) => {
        if (!model) return;
        const sessionId = requireSession();
        await this.applyModel(
          clientHolder.client,
          sessionId,
          model,
          state.reasoningEffort,
        );
        state.model = model;
      },
      setReasoningEffort: async (effort: string) => {
        const sessionId = requireSession();
        const model =
          state.model ??
          selectAgyConfigValues(
            clientHolder.client.getSessionConfigOptions(sessionId),
            AGY_MODEL_CONFIG_ID,
          ).current;
        if (!model) throw new Error("Antigravity model is not known yet");
        await this.applyModel(clientHolder.client, sessionId, model, effort);
        state.reasoningEffort = effort;
      },
      supportedModels: () => this.getAvailableModels(),
      supportedCommands: async () =>
        (await commands.current()) ??
        (await readAgentCommandCache("agy", options.cwd)) ??
        [],
    };
  }

  private async *runSession(
    clientHolder: { client: ACPClient },
    options: StartSessionOptions,
    queue: MessageQueue,
    state: AgySessionState,
    signal: AbortSignal,
    commands?: AcpCommandTracker,
  ): AsyncIterableIterator<SDKMessage> {
    const agyPath = await this.findAgyPath();
    if (!agyPath) {
      yield {
        type: "error",
        error:
          "Antigravity CLI (agy) not found. Install it with `curl -fsSL https://antigravity.google/cli/install.sh | bash`, then run `agy` once to sign in.",
      } as SDKMessage;
      return;
    }

    const updateQueue: SessionNotification[] = [];
    /** An edit fork agy created that Yep has not been told about yet. */
    let unannouncedForkId: string | undefined;
    /** Wakes the idle loop: agy may have started a turn on its own. */
    let wakeIdle: (() => void) | null = null;
    const attachCallbacks = (target: ACPClient) => {
      target.setSessionUpdateCallback((update) => {
        // The `/` list arrives right after session/new or resume; it is
        // metadata, not a transcript row.
        if (commands?.accept(update)) return;
        if (update.update.sessionUpdate === "current_mode_update") {
          if (
            update.sessionId !== state.sessionId ||
            typeof update.update.currentModeId !== "string"
          )
            return;
          if (
            state.pendingMode &&
            update.update.currentModeId === state.pendingMode.target
          ) {
            state.permissionMode = state.pendingMode.effective;
            return;
          }
          const next = fromAgyMode(
            update.update.currentModeId,
            state.permissionMode,
          );
          if (next !== state.permissionMode) {
            // Permission requests can arrive immediately after this notice.
            state.permissionMode = next;
            state.permissionModeChanged = true;
            wakeIdle?.();
          }
          return;
        }
        updateQueue.push(update);
        wakeIdle?.();
      });
      target.setPermissionRequestCallback((request) =>
        this.handlePermissionRequest(request, options, signal, state),
      );
      target.setElicitationRequestCallback((request) =>
        this.handleElicitation(request, options, signal),
      );
      target.setExtensionRequestCallback(async () => ({}));
      target.setRawMessageObserver((frame) => {
        recordAgyToolNames(frame, state.toolNames);
        recordAgyCancelledCalls(frame, state.openCalls, state.cancelledCalls);
      });
    };

    let pendingColdLaunch: AgyLanguageServerLaunch | null = null;
    try {
      const warmClient = !this.agyPath
        ? await claimWarmAgyClient(options.cwd, signal)
        : null;
      if (signal.aborted) {
        warmClient?.close();
        return;
      }
      const connectCold = async (target: ACPClient) => {
        attachCallbacks(target);
        cleanupAgyLanguageServerLaunch(pendingColdLaunch);
        pendingColdLaunch = null;
        const launch = await prepareAgyLanguageServerLaunch("yep-agy-cold-");
        pendingColdLaunch = launch;
        const env = {
          ...(await agySpawnEnv(agyPath)),
          ANTIGRAVITY_SERVER_CSRF_TOKEN: launch.token,
        };
        signal.throwIfAborted();
        await target.connect({
          command: agyPath,
          args: ["acp", "--log-file", launch.logPath],
          cwd: options.cwd,
          env,
        });
        await target.initialize(AGY_CLIENT_CAPABILITIES);
      };
      let client = warmClient ?? clientHolder.client;
      clientHolder.client = client;
      if (warmClient) {
        attachCallbacks(client);
      } else {
        await connectCold(client);
      }

      const editFork =
        options.resumeSessionId && options.resumeSessionAt
          ? planAgyEditFork(options.resumeSessionId, options.resumeSessionAt)
          : null;
      let resumeId =
        editFork?.kind === "fresh" ? undefined : options.resumeSessionId;
      if (editFork?.kind === "fork") {
        // Source-preserving edit: copy the history before the edited prompt
        // into a new conversation, then continue there. When a warm `agy acp`
        // client for this workspace is already booted, fork directly on its
        // embedded Language Server (~50 ms) instead of spawning a second CLI.
        const warmServer = warmClient
          ? getAgyClientLanguageServer(client)
          : null;
        let forkedSessionId: string;
        if (warmServer && client.isAlive()) {
          try {
            forkedSessionId = await forkAgyConversationOnServer(warmServer, {
              sourceSessionId: editFork.sourceSessionId,
              forkAtStepIndex: editFork.forkAtStepIndex,
              signal,
            });
          } catch (error) {
            if (
              signal.aborted ||
              (client.isAlive() && !isAgyLocalConnectionError(error))
            ) {
              throw error;
            }
            forkedSessionId = await forkAgyConversation({
              agyPath,
              cwd: options.cwd,
              env: await agySpawnEnv(agyPath),
              sourceSessionId: editFork.sourceSessionId,
              forkAtStepIndex: editFork.forkAtStepIndex,
              signal,
            });
          }
        } else {
          forkedSessionId = await forkAgyConversation({
            agyPath,
            cwd: options.cwd,
            env: await agySpawnEnv(agyPath),
            sourceSessionId: editFork.sourceSessionId,
            forkAtStepIndex: editFork.forkAtStepIndex,
            signal,
          });
        }
        unannouncedForkId = forkedSessionId;
        resumeId = forkedSessionId;
      }
      let mcpReadyChecked = false;
      const warmServer = warmClient ? getAgyClientLanguageServer(client) : null;
      if (warmServer && client.isAlive()) {
        await waitForAgyMcpServersReady(warmServer, {
          signal,
          isAlive: () => client.isAlive(),
        });
        mcpReadyChecked = true;
      }
      const start = (target: ACPClient) =>
        resumeId
          ? this.attachSession(target, resumeId, options.cwd)
          : target.newSession(options.cwd);
      let sessionId: string;
      try {
        signal.throwIfAborted();
        sessionId = await start(client);
      } catch (error) {
        if (!warmClient || client.isAlive() || signal.aborted) throw error;
        client.close();
        updateQueue.length = 0;
        mcpReadyChecked = false;
        client = new ACPClient();
        clientHolder.client = client;
        await connectCold(client);
        sessionId = await start(client);
      }
      if (pendingColdLaunch) {
        const launch = pendingColdLaunch;
        pendingColdLaunch = null;
        await attachAgyClientLanguageServerFromLog(client, launch);
      }
      if (resumeId) {
        // Disk history is the transcript source; never re-stream a replay.
        updateQueue.length = 0;
      }
      state.sessionId = sessionId;

      // agy does not restore a conversation's previous model, tier or mode
      // on resume/load; always re-apply Yep's selection.
      state.permissionMode = await this.applyPermissionMode(
        client,
        sessionId,
        state.permissionMode,
        state,
      );
      state.permissionModeChanged = false;
      const model =
        options.model ??
        selectAgyConfigValues(
          client.getSessionConfigOptions(sessionId),
          AGY_MODEL_CONFIG_ID,
        ).current;
      if (model && (options.model || options.reasoningEffort)) {
        await this.applyModel(
          client,
          sessionId,
          model,
          options.reasoningEffort,
        );
      }
      const configOptions = client.getSessionConfigOptions(sessionId);
      unannouncedForkId = undefined;
      state.permissionModeChanged = false;
      yield {
        type: "system",
        subtype: "init",
        session_id: sessionId,
        cwd: options.cwd,
        permissionMode: state.permissionMode,
        model:
          selectAgyConfigValues(configOptions, AGY_MODEL_CONFIG_ID).current ??
          options.model,
        reasoningEffort:
          selectAgyConfigValues(configOptions, AGY_THOUGHT_CONFIG_ID).current ??
          options.reasoningEffort,
      } as SDKMessage;

      // Wait for the next prompt and, between prompts, for agy itself:
      // a background command or timer finishing wakes the agent, which then
      // works without any prompt (`SYSTEM_MESSAGE` in the transcript). Those
      // updates used to be buffered and thrown away, so the session looked
      // idle and its transcript looked cut short while agy was working.
      const transcriptPath = agyTranscriptPath(
        sessionId,
        this.dataDir ?? resolveAgyDataDir(),
      );
      if (resumeId) {
        state.turnEndStep =
          (await readAgyTranscriptTail(transcriptPath))?.stepIndex ?? null;
      }
      const messages = queue.generator();
      let pendingMessage:
        | Promise<IteratorResult<QueuedUserMessage>>
        | undefined;
      let arrived: IteratorResult<QueuedUserMessage> | undefined;
      const takeQueuedPrompt = (): QueuedUserMessage | undefined => {
        if (!arrived || arrived.done) return undefined;
        const message = arrived.value;
        arrived = undefined;
        pendingMessage = undefined;
        return message;
      };
      while (!signal.aborted) {
        const modeChange = takePermissionModeChange(state);
        if (modeChange) yield modeChange;
        if (!pendingMessage) {
          const next = messages.next();
          pendingMessage = next;
          void next.then((result) => {
            if (pendingMessage === next) arrived = result;
          });
        }
        yield* this.drainIdleSubagentUpdates(updateQueue, sessionId, state);
        if (!(await this.hasAgentWork(updateQueue, state, transcriptPath))) {
          const woke = await Promise.race([
            pendingMessage.then((result) => ({ result })),
            new Promise<null>((resolve) => {
              wakeIdle = () => resolve(null);
            }),
          ]);
          wakeIdle = null;
          if (!woke) continue;
          pendingMessage = undefined;
          arrived = undefined;
          if (woke.result.done || signal.aborted) break;
          if (!mcpReadyChecked) {
            mcpReadyChecked = true;
            const coldServer = getAgyClientLanguageServer(client);
            if (coldServer && client.isAlive()) {
              await waitForAgyMcpServersReady(coldServer, {
                signal,
                isAlive: () => client.isAlive(),
              });
            }
          }
          if (signal.aborted) break;
          yield* this.sendPrompt(client, sessionId, woke.result.value, state);
          state.promptActive = true;
          try {
            yield* this.streamTurn(
              client,
              sessionId,
              updateQueue,
              signal,
              state,
              transcriptPath,
            );
          } finally {
            state.promptActive = false;
            state.prompt = null;
            state.turnEndedAt = Date.now();
            if (state.backgroundUnits.size > 0) {
              const latest = (await readAgyTranscriptTail(transcriptPath))
                ?.stepIndex;
              if (latest !== undefined) state.turnEndStep = latest;
            }
          }
          continue;
        }

        // agy started a turn on its own.
        const tail = await readAgyTranscriptTail(transcriptPath);
        log.info(
          {
            event: "agy_agent_initiated_turn",
            sessionId,
            baselineStep: tail?.stepIndex ?? null,
          },
          "Antigravity started a turn without a Yep prompt",
        );
        state.agentTurn = {
          baselineStep: tail?.stepIndex ?? null,
          lastUpdateAt: Date.now(),
          cancelled: false,
        };
        state.promptActive = true;
        yield {
          type: "system",
          subtype: "turn_started",
          session_id: sessionId,
          origin: "agent",
        } as SDKMessage;
        try {
          yield* this.streamTurn(
            client,
            sessionId,
            updateQueue,
            signal,
            state,
            transcriptPath,
            takeQueuedPrompt,
          );
        } finally {
          state.promptActive = false;
          state.prompt = null;
          state.agentTurn = null;
          state.turnEndedAt = Date.now();
          if (state.backgroundUnits.size > 0) {
            const latest = (await readAgyTranscriptTail(transcriptPath))
              ?.stepIndex;
            if (latest !== undefined) state.turnEndStep = latest;
          }
        }
      }
    } catch (error) {
      if (signal.aborted) return;
      const authRequired = isAuthRequiredError(error);
      const upstreamFailure = authRequired ? getAgyUpstreamFailure() : null;
      log.error(
        { err: error, authRequired, upstreamFailure, unannouncedForkId },
        "Antigravity ACP session failed",
      );
      if (unannouncedForkId) {
        // The fork already exists in agy's store. Announce it so Yep records
        // the edit-fork lineage and the failure lands on that branch;
        // otherwise the copy shows up as a separate, unowned session.
        yield {
          type: "system",
          subtype: "init",
          session_id: unannouncedForkId,
          cwd: options.cwd,
          model: options.model,
          reasoningEffort: options.reasoningEffort,
        } as SDKMessage;
      }
      yield {
        type: "error",
        error: upstreamFailure
          ? agyProxyUnavailableMessage(upstreamFailure)
          : authRequired
            ? AGY_AUTH_REQUIRED_MESSAGE
            : error instanceof Error
              ? error.message
              : isRecord(error) && typeof error.message === "string"
                ? error.message
                : String(error),
        ...(upstreamFailure
          ? { errorCode: "agy.proxy_unavailable" }
          : authRequired
            ? { errorCode: "agy.auth_required" }
            : {}),
      } as SDKMessage;
    } finally {
      cleanupAgyLanguageServerLaunch(pendingColdLaunch);
      pendingColdLaunch = null;
      queue.close();
      clientHolder.client.close();
    }
  }

  /**
   * Attach to an existing conversation (takeover). `session/resume`
   * attaches without replay; `session/load` is the fallback. Never start a
   * new conversation instead: taking over must continue the same one or
   * fail visibly.
   */
  private async attachSession(
    client: ACPClient,
    sessionId: string,
    cwd: string,
  ): Promise<string> {
    try {
      return await client.resumeSession(sessionId, cwd);
    } catch (resumeError) {
      if (isAuthRequiredError(resumeError)) throw resumeError;
      log.warn(
        { err: resumeError, sessionId },
        "Antigravity session/resume failed; trying session/load",
      );
      await client.loadSession(sessionId, cwd);
      return sessionId;
    }
  }

  private async applyPermissionMode(
    client: ACPClient,
    sessionId: string,
    mode: PermissionMode,
    state?: AgySessionState,
  ): Promise<PermissionMode> {
    const modes = client.getSessionModes(sessionId);
    const available = modes?.availableModes.map((entry) => entry.id);
    const target = toAgyMode(mode, available);
    if (mode === "auto" && target !== "auto") {
      log.info(
        { sessionId },
        "Antigravity auto mode is unavailable for this account; using default",
      );
    }
    const effectiveMode = fromAgyMode(target, mode);
    if (modes?.currentModeId === target) return effectiveMode;
    const pending = { target, effective: effectiveMode };
    if (state) state.pendingMode = pending;
    try {
      await client.setSessionMode(sessionId, target);
      if (modes) modes.currentModeId = target;
      return effectiveMode;
    } finally {
      if (state?.pendingMode === pending) {
        state.pendingMode = undefined;
      }
    }
  }

  private async applyModel(
    client: ACPClient,
    sessionId: string,
    model: string,
    reasoningEffort: string | undefined,
  ): Promise<void> {
    await applyAgyModel(client, sessionId, model, reasoningEffort);
  }

  /**
   * Stream one turn. The owning prompt can change mid-turn (steering); the
   * turn ends when the newest prompt has resolved and its updates drained.
   *
   * A turn agy started on its own (`state.agentTurn`) has no prompt until the
   * user steers into it. agy sends no end-of-turn signal for it, so it ends
   * when ACP has gone quiet and the transcript's newest step hands control
   * back (see {@link readAgyTranscriptTail}).
   */
  private async *streamTurn(
    client: ACPClient,
    sessionId: string,
    updateQueue: SessionNotification[],
    signal: AbortSignal,
    state: AgySessionState,
    transcriptPath: string,
    takeQueuedPrompt?: () => QueuedUserMessage | undefined,
  ): AsyncIterableIterator<SDKMessage> {
    const seen = state.toolSeen;
    let text = "";
    let textId: string | null = null;
    let textDirty = false;
    let thinking = "";
    let thinkingId: string | null = null;
    let thinkingDirty = false;
    let lastTailCheck = 0;
    let agentSettled = false;
    // Calls this turn opened. Only a turn that ends normally leaves calls
    // running in the background; after a cancel, refusal or failure they
    // will never report back, so they must not count as background work.
    const turnCalls = new Set<string>();
    const turnCallNames = new Map<string, string>();
    const turnBackgroundUnits = new Set<string>();
    const dropTurnCalls = () => {
      for (const id of turnCalls) state.openCalls.delete(id);
      for (const key of turnBackgroundUnits) state.backgroundUnits.delete(key);
    };
    const dropNonBackgroundTurnCalls = () => {
      for (const id of turnCalls) {
        const name = turnCallNames.get(id);
        if (
          name &&
          name !== "tool" &&
          !AGY_BACKGROUND_CAPABLE_TOOLS.has(name)
        ) {
          state.openCalls.delete(id);
        }
      }
    };

    const flushThinking = function* (): Generator<SDKMessage> {
      if (thinking && thinkingDirty) {
        yield thinkingMessage(sessionId, thinkingId, thinking);
      }
      thinking = "";
      thinkingId = null;
      thinkingDirty = false;
    };
    const flushText = function* (): Generator<SDKMessage> {
      if (text && textDirty) yield textMessage(sessionId, textId, text);
      text = "";
      textId = null;
      textDirty = false;
    };

    let owner = state.prompt;
    while (!signal.aborted) {
      const modeChange = takePermissionModeChange(state);
      if (modeChange) yield modeChange;
      owner = state.prompt;
      if (owner?.done && updateQueue.length === 0) {
        // Stop admitting steers before any await: a later prompt must start
        // a new turn instead of attaching to one that is finishing.
        state.promptActive = false;
        break;
      }
      const agentTurn = !owner ? state.agentTurn : null;
      if (agentTurn) {
        if (agentTurn.cancelled) {
          state.promptActive = false;
          break;
        }
        // A prompt that reached the queue just before this turn was noticed
        // joins it, like a steer.
        const queued = takeQueuedPrompt?.();
        if (queued) {
          yield* this.sendPrompt(client, sessionId, queued, state);
          continue;
        }
        const now = Date.now();
        const quiet = now - agentTurn.lastUpdateAt;
        if (
          updateQueue.length === 0 &&
          quiet >= AGY_SETTLE_QUIET_MS &&
          now - lastTailCheck >= 500
        ) {
          lastTailCheck = now;
          const tail = await readAgyTranscriptTail(transcriptPath);
          const newer =
            agentTurn.baselineStep === null ||
            (tail !== null && tail.stepIndex > agentTurn.baselineStep);
          if (
            (tail?.yielded &&
              (newer || quiet >= AGY_SETTLE_FALLBACK_QUIET_MS)) ||
            quiet >= AGY_SETTLE_MAX_QUIET_MS
          ) {
            if (!state.prompt) {
              state.promptActive = false;
              agentSettled = true;
              break;
            }
            continue;
          }
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
      while (updateQueue.length > 0) {
        const notification = updateQueue.shift();
        if (!notification || notification.sessionId !== sessionId) continue;
        const update = notification.update;
        const bridgedSubagent = isAgyBridgedSubagentUpdate(
          notification,
          sessionId,
        );
        if (
          state.agentTurn &&
          isAgyWorkUpdate(notification) &&
          !bridgedSubagent
        ) {
          state.agentTurn.lastUpdateAt = Date.now();
        }
        if (
          update.sessionUpdate === "agent_thought_chunk" &&
          update.content.type === "text"
        ) {
          yield* flushText();
          thinking += update.content.text;
          thinkingId ??= randomUUID();
          thinkingDirty = true;
          continue;
        }
        if (
          update.sessionUpdate === "agent_message_chunk" &&
          update.content.type === "text"
        ) {
          yield* flushThinking();
          text += update.content.text;
          textId ??= randomUUID();
          textDirty = true;
          continue;
        }
        if (
          update.sessionUpdate === "tool_call" ||
          update.sessionUpdate === "tool_call_update"
        ) {
          const status = update.status as string | undefined;
          if (bridgedSubagent) {
            yield* this.emitBridgedSubagentToolUpdate(update, sessionId, state);
            continue;
          }
          const nativeName = agyNativeToolName(update, state.toolNames);
          if (nativeName && nativeName !== "tool") {
            turnCallNames.set(update.toolCallId, nativeName);
          }
          const startedAtMs = state.openCalls.get(update.toolCallId);
          if (
            status === "completed" ||
            status === "failed" ||
            isAgyCancelledCallStatus(status)
          ) {
            state.openCalls.delete(update.toolCallId);
            if (status === "completed") {
              const resolvedName =
                turnCallNames.get(update.toolCallId) ??
                seen.get(update.toolCallId)?.name ??
                nativeName;
              const rawInput =
                agyToolRawInput(update) ??
                parseSeenInput(seen.get(update.toolCallId)?.input);
              recordAgyBackgroundUnitOnCompletion(
                update.toolCallId,
                resolvedName,
                rawInput,
                update,
                state.backgroundUnits,
                turnBackgroundUnits,
              );
            }
          } else if (
            !state.openCalls.has(update.toolCallId) &&
            !state.cancelledCalls.has(update.toolCallId)
          ) {
            state.openCalls.set(update.toolCallId, Date.now());
            turnCalls.add(update.toolCallId);
          }
          const converted = convertAgyUpdate(
            update,
            sessionId,
            seen,
            state.toolNames,
            startedAtMs,
          );
          if (converted.length > 0) {
            yield* flushThinking();
            yield* flushText();
            yield* converted;
          }
          continue;
        }
        const converted = convertAgyUpdate(
          update,
          sessionId,
          seen,
          state.toolNames,
        );
        if (converted.length > 0) {
          yield* flushThinking();
          yield* flushText();
          yield* converted;
        }
      }
      if (thinkingDirty && thinking) {
        yield thinkingMessage(sessionId, thinkingId, thinking);
        thinkingDirty = false;
      }
      if (textDirty && text) {
        yield textMessage(sessionId, textId, text);
        textDirty = false;
      }
    }
    if (thinkingDirty && thinking) {
      yield thinkingMessage(sessionId, thinkingId, thinking);
    }
    if (textDirty && text) yield textMessage(sessionId, textId, text);
    const settleTurnBackgroundWork = async () => {
      dropNonBackgroundTurnCalls();
      if (state.backgroundUnits.size > 0) {
        const recentSteps = await readAgyTranscriptStepsAfter(
          transcriptPath,
          state.turnEndStep,
        );
        reconcileAgyBackgroundUnitsFromTranscript(
          recentSteps,
          state.backgroundUnits,
        );
        const newest = recentSteps.at(-1)?.stepIndex;
        if (newest !== undefined) state.turnEndStep = newest;
      }
    };
    if (!owner) {
      const agentTurn = state.agentTurn;
      if (!agentTurn || signal.aborted) return;
      if (!agentSettled && !agentTurn.cancelled) return;
      if (agentTurn.cancelled) dropTurnCalls();
      else await settleTurnBackgroundWork();
      yield {
        type: "result",
        session_id: sessionId,
        turnStatus: agentTurn.cancelled ? "interrupted" : "completed",
      } as SDKMessage;
      return;
    }

    try {
      const result = await owner.promise;
      if (result.stopReason === "cancelled" || result.stopReason === "refusal")
        dropTurnCalls();
      else await settleTurnBackgroundWork();
      if (result.stopReason === "refusal") {
        yield {
          type: "error",
          session_id: sessionId,
          error:
            "Antigravity did not complete the turn: the request was refused.",
          errorCode: "agy.acp.refusal",
        } as SDKMessage;
      }
      if (!signal.aborted) {
        yield {
          type: "result",
          session_id: sessionId,
          turnStatus:
            result.stopReason === "cancelled"
              ? "interrupted"
              : result.stopReason === "refusal"
                ? "failed"
                : "completed",
          ...(result.stopReason === "refusal" ? { is_error: true } : {}),
        } as SDKMessage;
      }
    } catch (error) {
      dropTurnCalls();
      if (signal.aborted) return;
      yield {
        type: "error",
        session_id: sessionId,
        error: isAuthRequiredError(error)
          ? AGY_AUTH_REQUIRED_MESSAGE
          : error instanceof Error
            ? error.message
            : isRecord(error) && typeof error.message === "string"
              ? error.message
              : String(error),
      } as SDKMessage;
      yield {
        type: "result",
        session_id: sessionId,
        turnStatus: "failed",
        is_error: true,
      } as SDKMessage;
    }
  }

  /**
   * Send one queued user message as a prompt and make it the turn's owner.
   * Used for a fresh turn and for a prompt that joins a turn agy started.
   */
  private async *sendPrompt(
    client: ACPClient,
    sessionId: string,
    message: QueuedUserMessage,
    state: AgySessionState,
  ): AsyncGenerator<SDKMessage> {
    const { internalPrompt, publicPrompt } = getUserPromptProjection(message);
    const userUuid = (message as { uuid?: string }).uuid ?? randomUUID();
    yield {
      type: "user",
      uuid: userUuid,
      session_id: sessionId,
      message: { role: "user", content: publicPrompt },
    } as SDKMessage;
    const blocks = await this.buildPromptBlocks(message, internalPrompt);
    state.prompt = trackPrompt(client.prompt(sessionId, blocks));
  }

  private *emitBridgedSubagentToolUpdate(
    update: Extract<
      SessionUpdate,
      { sessionUpdate: "tool_call" | "tool_call_update" }
    >,
    sessionId: string,
    state: AgySessionState,
  ): Generator<SDKMessage> {
    const status = update.status as string | undefined;
    const startedAtMs = state.subagentOpenCalls.get(update.toolCallId);
    if (
      status === "completed" ||
      status === "failed" ||
      isAgyCancelledCallStatus(status)
    ) {
      state.subagentOpenCalls.delete(update.toolCallId);
    } else if (
      !state.subagentOpenCalls.has(update.toolCallId) &&
      !state.cancelledCalls.has(update.toolCallId)
    ) {
      state.subagentOpenCalls.set(update.toolCallId, Date.now());
    }
    yield* convertAgyUpdate(
      update,
      sessionId,
      state.toolSeen,
      state.toolNames,
      startedAtMs,
    );
  }

  /**
   * Forward bridged child subagent tool updates that arrive while the parent
   * session is idle (e.g. a Swarm worker calling an MCP tool after the
   * coordinator finished its turn) without opening a parent `agentTurn`.
   */
  private *drainIdleSubagentUpdates(
    updateQueue: SessionNotification[],
    sessionId: string,
    state: AgySessionState,
  ): Generator<SDKMessage> {
    for (let index = 0; index < updateQueue.length; ) {
      const notification = updateQueue[index];
      if (
        !notification ||
        notification.sessionId !== sessionId ||
        !isAgyBridgedSubagentUpdate(notification, sessionId)
      ) {
        index += 1;
        continue;
      }
      updateQueue.splice(index, 1);
      const update = notification.update;
      if (
        update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update"
      ) {
        yield* this.emitBridgedSubagentToolUpdate(update, sessionId, state);
      }
    }
  }

  /**
   * Drop what cannot mean agy is working: status metadata, and the text of
   * a turn that just ended (agy can resolve the prompt before its last
   * chunks). True when real work is left, i.e. agy started a turn itself.
   */
  private async hasAgentWork(
    updateQueue: SessionNotification[],
    state: AgySessionState,
    transcriptPath: string,
  ): Promise<boolean> {
    let inGrace = Date.now() - state.turnEndedAt < AGY_STRAGGLER_GRACE_MS;
    if (
      inGrace &&
      state.backgroundUnits.size > 0 &&
      updateQueue.some(
        (n) => n.sessionId === state.sessionId && isAgyTextUpdate(n),
      )
    ) {
      const wakeMessages = await readAgyRecentSystemMessages(
        transcriptPath,
        state.turnEndStep,
      );
      if (wakeMessages.length > 0) {
        inGrace = false;
        state.turnEndedAt = 0;
      }
    }
    for (let index = 0; index < updateQueue.length; ) {
      const notification = updateQueue[index];
      const update = notification?.update;
      const straggler =
        inGrace &&
        (isAgyTextUpdate(notification as SessionNotification) ||
          (update?.sessionUpdate === "tool_call_update" &&
            !state.openCalls.has(update.toolCallId)));
      if (
        !notification ||
        notification.sessionId !== state.sessionId ||
        !isAgyWorkUpdate(notification) ||
        isAgyBridgedSubagentUpdate(notification, state.sessionId) ||
        straggler
      ) {
        updateQueue.splice(index, 1);
        continue;
      }
      index += 1;
    }
    return updateQueue.length > 0;
  }

  /**
   * Route agy tool approvals through Yep. agy already applied its own mode
   * and permission rules before asking, so Yep only re-applies its policy
   * for bypassPermissions (agy has no per-session "skip everything" mode).
   */
  private async handlePermissionRequest(
    request: RequestPermissionRequest,
    options: StartSessionOptions,
    signal: AbortSignal,
    state: AgySessionState,
  ): Promise<RequestPermissionResponse> {
    if (!options.onToolApproval) return { outcome: { outcome: "cancelled" } };
    const toolCall = request.toolCall;
    const nativeName = agyNativeToolName(toolCall, state.toolNames);
    const raw = agyToolRawInput(toolCall);
    const toolName = canonicalizeAgyToolName(nativeName, raw);
    const hasAllowAlways = request.options.some(
      (option) => option.kind === "allow_always",
    );
    const isEditTool = toolName === "Edit" || toolName === "Write";
    // Expose ACP `allow_always` when agy offers a persistent rule, and suppress
    // non-edit persistent buttons when agy only offers `allow_once`; for Edit/
    // Write without `allow_always`, leave approvalKind unset so ToolApprovalPanel
    // still offers "Allow and switch to accept edits".
    const useAcpApprovalKind = hasAllowAlways || !isEditTool;
    const input = {
      ...normalizeAgyToolArguments(nativeName, raw),
      ...(toolCall.locations ? { locations: toolCall.locations } : {}),
      ...(useAcpApprovalKind
        ? {
            approvalKind: "acp_tool_call",
            acpPermissionOptions: request.options.map(
              ({ optionId, name, kind }) => ({
                optionId,
                name,
                kind,
              }),
            ),
          }
        : {}),
    };
    const result = await options.onToolApproval(toolName, input, {
      signal,
      requestMethod: "session/request_permission",
      respectProviderDecision: state.permissionMode !== "bypassPermissions",
    });
    return convertAgyApproval(result, request);
  }

  /** `ask_question` through ACP form elicitation. */
  private async handleElicitation(
    request: CreateElicitationRequest,
    options: StartSessionOptions,
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    if (!options.onToolApproval || request.mode !== "form") {
      return { action: "decline" };
    }
    const plan = planAgyQuestionnaire(
      (request as { requestedSchema?: unknown }).requestedSchema,
      request.message,
    );
    if (!plan) {
      log.warn("Antigravity question schema was not understood");
      return { action: "decline" };
    }
    const result = await options.onToolApproval(
      "AskUserQuestion",
      { questions: plan.questions },
      { signal, respectProviderDecision: true },
    );
    if (result.behavior !== "allow") return { action: "decline" };
    const answers = isRecord(result.updatedInput)
      ? result.updatedInput.answers
      : undefined;
    if (!isRecord(answers)) return { action: "cancel" };
    return {
      action: "accept",
      content: buildAgyElicitationContent(plan, answers),
    } as CreateElicitationResponse;
  }

  private async buildPromptBlocks(
    message: unknown,
    text: string,
  ): Promise<ContentBlock[]> {
    const blocks: ContentBlock[] = [{ type: "text", text }];
    if (!isRecord(message)) return blocks;
    const seen = new Set<string>();
    const content = isRecord(message.message)
      ? message.message.content
      : undefined;
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!isRecord(block) || block.type !== "image") continue;
        const source = isRecord(block.source) ? block.source : undefined;
        if (source?.type !== "base64" || typeof source.data !== "string") {
          continue;
        }
        seen.add(source.data);
        blocks.push({
          type: "image",
          mimeType:
            typeof source.media_type === "string"
              ? source.media_type
              : "image/png",
          data: source.data,
        });
      }
    }
    const attachments = Array.isArray(message.attachments)
      ? message.attachments
      : [];
    for (const attachment of attachments) {
      if (!isRecord(attachment) || typeof attachment.path !== "string") {
        continue;
      }
      const path = attachment.path;
      const mimeType =
        typeof attachment.mimeType === "string" ? attachment.mimeType : "";
      if (mimeType.startsWith("image/")) {
        try {
          const data = (await readFile(path)).toString("base64");
          if (!seen.has(data)) {
            seen.add(data);
            blocks.push({ type: "image", mimeType, data });
          }
          continue;
        } catch {
          // Fall through: the path still reaches agy as a resource link.
        }
      }
      blocks.push({
        type: "resource_link",
        uri: pathToFileURL(path).href,
        name:
          (typeof attachment.originalName === "string"
            ? attachment.originalName
            : undefined) ?? basename(path),
        ...(mimeType ? { mimeType } : {}),
      });
    }
    return blocks;
  }

  private async findAgyPath(): Promise<string | null> {
    return findAgyPath(this.agyPath);
  }
}

export function convertAgyApproval(
  result: ToolApprovalResult,
  request: RequestPermissionRequest,
): RequestPermissionResponse {
  if (result.behavior === "allow") {
    const preferAlways = result.providerDecision === "approve_always";
    const primary = preferAlways ? "allow_always" : "allow_once";
    const allow =
      request.options.find((option) => option.kind === primary) ??
      (preferAlways
        ? request.options.find((option) => option.kind === "allow_once")
        : undefined);
    return allow
      ? { outcome: { outcome: "selected", optionId: allow.optionId } }
      : { outcome: { outcome: "cancelled" } };
  }
  const reject = request.options.find(
    (option) =>
      option.kind === "reject_once" || option.kind === "reject_always",
  );
  return reject
    ? { outcome: { outcome: "selected", optionId: reject.optionId } }
    : { outcome: { outcome: "cancelled" } };
}

/**
 * Hosts agy must reach directly even when a proxy is configured: its ACP
 * transport and any locally routed endpoint run on this machine.
 */
export { DEFAULT_AGY_NO_PROXY } from "./agy-network.js";

/**
 * agy is a static binary, but services launched by launchd do not inherit
 * the shell PATH that holds `~/.local/bin`; agy's own subprocesses (git,
 * shell commands) need a sensible PATH.
 *
 * agy's model traffic is Google-bound, so a host that wants it on a specific
 * exit sets `YEP_AGY_PROXY` (see `scripts/install-launchagents.sh`). agy is
 * then pointed at a loopback split proxy (`agy-network.ts`): only Google
 * endpoints use `YEP_AGY_PROXY`, while the tools and MCP servers agy starts,
 * which inherit the variable, keep this machine's direct network. Generic
 * HTTP/ALL proxy variables are cleared for the same reason. Pi's Google AI
 * Ultra traffic uses the same splitter. Without the opt-in nothing is
 * rewritten here.
 */
export async function agySpawnEnv(
  agyPath: string,
): Promise<Record<string, string>> {
  const binDir = dirname(agyPath);
  const current = process.env.PATH ?? "";
  const parts = current.split(delimiter);
  const env: Record<string, string> = {
    PATH: parts.includes(binDir)
      ? current
      : current
        ? `${binDir}${delimiter}${current}`
        : binDir,
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
  return { ...env, ...(await googleSplitProxyEnv()) };
}

let cachedAgyPath: { at: number; path: string | null } | null = null;

export async function findAgyPath(explicit?: string): Promise<string | null> {
  const candidates = [explicit, process.env.AGY_PATH?.trim()].filter(
    (value): value is string => Boolean(value),
  );
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  if (cachedAgyPath && Date.now() - cachedAgyPath.at < 60_000) {
    return cachedAgyPath.path;
  }
  const remember = (path: string | null) => {
    cachedAgyPath = { at: Date.now(), path };
    return path;
  };
  const home = homedir();
  const common = [
    join(home, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
  for (const path of common) {
    if (existsSync(path)) return remember(path);
  }
  try {
    const [command, ...args] = whichCommand("agy").split(" ");
    if (command) {
      const { stdout } = await execFileAsync(command, args, {
        encoding: "utf-8",
      });
      const result = stdout.trim().split("\n")[0]?.trim();
      if (result && existsSync(result)) return remember(result);
    }
  } catch {
    // Not on PATH (typical for launchd services).
  }
  return remember(null);
}

export const agyProvider = new AgyProvider();
