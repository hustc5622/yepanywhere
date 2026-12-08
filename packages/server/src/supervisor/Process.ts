import { randomUUID } from "node:crypto";
import path from "node:path";
import { DEFAULT_PERMISSION_MODE } from "@yep-anywhere/shared";
import type {
  BackgroundWorkItem,
  ContextStatusSdkPayload,
  EffortLevel,
  ModelInfo,
  PermissionRules,
  ProviderName,
  SlashCommand,
  ThinkingConfig,
  UrlProjectId,
  UserQuestionAnswers,
} from "@yep-anywhere/shared";
import { codexUserMessageIdentity } from "../codex/user-message-identity.js";
import { getLogger } from "../logging/logger.js";
import { sanitizeSDKMessageForPublic } from "../sdk/messageLogger.js";
import {
  type MessageQueue,
  buildUserPromptProjection,
} from "../sdk/messageQueue.js";
import {
  type CodexNativeCapabilities,
  type CodexNativeControlRequest,
  type CodexNativeControlResult,
  type CodexSessionControls,
  codexControlFailure,
} from "../sdk/providers/codex-controls.js";
import type {
  AgentSteerResult,
  CompactOptions,
} from "../sdk/providers/types.js";
import type {
  PermissionMode,
  ProviderApprovalDecision,
  SDKMessage,
  TimestampedSDKMessage,
  ToolApprovalResult,
  UserMessage,
} from "../sdk/types.js";
import { validateQuestionAnswers } from "../sessions/question-answers.js";
import type { SideConversationControl } from "../side-conversations/session.js";
import { StreamingTextAccumulator } from "./StreamingTextAccumulator.js";
import type {
  AgentActivity,
  InputRequest,
  ProcessEvent,
  ProcessInfo,
  ProcessOptions,
  ProcessState,
  ProcessTurnOutcome,
  SessionRetryStatus,
} from "./types.js";
import { DEFAULT_IDLE_TIMEOUT_MS } from "./types.js";

type Listener = (event: ProcessEvent) => void;

export interface ProcessQueueMessageResult {
  success: boolean;
  position?: number;
  error?: string;
}

export interface ProcessQueueMessageOptions {
  /** False preserves one queued provider turn for one external reply surface. */
  allowSteer?: boolean;
  /** Finish interrupting the active turn before admitting this input. */
  interruptBeforeSend?: boolean;
  /** Internal: the active turn has ended, so admit the input as the next turn. */
  turnEnded?: boolean;
}

/**
 * IMPORTANT: Never filter out messages by type before emitting to SSE!
 *
 * Tool results are user-type messages containing tool_result content blocks.
 * If you filter out user messages, tool calls will appear stuck in "pending"
 * state until the page is refreshed (when JSONL is fetched from disk).
 *
 * The client-side mergeMessages handles deduplication by UUID, so duplicate
 * emissions are safe and expected (queueMessage emits user messages, and
 * the iterator also yields them).
 *
 * @returns true - always emit the message
 */
export function shouldEmitMessage(_message: SDKMessage): boolean {
  // Always emit. DO NOT add filtering here!
  // See docstring above for why this is critical.
  return true;
}

/** Read a turn's ending off its closing `result` message. */
export function turnOutcomeFromResult(
  message: SDKMessage,
): ProcessTurnOutcome["status"] {
  const record = message as { turnStatus?: unknown; is_error?: unknown };
  if (record.turnStatus === "interrupted") return "interrupted";
  if (record.turnStatus === "failed" || record.is_error === true)
    return "failed";
  return "completed";
}

/** Structural comparison so an unchanged retry state does not re-broadcast. */
function retryStatusEquals(
  a: SessionRetryStatus | undefined,
  b: SessionRetryStatus | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.attempt === b.attempt &&
    a.message === b.message &&
    a.next === b.next &&
    a.actionLabel === b.actionLabel &&
    a.actionLink === b.actionLink
  );
}

function normalizeSteerResult(result: AgentSteerResult): {
  accepted: boolean;
  turnId?: string;
} {
  if (typeof result === "boolean") return { accepted: result };
  return {
    accepted: result.accepted,
    ...(result.turnId ? { turnId: result.turnId } : {}),
  };
}

/**
 * Pending tool approval request.
 * The SDK's canUseTool callback creates this and waits for respondToInput.
 */
interface PendingToolApproval {
  request: InputRequest;
  resolve: (result: ToolApprovalResult) => void;
}

interface SessionIdWaiter {
  resolve: (id: string) => void;
  reject: (error: Error) => void;
  strict: boolean;
  timeout: ReturnType<typeof setTimeout> | null;
}

export interface ProcessConstructorOptions extends ProcessOptions {
  /** Correlates the request, provider transport, and first-output logs. */
  startupId?: string;
  /** Wall-clock start of the provider request, before preflight work. */
  startupStartedAtMs?: number;
  /** Created without an initial turn and therefore not materialized yet. */
  unmaterializedSession?: boolean;
  /** MessageQueue for real SDK, undefined for mock SDK */
  queue?: MessageQueue;
  /** Abort function from real SDK */
  abortFn?: () => void;
  /** Check if underlying CLI process is still alive (for stale detection) */
  isProcessAlive?: () => boolean;
  /** Background work that will wake the agent later (see AgentSession). */
  hasPendingBackgroundWork?: () => boolean;
  /** Structured details for active background work items (see AgentSession). */
  getPendingBackgroundWork?: () => BackgroundWorkItem[];
  /** Optional listener invoked when background work changes while idle. */
  onBackgroundWorkChange?: (listener: () => void) => () => void;
  /** Function to change max thinking tokens at runtime (SDK 0.2.7+) */
  setMaxThinkingTokensFn?: (tokens: number | null) => Promise<void>;
  /** Function to interrupt current turn gracefully (SDK 0.2.7+) */
  interruptFn?: () => Promise<void>;
  /**
   * Function to steer an active turn with additional user input.
   * Returns false when steering is unavailable and caller should enqueue.
   */
  steerFn?: (message: UserMessage) => Promise<AgentSteerResult>;
  /**
   * The provider reads queued input only after the active turn ends. Input
   * sent during a turn is held as deferred so it is not published as started.
   */
  defersInputDuringTurn?: boolean;
  /** Capability-gated Codex app-server controls for this session. */
  codexControls?: CodexSessionControls;
  sideConversations?: SideConversationControl;
  /** Function to get supported models (SDK 0.2.7+) */
  supportedModelsFn?: () => Promise<ModelInfo[]>;
  /** Function to get supported slash commands (SDK 0.2.7+) */
  supportedCommandsFn?: () => Promise<SlashCommand[]>;
  /** Function to change model mid-session (SDK 0.2.7+) */
  setModelFn?: (model?: string) => Promise<void>;
  /** Function to change the provider-native permission/session mode */
  setPermissionModeFn?:
    | ((mode: PermissionMode) => Promise<PermissionMode>)
    | ((mode: PermissionMode) => Promise<void>);
  /** Function to trigger a provider-native context compaction mid-session */
  compactFn?: (options?: CompactOptions) => Promise<void>;
  /** Function to change the provider-native reasoning effort mid-session */
  setReasoningEffortFn?: (effort: string) => Promise<void>;
  /** Function to read the provider-native session goal status */
  getGoalFn?: () => Promise<import("@yep-anywhere/shared").ProviderGoalState>;
  /** Function to run a provider-native goal lifecycle action */
  goalActionFn?: (
    action: import("@yep-anywhere/shared").ProviderGoalAction,
    objective?: string,
  ) => Promise<import("@yep-anywhere/shared").ProviderGoalState>;
  /**
   * Function returning a structured breakdown of current context-window usage
   * (system prompt, tools, skills, MCP servers, memory files...). SDK 0.2.7+.
   */
  getContextUsageFn?: () => Promise<ContextStatusSdkPayload | null>;
  /**
   * Function returning the SDK initialization result. Used by Process to
   * learn the resolved model's true context window on startup. SDK 0.2.7+.
   */
  initializationResultFn?: () => Promise<{
    models: Array<{ id: string; contextWindow?: number }>;
  } | null>;
}

export class Process {
  readonly id: string;
  readonly startupId: string | undefined;
  private _sessionId: string;
  readonly projectPath: string;
  readonly projectId: UrlProjectId;
  readonly startedAt: Date;
  readonly provider: ProviderName;
  readonly model: string | undefined;
  /** Exact provider reasoning effort requested when the process started or updated mid-session. */
  private _requestedReasoningEffort: string | undefined;
  /** SSH host for remote execution (undefined = local) */
  readonly executor: string | undefined;
  private readonly startupStartedAtMs: number;
  private firstProviderMessageLogged = false;
  private firstProviderOutputLogged = false;
  private _unmaterializedSession: boolean;

  private legacyQueue: UserMessage[] = [];
  private messageQueue: MessageQueue | null;
  private abortFn: (() => void) | null;
  private _aborted = false;
  private _state: ProcessState = { type: "in-turn" };
  private _retryStatus: SessionRetryStatus | undefined;
  private listeners: Set<Listener> = new Set();
  private idleTimer: NodeJS.Timeout | null = null;
  private idleTimeoutMs: number;
  private iteratorDone = false;
  private acceptingMessages = true;

  /** Set synchronously when transport/spawn fails to prevent race with queueMessage */
  private transportFailed = false;

  /**
   * Two-bucket message buffer for SSE replay to late-joining clients.
   * Buckets swap every 15 seconds, giving 15-30s of history.
   * This bounds memory while covering the JSONL persistence gap.
   */
  private currentBucket: SDKMessage[] = [];
  private previousBucket: SDKMessage[] = [];
  /** UUID-keyed public prompts used to replace provider echoes losslessly. */
  private publicUserPrompts = new Map<string, string>();
  private static readonly MAX_PUBLIC_USER_PROMPTS = 256;
  private bucketSwapTimer: ReturnType<typeof setInterval> | null = null;
  private static readonly BUCKET_SWAP_INTERVAL_MS = 15_000;

  /** Accumulated streaming text for catch-up when clients connect mid-stream */
  private streamingText = new StreamingTextAccumulator();

  /** Pending tool approval requests (from canUseTool callback) - supports concurrent approvals */
  private pendingToolApprovals: Map<string, PendingToolApproval> = new Map();
  /** Order of pending approval request IDs for FIFO processing */
  private pendingToolApprovalQueue: string[] = [];

  /** Current permission mode for tool approvals */
  private _permissionMode: PermissionMode = DEFAULT_PERMISSION_MODE;

  /** Permission rules for tool filtering (deny/allow patterns from API caller) */
  private _permissions: PermissionRules | undefined;

  /** Version counter for permission mode changes (for multi-tab sync) */
  private _modeVersion = 0;

  /** Thinking configuration (undefined = thinking disabled) */
  private _thinking: ThinkingConfig | undefined;
  /** Effort level for response quality */
  private _effort: EffortLevel | undefined;

  /** Function to change max thinking tokens at runtime (SDK 0.2.7+) */
  private setMaxThinkingTokensFn:
    | ((tokens: number | null) => Promise<void>)
    | null;

  /** Function to interrupt current turn gracefully (SDK 0.2.7+) */
  private interruptFn: (() => Promise<void>) | null;
  /** Function to steer an active turn (provider-specific, currently Codex app-server) */
  private steerFn: ((message: UserMessage) => Promise<AgentSteerResult>) | null;
  private readonly defersInputDuringTurn: boolean;
  readonly sideConversations?: SideConversationControl;
  private codexControls: CodexSessionControls | null;

  /** Function to get supported models (SDK 0.2.7+) */
  private supportedModelsFn: (() => Promise<ModelInfo[]>) | null;

  /** Function to get supported slash commands (SDK 0.2.7+) */
  private supportedCommandsFn: (() => Promise<SlashCommand[]>) | null;

  /** Function to change model mid-session (SDK 0.2.7+) */
  private setModelFn: ((model?: string) => Promise<void>) | null;
  private compactFn: ((options?: CompactOptions) => Promise<void>) | null;
  private setReasoningEffortFn: ((effort: string) => Promise<void>) | null;
  private getGoalFn:
    | (() => Promise<import("@yep-anywhere/shared").ProviderGoalState>)
    | null;
  private goalActionFn:
    | ((
        action: import("@yep-anywhere/shared").ProviderGoalAction,
        objective?: string,
      ) => Promise<import("@yep-anywhere/shared").ProviderGoalState>)
    | null;

  /** Function to change the provider-native permission/session mode */
  private setPermissionModeFn:
    | ((mode: PermissionMode) => Promise<PermissionMode>)
    | ((mode: PermissionMode) => Promise<void>)
    | null;

  /** Function returning structured live context-window breakdown (SDK 0.2.7+) */
  private getContextUsageFn:
    | (() => Promise<ContextStatusSdkPayload | null>)
    | null;

  /** Function returning SDK initialization result (SDK 0.2.7+) */
  private initializationResultFn:
    | (() => Promise<{
        models: Array<{ id: string; contextWindow?: number }>;
      } | null>)
    | null;

  /** Set after the first time we successfully probe initializationResult() */
  private _initializationResultProbed = false;

  /** Waiters for the real session ID emitted by the provider init message. */
  private sessionIdWaiters: SessionIdWaiter[] = [];
  private sessionIdResolved = false;
  private sessionIdInitializationError: Error | null = null;

  /** Timestamp of last SDK message received (for staleness detection) */
  private _lastMessageTime: Date;

  /** Check if underlying CLI process is still alive (undefined = not available, fall back to time heuristic) */
  private _isProcessAlive: (() => boolean) | null;
  private _hasPendingBackgroundWork: (() => boolean) | null;
  private _getPendingBackgroundWork: (() => BackgroundWorkItem[]) | null;
  private _unsubscribeBackgroundWorkChange: (() => void) | null = null;
  private _lastTurnOutcome: ProcessTurnOutcome | undefined;

  /** OS PID of the spawned agent child process (supports deferred resolution) */
  private _pidResolver: number | (() => number | undefined) | undefined;

  /** Resolved model name from the first assistant message (e.g., "claude-sonnet-4-5-20250929") */
  private _resolvedModel: string | undefined;
  /** Provider-specific resolved reasoning effort from init/session metadata. */
  private _resolvedReasoningEffort: string | undefined;
  /** Provider-specific service tier / speed label from init/session metadata. */
  private _serviceTier: string | undefined;
  /** Context window size reported by SDK in result messages' modelUsage */
  private _contextWindow: number | undefined;

  /** Deferred message queue — messages queued while agent is in-turn, auto-sent when turn ends */
  private deferredQueue: { message: UserMessage; timestamp: string }[] = [];
  private interruptSendInProgress = false;

  /** Whether the process is held (soft pause) */
  private _isHeld = false;
  /** When hold mode was activated */
  private _holdSince: Date | null = null;
  /** Resolver to wake up the iterator loop when resumed */
  private _holdResolve: (() => void) | null = null;

  /** Promise that resolves when the process fully terminates (CLI exits) */
  private _exitPromise: Promise<void>;
  private _exitResolve: (() => void) | null = null;

  constructor(
    private sdkIterator: AsyncIterator<SDKMessage>,
    options: ProcessConstructorOptions,
  ) {
    this.id = randomUUID();
    this.startupId = options.startupId;
    this._sessionId = options.sessionId;
    this.projectPath = options.projectPath;
    this.projectId = options.projectId;
    this.startedAt = new Date();
    this.startupStartedAtMs =
      options.startupStartedAtMs ?? this.startedAt.getTime();
    this._unmaterializedSession = options.unmaterializedSession === true;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

    // Real SDK provides these, mock SDK doesn't
    this.messageQueue = options.queue ?? null;
    this.abortFn = options.abortFn ?? null;
    this._permissionMode = options.permissionMode ?? DEFAULT_PERMISSION_MODE;
    this._permissions = options.permissions;
    this.provider = options.provider;
    this.model = options.model;
    this._requestedReasoningEffort = options.reasoningEffort;
    this.executor = options.executor;
    this._thinking = options.thinking;
    this._effort = options.effort;
    this.setMaxThinkingTokensFn = options.setMaxThinkingTokensFn ?? null;
    this.interruptFn = options.interruptFn ?? null;
    this.steerFn = options.steerFn ?? null;
    this.defersInputDuringTurn = options.defersInputDuringTurn === true;
    this.codexControls = options.codexControls ?? null;
    this.sideConversations = options.sideConversations;
    this.supportedModelsFn = options.supportedModelsFn ?? null;
    this.supportedCommandsFn = options.supportedCommandsFn ?? null;
    this._pidResolver = options.pid;
    this.setModelFn = options.setModelFn ?? null;
    this.compactFn = options.compactFn ?? null;
    this.setReasoningEffortFn = options.setReasoningEffortFn ?? null;
    this.getGoalFn = options.getGoalFn ?? null;
    this.goalActionFn = options.goalActionFn ?? null;
    this.setPermissionModeFn = options.setPermissionModeFn ?? null;
    this.getContextUsageFn = options.getContextUsageFn ?? null;
    this.initializationResultFn = options.initializationResultFn ?? null;
    this._isProcessAlive = options.isProcessAlive ?? null;
    this._hasPendingBackgroundWork = options.hasPendingBackgroundWork ?? null;
    this._getPendingBackgroundWork = options.getPendingBackgroundWork ?? null;
    if (options.onBackgroundWorkChange) {
      this._unsubscribeBackgroundWorkChange = options.onBackgroundWorkChange(
        () => {
          if (this._state.type === "idle") {
            this.emit({ type: "background-work-change" });
          }
        },
      );
    }
    this._lastMessageTime = new Date();

    // Exit promise resolves when the CLI process fully terminates
    this._exitPromise = new Promise((resolve) => {
      this._exitResolve = resolve;
    });

    // Start bucket swap timer for bounded message history
    this.startBucketSwapTimer();

    // Start processing messages from the SDK
    this.processMessages();
  }

  /**
   * Start the timer that swaps message buckets.
   * This bounds memory by discarding messages older than ~30 seconds.
   */
  private startBucketSwapTimer(): void {
    this.bucketSwapTimer = setInterval(() => {
      this.previousBucket = this.currentBucket;
      this.currentBucket = [];
    }, Process.BUCKET_SWAP_INTERVAL_MS);
  }

  /**
   * Stop the bucket swap timer.
   */
  private stopBucketSwapTimer(): void {
    if (this.bucketSwapTimer) {
      clearInterval(this.bucketSwapTimer);
      this.bucketSwapTimer = null;
    }
    if (this._unsubscribeBackgroundWorkChange) {
      this._unsubscribeBackgroundWorkChange();
      this._unsubscribeBackgroundWorkChange = null;
    }
  }

  get sessionId(): string {
    return this._sessionId;
  }

  /** Whether a create-only process has not yet accepted its first user turn. */
  get isUnmaterializedSession(): boolean {
    return this._unmaterializedSession;
  }

  /**
   * The actual model used by the API, extracted from the first assistant message.
   * Falls back to the requested model if no assistant message has been received yet.
   */
  get resolvedModel(): string | undefined {
    return this._resolvedModel ?? this.model;
  }

  get requestedReasoningEffort(): string | undefined {
    return this._requestedReasoningEffort;
  }

  /**
   * Provider-native reasoning effort currently active on this process (resolved
   * from init/mid-session change, or the launch-time override). Excludes
   * Claude's `_effort` so launch-setting comparisons stay provider-scoped.
   */
  get currentReasoningEffort(): string | undefined {
    return this._resolvedReasoningEffort ?? this._requestedReasoningEffort;
  }

  get resolvedReasoningEffort(): string | undefined {
    return (
      this._resolvedReasoningEffort ??
      this._requestedReasoningEffort ??
      this._effort
    );
  }

  get serviceTier(): string | undefined {
    return this._serviceTier;
  }

  /** Context window size reported by SDK (from result message modelUsage) */
  get contextWindow(): number | undefined {
    return this._contextWindow;
  }

  get state(): ProcessState {
    return this._state;
  }

  /** Provider retry/backoff state while the current turn is being retried. */
  get retryStatus(): SessionRetryStatus | undefined {
    return this._retryStatus;
  }

  /**
   * Record provider retry/backoff state reported through
   * `StartSessionOptions.onRetryStatus`.
   *
   * Kept off the message stream: the stream is replayed into the transcript,
   * and a retry is transient status rather than conversation.
   */
  setRetryStatus(retryStatus: SessionRetryStatus | undefined): void {
    if (retryStatusEquals(this._retryStatus, retryStatus)) return;
    this._retryStatus = retryStatus;
    this.emit({ type: "retry-status", retryStatus });
  }

  /** When the last SDK message was received (for staleness detection) */
  get lastMessageTime(): Date {
    return this._lastMessageTime;
  }

  /**
   * Check if the underlying CLI process is still alive.
   * Returns true if alive, false if dead, undefined if liveness check is unavailable.
   */
  get isProcessAlive(): boolean | undefined {
    return this._isProcessAlive?.();
  }

  /** Structured details for the agent's active background work items. */
  get backgroundWork(): BackgroundWorkItem[] {
    return this._getPendingBackgroundWork?.() ?? [];
  }

  /** The agent has background work that will start a turn on its own. */
  get hasPendingBackgroundWork(): boolean {
    if (this._hasPendingBackgroundWork) {
      return this._hasPendingBackgroundWork() === true;
    }
    return this.backgroundWork.length > 0;
  }

  /**
   * How the most recent turn ended, as this process observed it. Cleared when
   * the next turn starts. Lets status arbitration trust a just-finished turn
   * while the provider is still flushing its transcript.
   */
  get lastTurnOutcome(): ProcessTurnOutcome | undefined {
    return this._lastTurnOutcome;
  }

  /** OS PID of the spawned agent child process */
  get pid(): number | undefined {
    if (typeof this._pidResolver === "function") {
      return this._pidResolver();
    }
    return this._pidResolver;
  }

  get queueDepth(): number {
    if (this.messageQueue) {
      return this.messageQueue.depth;
    }
    return this.legacyQueue.length;
  }

  get permissionMode(): PermissionMode {
    return this._permissionMode;
  }

  get modeVersion(): number {
    return this._modeVersion;
  }

  /**
   * Thinking configuration for this process.
   * undefined means thinking is disabled.
   */
  get thinking(): ThinkingConfig | undefined {
    return this._thinking;
  }

  /**
   * Effort level for this process.
   */
  get effort(): EffortLevel | undefined {
    return this._effort;
  }

  /**
   * Update thinking config and effort after a dynamic change.
   */
  updateThinkingConfig(thinking?: ThinkingConfig, effort?: EffortLevel): void {
    this._thinking = thinking;
    this._effort = effort;
  }

  /**
   * Whether this process supports dynamic thinking mode changes.
   * Only Claude SDK 0.2.7+ supports this.
   */
  get supportsThinkingModeChange(): boolean {
    return this.setMaxThinkingTokensFn !== null;
  }

  /**
   * Whether this process supports graceful interrupt.
   * Only Claude SDK 0.2.7+ supports this.
   */
  get supportsInterrupt(): boolean {
    return this.interruptFn !== null;
  }

  /**
   * Interrupt the current turn gracefully without killing the process.
   * The query will stop processing the current turn and return control.
   * Only supported by Claude SDK 0.2.7+.
   *
   * @returns true if the interrupt was triggered, false if not supported
   */
  async interrupt(): Promise<boolean> {
    if (!this.interruptFn) {
      return false;
    }

    const log = getLogger();
    log.info(
      {
        event: "process_interrupt",
        sessionId: this._sessionId,
        processId: this.id,
        projectId: this.projectId,
        currentState: this._state.type,
      },
      `Interrupting process: ${this._sessionId}`,
    );

    await this.interruptFn();
    return true;
  }

  /**
   * Change thinking mode at runtime via the deprecated setMaxThinkingTokens API.
   * On Opus 4.6, 0 = disabled, any non-zero = adaptive.
   * Only supported by Claude SDK 0.2.7+.
   *
   * @param tokens - Non-zero to enable adaptive thinking, undefined/0 to disable
   * @returns true if the change was applied, false if not supported
   */
  async setMaxThinkingTokens(tokens: number | undefined): Promise<boolean> {
    if (!this.setMaxThinkingTokensFn) {
      return false;
    }

    const log = getLogger();
    log.info(
      {
        event: "thinking_mode_change",
        sessionId: this._sessionId,
        processId: this.id,
        oldThinking: this._thinking?.type,
        newThinking: tokens ? "adaptive" : "disabled",
      },
      `Changing thinking mode: ${this._thinking?.type ?? "disabled"} → ${tokens ? "adaptive" : "disabled"}`,
    );

    // SDK uses null to disable, we use undefined for consistency with our types
    await this.setMaxThinkingTokensFn(tokens ?? null);
    return true;
  }

  /**
   * Whether this process supports dynamic model listing.
   * Only Claude SDK 0.2.7+ supports this.
   */
  get supportsDynamicModels(): boolean {
    return this.supportedModelsFn !== null;
  }

  /**
   * Whether this process supports dynamic command listing.
   * Only Claude SDK 0.2.7+ supports this.
   */
  get supportsDynamicCommands(): boolean {
    return this.supportedCommandsFn !== null;
  }

  /**
   * Whether this process supports model switching mid-session.
   * Only Claude SDK 0.2.7+ supports this.
   */
  get supportsSetModel(): boolean {
    return this.setModelFn !== null;
  }

  get codexNativeCapabilities(): CodexNativeCapabilities | undefined {
    return this.codexControls?.capabilities;
  }

  async executeCodexControl(
    request: CodexNativeControlRequest,
  ): Promise<CodexNativeControlResult> {
    if (!this.codexControls) {
      return codexControlFailure(
        request.control,
        "unsupported_provider",
        `Provider ${this.provider} does not expose Codex native controls`,
      );
    }
    return this.codexControls.invoke(request);
  }

  /**
   * Get the list of available models from the SDK.
   * Only supported by Claude SDK 0.2.7+.
   *
   * @returns Array of available models, or null if not supported
   */
  async supportedModels(): Promise<ModelInfo[] | null> {
    if (!this.supportedModelsFn) {
      return null;
    }
    return this.supportedModelsFn();
  }

  /**
   * Get the list of available slash commands from the SDK.
   * Only supported by Claude SDK 0.2.7+.
   *
   * @returns Array of available commands, or null if not supported
   */
  async supportedCommands(): Promise<SlashCommand[] | null> {
    if (!this.supportedCommandsFn) {
      return null;
    }
    return this.supportedCommandsFn();
  }

  /**
   * Change the model mid-session without restarting.
   * Only supported by Claude SDK 0.2.7+.
   *
   * @param model - New model to use, or undefined to use default
   * @returns true if the change was applied, false if not supported
   */
  async setModel(model?: string): Promise<boolean> {
    if (!this.setModelFn) {
      return false;
    }

    const log = getLogger();
    log.info(
      {
        event: "model_change",
        sessionId: this._sessionId,
        processId: this.id,
        oldModel: this.model,
        newModel: model,
      },
      `Changing model: ${this.model} → ${model}`,
    );

    await this.setModelFn(model);
    // Update resolved model so subsequent API responses reflect the switch
    if (model) {
      this._resolvedModel = model;
    }
    return true;
  }

  get supportsCompact(): boolean {
    return this.compactFn !== null;
  }

  /**
   * Trigger a provider-native context compaction. Returns false when the
   * provider does not support it, so the route can surface a 4xx.
   */
  async compact(options: CompactOptions = {}): Promise<boolean> {
    if (!this.compactFn) return false;
    const customInstructions = options.customInstructions?.trim();
    getLogger().info(
      {
        event: "session_compact",
        sessionId: this._sessionId,
        processId: this.id,
        hasCustomInstructions: Boolean(customInstructions),
      },
      "Compacting session context",
    );
    await this.compactFn(customInstructions ? { customInstructions } : {});
    return true;
  }

  get supportsReasoningEffortChange(): boolean {
    return this.setReasoningEffortFn !== null;
  }

  /**
   * Change the provider-native reasoning effort mid-session. Returns false
   * when unsupported; provider failures (e.g. a level the model does not
   * advertise) propagate so the route can surface them.
   */
  async setReasoningEffort(effort: string): Promise<boolean> {
    if (!this.setReasoningEffortFn) return false;
    getLogger().info(
      {
        event: "reasoning_effort_change",
        sessionId: this._sessionId,
        processId: this.id,
        previousEffort: this.resolvedReasoningEffort ?? null,
        newEffort: effort,
      },
      "Changing provider reasoning effort",
    );
    await this.setReasoningEffortFn(effort);
    this._requestedReasoningEffort = effort;
    this._resolvedReasoningEffort = effort;
    return true;
  }

  get supportsGoal(): boolean {
    return this.getGoalFn !== null && this.goalActionFn !== null;
  }

  /**
   * Read the provider-native session goal. Returns null when unsupported.
   */
  async getGoal(): Promise<
    import("@yep-anywhere/shared").ProviderGoalState | null
  > {
    if (!this.getGoalFn) return null;
    return this.getGoalFn();
  }

  /**
   * Run a provider-native goal lifecycle action. Returns null when
   * unsupported; provider failures propagate so the route can surface them.
   */
  async goalAction(
    action: import("@yep-anywhere/shared").ProviderGoalAction,
    objective?: string,
  ): Promise<import("@yep-anywhere/shared").ProviderGoalState | null> {
    if (!this.goalActionFn) return null;
    getLogger().info(
      {
        event: "session_goal_action",
        sessionId: this._sessionId,
        processId: this.id,
        action,
        // Never log the objective text — it is user content.
        hasObjective: objective !== undefined,
      },
      "Session goal action",
    );
    return this.goalActionFn(action, objective);
  }

  /**
   * Live, structured context-window breakdown from the SDK
   * (Query.getContextUsage()). Returns null if the provider does not
   * support it (e.g. codex / gemini) or the call fails.
   */
  async getContextUsage(): Promise<ContextStatusSdkPayload | null> {
    if (!this.getContextUsageFn) return null;
    return this.getContextUsageFn();
  }

  /**
   * SDK initialization result — used to learn the resolved model's true
   * context window on startup, before any result message arrives.
   * Returns null when unsupported.
   */
  async initializationResult(): Promise<{
    models: Array<{ id: string; contextWindow?: number }>;
  } | null> {
    if (!this.initializationResultFn) return null;
    return this.initializationResultFn();
  }

  /** Mark that we've already probed initializationResult once. */
  get initializationResultProbed(): boolean {
    return this._initializationResultProbed;
  }
  markInitializationResultProbed(): void {
    this._initializationResultProbed = true;
  }

  /**
   * Whether the process has been terminated (either manually or due to error).
   * A terminated process cannot accept new messages.
   */
  get isTerminated(): boolean {
    return this._state.type === "terminated";
  }

  /** Mark a message-free provider startup as ready to accept native controls. */
  markReadyWithoutTurn(): void {
    if (this.isTerminated || this._state.type === "waiting-input") return;
    this.transitionToIdle();
  }

  /**
   * Get the termination reason if the process was terminated.
   */
  get terminationReason(): string | null {
    if (this._state.type === "terminated") {
      return this._state.reason;
    }
    return null;
  }

  /**
   * Whether the process is currently held (soft pause).
   */
  get isHeld(): boolean {
    return this._isHeld;
  }

  /**
   * When the hold started, if currently held.
   */
  get holdSince(): Date | null {
    return this._holdSince;
  }

  /**
   * Set hold mode (soft pause) for this process.
   * When held, the iterator loop will pause before calling next().
   * When resumed, it continues from where it left off.
   */
  setHold(enabled: boolean): void {
    if (enabled === this._isHeld) {
      return; // No change
    }

    const log = getLogger();
    this._isHeld = enabled;

    if (enabled) {
      // Entering hold mode
      this._holdSince = new Date();
      this.clearIdleTimer(); // Don't auto-complete while held
      this.setState({ type: "hold", since: this._holdSince });
      log.info(
        {
          event: "process_hold_enabled",
          sessionId: this._sessionId,
          processId: this.id,
          projectId: this.projectId,
        },
        `Process held: ${this._sessionId}`,
      );
    } else {
      // Resuming from hold
      log.info(
        {
          event: "process_hold_disabled",
          sessionId: this._sessionId,
          processId: this.id,
          projectId: this.projectId,
          holdDurationMs: this._holdSince
            ? Date.now() - this._holdSince.getTime()
            : 0,
        },
        `Process resumed: ${this._sessionId}`,
      );
      this._holdSince = null;

      // Wake up the iterator loop
      if (this._holdResolve) {
        this._holdResolve();
        this._holdResolve = null;
      }

      // Transition back to running (or idle if iterator is done)
      if (this.iteratorDone) {
        this.transitionToIdle();
      } else {
        this.setState({ type: "in-turn" });
      }
    }
  }

  /**
   * Wait until hold mode is disabled.
   * Called by processMessages() when held.
   */
  private waitUntilResumed(): Promise<void> {
    return new Promise((resolve) => {
      this._holdResolve = resolve;
    });
  }

  /**
   * Update the permission mode for this process.
   * Increments modeVersion and emits a mode-change event for multi-tab sync.
   */
  setPermissionMode(mode: PermissionMode): void {
    this._permissionMode = mode;
    this._modeVersion++;
    this.emit({ type: "mode-change", mode, version: this._modeVersion });
  }

  /**
   * Apply a mode to the provider first, then publish the confirmed local state.
   * Providers without a native mode API keep the existing Yep-only behavior.
   */
  async syncPermissionMode(mode: PermissionMode): Promise<void> {
    const resolved = await this.setPermissionModeFn?.(mode);
    this.setPermissionMode(typeof resolved === "string" ? resolved : mode);
  }

  /**
   * Mark the process as terminated due to an error or external termination.
   * Emits a terminated event and cleans up resources.
   */
  private markTerminated(reason: string, error?: Error): void {
    if (this._state.type === "terminated") {
      return; // Already terminated
    }

    const log = getLogger();
    const durationMs = Date.now() - this.startedAt.getTime();
    const pendingApprovalCount = this.pendingToolApprovals.size;

    log.warn(
      {
        event: "process_terminated",
        sessionId: this._sessionId,
        processId: this.id,
        projectId: this.projectId,
        reason,
        errorMessage: error?.message,
        errorStack: error?.stack,
        durationMs,
        pendingApprovalCount,
        previousState: this._state.type,
      },
      `Process terminated: ${this._sessionId} - ${reason}`,
    );

    this.clearIdleTimer();
    this.stopBucketSwapTimer();
    this.closeMessageQueue("process_terminated");
    this.iteratorDone = true;

    // Wake up hold wait if held (so processMessages loop can exit)
    if (this._holdResolve) {
      this._holdResolve();
      this._holdResolve = null;
    }
    this._isHeld = false;

    // Resolve all pending tool approvals with denial
    for (const pending of this.pendingToolApprovals.values()) {
      pending.resolve({
        behavior: "deny",
        message: `Process terminated: ${reason}`,
        interrupt: true,
      });
    }
    this.pendingToolApprovals.clear();
    this.pendingToolApprovalQueue = [];

    this.setState({ type: "terminated", reason, error });
    this.emit({ type: "terminated", reason, error });
    this.emit({ type: "complete" });

    // Resolve exit promise so abort() callers can wait for full termination
    if (this._exitResolve) {
      this._exitResolve();
      this._exitResolve = null;
    }
  }

  /**
   * Wait for the real session ID from the SDK's init message.
   * Returns immediately if already received, or waits with a timeout.
   */
  waitForSessionId(
    timeoutMs = 5000,
    options?: { strict?: boolean },
  ): Promise<string> {
    if (this.sessionIdResolved) {
      return Promise.resolve(this._sessionId);
    }

    const strict = options?.strict === true;
    const existingError = strict
      ? (this.sessionIdInitializationError ??
        this.getProviderInitializationError())
      : null;
    if (existingError) return Promise.reject(existingError);

    return new Promise((resolve, reject) => {
      const waiter: SessionIdWaiter = {
        resolve,
        reject,
        strict,
        timeout: null,
      };
      this.sessionIdWaiters.push(waiter);

      const boundedTimeoutMs = Number.isFinite(timeoutMs)
        ? Math.max(0, timeoutMs)
        : 5000;
      waiter.timeout = setTimeout(() => {
        const index = this.sessionIdWaiters.indexOf(waiter);
        if (index >= 0) {
          this.sessionIdWaiters.splice(index, 1);
          waiter.timeout = null;
          if (strict) {
            reject(
              new Error(
                `Provider initialization timed out after ${boundedTimeoutMs}ms before returning a session ID`,
              ),
            );
          } else {
            // Backwards-compatible fallback for providers that can report
            // their durable ID after the initial request has returned.
            resolve(this._sessionId);
          }
        }
      }, boundedTimeoutMs);
    });
  }

  private getLatestProviderError(
    fallbackMessage: string,
    options?: { currentTurnOnly?: boolean },
  ): Error | null {
    const history = this.getMessageHistory();
    let providerError: SDKMessage | undefined;
    let seenResultBoundary = false;
    let seenTurnActivity = false;
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const message = history[index];
      if (!message) continue;
      const rec = message as Record<string, unknown>;
      if (options?.currentTurnOnly) {
        if (
          message.type === "result" ||
          (message.type === "system" && rec.subtype === "turn_complete")
        ) {
          if (
            rec.turnStatus === "completed" ||
            rec.subtype === "success" ||
            seenResultBoundary ||
            seenTurnActivity
          ) {
            break;
          }
          seenResultBoundary = true;
          continue;
        }
        if (seenResultBoundary && message.type === "user") {
          break;
        }
      }
      if (message.type === "error") {
        if (rec.willRetry === true) continue;
        providerError = message;
        break;
      }
      if (options?.currentTurnOnly) {
        seenTurnActivity = true;
      }
    }
    if (!providerError) return null;
    const detail =
      typeof providerError.error === "string"
        ? providerError.error
        : fallbackMessage;
    return new Error(detail);
  }

  private getProviderInitializationError(): Error | null {
    return this.getLatestProviderError(
      "Provider failed before returning a session ID",
    );
  }

  private getProviderExitError(): Error | null {
    return this.getLatestProviderError("Codex provider exited", {
      currentTurnOnly: true,
    });
  }

  private rejectSessionIdWaiters(error: Error): void {
    this.sessionIdInitializationError ??= error;
    const remaining: SessionIdWaiter[] = [];
    for (const waiter of this.sessionIdWaiters) {
      if (waiter.strict) {
        if (waiter.timeout) clearTimeout(waiter.timeout);
        waiter.timeout = null;
        waiter.reject(error);
      } else {
        remaining.push(waiter);
      }
    }
    this.sessionIdWaiters = remaining;
  }

  getInfo(): ProcessInfo {
    let activity: AgentActivity;
    if (this._state.type === "terminated") {
      activity = "terminated";
    } else if (this._state.type === "waiting-input") {
      activity = "waiting-input";
    } else if (this._state.type === "idle") {
      activity = "idle";
    } else if (this._state.type === "hold") {
      activity = "hold";
    } else {
      activity = "in-turn";
    }

    const info: ProcessInfo = {
      id: this.id,
      sessionId: this._sessionId,
      projectId: this.projectId,
      projectPath: this.projectPath,
      projectName: path.basename(this.projectPath),
      sessionTitle: null, // Will be populated by Supervisor with session data
      state: activity,
      startedAt: this.startedAt.toISOString(),
      queueDepth: this.queueDepth,
      provider: this.provider,
      model: this._resolvedModel ?? this.model,
      reasoningEffort: this.resolvedReasoningEffort,
      requestedReasoningEffort: this.requestedReasoningEffort,
      serviceTier: this._serviceTier,
      retryStatus: this._retryStatus,
      thinking: this._thinking,
      effort: this._effort,
      executor: this.executor,
      pid: this.pid,
    };

    // Add idleSince if idle
    if (this._state.type === "idle") {
      info.idleSince = this._state.since.toISOString();
      const work = this.backgroundWork;
      if (work.length > 0) {
        info.hasPendingBackgroundWork = true;
        info.backgroundWork = work;
      } else if (this.hasPendingBackgroundWork) {
        info.hasPendingBackgroundWork = true;
      }
    }
    if (this._lastTurnOutcome) info.lastTurnOutcome = this._lastTurnOutcome;

    // Add holdSince if held
    if (this._state.type === "hold") {
      info.holdSince = this._state.since.toISOString();
    }

    return info;
  }

  /**
   * Get recent message history (15-30 seconds) for SSE replay.
   * Returns messages from both buckets for late-joining clients.
   */
  getMessageHistory(): SDKMessage[] {
    return [...this.previousBucket, ...this.currentBucket];
  }

  /**
   * Get accumulated streaming text for catch-up when clients connect mid-stream.
   * Returns the message ID and accumulated text, or null if not streaming.
   */
  getStreamingContent() {
    return this.streamingText.snapshot();
  }

  /**
   * Ensure every emitted/replayed message has a timestamp.
   * Some providers (notably Codex stream messages) omit this field.
   */
  private withTimestamp<T extends SDKMessage>(
    message: T,
  ): TimestampedSDKMessage<T> {
    if (
      typeof message.timestamp === "string" &&
      message.timestamp.trim().length > 0
    ) {
      return message as TimestampedSDKMessage<T>;
    }
    return {
      ...message,
      timestamp: new Date().toISOString(),
    } as TimestampedSDKMessage<T>;
  }

  private rememberPublicUserPrompt(uuid: string, publicPrompt: string): void {
    this.publicUserPrompts.delete(uuid);
    this.publicUserPrompts.set(uuid, publicPrompt);
    while (this.publicUserPrompts.size > Process.MAX_PUBLIC_USER_PROMPTS) {
      const oldest = this.publicUserPrompts.keys().next().value;
      if (typeof oldest !== "string") break;
      this.publicUserPrompts.delete(oldest);
    }
  }

  private projectProviderMessageForPublic(message: SDKMessage): SDKMessage {
    const safeMessage = sanitizeSDKMessageForPublic(message) as SDKMessage;
    if (safeMessage.type !== "user" || !safeMessage.uuid) return safeMessage;
    const publicPrompt = this.publicUserPrompts.get(safeMessage.uuid);
    if (!publicPrompt) return safeMessage;
    return {
      ...safeMessage,
      message: {
        ...safeMessage.message,
        role: safeMessage.message?.role ?? "user",
        content: publicPrompt,
      },
    };
  }

  /**
   * Add initial user message to history without queuing to SDK.
   * Used for real SDK sessions where the initial message is passed directly
   * to the SDK but needs to be in history for SSE replay to late-joining clients.
   *
   * @param message - Structured input used to construct the public view
   * @param uuid - The UUID to use (should match what was passed to SDK)
   * @param tempId - Optional client temp ID for optimistic UI tracking
   */
  addInitialUserMessage(
    message: UserMessage | string,
    uuid: string,
    tempId?: string,
  ): void {
    this._unmaterializedSession = false;
    const publicPrompt = buildUserPromptProjection(
      typeof message === "string" ? { text: message } : message,
    ).publicPrompt;
    this.rememberPublicUserPrompt(uuid, publicPrompt);
    const sdkMessage = this.withTimestamp({
      type: "user",
      uuid,
      tempId,
      clientUserMessageId: uuid,
      ...(this.provider === "codex" ? codexUserMessageIdentity(uuid) : {}),
      isOptimistic: true,
      message: { role: "user", content: publicPrompt },
    } as SDKMessage);

    this.currentBucket.push(sdkMessage);
    this.emit({ type: "message", message: sdkMessage });
  }

  /**
   * Queue a message to be sent to the SDK.
   * For real SDK, pushes to MessageQueue.
   * For mock SDK, uses legacy queue behavior.
   *
   * @returns Object with success status and queue position or error
   */
  async queueMessage(
    message: UserMessage,
    options: ProcessQueueMessageOptions = {},
  ): Promise<ProcessQueueMessageResult> {
    // Check if process is terminated or transport failed
    if (this._state.type === "terminated") {
      return {
        success: false,
        error: `Process terminated: ${this._state.reason}`,
      };
    }

    // Check if transport failed (spawn error, etc.) - this flag is set synchronously
    // to prevent race conditions where queueMessage is called before markTerminated completes
    if (this.transportFailed) {
      return {
        success: false,
        error: "Process transport failed",
      };
    }
    if (
      this.messageQueue &&
      (!this.acceptingMessages ||
        this.iteratorDone ||
        this.messageQueue.isClosed)
    ) {
      return {
        success: false,
        error: "Process provider is no longer accepting messages",
      };
    }

    if (options.interruptBeforeSend) {
      return this.interruptAndQueueMessage(message);
    }

    // A provider like Cursor only reads its queue once the active turn ends.
    // Pushing there now would publish the prompt as if it had started, so the
    // live turn's output renders under a question it does not answer until
    // native history moves it back. Hold it visibly as deferred instead; it is
    // admitted (and published) when the turn ends.
    if (
      this.messageQueue &&
      this.defersInputDuringTurn &&
      !this.steerFn &&
      !options.turnEnded &&
      this._state.type !== "idle"
    ) {
      if (
        !message.tempId ||
        !this.deferredQueue.some(
          (entry) => entry.message.tempId === message.tempId,
        )
      ) {
        this.deferMessage(message);
      }
      return { success: true, position: this.deferredQueue.length };
    }

    // Create user message with UUID - this UUID will be used by both SSE and SDK
    const uuid = randomUUID();
    const messageWithUuid = { ...message, uuid };
    // A provider can emit its adoption event before the steer RPC resolves.
    // Register the public projection first so that early echo keeps attachments
    // and never exposes provider-only prompt expansion.
    this.rememberPublicUserPrompt(
      uuid,
      buildUserPromptProjection(messageWithUuid).publicPrompt,
    );

    if (this.messageQueue) {
      // If provider supports in-turn steering, prefer that over queue-after-turn behavior.
      if (
        options.allowSteer !== false &&
        this._state.type === "in-turn" &&
        this.steerFn
      ) {
        let steerResult: AgentSteerResult = false;
        try {
          steerResult = await this.steerFn(messageWithUuid);
        } catch (error) {
          getLogger().warn(
            {
              event: "process_steer_failed",
              sessionId: this._sessionId,
              processId: this.id,
              provider: this.provider,
              error: error instanceof Error ? error.message : String(error),
            },
            "Steer failed; falling back to queued message",
          );
        }
        const admission = normalizeSteerResult(steerResult);
        if (admission.accepted) {
          this._unmaterializedSession = false;
          this.publishOptimisticUserMessage(messageWithUuid, admission.turnId);
          return { success: true, position: 0 };
        }
      }

      // Steering may have completed after the provider exited. Re-check the
      // resident queue before acknowledging or publishing an optimistic echo.
      if (
        !this.acceptingMessages ||
        this.iteratorDone ||
        this.messageQueue.isClosed
      ) {
        return {
          success: false,
          error: "Process provider is no longer accepting messages",
        };
      }
      const position = this.messageQueue.push(messageWithUuid);
      if (position === -1) {
        return {
          success: false,
          error: "Process provider is no longer accepting messages",
        };
      }

      // Transition to running only after the resident queue accepted the input.
      if (this._state.type === "idle") {
        this.clearIdleTimer();
        this.setState({ type: "in-turn" });
      }
      this._unmaterializedSession = false;
      this.publishOptimisticUserMessage(messageWithUuid);
      return { success: true, position };
    }

    // Legacy behavior for mock SDK
    this.legacyQueue.push(messageWithUuid);
    this._unmaterializedSession = false;
    this.publishOptimisticUserMessage(messageWithUuid);
    if (this._state.type === "idle") {
      this.processNextInQueue();
    }
    return { success: true, position: this.legacyQueue.length };
  }

  private async interruptAndQueueMessage(
    message: UserMessage,
  ): Promise<ProcessQueueMessageResult> {
    if (this.interruptSendInProgress) {
      return { success: false, error: "interrupt_send_in_progress" };
    }
    if (this.state.type === "idle") {
      return this.queueMessage(message, { allowSteer: false });
    }
    if (!this.supportsInterrupt) {
      return { success: false, error: "interrupt_not_supported" };
    }

    // Reserve the next turn before asking the provider to stop. Its result
    // can arrive before the interrupt RPC resolves, and must not drain the
    // deferred queue ahead of this message.
    this.interruptSendInProgress = true;
    let unsubscribe = () => {};
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const turnEnded = new Promise<void>((resolve) => {
      unsubscribe = this.subscribe((event) => {
        if (
          event.type === "state-change" &&
          (event.state.type === "idle" || event.state.type === "terminated")
        ) {
          resolve();
        }
      });
    });
    const deadline = new Promise<never>((_, reject) => {
      timeout = setTimeout(
        () =>
          reject(new Error("Timed out waiting for the active turn to stop")),
        30_000,
      );
    });

    try {
      // A held iterator must consume the provider's terminal event as well.
      if (this.isHeld) this.setHold(false);
      await Promise.race([
        Promise.all([
          this.interrupt().catch((error) => {
            // The turn may finish naturally while the interrupt is in flight.
            if (this.state.type !== "idle") throw error;
          }),
          turnEnded,
        ]),
        deadline,
      ]);
      // Re-check transport/queue liveness and force a fresh provider turn.
      // Never fall back to steer after an interrupt failure.
      return await this.queueMessage(message, {
        allowSteer: false,
        turnEnded: true,
      });
    } catch (error) {
      getLogger().warn(
        {
          event: "process_interrupt_send_failed",
          sessionId: this._sessionId,
          processId: this.id,
          error: error instanceof Error ? error.message : String(error),
        },
        "Could not interrupt the active turn; message was not sent",
      );
      return { success: false, error: "interrupt_send_failed" };
    } finally {
      clearTimeout(timeout);
      unsubscribe();
      this.interruptSendInProgress = false;
      if (this._state.type === "idle") this.transitionToIdle();
    }
  }

  private publishOptimisticUserMessage(
    message: UserMessage & { uuid: string },
    turnId?: string,
  ): void {
    const existing =
      this.currentBucket.find((item) => item.uuid === message.uuid) ??
      this.previousBucket.find((item) => item.uuid === message.uuid);
    if (existing && existing.isOptimistic !== true) return;

    const content = buildUserPromptProjection(message).publicPrompt;
    this.rememberPublicUserPrompt(message.uuid, content);
    const sdkMessage = this.withTimestamp({
      type: "user",
      uuid: message.uuid,
      tempId: message.tempId,
      clientUserMessageId: message.uuid,
      ...(this.provider === "codex"
        ? codexUserMessageIdentity(message.uuid)
        : {}),
      isOptimistic: true,
      ...(turnId ? { turnId, codexTurnId: turnId } : {}),
      message: { role: "user", content },
    } as SDKMessage);

    if (!shouldEmitMessage(sdkMessage)) return;

    // Add to history for SSE replay to late-joining clients. The provider echo
    // uses the same UUID and is deduplicated when JSONL is merged later.
    const isDuplicate =
      this.currentBucket.some((item) => item.uuid === sdkMessage.uuid) ||
      this.previousBucket.some((item) => item.uuid === sdkMessage.uuid);
    if (!isDuplicate) {
      this.currentBucket.push(sdkMessage);
    }
    this.emit({
      type: "message",
      message: { ...sdkMessage, session_id: this._sessionId },
    });
  }

  /**
   * Add a message to the deferred queue.
   * Start the next queued message immediately if idle; otherwise wait for the current turn.
   */
  deferMessage(message: UserMessage): { success: true } {
    this.deferredQueue.push({
      message,
      timestamp: new Date().toISOString(),
    });
    this.emitDeferredQueueChange();
    // The turn may have ended before a client's deferred request arrives.
    // Use the same drain path to preserve FIFO order, interrupt reservations,
    // and blocked inputs when the resident provider can no longer accept them.
    if (this._state.type === "idle") this.transitionToIdle();
    return { success: true };
  }

  /**
   * Cancel a deferred message by its tempId.
   */
  cancelDeferredMessage(tempId: string): boolean {
    const index = this.deferredQueue.findIndex(
      (entry) => entry.message.tempId === tempId,
    );
    if (index === -1) return false;
    this.deferredQueue.splice(index, 1);
    this.emitDeferredQueueChange();
    return true;
  }

  /**
   * Get a summary of the deferred queue for SSE events and client sync.
   */
  getDeferredQueueSummary(): {
    attachments?: UserMessage["attachments"];
    blocked?: boolean;
    tempId?: string;
    content: string;
    timestamp: string;
  }[] {
    return this.deferredQueue.map((entry) => ({
      tempId: entry.message.tempId,
      ...(this.messageQueue &&
      (!this.acceptingMessages ||
        this.iteratorDone ||
        this.messageQueue.isClosed)
        ? { blocked: true }
        : {}),
      content: entry.message.text,
      ...(entry.message.attachments?.length
        ? { attachments: entry.message.attachments }
        : {}),
      timestamp: entry.timestamp,
    }));
  }

  /**
   * Emit a deferred-queue event with the current queue state.
   */
  private emitDeferredQueueChange(): void {
    this.emit({
      type: "deferred-queue",
      messages: this.getDeferredQueueSummary(),
    });
  }

  /**
   * Convert a simple glob pattern (with * wildcards) to a RegExp.
   * Only supports * as wildcard (matches any characters).
   */
  private static globToRegex(glob: string): RegExp {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const pattern = escaped.replace(/\*/g, ".*");
    return new RegExp(`^${pattern}$`);
  }

  /**
   * Check if a tool invocation matches a permission pattern like "Bash(curl *)".
   * Returns true if the pattern matches the tool name and input.
   */
  private static matchesPermissionPattern(
    pattern: string,
    toolName: string,
    input: unknown,
  ): boolean {
    // Parse "ToolName(glob)" pattern
    const match = pattern.match(/^(\w+)\((.+)\)$/);
    if (!match) return false;
    const patternTool = match[1];
    const glob = match[2];
    if (!patternTool || !glob || patternTool !== toolName) return false;

    // Extract the string to match against from the tool input
    let commandStr = "";
    if (toolName === "Bash") {
      commandStr = (input as { command?: string })?.command ?? "";
    } else {
      // For non-Bash tools, match against JSON-stringified input
      commandStr = typeof input === "string" ? input : JSON.stringify(input);
    }

    return Process.globToRegex(glob).test(commandStr);
  }

  /**
   * Check permission rules (deny/allow patterns) against a tool invocation.
   * Returns a ToolApprovalResult if a rule matches, or undefined to fall through.
   * Evaluation order: deny first, then allow.
   */
  private checkPermissionRules(
    toolName: string,
    input: unknown,
  ): ToolApprovalResult | undefined {
    if (!this._permissions) return undefined;

    // Check deny rules first
    if (this._permissions.deny) {
      for (const pattern of this._permissions.deny) {
        if (Process.matchesPermissionPattern(pattern, toolName, input)) {
          const command =
            toolName === "Bash"
              ? ((input as { command?: string })?.command ?? "")
              : "";
          getLogger().warn(
            `[permissions] Denied ${toolName}: "${command}" matched deny pattern "${pattern}"`,
          );
          return {
            behavior: "deny",
            message: `Blocked by permission rule: ${pattern}`,
          };
        }
      }
    }

    // Check allow rules
    if (this._permissions.allow) {
      for (const pattern of this._permissions.allow) {
        if (Process.matchesPermissionPattern(pattern, toolName, input)) {
          return { behavior: "allow" };
        }
      }
    }

    return undefined;
  }

  /**
   * Handle tool approval request from SDK's canUseTool callback.
   * This is called by the Supervisor when creating the session.
   * Behavior depends on current permission mode:
   * - default: Ask user for approval
   * - acceptEdits: Auto-approve Edit/Write tools, ask for others
   * - plan: Auto-approve read-only tools (Read, Glob, Grep, etc.), prompt for others
   * - bypassPermissions: Auto-approve all tools except AskUserQuestion and ExitPlanMode
   */
  async handleToolApproval(
    toolName: string,
    input: unknown,
    options: {
      signal: AbortSignal;
      requestId?: string;
      requestMethod?: string;
      respectProviderDecision?: boolean;
    },
  ): Promise<ToolApprovalResult> {
    console.log(
      `[handleToolApproval] toolName=${toolName}, permissionMode=${this._permissionMode}`,
    );

    // Check if aborted
    if (options.signal.aborted) {
      return {
        behavior: "deny",
        message: "Operation aborted",
        interrupt: true,
      };
    }

    // Check permission rules (deny/allow patterns) before mode-based logic.
    // Interactive prompts (AskUserQuestion, ExitPlanMode) must never be
    // auto-allowed without human answers.
    const permissionResult = this.checkPermissionRules(toolName, input);
    if (
      permissionResult &&
      !(
        permissionResult.behavior === "allow" &&
        (toolName === "AskUserQuestion" || toolName === "ExitPlanMode")
      )
    ) {
      return permissionResult;
    }

    // Skip Yep's mode policy when the provider already applied its native
    // policy and explicitly decided this request still needs a human.
    const localPermissionMode = options.respectProviderDecision
      ? undefined
      : this._permissionMode;
    switch (localPermissionMode) {
      case undefined:
        break;
      case "bypassPermissions": {
        // Always prompt for user questions and plan approval, even in bypass mode
        // These are inherently interactive and shouldn't be auto-answered
        if (toolName === "ExitPlanMode" || toolName === "AskUserQuestion") {
          break; // Fall through to ask user
        }
        // Auto-approve all other tools
        return { behavior: "allow" };
      }

      case "plan": {
        // Read-only tools are auto-allowed - essential for creating good plans
        const readOnlyTools = [
          "Read",
          "Glob",
          "Grep",
          "LSP",
          "WebFetch",
          "WebSearch",
          "Task", // Subagent exploration (legacy)
          "Agent", // Subagent exploration (SDK 0.2.76+)
          "TaskOutput", // Reading subagent results
        ];
        if (readOnlyTools.includes(toolName)) {
          return { behavior: "allow" };
        }

        // Claude plan mode writes its generated plan into .claude/plans/.
        // Pi has no native plan prompt or plan lifecycle, so its plan mode is
        // intentionally a strict approval gate and must not inherit this
        // provider-specific write exception.
        if (this.provider !== "pi" && toolName === "Write") {
          const filePath = (input as { file_path?: string })?.file_path ?? "";
          if (filePath.includes(".claude/plans/")) {
            return { behavior: "allow" };
          }
        }

        // ExitPlanMode and AskUserQuestion should prompt the user
        // ExitPlanMode: user must approve the plan before exiting plan mode
        // AskUserQuestion: clarifying questions are valid during planning
        if (toolName === "ExitPlanMode" || toolName === "AskUserQuestion") {
          break; // Fall through to ask user for approval
        }

        // Other tools (Bash, Edit, Write to non-plan files, etc.) - prompt user
        // Agent typically won't use these in plan mode, but if they have a good
        // reason (e.g., checking git log, verifying dependencies), let them ask
        break; // Fall through to ask user for approval
      }

      case "acceptEdits": {
        // Auto-approve file editing tools AND read-only tools
        // acceptEdits should be strictly more permissive than default mode
        const editTools = ["Edit", "Write", "NotebookEdit"];
        if (editTools.includes(toolName)) {
          return { behavior: "allow" };
        }
        // Read-only tools are also auto-allowed (same as default mode)
        const readOnlyTools = [
          "Read",
          "Glob",
          "Grep",
          "LSP",
          "WebFetch",
          "WebSearch",
          "Task", // Subagent exploration (legacy)
          "Agent", // Subagent exploration (SDK 0.2.76+)
          "TaskOutput", // Reading subagent results
        ];
        if (readOnlyTools.includes(toolName)) {
          return { behavior: "allow" };
        }
        // Fall through to ask user for other tools (Bash, etc.)
        break;
      }

      default: {
        // Read-only tools are auto-allowed - no need to prompt for reads
        // "Ask before edits" means ask before WRITES, not reads
        const readOnlyTools = [
          "Read",
          "Glob",
          "Grep",
          "LSP",
          "WebFetch",
          "WebSearch",
          "Task", // Subagent exploration (legacy)
          "Agent", // Subagent exploration (SDK 0.2.76+)
          "TaskOutput", // Reading subagent results
        ];
        if (readOnlyTools.includes(toolName)) {
          return { behavior: "allow" };
        }
        // Fall through to ask user for mutating tools
        break;
      }
    }

    // Default behavior: ask user for approval
    const isQuestion = toolName === "AskUserQuestion";
    const questionInput =
      isQuestion && input && typeof input === "object"
        ? (input as { questions?: Array<{ question?: unknown }> })
        : undefined;
    const firstQuestion = questionInput?.questions?.find(
      (question) => typeof question?.question === "string",
    )?.question;
    const providerRequestId = options.requestId?.trim() || undefined;
    const request: InputRequest = {
      // Preserve a provider-native id when available so notification actions
      // address the same request observed by the provider.
      id: providerRequestId || randomUUID(),
      providerRequestId,
      providerRequestMethod: options.requestMethod,
      sessionId: this._sessionId,
      type: isQuestion ? "question" : "tool-approval",
      prompt:
        typeof firstQuestion === "string" && firstQuestion.trim()
          ? firstQuestion
          : isQuestion
            ? "Question requires your answer"
            : `Allow ${toolName}?`,
      toolName,
      toolInput: input,
      timestamp: new Date().toISOString(),
    };

    // Add to the pending approvals map and queue
    // The first pending approval is shown to the user, others wait in queue
    const isFirstPending = this.pendingToolApprovals.size === 0;

    // Create a promise that will be resolved by respondToInput
    return new Promise<ToolApprovalResult>((resolve) => {
      this.pendingToolApprovals.set(request.id, { request, resolve });
      this.pendingToolApprovalQueue.push(request.id);

      // Handle abort signal
      const onAbort = () => {
        if (this.pendingToolApprovals.has(request.id)) {
          this.pendingToolApprovals.delete(request.id);
          this.pendingToolApprovalQueue = this.pendingToolApprovalQueue.filter(
            (id) => id !== request.id,
          );
          // If this was the current request being shown, emit the next one
          if (isFirstPending) {
            this.emitNextPendingApproval();
          }
          resolve({
            behavior: "deny",
            message: "Operation aborted",
            interrupt: true,
          });
        }
      };

      options.signal.addEventListener("abort", onAbort, { once: true });

      // Only emit state change for the first pending approval
      // Subsequent approvals wait in queue until the first is resolved
      if (isFirstPending) {
        this.setState({ type: "waiting-input", request });
      }
    });
  }

  /**
   * Emit the next pending approval to the client, or transition to running if none left.
   */
  private emitNextPendingApproval(): void {
    const nextId = this.pendingToolApprovalQueue[0];
    if (nextId !== undefined) {
      const next = this.pendingToolApprovals.get(nextId);
      if (next) {
        this.setState({ type: "waiting-input", request: next.request });
        return;
      }
    }
    // No more pending approvals
    this.setState({ type: "in-turn" });
  }

  /**
   * Respond to a pending input request (tool approval).
   * Called from the API when user approves/denies a tool.
   * For AskUserQuestion, answers can be passed to update the tool input.
   * For deny with feedback, the feedback message is passed to the SDK.
   * Works for both real SDK (canUseTool callback) and mock SDK (input_request message).
   */
  respondToInput(
    requestId: string,
    response: ProviderApprovalDecision,
    answers?: UserQuestionAnswers,
    feedback?: string,
  ): boolean {
    const pending = this.pendingToolApprovals.get(requestId);

    // For mock SDK: check if requestId matches the state's request
    if (!pending) {
      if (
        this._state.type === "waiting-input" &&
        this._state.request.id === requestId
      ) {
        // Mock SDK case - just transition back to idle/running
        this.setState({ type: "in-turn" });
        return true;
      }
      return false;
    }

    const approved = response !== "deny";
    if (approved) {
      const validation = validateQuestionAnswers(pending.request, answers);
      if (!validation.valid) {
        getLogger().warn(
          {
            sessionId: this._sessionId,
            requestId,
            missingAnswerCount: validation.missingAnswerCount,
          },
          "Question approval rejected because required answers were missing",
        );
        return false;
      }
    }

    // Build the result with optional updated input for AskUserQuestion.
    // If deny has feedback, use that as the message.
    const trimmedFeedback = feedback?.trim();
    const denyMessage = trimmedFeedback || "User denied permission";
    // If user just clicked "No" without feedback, set interrupt: true to stop retrying.
    // If user provided feedback, set interrupt: false so Claude can incorporate the guidance.
    const shouldInterrupt = response === "deny" && !trimmedFeedback;
    const result: ToolApprovalResult = {
      behavior: approved ? "allow" : "deny",
      message: !approved ? denyMessage : undefined,
      interrupt: !approved ? shouldInterrupt : undefined,
      // Providers with persistent grants honor this; others treat the
      // approval as one-shot.
      approvalScope:
        response === "approve_always" || response === "approve_for_session"
          ? "always"
          : undefined,
      providerDecision: response,
    };

    // If answers provided (AskUserQuestion), pass them as updatedInput
    if (answers && approved) {
      const originalInput = pending.request.toolInput as {
        questions?: unknown[];
      };
      result.updatedInput = {
        ...originalInput,
        answers,
      };
    }

    // If EnterPlanMode is approved, switch to plan mode
    if (approved && pending.request.toolName === "EnterPlanMode") {
      this.setPermissionMode("plan");
    }

    // If ExitPlanMode is approved, switch back to the app's default mode.
    if (approved && pending.request.toolName === "ExitPlanMode") {
      this.setPermissionMode(DEFAULT_PERMISSION_MODE);
    }

    // Resolve the promise and remove from tracking
    pending.resolve(result);
    this.pendingToolApprovals.delete(requestId);
    this.pendingToolApprovalQueue = this.pendingToolApprovalQueue.filter(
      (id) => id !== requestId,
    );

    // Codex app-server decline decisions do not currently include a rejection
    // reason in-protocol. Queue the feedback as a follow-up user message.
    if (response === "deny" && trimmedFeedback && this.provider === "codex") {
      void this.queueMessage({
        text: `I denied that request. Instead: ${trimmedFeedback}`,
      })
        .then((queued) => {
          if (queued.success) return;
          getLogger().warn(
            {
              sessionId: this._sessionId,
              processId: this.id,
              error: queued.error,
            },
            "Failed to queue Codex deny feedback follow-up message",
          );
        })
        .catch((error) => {
          getLogger().warn(
            {
              sessionId: this._sessionId,
              processId: this.id,
              error: error instanceof Error ? error.message : String(error),
            },
            "Codex deny feedback follow-up admission rejected unexpectedly",
          );
        });
    }

    // Emit the next pending approval, or transition to running if none left
    this.emitNextPendingApproval();

    return true;
  }

  /**
   * Get the current pending input request (first in queue), if any.
   * Works for both real SDK (canUseTool callback) and mock SDK (input_request message).
   */
  getPendingInputRequest(): InputRequest | null {
    // Check real SDK pending approvals queue first
    const firstId = this.pendingToolApprovalQueue[0];
    if (firstId !== undefined) {
      return this.pendingToolApprovals.get(firstId)?.request ?? null;
    }
    // For mock SDK, check state directly
    if (this._state.type === "waiting-input") {
      return this._state.request;
    }
    return null;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Terminate the process with a reason (e.g., staleness detection).
   * Unlike abort(), this records the reason for logging/debugging.
   * Also calls abortFn to kill the underlying CLI process, preventing
   * orphaned processes that continue running after Yep stops tracking them.
   */
  terminate(reason: string): void {
    // Kill the underlying CLI process first (if available), so it doesn't
    // continue running as an orphan after we unregister from the Supervisor.
    if (this.abortFn) {
      this.abortFn();
    }
    this.markTerminated(reason);
  }

  async abort(): Promise<void> {
    this._aborted = true;
    this.clearIdleTimer();
    this.stopBucketSwapTimer();
    this.closeMessageQueue("process_aborted");

    // Call the SDK's abort function if available
    if (this.abortFn) {
      this.abortFn();
    }

    // Wait for CLI process to fully exit (with timeout to avoid hanging)
    const timeout = new Promise<void>((resolve) => setTimeout(resolve, 5000));
    await Promise.race([this._exitPromise, timeout]);

    // Signal completion to subscribers (skip if already terminated —
    // markTerminated() already emitted "complete")
    if (this._state.type !== "terminated") {
      this.emit({ type: "complete" });
    }
    this.listeners.clear();
  }

  private async processMessages(): Promise<void> {
    if (this.startupId) {
      getLogger().info(
        {
          event: "provider_first_message_wait_started",
          startupId: this.startupId,
          sessionId: this._sessionId,
          processId: this.id,
          projectId: this.projectId,
          provider: this.provider,
          executor: this.executor,
          requestElapsedMs: Date.now() - this.startupStartedAtMs,
        },
        "Waiting for first provider message",
      );
    }

    try {
      while (!this.iteratorDone) {
        // Check if held - pause before calling iterator.next()
        if (this._isHeld) {
          await this.waitUntilResumed();
          // After resuming, check if we should continue or if terminated while held
          if (this.iteratorDone || this._state.type === "terminated") {
            break;
          }
        }

        const result = await this.sdkIterator.next();

        if (result.done) {
          this.iteratorDone = true;
          this.closeMessageQueue("provider_iterator_done");
          if (this.startupId && !this.firstProviderMessageLogged) {
            getLogger().warn(
              {
                event: "provider_ended_before_first_message",
                startupId: this.startupId,
                sessionId: this._sessionId,
                processId: this.id,
                projectId: this.projectId,
                provider: this.provider,
                executor: this.executor,
                requestElapsedMs: Date.now() - this.startupStartedAtMs,
              },
              "Provider ended before emitting its first message",
            );
          }
          if (!this.sessionIdResolved) {
            this.rejectSessionIdWaiters(
              new Error("Provider ended before returning a session ID"),
            );
          }
          if (this._aborted && this.deferredQueue.length === 0) {
            this.markTerminated("Process aborted");
            break;
          }
          // Codex's resident iterator only ends when its transport is closed.
          // Retain blocked drafts for recovery, but remove empty dead processes
          // so a retry can resume the session instead of entering a closed queue.
          if (
            this.provider === "codex" &&
            this.messageQueue &&
            this.deferredQueue.length === 0
          ) {
            const error = this.getProviderExitError();
            this.markTerminated(
              error?.message ?? "Codex provider exited",
              error ?? undefined,
            );
            break;
          }
          // Don't transition to idle if we're waiting for input
          if (this._state.type !== "waiting-input") {
            this.transitionToIdle();
          }
          break;
        }

        const message = this.projectProviderMessageForPublic(
          this.withTimestamp(result.value),
        ) as TimestampedSDKMessage;
        this._lastMessageTime = new Date();

        const isProviderOutput =
          message.type === "assistant" || message.type === "stream_event";
        if (
          !this.firstProviderMessageLogged ||
          (!this.firstProviderOutputLogged && isProviderOutput)
        ) {
          const messageRecord = message as unknown as Record<string, unknown>;
          const streamEvent =
            messageRecord.event && typeof messageRecord.event === "object"
              ? (messageRecord.event as Record<string, unknown>)
              : undefined;
          const milestoneFields = {
            startupId: this.startupId,
            sessionId: this._sessionId,
            processId: this.id,
            projectId: this.projectId,
            provider: this.provider,
            executor: this.executor,
            messageType: message.type,
            messageSubtype:
              typeof messageRecord.subtype === "string"
                ? messageRecord.subtype
                : undefined,
            streamEventType:
              typeof streamEvent?.type === "string"
                ? streamEvent.type
                : undefined,
            requestElapsedMs: Date.now() - this.startupStartedAtMs,
            processElapsedMs: Date.now() - this.startedAt.getTime(),
          };

          if (!this.firstProviderMessageLogged) {
            this.firstProviderMessageLogged = true;
            if (this.startupId) {
              getLogger().info(
                {
                  event: "provider_first_message_received",
                  ...milestoneFields,
                },
                "Received first provider message",
              );
            }
          }

          if (!this.firstProviderOutputLogged && isProviderOutput) {
            this.firstProviderOutputLogged = true;
            if (this.startupId) {
              getLogger().info(
                {
                  event: "provider_first_output_received",
                  ...milestoneFields,
                },
                "Received first provider output",
              );
            }
          }
        }

        if (!this.sessionIdResolved && message.type === "error") {
          const detail =
            typeof message.error === "string"
              ? message.error
              : "Provider failed before returning a session ID";
          this.rejectSessionIdWaiters(new Error(detail));
        }

        // Store message in history for replay to late-joining clients.
        // Exclude stream_event messages - they're transient streaming deltas that
        // are redundant once the final assistant message arrives. Replaying them
        // causes flickering as the last message appears to stream in again.
        let emittedMessage = message;
        if (shouldEmitMessage(message) && message.type !== "stream_event") {
          // Check for duplicates before adding to history
          // This handles the case where queueMessage added the optimistic message
          // and now the provider is echoing it back with the same UUID, or (Pi)
          // under the persisted entry id while naming the optimistic row it
          // supersedes.
          const matchesHistoryRow = (existing: SDKMessage): boolean =>
            existing.uuid === message.uuid ||
            (typeof message.supersedesMessageId === "string" &&
              existing.uuid === message.supersedesMessageId);
          const duplicateBucket =
            message.type === "user" &&
            message.uuid &&
            (this.currentBucket.some(matchesHistoryRow)
              ? this.currentBucket
              : this.previousBucket.some(matchesHistoryRow)
                ? this.previousBucket
                : undefined);

          if (duplicateBucket) {
            const duplicateIndex = duplicateBucket.findIndex(matchesHistoryRow);
            const optimistic = duplicateBucket[duplicateIndex];
            if (optimistic) {
              // Keep one public-history row, but enrich the optimistic entry
              // with the provider's authoritative turn correlation.
              const merged = {
                ...optimistic,
                ...message,
                tempId: message.tempId ?? optimistic.tempId,
                clientUserMessageId:
                  message.clientUserMessageId ?? optimistic.clientUserMessageId,
                message: message.message ?? optimistic.message,
                isOptimistic:
                  optimistic.isOptimistic === false
                    ? false
                    : (message.isOptimistic ?? false),
              } as TimestampedSDKMessage;
              duplicateBucket[duplicateIndex] = merged;
              emittedMessage = merged;
            }
          } else {
            this.currentBucket.push(message);
          }
        }

        // Extract session ID from init message
        if (
          message.type === "system" &&
          message.subtype === "init" &&
          message.session_id
        ) {
          const log = getLogger();
          const oldSessionId = this._sessionId;
          this._sessionId = message.session_id;
          this.sessionIdResolved = true;
          if (typeof message.model === "string" && message.model) {
            this._resolvedModel = message.model;
          }
          if (
            typeof message.reasoningEffort === "string" &&
            message.reasoningEffort
          ) {
            this._resolvedReasoningEffort = message.reasoningEffort;
          }
          if (typeof message.serviceTier === "string" && message.serviceTier) {
            this._serviceTier = message.serviceTier;
          }
          if (
            typeof message.permissionMode === "string" &&
            message.permissionMode &&
            message.permissionMode !== this._permissionMode
          ) {
            this.setPermissionMode(message.permissionMode as PermissionMode);
          }

          log.info(
            {
              event: "session_id_received",
              sessionId: this._sessionId,
              previousTempId: oldSessionId,
              processId: this.id,
              projectId: this.projectId,
              startupId: this.startupId,
              requestToInitializationDurationMs:
                this.startupId === undefined
                  ? undefined
                  : Date.now() - this.startupStartedAtMs,
              initializationDurationMs: Date.now() - this.startedAt.getTime(),
            },
            `Session ID received from SDK: ${this._sessionId}`,
          );

          // Emit session-id-changed event so Supervisor can update its mapping
          // This is critical for ExternalSessionTracker to correctly identify owned sessions
          if (oldSessionId !== this._sessionId) {
            this.emit({
              type: "session-id-changed",
              oldSessionId,
              newSessionId: this._sessionId,
            });
          }

          // Resolve any waiters
          for (const waiter of this.sessionIdWaiters) {
            if (waiter.timeout) clearTimeout(waiter.timeout);
            waiter.timeout = null;
            waiter.resolve(this._sessionId);
          }
          this.sessionIdWaiters = [];
        }

        // Capture resolved model from first assistant message
        if (
          !this._resolvedModel &&
          message.type === "assistant" &&
          message.message?.model &&
          message.message.model !== "<synthetic>"
        ) {
          this._resolvedModel = message.message.model;
        }

        // Emit to SSE subscribers
        // See shouldEmitMessage() for why we never filter messages
        if (shouldEmitMessage(emittedMessage)) {
          this.emit({ type: "message", message: emittedMessage });
        }

        if (
          message.type === "system" &&
          message.subtype === "mode_change" &&
          typeof message.permissionMode === "string" &&
          message.permissionMode &&
          message.permissionMode !== this._permissionMode
        ) {
          this.setPermissionMode(message.permissionMode as PermissionMode);
        }

        if (
          message.type === "system" &&
          (message.subtype === "turn_usage" ||
            message.subtype === "turn_complete")
        ) {
          const usage = message.usage as
            | { model_context_window?: unknown }
            | undefined;
          if (
            typeof usage?.model_context_window === "number" &&
            usage.model_context_window > 0
          ) {
            this._contextWindow = Math.max(
              this._contextWindow ?? 0,
              usage.model_context_window,
            );
          }
        }

        // Codex and Pi compact between turns: the provider reports the
        // compaction as a status message while Yep still considers the
        // session idle, so mark it busy until the closing result arrives.
        if (
          (this.provider === "codex" || this.provider === "pi") &&
          message.type === "system" &&
          message.subtype === "status" &&
          message.status === "compacting" &&
          this._state.type === "idle"
        ) {
          this.setState({ type: "in-turn" });
        }

        // Agents start turns on their own: Codex goal continuations, review
        // and compaction; Pi extension wake-ups (async subagent results, goal
        // continuation); agy and Cursor background-task completions. The
        // provider announces such a turn with `turn_started` and closes it
        // with a `result`. Without this the session would look idle (and its
        // history "cut short") while the agent works, and idle reclamation
        // could stop it mid-turn.
        if (
          message.type === "system" &&
          message.subtype === "turn_started" &&
          this._state.type === "idle"
        ) {
          this.clearIdleTimer();
          this._unmaterializedSession = false;
          this.setState({ type: "in-turn" });
        }

        // Handle special message types
        if (message.type === "system" && message.subtype === "input_request") {
          // Legacy mock SDK behavior - handle input_request message
          this.handleInputRequest(message);
        } else if (message.type === "result") {
          // Capture context window from modelUsage in result messages.
          // Keys may include suffixes like "[1m]" (e.g. "claude-opus-4-6[1m]"),
          // so we take the max contextWindow across all model entries.
          if (message.modelUsage) {
            const mu = message.modelUsage as Record<
              string,
              { contextWindow?: number }
            >;
            for (const entry of Object.values(mu)) {
              if (entry.contextWindow && entry.contextWindow > 0) {
                this._contextWindow = Math.max(
                  this._contextWindow ?? 0,
                  entry.contextWindow,
                );
              }
            }
          }
          this._lastTurnOutcome = {
            status: turnOutcomeFromResult(message),
            endedAt: Date.now(),
          };
          this.transitionToIdle({ continueQueuedTurn: true });
        }
      }
    } catch (error) {
      const err = error as Error;
      const log = getLogger();
      this.iteratorDone = true;
      this.closeMessageQueue("provider_iterator_error");

      log.error(
        {
          event: "process_error",
          startupId: this.startupId,
          sessionId: this._sessionId,
          processId: this.id,
          projectId: this.projectId,
          errorMessage: err.message,
          errorStack: err.stack,
          currentState: this._state.type,
          requestElapsedMs:
            this.startupId === undefined
              ? undefined
              : Date.now() - this.startupStartedAtMs,
        },
        `Process error: ${this._sessionId} - ${err.message}`,
      );

      this.emit({ type: "error", error: err });
      if (!this.sessionIdResolved) {
        this.rejectSessionIdWaiters(err);
      }

      // Detect process termination errors - set flag synchronously BEFORE markTerminated
      // to prevent race where queueMessage is called before state changes to terminated
      if (
        this.isProcessTerminationError(err) ||
        (this.provider === "codex" &&
          this.messageQueue &&
          this.deferredQueue.length === 0)
      ) {
        this.transportFailed = true;
        this.markTerminated(
          this.provider === "codex"
            ? err.message
            : "underlying process terminated",
          err,
        );
        return;
      }

      // Don't transition to idle if we're waiting for input
      if (this._state.type !== "waiting-input") {
        this.transitionToIdle();
      }
    } finally {
      // Resolve exit promise on both normal completion and non-terminating errors
      // so abort() doesn't hang waiting for it. (markTerminated already resolves
      // it for termination errors, and guards against double-resolve.)
      if (this._exitResolve) {
        this._exitResolve();
        this._exitResolve = null;
      }
    }
  }

  /**
   * Check if an error indicates the underlying Claude process was terminated.
   */
  private isProcessTerminationError(error: Error): boolean {
    const message = error.message || "";
    return (
      message.includes("ProcessTransport is not ready") ||
      message.includes("not ready for writing") ||
      message.includes("process exited") ||
      message.includes("SIGTERM") ||
      message.includes("SIGKILL") ||
      // SDK wraps spawn errors as "Failed to spawn Claude Code process: spawn <cmd> ENOENT"
      // where <cmd> varies (e.g., "node", "claude"), so check for ENOENT broadly
      message.includes("ENOENT")
    );
  }

  /**
   * Handle input_request message from mock SDK.
   * Real SDK uses canUseTool callback instead.
   */
  private handleInputRequest(message: SDKMessage): void {
    if (!message.input_request) return;

    const request: InputRequest = {
      id: message.input_request.id,
      sessionId: this._sessionId,
      type: message.input_request.type as InputRequest["type"],
      prompt: message.input_request.prompt,
      options: message.input_request.options,
      timestamp: new Date().toISOString(),
    };

    this.setState({ type: "waiting-input", request });
  }

  private transitionToIdle(
    options: { continueQueuedTurn?: boolean } = {},
  ): void {
    this.clearIdleTimer();
    if (this.interruptSendInProgress) {
      this.setState({ type: "idle", since: new Date() });
      return;
    }
    // A final result can arrive after the resident provider has shut down.
    // Keep deferred inputs visible instead of acknowledging an unconsumable
    // message and then dropping it when the iterator returns done.
    if (
      this.messageQueue &&
      (!this.acceptingMessages ||
        this.iteratorDone ||
        this.messageQueue.isClosed)
    ) {
      this.emitDeferredQueueChange();
      this.setState({ type: "idle", since: new Date() });
      this.startIdleTimer();
      return;
    }
    // Feed next deferred message before transitioning to idle
    const next = this.deferredQueue.shift();
    if (next) {
      this.emitDeferredQueueChange();
      void this.queueMessage(next.message, {
        allowSteer: false,
        turnEnded: true,
      })
        .then((result) => {
          if (result.success || this._state.type === "terminated") return;
          getLogger().warn(
            {
              sessionId: this._sessionId,
              processId: this.id,
              error: result.error,
            },
            "Failed to queue deferred message after turn completion",
          );
          this.setState({ type: "idle", since: new Date() });
          this.startIdleTimer();
        })
        .catch((error) => {
          if (this._state.type === "terminated") return;
          getLogger().warn(
            {
              sessionId: this._sessionId,
              processId: this.id,
              error: error instanceof Error ? error.message : String(error),
            },
            "Deferred message admission rejected unexpectedly",
          );
          this.setState({ type: "idle", since: new Date() });
          this.startIdleTimer();
        });
      return;
    }

    // Resident ACP providers yield the completed turn's result before
    // advancing their MessageQueue generator. If another prompt arrived while
    // that turn was finishing, it is already queued here and will be consumed
    // by the very next iterator.next(). Keep the process busy across that
    // boundary instead of briefly (and then permanently) publishing idle.
    if (
      options.continueQueuedTurn &&
      this.messageQueue &&
      this.messageQueue.depth > 0
    ) {
      if (this._state.type !== "in-turn") {
        this.setState({ type: "in-turn" });
      }
      return;
    }

    this.setState({ type: "idle", since: new Date() });
    this.startIdleTimer();
    this.processNextInQueue();
  }

  private closeMessageQueue(reason: string): void {
    if (!this.messageQueue) return;
    this.acceptingMessages = false;
    const discarded = this.messageQueue.close();
    if (discarded === 0) return;
    getLogger().warn(
      {
        event: "process_message_queue_discarded",
        sessionId: this._sessionId,
        processId: this.id,
        projectId: this.projectId,
        provider: this.provider,
        reason,
        discardedCount: discarded,
      },
      "Discarded messages after the resident provider queue closed",
    );
  }

  /**
   * Process next message in legacy queue (for mock SDK).
   */
  private processNextInQueue(): void {
    if (this.legacyQueue.length === 0) return;

    const nextMessage = this.legacyQueue.shift();
    if (nextMessage) {
      // In real implementation with MessageQueue, this happens automatically
      // For mock SDK, we just transition back to running
      this.setState({ type: "in-turn" });
    }
  }

  private startIdleTimer(): void {
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;

      // State may have changed while the timer was pending.
      if (this._state.type !== "idle") {
        return;
      }

      // Keep ownership while the underlying process is still alive. This lets
      // long-lived Claude sessions remain reusable instead of decaying into
      // "external" after the idle timeout. Supervisor.reclaimExpiredIdleProcesses
      // releases live processes once they pass the resident idle TTL.
      if (this.isProcessAlive === true) {
        getLogger().debug(
          {
            event: "idle_cleanup_deferred",
            sessionId: this._sessionId,
            processId: this.id,
            projectId: this.projectId,
            idleTimeoutMs: this.idleTimeoutMs,
          },
          `Idle cleanup deferred: ${this._sessionId} is still alive`,
        );
        this.startIdleTimer();
        return;
      }

      // Emit completion - Supervisor will clean up
      this.emit({ type: "complete" });
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private setState(state: ProcessState): void {
    // A new turn makes the previous turn's outcome stale.
    if (state.type === "in-turn" && this._state.type !== "in-turn")
      this._lastTurnOutcome = undefined;
    this._state = state;
    this.emit({ type: "state-change", state });
  }

  private emit(event: ProcessEvent): void {
    // Accumulate once, even with zero subscribers. Subscription cleanup must
    // never discard another client's catch-up state.
    if (event.type === "message") {
      this.streamingText.track(
        event.message as unknown as Record<string, unknown>,
        this._sessionId,
      );
    } else if (event.type === "complete") {
      this.streamingText.clear();
    }
    if (event.type === "state-change") {
      getLogger().debug(
        {
          component: "process",
          sessionId: this._sessionId,
          eventType: "state-change",
          listenerCount: this.listeners.size,
          newState: event.state.type,
        },
        `Emitting state-change to ${this.listeners.size} listeners`,
      );
    }
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Ignore listener errors
      }
    }
  }
}
