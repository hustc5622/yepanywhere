import type {
  AgentCommandListing,
  AgySwarmSnapshotResponse,
  ProjectGitFetchResponse,
  SessionDisplayGroupPage,
  SessionDisplayProcessPage,
  SessionDisplaySnapshot,
  SessionDisplayToolDetail,
  SessionDisplayToolOutput,
  SessionShareExpiry,
  SessionShareRecord,
} from "@yep-anywhere/shared";
import type {
  AgentActivity,
  AgentMapping,
  BrowserProfilesResponse,
  CodexMcpMode,
  CodexServiceTier,
  ConnectionsResponse,
  ContextCompactEvent,
  ContextCumulativeUsage,
  ContextStatusResponse,
  ContextUsage,
  EnrichedRecentEntry,
  FileContentResponse,
  FileLocateResponse,
  FilePreviewResponse,
  GitStatusInfo,
  HarnessId,
  HarnessUpdateInfo,
  HarnessUpdateJob,
  LlmGatewaySessionConfig,
  NewSessionDefaults,
  PendingInputType,
  ProviderGoalAction,
  ProviderGoalState,
  ProviderInfo,
  ProviderName,
  RemoteExecutorConfig,
  ReportCommentAnchor,
  ReportCommentMutationResponse,
  ReportDocumentResponse,
  ReportImageUploadResponse,
  ReportUploadResponse,
  ReportsListResponse,
  SessionCreatedBy,
  SessionDisplayPage,
  SessionFileActivityIndex,
  SessionFileDiff,
  SessionKind,
  SessionLastTurnStatus,
  SessionLocateResponse,
  SessionQuestion,
  SessionQuestionPage,
  SessionRetryStatus,
  SessionRuntime,
  SessionSavedFileContent,
  SessionSourceFileResponse,
  SessionThinkingDetail,
  SessionToolGroupDetailPage,
  SlashCommand,
  ThinkingOption,
  UploadCatalogEntry,
  UploadListResponse,
  UploadSessionListResponse,
  UploadSource,
  UploadedFile,
  UserQuestionAnswers,
} from "@yep-anywhere/shared";
import { authEvents } from "../lib/authEvents";
import { type FileRef, filePreviewApiPath } from "../lib/fileRef";
import type {
  AgentSession,
  InputRequest,
  Message,
  PermissionMode,
  Project,
  Session,
  SessionStatus,
  SessionSummary,
} from "../types";

/** Pagination metadata for compact-boundary-based session loading */
export interface PaginationInfo {
  hasOlderMessages: boolean;
  hasNewerMessages?: boolean;
  totalMessageCount: number;
  returnedMessageCount: number;
  truncatedBeforeMessageId?: string;
  truncatedAfterMessageId?: string;
  totalCompactions: number;
  targetMessageId?: string;
  targetMessageFound?: boolean;
  rolloutRevision?: string;
}

export interface CodexCanonicalViewInfo {
  source: string;
  sourceKind: "provider" | "legacy-bridge-full" | "custom" | "rollout";
  fallback: "rollout";
  fallbackReason?: string;
}

export interface ResumeSessionStartedResponse {
  sessionId: string;
  processId: string;
  permissionMode: PermissionMode;
  modeVersion: number;
  reasoningEffort?: string;
}

export interface ResumeSessionQueuedResponse {
  queued: true;
  queueId: string;
  position: number;
}

export type ResumeSessionResponse =
  | ResumeSessionStartedResponse
  | ResumeSessionQueuedResponse;

export type StartSessionResponse = ResumeSessionResponse;
export type CreateSessionResponse = ResumeSessionResponse;

export interface ResumedCodexControlResponse
  extends ResumeSessionStartedResponse {
  control: string;
  data: unknown;
}

export function isQueuedResumeSessionResponse(
  response: ResumeSessionResponse,
): response is ResumeSessionQueuedResponse {
  return "queued" in response && response.queued === true;
}

/**
 * An item in the inbox representing a session that may need attention.
 */
export interface InboxItem {
  sessionId: string;
  projectId: string;
  projectName: string;
  sessionTitle: string | null;
  updatedAt: string;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  runtime?: SessionRuntime;
  hasUnread?: boolean;
  createdBy?: SessionCreatedBy;
  originator?: string;
  source?: string;
}

/**
 * Inbox response with sessions categorized into priority tiers.
 */
export interface InboxResponse {
  /** Available on servers with APK node notification counts. */
  finishedUnreadCount?: number;
  badgeCount: number;
  badgeSessionIds: string[];
  needsAttention: InboxItem[];
  active: InboxItem[];
  recentActivity: InboxItem[];
  unread8h: InboxItem[];
  unread24h: InboxItem[];
}

/**
 * An item in the global sessions list.
 */
export interface GlobalSessionItem {
  forkParentSessionId?: string;
  forkFamilySessionIds?: string[];
  id: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  userQuestions?: SessionQuestion[];
  provider: ProviderName;
  projectId: string;
  projectName: string;
  ownership: SessionStatus;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  runtime?: SessionRuntime;
  hasUnread?: boolean;
  customTitle?: string;
  aiTitle?: string;
  isArchived?: boolean;
  isStarred?: boolean;
  /**
   * Pinned in the provider's own app (currently Cursor App). Read-only and
   * separate from Yep's pin (`isStarred`).
   */
  isProviderPinned?: boolean;
  /** SSH host alias for remote execution (undefined = local) */
  executor?: string;
  /** Explicit creation owner recorded by Yep metadata. */
  createdBy?: SessionCreatedBy;
  /** Launcher identifier from session metadata (e.g. "Codex Desktop", "yep-anywhere") */
  originator?: string;
  /** Session source from provider metadata (e.g. "appServer", "exec") */
  source?: string;
  /** Cached context window usage if the server has it. */
  contextUsage?: ContextUsage;
  /** Cumulative token spend across the whole session, when available. */
  cumulativeUsage?: ContextCumulativeUsage;
  /** Number of context compactions recorded in the active session history. */
  compactCount?: number;
  /** Best-effort details for each recorded context compaction. */
  compactEvents?: ContextCompactEvent[];
  /** Model name from the session summary (e.g. "opus", "gpt-5.5"). */
  model?: string;
  /** Provider-specific reasoning effort (e.g. Claude "max", Codex "xhigh"). */
  reasoningEffort?: string;
  /** Provider-specific service tier / speed label (e.g. "fast"). */
  serviceTier?: string;
  /**
   * True when the session's last turn was interrupted (e.g. by a server
   * restart) and it can be resumed. Only set for owner==="none" sessions.
   */
  interrupted?: boolean;
  /** Terminal status of the most recent turn (bridge-reported). */
  lastTurnStatus?: SessionLastTurnStatus;
  /** Most recent provider error message, if the last turn failed. */
  lastErrorMessage?: string;
  /** Present while the provider is retrying a failed request. */
  retryStatus?: SessionRetryStatus;
}

/** Stats about all sessions (computed during full scan on server) */
export interface GlobalSessionStats {
  totalCount: number;
  unreadCount: number;
  starredCount: number;
  /** Sessions pinned in the provider's own app (e.g. Cursor App). */
  providerPinnedCount?: number;
  archivedCount: number;
  /** Counts per provider (non-archived only) */
  providerCounts: Partial<Record<ProviderName, number>>;
  /** Counts per executor host (non-archived only, "local" key for sessions without executor) */
  executorCounts: Record<string, number>;
}

/** Minimal project info for filter dropdowns */
export interface ProjectOption {
  id: string;
  name: string;
}

export interface ProjectDirectoryEntry {
  name: string;
  path: string;
  hidden: boolean;
}

export interface ProjectDirectoryBrowseResponse {
  /** Absolute directory whose children are being listed. */
  path: string;
  /** Absolute parent directory, or null at the filesystem root. */
  parent: string | null;
  /** Absolute home directory for the server process. */
  home: string;
  directories: ProjectDirectoryEntry[];
  /** Whether the requested input was itself an existing directory. */
  exact: boolean;
  /** Whether more matching directories exist beyond this response. */
  truncated: boolean;
}

export interface ProjectBrowseEntry {
  name: string;
  path: string;
  type: "dir" | "file";
  size?: number;
  isText?: boolean;
}

export interface ProjectBrowseResponse {
  path: string;
  parent: string | null;
  entries: ProjectBrowseEntry[];
}

/**
 * Response from the global sessions API.
 */
export interface GlobalSessionsResponse {
  sessions: GlobalSessionItem[];
  hasMore: boolean;
  /** Cursor for the next ordinary recency page, before coverage extras. */
  nextCursor?: string;
  /** Global stats computed from all sessions (not just paginated results) */
  stats: GlobalSessionStats;
  /** All projects for filter dropdown */
  projects: ProjectOption[];
}

/** A single snippet match within a session message (for content search). */
export interface SearchMatch {
  messageId: string;
  role: string;
  /** Snippet of surrounding context containing the match. */
  snippet: string;
  /** Char offset of the match start within the snippet (for highlight). */
  matchStart: number;
  /** Char length of the matched substring. */
  matchLength: number;
  /** Occurrences of the query within this message (older servers omit it). */
  occurrenceCount?: number;
}

/** One session's grouped search results. */
export interface SearchResultSession {
  sessionId: string;
  projectId: string;
  projectName: string;
  provider: ProviderName;
  title: string;
  customTitle?: string;
  aiTitle?: string;
  updatedAt: string;
  matchCount: number;
  matches: SearchMatch[];
}

/** Result ordering for content search. */
export type SearchSort = "recent" | "relevance";

export interface SearchResponse {
  query: string;
  /** Ordering actually applied by the server. */
  sort: SearchSort;
  results: SearchResultSession[];
  totalSessions: number;
  totalMatches: number;
  searchDurationMs: number;
}

export type ArchiveProvider = "claude" | "codex" | "pi" | "cursor";
export type ArchiveReason = "manual" | "auto";

export interface ArchivedFileRecord {
  directory?: boolean;
  kind: "session" | "agent-session" | "agent-meta";
  originalPath: string;
  archivePath: string;
  size: number;
  mtimeMs: number;
}

export interface ArchivedSessionRecord {
  sessionId: string;
  provider: ArchiveProvider;
  projectId: string;
  projectPath: string;
  title?: string | null;
  fullTitle?: string | null;
  createdAt?: string;
  updatedAt?: string;
  messageCount?: number;
  archivedAt: string;
  reason: ArchiveReason;
  files: ArchivedFileRecord[];
}

export interface ArchiveSessionsResponse {
  archiveDir: string;
  sessions: ArchivedSessionRecord[];
}

export interface ArchiveSessionResponse {
  session: ArchivedSessionRecord;
}

export interface SessionMetadataUpdateResponse {
  updated: boolean;
  archive?: {
    physical: boolean;
    action: "archive" | "restore" | "already_archived";
    record?: ArchivedSessionRecord;
  };
}

export interface GenerateSessionTitleResponse {
  title: string;
}

export interface ApiError extends Error {
  status: number;
  /** Lockout bucket that rejected the login/pairing attempt. */
  tier?: "soft" | "hard" | "global";
  /** Seconds until a 429 lockout expires. */
  retryAfterSec?: number;
  /** Full length of the lockout rule that applied, in seconds. */
  lockoutSec?: number;
  /** Failed attempts still allowed before the next lockout (401 responses). */
  attemptsRemaining?: number;
  /** Lockout length the next failure would trigger, in seconds. */
  nextLockoutSec?: number;
  /** Tier the next failure would trigger. */
  nextTier?: "soft" | "hard";
  code?: string;
  absolutePath?: string;
  path?: string;
  details?: unknown;
  runtime?: SessionRuntime;
  setupRequired?: boolean;
}

export interface SessionOptions {
  mode?: PermissionMode;
  /** Model ID (e.g., "sonnet", "opus", "qwen2.5-coder:0.5b") */
  model?: string;
  thinking?: ThinkingOption;
  /** Exact provider reasoning effort / gateway model variant. */
  reasoningEffort?: string;
  /** Initial Codex service tier; omitted preserves the provider default. */
  serviceTier?: CodexServiceTier;
  provider?: ProviderName;
  codexMcpMode?: CodexMcpMode;
  /** Codex model source (Codex `model_provider`), e.g. "openai"/"deepseek". */
  codexModelProvider?: string;
  /** Codex account id (isolated `CODEX_HOME`); omitted uses the machine login. */
  codexAccountId?: string;
  /** Gateway API key id this session runs on; omitted uses the env key. */
  llmGatewayKeyId?: string;
  /** Managed LLM gateway provider/model configuration. */
  llmGatewayConfig?: LlmGatewaySessionConfig;
  /** SSH host alias for remote execution (undefined = local) */
  executor?: string;
  /** Ephemeral provider-native input. Never persist this in message drafts. */
  codexInputs?: CodexStructuredUserInput[];
  /**
   * `model` comes from the composer's model picker. Lets the server move a
   * Codex session to another model source and switches a running process.
   */
  modelSwitch?: boolean;
  /** `reasoningEffort` comes from the composer's model picker. */
  effortSwitch?: boolean;
}

export type CodexStructuredUserInput =
  | { type: "skill"; name: string; path: string }
  | { type: "mention"; name: string; path: string };

export type { UploadedFile } from "@yep-anywhere/shared";

export interface UploadListParams {
  projectId?: string;
  source?: UploadSource;
  q?: string;
  limit?: number;
  cursor?: string | null;
}

function uploadListQuery(
  params: UploadListParams & { sessionId?: string },
): string {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      query.set(key, String(value));
    }
  }
  return query.toString();
}

import { API_BASE } from "../lib/apiPath";
import {
  authSessionHeaders,
  setAuthSessionToken,
  shouldUseTokenTransport,
} from "../lib/authSessionToken";

/**
 * Desktop auth token read from URL query parameter (?desktop_token=...).
 * When present, sent as X-Desktop-Token header on every API request.
 * The Tauri desktop app passes this token to authenticate the iframe
 * without cookies or sessions — the token is valid for the server's lifetime.
 */
let desktopAuthToken: string | null = null;
if (typeof window !== "undefined") {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("desktop_token");
  if (token) {
    desktopAuthToken = token;
    // Strip token from URL to keep it out of history/bookmarks
    params.delete("desktop_token");
    const cleanUrl = params.toString()
      ? `${window.location.pathname}?${params.toString()}${window.location.hash}`
      : `${window.location.pathname}${window.location.hash}`;
    window.history.replaceState({}, "", cleanUrl);
  }
}

/** Get the desktop auth token (if running inside Tauri iframe). */
export function getDesktopAuthToken(): string | null {
  return desktopAuthToken;
}

export interface AuthStatus {
  /** Whether auth is enabled in settings */
  enabled: boolean;
  /** Whether user has a valid session (or auth is disabled) */
  authenticated: boolean;
  /** Whether initial account setup is needed */
  setupRequired: boolean;
  /** Whether auth is bypassed by --auth-disable flag (for recovery) */
  disabledByEnv: boolean;
  /** Path to auth.json file (only returned when authenticated or auth is off) */
  authFilePath?: string;
  /** Whether the server has a desktop auth token (Tauri app) */
  hasDesktopToken: boolean;
  /** Whether unauthenticated localhost access is allowed */
  localhostOpen: boolean;
  /** Whether one-time QR/link device pairing is supported */
  pairingSupported?: boolean;
  /** Whether the request arrived over HTTPS */
  isSecureTransport?: boolean;
}

export interface AuthSessionInfo {
  id: string;
  createdAt: string;
  lastActiveAt: string;
  expiresAt: string;
  maxExpiresAt: string;
  userAgent?: string;
  deviceLabel?: string;
  authMethod: "password" | "pairing";
  isCurrent: boolean;
}

export interface PairingTokenResponse {
  token: string;
  expiresAt: string;
  ttlSeconds: number;
  loginPath: string;
}

export interface CodexUsageWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface CodexUsageBucket {
  id: string;
  name: string | null;
  primary: CodexUsageWindow | null;
  secondary: CodexUsageWindow | null;
  planType: string | null;
}

export interface CodexUsageResetCredit {
  id: string;
  status: string;
  resetType: string;
  expiresAt?: number | null;
  title: string | null;
  description: string | null;
}

export interface CodexUsageResponse {
  usage: {
    primary: CodexUsageWindow | null;
    secondary: CodexUsageWindow | null;
    planType: string | null;
    resetCredits: {
      availableCount: number;
      credits?: CodexUsageResetCredit[] | null;
    } | null;
    additionalBuckets: CodexUsageBucket[];
    updatedAt: string;
  } | null;
  error: string | null;
}

/** Claude usage is normalized server-side to the same window/bucket shape. */
export type ClaudeUsageResponse = CodexUsageResponse;

export type CodexLoginMode = "browser" | "deviceCode";
export type CodexLoginStatus =
  | "pending"
  | "completed"
  | "failed"
  | "canceled"
  | "none";

export interface CodexLoginState {
  mode: CodexLoginMode;
  status: CodexLoginStatus;
  authUrl: string | null;
  verificationUrl: string | null;
  userCode: string | null;
  error: string | null;
  startedAt: string;
}

export interface CodexAccountEntry {
  id: string;
  label: string | null;
  codexHome: string;
  isDefault: boolean;
  isActive: boolean;
  account: {
    type: string;
    email: string | null;
    planType: string | null;
  } | null;
  usage: CodexUsageResponse["usage"];
  error: string | null;
  login: CodexLoginState | null;
}

export interface CodexAccountsResponse {
  accounts: CodexAccountEntry[];
  error: string | null;
}

/** Probe result for one gateway key. */
export interface LlmGatewayKeyStatus {
  ok: boolean;
  checkedAt: string;
  latencyMs: number | null;
  modelCount: number | null;
  models: string[];
  balanceUsd: number | null;
  limitUsd: number | null;
  usedUsd: number | null;
  /** The gateway reports no real quota (unlimited token). */
  unlimited: boolean;
  error: string | null;
}

export interface LlmGatewayKeyEntry {
  id: string;
  channelId: string;
  label: string | null;
  /** Masked credential; the full key never leaves the server. */
  preview: string;
  isEnvKey: boolean;
  createdAt: string;
  status: LlmGatewayKeyStatus | null;
}

export interface LlmGatewayChannelEntry {
  id: string;
  label: string;
  apiBase: string;
  isDefault: boolean;
  keys: LlmGatewayKeyEntry[];
}

export interface LlmGatewayKeysResponse {
  channels: LlmGatewayChannelEntry[];
  error: string | null;
}

export async function fetchJSON<T>(
  path: string,
  options?: RequestInit,
): Promise<T> {
  return (await fetchResponse(path, options)).json();
}

/** Authenticated fetch shared by JSON endpoints and incremental response readers. */
export async function fetchResponse(
  path: string,
  options?: RequestInit,
): Promise<Response> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Yep-Anywhere": "true",
  };
  if (desktopAuthToken) {
    headers["X-Desktop-Token"] = desktopAuthToken;
  }
  Object.assign(headers, authSessionHeaders());

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    credentials: "include",
    headers: {
      ...headers,
      ...options?.headers,
    },
  });

  if (!res.ok) {
    // Signal login required for 401 errors (but not for auth endpoints themselves)
    if (res.status === 401 && !path.startsWith("/auth/")) {
      console.log("[API] 401 response, signaling login required");
      authEvents.signalLoginRequired();
    }

    // Try to parse error message from response body
    let errorMessage = `API error: ${res.status} ${res.statusText}`;
    let errorBody:
      | {
          error?: unknown;
          message?: unknown;
          code?: unknown;
          absolutePath?: unknown;
          path?: unknown;
          details?: unknown;
          runtime?: unknown;
          tier?: unknown;
          retryAfterSec?: unknown;
          lockoutSec?: unknown;
          attemptsRemaining?: unknown;
          nextLockoutSec?: unknown;
          nextTier?: unknown;
        }
      | undefined;
    try {
      errorBody = await res.json();
      if (typeof errorBody?.error === "string") {
        errorMessage = errorBody.error;
      } else if (typeof errorBody?.message === "string") {
        errorMessage = errorBody.message;
      }
    } catch {
      // Response body wasn't JSON, use default message
    }

    // Include setup required info in error for auth handling
    const setupRequired = res.headers.get("X-Setup-Required") === "true";
    const error = new Error(errorMessage) as ApiError;
    error.status = res.status;
    if (typeof errorBody?.code === "string") error.code = errorBody.code;
    if (typeof errorBody?.absolutePath === "string") {
      error.absolutePath = errorBody.absolutePath;
    }
    if (typeof errorBody?.path === "string") error.path = errorBody.path;
    if (errorBody?.details !== undefined) error.details = errorBody.details;
    if (errorBody?.runtime !== undefined) {
      error.runtime = errorBody.runtime as SessionRuntime;
    }
    if (
      errorBody?.tier === "soft" ||
      errorBody?.tier === "hard" ||
      errorBody?.tier === "global"
    ) {
      error.tier = errorBody.tier;
    }
    if (errorBody?.nextTier === "soft" || errorBody?.nextTier === "hard") {
      error.nextTier = errorBody.nextTier;
    }
    if (typeof errorBody?.retryAfterSec === "number") {
      error.retryAfterSec = errorBody.retryAfterSec;
    }
    if (typeof errorBody?.lockoutSec === "number") {
      error.lockoutSec = errorBody.lockoutSec;
    }
    if (typeof errorBody?.attemptsRemaining === "number") {
      error.attemptsRemaining = errorBody.attemptsRemaining;
    }
    if (typeof errorBody?.nextLockoutSec === "number") {
      error.nextLockoutSec = errorBody.nextLockoutSec;
    }
    if (setupRequired) error.setupRequired = true;
    throw error;
  }

  return res;
}

// Re-export upload functions
export {
  buildUploadUrl,
  fileToChunks,
  UploadError,
  uploadChunks,
  uploadFile,
  type UploadOptions,
} from "./upload";

export interface VersionInfo {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  /** Build metadata for the server process currently handling requests. */
  build?: {
    version: string;
    buildId: string;
    gitCommit?: string | null;
    gitDescribe?: string | null;
    gitDirty?: boolean;
    builtAt: string;
    source: "bundle" | "dev";
  };
  /** Session resume protocol version supported by server (undefined on older servers). */
  resumeProtocolVersion?: number;
  /** Feature capabilities supported by the server. Undefined on older servers. */
  capabilities?: string[];
}

export interface ServerInfo {
  /** The host/interface the server is bound to (e.g., "127.0.0.1" or "0.0.0.0") */
  host: string;
  /** The port the server is listening on */
  port: number;
  /** Whether the server is bound to all interfaces (0.0.0.0) */
  boundToAllInterfaces: boolean;
  /** Whether the server is localhost-only */
  localhostOnly: boolean;
}

export interface NetworkInterface {
  /** Interface name (e.g., "eth0", "wlan0") */
  name: string;
  /** IP address */
  address: string;
  /** IPv4 or IPv6 */
  family: "IPv4" | "IPv6";
  /** Whether this is a loopback/internal interface */
  internal: boolean;
  /** Human-readable display name */
  displayName: string;
}

export interface NetworkBindingState {
  localhost: { port: number; overriddenByCli: boolean };
  network: {
    enabled: boolean;
    host: string | null;
    port: number | null;
    overriddenByCli: boolean;
  };
  interfaces: NetworkInterface[];
}

export interface UpdateBindingRequest {
  localhostPort?: number;
  network?: {
    enabled: boolean;
    host?: string;
    port?: number;
  };
}

export interface UpdateBindingResponse {
  success: boolean;
  error?: string;
  redirectUrl?: string;
}

export type DeploymentActionId =
  | "full"
  | "server"
  | "server-dev"
  | "server-restart"
  | "services-restart"
  | "server-build"
  | "apk"
  | "apk-build"
  | "apk-install-existing";

export type DeploymentJobStatus = "running" | "succeeded" | "failed";

export interface DeploymentAction {
  id: DeploymentActionId;
  args: string[];
  requiresDevice: boolean;
  supportsBuildType: boolean;
  supportsInstall: boolean;
  supportsSkipChecks: boolean;
  supportsRestartTargets?: boolean;
}

export interface AdbDevice {
  id: string;
  state: string;
  model?: string;
  product?: string;
}

export interface DeploymentJob {
  id: string;
  action: DeploymentActionId;
  args: string[];
  command: string;
  status: DeploymentJobStatus;
  startedAt: string;
  updatedAt: string;
  finishedAt?: string;
  pid?: number;
  exitCode?: number | null;
  signal?: string | null;
  log?: string;
}

export type ApkBuildType = "release" | "debug";

export interface DeploymentApkInfo {
  buildType: ApkBuildType;
  fileName: string;
  size: number;
  mtimeMs: number;
  builtAt: string;
  downloadPath: string;
}

export interface DeploymentStatusResponse {
  available: boolean;
  reason?: string;
  repoRoot?: string;
  scriptPath?: string;
  packageVersion?: string | null;
  stagedBuild?: {
    version: string;
    buildId: string;
    builtAt: string;
  } | null;
  actions: DeploymentAction[];
  adb: {
    available: boolean;
    devices: AdbDevice[];
    error?: string;
  };
  apk: {
    latest: DeploymentApkInfo | null;
    artifacts: DeploymentApkInfo[];
  };
  currentJob: DeploymentJob | null;
}

export interface StartDeploymentRequest {
  action: DeploymentActionId;
  buildType?: "debug" | "release";
  install?: boolean;
  deviceId?: string;
  skipChecks?: boolean;
  allowSessionInterrupt?: boolean;
  restartTargets?: DeploymentRestartTargets;
}

export interface DeploymentRestartTargets {
  server?: boolean;
  codexBridge?: boolean;
  runtime?: boolean;
}

export interface GetVersionOptions {
  /** Bypass the server's routine version cache and refresh from the update service. */
  fresh?: boolean;
}

function parseContentDispositionFilename(value: string | null): string | null {
  if (!value) return null;

  const encodedMatch = value.match(/filename\*=UTF-8''([^;]+)/i);
  if (encodedMatch?.[1]) {
    try {
      return decodeURIComponent(encodedMatch[1]);
    } catch {
      return encodedMatch[1];
    }
  }

  const quotedMatch = value.match(/filename="([^"]+)"/i);
  if (quotedMatch?.[1]) return quotedMatch[1];

  const plainMatch = value.match(/filename=([^;]+)/i);
  return plainMatch?.[1]?.trim() ?? null;
}

async function fetchBlob(
  path: string,
): Promise<{ blob: Blob; fileName: string | null }> {
  const headers: Record<string, string> = {
    "X-Yep-Anywhere": "true",
  };
  if (desktopAuthToken) {
    headers["X-Desktop-Token"] = desktopAuthToken;
  }
  Object.assign(headers, authSessionHeaders());

  const res = await fetch(`${API_BASE}${path}`, {
    credentials: "include",
    cache: "no-store",
    headers,
  });

  if (!res.ok) {
    if (res.status === 401 && !path.startsWith("/auth/")) {
      console.log("[API] 401 response, signaling login required");
      authEvents.signalLoginRequired();
    }

    let errorMessage = `API error: ${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body.error) {
        errorMessage = body.error;
      } else if (body.message) {
        errorMessage = body.message;
      }
    } catch {
      // Response body was not JSON.
    }

    const error = new Error(errorMessage) as Error & { status: number };
    error.status = res.status;
    throw error;
  }

  return {
    blob: await res.blob(),
    fileName: parseContentDispositionFilename(
      res.headers.get("Content-Disposition"),
    ),
  };
}

async function uploadReportForm<T>(
  endpoint: string,
  file: File,
  fields: Record<string, string> = {},
): Promise<T> {
  const headers: Record<string, string> = {
    "X-Yep-Anywhere": "true",
  };
  if (desktopAuthToken) {
    headers["X-Desktop-Token"] = desktopAuthToken;
  }
  Object.assign(headers, authSessionHeaders());

  const formData = new FormData();
  formData.append("file", file);
  for (const [key, value] of Object.entries(fields)) {
    formData.append(key, value);
  }

  const res = await fetch(`${API_BASE}${endpoint}`, {
    method: "POST",
    credentials: "include",
    headers,
    body: formData,
  });

  if (!res.ok) {
    if (res.status === 401) {
      console.log("[API] 401 response, signaling login required");
      authEvents.signalLoginRequired();
    }

    let errorMessage = `API error: ${res.status} ${res.statusText}`;
    try {
      const body = await res.json();
      if (body.error) {
        errorMessage = body.error;
      } else if (body.message) {
        errorMessage = body.message;
      }
    } catch {
      // Response body was not JSON.
    }

    const error = new Error(errorMessage) as Error & { status: number };
    error.status = res.status;
    throw error;
  }

  return res.json();
}

function uploadReportFile(file: File): Promise<ReportUploadResponse> {
  return uploadReportForm("/reports/upload", file);
}

function uploadReportImageFile(
  path: string,
  file: File,
): Promise<ReportImageUploadResponse> {
  return uploadReportForm("/reports/images/upload", file, { path });
}

async function loadReportImageFile(
  url: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const headers: Record<string, string> = {
    "X-Yep-Anywhere": "true",
  };
  if (desktopAuthToken) {
    headers["X-Desktop-Token"] = desktopAuthToken;
  }
  Object.assign(headers, authSessionHeaders());
  const response = await fetch(url, {
    credentials: "include",
    headers,
    signal,
  });
  if (!response.ok) {
    throw new Error(`Failed to load report image: HTTP ${response.status}`);
  }
  return response.blob();
}

/**
 * Create a session (password login, pairing, initial setup). Framed clients
 * cannot keep the HttpOnly cookie, so they ask for the token in the response
 * and present it as a bearer token from then on (see `authSessionToken`).
 */
async function establishAuthSession(
  path: string,
  body: Record<string, unknown>,
): Promise<{ success: boolean }> {
  const tokenTransport = shouldUseTokenTransport();
  const result = await fetchJSON<{ success: boolean; sessionToken?: string }>(
    path,
    {
      method: "POST",
      body: JSON.stringify(tokenTransport ? { ...body, tokenTransport } : body),
    },
  );
  if (tokenTransport) {
    setAuthSessionToken(result.sessionToken ?? null);
  }
  return { success: result.success };
}

export const api = {
  sideConversation: (
    sessionId: string,
    request: import("@yep-anywhere/shared").SideConversationRequest,
    /** Lets the server restore an inactive parent process on create. */
    projectId?: string,
  ) =>
    fetchJSON<import("@yep-anywhere/shared").SideConversationResponse>(
      `/sessions/${encodeURIComponent(sessionId)}/side-conversation${
        projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""
      }`,
      { method: "POST", body: JSON.stringify(request) },
    ),
  // Version API
  getVersion: (options?: GetVersionOptions) =>
    fetchJSON<VersionInfo>(options?.fresh ? "/version?fresh=1" : "/version"),

  // Server info API (host/port binding for Local Access settings)
  getServerInfo: () => fetchJSON<ServerInfo>("/server-info"),
  getCursorAccount: (options?: { fresh?: boolean }) =>
    fetchJSON<import("@yep-anywhere/shared").CursorAccountResponse>(
      options?.fresh
        ? "/providers/cursor/account?fresh=1"
        : "/providers/cursor/account",
    ),

  // Antigravity CLI sign-in on the Yep host (`agy acp --login`).
  getAgyAccount: (options?: { fresh?: boolean }) =>
    fetchJSON<import("@yep-anywhere/shared").AgyAccountResponse>(
      options?.fresh
        ? "/providers/agy/account?fresh=1"
        : "/providers/agy/account",
    ),
  // Quota from agy's read-only `/usage` + `/credits` (no agent turn).
  getAgyUsage: (options?: { fresh?: boolean }) =>
    fetchJSON<import("@yep-anywhere/shared").AgyUsageResponse>(
      options?.fresh ? "/providers/agy/usage?fresh=1" : "/providers/agy/usage",
    ),
  startAgyLogin: () =>
    fetchJSON<{
      login: import("@yep-anywhere/shared").AgyLoginState | null;
      error: string | null;
    }>("/providers/agy/login", { method: "POST" }),
  getAgyLogin: () =>
    fetchJSON<{ login: import("@yep-anywhere/shared").AgyLoginState | null }>(
      "/providers/agy/login",
    ),
  submitAgyLoginCode: (code: string) =>
    fetchJSON<{
      login: import("@yep-anywhere/shared").AgyLoginState | null;
      error: string | null;
    }>("/providers/agy/login/code", {
      method: "POST",
      body: JSON.stringify({ code }),
    }),
  cancelAgyLogin: () =>
    fetchJSON<{ ok: boolean }>("/providers/agy/login", { method: "DELETE" }),
  logoutAgy: () =>
    fetchJSON<{ ok: boolean }>("/providers/agy/logout", { method: "POST" }),

  // Pi Google AI Ultra sign-in (`pi auth login google-ai-ultra` on the host).
  getPiGoogleUltraAccount: (options?: { fresh?: boolean }) =>
    fetchJSON<import("@yep-anywhere/shared").PiGoogleUltraAccountResponse>(
      options?.fresh
        ? "/providers/pi/google-ultra/account?fresh=1"
        : "/providers/pi/google-ultra/account",
    ),
  startPiGoogleUltraLogin: () =>
    fetchJSON<{
      login: import("@yep-anywhere/shared").PiGoogleUltraLoginState | null;
      error: string | null;
    }>("/providers/pi/google-ultra/login", { method: "POST" }),
  getPiGoogleUltraLogin: () =>
    fetchJSON<{
      login: import("@yep-anywhere/shared").PiGoogleUltraLoginState | null;
    }>("/providers/pi/google-ultra/login"),
  submitPiGoogleUltraCallback: (callback: string) =>
    fetchJSON<{
      login: import("@yep-anywhere/shared").PiGoogleUltraLoginState | null;
      error: string | null;
    }>("/providers/pi/google-ultra/login/callback", {
      method: "POST",
      body: JSON.stringify({ callback }),
    }),
  cancelPiGoogleUltraLogin: () =>
    fetchJSON<{ ok: boolean }>("/providers/pi/google-ultra/login", {
      method: "DELETE",
    }),
  logoutPiGoogleUltra: () =>
    fetchJSON<{ ok: boolean }>("/providers/pi/google-ultra/logout", {
      method: "POST",
    }),

  getCodexUsage: (options?: { fresh?: boolean }) =>
    fetchJSON<CodexUsageResponse>(
      options?.fresh ? "/codex-bridge/usage?fresh=1" : "/codex-bridge/usage",
    ),

  getClaudeUsage: (options?: { fresh?: boolean }) =>
    fetchJSON<ClaudeUsageResponse>(
      options?.fresh
        ? "/providers/claude/usage?fresh=1"
        : "/providers/claude/usage",
    ),

  // Multi-account Codex usage / login
  getCodexAccounts: (options?: { fresh?: boolean }) =>
    fetchJSON<CodexAccountsResponse>(
      options?.fresh ? "/codex-accounts?fresh=1" : "/codex-accounts",
    ),

  addCodexAccount: (label?: string) =>
    fetchJSON<{ account: { id: string } }>("/codex-accounts", {
      method: "POST",
      body: JSON.stringify({ label }),
    }),

  removeCodexAccount: (accountId: string) =>
    fetchJSON<{ ok: boolean }>(`/codex-accounts/${accountId}`, {
      method: "DELETE",
    }),

  startCodexAccountLogin: (accountId: string, mode: CodexLoginMode) =>
    fetchJSON<{ login: CodexLoginState | null; error: string | null }>(
      `/codex-accounts/${accountId}/login`,
      { method: "POST", body: JSON.stringify({ mode }) },
    ),

  getCodexAccountLogin: (accountId: string) =>
    fetchJSON<{ login: CodexLoginState | null }>(
      `/codex-accounts/${accountId}/login`,
    ),

  cancelCodexAccountLogin: (accountId: string) =>
    fetchJSON<{ ok: boolean }>(`/codex-accounts/${accountId}/login`, {
      method: "DELETE",
    }),

  logoutCodexAccount: (accountId: string) =>
    fetchJSON<{ ok: boolean }>(`/codex-accounts/${accountId}/logout`, {
      method: "POST",
    }),

  activateCodexAccount: (accountId: string) =>
    fetchJSON<{ ok: boolean }>(`/codex-accounts/${accountId}/activate`, {
      method: "POST",
    }),

  resetCodexAccountUsage: (
    accountId: string,
    input: { confirmed: true; idempotencyKey: string; creditId?: string },
  ) =>
    fetchJSON<{
      outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
    }>(`/codex-accounts/${encodeURIComponent(accountId)}/usage/reset`, {
      method: "POST",
      body: JSON.stringify(input),
    }),

  // Selectable LLM gateway keys (Pi picks one per session)
  getLlmGatewayKeys: (options?: { probe?: boolean; fresh?: boolean }) => {
    const query = [
      options?.probe ? "probe=1" : null,
      options?.fresh ? "fresh=1" : null,
    ]
      .filter(Boolean)
      .join("&");
    return fetchJSON<LlmGatewayKeysResponse>(
      query ? `/llm-gateway-keys?${query}` : "/llm-gateway-keys",
    );
  },

  addLlmGatewayKey: (input: {
    channelId: string;
    apiKey: string;
    label?: string | null;
  }) =>
    fetchJSON<{ key: LlmGatewayKeyEntry | null; error: string | null }>(
      "/llm-gateway-keys",
      { method: "POST", body: JSON.stringify(input) },
    ),

  renameLlmGatewayKey: (keyId: string, label: string | null) =>
    fetchJSON<{ ok: boolean }>(`/llm-gateway-keys/${keyId}`, {
      method: "PATCH",
      body: JSON.stringify({ label }),
    }),

  removeLlmGatewayKey: (keyId: string) =>
    fetchJSON<{ ok: boolean }>(`/llm-gateway-keys/${keyId}`, {
      method: "DELETE",
    }),

  // Network binding API (runtime port/interface configuration)
  getNetworkBinding: () => fetchJSON<NetworkBindingState>("/network-binding"),

  setNetworkBinding: (request: UpdateBindingRequest) =>
    fetchJSON<UpdateBindingResponse>("/network-binding", {
      method: "PUT",
      body: JSON.stringify(request),
    }),

  disableNetworkBinding: () =>
    fetchJSON<UpdateBindingResponse>("/network-binding", {
      method: "DELETE",
    }),

  // Server admin API
  restartServer: () =>
    fetchJSON<{ ok: boolean; message: string }>("/server/restart", {
      method: "POST",
    }),

  getDeploymentStatus: () =>
    fetchJSON<DeploymentStatusResponse>("/deploy/status"),

  startDeployment: (request: StartDeploymentRequest) =>
    fetchJSON<{ job: DeploymentJob }>("/deploy/jobs", {
      method: "POST",
      body: JSON.stringify(request),
    }),

  getDeploymentJob: (id: string) =>
    fetchJSON<{ job: DeploymentJob }>(`/deploy/jobs/${id}`),

  downloadDeploymentApk: (buildType?: ApkBuildType) => {
    const params = new URLSearchParams();
    if (buildType) params.set("buildType", buildType);
    const qs = params.toString();
    return fetchBlob(`/deploy/apk/download${qs ? `?${qs}` : ""}`);
  },

  downloadCodexTranscript: (
    sessionId: string,
    format: "markdown" | "json" = "markdown",
  ) =>
    fetchBlob(
      `/sessions/${encodeURIComponent(sessionId)}/codex-transcript?format=${format}`,
    ),

  // Provider API
  getHarnessUpdates: () =>
    fetchJSON<{ harnesses: HarnessUpdateInfo[] }>("/harness-updates"),

  checkHarnessUpdate: (id: HarnessId) =>
    fetchJSON<{ harness: HarnessUpdateInfo }>(
      `/harness-updates/${encodeURIComponent(id)}/check`,
      { method: "POST" },
    ),

  checkAllHarnessUpdates: () =>
    fetchJSON<{ harnesses: HarnessUpdateInfo[] }>(
      "/harness-updates/check-all",
      { method: "POST" },
    ),

  updateHarness: (id: HarnessId) =>
    fetchJSON<{ job: HarnessUpdateJob }>(
      `/harness-updates/${encodeURIComponent(id)}/update`,
      { method: "POST" },
    ),

  updateAllHarnesses: () =>
    fetchJSON<{ started: HarnessId[]; jobs: Record<string, HarnessUpdateJob> }>(
      "/harness-updates/update-all",
      { method: "POST" },
    ),

  getProviders: () => fetchJSON<{ providers: ProviderInfo[] }>("/providers"),

  getProvider: (name: ProviderName, options?: { fresh?: boolean }) =>
    fetchJSON<{ provider: ProviderInfo }>(
      `/providers/${encodeURIComponent(name)}${options?.fresh ? "?fresh=1" : ""}`,
    ),

  prepareCursorSession: (body: {
    projectId: string;
    model?: string;
    permissionMode?: string;
  }) =>
    fetchJSON<{ ok: true }>("/providers/cursor/prepare", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),

  discardCursorSession: (body: { projectId: string; model?: string }) =>
    fetchJSON<{ ok: true }>("/providers/cursor/prepare/discard", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),

  warmCursorSession: (body: { projectId: string; model?: string }) =>
    fetchJSON<{ ok: true }>("/providers/cursor/warm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),

  warmAgySession: (body: { projectId: string }) =>
    fetchJSON<{ ok: true }>("/providers/agy/warm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),

  getProjects: () => fetchJSON<{ projects: Project[] }>("/projects"),

  /**
   * Run `git fetch` for the given projects so remote ahead/behind counts are
   * current. Only call on explicit user refresh; it touches the network.
   */
  fetchProjectGitRemotes: (projectIds: string[]) =>
    fetchJSON<ProjectGitFetchResponse>("/projects/git/fetch", {
      method: "POST",
      body: JSON.stringify({ projectIds }),
    }),

  /**
   * Add a project by file path.
   * Validates the path exists on disk and returns project info.
   * Supports ~ for home directory and normalizes trailing slashes.
   */
  addProject: (path: string) =>
    fetchJSON<{ project: Project }>("/projects", {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  /**
   * List child directories for the project path picker.
   *
   * A partial final path segment is treated as an autocomplete prefix.
   */
  browseProjectDirectories: (path: string, includeHidden = false) => {
    const params = new URLSearchParams();
    if (path.trim()) params.set("path", path);
    if (includeHidden) params.set("includeHidden", "true");
    const query = params.toString();
    return fetchJSON<ProjectDirectoryBrowseResponse>(
      `/projects/directories${query ? `?${query}` : ""}`,
    );
  },

  getProject: (projectId: string) =>
    fetchJSON<{ project: Project }>(`/projects/${projectId}`),

  getSessionDisplay: (
    projectId: string,
    sessionId: string,
    options?: { cursor?: string; branchId?: string; limit?: number },
  ) => {
    const params = new URLSearchParams();
    if (options?.cursor) params.set("cursor", options.cursor);
    if (options?.branchId) params.set("branchId", options.branchId);
    if (options?.limit !== undefined)
      params.set("limit", String(options.limit));
    const query = params.toString();
    return fetchJSON<SessionDisplayPage>(
      `/projects/${projectId}/sessions/${sessionId}/display${query ? `?${query}` : ""}`,
    );
  },

  getSessionDisplayView: async (
    projectId: string,
    sessionId: string,
    options?: {
      branchId?: string;
      cursor?: string;
      reset?: boolean;
      /** Load diagnostics: status and the Server-Timing phase header. */
      onResponse?: (info: {
        status?: number;
        serverTiming?: string | null;
      }) => void;
    },
  ): Promise<SessionDisplaySnapshot> => {
    const params = new URLSearchParams();
    if (options?.branchId) params.set("branchId", options.branchId);
    if (options?.cursor) params.set("cursor", options.cursor);
    if (options?.reset) params.set("reset", "true");
    const path = `/projects/${projectId}/sessions/${sessionId}/display/view?${params}`;
    if (!options?.onResponse) return fetchJSON<SessionDisplaySnapshot>(path);
    let response: Response;
    try {
      response = await fetchResponse(path);
    } catch (error) {
      options.onResponse({ status: (error as { status?: number }).status });
      throw error;
    }
    options.onResponse({
      status: response.status,
      serverTiming: response.headers.get("server-timing"),
    });
    return response.json() as Promise<SessionDisplaySnapshot>;
  },
  getSessionDisplayProcess: (
    projectId: string,
    sessionId: string,
    processId: string,
    options?: { branchId?: string; cursor?: string; signal?: AbortSignal },
  ) => {
    const params = new URLSearchParams();
    if (options?.branchId) params.set("branchId", options.branchId);
    if (options?.cursor) params.set("cursor", options.cursor);
    return fetchJSON<SessionDisplayProcessPage>(
      `/projects/${projectId}/sessions/${sessionId}/display/process/${encodeURIComponent(processId)}?${params}`,
      { signal: options?.signal },
    );
  },
  getSessionDisplayGroup: (
    projectId: string,
    sessionId: string,
    groupId: string,
    options?: { branchId?: string; cursor?: string; signal?: AbortSignal },
  ) => {
    const params = new URLSearchParams();
    if (options?.branchId) params.set("branchId", options.branchId);
    if (options?.cursor) params.set("cursor", options.cursor);
    return fetchJSON<SessionDisplayGroupPage>(
      `/projects/${projectId}/sessions/${sessionId}/display/groups/${encodeURIComponent(groupId)}?${params}`,
      { signal: options?.signal },
    );
  },
  getSessionDisplayTool: (
    projectId: string,
    sessionId: string,
    toolId: string,
    options?: { branchId?: string; cursor?: string; signal?: AbortSignal },
  ) => {
    const params = new URLSearchParams();
    if (options?.branchId) params.set("branchId", options.branchId);
    if (options?.cursor) params.set("cursor", options.cursor);
    return fetchJSON<SessionDisplayToolDetail<Message>>(
      `/projects/${projectId}/sessions/${sessionId}/display/tools/${encodeURIComponent(toolId)}?${params}`,
      { signal: options?.signal },
    );
  },

  getSessionDisplayToolOutput: (
    projectId: string,
    sessionId: string,
    toolId: string,
    options?: { branchId?: string; since?: string; signal?: AbortSignal },
  ) => {
    const params = new URLSearchParams();
    if (options?.branchId) params.set("branchId", options.branchId);
    if (options?.since) params.set("since", options.since);
    return fetchJSON<SessionDisplayToolOutput>(
      `/projects/${projectId}/sessions/${sessionId}/display/tools/${encodeURIComponent(toolId)}/output?${params}`,
      { signal: options?.signal },
    );
  },

  getSessionQuestions: (
    projectId: string,
    sessionId: string,
    options?: { cursor?: string; branchId?: string },
  ) => {
    const params = new URLSearchParams();
    if (options?.cursor) params.set("cursor", options.cursor);
    if (options?.branchId) params.set("branchId", options.branchId);
    const query = params.toString();
    return fetchJSON<SessionQuestionPage>(
      `/projects/${projectId}/sessions/${sessionId}/display/questions${query ? `?${query}` : ""}`,
    );
  },

  getSessionFileIndex: (
    projectId: string,
    sessionId: string,
    options?: { branchId?: string; signal?: AbortSignal },
  ) => {
    const params = new URLSearchParams();
    if (options?.branchId) params.set("branchId", options.branchId);
    const query = params.toString();
    return fetchJSON<SessionFileActivityIndex>(
      `/projects/${projectId}/sessions/${sessionId}/files${query ? `?${query}` : ""}`,
      { signal: options?.signal },
    );
  },

  getSessionSavedFile: (
    projectId: string,
    sessionId: string,
    options: {
      path: string;
      recordId: string;
      branchId?: string;
      signal?: AbortSignal;
    },
  ) => {
    const query = new URLSearchParams({
      path: options.path,
      recordId: options.recordId,
    });
    if (options.branchId) query.set("branchId", options.branchId);
    return fetchJSON<SessionSavedFileContent>(
      `/projects/${projectId}/sessions/${sessionId}/files/content?${query}`,
      { signal: options.signal },
    );
  },

  getSessionFileDiff: (
    projectId: string,
    sessionId: string,
    params: {
      path: string;
      fullContext?: boolean;
      branchId?: string;
      recordId?: string;
      signal?: AbortSignal;
    },
  ) =>
    fetchJSON<SessionFileDiff>(
      `/projects/${projectId}/sessions/${sessionId}/files/diff`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: params.path,
          branchId: params.branchId,
          recordId: params.recordId,
          ...(params.fullContext ? { fullContext: true } : {}),
        }),
        ...(params.signal ? { signal: params.signal } : {}),
      },
    ),

  getSessionToolGroupDetails: (
    projectId: string,
    sessionId: string,
    detailRef: string,
    options: { revision: string; cursor?: string; branchId?: string },
  ) => {
    const params = new URLSearchParams({ revision: options.revision });
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.branchId) params.set("branchId", options.branchId);
    return fetchJSON<SessionToolGroupDetailPage<Message>>(
      `/projects/${projectId}/sessions/${sessionId}/display/tool-groups/${encodeURIComponent(detailRef)}?${params.toString()}`,
    );
  },

  getSessionThinkingDetail: (
    projectId: string,
    sessionId: string,
    detailRef: string,
    options: { revision: string; branchId?: string },
  ) => {
    const params = new URLSearchParams({ revision: options.revision });
    if (options.branchId) params.set("branchId", options.branchId);
    return fetchJSON<SessionThinkingDetail>(
      `/projects/${projectId}/sessions/${sessionId}/display/thinking/${encodeURIComponent(detailRef)}?${params.toString()}`,
    );
  },

  getSession: (
    projectId: string,
    sessionId: string,
    afterMessageId?: string,
    options?: {
      view?: "canonical";
      tailCompactions?: number;
      beforeMessageId?: string;
      aroundMessageId?: string;
      afterWindowMessageId?: string;
      rolloutRevision?: string;
      branchId?: string;
      maxMessages?: number;
      /** Omit inline Pi image payloads from the initial transcript response. */
      deferMedia?: boolean;
      /** Omit Pi thinking blocks when explicitly requested. */
      deferThinking?: boolean;
      /** Return the body-free message subset used by Session Inspector. */
      inspectorProjection?: boolean;
    },
  ) => {
    const params = new URLSearchParams();
    if (afterMessageId) params.set("afterMessageId", afterMessageId);
    if (options?.view) params.set("view", options.view);
    if (options?.inspectorProjection) params.set("projection", "inspector");
    if (options?.tailCompactions !== undefined)
      params.set("tailCompactions", String(options.tailCompactions));
    if (options?.beforeMessageId)
      params.set("beforeMessageId", options.beforeMessageId);
    if (options?.aroundMessageId)
      params.set("aroundMessageId", options.aroundMessageId);
    if (options?.afterWindowMessageId)
      params.set("afterWindowMessageId", options.afterWindowMessageId);
    if (options?.rolloutRevision)
      params.set("rolloutRevision", options.rolloutRevision);
    if (options?.branchId) params.set("branchId", options.branchId);
    if (options?.maxMessages !== undefined)
      params.set("maxMessages", String(options.maxMessages));
    // Pi sessions can contain very large inline images. Keep the fast path
    // lightweight by default while allowing callers to request the complete
    // media payload explicitly.
    params.set("deferMedia", options?.deferMedia === false ? "0" : "1");
    if (options?.deferThinking !== undefined) {
      params.set("deferThinking", options.deferThinking ? "1" : "0");
    }
    const qs = params.toString();
    return fetchJSON<{
      session: Session;
      messages: Message[];
      ownership: SessionStatus;
      runtime?: SessionRuntime;
      permissionMode?: PermissionMode;
      modeVersion?: number;
      pendingInputRequest?: InputRequest | null;
      slashCommands?: SlashCommand[] | null;
      pagination?: PaginationInfo;
      /** Public history source selected by the server; introduced with app-server paging. */
      historySource?: string;
      historyFallbackReason?: string;
      codexCanonicalView?: CodexCanonicalViewInfo;
    }>(`/projects/${projectId}/sessions/${sessionId}${qs ? `?${qs}` : ""}`);
  },

  /**
   * Get session metadata only (no messages).
   * Lightweight endpoint for refreshing title, status, etc. without re-fetching all messages.
   */
  getSessionMetadata: (projectId: string, sessionId: string) =>
    fetchJSON<{
      session: Session;
      ownership: SessionStatus;
      runtime?: SessionRuntime;
      permissionMode?: PermissionMode;
      modeVersion?: number;
      pendingInputRequest?: InputRequest | null;
      slashCommands?: SlashCommand[] | null;
    }>(`/projects/${projectId}/sessions/${sessionId}/metadata`),

  /**
   * Absolute provider file backing this session, resolved on demand.
   *
   * Lives outside the session payload so the session list never pays a
   * filesystem stat per row; "copy session info" is the only consumer.
   */
  getSessionSourceFile: (projectId: string, sessionId: string) =>
    fetchJSON<SessionSourceFileResponse>(
      `/projects/${projectId}/sessions/${encodeURIComponent(sessionId)}/source-file`,
    ),

  /**
   * Get a structured context-window breakdown for a session.
   * Returns the SDK's live breakdown if a Process is active, otherwise a
   * coarse JSONL-based estimate. Use `response.source` to tell them apart.
   */
  getContextStatus: (projectId: string, sessionId: string) =>
    fetchJSON<ContextStatusResponse>(
      `/projects/${projectId}/sessions/${sessionId}/context-status`,
    ),

  /**
   * Get agent session content for lazy-loading completed Tasks.
   * Used to fetch subagent messages on demand when expanding a Task.
   */
  getAgentSession: (projectId: string, sessionId: string, agentId: string) =>
    fetchJSON<AgentSession>(
      `/projects/${projectId}/sessions/${sessionId}/agents/${agentId}`,
    ),

  /** Read a descendant only after the server verifies its root thread tree. */
  getAgentSessionInTree: (
    projectId: string,
    rootSessionId: string,
    agentId: string,
    options?: { includeInheritedContext?: boolean },
  ) =>
    fetchJSON<AgentSession>(
      `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(rootSessionId)}/agent-tree/${encodeURIComponent(agentId)}${options?.includeInheritedContext ? "?includeInheritedContext=true" : ""}`,
    ),

  /**
   * Get mappings of toolUseId → agentId for all agent files.
   * Used to find agent sessions for pending Tasks on page reload.
   */
  getAgentMappings: (projectId: string, sessionId: string) =>
    fetchJSON<{ mappings: AgentMapping[] }>(
      `/projects/${projectId}/sessions/${sessionId}/agents`,
    ),

  /**
   * Read the native Antigravity Swarm roster, live worker states, and board messages.
   */
  getSessionSwarm: (
    projectId: string,
    sessionId: string,
    options?: { sinceSeq?: number; limit?: number },
  ) => {
    const params = new URLSearchParams();
    if (options?.sinceSeq !== undefined) {
      params.set("sinceSeq", String(options.sinceSeq));
    }
    if (options?.limit !== undefined) {
      params.set("limit", String(options.limit));
    }
    const qs = params.toString();
    return fetchJSON<AgySwarmSnapshotResponse>(
      `/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/swarm${qs ? `?${qs}` : ""}`,
    );
  },

  startSession: (
    projectId: string,
    message: string,
    options?: SessionOptions,
    attachments?: UploadedFile[],
  ) =>
    fetchJSON<StartSessionResponse>(`/projects/${projectId}/sessions`, {
      method: "POST",
      body: JSON.stringify({
        message,
        mode: options?.mode,
        model: options?.model,
        thinking: options?.thinking,
        reasoningEffort: options?.reasoningEffort,
        serviceTier: options?.serviceTier,
        provider: options?.provider,
        codexMcpMode: options?.codexMcpMode,
        codexModelProvider: options?.codexModelProvider,
        codexAccountId: options?.codexAccountId,
        llmGatewayKeyId: options?.llmGatewayKeyId,
        llmGatewayConfig: options?.llmGatewayConfig,
        executor: options?.executor,
        codexInputs: options?.codexInputs,
        attachments,
      }),
    }),

  /**
   * Create a session without sending an initial message.
   * Use this for two-phase flow: create session, upload files, then send message.
   */
  createSession: (projectId: string, options?: SessionOptions) =>
    fetchJSON<CreateSessionResponse>(`/projects/${projectId}/sessions/create`, {
      method: "POST",
      body: JSON.stringify({
        mode: options?.mode,
        model: options?.model,
        thinking: options?.thinking,
        reasoningEffort: options?.reasoningEffort,
        serviceTier: options?.serviceTier,
        provider: options?.provider,
        codexMcpMode: options?.codexMcpMode,
        codexModelProvider: options?.codexModelProvider,
        codexAccountId: options?.codexAccountId,
        llmGatewayKeyId: options?.llmGatewayKeyId,
        llmGatewayConfig: options?.llmGatewayConfig,
        executor: options?.executor,
      }),
    }),

  resumeSession: (
    projectId: string,
    sessionId: string,
    message: string,
    options?: SessionOptions,
    attachments?: UploadedFile[],
    tempId?: string,
    /**
     * Provider-native edit boundary. Claude receives the edited message's
     * parentUuid; native edit-fork providers receive the persisted user
     * message's own id and fork before it.
     */
    resumeSessionAt?: string,
    /**
     * Codex app-server edit fork: exclude this many trailing source user turns
     * before sending the edited prompt in a new child thread. The parameter
     * keeps its legacy name for compatibility with deployed servers.
     */
    rollbackNumTurns?: number,
    /**
     * Identity of the edited user turn (original prompt text + timestamp).
     * Lets the server recompute the authoritative excluded-turn count from the
     * persisted Codex turn tree instead of trusting the client-side count.
     */
    rollbackTarget?: {
      messageId?: string;
      timestamp?: string;
      text?: string;
    },
  ) =>
    fetchJSON<ResumeSessionResponse>(
      `/projects/${projectId}/sessions/${sessionId}/resume`,
      {
        method: "POST",
        body: JSON.stringify({
          message,
          mode: options?.mode,
          model: options?.model,
          thinking: options?.thinking,
          reasoningEffort: options?.reasoningEffort,
          provider: options?.provider,
          codexMcpMode: options?.codexMcpMode,
          codexModelProvider: options?.codexModelProvider,
          codexAccountId: options?.codexAccountId,
          llmGatewayKeyId: options?.llmGatewayKeyId,
          llmGatewayConfig: options?.llmGatewayConfig,
          executor: options?.executor,
          codexInputs: options?.codexInputs,
          modelSwitch: options?.modelSwitch || undefined,
          effortSwitch: options?.effortSwitch || undefined,
          attachments,
          tempId,
          resumeSessionAt,
          rollbackNumTurns,
          rollbackTarget,
        }),
      },
    ),

  cancelQueuedRequest: (queueId: string) =>
    fetchJSON<{ cancelled: boolean }>(`/queue/${encodeURIComponent(queueId)}`, {
      method: "DELETE",
    }),

  /** Commands and skills for the composer (no session needed). */
  getAgentCommands: (
    projectId: string,
    provider: string,
    sessionId?: string,
  ) => {
    const params = new URLSearchParams({ provider });
    if (sessionId) params.set("sessionId", sessionId);
    return fetchJSON<AgentCommandListing>(
      `/projects/${encodeURIComponent(projectId)}/agent-commands?${params}`,
    );
  },

  executeCodexControl: (
    sessionId: string,
    request: { control: string; [key: string]: unknown },
  ) =>
    fetchJSON<{ control: string; data: unknown }>(
      `/sessions/${encodeURIComponent(sessionId)}/codex-control`,
      {
        method: "POST",
        body: JSON.stringify(request),
      },
    ),

  resumeAndExecuteCodexControl: (
    projectId: string,
    sessionId: string,
    request: { control: "thread/compact/start" | "thread/goal/get" },
    options?: SessionOptions,
  ) =>
    fetchJSON<ResumedCodexControlResponse>(
      `/projects/${projectId}/sessions/${sessionId}/codex-control`,
      {
        method: "POST",
        body: JSON.stringify({
          request,
          resume: {
            mode: options?.mode,
            model: options?.model,
            thinking: options?.thinking,
            reasoningEffort: options?.reasoningEffort,
            provider: "codex",
            codexMcpMode: options?.codexMcpMode,
            codexModelProvider: options?.codexModelProvider,
            codexAccountId: options?.codexAccountId,
            llmGatewayKeyId: options?.llmGatewayKeyId,
            llmGatewayConfig: options?.llmGatewayConfig,
            executor: options?.executor,
          },
        }),
      },
    ),

  queueMessage: (
    sessionId: string,
    message: string,
    mode?: PermissionMode,
    attachments?: UploadedFile[],
    tempId?: string,
    thinking?: ThinkingOption,
    reasoningEffort?: string,
    deferred?: boolean,
    codexInputs?: CodexStructuredUserInput[],
    interruptBeforeSend?: boolean,
    /**
     * Composer model choice for this turn (`reasoningEffort` above carries its
     * effort). Omitted keeps whatever the running process uses.
     */
    modelChoice?: { model?: string; effortSwitch?: boolean },
  ) =>
    fetchJSON<{
      queued: boolean;
      restarted?: boolean;
      processId?: string;
      deferred?: boolean;
    }>(`/sessions/${sessionId}/messages`, {
      method: "POST",
      body: JSON.stringify({
        message,
        mode,
        attachments,
        tempId,
        thinking,
        reasoningEffort,
        deferred,
        codexInputs,
        interruptBeforeSend,
        ...(modelChoice
          ? {
              ...(modelChoice.model
                ? { model: modelChoice.model, modelSwitch: true }
                : {}),
              ...(modelChoice.effortSwitch ? { effortSwitch: true } : {}),
            }
          : {}),
      }),
    }),

  cancelDeferredMessage: (sessionId: string, tempId: string) =>
    fetchJSON<{ cancelled: boolean }>(
      `/sessions/${sessionId}/deferred/${encodeURIComponent(tempId)}`,
      { method: "DELETE" },
    ),

  abortProcess: (processId: string) =>
    fetchJSON<{ aborted: boolean }>(`/processes/${processId}/abort`, {
      method: "POST",
    }),

  interruptProcess: (processId: string) =>
    fetchJSON<{ interrupted: boolean; supported: boolean }>(
      `/processes/${processId}/interrupt`,
      { method: "POST" },
    ),

  /**
   * Trigger a provider-native context compaction (e.g. Pi compact). Resolves
   * once the compaction has finished.
   */
  compactProcess: (
    processId: string,
    options?: { customInstructions?: string },
  ) =>
    fetchJSON<{ success: boolean }>(`/processes/${processId}/compact`, {
      method: "POST",
      body: JSON.stringify(
        options?.customInstructions
          ? { customInstructions: options.customInstructions }
          : {},
      ),
    }),

  /** Restore the original Pi session if needed, then compact without a user turn. */
  compactPiSession: (
    projectId: string,
    sessionId: string,
    options?: { customInstructions?: string },
  ) =>
    fetchJSON<{ success: true; sessionId: string; processId: string }>(
      `/projects/${projectId}/sessions/${sessionId}/compact`,
      { method: "POST", body: JSON.stringify(options ?? {}) },
    ),

  /**
   * Provider-native Goal lifecycle actions (for example Codex
   * `thread/goal/*`). `show` returns provider-rendered status text;
   * set/replace require an objective. A provider may report `startedTurn`,
   * but Codex automatic continuations are observed through turn notifications.
   */
  processGoal: (
    processId: string,
    body: { action: ProviderGoalAction | "show"; objective?: string },
  ) =>
    fetchJSON<ProviderGoalState>(`/processes/${processId}/goal`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  respondToInput: (
    sessionId: string,
    requestId: string,
    response:
      | "approve"
      | "approve_accept_edits"
      | "approve_for_session"
      | "approve_strict_auto_review"
      | "approve_always"
      | "deny",
    answers?: UserQuestionAnswers,
    feedback?: string,
  ) =>
    fetchJSON<{ accepted: boolean }>(`/sessions/${sessionId}/input`, {
      method: "POST",
      body: JSON.stringify({ requestId, response, answers, feedback }),
    }),

  getPendingInputRequest: (sessionId: string) =>
    fetchJSON<{ request: InputRequest | null }>(
      `/sessions/${encodeURIComponent(sessionId)}/pending-input`,
    ),

  setPermissionMode: (sessionId: string, mode: PermissionMode) =>
    fetchJSON<{ permissionMode: PermissionMode; modeVersion: number }>(
      `/sessions/${sessionId}/mode`,
      { method: "PUT", body: JSON.stringify({ mode }) },
    ),

  setHold: (sessionId: string, hold: boolean) =>
    fetchJSON<{ isHeld: boolean; holdSince: string | null; state: string }>(
      `/sessions/${sessionId}/hold`,
      { method: "PUT", body: JSON.stringify({ hold }) },
    ),

  getProcessInfo: (sessionId: string) =>
    fetchJSON<{
      process: {
        id: string;
        sessionId: string;
        projectId: string;
        projectPath: string;
        projectName: string;
        sessionTitle: string | null;
        state: string;
        startedAt: string;
        queueDepth: number;
        idleSince?: string;
        holdSince?: string;
        terminationReason?: string;
        terminatedAt?: string;
        provider: string;
        thinking?: { type: string };
        effort?: string;
        reasoningEffort?: string;
        serviceTier?: string;
        model?: string;
      } | null;
    }>(`/sessions/${sessionId}/process`),

  markSessionSeen: (
    sessionId: string,
    timestamp?: string,
    messageId?: string,
  ) =>
    fetchJSON<{ marked: boolean }>(`/sessions/${sessionId}/mark-seen`, {
      method: "POST",
      body: JSON.stringify({ timestamp, messageId }),
    }),

  markSessionUnread: (sessionId: string) =>
    fetchJSON<{ marked: boolean }>(`/sessions/${sessionId}/mark-seen`, {
      method: "DELETE",
    }),

  getLastSeen: () =>
    fetchJSON<{
      lastSeen: Record<string, { timestamp: string; messageId?: string }>;
    }>("/notifications/last-seen"),

  updateSessionMetadata: (
    sessionId: string,
    updates: {
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      /** @deprecated Use `pinned`; accepted for older callers. */
      starred?: boolean;
    },
  ) =>
    fetchJSON<SessionMetadataUpdateResponse>(
      `/sessions/${sessionId}/metadata`,
      {
        method: "PUT",
        body: JSON.stringify(updates),
      },
    ),

  generateSessionTitle: (projectId: string, sessionId: string) =>
    fetchJSON<GenerateSessionTitleResponse>(
      `/projects/${projectId}/sessions/${sessionId}/title`,
      { method: "POST" },
    ),

  getArchivedSessions: () =>
    fetchJSON<ArchiveSessionsResponse>("/archive/sessions"),

  /** Files stored for sessions: uploads, Feishu media and generated output. */
  listUploads: (params: UploadListParams & { sessionId?: string }) =>
    fetchJSON<UploadListResponse>(`/uploads?${uploadListQuery(params)}`),

  listUploadSessions: (params: UploadListParams) =>
    fetchJSON<UploadSessionListResponse>(
      `/uploads/sessions?${uploadListQuery(params)}`,
    ),

  getUploadEntry: (ref: string) =>
    fetchJSON<{ entry: UploadCatalogEntry }>(
      `/uploads/entry?ref=${encodeURIComponent(ref)}`,
    ),

  /** A file some session sent is only deleted with `confirmed`. */
  deleteUpload: (ref: string, confirmed: boolean) =>
    fetchJSON<{ removed: true; entry: UploadCatalogEntry }>("/uploads", {
      method: "DELETE",
      body: JSON.stringify({ ref, confirmed }),
    }),

  getArchivedSession: (sessionId: string) =>
    fetchJSON<ArchiveSessionResponse>(
      `/archive/sessions/${encodeURIComponent(sessionId)}`,
    ),

  /**
   * Resolve a bare session id to the project that owns it.
   *
   * Every other session endpoint is keyed by `projectId + sessionId`, so this
   * is the only way to act on an id that arrived without its project (pasted
   * from a chat, a bug report, or another machine).
   */
  locateSession: (sessionId: string) =>
    fetchJSON<SessionLocateResponse>(
      `/sessions/${encodeURIComponent(sessionId)}/locate`,
    ),

  /**
   * Clone a session, creating a new session with the same conversation history.
   * Supported for Claude and Codex sessions.
   */
  cloneSession: (
    projectId: string,
    sessionId: string,
    title?: string,
    provider?: string,
  ) =>
    fetchJSON<{
      sessionId: string;
      messageCount: number;
      clonedFrom: string;
      provider: string;
    }>(`/projects/${projectId}/sessions/${sessionId}/clone`, {
      method: "POST",
      body: JSON.stringify({ title, provider }),
    }),

  // Push notification API
  getPushPublicKey: () =>
    fetchJSON<{ publicKey: string }>("/push/vapid-public-key"),

  subscribePush: (
    browserProfileId: string,
    subscription: PushSubscriptionJSON,
    deviceName?: string,
  ) =>
    fetchJSON<{ success: boolean; browserProfileId: string }>(
      "/push/subscribe",
      {
        method: "POST",
        body: JSON.stringify({ browserProfileId, subscription, deviceName }),
      },
    ),

  unsubscribePush: (browserProfileId: string) =>
    fetchJSON<{ success: boolean; browserProfileId: string }>(
      "/push/unsubscribe",
      {
        method: "POST",
        body: JSON.stringify({ browserProfileId }),
      },
    ),

  getPushSubscriptions: () =>
    fetchJSON<{
      count: number;
      subscriptions: Array<{
        browserProfileId: string;
        createdAt: string;
        updatedAt?: string;
        deviceName?: string;
        endpointDomain: string;
        platform?: "android";
        pushKind?: "web" | "native";
      }>;
    }>("/push/subscriptions"),

  testPush: (
    browserProfileId: string,
    message?: string,
    urgency?: "normal" | "persistent" | "silent",
  ) =>
    fetchJSON<{ success: boolean }>("/push/test", {
      method: "POST",
      body: JSON.stringify({ browserProfileId, message, urgency }),
    }),

  deletePushSubscription: (browserProfileId: string) =>
    fetchJSON<{ success: boolean }>(
      `/push/subscriptions/${encodeURIComponent(browserProfileId)}`,
      { method: "DELETE" },
    ),

  getNativePushStatus: () =>
    fetchJSON<{ configured: boolean }>("/push/native/status"),

  subscribeNativePush: (
    browserProfileId: string,
    token: string,
    deviceName?: string,
  ) =>
    fetchJSON<{ success: boolean; browserProfileId: string }>(
      "/push/native/subscribe",
      {
        method: "POST",
        body: JSON.stringify({
          browserProfileId,
          platform: "android",
          token,
          deviceName,
        }),
      },
    ),

  unsubscribeNativePush: (browserProfileId: string) =>
    fetchJSON<{ success: boolean; browserProfileId: string }>(
      "/push/native/unsubscribe",
      {
        method: "POST",
        body: JSON.stringify({ browserProfileId }),
      },
    ),

  testNativePush: (
    browserProfileId: string,
    message?: string,
    urgency?: "normal" | "persistent" | "silent",
  ) =>
    fetchJSON<{ success: boolean }>("/push/native/test", {
      method: "POST",
      body: JSON.stringify({ browserProfileId, message, urgency }),
    }),

  deleteNativePushSubscription: (browserProfileId: string) =>
    fetchJSON<{ success: boolean }>(
      `/push/native/subscriptions/${encodeURIComponent(browserProfileId)}`,
      { method: "DELETE" },
    ),

  // Connected devices API
  getConnections: () => fetchJSON<ConnectionsResponse>("/connections"),

  getNotificationSettings: () =>
    fetchJSON<{
      settings: {
        toolApproval: boolean;
        userQuestion: boolean;
        sessionHalted: boolean;
      };
    }>("/push/settings"),

  updateNotificationSettings: (
    settings: Partial<{
      toolApproval: boolean;
      userQuestion: boolean;
      sessionHalted: boolean;
    }>,
  ) =>
    fetchJSON<{
      settings: {
        toolApproval: boolean;
        userQuestion: boolean;
        sessionHalted: boolean;
      };
    }>("/push/settings", {
      method: "PUT",
      body: JSON.stringify(settings),
    }),

  // File API
  getFile: (projectId: string, path: string, highlight = false) => {
    const params = new URLSearchParams({ path });
    if (highlight) params.set("highlight", "true");
    return fetchJSON<FileContentResponse>(
      `/projects/${projectId}/files?${params.toString()}`,
    );
  },

  browseProjectFiles: (projectId: string, path = "") => {
    const params = new URLSearchParams();
    if (path) params.set("path", path);
    const query = params.toString();
    return fetchJSON<ProjectBrowseResponse>(
      `/projects/${projectId}/files/browse${query ? `?${query}` : ""}`,
    );
  },

  /** Local projects containing a relative path (`/api/fs/locate`). */
  locateFile: (relativePath: string) =>
    fetchJSON<FileLocateResponse>(
      `/fs/locate?${new URLSearchParams({ path: relativePath }).toString()}`,
    ),

  /** Unified preview for any readable file (`/api/fs/preview`). */
  getFilePreview: (ref: FileRef, highlight = true) =>
    fetchJSON<FilePreviewResponse>(filePreviewApiPath(ref, highlight)),

  getFileRawUrl: (projectId: string, path: string, download = false) => {
    const params = new URLSearchParams({ path });
    if (download) params.set("download", "true");
    return `${API_BASE}/projects/${projectId}/files/raw?${params.toString()}`;
  },

  // Reports API
  getReports: () => fetchJSON<ReportsListResponse>("/reports"),

  getReport: (path: string) => {
    const params = new URLSearchParams({ path });
    return fetchJSON<ReportDocumentResponse>(
      `/reports/document?${params.toString()}`,
    );
  },

  createReportComment: (
    path: string,
    anchor: ReportCommentAnchor,
    body: string,
  ) =>
    fetchJSON<ReportCommentMutationResponse>("/reports/comments", {
      method: "POST",
      body: JSON.stringify({ path, anchor, body }),
    }),

  updateReportComment: (path: string, id: string, body: string) =>
    fetchJSON<ReportCommentMutationResponse>(
      `/reports/comments/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify({ path, body }),
      },
    ),

  uploadReport: uploadReportFile,

  uploadReportImage: uploadReportImageFile,

  loadReportImage: loadReportImageFile,

  /**
   * Expand diff context to show full file.
   * Returns syntax-highlighted diff with the entire file as context.
   * Uses originalFile from SDK Edit result (never truncated, verified up to 150KB+).
   */
  expandDiffContext: (
    projectId: string,
    filePath: string,
    oldString: string,
    newString: string,
    originalFile: string,
  ) =>
    fetchJSON<{
      structuredPatch: Array<{
        oldStart: number;
        oldLines: number;
        newStart: number;
        newLines: number;
        lines: string[];
      }>;
      diffHtml: string;
    }>(`/projects/${projectId}/diff/expand`, {
      method: "POST",
      body: JSON.stringify({ filePath, oldString, newString, originalFile }),
    }),

  // Git status API
  getGitStatus: (projectId: string) =>
    fetchJSON<GitStatusInfo>(`/projects/${projectId}/git`),

  getGitDiff: (
    projectId: string,
    params: {
      path: string;
      staged: boolean;
      status: string;
      fullContext?: boolean;
    },
  ) =>
    fetchJSON<{
      diffHtml: string;
      structuredPatch: Array<{
        oldStart: number;
        oldLines: number;
        newStart: number;
        newLines: number;
        lines: string[];
      }>;
      markdownHtml?: string;
    }>(`/projects/${projectId}/git/diff`, {
      method: "POST",
      body: JSON.stringify(params),
    }),

  // Inbox API
  getInbox: (projectId?: string) =>
    fetchJSON<InboxResponse>(
      projectId
        ? `/inbox?projectId=${encodeURIComponent(projectId)}`
        : "/inbox",
    ),

  // Global Sessions API
  getGlobalSessions: (params?: {
    project?: string;
    q?: string;
    after?: string;
    limit?: number;
    includeArchived?: boolean;
    pinned?: boolean;
    /** @deprecated Use `pinned`; accepted by older servers. */
    starred?: boolean;
    includeStats?: boolean;
    kind?: SessionKind;
    excludeKind?: SessionKind;
    /** Append pinned sessions that fall outside the ordinary page limit. */
    includePinned?: boolean;
    /**
     * Keep at least one session per project that was active within the last N
     * days, even if the global top-N cut it off.
     */
    projectCoverageDays?: number;
  }) => {
    const searchParams = new URLSearchParams();
    if (params?.project) searchParams.set("project", params.project);
    if (params?.q) searchParams.set("q", params.q);
    if (params?.after) searchParams.set("after", params.after);
    if (params?.limit) searchParams.set("limit", String(params.limit));
    if (params?.includeArchived) searchParams.set("includeArchived", "true");
    if (params?.pinned) searchParams.set("pinned", "true");
    else if (params?.starred) searchParams.set("starred", "true");
    if (params?.includeStats) searchParams.set("includeStats", "true");
    if (params?.kind) searchParams.set("kind", params.kind);
    if (params?.excludeKind)
      searchParams.set("excludeKind", params.excludeKind);
    if (params?.includePinned) searchParams.set("includePinned", "true");
    if (params?.projectCoverageDays)
      searchParams.set(
        "projectCoverageDays",
        String(params.projectCoverageDays),
      );
    const query = searchParams.toString();
    return fetchJSON<GlobalSessionsResponse>(
      query ? `/sessions?${query}` : "/sessions",
    );
  },
  getGlobalSessionStats: () =>
    fetchJSON<{
      stats: GlobalSessionStats;
    }>("/sessions/stats"),

  /** Full-text content search across sessions, a project, or one session. */
  search: (params: {
    q: string;
    project?: string;
    session?: string;
    limit?: number;
    sort?: SearchSort;
    /** Also match progress text folded behind a process summary. */
    includeFolded?: boolean;
  }) => {
    const searchParams = new URLSearchParams();
    searchParams.set("q", params.q);
    if (params.project) searchParams.set("project", params.project);
    if (params.session) searchParams.set("session", params.session);
    if (params.limit) searchParams.set("limit", String(params.limit));
    if (params.sort) searchParams.set("sort", params.sort);
    if (params.includeFolded) searchParams.set("includeFolded", "true");
    return fetchJSON<SearchResponse>(`/search?${searchParams.toString()}`);
  },

  // Auth API
  getAuthStatus: () => fetchJSON<AuthStatus>("/auth/status"),

  /** Enable auth with a password (fresh setup while auth is currently disabled) */
  enableAuth: (password: string) =>
    fetchJSON<{ success: boolean }>("/auth/enable", {
      method: "POST",
      body: JSON.stringify({ password }),
    }),

  /** Disable auth (requires authenticated session) */
  disableAuth: () =>
    fetchJSON<{ success: boolean }>("/auth/disable", {
      method: "POST",
    }).then((result) => {
      setAuthSessionToken(null);
      return result;
    }),

  /** @deprecated Use enableAuth instead */
  setupAccount: (password: string) =>
    establishAuthSession("/auth/setup", { password }),

  login: (password: string) =>
    establishAuthSession("/auth/login", { password }),

  logout: async () => {
    try {
      return await fetchJSON<{ success: boolean }>("/auth/logout", {
        method: "POST",
      });
    } finally {
      setAuthSessionToken(null);
    }
  },

  changePassword: (newPassword: string) =>
    fetchJSON<{ success: boolean }>("/auth/change-password", {
      method: "POST",
      body: JSON.stringify({ newPassword }),
    }),

  listAuthSessions: () =>
    fetchJSON<{ sessions: AuthSessionInfo[] }>("/auth/sessions"),

  revokeAuthSession: (id: string) =>
    fetchJSON<{ success: boolean }>(
      `/auth/sessions/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
      },
    ),

  logoutAllAuthSessions: (includeCurrent = false) =>
    fetchJSON<{
      success: boolean;
      signedOutCurrent: boolean;
      revokedCount?: number;
    }>("/auth/logout-all", {
      method: "POST",
      body: JSON.stringify({ includeCurrent }),
    }).then((result) => {
      if (result.signedOutCurrent) setAuthSessionToken(null);
      return result;
    }),

  createPairingToken: (label?: string) =>
    fetchJSON<PairingTokenResponse>("/auth/pairing/create", {
      method: "POST",
      body: JSON.stringify(label ? { label } : {}),
    }),

  redeemPairingToken: (token: string, deviceLabel?: string) =>
    establishAuthSession("/auth/pairing/redeem", {
      token,
      ...(deviceLabel ? { deviceLabel } : {}),
    }),

  /** Toggle unauthenticated localhost access (desktop token floor bypass) */
  setLocalhostAccess: (open: boolean) =>
    fetchJSON<{ success: boolean; localhostOpen: boolean }>(
      "/auth/localhost-access",
      {
        method: "POST",
        body: JSON.stringify({ open }),
      },
    ),

  // Recents API
  getRecents: (limit?: number) =>
    fetchJSON<{
      recents: Array<EnrichedRecentEntry>;
    }>(limit ? `/recents?limit=${limit}` : "/recents"),

  recordVisit: (sessionId: string, projectId: string) =>
    fetchJSON<{ recorded: boolean }>("/recents/visit", {
      method: "POST",
      body: JSON.stringify({ sessionId, projectId }),
    }),

  clearRecents: () =>
    fetchJSON<{ cleared: boolean }>("/recents", {
      method: "DELETE",
    }),

  // Onboarding API (first-run wizard state)
  getOnboardingStatus: () => fetchJSON<{ complete: boolean }>("/onboarding"),

  completeOnboarding: () =>
    fetchJSON<{ success: boolean }>("/onboarding/complete", {
      method: "POST",
    }),

  resetOnboarding: () =>
    fetchJSON<{ success: boolean }>("/onboarding/reset", {
      method: "POST",
    }),

  // Browser profiles API (device origin tracking)
  getBrowserProfiles: () =>
    fetchJSON<BrowserProfilesResponse>("/browser-profiles"),

  deleteBrowserProfile: (browserProfileId: string) =>
    fetchJSON<{ deleted: boolean }>(
      `/browser-profiles/${encodeURIComponent(browserProfileId)}`,
      { method: "DELETE" },
    ),

  // Server settings API (persistent server configuration)
  getServerSettings: () => fetchJSON<{ settings: ServerSettings }>("/settings"),

  getOhMyRouterThroughputBenchmark: () =>
    fetchJSON<OhMyRouterThroughputStatus>("/settings/ohmyrouter-throughput"),

  startOhMyRouterThroughputBenchmark: () =>
    fetchJSON<{ benchmark: OhMyRouterThroughputBenchmark }>(
      "/settings/ohmyrouter-throughput",
      { method: "POST" },
    ),

  updateServerSettings: (settings: Partial<ServerSettings>) =>
    fetchJSON<{ settings: ServerSettings }>("/settings", {
      method: "PUT",
      body: JSON.stringify(
        settings,
        // Preserve explicit clears for optional settings. The server treats null
        // and empty string as "clear this value", but plain JSON drops undefined keys.
        (_key, value) => (value === undefined ? null : value),
      ),
    }),

  getRemoteExecutors: () =>
    fetchJSON<{ executors: RemoteExecutorConfig[] }>(
      "/settings/remote-executors",
    ),

  updateRemoteExecutors: (executors: RemoteExecutorConfig[]) =>
    fetchJSON<{ executors: RemoteExecutorConfig[] }>(
      "/settings/remote-executors",
      {
        method: "PUT",
        body: JSON.stringify({ executors }),
      },
    ),

  testRemoteExecutor: (executor: RemoteExecutorConfig) =>
    fetchJSON<RemoteExecutorTestResult>("/settings/remote-executors/test", {
      method: "POST",
      body: JSON.stringify({ executor }),
    }),

  // Sharing API
  getSharingStatus: () => fetchJSON<{ configured: boolean }>("/sharing/status"),

  shareSession: (html: string, title?: string) =>
    fetchJSON<{ url: string }>("/sharing/upload", {
      method: "POST",
      body: JSON.stringify({ html, title }),
    }),

  // Read-only share links (frozen snapshot served at /share/:token)
  createSessionShareLink: (input: {
    projectId: string;
    sessionId: string;
    expiresIn: SessionShareExpiry;
    title?: string | null;
  }) =>
    fetchJSON<{ share: SessionShareRecord }>("/session-shares", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  listSessionShareLinks: (projectId: string, sessionId: string) =>
    fetchJSON<{ shares: SessionShareRecord[] }>(
      `/session-shares?${new URLSearchParams({ projectId, sessionId })}`,
    ),

  revokeSessionShareLink: (token: string) =>
    fetchJSON<{ ok: true }>(`/session-shares/${encodeURIComponent(token)}`, {
      method: "DELETE",
    }),
};

export interface RemoteExecutorTestResult {
  success: boolean;
  host: string;
  homeDir?: string;
  claudeAvailable?: boolean;
  claudeVersion?: string;
  localRootAvailable?: boolean;
  sharedRootAvailable?: boolean;
  sessionStorageMode?: "shared" | "ssh-replica";
  localProjectsDirAvailable?: boolean;
  localProjectsDirPermissionsSecure?: boolean;
  remoteProjectsDirAvailable?: boolean;
  remoteProjectsDirPermissionsSecure?: boolean;
  remoteSessionStoreLinked?: boolean;
  credentialStoragePrivate?: boolean;
  remoteClaudeConfigDirUnset?: boolean;
  error?: string;
  connectionTimeMs?: number;
}

/** Server-wide settings that persist across restarts */
export interface ServerSettings {
  /** Whether clients should register the service worker */
  serviceWorkerEnabled: boolean;
  /** Remote-only Claude Code executors and path mappings. */
  remoteExecutors?: RemoteExecutorConfig[];
  /** Allowed hostnames for host/origin validation. "*" = allow all, comma-separated = specific hosts. */
  allowedHosts?: string;
  /** Defaults applied when opening the new session form */
  newSessionDefaults?: NewSessionDefaults;
  /** Whether lifecycle webhook delivery is enabled */
  lifecycleWebhooksEnabled?: boolean;
  /** External webhook URL that receives lifecycle events */
  lifecycleWebhookUrl?: string;
  /** Optional bearer token used for lifecycle webhook delivery */
  lifecycleWebhookToken?: string;
  /** When true, include dryRun=true in lifecycle webhook payloads */
  lifecycleWebhookDryRun?: boolean;
}

export interface OhMyRouterThroughputResult {
  modelId: string;
  modelName: string;
  protocol: "openai-compatible" | "anthropic";
  testedAt: string;
  outputTokens?: number;
  tokenCountSource?: "reported" | "estimated";
  tokensPerSecond?: number;
  timeToFirstTokenMs?: number;
  generationDurationMs?: number;
  error?: string;
}

export interface OhMyRouterThroughputBenchmark {
  id: string;
  status: "running" | "completed" | "failed" | "interrupted";
  startedAt: string;
  completedAt?: string;
  totalModels: number;
  completedModels: number;
  results: OhMyRouterThroughputResult[];
  error?: string;
}

export interface OhMyRouterThroughputStatus {
  available: boolean;
  unavailableReason?: string;
  benchmark?: OhMyRouterThroughputBenchmark;
}
