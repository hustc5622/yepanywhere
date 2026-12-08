import type {
  AgentActivity,
  BackgroundWorkItem,
  CodexAsyncMessage,
  CodexBranchState,
  ContextCompactEvent,
  ContextCumulativeUsage,
  ContextUsage,
  EffortLevel,
  InputRequest,
  PendingInputType,
  PermissionRules,
  ProviderName,
  SessionBranchState,
  SessionCreatedBy,
  SessionLastTurnStatus,
  SessionOriginChannel,
  SessionQuestion,
  SessionRetryStatus,
  SessionRuntime,
  StoredUpload,
  ThinkingConfig,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { PermissionMode, SDKMessage } from "../sdk/types.js";

// Constants
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_IDLE_PREEMPT_THRESHOLD_MS = 10 * 1000; // 10 seconds - workers idle longer than this can be preempted
/**
 * Resident provider processes (Codex app-server, Claude CLI, Pi RPC, ...)
 * stay owned while they are alive. Once a session has been idle this long its
 * provider process is released; the next message resumes it cold.
 * 0 disables the cap.
 */
export const DEFAULT_RESIDENT_IDLE_TTL_MS = 60 * 60 * 1000; // 60 minutes

// Re-export path utilities for backward compatibility
// See packages/server/src/projects/paths.ts for full documentation on encoding schemes
export { decodeProjectId, encodeProjectId } from "../projects/paths.js";

// Re-export shared types used by server
export type {
  AgentActivity,
  ContextUsage,
  InputRequest,
  PendingInputType,
  SessionLastTurnStatus,
  SessionRetryStatus,
} from "@yep-anywhere/shared";

// Project discovery
export interface Project {
  id: UrlProjectId; // base64url encoded path
  path: string; // absolute path
  name: string; // directory name
  sessionCount: number;
  sessionDir: string; // path to session directory (e.g., ~/.claude/projects/hostname/-encoded-path/)
  mergedSessionDirs?: string[]; // additional session dirs from cross-machine duplicates
  hasCodexSessions?: boolean; // whether this project also has Codex sessions
  hasGeminiSessions?: boolean; // whether this project also has Gemini sessions
  hasPiSessions?: boolean; // whether this project also has Pi sessions
  hasCursorSessions?: boolean; // whether this project also has Cursor ACP sessions
  hasMcodeSessions?: boolean; // whether this project also has MiniMax Code sessions
  hasAgySessions?: boolean; // whether this project also has Antigravity CLI sessions
  hasDshSessions?: boolean; // whether this project also has read-only DeepSeek Harness sessions
  activeOwnedCount: number; // sessions owned by this server
  activeExternalCount: number; // sessions controlled by external processes
  lastActivity: string | null; // ISO timestamp of most recent session update
  provider: ProviderName; // which provider's sessions are in this project
  /** Project lives under a configured remote executor's shared projects root. */
  isRemoteProject?: boolean;
}

// Session ownership - who controls the session
export type SessionOwnership =
  | { owner: "none" } // no active process
  | {
      owner: "self";
      processId: string;
      permissionMode?: PermissionMode;
      modeVersion?: number;
    } // we control it
  | { owner: "external" }; // another process owns it

/**
 * Session sandbox policy from Codex turn_context.
 */
export interface SessionSandboxPolicy {
  type: string;
  networkAccess?: boolean;
  excludeTmpdirEnvVar?: boolean;
  excludeSlashTmp?: boolean;
}

// Session metadata (light, for lists)
export interface SessionSummary {
  id: string;
  projectId: UrlProjectId;
  title: string | null; // first 120 chars of first user message (truncated with ...)
  fullTitle: string | null; // complete first user message (for hover tooltip)
  createdAt: string; // ISO timestamp
  updatedAt: string;
  messageCount: number;
  userQuestions?: SessionQuestion[];
  /** Whether userQuestions covers the complete provider history. */
  userQuestionCoverage?: "complete" | "partial";
  ownership: SessionOwnership;
  // Notification fields (added by enrichSessionsWithNotifications)
  /** Type of pending input if session needs user action */
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  runtime?: SessionRuntime;
  /** When the session was last viewed (if tracked) */
  lastSeenAt?: string;
  /** Whether session has new content since last viewed */
  hasUnread?: boolean;
  // Metadata fields (added from SessionMetadataService)
  /** Custom title that overrides auto-generated title */
  customTitle?: string;
  /** AI-generated title that overrides auto title but not custom title */
  aiTitle?: string;
  /** Whether the session is archived (hidden from default list) */
  isArchived?: boolean;
  /** Whether the session is pinned (legacy field name) */
  isStarred?: boolean;
  /** Whether the session is pinned in the native provider app (e.g. Cursor App), distinct from Yep's own pin */
  isProviderPinned?: boolean;
  /** Context usage from the last assistant message */
  contextUsage?: ContextUsage;
  /** Cumulative input/output/cache token spend across the whole session.
   *  Computed by walking every assistant message's `usage` block — answers
   *  "how much has this session cost in total" rather than "how full is
   *  the context window right now". */
  cumulativeUsage?: ContextCumulativeUsage;
  /** Number of context compactions recorded in the active session history. */
  compactCount?: number;
  /** Best-effort details for each recorded context compaction. */
  compactEvents?: ContextCompactEvent[];
  /** AI provider used for this session */
  provider: ProviderName;
  /**
   * For provider-native subagent sessions, the id of the session that spawned
   * this one. Populated on the
   * session detail but not on list summaries — subagent children are excluded
   * from session lists and surfaced inline under their parent instead.
   */
  parentSessionId?: string;
  /**
   * Source session for a provider-native edit fork. Codex persists this as
   * `forked_from_id`; other providers may use Yep metadata.
   */
  forkParentSessionId?: string;
  /** Native branch members collapsed into this conversation in lists. */
  forkFamilySessionIds?: string[];
  /** Model used for this session (extracted from JSONL, e.g. "claude-opus-4-5-20251101") */
  model?: string;
  /** Provider-specific reasoning effort (e.g. Claude "max", Codex "xhigh") */
  reasoningEffort?: string;
  /** Codex model source (Codex `model_provider`) for this session, when known. */
  codexModelProvider?: string;
  /** Provider-specific service tier / speed label (e.g. "fast") */
  serviceTier?: string;
  /** Launcher identifier from session metadata (e.g. "Codex Desktop", "yep-anywhere") */
  originator?: string;
  /** Explicit creation owner recorded by Yep metadata. */
  createdBy?: SessionCreatedBy;
  /** Non-identifying inbound channel recorded by Yep metadata. */
  originChannel?: SessionOriginChannel;
  /** CLI version from session metadata (e.g. "0.101.0") */
  cliVersion?: string;
  /** Session source from session metadata (e.g. "vscode", "exec") */
  source?: string;
  /** Approval policy from turn_context (e.g. "never", "on-request") */
  approvalPolicy?: string;
  /** Sandbox policy from turn_context */
  sandboxPolicy?: SessionSandboxPolicy;
  /** Provider-agnostic branch state for sessions with editable DAG/rollback history. */
  branchState?: SessionBranchState;
  /** Codex-only branch state derived from thread_rolled_back markers. */
  codexBranchState?: CodexBranchState;
  /**
   * True when the active branch has messages but no trailing `result` message,
   * indicating the last turn was interrupted (e.g. by a server restart) and the
   * session can be resumed. Only meaningful when ownership is "none" and the
   * session is not externally active.
   */
  interrupted?: boolean;
  /** Terminal status of the most recent turn (bridge-reported). */
  lastTurnStatus?: SessionLastTurnStatus;
  /** Most recent provider error message, if the last turn failed. */
  lastErrorMessage?: string;
  /** Present while the provider is retrying a failed request. */
  retryStatus?: SessionRetryStatus;
}

/**
 * Content block in messages - loosely typed to preserve all fields.
 * This is the server's internal representation for JSONL parsing.
 */
export interface ContentBlock {
  type: string;
  // text block
  text?: string;
  // thinking block
  thinking?: string;
  signature?: string;
  // tool_use block
  id?: string;
  name?: string;
  input?: unknown;
  // tool_result block
  tool_use_id?: string;
  content?: string;
  is_error?: boolean;
  // Allow any additional fields
  [key: string]: unknown;
}

/**
 * Message representation - loosely typed to preserve all JSONL fields.
 *
 * We pass through all fields from JSONL without stripping.
 * This preserves debugging info, DAG structure, and metadata.
 *
 * Note: Use `uuid` for message identification. The `message.content` nested
 * field contains the actual content. Use `type` for discrimination (user/assistant).
 */
export interface Message {
  codexAsyncMessage?: CodexAsyncMessage;
  type: string;
  uuid?: string;
  timestamp?: string;
  // DAG structure
  parentUuid?: string | null;
  // Nested message structure from SDK
  message?: {
    content?: string | ContentBlock[];
    role?: string;
    [key: string]: unknown;
  };
  // Tool use related
  toolUse?: {
    id: string;
    name: string;
    input: unknown;
  };
  toolUseResult?: unknown;
  // Computed fields (added by SessionReader)
  orphanedToolUseIds?: string[];
  // Context-window usage snapshot for the request associated with this message
  contextBefore?: ContextUsage;
  // Allow any additional fields from JSONL
  [key: string]: unknown;
}

// Full session with messages
export interface Session extends SessionSummary {
  messages: Message[];
}

// Process state machine
export type ProcessState =
  | { type: "in-turn" }
  | { type: "idle"; since: Date }
  | { type: "waiting-input"; request: InputRequest }
  | { type: "hold"; since: Date }
  | { type: "terminated"; reason: string; error?: Error };

// Process info (for API responses)
/** How a turn ended, as the owning process observed its closing `result`. */
export interface ProcessTurnOutcome {
  status: "completed" | "interrupted" | "failed";
  /** Epoch ms when the result arrived. */
  endedAt: number;
}

export interface ProcessInfo {
  id: string;
  sessionId: string;
  projectId: UrlProjectId;
  projectPath: string;
  projectName: string; // path.basename(projectPath)
  sessionTitle: string | null; // from session data
  state: AgentActivity;
  startedAt: string;
  queueDepth: number;
  idleSince?: string; // ISO timestamp when entered idle
  holdSince?: string; // ISO timestamp when entered hold
  terminationReason?: string; // why it terminated
  terminatedAt?: string; // when it terminated (ISO timestamp)
  provider: ProviderName; // which provider is running this process
  /** Thinking configuration (undefined = thinking disabled) */
  thinking?: ThinkingConfig;
  /** Effort level for response quality (undefined = SDK default) */
  effort?: EffortLevel;
  /** Model used for this session (e.g., "claude-opus-4-5-20251101") */
  model?: string;
  /** Provider-specific reasoning effort (e.g. Claude "max", Codex "xhigh") */
  reasoningEffort?: string;
  /** Exact reasoning effort requested when this process was started. */
  requestedReasoningEffort?: string;
  /** Provider-specific service tier / speed label (e.g. "fast") */
  serviceTier?: string;
  /** Present while the provider is retrying a failed request. */
  retryStatus?: SessionRetryStatus;
  /** Context window usage from the last assistant message */
  contextUsage?: ContextUsage;
  /** SSH host for remote execution (undefined = local) */
  executor?: string;
  /** OS PID of the spawned agent child process */
  pid?: number;
  /**
   * Idle, but the provider still holds background work (an agy background
   * command or timer) that will start a turn on its own.
   */
  hasPendingBackgroundWork?: boolean;
  /** Structured details for active background work items, when available. */
  backgroundWork?: BackgroundWorkItem[];
  /** Outcome of the most recent turn, cleared when the next turn starts. */
  lastTurnOutcome?: ProcessTurnOutcome;
}

// Process events for subscribers
export type ProcessEvent =
  | { type: "message"; message: SDKMessage }
  | { type: "state-change"; state: ProcessState }
  | { type: "mode-change"; mode: PermissionMode; version: number }
  | { type: "session-id-changed"; oldSessionId: string; newSessionId: string }
  | { type: "error"; error: Error }
  | { type: "complete" }
  | { type: "terminated"; reason: string; error?: Error }
  | { type: "retry-status"; retryStatus?: SessionRetryStatus }
  | { type: "background-work-change" }
  | {
      type: "deferred-queue";
      messages: {
        tempId?: string;
        content: string;
        timestamp: string;
        attachments?: StoredUpload[];
        blocked?: boolean;
      }[];
    };

// Process options
export interface ProcessOptions {
  projectPath: string;
  projectId: UrlProjectId;
  sessionId: string;
  idleTimeoutMs?: number; // default 5 minutes
  permissionMode?: PermissionMode;
  provider: ProviderName; // which provider is running this process
  /** Thinking configuration (undefined = thinking disabled) */
  thinking?: ThinkingConfig;
  /** Effort level for response quality (undefined = SDK default) */
  effort?: EffortLevel;
  /** Model used for this session (e.g., "claude-opus-4-5-20251101") */
  model?: string;
  /** Exact provider reasoning effort requested for this process. */
  reasoningEffort?: string;
  /** SSH host for remote execution (undefined = local) */
  executor?: string;
  /** Permission rules for tool filtering (deny/allow patterns) */
  permissions?: PermissionRules;
  /** OS PID of the spawned agent child process, or getter for deferred resolution */
  pid?: number | (() => number | undefined);
}
