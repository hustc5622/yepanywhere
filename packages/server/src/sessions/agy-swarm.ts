/**
 * Read-only Antigravity CLI (`agy`) Native Swarm & Subagent tree resolver.
 *
 * Reads on-disk state under `~/.gemini/antigravity-cli/` without mutating any
 * provider file or SQLite WAL mtime:
 * - `brain/<coordId>/.system_generated/swarm/members.json`
 * - `brain/<coordId>/.system_generated/swarm/board.jsonl`
 * - `brain/<coordId>/.system_generated/swarm/plan.json`
 * - `brain/<coordId>/.system_generated/swarm/view.json` (or narrator `swarm_view/view.json`)
 * - `brain/<memberId>/.system_generated/logs/transcript_full.jsonl`
 * - `conversation_summaries.db` (`parent_conversation_id`, opened `{ readOnly: true }`)
 */

import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { basename, join, resolve as resolvePath, sep } from "node:path";
import {
  type AgentMapping,
  type AgentStatus,
  type AgySwarmBoardControl,
  type AgySwarmBoardMessage,
  type AgySwarmChannelInfo,
  type AgySwarmMemberState,
  type AgySwarmMemberSummary,
  type AgySwarmOverview,
  type AgySwarmSnapshotResponse,
  type BackgroundWorkItem,
  type SubagentStatus,
  formatAgyModelLabel,
} from "@yep-anywhere/shared";
import { isHiddenAgySideSession } from "../side-conversations/agy-registry.js";
import { withSqliteDatabase } from "../sqlite/query.js";
import {
  AGY_DATA_DIR,
  agyTranscriptPath,
  parseAgyTime,
  parseAgyTranscriptSteps,
  readAgyStepCallIds,
} from "./agy-store.js";
import { cleanAgyToolOutput } from "./agy-tools.js";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_EXTRACT_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const V1_ACTOR_RE =
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

const AUXILIARY_ROLE_NAME_RE = /^(?:narrator|monitor)(?:-\d+)?$/i;
const NARRATOR_NAME_RE = /^narrator(?:-(\d+))?$/i;
const QUOTA_ERROR_RE =
  /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;

const VIEW_JSON_MAX_BYTES = 64 * 1024;
const PLAN_JSON_MAX_BYTES = 256 * 1024;
const ROSTER_MAX_BYTES = 2 * 1024 * 1024;
const BOARD_MAX_BYTES = 16 * 1024 * 1024;
const TRANSCRIPT_TAIL_WINDOW_BYTES = 256 * 1024;
const TRANSCRIPT_MAX_TAIL_BYTES = 2 * 1024 * 1024;
const DEFAULT_BOARD_LIMIT = 200;
const STEP_ERROR_SETTLE_MS = 60_000;
const RECENT_ROSTER_START_GRACE_MS = 60_000;
const RECENT_BOARD_WAKE_GRACE_MS = 60_000;
const DEFAULT_SWARM_ACTIVE_MAX_AGE_MS = 15 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function asNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  return undefined;
}

function isValidAgyConversationId(id: string): boolean {
  if (!id || id.includes("..")) return false;
  if (UUID_RE.test(id)) return true;
  if (!id.startsWith("v1/")) return false;
  const parts = id.split("/");
  return (
    parts.length === 4 &&
    V1_REALM_RE.test(parts[1] ?? "") &&
    V1_ACTOR_RE.test(parts[2] ?? "") &&
    V1_LEAF_RE.test(parts[3] ?? "")
  );
}

function safeBrainPath(
  dataDir: string,
  conversationId: string,
  ...segments: string[]
): string | null {
  if (!isValidAgyConversationId(conversationId)) return null;
  const brainRoot = resolvePath(dataDir, "brain");
  const convRoot = resolvePath(brainRoot, ...conversationId.split("/"));
  const prefix = brainRoot.endsWith(sep) ? brainRoot : `${brainRoot}${sep}`;
  if (!convRoot.startsWith(prefix)) return null;
  const target = join(convRoot, ...segments);
  try {
    const realBrain = realpathSync(brainRoot);
    const realBrainPrefix = realBrain.endsWith(sep)
      ? realBrain
      : `${realBrain}${sep}`;
    const realTarget = realpathSync(target);
    if (!realTarget.startsWith(realBrainPrefix)) return null;
    return target;
  } catch {
    return null;
  }
}

interface FileStatStamp {
  mtimeMs: number;
  size: number;
  ino: number;
}

function statStamp(filePath: string): FileStatStamp | null {
  try {
    const s = statSync(filePath);
    if (!s.isFile()) return null;
    return { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino };
  } catch {
    return null;
  }
}

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, maxEntries: number) {
  map.delete(key);
  map.set(key, value);
  if (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

const textFileCache = new Map<string, { key: string; text: string }>();

function readTextCachedSync(
  filePath: string | null,
  maxBytes: number,
): { text: string | null; mtimeMs: number; size: number; tooLarge?: boolean } {
  if (!filePath) return { text: null, mtimeMs: 0, size: -1 };
  const stamp = statStamp(filePath);
  if (!stamp) {
    textFileCache.delete(filePath);
    return { text: null, mtimeMs: 0, size: -1 };
  }
  if (stamp.size > maxBytes) {
    textFileCache.delete(filePath);
    return {
      text: null,
      mtimeMs: stamp.mtimeMs,
      size: stamp.size,
      tooLarge: true,
    };
  }
  const key = `${stamp.mtimeMs}:${stamp.size}:${stamp.ino}`;
  const cached = textFileCache.get(filePath);
  if (cached && cached.key === key) {
    lruSet(textFileCache, filePath, cached, 256);
    return { text: cached.text, mtimeMs: stamp.mtimeMs, size: stamp.size };
  }
  try {
    const text = readFileSync(filePath, "utf8");
    lruSet(textFileCache, filePath, { key, text }, 256);
    return { text, mtimeMs: stamp.mtimeMs, size: stamp.size };
  } catch {
    return { text: null, mtimeMs: stamp.mtimeMs, size: stamp.size };
  }
}

// =============================================================================
// Roster & Role Classification
// =============================================================================

export interface RawAgySwarmMember {
  conversation_id?: string;
  role?: string;
  desired_state?: string;
  desired_model?: string;
  applied_model?: string;
  model?: string;
  workspace_mode?: string;
  channels?: string[];
  phase?: string;
  wake_mode?: string;
  wait_since?: number;
  last_read_seq?: number;
  killed?: boolean;
}

interface ParsedRoster {
  title: string | null;
  members: Record<string, RawAgySwarmMember>;
  mtimeMs: number;
}

function readSwarmRosterSync(
  sessionId: string,
  dataDir: string,
): ParsedRoster | null {
  const membersPath = safeBrainPath(
    dataDir,
    sessionId,
    ".system_generated",
    "swarm",
    "members.json",
  );
  const { text, mtimeMs } = readTextCachedSync(membersPath, ROSTER_MAX_BYTES);
  if (text === null) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed)) return null;
    const rawMembers = isRecord(parsed.members) ? parsed.members : {};
    const members: Record<string, RawAgySwarmMember> = {};
    for (const [name, entry] of Object.entries(rawMembers)) {
      if (!name || !isRecord(entry)) continue;
      members[name] = entry as RawAgySwarmMember;
    }
    const title =
      typeof parsed.title === "string" && parsed.title.trim()
        ? parsed.title.trim()
        : null;
    return { title, members, mtimeMs };
  } catch {
    return null;
  }
}

export function classifyAgySwarmRole(
  name: string,
  member?: RawAgySwarmMember,
): { role: string; isAuxiliaryRole: boolean } {
  const rawRole = typeof member?.role === "string" ? member.role.trim() : "";
  let role = rawRole;
  if (!role || role === "worker") {
    const auxMatch = /^(narrator|monitor)(?:-\d+)?$/i.exec(name);
    if (auxMatch?.[1]) {
      role = auxMatch[1].toLowerCase();
    } else {
      role = rawRole || "worker";
    }
  }
  const isAuxiliaryRole =
    (Boolean(role) && role !== "worker" && role !== "coordinator") ||
    AUXILIARY_ROLE_NAME_RE.test(name);
  return { role, isAuxiliaryRole };
}

// =============================================================================
// Member Transcript Tail Summary (Cached, Bounded Read)
// =============================================================================

export interface AgyMemberTranscriptSummary {
  stepCount: number;
  toolUseCount: number;
  totalTokens: number;
  idle: boolean;
  activity?: string;
  errorMessage?: string;
  quotaExhausted?: boolean;
  model?: string;
  updatedAtMs: number;
}

interface MemberSummaryCacheEntry {
  key: string;
  summary: AgyMemberTranscriptSummary | null;
  pendingToolError?: { text: string; mtimeMs: number };
}

const memberSummaryCache = new Map<string, MemberSummaryCacheEntry>();

const BOARD_TOOL_ACTIVITY: Record<string, string> = {
  swarm_wait: "Waiting for posts",
  read_board: "Reading the board",
  post_message: "Posting to the board",
};

function oneLine(value: string, maxLen = 96): string {
  const compact = value
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  return compact.length > maxLen
    ? `${compact.slice(0, maxLen - 1).trimEnd()}…`
    : compact;
}

function unquoteArg(value: unknown): string {
  if (typeof value !== "string") return value == null ? "" : String(value);
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return String(JSON.parse(trimmed));
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function describeToolCall(call: {
  name: string;
  args: Record<string, unknown>;
}): string {
  const name = call.name;
  if (!name) return "";
  if (BOARD_TOOL_ACTIVITY[name]) return BOARD_TOOL_ACTIVITY[name] ?? name;
  const summary =
    unquoteArg(call.args.toolSummary) || unquoteArg(call.args.toolAction);
  if (summary) return oneLine(summary);
  const filePath = unquoteArg(
    call.args.Path ?? call.args.AbsolutePath ?? call.args.TargetFile,
  );
  if (filePath) {
    const verb =
      name === "read_file" || name === "view_file"
        ? "Read"
        : name === "write_file" || name === "write_to_file"
          ? "Write"
          : name === "edit_file" ||
              name === "replace_file_content" ||
              name === "multi_replace_file_content"
            ? "Edit"
            : null;
    if (verb) return `${verb} ${basename(filePath)}`;
  }
  if (
    (name === "grep_search" || name === "code_search") &&
    (call.args.Query || call.args.Pattern)
  ) {
    return oneLine(
      `Search ${unquoteArg(call.args.Query ?? call.args.Pattern)}`,
    );
  }
  if (name === "swarm" && call.args.action) {
    return oneLine(
      `swarm ${unquoteArg(call.args.action)} ${unquoteArg(call.args.name)}`,
    );
  }
  return name;
}

function extractThinkingHeading(thinking: string | undefined): string {
  if (!thinking) return "";
  const matches = [
    ...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/gu),
  ];
  const last = matches.at(-1)?.[1];
  return last ? oneLine(last) : "";
}

function readTailTextSync(
  filePath: string,
  size: number,
  maxBytes: number,
): string {
  let fd = -1;
  try {
    fd = openSync(filePath, "r");
    const start = Math.max(0, size - maxBytes);
    const readLen = size - start;
    if (readLen <= 0) return "";
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = readSync(fd, buf, offset, readLen - offset, start + offset);
      if (n <= 0) break;
      offset += n;
    }
    let text = buf.toString("utf8", 0, offset);
    if (start > 0) {
      const firstNl = text.indexOf("\n");
      text = firstNl >= 0 ? text.slice(firstNl + 1) : "";
    }
    return text;
  } catch {
    return "";
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

export function summarizeAgyMemberTranscriptSync(
  conversationId: string,
  dataDir: string = AGY_DATA_DIR,
): AgyMemberTranscriptSummary | null {
  const transcriptPath = safeBrainPath(
    dataDir,
    conversationId,
    ".system_generated",
    "logs",
    "transcript_full.jsonl",
  );
  if (!transcriptPath) return null;
  let fd = -1;
  let stamp: FileStatStamp | null = null;
  try {
    fd = openSync(transcriptPath, "r");
    const s = fstatSync(fd);
    if (s.isFile()) {
      stamp = { mtimeMs: s.mtimeMs, size: s.size, ino: s.ino };
    }
  } catch {
    return null;
  } finally {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
  if (!stamp || stamp.size <= 0) return null;

  const key = `${stamp.mtimeMs}:${stamp.size}:${stamp.ino}`;
  const cached = memberSummaryCache.get(transcriptPath);
  if (cached && cached.key === key) {
    if (
      cached.summary &&
      cached.pendingToolError &&
      Date.now() - cached.pendingToolError.mtimeMs >= STEP_ERROR_SETTLE_MS
    ) {
      const errText = cached.pendingToolError.text;
      const settled: AgyMemberTranscriptSummary = {
        ...cached.summary,
        errorMessage: errText,
        ...(QUOTA_ERROR_RE.test(errText) ? { quotaExhausted: true } : {}),
      };
      lruSet(
        memberSummaryCache,
        transcriptPath,
        { key, summary: settled },
        512,
      );
      return settled;
    }
    lruSet(memberSummaryCache, transcriptPath, cached, 512);
    return cached.summary;
  }

  let steps = parseAgyTranscriptSteps(
    readTailTextSync(transcriptPath, stamp.size, TRANSCRIPT_TAIL_WINDOW_BYTES),
  );
  if (steps.length === 0 && stamp.size > TRANSCRIPT_TAIL_WINDOW_BYTES) {
    steps = parseAgyTranscriptSteps(
      readTailTextSync(transcriptPath, stamp.size, TRANSCRIPT_MAX_TAIL_BYTES),
    );
  }

  const newest = steps.at(-1);
  if (!newest) {
    lruSet(memberSummaryCache, transcriptPath, { key, summary: null }, 512);
    return null;
  }
  const stepCount = Math.max(steps.length, newest.stepIndex + 1);
  let toolUseCount = 0;
  let totalTokens = 0;
  let latestModel: string | undefined;

  for (const step of steps) {
    toolUseCount += step.toolCalls.length;
    totalTokens +=
      (step.inputTokens ?? 0) +
      (step.outputTokens ?? 0) +
      (step.cacheReadTokens ?? 0);
    if (step.model) latestModel = step.model;
  }

  // Determine whether the newest turn has yielded/ended:
  // 1) Final PLANNER_RESPONSE with zero toolCalls
  // 2) ERROR_MESSAGE
  // 3) Tool batch containing swarm_wait whose result step is DONE
  let idle = false;
  if (newest.type === "ERROR_MESSAGE") {
    idle = true;
  } else {
    const trailingResults: typeof steps = [];
    for (let i = steps.length - 1; i >= 0; i--) {
      const step = steps[i];
      if (!step) continue;
      if (step.type === "GENERIC") {
        trailingResults.unshift(step);
        continue;
      }
      if (step.type === "PLANNER_RESPONSE") {
        if (step.toolCalls.length === 0) {
          idle = trailingResults.length === 0;
        } else {
          const waitIdx = step.toolCalls.findIndex(
            (tc) => tc.name === "swarm_wait",
          );
          idle =
            waitIdx >= 0 &&
            trailingResults.length >= step.toolCalls.length &&
            trailingResults[waitIdx]?.status === "DONE";
        }
      }
      break;
    }
  }

  // Extract current turn activity (walk back to USER_INPUT or completed swarm_wait)
  let activity: string | undefined;
  for (let i = steps.length - 1; i >= 0; i--) {
    const step = steps[i];
    if (!step) continue;
    if (step.type === "USER_INPUT") break;
    if (step.type !== "PLANNER_RESPONSE") continue;
    if (step.toolCalls.some((tc) => tc.name === "swarm_wait")) {
      if (idle) activity = BOARD_TOOL_ACTIVITY.swarm_wait;
      break;
    }
    const lastTool = [...step.toolCalls]
      .reverse()
      .map((tc) => describeToolCall(tc))
      .find(Boolean);
    const heading = extractThinkingHeading(step.thinking);
    if (lastTool) {
      activity = lastTool;
      break;
    }
    if (heading) {
      activity = heading;
      break;
    }
  }

  // Error & quota detection
  const now = Date.now();
  let errorMessage: string | undefined;
  let quotaExhausted: boolean | undefined;
  let pendingToolError: { text: string; mtimeMs: number } | undefined;
  const isModelError = newest.type === "ERROR_MESSAGE";
  const isToolError = !isModelError && newest.status === "ERROR";
  const isSettledToolError =
    isToolError && now - stamp.mtimeMs >= STEP_ERROR_SETTLE_MS;
  if (isModelError || isSettledToolError) {
    const errText = oneLine(
      newest.error ||
        newest.content ||
        (isModelError ? "Model error" : "Step failed"),
      240,
    );
    errorMessage = errText;
    if (QUOTA_ERROR_RE.test(errText)) {
      quotaExhausted = true;
    }
  } else if (isToolError) {
    pendingToolError = {
      text: oneLine(newest.error || newest.content || "Step failed", 240),
      mtimeMs: stamp.mtimeMs,
    };
  }

  const createdMs = newest.createdAt
    ? Date.parse(newest.createdAt)
    : Number.NaN;
  const updatedAtMs = Number.isFinite(createdMs) ? createdMs : stamp.mtimeMs;

  const summary: AgyMemberTranscriptSummary = {
    stepCount,
    toolUseCount,
    totalTokens,
    idle,
    ...(activity ? { activity } : {}),
    ...(errorMessage ? { errorMessage } : {}),
    ...(quotaExhausted ? { quotaExhausted: true } : {}),
    ...(latestModel ? { model: latestModel } : {}),
    updatedAtMs,
  };
  lruSet(
    memberSummaryCache,
    transcriptPath,
    { key, summary, ...(pendingToolError ? { pendingToolError } : {}) },
    512,
  );
  return summary;
}

export function deriveAgySwarmMemberState(
  member: RawAgySwarmMember,
  transcript: AgyMemberTranscriptSummary | null,
  rosterMtimeMs: number,
  nowMs: number = Date.now(),
): AgySwarmMemberState {
  if (
    member.killed === true ||
    member.phase === "KILLED" ||
    member.desired_state === "KILLED"
  ) {
    return "killed";
  }
  if (member.desired_state === "STOPPED" || member.phase === "STOPPED") {
    return "stopped";
  }
  if (transcript) {
    return transcript.idle ||
      nowMs - transcript.updatedAtMs >= DEFAULT_SWARM_ACTIVE_MAX_AGE_MS
      ? "waiting"
      : "working";
  }
  if (nowMs - rosterMtimeMs < RECENT_ROSTER_START_GRACE_MS) {
    return "working";
  }
  if (member.wake_mode === "mentions" || member.wake_mode === "anything") {
    return "waiting";
  }
  return "waiting";
}

// =============================================================================
// Board & Channels Parser
// =============================================================================

interface ParsedBoard {
  messages: AgySwarmBoardMessage[];
  headSeq: number;
  channels: string[];
  channelDetails: AgySwarmChannelInfo[];
  lastPostSeqByAgent: Map<string, number>;
  memberChannels: Map<string, string[] | null>;
  mtimeMs: number;
}

const boardParseCache = new Map<string, { key: string; parsed: ParsedBoard }>();

function parseBoardSync(
  sessionId: string,
  dataDir: string,
  modifiedAfter = 0,
): ParsedBoard {
  const boardPath = safeBrainPath(
    dataDir,
    sessionId,
    ".system_generated",
    "swarm",
    "board.jsonl",
  );
  const empty: ParsedBoard = {
    messages: [],
    headSeq: 0,
    channels: ["main"],
    channelDetails: [],
    lastPostSeqByAgent: new Map(),
    memberChannels: new Map(),
    mtimeMs: 0,
  };
  if (!boardPath) return empty;
  const stamp = statStamp(boardPath);
  if (
    !stamp ||
    stamp.size <= 0 ||
    stamp.size > BOARD_MAX_BYTES ||
    stamp.mtimeMs <= modifiedAfter
  )
    return empty;

  const key = `${stamp.mtimeMs}:${stamp.size}:${stamp.ino}`;
  const cached = boardParseCache.get(boardPath);
  if (cached && cached.key === key) {
    lruSet(boardParseCache, boardPath, cached, 128);
    return cached.parsed;
  }

  let text: string;
  try {
    text = readFileSync(boardPath, "utf8");
  } catch {
    return empty;
  }

  const messages: AgySwarmBoardMessage[] = [];
  let headSeq = 0;
  const channelMap = new Map<string, AgySwarmChannelInfo>();
  const extraChannels = new Set<string>();
  const lastPostSeqByAgent = new Map<string, number>();
  const memberChannels = new Map<string, string[] | null>();

  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(raw)) continue;
    const seq = Math.max(0, Math.floor(asNumber(raw.seq) ?? 0));
    if (seq > headSeq) headSeq = seq;
    const agent = typeof raw.agent === "string" ? raw.agent.slice(0, 128) : "";
    const msgText = typeof raw.text === "string" ? raw.text : "";
    const time = asString(raw.time);
    const kind = asString(raw.kind)?.slice(0, 64);
    const channel = asString(raw.channel)?.slice(0, 64);
    if (channel && channel !== "main") extraChannels.add(channel);

    let control: AgySwarmBoardControl | undefined;
    const op = isRecord(raw.control)
      ? asString(raw.control.op)?.slice(0, 64)
      : undefined;
    if (op && isRecord(raw.control)) {
      const ctrlChannel = asString(raw.control.channel)?.slice(0, 64);
      const topic = asString(raw.control.topic)?.slice(0, 512);
      const members = Array.isArray(raw.control.members)
        ? raw.control.members.filter(
            (m): m is string => typeof m === "string" && m.length > 0,
          )
        : undefined;
      control = {
        op,
        ...(ctrlChannel ? { channel: ctrlChannel } : {}),
        ...(topic ? { topic } : {}),
        ...(members && members.length > 0
          ? { members: members.slice(0, 128).map((name) => name.slice(0, 128)) }
          : {}),
      };

      if (ctrlChannel) {
        if (op === "create" && !channelMap.has(ctrlChannel)) {
          channelMap.set(ctrlChannel, {
            name: ctrlChannel,
            ...(topic ? { topic } : {}),
            ...(agent ? { createdBy: agent } : {}),
            archived: false,
          });
        } else if (op === "archive") {
          const existing = channelMap.get(ctrlChannel) ?? {
            name: ctrlChannel,
          };
          channelMap.set(ctrlChannel, { ...existing, archived: true });
        }
      }

      if (
        (op === "subscribe" || op === "unsubscribe") &&
        members &&
        isRecord(raw.control.next)
      ) {
        for (const memberName of members) {
          const nextSet = raw.control.next[memberName];
          memberChannels.set(
            memberName,
            Array.isArray(nextSet)
              ? nextSet.filter((c): c is string => typeof c === "string")
              : null,
          );
        }
      }
    }

    if (agent && !control && seq > (lastPostSeqByAgent.get(agent) ?? 0)) {
      lastPostSeqByAgent.set(agent, seq);
    }

    messages.push({
      seq,
      agent,
      text: msgText,
      ...(time ? { time } : {}),
      ...(kind ? { kind } : {}),
      ...(channel ? { channel } : {}),
      ...(control ? { control } : {}),
    });
  }

  const channelNames = new Set<string>(["main"]);
  for (const info of channelMap.values()) {
    channelNames.add(info.name);
  }
  for (const ch of extraChannels) {
    channelNames.add(ch);
  }

  const parsed: ParsedBoard = {
    messages,
    headSeq,
    channels: [...channelNames],
    channelDetails: [...channelMap.values()],
    lastPostSeqByAgent,
    memberChannels,
    mtimeMs: stamp.mtimeMs,
  };
  lruSet(boardParseCache, boardPath, { key, parsed }, 128);
  return parsed;
}

// =============================================================================
// Overview (`plan.json` + Narrator `view.json`)
// =============================================================================

function pickNarratorConversationId(roster: ParsedRoster): string | null {
  let bestLive: { rank: number; convId: string } | null = null;
  let bestDead: { rank: number; convId: string } | null = null;
  for (const [name, member] of Object.entries(roster.members)) {
    const { role } = classifyAgySwarmRole(name, member);
    if (role !== "narrator") continue;
    const convId = asString(member.conversation_id);
    if (!convId) continue;
    const match = NARRATOR_NAME_RE.exec(name);
    const rank = match?.[1] ? Number(match[1]) : 1;
    if (member.killed) {
      if (!bestDead || rank > bestDead.rank) bestDead = { rank, convId };
    } else if (!bestLive || rank > bestLive.rank) {
      bestLive = { rank, convId };
    }
  }
  return (bestLive ?? bestDead)?.convId ?? null;
}

function readSwarmOverviewSync(
  sessionId: string,
  roster: ParsedRoster,
  dataDir: string,
): AgySwarmOverview | undefined {
  let goal: AgySwarmOverview["goal"];
  let headline: string | undefined;
  let runningSummary: string | undefined;

  const planPath = safeBrainPath(
    dataDir,
    sessionId,
    ".system_generated",
    "swarm",
    "plan.json",
  );
  const { text: planText } = readTextCachedSync(planPath, PLAN_JSON_MAX_BYTES);
  if (planText) {
    try {
      const plan: unknown = JSON.parse(planText);
      if (isRecord(plan)) {
        if (isRecord(plan.goal) && typeof plan.goal.title === "string") {
          const title = plan.goal.title.trim().slice(0, 512);
          const line = asString(plan.goal.line)?.slice(0, 2_048);
          if (title) goal = { title, ...(line ? { line } : {}) };
        } else if (typeof plan.goal === "string" && plan.goal.trim()) {
          goal = { title: plan.goal.trim().slice(0, 512) };
        }
      }
    } catch {
      // ignore malformed plan.json
    }
  }

  // Narrator view.json: check swarm dir first (agy 1.5.21+), then narrator's brain dir.
  const swarmViewPath = safeBrainPath(
    dataDir,
    sessionId,
    ".system_generated",
    "swarm",
    "view.json",
  );
  let { text: viewText } = readTextCachedSync(
    swarmViewPath,
    VIEW_JSON_MAX_BYTES,
  );
  if (!viewText) {
    const narratorConvId = pickNarratorConversationId(roster);
    if (narratorConvId) {
      const narratorViewPath = safeBrainPath(
        dataDir,
        narratorConvId,
        "swarm_view",
        "view.json",
      );
      viewText = readTextCachedSync(narratorViewPath, VIEW_JSON_MAX_BYTES).text;
    }
  }

  if (viewText) {
    try {
      const view: unknown = JSON.parse(viewText);
      if (isRecord(view)) {
        headline = (
          asString(view.headline) ??
          asString(view.status_line) ??
          asString(view.subtitle)
        )?.slice(0, 512);
        runningSummary = (
          asString(view.running_summary) ??
          asString(view.runningSummary) ??
          asString(view.summary)
        )?.slice(0, 4_096);
        if (
          !goal &&
          isRecord(view.goal) &&
          typeof view.goal.title === "string"
        ) {
          const title = view.goal.title.trim().slice(0, 512);
          const line = asString(view.goal.line)?.slice(0, 2_048);
          if (title) goal = { title, ...(line ? { line } : {}) };
        }
      }
    } catch {
      // ignore malformed view.json
    }
  }

  if (!goal && !headline && !runningSummary) return undefined;
  return {
    ...(goal ? { goal } : {}),
    ...(headline ? { headline } : {}),
    ...(runningSummary ? { runningSummary } : {}),
  };
}

// =============================================================================
// Public Swarm Snapshot & Background Liveness
// =============================================================================

export interface ReadAgySwarmSnapshotOptions {
  dataDir?: string;
  sinceSeq?: number;
  limit?: number;
}

function buildMemberSummary(
  name: string,
  member: RawAgySwarmMember,
  rosterMtimeMs: number,
  board: ParsedBoard,
  dataDir: string,
): AgySwarmMemberSummary | null {
  const conversationId = asString(member.conversation_id);
  if (
    !conversationId ||
    !name.trim() ||
    !isValidAgyConversationId(conversationId)
  )
    return null;
  const { role, isAuxiliaryRole } = classifyAgySwarmRole(name, member);
  const transcript = summarizeAgyMemberTranscriptSync(conversationId, dataDir);
  const state = deriveAgySwarmMemberState(member, transcript, rosterMtimeMs);
  const model =
    asString(member.applied_model) ??
    asString(member.model) ??
    asString(member.desired_model) ??
    transcript?.model;
  const modelDisplayName = formatAgyModelLabel(model)?.slice(0, 128);
  const workspaceMode = asString(member.workspace_mode)?.slice(0, 64);

  const rebuiltChannels = board.memberChannels.has(name)
    ? board.memberChannels.get(name)
    : Array.isArray(member.channels)
      ? member.channels.filter((c): c is string => typeof c === "string")
      : null;

  const channels = rebuiltChannels
    ?.flatMap((value) => {
      const channel = asString(value)?.slice(0, 64);
      return channel ? [channel] : [];
    })
    .slice(0, 64);
  const rawReadSeq = asNumber(member.last_read_seq);
  const lastReadSeq =
    rawReadSeq !== undefined &&
    Number.isSafeInteger(rawReadSeq) &&
    rawReadSeq >= 0
      ? rawReadSeq
      : undefined;
  const lastPostSeq = board.lastPostSeqByAgent.get(name);
  const updatedAt = transcript?.updatedAtMs
    ? new Date(transcript.updatedAtMs).toISOString()
    : undefined;

  return {
    name: name.slice(0, 128),
    conversationId,
    role: role.slice(0, 64),
    isAuxiliaryRole,
    ...(model ? { model: model.slice(0, 128) } : {}),
    ...(modelDisplayName ? { modelDisplayName } : {}),
    ...(workspaceMode ? { workspaceMode } : {}),
    ...(channels?.length ? { channels } : {}),
    state,
    killed: state === "killed",
    ...(transcript?.activity ? { activity: transcript.activity } : {}),
    ...(transcript?.errorMessage
      ? { errorMessage: transcript.errorMessage }
      : {}),
    ...(transcript?.quotaExhausted ? { quotaExhausted: true } : {}),
    ...(transcript?.stepCount !== undefined
      ? { stepCount: transcript.stepCount }
      : {}),
    ...(transcript?.toolUseCount !== undefined
      ? { toolUseCount: transcript.toolUseCount }
      : {}),
    ...(transcript?.totalTokens !== undefined && transcript.totalTokens > 0
      ? { totalTokens: transcript.totalTokens }
      : {}),
    ...(lastReadSeq !== undefined ? { lastReadSeq } : {}),
    ...(lastPostSeq !== undefined ? { lastPostSeq } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function readAgySwarmSnapshotSync(
  sessionId: string,
  options: ReadAgySwarmSnapshotOptions = {},
): AgySwarmSnapshotResponse | null {
  const dataDir = options.dataDir ?? AGY_DATA_DIR;
  const roster = readSwarmRosterSync(sessionId, dataDir);
  if (!roster) return null;

  const board = parseBoardSync(sessionId, dataDir);
  const overview = readSwarmOverviewSync(sessionId, roster, dataDir);

  let coordinator: AgySwarmMemberSummary | undefined;
  const workers: AgySwarmMemberSummary[] = [];
  const auxiliaryMembers: AgySwarmMemberSummary[] = [];

  for (const [name, rawMember] of Object.entries(roster.members)) {
    const summary = buildMemberSummary(
      name,
      rawMember,
      roster.mtimeMs,
      board,
      dataDir,
    );
    if (!summary) continue;
    if (
      summary.role === "coordinator" ||
      name === "coordinator" ||
      summary.conversationId === sessionId
    ) {
      coordinator = summary;
    } else if (summary.isAuxiliaryRole) {
      auxiliaryMembers.push(summary);
    } else {
      workers.push(summary);
    }
  }

  const now = Date.now();
  const hasWorkingWorker = workers.some((w) => w.state === "working");
  const hasUnreadBoardWake =
    coordinator &&
    !coordinator.killed &&
    board.headSeq > (coordinator.lastReadSeq ?? 0) &&
    now - board.mtimeMs < RECENT_BOARD_WAKE_GRACE_MS;
  const active = Boolean(
    hasWorkingWorker || coordinator?.state === "working" || hasUnreadBoardWake,
  );

  const sinceSeq = options.sinceSeq;
  const limit = Math.max(
    1,
    Math.min(1_000, options.limit ?? DEFAULT_BOARD_LIMIT),
  );
  let filteredMessages = board.messages;
  let hasEarlierMessages = false;
  if (sinceSeq !== undefined && Number.isFinite(sinceSeq) && sinceSeq > 0) {
    const after = board.messages.filter((msg) => msg.seq > sinceSeq);
    filteredMessages = after.length > limit ? after.slice(-limit) : after;
    hasEarlierMessages = board.messages.length > filteredMessages.length;
  } else if (board.messages.length > limit) {
    filteredMessages = board.messages.slice(-limit);
    hasEarlierMessages = true;
  }

  return {
    sessionId,
    title: roster.title,
    active,
    headSeq: board.headSeq,
    channels: board.channels,
    ...(board.channelDetails.length > 0
      ? { channelDetails: board.channelDetails }
      : {}),
    ...(overview ? { overview } : {}),
    ...(coordinator ? { coordinator } : {}),
    workers,
    auxiliaryMembers,
    boardMessages: filteredMessages,
    hasEarlierMessages,
  };
}

/**
 * Lightweight synchronous inspection of active Swarm workers / board wake-ups
 * for `AgyProvider.getPendingBackgroundWork()`.
 */
export function listActiveAgySwarmBackgroundWorkSync(
  sessionId: string | null | undefined,
  dataDir: string = AGY_DATA_DIR,
  maxAgeMs: number = DEFAULT_SWARM_ACTIVE_MAX_AGE_MS,
): BackgroundWorkItem[] {
  if (!sessionId) return [];
  const roster = readSwarmRosterSync(sessionId, dataDir);
  if (!roster) return [];

  const now = Date.now();
  let coordinatorReadSeq: number | undefined;
  let coordinatorAlive = false;
  const items: BackgroundWorkItem[] = [];

  for (const [name, member] of Object.entries(roster.members)) {
    const convId = asString(member.conversation_id);
    if (!convId) continue;
    const { role, isAuxiliaryRole } = classifyAgySwarmRole(name, member);
    if (
      role === "coordinator" ||
      name === "coordinator" ||
      convId === sessionId
    ) {
      coordinatorAlive =
        member.killed !== true &&
        member.phase !== "KILLED" &&
        member.desired_state !== "KILLED" &&
        member.desired_state !== "STOPPED" &&
        member.phase !== "STOPPED";
      coordinatorReadSeq = asNumber(member.last_read_seq);
      continue;
    }
    if (isAuxiliaryRole) continue;
    if (
      member.killed === true ||
      member.phase === "KILLED" ||
      member.desired_state === "KILLED" ||
      member.desired_state === "STOPPED" ||
      member.phase === "STOPPED"
    ) {
      continue;
    }

    const label = role && role !== name ? `${name} (${role})` : name;
    const transcript = summarizeAgyMemberTranscriptSync(convId, dataDir);
    if (!transcript) {
      // Brand-new worker added within the grace window whose transcript file
      // has not been created on disk yet (even if `wake_mode` starts as `mentions`
      // before its initial brief wakes it).
      if (now - roster.mtimeMs < RECENT_ROSTER_START_GRACE_MS) {
        items.push({
          id: `swarm:${convId}`,
          kind: "swarm",
          label: label.slice(0, 128),
          status: "running",
          wakesSession: true,
          target: { type: "swarm", tab: "workers", agentId: convId },
        });
      }
      continue;
    }

    if (!transcript.idle && now - transcript.updatedAtMs < maxAgeMs) {
      const activity = transcript.activity?.replace(/\s+/gu, " ").trim();
      items.push({
        id: `swarm:${convId}`,
        kind: "swarm",
        label: label.slice(0, 128),
        ...(activity
          ? {
              detail:
                activity.length > 200
                  ? `${activity.slice(0, 199).trimEnd()}…`
                  : activity,
            }
          : {}),
        status: "running",
        lastActivityAt: new Date(transcript.updatedAtMs).toISOString(),
        wakesSession: true,
        target: { type: "swarm", tab: "workers", agentId: convId },
      });
    }
  }

  if (coordinatorAlive) {
    const board = parseBoardSync(
      sessionId,
      dataDir,
      now - RECENT_BOARD_WAKE_GRACE_MS,
    );
    if (board.headSeq > (coordinatorReadSeq ?? 0)) {
      items.push({
        id: "swarm:board-wake",
        kind: "swarm",
        label: "Swarm board",
        detail: `#${board.headSeq}`,
        status: "running",
        ...(board.mtimeMs
          ? { lastActivityAt: new Date(board.mtimeMs).toISOString() }
          : {}),
        wakesSession: true,
        target: { type: "swarm", tab: "board" },
      });
    }
  }

  return items;
}

/**
 * Lightweight synchronous check for `AgyProvider.hasPendingBackgroundWork()`.
 *
 * Returns true while any non-killed business worker is actively running (not
 * settled in `waiting`) within `maxAgeMs`, or while a fresh board post is
 * waiting to wake the coordinator.
 */
export function hasActiveAgySwarmWorkersSync(
  sessionId: string | null | undefined,
  dataDir: string = AGY_DATA_DIR,
  maxAgeMs: number = DEFAULT_SWARM_ACTIVE_MAX_AGE_MS,
): boolean {
  return (
    listActiveAgySwarmBackgroundWorkSync(sessionId, dataDir, maxAgeMs).length >
    0
  );
}

// =============================================================================
// Subagent Discovery & Tree Verification (`swarm` + `invoke_subagent`)
// =============================================================================

export interface DiscoveredAgyChild {
  agentId: string;
  parentSessionId: string;
  toolUseId?: string;
  swarmIndex?: number;
  memberName?: string;
  role?: string;
  isAuxiliaryRole?: boolean;
  model?: string;
  modelDisplayName?: string;
  title?: string;
  subagentType?: string;
  status?: SubagentStatus;
}

export function swarmMemberStateToSubagentStatus(
  state: AgySwarmMemberState,
  hasError?: boolean,
): SubagentStatus {
  if (hasError) return "failed";
  switch (state) {
    case "working":
      return "running";
    case "waiting":
    case "stopped":
      return "suspended";
    case "killed":
      return "completed";
  }
}

export function swarmSubagentStatusToAgentStatus(
  status: SubagentStatus,
): AgentStatus {
  switch (status) {
    case "failed":
      return "failed";
    case "completed":
    case "interrupted":
      return "completed";
    case "queued":
    case "starting":
      return "pending";
    case "running":
    case "suspended":
    case "backgrounded":
      return "running";
  }
}

interface ParsedToolSpawn {
  agentId: string;
  memberName?: string;
  model?: string;
  modelDisplayName?: string;
}

export function extractSpawnedChildrenFromAgyTool(
  nativeToolName: string,
  args: Record<string, unknown>,
  rawResultText: string,
): ParsedToolSpawn[] {
  const cleaned = cleanAgyToolOutput(rawResultText).trim();
  if (!cleaned) return [];

  if (nativeToolName === "swarm") {
    const action = asString(args.action);
    if (action !== "add") return [];
    try {
      const parsed: unknown = JSON.parse(cleaned);
      if (!isRecord(parsed)) return [];
      const out: ParsedToolSpawn[] = [];
      const pushEntry = (entry: Record<string, unknown>) => {
        const convId =
          asString(entry.conversation_id) ?? asString(entry.conversationId);
        if (!convId || !isValidAgyConversationId(convId)) return;
        out.push({
          agentId: convId,
          memberName: asString(entry.name),
          model: asString(entry.model),
          modelDisplayName: asString(entry.model_display_name),
        });
      };
      pushEntry(parsed);
      for (const listKey of ["members", "added", "workers"] as const) {
        const list = parsed[listKey];
        if (Array.isArray(list)) {
          for (const item of list) {
            if (isRecord(item)) pushEntry(item);
          }
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  if (nativeToolName === "invoke_subagent" || nativeToolName === "Task") {
    try {
      const parsed: unknown = JSON.parse(cleaned);
      if (isRecord(parsed)) {
        const convId =
          asString(parsed.conversationId) ??
          asString(parsed.conversation_id) ??
          asString(parsed.agentId);
        if (convId && isValidAgyConversationId(convId)) {
          return [
            {
              agentId: convId,
              memberName: asString(args.Role) ?? asString(args.TypeName),
              model: asString(args.Model) ?? asString(args.model),
            },
          ];
        }
      }
    } catch {
      // Not pure JSON; try regex extraction below.
    }
    const keyMatch =
      /(?:conversationId|conversation_id|agentId)\s*["':=]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(
        cleaned,
      ) ?? UUID_EXTRACT_RE.exec(cleaned);
    const convId = keyMatch?.[1];
    if (convId && isValidAgyConversationId(convId)) {
      return [
        {
          agentId: convId,
          memberName: asString(args.Role) ?? asString(args.TypeName),
          model: asString(args.Model) ?? asString(args.model),
        },
      ];
    }
  }

  return [];
}

async function queryChildRowsFromCatalog(
  parentSessionId: string,
  dataDir: string,
): Promise<
  Array<{
    conversationId: string;
    title?: string;
    status?: string;
    stepCount: number;
    updatedAtMs: number;
  }>
> {
  const summariesDb = join(dataDir, "conversation_summaries.db");
  const rows = await withSqliteDatabase<Record<string, unknown>[]>(
    summariesDb,
    [],
    (db) =>
      db
        .prepare(
          `SELECT conversation_id, title, status, step_count, last_modified_time
             FROM conversation_summaries
            WHERE parent_conversation_id = ?
            ORDER BY last_modified_time ASC`,
        )
        .all(parentSessionId),
  );
  return rows.flatMap((row) => {
    const conversationId = asString(row.conversation_id);
    if (
      !conversationId ||
      !isValidAgyConversationId(conversationId) ||
      isHiddenAgySideSession(conversationId)
    ) {
      return [];
    }
    return [
      {
        conversationId,
        ...(asString(row.title) ? { title: asString(row.title) } : {}),
        ...(asString(row.status) ? { status: asString(row.status) } : {}),
        stepCount: asNumber(row.step_count) ?? 0,
        updatedAtMs: parseAgyTime(row.last_modified_time) ?? 0,
      },
    ];
  });
}

interface ToolSpawnMapping {
  toolUseId: string;
  agentId: string;
  swarmIndex?: number;
  memberName?: string;
  subagentType?: string;
  model?: string;
  modelDisplayName?: string;
}

const TOOL_SPAWNS_MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024;
const toolSpawnsCache = new Map<
  string,
  { key: string; mappings: ToolSpawnMapping[] }
>();

async function statStampKey(filePath: string): Promise<string> {
  try {
    const s = await stat(filePath);
    if (!s.isFile()) return "0";
    return `${s.mtimeMs}:${s.size}:${s.ino}`;
  } catch {
    return "0";
  }
}

async function extractToolSpawnsFromTranscript(
  parentSessionId: string,
  roster: ParsedRoster | null,
  dataDir: string,
): Promise<ToolSpawnMapping[]> {
  const transcriptPath = agyTranscriptPath(parentSessionId, dataDir);
  let transcriptStat: Awaited<ReturnType<typeof stat>>;
  try {
    transcriptStat = await stat(transcriptPath);
  } catch {
    toolSpawnsCache.delete(transcriptPath);
    return [];
  }
  if (
    !transcriptStat.isFile() ||
    transcriptStat.size <= 0 ||
    transcriptStat.size > TOOL_SPAWNS_MAX_TRANSCRIPT_BYTES
  ) {
    toolSpawnsCache.delete(transcriptPath);
    return [];
  }

  const convDbPath = join(dataDir, "conversations", `${parentSessionId}.db`);
  const [convDbKey, convWalKey] = await Promise.all([
    statStampKey(convDbPath),
    statStampKey(`${convDbPath}-wal`),
  ]);
  const cacheKey = `${transcriptStat.mtimeMs}:${transcriptStat.size}:${transcriptStat.ino}|${convDbKey}|${convWalKey}|${roster?.mtimeMs ?? 0}`;
  const cached = toolSpawnsCache.get(transcriptPath);
  if (cached && cached.key === cacheKey) {
    lruSet(toolSpawnsCache, transcriptPath, cached, 512);
    return cached.mappings;
  }

  let text: string;
  try {
    text = await readFile(transcriptPath, "utf8");
  } catch {
    return [];
  }
  if (!text) {
    lruSet(
      toolSpawnsCache,
      transcriptPath,
      { key: cacheKey, mappings: [] },
      512,
    );
    return [];
  }
  // Fast pre-check before parsing multi-MB JSONL: avoid full parse for sessions
  // that never invoked swarm or invoke_subagent.
  if (!text.includes('"swarm"') && !text.includes('"invoke_subagent"')) {
    lruSet(
      toolSpawnsCache,
      transcriptPath,
      { key: cacheKey, mappings: [] },
      512,
    );
    return [];
  }

  const steps = parseAgyTranscriptSteps(text);
  const hasSpawnCalls = steps.some((step) =>
    step.toolCalls.some(
      (tc) => tc.name === "swarm" || tc.name === "invoke_subagent",
    ),
  );
  if (!hasSpawnCalls) {
    lruSet(
      toolSpawnsCache,
      transcriptPath,
      { key: cacheKey, mappings: [] },
      512,
    );
    return [];
  }

  const callIds = await readAgyStepCallIds(convDbPath);

  let pending: Array<{
    id: string;
    name: string;
    args: Record<string, unknown>;
  }> = [];
  const callsById = new Map<
    string,
    { name: string; args: Record<string, unknown> }
  >();
  const mappings: Array<{
    toolUseId: string;
    agentId: string;
    swarmIndex?: number;
    memberName?: string;
    subagentType?: string;
    model?: string;
    modelDisplayName?: string;
  }> = [];

  for (const step of steps) {
    if (step.type === "USER_INPUT" || step.type === "CHECKPOINT") {
      pending = [];
      continue;
    }
    if (step.type === "PLANNER_RESPONSE") {
      const ids = callIds.get(step.stepIndex) ?? [];
      pending = step.toolCalls.map((tc, index) => {
        const id = ids[index] ?? `agy-call-${step.stepIndex}-${index}`;
        callsById.set(id, { name: tc.name, args: tc.args });
        return { id, name: tc.name, args: tc.args };
      });
      continue;
    }
    if (step.type === "GENERIC") {
      const ownId = callIds.get(step.stepIndex)?.[0];
      let call = ownId
        ? pending.find((candidate) => candidate.id === ownId)
        : undefined;
      if (!call && ownId) {
        const known = callsById.get(ownId);
        if (known) call = { id: ownId, name: known.name, args: known.args };
      }
      call ??= pending[0];
      if (!call) continue;
      pending = pending.filter((candidate) => candidate !== call);
      if (step.status === "ERROR") continue;

      const spawned = extractSpawnedChildrenFromAgyTool(
        call.name,
        call.args,
        step.content ?? "",
      );

      // Fan-out fallback: if `swarm add` used `n` or `tasks` and returned no
      // single `conversation_id`, match `<name>-1..<name>-k` in `members.json`.
      if (
        spawned.length === 0 &&
        call.name === "swarm" &&
        asString(call.args.action) === "add" &&
        roster
      ) {
        const baseName = asString(call.args.name);
        if (baseName) {
          for (const [mName, mVal] of Object.entries(roster.members)) {
            if (mName === baseName || mName.startsWith(`${baseName}-`)) {
              const cid = asString(mVal.conversation_id);
              if (cid && isValidAgyConversationId(cid)) {
                spawned.push({
                  agentId: cid,
                  memberName: mName,
                  model: asString(mVal.applied_model) ?? asString(mVal.model),
                });
              }
            }
          }
        }
      }

      spawned.forEach((child, index) => {
        mappings.push({
          toolUseId: call.id,
          agentId: child.agentId,
          ...(spawned.length > 1 ? { swarmIndex: index } : {}),
          ...(child.memberName ? { memberName: child.memberName } : {}),
          ...(call.name === "invoke_subagent"
            ? {
                subagentType:
                  asString(call.args.TypeName) ??
                  asString(call.args.Role) ??
                  "agent",
              }
            : {}),
          ...(child.model ? { model: child.model } : {}),
          ...(child.modelDisplayName
            ? { modelDisplayName: child.modelDisplayName }
            : {}),
        });
      });
    }
  }

  lruSet(toolSpawnsCache, transcriptPath, { key: cacheKey, mappings }, 512);
  return mappings;
}

/**
 * Collect all direct child conversations of `parentSessionId` by merging:
 * 1) Swarm `members.json`
 * 2) Spawning tool calls (`swarm add` & `invoke_subagent`) in parent transcript
 * 3) `conversation_summaries.db` (`parent_conversation_id = parentSessionId`)
 */
export async function collectAgyDirectChildren(
  parentSessionId: string,
  dataDir: string = AGY_DATA_DIR,
): Promise<DiscoveredAgyChild[]> {
  if (!isValidAgyConversationId(parentSessionId)) return [];

  const roster = readSwarmRosterSync(parentSessionId, dataDir);
  const [toolSpawns, catalogChildren] = await Promise.all([
    extractToolSpawnsFromTranscript(parentSessionId, roster, dataDir),
    queryChildRowsFromCatalog(parentSessionId, dataDir),
  ]);

  const byAgentId = new Map<string, DiscoveredAgyChild>();

  // 1. Seed from Swarm roster (rich role, model, state)
  if (roster) {
    for (const [name, member] of Object.entries(roster.members)) {
      const convId = asString(member.conversation_id);
      if (
        !convId ||
        !isValidAgyConversationId(convId) ||
        convId === parentSessionId
      ) {
        continue;
      }
      if (isHiddenAgySideSession(convId)) continue;
      const { role, isAuxiliaryRole } = classifyAgySwarmRole(name, member);
      if (role === "coordinator" || name === "coordinator") continue;
      const transcript = summarizeAgyMemberTranscriptSync(convId, dataDir);
      const state = deriveAgySwarmMemberState(
        member,
        transcript,
        roster.mtimeMs,
      );
      const model =
        asString(member.applied_model) ??
        asString(member.model) ??
        asString(member.desired_model) ??
        transcript?.model;
      const modelDisplayName = formatAgyModelLabel(model);
      byAgentId.set(convId, {
        agentId: convId,
        parentSessionId,
        memberName: name,
        role,
        isAuxiliaryRole,
        ...(model ? { model } : {}),
        ...(modelDisplayName ? { modelDisplayName } : {}),
        subagentType: modelDisplayName
          ? `@${name} · ${modelDisplayName}`
          : `@${name}`,
        status: swarmMemberStateToSubagentStatus(
          state,
          Boolean(transcript?.errorMessage),
        ),
      });
    }
  }

  // 2. Enrich / add from parent tool spawns (supplies exact `toolUseId`)
  for (const spawn of toolSpawns) {
    if (isHiddenAgySideSession(spawn.agentId)) continue;
    const existing = byAgentId.get(spawn.agentId);
    if (existing) {
      existing.toolUseId = spawn.toolUseId;
      if (spawn.swarmIndex !== undefined)
        existing.swarmIndex = spawn.swarmIndex;
      if (!existing.modelDisplayName && spawn.modelDisplayName) {
        existing.modelDisplayName = spawn.modelDisplayName;
      }
      continue;
    }

    const transcript = summarizeAgyMemberTranscriptSync(spawn.agentId, dataDir);
    const model = spawn.model ?? transcript?.model;
    const modelDisplayName =
      spawn.modelDisplayName ?? formatAgyModelLabel(model);
    let status: SubagentStatus = "starting";
    if (transcript) {
      if (transcript.errorMessage) status = "failed";
      else if (transcript.idle) status = "completed";
      else status = "running";
    }
    byAgentId.set(spawn.agentId, {
      agentId: spawn.agentId,
      parentSessionId,
      toolUseId: spawn.toolUseId,
      ...(spawn.swarmIndex !== undefined
        ? { swarmIndex: spawn.swarmIndex }
        : {}),
      ...(spawn.memberName ? { memberName: spawn.memberName } : {}),
      ...(model ? { model } : {}),
      ...(modelDisplayName ? { modelDisplayName } : {}),
      subagentType:
        modelDisplayName && spawn.subagentType
          ? `${spawn.subagentType} · ${modelDisplayName}`
          : (spawn.subagentType ?? modelDisplayName),
      status,
    });
  }

  // 3. Merge catalog children (catches subagents whose tool_result hasn't landed yet)
  for (const row of catalogChildren) {
    const existing = byAgentId.get(row.conversationId);
    if (existing) {
      if (!existing.title && row.title) existing.title = row.title;
      continue;
    }
    const transcript = summarizeAgyMemberTranscriptSync(
      row.conversationId,
      dataDir,
    );
    const model = transcript?.model;
    const modelDisplayName = formatAgyModelLabel(model);
    let status: SubagentStatus = "starting";
    if (transcript) {
      if (transcript.errorMessage) status = "failed";
      else if (transcript.idle) status = "completed";
      else status = "running";
    } else if (row.status?.includes("RUNNING")) {
      status = "running";
    }
    byAgentId.set(row.conversationId, {
      agentId: row.conversationId,
      parentSessionId,
      ...(row.title ? { title: row.title } : {}),
      ...(model ? { model } : {}),
      ...(modelDisplayName ? { modelDisplayName } : {}),
      ...(modelDisplayName ? { subagentType: modelDisplayName } : {}),
      status,
    });
  }

  return [...byAgentId.values()];
}

export async function buildAgyAgentMappings(
  sessionId: string,
  dataDir: string = AGY_DATA_DIR,
): Promise<AgentMapping[]> {
  const children = await collectAgyDirectChildren(sessionId, dataDir);
  return children.map((child) => ({
    toolUseId: child.toolUseId ?? child.agentId,
    agentId: child.agentId,
    ...(child.subagentType ? { agentType: child.subagentType } : {}),
    ...(child.swarmIndex !== undefined ? { swarmIndex: child.swarmIndex } : {}),
    ...(child.status ? { status: child.status } : {}),
  }));
}

/**
 * Verify that `agentId` belongs to `rootSessionId`'s subagent/swarm descendant
 * tree (preventing cross-project reads or cycles) and return its child metadata.
 */
export async function resolveAgyDescendantInTree(
  agentId: string,
  rootSessionId: string,
  dataDir: string = AGY_DATA_DIR,
  maxDepth = 8,
): Promise<DiscoveredAgyChild | null> {
  if (
    !isValidAgyConversationId(agentId) ||
    !isValidAgyConversationId(rootSessionId) ||
    agentId === rootSessionId ||
    isHiddenAgySideSession(agentId)
  ) {
    return null;
  }

  // Fast path: check direct children of rootSessionId first.
  const rootChildren = await collectAgyDirectChildren(rootSessionId, dataDir);
  const direct = rootChildren.find((child) => child.agentId === agentId);
  if (direct) return direct;

  // Second path: walk `parent_conversation_id` upward in SQLite catalog.
  const summariesDb = join(dataDir, "conversation_summaries.db");
  const parentChain = await withSqliteDatabase<string[] | null>(
    summariesDb,
    null,
    (db) => {
      const stmt = db.prepare(
        "SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?",
      );
      const chain: string[] = [];
      const visited = new Set<string>([agentId]);
      let current = agentId;
      for (let depth = 0; depth < maxDepth; depth++) {
        const row = stmt.get(current) as
          | { parent_conversation_id?: unknown }
          | undefined;
        const parentId = asString(row?.parent_conversation_id);
        if (!parentId || visited.has(parentId)) return null;
        chain.push(parentId);
        if (parentId === rootSessionId) return chain;
        visited.add(parentId);
        current = parentId;
      }
      return null;
    },
  );

  const immediateParent = parentChain?.[0];
  if (immediateParent) {
    const siblings = await collectAgyDirectChildren(immediateParent, dataDir);
    return (
      siblings.find((child) => child.agentId === agentId) ?? {
        agentId,
        parentSessionId: immediateParent,
      }
    );
  }

  // Fallback BFS through Swarm rosters / tool spawns (for brand-new nested
  // worker helpers not yet flushed to `conversation_summaries.db`).
  const MAX_BFS_VISITED = 64;
  const visited = new Set<string>([rootSessionId]);
  let frontier = rootChildren.map((child) => child.agentId);
  for (let depth = 1; depth < maxDepth && frontier.length > 0; depth++) {
    const nextFrontier: string[] = [];
    for (const parentId of frontier) {
      if (visited.has(parentId)) continue;
      if (visited.size >= MAX_BFS_VISITED) return null;
      visited.add(parentId);
      const children = await collectAgyDirectChildren(parentId, dataDir);
      const hit = children.find((child) => child.agentId === agentId);
      if (hit) return hit;
      for (const child of children) {
        if (!visited.has(child.agentId)) nextFrontier.push(child.agentId);
      }
    }
    frontier = nextFrontier;
  }

  return null;
}
