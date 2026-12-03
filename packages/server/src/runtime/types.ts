import type {
  ContextStatusSdkPayload,
  InputRequest,
  ModelInfo,
  PermissionMode,
  ProviderName,
  RemoteExecutorConfig,
  SlashCommand,
  UserQuestionAnswers,
} from "@yep-anywhere/shared";
import type {
  CodexNativeCapabilities,
  CodexNativeControlRequest,
  CodexNativeControlResult,
} from "../sdk/providers/codex-controls.js";
import type { CompactOptions } from "../sdk/providers/types.js";
import type {
  ProviderApprovalDecision,
  SDKMessage,
  UserMessage,
} from "../sdk/types.js";
import type {
  ImmediateStartUnavailableResponse,
  ModelSettings,
  QueueFullResponse,
} from "../supervisor/Supervisor.js";
import type {
  QueuedRequestInfo,
  QueuedResponse,
} from "../supervisor/WorkerQueue.js";
import type { ProcessInfo } from "../supervisor/types.js";
import type { BusEvent } from "../watcher/index.js";

export type { CompactOptions };

export const RUNTIME_CONTROLLER_PROTOCOL_VERSION = 7;

/** Both runtime event streams send a comment frame at least this often. */
export const RUNTIME_STREAM_HEARTBEAT_MS = 15_000;
/** A runtime stream silent this long is treated as lost and reopened. */
export const RUNTIME_STREAM_IDLE_TIMEOUT_MS = 60_000;

export type RuntimeMode = "embedded" | "external";

export interface RuntimeStartedProcess {
  id: string;
  sessionId: string;
  provider: ProviderName;
  permissionMode?: PermissionMode;
  modeVersion?: number;
}

export type RuntimeStartResponse =
  | RuntimeStartedProcess
  | QueuedResponse
  | QueueFullResponse;

/** Response for start/resume requests that opt into immediate admission. */
export type RuntimeSessionStartResponse =
  | RuntimeStartResponse
  | ImmediateStartUnavailableResponse;

export type RuntimeQueueMessageResponse =
  | {
      success: true;
      process: Pick<RuntimeStartedProcess, "id" | "permissionMode">;
      restarted: boolean;
    }
  | { success: false; error: string };

export interface RuntimeWorkerActivity {
  activeWorkers: number;
  queueLength: number;
  hasActiveWork: boolean;
}

export interface RuntimeWorkerPoolStatus {
  activeWorkers: number;
  maxWorkers: number;
  queueLength: number;
}

export interface RuntimeStatus extends RuntimeWorkerActivity {
  mode: RuntimeMode;
  protocolVersion: number;
  processCount: number;
  /** Providers recognized and enabled by this running runtime (not the shell's files). */
  availableProviders?: ProviderName[];
  /** Integration versions loaded by the resident process, independent of web builds. */
  providerVersions?: Partial<Record<ProviderName, number>>;
}

/**
 * Serializable live-process state used across the embedded/external boundary.
 * Keep this richer than ProcessInfo: session rendering needs a short replay
 * buffer and the current interaction state even when the web shell is remote.
 */
export interface RuntimeProcessSnapshot extends ProcessInfo {
  permissionMode?: PermissionMode;
  modeVersion: number;
  pendingInputRequest: InputRequest | null;
  messageHistory: SDKMessage[];
  contextWindow?: number;
  supportsDynamicModels: boolean;
  supportsDynamicCommands: boolean;
  supportsSetModel: boolean;
  codexNativeCapabilities?: CodexNativeCapabilities;
}

export type RuntimeSessionEventEmitter = (
  eventType: string,
  data: unknown,
) => void;

export interface RuntimeSessionSubscriptionOptions {
  /** Server display consumer: raw events plus plain streaming catch-up, without renderer augments. */
  displayProjection?: boolean;
  replayAfterMessageId?: string;
  afterSeq?: number;
  onError?: (error: unknown) => void;
  logLabel?: string;
  signal?: AbortSignal;
}

export interface RuntimeSessionSubscription {
  cleanup(): void;
}

export type RuntimeActivityEventListener = (event: BusEvent) => void;

export interface RuntimeEventRecord {
  seq: number;
  timestamp: string;
  processId: string;
  sessionId: string;
  type: string;
  data: unknown;
}

export interface RuntimeReplayOptions {
  processId?: string;
  sessionId?: string;
  afterSeq?: number;
  /** History recovery across generations; requires sessionId and no sequence cursor. */
  allProcesses?: boolean;
  /**
   * Only records of these types. A replay without sessionId or processId must
   * name its types: an unscoped replay would materialize the whole journal.
   */
  types?: readonly string[];
}

export interface RuntimeQueueStatus extends RuntimeWorkerPoolStatus {
  queue: QueuedRequestInfo[];
}

export interface StartRuntimeSessionRequest {
  projectPath: string;
  message: UserMessage;
  permissionMode?: PermissionMode;
  modelSettings?: ModelSettings;
  /** Reject atomically instead of admitting this request to the worker queue. */
  requireImmediate?: boolean;
}

export interface CreateRuntimeSessionRequest {
  projectPath: string;
  permissionMode?: PermissionMode;
  modelSettings?: ModelSettings;
  /** Reject atomically instead of queueing this create-only request. */
  requireImmediate?: boolean;
}

export interface ResumeRuntimeSessionRequest {
  sessionId: string;
  projectPath: string;
  /** Omit only for provider-native control flows that resume without a turn. */
  message?: UserMessage;
  permissionMode?: PermissionMode;
  modelSettings?: ModelSettings;
  /** Reject atomically instead of admitting this resume to the worker queue. */
  requireImmediate?: boolean;
  /** Allow Codex to replace a create-only thread that has no persisted rollout. */
  allowMissingRolloutReplacement?: boolean;
}

export interface QueueRuntimeMessageRequest {
  sessionId: string;
  projectPath: string;
  message: UserMessage;
  permissionMode?: PermissionMode;
  modelSettings?: ModelSettings;
  /** Reject if this message would require a queued process restart. */
  requireImmediate?: boolean;
  /** False queues behind an active turn instead of using provider steering. */
  allowSteer?: boolean;
  /** Interrupt the active turn, then send this input before deferred messages. */
  interruptBeforeSend?: boolean;
}

export interface RuntimeInputResponseRequest {
  sessionId: string;
  requestId: string;
  /**
   * Exact control-plane decision. Codex consumes the native distinctions;
   * generic providers derive allow/deny and persistence conservatively.
   */
  response: ProviderApprovalDecision;
  answers?: UserQuestionAnswers;
  feedback?: string;
}

export interface RuntimePermissionModeRequest {
  sessionId: string;
  mode: PermissionMode;
}

export interface RuntimeCodexControlRequest {
  sessionId: string;
  request: CodexNativeControlRequest;
}

export interface RuntimeHoldProcessRequest {
  sessionId: string;
  hold: boolean;
}

export interface RuntimeProviderSettings {
  claudeRemoteExecutors?: RemoteExecutorConfig[];
}

export interface RuntimeController {
  sideConversation?(
    sessionId: string,
    request: import("@yep-anywhere/shared").SideConversationRequest,
  ): Promise<import("@yep-anywhere/shared").SideConversationResponse>;
  readonly mode: RuntimeMode;

  start(): Promise<void>;
  updateProviderSettings(settings: RuntimeProviderSettings): Promise<void>;
  shutdown(options?: { abortActive?: boolean }): Promise<void>;
  getStatus(): Promise<RuntimeStatus>;
  getWorkerActivity(): Promise<RuntimeWorkerActivity>;
  listProcesses(): Promise<ProcessInfo[]>;
  listProcessSnapshots(): Promise<RuntimeProcessSnapshot[]>;
  listRecentlyTerminatedProcesses(): Promise<ProcessInfo[]>;
  getProcess(processId: string): Promise<ProcessInfo | null>;
  getProcessForSession(sessionId: string): Promise<ProcessInfo | null>;
  getProcessSnapshotForSession(
    sessionId: string,
  ): Promise<RuntimeProcessSnapshot | null>;
  wasEverOwned(sessionId: string): Promise<boolean>;

  startSession(
    input: StartRuntimeSessionRequest,
  ): Promise<RuntimeSessionStartResponse>;
  createSession(
    input: CreateRuntimeSessionRequest,
  ): Promise<RuntimeSessionStartResponse>;
  resumeSession(
    input: ResumeRuntimeSessionRequest,
  ): Promise<RuntimeSessionStartResponse>;
  /**
   * Cursor prepare/warm state is in-memory and only useful in the process that
   * later claims it. External mode must run these inside the resident runtime.
   */
  prepareCursorSession(input: {
    cwd: string;
    model?: string;
    permissionMode?: PermissionMode;
  }): Promise<void>;
  discardCursorPrepare(input: { cwd: string; model?: string }): Promise<void>;
  warmCursorAuth(input: { cwd: string; model?: string }): Promise<void>;
  /**
   * Antigravity warm state is in-memory in the process that claims it, so
   * external mode runs warm/close inside the resident runtime.
   */
  warmAgy?(input: { cwd: string }): Promise<void>;
  closeAgyWarm?(): Promise<void>;
  queueMessage(
    input: QueueRuntimeMessageRequest,
  ): Promise<RuntimeQueueMessageResponse>;
  abortProcess(processId: string): Promise<{ aborted: boolean }>;
  interruptProcess(
    processId: string,
  ): Promise<{ success: boolean; supported: boolean }>;

  getQueueStatus(): Promise<RuntimeQueueStatus>;
  getQueuePosition(queueId: string): Promise<number | undefined>;
  cancelQueuedRequest(queueId: string): Promise<{ cancelled: boolean }>;

  getPendingInputRequest(sessionId: string): Promise<InputRequest | null>;
  respondToInput(
    input: RuntimeInputResponseRequest,
  ): Promise<{ accepted: boolean }>;
  setPermissionMode(input: RuntimePermissionModeRequest): Promise<{
    ok: boolean;
    permissionMode?: PermissionMode;
    modeVersion?: number;
  }>;
  executeCodexControl(
    input: RuntimeCodexControlRequest,
  ): Promise<CodexNativeControlResult>;
  setHold(input: RuntimeHoldProcessRequest): Promise<{
    ok: boolean;
    isHeld?: boolean;
    holdSince?: string | null;
    state?: string;
  }>;
  deferMessage(
    sessionId: string,
    message: UserMessage,
  ): Promise<{ queued: boolean }>;
  cancelDeferredMessage(
    sessionId: string,
    tempId: string,
  ): Promise<{ cancelled: boolean }>;

  getSupportedModels(processId: string): Promise<ModelInfo[] | null>;
  getSupportedCommands(processId: string): Promise<SlashCommand[] | null>;
  setModel(processId: string, model?: string): Promise<{ success: boolean }>;
  /** Trigger a provider-native context compaction for the process' session. */
  compact(
    processId: string,
    options?: CompactOptions,
  ): Promise<{ success: boolean }>;
  /** Change the provider-native reasoning effort mid-session. */
  setReasoningEffort(
    processId: string,
    effort: string,
  ): Promise<{ success: boolean }>;
  /** Read the provider-native session goal (null when unsupported). */
  getGoal(
    processId: string,
  ): Promise<import("@yep-anywhere/shared").ProviderGoalState | null>;
  /** Run a provider-native goal lifecycle action (null when unsupported). */
  goalAction(
    processId: string,
    action: import("@yep-anywhere/shared").ProviderGoalAction,
    objective?: string,
  ): Promise<import("@yep-anywhere/shared").ProviderGoalState | null>;
  getContextUsage(sessionId: string): Promise<ContextStatusSdkPayload | null>;
  probeInitializationResult(sessionId: string): Promise<{
    models: Array<{ id: string; contextWindow?: number }>;
  } | null>;

  subscribeSession(
    sessionId: string,
    emit: RuntimeSessionEventEmitter,
    options?: RuntimeSessionSubscriptionOptions,
  ): Promise<RuntimeSessionSubscription | null>;
  subscribeActivity(
    listener: RuntimeActivityEventListener,
    options?: Pick<RuntimeSessionSubscriptionOptions, "onError">,
  ): Promise<RuntimeSessionSubscription | null>;
  replay(options: RuntimeReplayOptions): Promise<RuntimeEventRecord[]>;
}
