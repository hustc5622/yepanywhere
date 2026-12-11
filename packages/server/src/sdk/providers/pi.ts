import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type {
  ContextStatusSdkPayload,
  LlmGatewayRequestProtocol,
  LlmGatewaySessionConfig,
  ModelInfo,
  SessionRetryStatus,
  SlashCommand,
  ThinkingConfig,
} from "@yep-anywhere/shared";
import { PI_GOOGLE_AI_ULTRA_PROVIDER_ID } from "@yep-anywhere/shared";
import { getDataDir } from "../../config.js";
import { resolveGatewayKeyForChannel } from "../../llm-gateways/gateway-keys.js";
import {
  LLM_GATEWAYS_ENV,
  type LlmGatewayChannel,
  fetchLlmGatewayModels,
  isHiddenGatewayModel,
  isVisibleGatewayModel,
  resolveLlmGatewayChannels,
  resolveLlmGatewayProxyBaseUrl,
} from "../../llm-gateways/index.js";
import { getLogger } from "../../logging/logger.js";
import { getSessionFileOperationStore } from "../../session-files/codex-operations.js";
import { importPiFileOperations } from "../../session-files/pi-operations.js";
import {
  PI_AGENT_DIR,
  PI_SESSIONS_DIR,
  PI_SESSION_DIR_IS_EXACT,
  findPiSessionFile,
  getPiProjectSessionDir,
} from "../../sessions/pi-files.js";
import {
  piProviderId,
  qualifyPiModelId,
} from "../../sessions/pi-model-refs.js";
import {
  PI_ABANDONED_TOOL_RESULT_TEXT,
  canonicalizePiToolName,
  normalizePiToolInput,
} from "../../sessions/pi-tools.js";
import { PI_SIDE_COMMAND, PiSideChannel } from "../../side-conversations/pi.js";
import { SideConversationSession } from "../../side-conversations/session.js";
import {
  OWN_PROCESS_GROUP,
  terminateProcessTree,
} from "../../utils/processTree.js";
import { findPiCliPath } from "../cli-detection.js";
import {
  MessageQueue,
  buildUserPromptProjection,
  getUserPromptProjection,
} from "../messageQueue.js";
import type {
  ContentBlock,
  QueuedUserMessage,
  SDKMessage,
  UserMessage,
} from "../types.js";
import { googleSplitProxyEnv } from "./agy-network.js";
import { filterEnvForChildProcess } from "./env-filter.js";
import {
  piCommandCachePath,
  readPiCommandCache,
  writePiCommandCache,
} from "./pi-command-cache.js";
import {
  type PiAnthropicModelTraits,
  type PiThinkingLevelMap,
  piAnthropicModelTraits,
  piOpenAiCompatibleThinkingLevelMap,
  piPickerReasoningEfforts,
} from "./pi-model-compat.js";
import {
  type GoogleAiUltraCatalog,
  isGoogleAiUltraDisabled,
  loadGoogleAiUltraCatalog,
} from "./pi-google-ultra.js";
import {
  isPiNativeConfigEnabled,
  linkPiUserAuth,
  restorePiIsolatedAgentDir,
  syncPiNativeAgentDir,
} from "./pi-native-agent-dir.js";
import type {
  AgentProvider,
  AgentSession,
  AuthStatus,
  StartSessionOptions,
} from "./types.js";

const PI_APPROVAL_TITLE_PREFIX = "__YEP_PI_TOOL_APPROVAL__:";
// Live tool output relayed by the Yep extension through Pi's `ui.notify`
// channel; see packages/server/resources/pi-yep-extension.mjs.
const PI_PARTIAL_OUTPUT_PREFIX = "__YEP_PI_TOOL_PARTIAL__:";
const PI_PARTIAL_OUTPUT_LIMIT = 16_000;
// One entry per tool call in the current turn. Bounded so a long session with
// many tool calls cannot grow the map without limit.
const PI_PARTIAL_OUTPUT_OWNERS_LIMIT = 64;
const PI_MODEL_CATALOG_TTL_MS = 60_000;
const PI_CLOSE_GRACE_MS = 3_000;
const PI_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Pi's detectCompat targets api.openai.com by default: it promotes the system
 * prompt to the "developer" role and sends `store`/`max_completion_tokens`.
 * Generic OpenAI-compatible gateways (LiteLLM/one-api style, including the
 * shared aggregator gateways) reject the developer role with a 400, so pin the
 * strictly portable request shape for every dynamically registered model.
 */
const PI_OPENAI_COMPLETIONS_COMPAT = {
  supportsDeveloperRole: false,
  supportsStore: false,
  maxTokensField: "max_tokens",
} as const;

export interface PiProviderConfig {
  /** Path to the Pi executable (auto-detected when omitted). */
  piPath?: string;
  /** Pi native session root. */
  sessionsDir?: string;
  /**
   * Pi config directory for Yep-owned processes. With native config (the
   * default) it is an overlay of {@link userAgentDir}; see
   * `pi-native-agent-dir.ts`.
   */
  agentDir?: string;
  /** The user's own Pi agent dir (default `PI_AGENT_DIR`, `~/.pi/agent`). */
  userAgentDir?: string;
  /** Bundled Yep extension path (test seam). */
  extensionPath?: string;
  /** RPC command timeout. */
  timeout?: number;
  /**
   * Test seam for the Google AI Ultra catalog. Production probes `pi`.
   * `YEP_PI_GOOGLE_AI_ULTRA=off` skips that probe.
   */
  googleAiUltraCatalog?: () => Promise<GoogleAiUltraCatalog>;
}

interface JsonRecord {
  [key: string]: unknown;
}

interface PiRpcResponse extends JsonRecord {
  type: "response";
  id?: string;
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

interface PiModelRoute {
  /** Gateway channel this model is served by. Absent for a native Pi provider. */
  channel?: LlmGatewayChannel;
  /**
   * Official Pi provider id, such as `google-ai-ultra`. The model is not
   * registered through Yep's extension; Pi already knows it.
   */
  nativeProviderId?: string;
  /** Model id as the gateway (and therefore Pi) knows it. */
  bareModelId: string;
  protocols: LlmGatewayRequestProtocol[];
}

/** Route metadata retained at catalog-fetch time, before ids are flattened. */
interface PiCatalogRoute {
  channelId: string;
  bareModelId: string;
  protocols: LlmGatewayRequestProtocol[];
  nativeProviderId?: string;
}

interface PiModelCatalog {
  models: ModelInfo[];
  /** Yep-facing model id -> unambiguous source route. */
  routes: Map<string, PiCatalogRoute>;
}

interface PiRuntimeRef {
  sideChannel?: PiSideChannel;
  client?: PiRpcClient;
  models: ModelInfo[];
  /** Yep-facing (channel-qualified) model id -> routing information. */
  routes: Map<string, PiModelRoute>;
  currentProtocol?: LlmGatewayRequestProtocol;
  currentModel?: string;
  sessionId?: string;
  contextWindow?: number;
  /**
   * Last session entry id Yep has observed through `get_entries`. Used as the
   * `since` cursor so a turn only transfers the entries it appended.
   */
  leafEntryId?: string;
  /**
   * Manual compactions waiting for the session loop. They run between turns
   * so Pi never receives a prompt while it is compacting (Pi rejects that).
   */
  controlJobs: AsyncEventQueue<PiCompactJob>;
  /** A manual compaction is running; new input must wait for the next turn. */
  compacting?: boolean;
  /**
   * Newest compaction entry seen by `get_entries` and not yet reported. A
   * user-echo read can move the cursor past the entry before the matching
   * `compaction_end` is processed, so the entry is remembered here.
   */
  pendingCompactionEntry?: JsonRecord;
  /**
   * Steering prompts accepted by Pi and not yet echoed under their persisted
   * entry id. Pi delivers them mid-turn, after the current tool batch, so the
   * echo cannot ride the prompt's own `message_end`.
   */
  pendingSteers: PiPendingUserPrompt[];
}

interface PiCompactJob {
  customInstructions?: string;
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Pi summarizes the whole context with the active model; a long session on a
 * slow model can take far longer than an ordinary RPC command.
 */
const PI_COMPACT_TIMEOUT_MS = 30 * 60_000;

/**
 * One id per compaction for its live status rows. The display overlay only
 * retains rows with an id, so an anonymous "compacting" status was lost on the
 * next source refresh and the transcript fell back to a plain busy spinner.
 * The closing `status: null` reuses the id and retires the row in place.
 */
function piCompactionStatusId(): string {
  return `pi-compaction-status-${randomUUID()}`;
}

/** `get_commands` is answered from memory; startup never waits long on it. */
const PI_STARTUP_COMMANDS_TIMEOUT_MS = 3_000;

/** The prompt Yep has handed to Pi whose persisted entry id is still unknown. */
interface PiPendingUserPrompt {
  uuid: string;
  tempId?: string;
  internalPrompt: string;
  publicPrompt: string;
}

interface PiStreamState {
  assistantId: string | null;
  blocks: Map<number, ContentBlock>;
  sequence: number;
  pendingUser?: PiPendingUserPrompt;
  /**
   * Assistant message that introduced each tool_use id. A partial-output relay
   * arrives after that message already ended, so the synthesized live snapshot
   * has to reuse the same uuid (and envelope) for the client to merge it into
   * the pending tool call instead of appending a new row.
   */
  toolCallOwners: Map<string, SDKMessage>;
  toolOutputSnapshots: Map<
    string,
    { terminal: string; log: string; combined: string }
  >;
  /** Status row id of the automatic compaction running inside this turn. */
  compactionStatusId?: string;
}

interface PiExtensionProviderConfig {
  providers: Array<{
    id: string;
    config: {
      name: string;
      baseUrl: string;
      api: "openai-completions" | "anthropic-messages";
      headers?: Record<string, string>;
      models: Array<{
        id: string;
        name: string;
        reasoning: boolean;
        input: Array<"text" | "image">;
        cost: {
          input: number;
          output: number;
          cacheRead: number;
          cacheWrite: number;
        };
        contextWindow: number;
        maxTokens: number;
        thinkingLevelMap?: PiThinkingLevelMap;
        compat?:
          | typeof PI_OPENAI_COMPLETIONS_COMPAT
          | NonNullable<PiAnthropicModelTraits["compat"]>;
      }>;
    };
  }>;
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * Map Pi's `auto_retry_start` payload onto Yep's provider-neutral retry status.
 *
 * `delayMs` is a duration; the UI renders a wall-clock deadline, so it is
 * resolved against the moment the event arrived.
 */
/** Text of a persisted Pi user entry, matching how Pi stores a prompt. */
function piUserEntryText(entry: JsonRecord): string | undefined {
  const message = isRecord(entry.message) ? entry.message : undefined;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

function piRetryStatus(event: JsonRecord): SessionRetryStatus {
  const attempt = numberValue(event.attempt);
  const maxAttempts = numberValue(event.maxAttempts);
  const delayMs = numberValue(event.delayMs);
  const errorMessage = stringValue(event.errorMessage);
  const message =
    errorMessage && maxAttempts
      ? `${errorMessage} (attempt ${attempt ?? 1}/${maxAttempts})`
      : errorMessage;
  return {
    ...(attempt !== undefined ? { attempt } : {}),
    ...(message ? { message } : {}),
    ...(delayMs !== undefined ? { next: Date.now() + delayMs } : {}),
  };
}

function toIsoTimestamp(value: unknown): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  return new Date().toISOString();
}

function protocolApi(
  protocol: LlmGatewayRequestProtocol,
): "openai-completions" | "anthropic-messages" {
  return protocol === "anthropic" ? "anthropic-messages" : "openai-completions";
}

function anthropicGatewayBaseUrl(apiBase: string): string {
  return apiBase.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function normalizePiThinkingLevel(value: string | undefined): string {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "default" || normalized === "auto") {
    return "medium";
  }
  if (normalized === "on") return "medium";
  if (PI_THINKING_LEVELS.has(normalized)) return normalized;
  throw new Error(`Pi does not support thinking level "${value}"`);
}

function initialPiThinkingLevel(
  thinking: ThinkingConfig | undefined,
  effort: string | undefined,
): string {
  if (thinking?.type === "disabled" || !thinking) return "off";
  return normalizePiThinkingLevel(effort);
}

function cloneModels(models: readonly ModelInfo[]): ModelInfo[] {
  return models.map((model) => ({
    ...model,
    supportedRequestProtocols: model.supportedRequestProtocols
      ? [...model.supportedRequestProtocols]
      : undefined,
    supportedReasoningEfforts: model.supportedReasoningEfforts?.map(
      (effort) => ({ ...effort }),
    ),
  }));
}

function clonePiModelCatalog(catalog: PiModelCatalog): PiModelCatalog {
  return {
    models: cloneModels(catalog.models),
    routes: new Map(
      Array.from(
        catalog.routes,
        ([modelId, route]): [string, PiCatalogRoute] => [
          modelId,
          { ...route, protocols: [...route.protocols] },
        ],
      ),
    ),
  };
}

/**
 * Advertise the named efforts Pi will actually honour for each model.
 *
 * A dynamically registered model without a `thinkingLevelMap` exposes
 * off/minimal/low/medium/high and clamps xhigh/max, so most models get the
 * three lossless levels; adaptive Claude models also get the `xhigh`/`max`
 * entries their registered level map carries (see `pi-model-compat.ts`).
 */
function withPiReasoningCapabilities(
  models: ModelInfo[],
  routes: ReadonlyMap<string, PiCatalogRoute>,
): ModelInfo[] {
  return models.map((model) => ({
    ...model,
    supportedReasoningEfforts: piPickerReasoningEfforts(
      routes.get(model.id)?.bareModelId ?? model.id,
    ).map((reasoningEffort) => ({ reasoningEffort })),
    defaultReasoningEffort: "medium",
    supportsEffort: true,
  }));
}

function modelProtocols(model: ModelInfo): LlmGatewayRequestProtocol[] {
  return model.supportedRequestProtocols?.length
    ? [...model.supportedRequestProtocols]
    : ["openai-compatible", "anthropic"];
}

function applyPiSessionModelConfig(
  models: ModelInfo[],
  sessionConfig: LlmGatewaySessionConfig | undefined,
): ModelInfo[] {
  if (!sessionConfig) return models;
  return models.map((model) => {
    if (model.id !== sessionConfig.model) return model;
    return {
      ...model,
      name: sessionConfig.name ?? model.name,
      contextWindow: sessionConfig.limits?.context ?? model.contextWindow,
      maxOutputTokens: sessionConfig.limits?.output ?? model.maxOutputTokens,
    };
  });
}

/**
 * Build the process-local Pi provider catalog: one generated provider per
 * (gateway channel x request protocol) that has at least one model.
 *
 * Models are registered under their bare gateway id because Pi identifies a
 * model as a (provider, modelId) pair; the channel namespace only exists on
 * Yep's side.
 */
function buildPiExtensionConfig(
  routes: Map<string, PiModelRoute>,
  models: ModelInfo[],
): PiExtensionProviderConfig {
  const modelsById = new Map(models.map((model) => [model.id, model]));
  const providers: PiExtensionProviderConfig["providers"] = [];
  const byProvider = new Map<
    string,
    {
      channel: LlmGatewayChannel;
      protocol: LlmGatewayRequestProtocol;
      models: PiExtensionProviderConfig["providers"][number]["config"]["models"];
    }
  >();

  for (const [qualifiedId, route] of routes) {
    if (route.nativeProviderId || !route.channel) continue;
    const channel = route.channel;
    const model = modelsById.get(qualifiedId);
    if (!model) continue;
    for (const protocol of route.protocols) {
      const id = piProviderId(protocol, channel);
      const entry = byProvider.get(id) ?? {
        channel,
        protocol,
        models: [],
      };
      const openAiThinkingLevelMap =
        protocol === "openai-compatible"
          ? piOpenAiCompatibleThinkingLevelMap(route.bareModelId)
          : undefined;
      entry.models.push({
        id: route.bareModelId,
        name: model.name || route.bareModelId,
        // The gateway catalog does not expose a universal reasoning flag.
        // Register reasoning support; the session starts with thinking off
        // unless the user opts in through Yep's Codex-style control.
        reasoning: true,
        input: ["text", "image"] as Array<"text" | "image">,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: model.contextWindow ?? 200_000,
        maxTokens:
          model.maxOutputTokens ??
          Math.min(32_768, Math.max(4_096, model.contextWindow ?? 32_768)),
        ...(protocol === "openai-compatible"
          ? {
              compat: PI_OPENAI_COMPLETIONS_COMPAT,
              // Without it Pi clamps a requested xhigh/max down to high.
              ...(openAiThinkingLevelMap
                ? { thinkingLevelMap: openAiThinkingLevelMap }
                : {}),
            }
          : // Current Claude releases reject the legacy budget-based thinking
            // payload, which is all Pi sends for a model registered without
            // these traits.
            piAnthropicModelTraits(route.bareModelId)),
      });
      byProvider.set(id, entry);
    }
  }

  for (const [id, entry] of byProvider) {
    if (entry.models.length === 0) continue;
    const { channel, protocol } = entry;
    const headers = channel.subModule
      ? { "X-Sub-Module": channel.subModule }
      : undefined;
    const baseUrl =
      protocol === "anthropic"
        ? // @anthropic-ai/sdk appends /v1/messages itself; a gateway base
          // already ends in /v1.
          anthropicGatewayBaseUrl(channel.apiBase)
        : // Only the default channel can use the bridge's gateway proxy: that
          // proxy has one hardcoded upstream (the default gateway) and injects
          // its sub-module header, so routing another channel through it would
          // silently send the request to the wrong gateway.
          ((channel.isDefault
            ? resolveLlmGatewayProxyBaseUrl(process.env)
            : undefined) ?? channel.apiBase);
    providers.push({
      id,
      config: {
        name: `${channel.label} (${
          protocol === "anthropic" ? "Anthropic" : "OpenAI-compatible"
        })`,
        baseUrl,
        api: protocolApi(protocol),
        headers,
        models: entry.models,
      },
    });
  }

  return {
    providers,
  };
}

/** Map every catalog model back to the channel and protocols that serve it. */
function buildPiModelRoutes(
  channels: readonly LlmGatewayChannel[],
  catalogRoutes: ReadonlyMap<string, PiCatalogRoute>,
): Map<string, PiModelRoute> {
  const channelsById = new Map(
    channels.map((channel) => [channel.id, channel]),
  );
  const routes = new Map<string, PiModelRoute>();
  for (const [modelId, catalogRoute] of catalogRoutes) {
    if (catalogRoute.nativeProviderId) {
      routes.set(modelId, {
        nativeProviderId: catalogRoute.nativeProviderId,
        bareModelId: catalogRoute.bareModelId,
        protocols: [],
      });
      continue;
    }
    const channel = channelsById.get(catalogRoute.channelId);
    if (!channel) continue;
    routes.set(modelId, {
      channel,
      bareModelId: catalogRoute.bareModelId,
      protocols: [...catalogRoute.protocols],
    });
  }
  return routes;
}

/**
 * Resolve a requested model id against the active catalog.
 *
 * Sessions and saved defaults created before multi-gateway support store a
 * bare id, and a channel can also be renamed or removed, so an unqualified id
 * falls back to any channel that serves that bare model (preferring the
 * default channel) instead of failing the session start.
 */
/**
 * Provider id Pi should use for a route. Native plans (Google AI Ultra) keep
 * Pi's own provider id; gateway models use the generated extension provider.
 */
function resolvePiRouteTarget(
  route: PiModelRoute,
  preferredProtocol: LlmGatewayRequestProtocol | undefined,
  currentProtocol: LlmGatewayRequestProtocol | undefined,
): { providerId: string; protocol?: LlmGatewayRequestProtocol } {
  if (route.nativeProviderId) return { providerId: route.nativeProviderId };
  if (!route.channel) {
    throw new Error(`Pi model "${route.bareModelId}" has no endpoint`);
  }
  const protocol =
    preferredProtocol && route.protocols.includes(preferredProtocol)
      ? preferredProtocol
      : currentProtocol && route.protocols.includes(currentProtocol)
        ? currentProtocol
        : route.protocols[0];
  if (!protocol) {
    throw new Error(`Pi model "${route.bareModelId}" has no endpoint`);
  }
  return {
    providerId: piProviderId(protocol, route.channel),
    protocol,
  };
}

function resolvePiModelRoute(
  routes: Map<string, PiModelRoute>,
  requested: string,
): { modelId: string; route: PiModelRoute } | null {
  const exact = routes.get(requested);
  if (exact) return { modelId: requested, route: exact };

  const candidates = Array.from(routes.entries()).filter(
    ([, route]) => route.bareModelId === requested,
  );
  const preferred =
    candidates.find(([, route]) => route.channel?.isDefault) ?? candidates[0];
  if (!preferred) return null;
  return { modelId: preferred[0], route: preferred[1] };
}

class AsyncEventQueue<T> {
  private values: T[] = [];
  private waiters: Array<(value: T | null) => void> = [];
  private ended = false;

  push(value: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter(value);
    else this.values.push(value);
  }

  end(): void {
    if (this.ended) return;
    this.ended = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }

  next(): Promise<T | null> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve(value);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  get isEnded(): boolean {
    return this.ended;
  }

  /** Synchronously take an already-queued value without waiting. */
  tryNext(): T | undefined {
    return this.values.shift();
  }

  /**
   * Wait for the next value or for `other` to settle, whichever is first.
   * When `other` wins, the pending waiter is withdrawn so no later value is
   * swallowed by an abandoned read. `other` must never reject.
   */
  nextOr<U>(other: Promise<U>): Promise<{ value: T | null } | { other: U }> {
    const value = this.values.shift();
    if (value !== undefined) return Promise.resolve({ value });
    if (this.ended) return Promise.resolve({ value: null });
    return new Promise((resolve) => {
      let done = false;
      const waiter = (next: T | null) => {
        if (done) return;
        done = true;
        resolve({ value: next });
      };
      this.waiters.push(waiter);
      void other.then((result) => {
        if (done) return;
        done = true;
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        resolve({ other: result });
      });
    });
  }

  /** End the queue and return values nobody consumed. */
  drain(): T[] {
    this.end();
    return this.values.splice(0);
  }
}

/**
 * Pi's live `/` list over RPC: extension commands, prompt templates and
 * skills, exactly as `get_commands` reports them. Built-in TUI commands are
 * not part of RPC. Yep's own side-conversation command stays hidden.
 */
export function piSlashCommands(response: PiRpcResponse): SlashCommand[] {
  const data = isRecord(response.data) ? response.data : {};
  const commands = Array.isArray(data.commands) ? data.commands : [];
  const seen = new Set<string>();
  return commands.flatMap((command): SlashCommand[] => {
    if (!isRecord(command) || typeof command.name !== "string") return [];
    const name = command.name.trim();
    if (!name || name === PI_SIDE_COMMAND || seen.has(name)) return [];
    seen.add(name);
    const source =
      command.source === "extension" ||
      command.source === "prompt" ||
      command.source === "skill"
        ? command.source
        : undefined;
    return [
      {
        name,
        description:
          typeof command.description === "string"
            ? command.description.trim()
            : "",
        ...(source ? { source } : {}),
      },
    ];
  });
}

/** Minimal strict-LF client for Pi's documented JSONL RPC protocol. */
class PiRpcClient {
  private child?: ChildProcessWithoutNullStreams;
  private stdoutBuffer = "";
  private readonly events = new AsyncEventQueue<JsonRecord>();
  private readonly pending = new Map<
    string,
    {
      command: string;
      resolve: (response: PiRpcResponse) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private nextId = 1;

  constructor(
    private readonly timeoutMs: number,
    private readonly sideChannel?: PiSideChannel,
  ) {}

  start(
    command: string,
    args: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): void {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      // Tool commands Pi runs must end with it, not outlive a close.
      detached: OWN_PROCESS_GROUP,
    });
    this.child = child;
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.acceptStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      if (chunk.trim()) {
        // Provider stderr may include request headers or prompt fragments.
        getLogger().debug(
          { bytes: Buffer.byteLength(chunk) },
          "Pi RPC emitted stderr",
        );
      }
    });
    child.once("error", (error) => this.finish(error));
    child.once("close", (code, signal) => {
      const error =
        code === 0 || this.pending.size === 0
          ? undefined
          : new Error(
              `Pi RPC exited before responding (code=${code ?? "null"}, signal=${signal ?? "none"})`,
            );
      this.finish(error);
    });
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  isAlive(): boolean {
    return Boolean(
      this.child && this.child.exitCode === null && !this.child.killed,
    );
  }

  async send(
    command: JsonRecord,
    options: { timeoutMs?: number } = {},
  ): Promise<PiRpcResponse> {
    const id = `yep-pi-${this.nextId++}`;
    const type = stringValue(command.type) ?? "unknown";
    const child = this.child;
    if (!child || !this.isAlive() || !child.stdin.writable) {
      throw new Error("Pi RPC process is not running");
    }

    const response = new Promise<PiRpcResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Pi RPC command "${type}" timed out`));
      }, options.timeoutMs ?? this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { command: type, resolve, reject, timer });
    });
    child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
    return response;
  }

  sendExtensionResponse(response: JsonRecord): void {
    const child = this.child;
    if (!child || !this.isAlive() || !child.stdin.writable) return;
    child.stdin.write(`${JSON.stringify(response)}\n`);
  }

  nextEvent(): Promise<JsonRecord | null> {
    return this.events.next();
  }

  /** Next event, or `other`'s result if it settles first (never swallows). */
  nextEventOr<U>(
    other: Promise<U>,
  ): Promise<{ value: JsonRecord | null } | { other: U }> {
    return this.events.nextOr(other);
  }

  /** An event that has already arrived, without waiting for more. */
  tryNextEvent(): JsonRecord | undefined {
    return this.events.tryNext();
  }

  close(): void {
    this.sideChannel?.close();
    this.events.end();
    const child = this.child;
    if (!child) return;
    if (child.stdin.writable) child.stdin.end();
    if (child.exitCode === null && !child.killed)
      void terminateProcessTree(child, PI_CLOSE_GRACE_MS);
  }

  private acceptStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      let line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      this.acceptLine(line);
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private acceptLine(line: string): void {
    if (!line.trim()) return;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      getLogger().warn("Pi RPC emitted malformed JSONL; record ignored");
      return;
    }
    if (!isRecord(value)) return;
    if (value.type === "response" && typeof value.id === "string") {
      const pending = this.pending.get(value.id);
      if (!pending) return;
      this.pending.delete(value.id);
      clearTimeout(pending.timer);
      const response = value as PiRpcResponse;
      if (response.success) pending.resolve(response);
      else {
        pending.reject(
          new Error(
            response.error ||
              `Pi RPC command "${pending.command}" was rejected`,
          ),
        );
      }
      return;
    }
    if (!this.sideChannel?.accept(value)) this.events.push(value);
  }

  private finish(error?: Error): void {
    this.sideChannel?.close();
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error ?? new Error("Pi RPC process exited"));
    }
    this.pending.clear();
    this.events.end();
  }
}

/** Pi coding-agent provider backed by its native `--mode rpc` transport. */
export class PiProvider implements AgentProvider {
  readonly name = "pi" as const;
  readonly displayName = "Pi";
  readonly supportsPermissionMode = true;
  readonly permissionModes = [
    "default",
    "acceptEdits",
    "plan",
    "bypassPermissions",
  ] as const;
  readonly supportsThinkingToggle = true;
  readonly supportsSlashCommands = true;

  private readonly configuredPath?: string;
  private readonly sessionsDir: string;
  private readonly agentDir: string;
  private readonly commandCachePath: string;
  private readonly userAgentDir: string;
  private readonly extensionPath: string;
  private readonly timeout: number;
  private readonly googleAiUltraCatalog?: () => Promise<GoogleAiUltraCatalog>;
  private modelCache?: { catalog: PiModelCatalog; at: number };
  /** In-flight background refresh, shared so concurrent callers fetch once. */
  private modelRefresh?: Promise<PiModelCatalog>;
  /** Last successful catalog per channel, used when one gateway is failing. */
  private readonly channelModelCache = new Map<string, ModelInfo[]>();

  constructor(config: PiProviderConfig = {}) {
    this.configuredPath = config.piPath;
    this.sessionsDir = config.sessionsDir ?? PI_SESSIONS_DIR;
    this.agentDir = config.agentDir ?? join(getDataDir(), "pi-agent");
    // Resolved now, not at write time: a late write must land in the data
    // dir this provider was created for.
    this.commandCachePath = piCommandCachePath();
    this.userAgentDir = config.userAgentDir ?? PI_AGENT_DIR;
    this.extensionPath =
      config.extensionPath ??
      resolve(import.meta.dirname, "../../../resources/pi-yep-extension.mjs");
    this.timeout = config.timeout ?? 300_000;
    this.googleAiUltraCatalog = config.googleAiUltraCatalog;
  }

  /** Drop cached gateway and Google AI Ultra catalogs after sign-in or sign-out. */
  invalidateModelCatalog(): void {
    this.modelCache = undefined;
    this.modelRefresh = undefined;
  }

  async isInstalled(): Promise<boolean> {
    return (await this.findPiPath()) !== null;
  }

  async isAuthenticated(): Promise<boolean> {
    return (await this.getAuthStatus()).authenticated;
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const installed = await this.isInstalled();
    const gateway = resolveLlmGatewayChannels(process.env).length > 0;
    const ultra = installed
      ? (await this.googleUltraState()).authenticated
      : false;
    const authenticated = gateway || ultra;
    return {
      installed,
      authenticated: installed && authenticated,
      enabled: installed && authenticated,
    };
  }

  private async googleUltraState(): Promise<GoogleAiUltraCatalog> {
    if (this.googleAiUltraCatalog) return this.googleAiUltraCatalog();
    if (isGoogleAiUltraDisabled()) {
      return { authenticated: false, models: [] };
    }
    const piPath = await this.findPiPath();
    if (!piPath) return { authenticated: false, models: [] };
    return loadGoogleAiUltraCatalog(piPath);
  }

  /**
   * Pi mirrors Yep's executable gateway catalogs.
   *
   * Every configured channel is fetched concurrently and merged, with models
   * from non-default channels namespaced as `<channelId>/<modelId>` because
   * gateways commonly expose the same model id. A channel that fails keeps its
   * last successful catalog instead of disappearing, so one unreachable gateway
   * cannot empty the picker.
   *
   * Superseded families and non-chat endpoints are filtered out here only.
   * Session start and mid-session routing use {@link loadRoutableCatalog}, so a
   * session already pinned to a filtered-out model still resumes.
   */
  async getAvailableModels(options?: {
    waitForRefresh?: boolean;
  }): Promise<ModelInfo[]> {
    const catalog = await this.loadRoutableCatalog(options);
    return catalog.models.filter((model) => {
      const route = catalog.routes.get(model.id);
      if (route?.nativeProviderId === PI_GOOGLE_AI_ULTRA_PROVIDER_ID) return true;
      const bareModelId = route?.bareModelId ?? model.id;
      return (
        isVisibleGatewayModel(bareModelId) && !isHiddenGatewayModel(model.id)
      );
    });
  }

  /**
   * The full catalog, including models a picker does not offer.
   *
   * A caller that passes `waitForRefresh: false` never blocks on the gateways,
   * but a stale cache is still revalidated in the background. Without that the
   * listing endpoints — which all pass `false` — would pin the very first
   * catalog a process ever fetched, so a model the gateway added later stayed
   * invisible until a restart or an explicit `?fresh=1` request.
   */
  private async loadRoutableCatalog(options?: {
    waitForRefresh?: boolean;
  }): Promise<PiModelCatalog> {
    const cached = this.modelCache;
    const cacheFresh =
      cached !== undefined && Date.now() - cached.at < PI_MODEL_CATALOG_TTL_MS;
    if (cached && cacheFresh) return clonePiModelCatalog(cached.catalog);
    if (cached && options?.waitForRefresh === false) {
      void this.refreshRoutableCatalog().catch(() => undefined);
      return clonePiModelCatalog(cached.catalog);
    }
    return clonePiModelCatalog(await this.refreshRoutableCatalog());
  }

  /** Fetch every channel once, deduplicating concurrent refreshes. */
  private refreshRoutableCatalog(): Promise<PiModelCatalog> {
    const pending = this.modelRefresh;
    if (pending) return pending;
    const refresh = this.fetchRoutableCatalog()
      .catch((error: unknown) => {
        getLogger().warn(
          { error: error instanceof Error ? error.message : String(error) },
          "Unable to refresh the Pi model catalog",
        );
        const cached = this.modelCache;
        return cached
          ? clonePiModelCatalog(cached.catalog)
          : { models: [], routes: new Map<string, PiCatalogRoute>() };
      })
      .finally(() => {
        if (this.modelRefresh === refresh) this.modelRefresh = undefined;
      });
    this.modelRefresh = refresh;
    return refresh;
  }

  private async fetchRoutableCatalog(): Promise<PiModelCatalog> {
    const cached = this.modelCache;
    const channels = resolveLlmGatewayChannels(process.env);
    const ultra = await this.googleUltraState();
    const ultraModels = ultra.authenticated ? ultra.models : [];
    if (channels.length === 0 && ultraModels.length === 0) {
      return { models: [], routes: new Map() };
    }

    const results = await Promise.allSettled(
      channels.map((channel) => fetchLlmGatewayModels(channel)),
    );

    const merged: ModelInfo[] = [];
    const routes = new Map<string, PiCatalogRoute>();
    let anyFresh = false;
    for (const [index, channel] of channels.entries()) {
      const result = results[index];
      let channelModels: ModelInfo[] | undefined;
      if (result?.status === "fulfilled") {
        anyFresh = true;
        // Keep the raw ids in the per-channel cache. Their source channel is
        // the only unambiguous way to distinguish a default model such as
        // `openai/gpt-5` from `gpt-5` on an extra channel named `openai`.
        channelModels = cloneModels(result.value);
        this.channelModelCache.set(channel.id, channelModels);
      } else {
        channelModels = this.channelModelCache.get(channel.id);
        getLogger().warn(
          {
            channel: channel.id,
            reusedCachedModels: channelModels?.length ?? 0,
            error:
              result?.reason instanceof Error
                ? result.reason.message
                : String(result?.reason),
          },
          "Unable to load a Pi model catalog from an LLM gateway channel",
        );
      }
      for (const rawModel of channelModels ?? []) {
        const modelId = qualifyPiModelId(channel, rawModel.id);
        const retained = routes.get(modelId);
        if (retained) {
          // The public slash-qualified id cannot represent both routes. Keep
          // the first channel (default is ordered first) and, crucially, keep
          // its original route instead of reparsing the ambiguous display id.
          getLogger().warn(
            {
              modelId,
              retainedChannel: retained.channelId,
              skippedChannel: channel.id,
              skippedBareModelId: rawModel.id,
            },
            "Ignoring an ambiguous Pi model id from an LLM gateway channel",
          );
          continue;
        }
        routes.set(modelId, {
          channelId: channel.id,
          bareModelId: rawModel.id,
          protocols: modelProtocols(rawModel),
        });
        merged.push({
          ...rawModel,
          id: modelId,
          name: channel.isDefault
            ? rawModel.name
            : `${rawModel.name} (${channel.label})`,
        });
      }
    }

    // Drop caches for channels that are no longer configured.
    const configured = new Set(channels.map((channel) => channel.id));
    for (const channelId of this.channelModelCache.keys()) {
      if (!configured.has(channelId)) this.channelModelCache.delete(channelId);
    }

    for (const model of ultraModels) {
      if (routes.has(model.id)) continue;
      const bareModelId = model.id.startsWith(
        `${PI_GOOGLE_AI_ULTRA_PROVIDER_ID}/`,
      )
        ? model.id.slice(PI_GOOGLE_AI_ULTRA_PROVIDER_ID.length + 1)
        : model.id;
      routes.set(model.id, {
        channelId: PI_GOOGLE_AI_ULTRA_PROVIDER_ID,
        bareModelId,
        protocols: [],
        nativeProviderId: PI_GOOGLE_AI_ULTRA_PROVIDER_ID,
      });
      merged.push(model);
    }

    if (!anyFresh && merged.length === 0) {
      return cached
        ? clonePiModelCatalog(cached.catalog)
        : { models: [], routes: new Map() };
    }

    const models = [
      ...merged.filter(
        (model) =>
          routes.get(model.id)?.nativeProviderId ===
          PI_GOOGLE_AI_ULTRA_PROVIDER_ID,
      ),
      ...withPiReasoningCapabilities(
        merged.filter(
          (model) =>
            routes.get(model.id)?.nativeProviderId !==
            PI_GOOGLE_AI_ULTRA_PROVIDER_ID,
        ),
        routes,
      ),
    ];
    const catalog = { models, routes };
    this.modelCache = { catalog: clonePiModelCatalog(catalog), at: Date.now() };
    return clonePiModelCatalog(catalog);
  }

  async startSession(options: StartSessionOptions): Promise<AgentSession> {
    const queue = new MessageQueue({
      preserveAttachments: true,
      preserveClientMetadata: true,
    });
    if (options.initialMessage) queue.push(options.initialMessage);

    const abortController = new AbortController();
    const runtime: PiRuntimeRef = {
      models: [],
      routes: new Map(),
      controlJobs: new AsyncEventQueue<PiCompactJob>(),
      pendingSteers: [],
    };
    const iterator = this.runSession(
      options,
      queue,
      runtime,
      abortController.signal,
    );
    const requireClient = (): PiRpcClient => {
      if (!runtime.client) throw new Error("Pi RPC is not initialized yet");
      return runtime.client;
    };
    const sideChannel = new PiSideChannel((command) =>
      requireClient().send(command),
    );
    runtime.sideChannel = sideChannel;
    const sideConversations = new SideConversationSession({
      ready: () => Boolean(runtime.sessionId && runtime.client?.isAlive()),
      parentId: () => runtime.sessionId ?? "",
      supportsImages: true,
      create: (context, emit) => sideChannel.create(context, emit),
    });
    const routeModel = async (
      requestedModelId: string,
      preferredProtocol?: LlmGatewayRequestProtocol,
    ) => {
      const resolved = resolvePiModelRoute(runtime.routes, requestedModelId);
      if (!resolved) {
        throw new Error(
          `Pi model "${requestedModelId}" is not in the active catalog`,
        );
      }
      const { modelId, route } = resolved;
      const target = resolvePiRouteTarget(
        route,
        preferredProtocol,
        runtime.currentProtocol,
      );
      await requireClient().send({
        type: "set_model",
        provider: target.providerId,
        // Pi knows the model under its bare id; the channel namespace only
        // exists on Yep's side.
        modelId: route.bareModelId,
      });
      runtime.currentModel = modelId;
      runtime.currentProtocol = target.protocol;
      runtime.contextWindow = runtime.models.find(
        (model) => model.id === modelId,
      )?.contextWindow;
    };

    return {
      iterator,
      queue,
      sideConversations,
      abort: () => {
        abortController.abort();
        queue.close();
        runtime.pendingSteers = [];
        const client = runtime.client;
        if (client?.isAlive()) {
          void client.send({ type: "abort" }).catch(() => undefined);
        }
        client?.close();
      },
      isProcessAlive: () => runtime.client?.isAlive() ?? false,
      get pid() {
        return runtime.client?.pid;
      },
      steer: async (message) => {
        // Pi rejects input while compacting; let Process queue it for the
        // turn that starts once the compaction finishes.
        if (runtime.compacting) return false;
        const projection = buildUserPromptProjection(message);
        await requireClient().send({
          type: "steer",
          message: projection.internalPrompt,
          images: this.imagesFromUserMessage(message),
        });
        // Delivered later in this turn; the echo at delivery keeps the display
        // projection keyed to the optimistic row the client already shows.
        runtime.pendingSteers.push({
          uuid: message.uuid ?? `pi-steer-${Date.now()}`,
          ...(message.tempId ? { tempId: message.tempId } : {}),
          internalPrompt: projection.internalPrompt,
          publicPrompt: projection.publicPrompt,
        });
        return true;
      },
      interrupt: async () => {
        await requireClient().send({ type: "abort" });
      },
      supportedModels: async () => this.getAvailableModels(),
      supportedCommands: async (): Promise<SlashCommand[]> => {
        // Callers (session load, composer listings) may ask while Pi is
        // still starting. Answer with the last list Pi reported for this
        // directory instead of throwing; init announces the live one.
        const client = runtime.client;
        if (!client?.isAlive()) {
          return (
            (await readPiCommandCache(options.cwd, this.commandCachePath).catch(
              () => null,
            )) ?? []
          );
        }
        const commands = piSlashCommands(
          await client.send({ type: "get_commands" }),
        );
        void writePiCommandCache(options.cwd, commands, this.commandCachePath);
        return commands;
      },
      setModel: async (model) => {
        if (!model) throw new Error("Pi requires an explicit model");
        await routeModel(model);
      },
      setMaxThinkingTokens: async (tokens) => {
        const level = tokens && tokens > 0 ? "medium" : "off";
        await requireClient().send({ type: "set_thinking_level", level });
      },
      setReasoningEffort: async (effort) => {
        await requireClient().send({
          type: "set_thinking_level",
          level: normalizePiThinkingLevel(effort),
        });
      },
      compact: async (compactOptions) => {
        requireClient();
        if (runtime.controlJobs.isEnded) {
          throw new Error("Pi session is no longer running");
        }
        const customInstructions = compactOptions?.customInstructions?.trim();
        // Queued behind any active turn instead of aborting it: Pi's own
        // manual compaction would discard the in-flight turn.
        await new Promise<void>((resolve, reject) => {
          runtime.controlJobs.push({
            ...(customInstructions ? { customInstructions } : {}),
            resolve,
            reject,
          });
        });
      },
      getContextUsage: async (): Promise<ContextStatusSdkPayload | null> => {
        const response = await requireClient().send({
          type: "get_session_stats",
        });
        const data = isRecord(response.data) ? response.data : {};
        const context = isRecord(data.contextUsage)
          ? data.contextUsage
          : undefined;
        const tokens = numberValue(context?.tokens);
        const contextWindow = numberValue(context?.contextWindow);
        const percentage = numberValue(context?.percent);
        const model = runtime.currentModel;
        if (!model || tokens === undefined || contextWindow === undefined) {
          return null;
        }
        return {
          source: "sdk",
          model,
          totalTokens: tokens,
          maxTokens: contextWindow,
          rawMaxTokens: contextWindow,
          percentage: percentage ?? (tokens / contextWindow) * 100,
          categories: [],
          mcpTools: [],
          memoryFiles: [],
          agents: [],
        };
      },
      initializationResult: async () => ({
        models: runtime.models.map((model) => ({
          id: model.id,
          contextWindow: model.contextWindow,
        })),
      }),
    };
  }

  private async *runSession(
    options: StartSessionOptions,
    queue: MessageQueue,
    runtime: PiRuntimeRef,
    signal: AbortSignal,
  ): AsyncIterableIterator<SDKMessage> {
    const piPath = await this.findPiPath();
    if (!piPath) {
      yield {
        type: "error",
        error:
          "Pi CLI not found. Install @earendil-works/pi-coding-agent and ensure `pi` is on PATH.",
      };
      return;
    }
    if (!existsSync(this.extensionPath)) {
      yield {
        type: "error",
        error: `Yep's Pi extension is missing: ${this.extensionPath}`,
      };
      return;
    }

    const channels = resolveLlmGatewayChannels(process.env);

    try {
      const catalog = await this.loadRoutableCatalog();
      const gatewaySessionConfig = options.llmGatewayConfig;
      const models = applyPiSessionModelConfig(
        catalog.models,
        gatewaySessionConfig,
      );
      if (models.length === 0) {
        throw new Error(
          "Pi needs a signed-in Google AI Ultra plan or an LLM gateway (YEP_LLM_GATEWAY_API_KEY, or extra channels in YEP_LLM_GATEWAYS).",
        );
      }
      runtime.models = models;
      runtime.routes = buildPiModelRoutes(channels, catalog.routes);

      const requestedModelId =
        gatewaySessionConfig?.model ?? options.model ?? models[0]?.id;
      if (!requestedModelId) throw new Error("No Pi model is available");
      // Sessions created before multi-gateway support stored bare model ids,
      // so an unqualified id resolves against any serving channel instead of
      // failing the resume.
      const resolvedModel = resolvePiModelRoute(
        runtime.routes,
        requestedModelId,
      );
      if (!resolvedModel) {
        throw new Error(`Pi model "${requestedModelId}" is not available`);
      }
      const requestedModel = resolvedModel.modelId;
      const requestedRoute = resolvedModel.route;
      if (requestedModel !== requestedModelId) {
        getLogger().info(
          {
            requestedModel: requestedModelId,
            resolvedModel: requestedModel,
            channel:
              requestedRoute.channel?.id ?? requestedRoute.nativeProviderId,
          },
          "Resolved a Pi model id without a channel prefix to a gateway channel",
        );
      }
      const requestedTarget = resolvePiRouteTarget(
        requestedRoute,
        gatewaySessionConfig?.requestProtocol,
        undefined,
      );
      const requestedProtocol = requestedTarget.protocol;
      const requestedProviderId = requestedTarget.providerId;

      const existing = options.resumeSessionId
        ? await findPiSessionFile(options.resumeSessionId, this.sessionsDir)
        : null;
      if (options.resumeSessionId && !existing) {
        throw new Error(
          `Pi session "${options.resumeSessionId}" was not found`,
        );
      }
      const activeSessionDir = existing
        ? dirname(existing.filePath)
        : PI_SESSION_DIR_IS_EXACT
          ? this.sessionsDir
          : getPiProjectSessionDir(options.cwd, this.sessionsDir);
      // Native config loads the user's Pi packages (MCP adapter, skills, ...)
      // exactly like their terminal `pi`; Yep only adds its own extension.
      // Synced per spawn so a restarted process picks up config changes.
      const nativeConfig = isPiNativeConfigEnabled();
      try {
        if (nativeConfig)
          await syncPiNativeAgentDir(this.userAgentDir, this.agentDir);
        else await restorePiIsolatedAgentDir(this.userAgentDir, this.agentDir);
      } catch (error) {
        getLogger().warn(
          {
            event: "pi_agent_dir_sync_failed",
            nativeConfig,
            error: error instanceof Error ? error.message : String(error),
          },
          "Failed to prepare Pi agent dir; starting with its current contents",
        );
      }
      if (requestedRoute.nativeProviderId) {
        try {
          await linkPiUserAuth(this.userAgentDir, this.agentDir);
        } catch (error) {
          getLogger().warn(
            {
              event: "pi_auth_link_failed",
              error: error instanceof Error ? error.message : String(error),
            },
            "Failed to link Pi auth.json into the agent dir",
          );
        }
      }
      const args = [
        "--mode",
        "rpc",
        // Pin startup to the generated provider so a stale default persisted
        // in Yep's isolated Pi settings cannot block a later catalog change.
        "--provider",
        requestedProviderId,
        "--model",
        requestedRoute.bareModelId,
        "--session-dir",
        activeSessionDir,
        ...(nativeConfig ? [] : ["--no-extensions"]),
        "--extension",
        this.extensionPath,
      ];
      if (existing) {
        args.push("--session", existing.filePath);
      }

      const childEnv = filterEnvForChildProcess(process.env);
      childEnv.YEP_PI_FILE_OPERATIONS_DIRECTORY = join(
        getSessionFileOperationStore().directory,
        "pi-ingress",
      );
      // Pi's bash tool inherits this environment, so every gateway credential
      // and the channel declaration itself are removed. The extension receives
      // the keys through YEP_PI_LLM_API_KEYS and deletes them once captured.
      // Scrub retired aliases too so a stale operator environment cannot leak
      // an unused credential into Pi tools.
      for (const key of [
        "YEP_LLM_GATEWAY_API_KEY",
        "YEP_LLM_GATEWAY_API_BASE",
        "YEP_LLM_GATEWAY_SUB_MODULE",
        "YEP_LLM_GATEWAY_PROXY_URL",
        "LLM_GATEWAY_PROXY_URL",
        "OPENCODE_LLM_API_KEY",
        "OPENCODE_LLM_API_BASE",
        "OPENCODE_LLM_SUB_MODULE",
        "LLM_API_KEY",
        "LLM_API_BASE",
        "LLM_SUB_MODULE",
        LLM_GATEWAYS_ENV,
        ...channels.flatMap((channel) =>
          channel.apiKeyEnv ? [channel.apiKeyEnv] : [],
        ),
      ]) {
        delete childEnv[key];
      }
      const extensionConfig = buildPiExtensionConfig(runtime.routes, models);
      childEnv.YEP_PI_LLM_API_KEYS = JSON.stringify(
        Object.fromEntries(
          extensionConfig.providers.flatMap((provider) => {
            const channel = channels.find(
              (candidate) =>
                piProviderId("anthropic", candidate) === provider.id ||
                piProviderId("openai-compatible", candidate) === provider.id,
            );
            if (!channel) return [];
            // A session can be pinned to one of the extra keys configured for
            // this channel; an unknown or foreign id falls back to the
            // environment key so a removed key degrades instead of failing.
            const sessionKey = resolveGatewayKeyForChannel(
              channel.id,
              options.llmGatewayKeyId,
            );
            if (
              options.llmGatewayKeyId &&
              !sessionKey &&
              !options.llmGatewayKeyId.startsWith("env:")
            ) {
              // Silent fallback here means the session starts burning another
              // credential than the user picked, which only shows up much
              // later as a quota error on the wrong key. Make it visible.
              getLogger().warn(
                {
                  event: "pi_gateway_key_unresolved",
                  channelId: channel.id,
                  llmGatewayKeyId: options.llmGatewayKeyId,
                },
                "Pi session key id did not resolve for this channel; using the environment key",
              );
            }
            return [[provider.id, sessionKey ?? channel.apiKey]];
          }),
        ),
      );
      childEnv.YEP_PI_PROVIDER_CONFIG = JSON.stringify(extensionConfig);
      // Pi persists every RPC set_model/set_thinking_level call to its global
      // settings.json. The overlay keeps that write out of the user's ~/.pi
      // tree; sessions still use the explicit native session directory above.
      childEnv.PI_CODING_AGENT_DIR = this.agentDir;
      childEnv.PI_SKIP_VERSION_CHECK = "1";

      if (runtime.sideChannel)
        childEnv.YEP_PI_SIDE_TOKEN = runtime.sideChannel.token;
      // Google AI Ultra refreshes OAuth and calls Gemini on Google hosts.
      // launchd does not inherit the shell proxy, so reuse the Antigravity
      // splitter: only those domains go out through YEP_AGY_PROXY.
      Object.assign(childEnv, await googleSplitProxyEnv());
      const client = new PiRpcClient(this.timeout, runtime.sideChannel);
      runtime.client = client;
      client.start(piPath, args, options.cwd, childEnv);

      if (options.resumeSessionAt) {
        const fork = await client.send({
          type: "fork",
          entryId: options.resumeSessionAt,
        });
        const data = isRecord(fork.data) ? fork.data : {};
        if (data.cancelled === true) {
          throw new Error("Pi cancelled the requested session fork");
        }
      }

      // A native fork replaces Pi's AgentSession and replays the source
      // branch's model/thinking entries. Apply Yep's requested values after
      // that replacement so the edited turn uses the current form settings.
      await client.send({
        type: "set_model",
        provider: requestedProviderId,
        modelId: requestedRoute.bareModelId,
      });
      runtime.currentModel = requestedModel;
      runtime.currentProtocol = requestedProtocol;
      runtime.contextWindow = models.find(
        (model) => model.id === requestedModel,
      )?.contextWindow;

      const thinkingLevel = initialPiThinkingLevel(
        options.thinking,
        options.reasoningEffort ?? options.effort,
      );
      await client.send({ type: "set_thinking_level", level: thinkingLevel });

      const stateResponse = await client.send({ type: "get_state" });
      const state = isRecord(stateResponse.data) ? stateResponse.data : {};
      const sessionId = stringValue(state.sessionId);
      if (!sessionId) throw new Error("Pi RPC state omitted the session ID");
      const activeThinkingLevel =
        stringValue(state.thinkingLevel) ?? thinkingLevel;
      runtime.sessionId = sessionId;

      // Pi loads extensions, prompts and skills at startup, so its `/` list
      // is fixed for this process. Announce it with init so a viewer that is
      // already open gets the list without reloading the session.
      let slashCommands: SlashCommand[] | undefined;
      try {
        // Bounded: a missing list must not hold up the session start.
        slashCommands = piSlashCommands(
          await client.send(
            { type: "get_commands" },
            { timeoutMs: PI_STARTUP_COMMANDS_TIMEOUT_MS },
          ),
        );
        if (!signal.aborted) {
          void writePiCommandCache(
            options.cwd,
            slashCommands,
            this.commandCachePath,
          );
        }
      } catch (error) {
        getLogger().debug({ error }, "Pi get_commands failed at startup");
      }

      yield {
        type: "system",
        subtype: "init",
        session_id: sessionId,
        cwd: options.cwd,
        model: requestedModel,
        reasoningEffort: activeThinkingLevel,
        ...(slashCommands ? { slash_commands: slashCommands } : {}),
      };

      // Wait on user input and manual compactions together. A compaction is
      // only picked up here, between turns, so Pi never sees a prompt while it
      // is compacting; a pending user read survives the compaction.
      //
      // Pi events are read here too. An extension can start a run on its own
      // while Yep is idle (`sendMessage(..., { triggerTurn })`: async subagent
      // results, goal continuation, schedulers). Those events used to sit in
      // the RPC queue unread: the session looked idle while Pi worked, and the
      // next prompt consumed the stale `agent_settled` as its own end.
      const userMessages = queue.generator();
      let pendingUser: ReturnType<typeof userMessages.next> | undefined;
      let pendingInput:
        | Promise<
            | { value: PiCompactJob | null }
            | { other: Awaited<ReturnType<typeof userMessages.next>> }
          >
        | undefined;
      while (!signal.aborted) {
        pendingUser ??= userMessages.next();
        pendingInput ??= runtime.controlJobs.nextOr(pendingUser);
        const raced = await client.nextEventOr(pendingInput);
        if ("value" in raced) {
          const event = raced.value;
          if (!event) {
            if (signal.aborted) break;
            throw new Error("Pi RPC exited while the session was idle");
          }
          yield* this.runIdleEvent(
            event,
            client,
            runtime,
            sessionId,
            options,
            signal,
          );
          continue;
        }
        pendingInput = undefined;
        const next = raced.other;
        if ("value" in next) {
          if (!next.value) break;
          yield* this.runCompactJob(
            next.value,
            client,
            runtime,
            sessionId,
            options,
            signal,
          );
          continue;
        }
        pendingUser = undefined;
        if (next.other.done) break;
        const message = next.other.value;
        if (signal.aborted) break;
        const projection = getUserPromptProjection(message);
        const userId = message.uuid ?? `pi-user-${Date.now()}`;
        yield {
          type: "user",
          uuid: userId,
          session_id: sessionId,
          message: { role: "user", content: projection.publicPrompt },
        };

        if (signal.aborted) break;
        const promptResponse = await client.send({
          type: "prompt",
          message: projection.internalPrompt,
          images: this.imagesFromQueuedMessage(message),
          // An extension may have started a run in the instant before this
          // prompt: Pi rejects a bare prompt while streaming. A follow-up
          // joins that run (ignored when Pi is idle) and settles with it.
          streamingBehavior: "followUp",
        });
        // An extension command (`/goal`, `/subagents ...`) answers the prompt
        // itself and starts no run of its own, so no `agent_settled` follows.
        // Any run it triggered arrives as agent-initiated events instead.
        if (
          isRecord(promptResponse.data) &&
          promptResponse.data.disposition === "handled"
        ) {
          yield { type: "result", session_id: runtime.sessionId ?? sessionId };
          continue;
        }

        const stream: PiStreamState = {
          assistantId: null,
          blocks: new Map(),
          sequence: 0,
          toolCallOwners: new Map(),
          toolOutputSnapshots: new Map(),
          pendingUser: {
            uuid: userId,
            tempId: message.tempId,
            internalPrompt: projection.internalPrompt,
            publicPrompt: projection.publicPrompt,
          },
        };
        yield* this.streamUntilSettled(
          client,
          runtime,
          sessionId,
          stream,
          options,
          signal,
        );
      }
    } catch (error) {
      if (!signal.aborted) {
        getLogger().error({ error }, "Pi RPC session failed");
        yield {
          type: "error",
          session_id: runtime.sessionId,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    } finally {
      queue.close();
      for (const job of runtime.controlJobs.drain()) {
        job.reject(new Error("Pi session closed before compaction started"));
      }
      runtime.client?.close();
    }
  }

  /**
   * Stream one Pi run until `agent_settled`, then close it with a `result`.
   * `aborted` on the settle event is the authoritative interrupt fact.
   */
  private async *streamUntilSettled(
    client: PiRpcClient,
    runtime: PiRuntimeRef,
    fallbackSessionId: string,
    stream: PiStreamState,
    options: StartSessionOptions,
    signal: AbortSignal,
  ): AsyncGenerator<SDKMessage> {
    while (!signal.aborted) {
      const event = await client.nextEvent();
      if (!event) {
        if (signal.aborted) return;
        throw new Error("Pi RPC exited before the turn settled");
      }
      if (event.type === "agent_settled") {
        // Steering still queued here was dropped by the provider.
        runtime.pendingSteers = [];
        // A settled turn cannot still be backing off. Clear defensively in
        // case the provider skipped `auto_retry_end` (an aborted turn does).
        options.onRetryStatus?.(undefined);
        yield {
          type: "result",
          session_id: runtime.sessionId ?? fallbackSessionId,
          ...(event.aborted === true
            ? { turnStatus: "interrupted" as const }
            : {}),
        };
        return;
      }
      const emitted = await this.convertEvent(
        event,
        runtime.sessionId ?? fallbackSessionId,
        stream,
        options,
        client,
        signal,
        runtime,
      );
      for (const sdkMessage of emitted) yield sdkMessage;
    }
  }

  /**
   * A Pi event that arrived while Yep had no prompt in flight.
   *
   * `agent_start` is a run Pi began on its own (an extension called
   * `sendMessage(..., { triggerTurn })`). It is announced as an
   * agent-initiated turn so the process is busy until it settles, exactly
   * like a Yep prompt. An automatic compaction outside a run is framed the
   * same way. Anything else (extension UI, queue updates) is converted
   * without changing the turn state.
   */
  private async *runIdleEvent(
    event: JsonRecord,
    client: PiRpcClient,
    runtime: PiRuntimeRef,
    fallbackSessionId: string,
    options: StartSessionOptions,
    signal: AbortSignal,
  ): AsyncGenerator<SDKMessage> {
    const sessionId = () => runtime.sessionId ?? fallbackSessionId;
    const stream: PiStreamState = {
      assistantId: null,
      blocks: new Map(),
      sequence: 0,
      toolCallOwners: new Map(),
      toolOutputSnapshots: new Map(),
    };
    if (event.type === "agent_start") {
      getLogger().info(
        { event: "pi_agent_initiated_turn", sessionId: sessionId() },
        "Pi started a run without a Yep prompt",
      );
      yield {
        type: "system",
        subtype: "turn_started",
        session_id: sessionId(),
        origin: "agent",
      };
      yield* this.streamUntilSettled(
        client,
        runtime,
        fallbackSessionId,
        stream,
        options,
        signal,
      );
      return;
    }
    if (event.type === "compaction_start") {
      yield {
        type: "system",
        subtype: "turn_started",
        session_id: sessionId(),
        origin: "agent",
      };
      yield* await this.convertEvent(
        event,
        sessionId(),
        stream,
        options,
        client,
        signal,
        runtime,
      );
      while (!signal.aborted) {
        const next = await client.nextEvent();
        if (!next) return;
        if (next.type === "agent_start") {
          // Overflow recovery retries the run right after compacting.
          yield* this.streamUntilSettled(
            client,
            runtime,
            fallbackSessionId,
            stream,
            options,
            signal,
          );
          return;
        }
        yield* await this.convertEvent(
          next,
          sessionId(),
          stream,
          options,
          client,
          signal,
          runtime,
        );
        if (next.type === "compaction_end") {
          yield { type: "result", session_id: sessionId() };
          return;
        }
      }
      return;
    }
    // A late `agent_settled` (e.g. after an abort raced the prompt loop) has
    // no open turn to close.
    if (event.type === "agent_settled") return;
    yield* await this.convertEvent(
      event,
      sessionId(),
      stream,
      options,
      client,
      signal,
      runtime,
    );
  }

  /**
   * Run one manual compaction between turns. Pi emits `compaction_start` /
   * `compaction_end` before answering the `compact` command, so the events
   * are consumed here (extension UI requests included) rather than leaking
   * into the next turn. The compaction is framed as its own short busy period
   * that ends with a `result`, which returns the process to idle.
   */
  private async *runCompactJob(
    job: PiCompactJob,
    client: PiRpcClient,
    runtime: PiRuntimeRef,
    fallbackSessionId: string,
    options: StartSessionOptions,
    signal: AbortSignal,
  ): AsyncGenerator<SDKMessage> {
    const sessionId = () => runtime.sessionId ?? fallbackSessionId;
    const stream: PiStreamState = {
      assistantId: null,
      blocks: new Map(),
      sequence: 0,
      toolCallOwners: new Map(),
      toolOutputSnapshots: new Map(),
    };
    let failure: Error | undefined;
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      if (failure) job.reject(failure);
      else job.resolve();
    };
    runtime.compacting = true;
    const statusId = piCompactionStatusId();
    try {
      try {
        yield {
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: statusId,
          session_id: sessionId(),
        };
        const response = client
          .send(
            {
              type: "compact",
              ...(job.customInstructions
                ? { customInstructions: job.customInstructions }
                : {}),
            },
            { timeoutMs: PI_COMPACT_TIMEOUT_MS },
          )
          .then(
            (): Error | undefined => undefined,
            (error: unknown): Error =>
              error instanceof Error ? error : new Error(String(error)),
          );
        let endEvent: JsonRecord | undefined;
        let responseError: Error | undefined;
        let responded = false;
        while (!endEvent) {
          let event: JsonRecord | undefined;
          if (responded) {
            // Pi writes compaction_end before the response; anything still
            // queued after the response belongs to this compaction or earlier.
            event = client.tryNextEvent();
            if (!event) break;
          } else {
            const next = await client.nextEventOr(response);
            if ("other" in next) {
              responded = true;
              responseError = next.other;
              continue;
            }
            if (!next.value) throw new Error("Pi RPC exited during compaction");
            event = next.value;
          }
          if (event.type === "compaction_start") continue;
          if (event.type === "compaction_end") {
            endEvent = event;
            continue;
          }
          const emitted = await this.convertEvent(
            event,
            sessionId(),
            stream,
            options,
            client,
            signal,
            runtime,
          );
          for (const sdkMessage of emitted) yield sdkMessage;
        }
        if (!responded) responseError = await response;
        failure = responseError;
        if (!failure && endEvent?.aborted === true) {
          failure = new Error("Compaction cancelled");
        }
        if (!failure) {
          yield await this.compactionBoundarySdkMessage(
            client,
            runtime,
            sessionId(),
            endEvent,
          );
        }
      } catch (error) {
        failure = error instanceof Error ? error : new Error(String(error));
      }
      runtime.compacting = false;
      // Settle before the closing messages: the caller must not depend on the
      // consumer pulling past the final result.
      settle();
      if (failure) {
        getLogger().warn(
          {
            event: "pi_compact_failed",
            sessionId: sessionId(),
            error: failure.message,
          },
          "Pi manual compaction failed",
        );
      }
      yield {
        type: "system",
        subtype: "status",
        status: null,
        uuid: statusId,
        session_id: sessionId(),
      };
      yield { type: "result", session_id: sessionId() };
    } finally {
      runtime.compacting = false;
      // Settle the caller even when the session loop is torn down mid-way.
      if (!settled) {
        failure ??= new Error("Pi session closed during compaction");
        settle();
      }
    }
  }

  /**
   * The compaction marker under Pi's persisted entry id, so the live row and
   * the session-file row (`compact_boundary` from normalization) coincide.
   */
  private async compactionBoundarySdkMessage(
    client: PiRpcClient,
    runtime: PiRuntimeRef | undefined,
    sessionId: string,
    endEvent: JsonRecord | undefined,
  ): Promise<SDKMessage> {
    let entry: JsonRecord | undefined;
    if (runtime) {
      await this.fetchNewPiEntries(client, runtime);
      entry = runtime.pendingCompactionEntry;
      runtime.pendingCompactionEntry = undefined;
    }
    const result =
      endEvent && isRecord(endEvent.result) ? endEvent.result : undefined;
    const summary = stringValue(entry?.summary) ?? stringValue(result?.summary);
    const timestamp = stringValue(entry?.timestamp);
    const parentUuid = stringValue(entry?.parentId);
    return {
      type: "system",
      subtype: "compact_boundary",
      uuid: stringValue(entry?.id) ?? `pi-compaction-${Date.now()}`,
      ...(parentUuid ? { parentUuid } : {}),
      session_id: sessionId,
      content: summary || "Context compacted",
      ...(timestamp ? { timestamp } : {}),
    } as SDKMessage;
  }

  /** Session entries appended since the last `get_entries` cursor. */
  private async fetchNewPiEntries(
    client: PiRpcClient,
    runtime: PiRuntimeRef,
  ): Promise<JsonRecord[] | undefined> {
    const fetchEntries = async (
      since: string | undefined,
    ): Promise<{ entries: JsonRecord[]; leafId?: string } | undefined> => {
      const response = await client.send({
        type: "get_entries",
        ...(since ? { since } : {}),
      });
      const data = isRecord(response.data) ? response.data : {};
      if (!Array.isArray(data.entries)) return undefined;
      return {
        entries: data.entries.filter(isRecord),
        leafId: stringValue(data.leafId),
      };
    };
    try {
      let result: { entries: JsonRecord[]; leafId?: string } | undefined;
      try {
        result = await fetchEntries(runtime.leafEntryId);
      } catch (error) {
        // A native fork/resume replaces the entry chain; the cursor Yep held
        // may no longer exist. Retry from the beginning of the session.
        if (!runtime.leafEntryId) throw error;
        runtime.leafEntryId = undefined;
        result = await fetchEntries(undefined);
      }
      if (!result) return undefined;
      if (result.leafId) runtime.leafEntryId = result.leafId;
      for (const entry of result.entries) {
        if (entry.type === "compaction") runtime.pendingCompactionEntry = entry;
      }
      return result.entries;
    } catch (error) {
      getLogger().debug({ error }, "Pi get_entries failed");
      return undefined;
    }
  }

  private async convertEvent(
    event: JsonRecord,
    sessionId: string,
    stream: PiStreamState,
    options: StartSessionOptions,
    client: PiRpcClient,
    signal: AbortSignal,
    runtime?: PiRuntimeRef,
  ): Promise<SDKMessage[]> {
    if (event.type === "tool_execution_update") {
      const result = isRecord(event.partialResult) ? event.partialResult : {};
      const content = result.content;
      const text =
        typeof content === "string"
          ? content
          : Array.isArray(content)
            ? content
                .filter(isRecord)
                .map((block) => stringValue(block.text) ?? "")
                .join("\n")
            : "";
      return this.toolOutputSdkMessages(
        event.toolCallId,
        text,
        "terminal",
        stream,
      );
    }
    if (event.type === "tool_execution_end") {
      stream.toolOutputSnapshots.delete(stringValue(event.toolCallId) ?? "");
      stream.toolCallOwners.delete(stringValue(event.toolCallId) ?? "");
      return [];
    }
    if (
      event.type === "extension_ui_request" &&
      typeof event.message === "string" &&
      event.message.startsWith("__YEP_PI_FILE_OPERATION__:")
    ) {
      if (event.message === "__YEP_PI_FILE_OPERATION__:capture-failed") {
        getLogger().warn(
          { sessionId },
          "Pi file operation capture failed before artifact publication",
        );
      }
      try {
        await importPiFileOperations(getSessionFileOperationStore(), sessionId);
      } catch (error) {
        getLogger().warn(
          { error, sessionId },
          "Pi file operation import failed",
        );
      }
      return [];
    }
    if (event.type === "extension_ui_request") {
      const partial = this.partialToolOutputSdkMessages(event, stream);
      if (partial) return partial;
      await this.handleExtensionUiRequest(event, options, client, signal);
      return [];
    }
    if (event.type === "extension_error") {
      return [
        {
          type: "error",
          session_id: sessionId,
          error: stringValue(event.error) ?? "Pi extension failed",
        },
      ];
    }
    // Pi retries a failed request inside the turn, so without these the UI
    // shows an ordinary thinking pulse for the whole backoff and the user
    // cannot tell a slow model from a rate-limited one.
    if (event.type === "auto_retry_start") {
      options.onRetryStatus?.(piRetryStatus(event));
      return [];
    }
    if (event.type === "auto_retry_end") {
      options.onRetryStatus?.(undefined);
      return [];
    }
    // Automatic (threshold/overflow) compaction runs inside a turn; manual
    // compaction events are consumed by runCompactJob.
    if (event.type === "compaction_start") {
      stream.compactionStatusId = piCompactionStatusId();
      return [
        {
          type: "system",
          subtype: "status",
          status: "compacting",
          uuid: stream.compactionStatusId,
          session_id: sessionId,
        },
      ];
    }
    if (event.type === "compaction_end") {
      const messages: SDKMessage[] = [];
      if (event.aborted !== true && isRecord(event.result)) {
        messages.push(
          await this.compactionBoundarySdkMessage(
            client,
            runtime,
            sessionId,
            event,
          ),
        );
      }
      messages.push({
        type: "system",
        subtype: "status",
        status: null,
        uuid: stream.compactionStatusId ?? piCompactionStatusId(),
        session_id: sessionId,
      });
      stream.compactionStatusId = undefined;
      const errorMessage = stringValue(event.errorMessage);
      if (errorMessage) {
        messages.push({
          type: "system",
          subtype: "warning",
          session_id: sessionId,
          content: errorMessage,
        } as SDKMessage);
      }
      return messages;
    }
    if (event.type === "message_start") {
      const message = isRecord(event.message) ? event.message : {};
      if (message.role === "assistant") {
        stream.assistantId = `pi-assistant-${Date.now()}-${stream.sequence++}`;
        stream.blocks.clear();
      }
      return [];
    }
    if (event.type === "message_update") {
      return this.applyAssistantUpdate(event, sessionId, stream);
    }
    if (event.type === "message_end") {
      const message = isRecord(event.message) ? event.message : undefined;
      if (!message) return [];
      if (message.role === "assistant") {
        const id =
          stream.assistantId ??
          `pi-assistant-${Date.now()}-${stream.sequence++}`;
        const result = this.assistantSdkMessage(message, id, sessionId);
        this.rememberToolCallOwner(stream, result);
        stream.assistantId = null;
        stream.blocks.clear();
        const errorMessage = stringValue(message.errorMessage);
        // A stream that dies before `message_stop` still carries whatever tool
        // call blocks it had assembled. Pi never runs them and retries on a new
        // assistant message, so without a synthetic terminal result the display
        // reducer would spin on those steps for the rest of the session.
        const abandoned =
          message.stopReason === "error"
            ? this.abandonedToolResultSdkMessages(message, sessionId)
            : [];
        return errorMessage && message.stopReason === "error"
          ? [
              result,
              ...abandoned,
              {
                type: "error",
                session_id: sessionId,
                error: errorMessage,
              },
            ]
          : [result, ...abandoned];
      }
      if (message.role === "toolResult") {
        return [this.toolResultSdkMessage(message, sessionId)];
      }
      if (message.role === "user" && stream.pendingUser && runtime) {
        const pending = stream.pendingUser;
        stream.pendingUser = undefined;
        const echo = await this.persistedUserEchoSdkMessage(
          client,
          runtime,
          pending,
          message,
          sessionId,
        );
        return echo ? [echo] : [];
      }
      if (message.role === "user" && runtime) {
        // A steering prompt delivered mid-turn: same echo, keyed by text
        // because Pi drops Yep's uuid when it queues it. Pi may expand skill
        // or template text, so fall back to the single outstanding steer.
        const text = piUserEntryText({ message });
        const index = runtime.pendingSteers.findIndex(
          (pending) => pending.internalPrompt === text,
        );
        const pending =
          index >= 0
            ? runtime.pendingSteers.splice(index, 1)[0]
            : runtime.pendingSteers.length === 1
              ? runtime.pendingSteers.shift()
              : undefined;
        if (pending) {
          const echo = await this.persistedUserEchoSdkMessage(
            client,
            runtime,
            pending,
            message,
            sessionId,
          );
          return echo ? [echo] : [];
        }
      }
      return [];
    }
    return [];
  }

  /**
   * Pi persists the prompt under its own entry id and never stores Yep's
   * client UUID, so the optimistic user row and the session-file row could not
   * be correlated by identity. Once Pi reports `message_end` for the prompt
   * (AgentSession appends the entry synchronously before that event is written
   * to stdout), read the newly appended entries and re-emit the prompt under
   * the persisted id. The client swaps the optimistic row in place, which also
   * makes live prompts usable as native fork anchors before any reload.
   */
  private async persistedUserEchoSdkMessage(
    client: PiRpcClient,
    runtime: PiRuntimeRef,
    pending: PiPendingUserPrompt,
    message: JsonRecord,
    sessionId: string,
  ): Promise<SDKMessage | undefined> {
    const entryId = await this.resolvePersistedUserEntryId(
      client,
      runtime,
      pending.internalPrompt,
    );
    if (!entryId || entryId === pending.uuid) return undefined;
    return {
      type: "user",
      uuid: entryId,
      session_id: sessionId,
      timestamp: toIsoTimestamp(message.timestamp),
      clientUserMessageId: pending.uuid,
      supersedesMessageId: pending.uuid,
      ...(pending.tempId ? { tempId: pending.tempId } : {}),
      message: { role: "user", content: pending.publicPrompt },
    };
  }

  private async resolvePersistedUserEntryId(
    client: PiRpcClient,
    runtime: PiRuntimeRef,
    internalPrompt: string,
  ): Promise<string | undefined> {
    const entries = await this.fetchNewPiEntries(client, runtime);
    if (!entries) return undefined;

    const userEntries = entries.filter((entry) => {
      if (entry.type !== "message" || !isRecord(entry.message)) return false;
      return entry.message.role === "user";
    });
    if (userEntries.length === 0) return undefined;

    // Prefer the exact prompt text; Pi may expand templates or skills, in
    // which case the only user entry appended in this window is still ours.
    let exact: JsonRecord | undefined;
    for (let index = userEntries.length - 1; index >= 0; index -= 1) {
      const entry = userEntries[index];
      if (entry && piUserEntryText(entry) === internalPrompt) {
        exact = entry;
        break;
      }
    }
    const match =
      exact ?? (userEntries.length === 1 ? userEntries[0] : undefined);
    return match ? stringValue(match.id) : undefined;
  }

  private applyAssistantUpdate(
    event: JsonRecord,
    sessionId: string,
    stream: PiStreamState,
  ): SDKMessage[] {
    const update = isRecord(event.assistantMessageEvent)
      ? event.assistantMessageEvent
      : undefined;
    if (!update) return [];
    const index = numberValue(update.contentIndex);
    const contentIndex = index === undefined ? 0 : Math.trunc(index);
    const type = stringValue(update.type);

    if (type === "text_start") {
      stream.blocks.set(contentIndex, { type: "text", text: "" });
    } else if (type === "text_delta") {
      const delta = typeof update.delta === "string" ? update.delta : "";
      const current = stream.blocks.get(contentIndex);
      stream.blocks.set(contentIndex, {
        type: "text",
        text: `${current?.type === "text" ? (current.text ?? "") : ""}${delta}`,
      });
    } else if (type === "thinking_start") {
      stream.blocks.set(contentIndex, { type: "thinking", thinking: "" });
    } else if (type === "thinking_delta") {
      const delta = typeof update.delta === "string" ? update.delta : "";
      const current = stream.blocks.get(contentIndex);
      stream.blocks.set(contentIndex, {
        type: "thinking",
        thinking: `${current?.type === "thinking" ? (current.thinking ?? "") : ""}${delta}`,
      });
    } else if (type === "toolcall_end" && isRecord(update.toolCall)) {
      const call = update.toolCall;
      const id = stringValue(call.id);
      const name = stringValue(call.name);
      if (id && name) {
        stream.blocks.set(contentIndex, {
          type: "tool_use",
          id,
          name: canonicalizePiToolName(name),
          input: normalizePiToolInput(name, call.arguments),
        });
      }
    } else if (!type?.endsWith("_end")) {
      return [];
    }

    stream.assistantId ??= `pi-assistant-${Date.now()}-${stream.sequence++}`;
    const snapshot: SDKMessage = {
      type: "assistant",
      uuid: stream.assistantId,
      session_id: sessionId,
      message: {
        role: "assistant",
        content: Array.from(stream.blocks.entries())
          .sort(([a], [b]) => a - b)
          .map(([, block]) => block),
      },
      usage: event.usage,
    };
    this.rememberToolCallOwner(stream, snapshot);
    return [snapshot];
  }

  /**
   * Track which assistant message carries each tool_use block so a later
   * partial-output relay can be attached to it.
   */
  private rememberToolCallOwner(
    stream: PiStreamState,
    message: SDKMessage,
  ): void {
    const content = message.message?.content;
    if (!Array.isArray(content)) return;
    for (const block of content) {
      if (block.type !== "tool_use" || !block.id) continue;
      // Re-insert so the eviction order below stays least-recently-updated.
      stream.toolCallOwners.delete(block.id);
      stream.toolCallOwners.set(block.id, message);
    }
    while (stream.toolCallOwners.size > PI_PARTIAL_OUTPUT_OWNERS_LIMIT) {
      const oldest = stream.toolCallOwners.keys().next();
      if (oldest.done) break;
      stream.toolCallOwners.delete(oldest.value);
      stream.toolOutputSnapshots.delete(oldest.value);
    }
  }

  /**
   * Turn a `__YEP_PI_TOOL_PARTIAL__` notify into a live tool_use snapshot.
   *
   * Returns `undefined` for any other notify so the caller falls through to the
   * regular extension UI handling. The synthesized message repeats the owning
   * assistant message verbatim (same uuid, same blocks) with `partialOutput`
   * attached, so the client's block merge cannot lose `usage`/`stopReason` or
   * duplicate the row.
   */
  private partialToolOutputSdkMessages(
    event: JsonRecord,
    stream: PiStreamState,
  ): SDKMessage[] | undefined {
    if (stringValue(event.method) !== "notify") return undefined;
    const raw = stringValue(event.message);
    if (!raw?.startsWith(PI_PARTIAL_OUTPUT_PREFIX)) return undefined;

    let payload: JsonRecord = {};
    try {
      const parsed = JSON.parse(
        raw.slice(PI_PARTIAL_OUTPUT_PREFIX.length),
      ) as unknown;
      if (isRecord(parsed)) payload = parsed;
    } catch {
      // A malformed relay is a dropped preview frame, never a turn failure.
      return [];
    }
    return this.toolOutputSdkMessages(
      payload.toolCallId,
      payload.text,
      payload.source === "log" ? "log" : "terminal",
      stream,
    );
  }

  private toolOutputSdkMessages(
    rawId: unknown,
    rawText: unknown,
    source: "terminal" | "log",
    stream: PiStreamState,
  ): SDKMessage[] {
    const toolCallId = stringValue(rawId);
    if (
      !toolCallId ||
      typeof rawText !== "string" ||
      (!rawText && source !== "log")
    )
      return [];
    const owner = stream.toolCallOwners.get(toolCallId);
    const content = owner?.message?.content;
    if (!owner || !Array.isArray(content)) return [];
    const snapshot = stream.toolOutputSnapshots.get(toolCallId) ?? {
      terminal: "",
      log: "",
      combined: "",
    };
    snapshot[source] = rawText.slice(-8_000);
    const bounded = [snapshot.terminal, snapshot.log]
      .filter(Boolean)
      .join("\n")
      .slice(-PI_PARTIAL_OUTPUT_LIMIT);
    if (bounded === snapshot.combined) return [];
    snapshot.combined = bounded;
    stream.toolOutputSnapshots.set(toolCallId, snapshot);
    return [
      {
        ...owner,
        message: {
          ...owner.message,
          content: content.map((block) =>
            block.type === "tool_use" && block.id === toolCallId
              ? { ...block, partialOutput: bounded }
              : block,
          ),
        },
      },
    ];
  }

  private assistantSdkMessage(
    message: JsonRecord,
    id: string,
    sessionId: string,
  ): SDKMessage {
    const content = Array.isArray(message.content) ? message.content : [];
    const blocks: ContentBlock[] = [];
    for (const raw of content) {
      if (!isRecord(raw)) continue;
      if (raw.type === "text" && typeof raw.text === "string") {
        blocks.push({ type: "text", text: raw.text });
      } else if (raw.type === "thinking" && typeof raw.thinking === "string") {
        blocks.push({ type: "thinking", thinking: raw.thinking });
      } else if (raw.type === "toolCall") {
        const callId = stringValue(raw.id);
        const name = stringValue(raw.name);
        if (callId && name) {
          blocks.push({
            type: "tool_use",
            id: callId,
            name: canonicalizePiToolName(name),
            input: normalizePiToolInput(name, raw.arguments),
          });
        }
      }
    }
    return {
      type: "assistant",
      uuid: id,
      session_id: sessionId,
      timestamp: toIsoTimestamp(message.timestamp),
      message: {
        role: "assistant",
        content: blocks,
        ...(typeof message.model === "string" ? { model: message.model } : {}),
      },
      usage: message.usage,
      stopReason: message.stopReason,
    };
  }

  private toolResultSdkMessage(
    message: JsonRecord,
    sessionId: string,
  ): SDKMessage {
    const toolCallId = stringValue(message.toolCallId) ?? "pi-tool";
    const content = Array.isArray(message.content) ? message.content : [];
    const output = content
      .flatMap((block): string[] => {
        if (!isRecord(block)) return [];
        if (block.type === "text" && typeof block.text === "string") {
          return [block.text];
        }
        if (block.type === "image") return ["[Image]"];
        return [];
      })
      .join("\n");
    return {
      type: "user",
      uuid: `pi-tool-result-${toolCallId}-${Date.now()}`,
      session_id: sessionId,
      tool_use_id: toolCallId,
      timestamp: toIsoTimestamp(message.timestamp),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: toolCallId,
            content: output,
          },
        ],
      },
      is_error: message.isError === true,
    };
  }

  /**
   * Terminal results for tool calls an interrupted assistant stream never ran.
   * Mirrors `piAbandonedToolResults` on the persisted-session path so a live
   * turn and a later reload agree on the same terminal step state.
   */
  private abandonedToolResultSdkMessages(
    message: JsonRecord,
    sessionId: string,
  ): SDKMessage[] {
    const content = Array.isArray(message.content) ? message.content : [];
    const results: SDKMessage[] = [];
    for (const raw of content) {
      if (!isRecord(raw) || raw.type !== "toolCall") continue;
      const callId = stringValue(raw.id);
      if (!callId) continue;
      results.push({
        type: "user",
        uuid: `pi-abandoned-tool-${callId}`,
        session_id: sessionId,
        tool_use_id: callId,
        timestamp: toIsoTimestamp(message.timestamp),
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: callId,
              content: PI_ABANDONED_TOOL_RESULT_TEXT,
              is_error: true,
            },
          ],
        },
        is_error: true,
      });
    }
    return results;
  }

  private async handleExtensionUiRequest(
    event: JsonRecord,
    options: StartSessionOptions,
    client: PiRpcClient,
    signal: AbortSignal,
  ): Promise<void> {
    const id = stringValue(event.id);
    const method = stringValue(event.method);
    if (!id) return;

    // notify/status/widget/title methods are explicitly fire-and-forget in Pi.
    if (
      method === "notify" ||
      method === "setStatus" ||
      method === "setWidget" ||
      method === "setTitle" ||
      method === "set_editor_text"
    ) {
      return;
    }

    let approved = false;
    const title = stringValue(event.title) ?? "";
    if (
      method === "confirm" &&
      title.startsWith(PI_APPROVAL_TITLE_PREFIX) &&
      options.onToolApproval
    ) {
      let payload: JsonRecord = {};
      try {
        const parsed = JSON.parse(String(event.message ?? "{}")) as unknown;
        if (isRecord(parsed)) payload = parsed;
      } catch {
        // Fail closed below with an empty, denied approval payload.
      }
      const nativeName =
        stringValue(payload.toolName) ||
        title.slice(PI_APPROVAL_TITLE_PREFIX.length) ||
        "PiTool";
      try {
        const result = await options.onToolApproval(
          canonicalizePiToolName(nativeName),
          normalizePiToolInput(nativeName, payload.input),
          {
            signal,
            requestId: id,
            requestMethod: "pi/tool_call",
            // Pi has no native permission policy. Yep must apply the current
            // default/accept-edits/plan/bypass mode itself.
            respectProviderDecision: false,
          },
        );
        approved = result.behavior === "allow";
      } catch (error) {
        getLogger().warn(
          { error: error instanceof Error ? error.message : String(error) },
          "Pi tool approval callback failed; denying tool",
        );
      }
    }

    client.sendExtensionResponse(
      method === "confirm"
        ? { type: "extension_ui_response", id, confirmed: approved }
        : { type: "extension_ui_response", id, cancelled: true },
    );
  }

  private imagesFromQueuedMessage(
    message: QueuedUserMessage,
  ): Array<{ type: "image"; data: string; mimeType: string }> {
    const content = message.message.content;
    if (!Array.isArray(content)) return [];
    return content.flatMap((block) =>
      block.type === "image" && block.source.type === "base64"
        ? [
            {
              type: "image" as const,
              data: block.source.data,
              mimeType: block.source.media_type || "image/png",
            },
          ]
        : [],
    );
  }

  private imagesFromUserMessage(
    message: UserMessage,
  ): Array<{ type: "image"; data: string; mimeType: string }> {
    return (message.images ?? []).map((image) => {
      const match = /^data:([^;]+);base64,(.*)$/s.exec(image);
      return {
        type: "image" as const,
        data: match?.[2] ?? image,
        mimeType: match?.[1] ?? "image/png",
      };
    });
  }

  private async findPiPath(): Promise<string | null> {
    return findPiCliPath(this.configuredPath);
  }
}

export const piProvider = new PiProvider();
