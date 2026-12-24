import { dirname, join, relative } from "node:path";
import { SideConversationRequestSchema } from "@yep-anywhere/shared";
import {
  ALL_PERMISSION_MODES,
  type ContextCompactEvent,
  type ContextCumulativeUsage,
  type ContextStatusResponse,
  type ContextUsage,
  type GeneratedArtifactManifest,
  PI_THINKING_PREVIEW_MAX_LENGTH,
  type ProviderName,
  type SessionBranchState,
  type SlashCommand,
  type UrlProjectId,
  escalateContextWindow,
  getModelContextWindow,
  isUrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { readAgentCommandCache } from "../agent-commands/command-cache.js";
import { AgentCommandService } from "../agent-commands/service.js";
import {
  ArchiveError,
  type ArchivedSessionRecord,
  type SessionArchiveService,
} from "../archive/index.js";
import { usesMetadataOnlyArchive } from "../archive/policy.js";
import {
  type BridgeControllers,
  getAnyBridgeSessionView,
} from "../bridge-common/multi.js";
import {
  isActiveBridgeSessionView,
  isLiveBridgeSessionView,
} from "../bridge-common/session-state.js";
import type { FeishuDurableInbox } from "../channels/feishu/inbox.js";
import type { CodexBridgeController } from "../codex-bridge/types.js";
import {
  CodexEventSourceAdmissionError,
  type CodexEventStoreSource,
  CodexOverlayBudgetExceededError,
  CodexOverlayNotViableError,
  CodexProjectionCache,
  assessCanonicalOverlayViability,
  normalizeCodexEventStoreSources,
  overlayCanonicalCodexSessionMessages,
  overlayCodexProviderErrorMessages,
  selectCodexEventSourceWithCache,
  selectCodexProviderErrorEventSource,
} from "../codex-events/index.js";
import type {
  CodexAppServerHistoryReader,
  CodexForkBranchCandidate,
} from "../codex-history/CodexAppServerHistoryReader.js";
import type { CodexSessionCatalog } from "../codex-history/CodexSessionCatalog.js";
import type { CodexHistoryFallbackReason } from "../codex-history/types.js";
import type { SessionDisplayService } from "../display/SessionDisplayService.js";
import type { ISessionIndexService } from "../indexes/types.js";
import {
  type SessionInputResponseBody,
  SessionInteractionService,
} from "../interactions/SessionInteractionService.js";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import type { AgySessionScanner } from "../projects/agy-scanner.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import type { CursorSessionScanner } from "../projects/cursor-scanner.js";
import type { DshSessionScanner } from "../projects/dsh-scanner.js";
import type { GeminiSessionScanner } from "../projects/gemini-scanner.js";
import type { McodeSessionScanner } from "../projects/mcode-scanner.js";
import { canonicalizeProjectPath, encodeProjectId } from "../projects/paths.js";
import type { PiSessionScanner } from "../projects/pi-scanner.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { RecentsService } from "../recents/index.js";
import { EmbeddedRuntimeController } from "../runtime/EmbeddedRuntimeController.js";
import { parseCompactRequestBody } from "../runtime/compact-request.js";
import type { RuntimeController } from "../runtime/types.js";
import {
  type CodexNativeControlRequest,
  isCodexNativeControlMethod,
} from "../sdk/providers/codex-controls.js";
import { readPiCommandCache } from "../sdk/providers/pi-command-cache.js";
import type { PermissionMode, SDKMessage, UserMessage } from "../sdk/types.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import {
  type CreateSessionBody,
  type QueueSessionMessageBody,
  SessionCommandService,
  type StartSessionBody,
} from "../services/SessionCommandService.js";
import {
  ManualSessionTitleError,
  type SessionTitleService,
} from "../services/SessionTitleService.js";
import type { AgySessionReader } from "../sessions/agy-reader.js";
import { CodexSessionReader } from "../sessions/codex-reader.js";
import type { DshSessionReader } from "../sessions/dsh-reader.js";
import { cloneClaudeSession, cloneCodexSession } from "../sessions/fork.js";
import type { GeminiSessionReader } from "../sessions/gemini-reader.js";
import { projectSessionInspectorMessages } from "../sessions/inspector-projection.js";
import type { McodeSessionReader } from "../sessions/mcode-reader.js";
import {
  annotateBranchMessages,
  normalizeSession,
} from "../sessions/normalization.js";
import {
  type PaginationInfo,
  sliceAfterMessage,
  sliceAroundMessage,
  sliceAtCompactBoundaries,
} from "../sessions/pagination.js";
import { augmentPersistedSessionMessages } from "../sessions/persisted-augments.js";
import { getPersistedAskUserQuestionInputRequest } from "../sessions/persisted-pending-input.js";
import type { PiSessionReader } from "../sessions/pi-reader.js";
import { normalizeProviderGroup } from "../sessions/provider-groups.js";
import {
  type ProviderResolutionDeps,
  findSessionSummaryAcrossProviders,
  resolveSessionSources,
} from "../sessions/provider-resolution.js";
import { resolveSessionLifecycle } from "../sessions/session-lifecycle.js";
import {
  isLocatableSessionId,
  locateSession,
} from "../sessions/session-locator.js";
import {
  deriveSessionRuntime,
  pendingInputTypeFromProcess,
  pendingInputTypeFromRequest,
  presentRuntimeLastTurnStatus,
} from "../sessions/session-runtime.js";
import {
  findOwningRemoteExecutor,
  resolveSessionSourceFile,
} from "../sessions/session-source-file.js";
import type { ISessionReader } from "../sessions/types.js";
import { isUserPromptMessage } from "../sessions/user-prompt-message.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type {
  ContentBlock,
  Message,
  Project,
  SessionSummary,
} from "../supervisor/types.js";
import { UploadManager } from "../uploads/index.js";
import type { EventBus } from "../watcher/index.js";
import { conditionalJson } from "./conditional-json.js";
import { ServerTimingRecorder } from "./server-timing.js";
import { registerSessionDisplayRoutes } from "./session-display.js";

const SESSION_DETAIL_TIMING_NAMES = [
  "projectLookup",
  "bridgeView",
  "historyCapability",
  "summaryScan",
  "pageRead",
  "normalize",
  "canonicalSelect",
  "canonicalOverlay",
  "augment",
] as const;

function isCodexProviderName(
  provider: ProviderName | string | undefined,
): provider is "codex" | "codex-oss" {
  return provider === "codex" || provider === "codex-oss";
}

const CODEX_CANONICAL_MAX_ROLLOUT_BYTES = (() => {
  const configured = Number.parseInt(
    process.env.YEP_CODEX_CANONICAL_MAX_ROLLOUT_BYTES ?? "",
    10,
  );
  return Number.isFinite(configured) && configured > 0
    ? configured
    : 64 * 1024 * 1024;
})();

export interface SessionsDeps {
  sessionDisplayService?: SessionDisplayService;
  /** Composer command/skill lists (live process, cache, or skill scan). */
  agentCommandService?: AgentCommandService;
  runtimeController?: RuntimeController;
  /** Shared pending-input authority used by HTTP and channel adapters. */
  sessionInteractionService?: SessionInteractionService;
  /** Shared application boundary used by HTTP and channel adapters. */
  sessionCommandService?: SessionCommandService;
  supervisor: Supervisor;
  scanner: ProjectScanner;
  readerFactory: (project: Project) => ISessionReader;
  /** Resolves authenticated, opaque Feishu card links to provider sessions. */
  feishuInbox?: Pick<FeishuDurableInbox, "findByTempId">;
  externalTracker?: ExternalSessionTracker;
  notificationService?: NotificationService;
  sessionMetadataService?: SessionMetadataService;
  /** Explicit, user-triggered AI session title generation. */
  sessionTitleService?: Pick<SessionTitleService, "generateTitleManually">;
  eventBus?: EventBus;
  codexScanner?: CodexSessionScanner;
  codexSessionsDir?: string;
  /** Optional shared Codex reader factory for cross-provider session lookups */
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
  /** Read-only app-server history path for paginated Codex threads. */
  codexAppServerHistoryReader?: CodexAppServerHistoryReader;
  /** Provider-wide cheap Codex metadata and provider-resolution source. */
  codexSessionCatalog?: CodexSessionCatalog;
  /** Shared persisted summary cache used by context/status fallbacks. */
  sessionIndexService?: ISessionIndexService;
  geminiScanner?: GeminiSessionScanner;
  geminiSessionsDir?: string;
  /** Optional shared Gemini reader factory for cross-provider session lookups */
  geminiReaderFactory?: (projectPath: string) => GeminiSessionReader;
  piScanner?: PiSessionScanner;
  piSessionsDir?: string;
  piReaderFactory?: (projectPath: string) => PiSessionReader;
  cursorScanner?: CursorSessionScanner;
  mcodeScanner?: McodeSessionScanner;
  agyScanner?: AgySessionScanner;
  dshScanner?: DshSessionScanner;
  mcodeReaderFactory?: (projectPath: string) => McodeSessionReader;
  agyReaderFactory?: (projectPath: string) => AgySessionReader;
  dshReaderFactory?: (projectPath: string) => DshSessionReader;
  /** Server-wide settings service */
  serverSettingsService?: ServerSettingsService;
  /** ModelInfoService for context window lookups */
  modelInfoService?: ModelInfoService;
  /** RecentsService for repairing stale projectId entries on resume */
  recentsService?: RecentsService;
  /** Codex bridge for externally launched `codex --remote` TUI sessions. */
  codexBridgeService?: CodexBridgeController;
  /** Ordered, independently sequenced canonical journals for persisted refresh. */
  codexEventStoreSources?: readonly CodexEventStoreSource[];
  /** Process-level projection cache for incremental canonical replay. */
  codexProjectionCache?: CodexProjectionCache;
  /**
   * Soft time budget for the canonical overlay's own work, in ms.
   *
   * Bounds the artifact scan plus the projection, measured from after the
   * journal replay. Injectable so the boundary is testable without sleeping for
   * the production default.
   */
  canonicalOverlayBudgetMs?: number;
  /** Reads restart-safe generated manifests from the managed upload root. */
  generatedArtifactUploadManager?: Pick<
    UploadManager,
    "listReplayableGeneratedArtifacts"
  >;
  /** Physical cold-archive service for moving old provider JSONL files away from hot scan paths. */
  sessionArchiveService?: SessionArchiveService;
  /** Claude projects directory, used to synthesize file-change invalidation events after moves. */
  claudeProjectsDir?: string;
}

function getSessionPermissionModeState(
  deps: SessionsDeps,
  sessionId: string,
  process:
    | {
        permissionMode?: PermissionMode;
        modeVersion?: number;
      }
    | null
    | undefined,
): { permissionMode?: PermissionMode; modeVersion?: number } {
  const processMode = process?.permissionMode;
  const permissionMode =
    processMode ?? deps.sessionMetadataService?.getPermissionMode?.(sessionId);
  if (!permissionMode) return {};

  return {
    permissionMode,
    modeVersion: processMode ? (process?.modeVersion ?? 0) : 0,
  };
}

function isPermissionMode(value: unknown): value is PermissionMode {
  return (
    typeof value === "string" &&
    ALL_PERMISSION_MODES.includes(value as PermissionMode)
  );
}

type BridgeSessionView = Awaited<
  ReturnType<CodexBridgeController["getSessionView"]>
>;

function bridgeControllers(
  deps: Pick<SessionsDeps, "codexBridgeService">,
): BridgeControllers {
  return [deps.codexBridgeService];
}

async function getBridgeSessionView(
  deps: Pick<SessionsDeps, "codexBridgeService">,
  sessionId: string,
): Promise<NonNullable<BridgeSessionView> | null> {
  return getAnyBridgeSessionView(bridgeControllers(deps), sessionId);
}

function isLiveAnyBridgeSessionView(
  view: NonNullable<BridgeSessionView>,
): boolean {
  return isLiveBridgeSessionView(view);
}

function deferPiProcessContent(
  content: string | ContentBlock[],
  options: { deferMedia?: boolean; deferThinking?: boolean },
): string | ContentBlock[] {
  if (
    typeof content === "string" ||
    (!options.deferMedia && !options.deferThinking)
  ) {
    return content;
  }

  return content.flatMap((block) => {
    if (!block || typeof block !== "object") return [block];
    if (options.deferThinking && block.type === "thinking") {
      // Mirror the persisted read: keep a bounded preview so the reasoning row
      // still exists and can be expanded through an explicit detail request.
      const thinking = typeof block.thinking === "string" ? block.thinking : "";
      if (thinking.length <= PI_THINKING_PREVIEW_MAX_LENGTH) return [block];
      return [
        {
          ...block,
          thinking: thinking.slice(0, PI_THINKING_PREVIEW_MAX_LENGTH),
          deferred: true,
          thinkingLength: thinking.length,
        },
      ];
    }
    if (
      options.deferMedia &&
      (block.type === "image" || block.type === "input_image")
    ) {
      const {
        data: _data,
        image_url: _imageUrl,
        imageUrl: _imageUrlCamel,
        ...withoutInlineMedia
      } = block;
      return [{ ...withoutInlineMedia, deferred: true }];
    }
    return [block];
  });
}

function sdkMessagesToClientMessages(
  sdkMessages: SDKMessage[],
  options: {
    model?: string;
    provider?: ProviderName;
    deferMedia?: boolean;
    deferThinking?: boolean;
  } = {},
): Message[] {
  const messages: Message[] = [];
  let pendingUserMessage: Message | null = null;

  for (const msg of sdkMessages) {
    // Only include user and assistant messages with content
    if (
      (msg.type === "user" || msg.type === "assistant") &&
      msg.message?.content
    ) {
      const rawContent = msg.message.content;
      // Both user and assistant messages can have string or array content.
      // User messages with tool_result blocks have array content that must be preserved.
      // Assistant messages need ContentBlock[] format for preprocessMessages to render.
      let content: string | ContentBlock[];
      if (typeof rawContent === "string") {
        // String content: keep as-is for user messages, wrap in text block for assistant
        content =
          msg.type === "user"
            ? rawContent
            : [{ type: "text" as const, text: rawContent }];
      } else if (Array.isArray(rawContent)) {
        // Array content: pass through as ContentBlock[] for both user and assistant
        content = rawContent as ContentBlock[];
        if (options.provider === "pi") {
          content = deferPiProcessContent(content, options);
        }
      } else {
        // Unknown content type - skip this message
        continue;
      }

      messages.push({
        id: msg.uuid ?? `msg-${Date.now()}-${messages.length}`,
        type: msg.type,
        role: msg.type as "user" | "assistant",
        content,
        timestamp:
          typeof msg.timestamp === "string" && msg.timestamp.trim().length > 0
            ? msg.timestamp
            : new Date().toISOString(),
      });

      const latest = messages[messages.length - 1];
      if (latest && isUserPromptMessage(latest)) {
        pendingUserMessage = latest;
      }
      continue;
    }

    const contextUsage = extractCodexTurnContextUsage(msg, options);
    if (contextUsage && pendingUserMessage) {
      pendingUserMessage.contextBefore = contextUsage;
      if (msg.subtype === "turn_complete") {
        pendingUserMessage = null;
      }
    }
  }
  return messages;
}

function extractCodexTurnContextUsage(
  msg: SDKMessage,
  options: { model?: string; provider?: ProviderName },
): ContextUsage | undefined {
  if (
    (options.provider !== "codex" && options.provider !== "codex-oss") ||
    msg.type !== "system" ||
    (msg.subtype !== "turn_usage" && msg.subtype !== "turn_complete")
  ) {
    return undefined;
  }

  const usage = msg.usage as
    | {
        input_tokens?: unknown;
        output_tokens?: unknown;
        cached_input_tokens?: unknown;
        model_context_window?: unknown;
      }
    | undefined;
  if (typeof usage?.input_tokens !== "number" || usage.input_tokens <= 0) {
    return undefined;
  }

  const contextWindow =
    typeof usage.model_context_window === "number" &&
    usage.model_context_window > 0
      ? usage.model_context_window
      : getModelContextWindow(options.model, options.provider);
  const result: ContextUsage = {
    inputTokens: usage.input_tokens,
    percentage: Math.min(
      100,
      Math.round((usage.input_tokens / contextWindow) * 100),
    ),
    contextWindow,
  };

  if (typeof usage.output_tokens === "number" && usage.output_tokens > 0) {
    result.outputTokens = usage.output_tokens;
  }
  if (
    typeof usage.cached_input_tokens === "number" &&
    usage.cached_input_tokens > 0
  ) {
    result.cacheReadTokens = usage.cached_input_tokens;
  }

  return result;
}

/**
 * Compute compaction overhead from SDK messages.
 * Same logic as computeCompactionOverhead in reader.ts but for SDKMessage type.
 */
function computeSDKCompactionOverhead(sdkMessages: SDKMessage[]): number {
  // Find the last compact_boundary with compactMetadata
  let lastCompactIdx = -1;
  let preTokens = 0;

  for (let i = sdkMessages.length - 1; i >= 0; i--) {
    const msg = sdkMessages[i];
    if (msg?.type === "system" && msg.subtype === "compact_boundary") {
      const metadata = (msg as { compactMetadata?: { preTokens?: number } })
        .compactMetadata;
      if (metadata?.preTokens) {
        lastCompactIdx = i;
        preTokens = metadata.preTokens;
        break;
      }
    }
  }

  if (lastCompactIdx === -1) return 0;

  // Find last assistant message before compaction with non-zero usage
  for (let i = lastCompactIdx - 1; i >= 0; i--) {
    const msg = sdkMessages[i];
    if (msg?.type === "assistant" && msg.usage) {
      const usage = msg.usage as {
        input_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
      };
      const total =
        (usage.input_tokens ?? 0) +
        (usage.cache_read_input_tokens ?? 0) +
        (usage.cache_creation_input_tokens ?? 0);
      if (total > 0) {
        const overhead = preTokens - total;
        return overhead > 0 ? overhead : 0;
      }
    }
  }

  return 0;
}

/**
 * Extract context usage from SDK messages.
 * Finds the last assistant message with usage data; for Codex providers the
 * usage lives on live `system/turn_usage` and final `system/turn_complete`
 * messages instead.
 *
 * @param sdkMessages - SDK messages to search
 * @param model - Model ID for determining context window size
 * @param provider - Provider for model-less context-window fallback
 */
function extractContextUsageFromSDKMessages(
  sdkMessages: SDKMessage[],
  model: string | undefined,
  provider?: ProviderName,
  resolveContextWindow?: (
    model: string | undefined,
    provider?: ProviderName,
  ) => number,
): ContextUsage | undefined {
  const contextWindowSize = resolveContextWindow
    ? resolveContextWindow(model, provider)
    : getModelContextWindow(model, provider);

  const isCodexProvider = provider === "codex" || provider === "codex-oss";

  // Compute compaction overhead for Claude sessions
  const overhead = isCodexProvider
    ? 0
    : computeSDKCompactionOverhead(sdkMessages);

  // Find the last message with usage data (iterate backwards)
  for (let i = sdkMessages.length - 1; i >= 0; i--) {
    const msg = sdkMessages[i];
    if (!msg) continue;
    // Codex attaches usage to system lifecycle messages, not assistant messages.
    const carriesUsage =
      msg.type === "assistant" ||
      (isCodexProvider &&
        msg.type === "system" &&
        ((msg as { subtype?: string }).subtype === "turn_usage" ||
          (msg as { subtype?: string }).subtype === "turn_complete"));
    if (carriesUsage && msg.usage) {
      const usage = msg.usage as {
        input_tokens?: number;
        output_tokens?: number;
        cached_input_tokens?: number;
        cache_read_input_tokens?: number;
        cache_creation_input_tokens?: number;
        model_context_window?: number;
      };

      // Codex context meter is based on fresh input tokens from the latest turn.
      // Legacy non-Codex paths continue to include cached+creation tokens.
      const rawInputTokens = isCodexProvider
        ? (usage.input_tokens ?? 0)
        : (usage.input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0);

      // Skip messages with zero input tokens (incomplete streaming messages)
      if (rawInputTokens === 0) {
        continue;
      }

      // Apply compaction overhead correction
      const inputTokens = rawInputTokens + overhead;

      // Codex lifecycle usage carries the SDK-reported context window; prefer
      // it over the model-table fallback.
      const effectiveContextWindow =
        usage.model_context_window && usage.model_context_window > 0
          ? usage.model_context_window
          : contextWindowSize;

      const percentage = Math.round(
        (inputTokens / effectiveContextWindow) * 100,
      );

      const result: ContextUsage = {
        inputTokens,
        percentage,
        contextWindow: effectiveContextWindow,
      };

      // Add optional fields if available
      if (usage.output_tokens !== undefined && usage.output_tokens > 0) {
        result.outputTokens = usage.output_tokens;
      }
      if (isCodexProvider) {
        if (
          usage.cached_input_tokens !== undefined &&
          usage.cached_input_tokens > 0
        ) {
          result.cacheReadTokens = usage.cached_input_tokens;
        }
      } else if (
        usage.cache_read_input_tokens !== undefined &&
        usage.cache_read_input_tokens > 0
      ) {
        result.cacheReadTokens = usage.cache_read_input_tokens;
      }
      if (
        usage.cache_creation_input_tokens !== undefined &&
        usage.cache_creation_input_tokens > 0
      ) {
        result.cacheCreationTokens = usage.cache_creation_input_tokens;
      }

      return result;
    }
  }
  return undefined;
}

interface ArchiveTarget {
  project: Project;
  summary: SessionSummary | null;
  provider: ProviderName | string | undefined;
  sessionFilePath: string;
}

/**
 * Resolve the reader that actually owns `sessionId`.
 *
 * A project id is derived purely from the working directory, so a single path
 * can host sessions from several providers (e.g. Claude + Codex + Pi under
 * the same repo). `readerFactory(project)` only yields the project's primary
 * provider reader, which returns nothing for a session owned by a different
 * provider. Resolve the owning provider's reader by session instead, falling
 * back to the primary.
 */
async function resolveReaderForSession(
  deps: SessionsDeps,
  project: Project,
  sessionId: string,
): Promise<ISessionReader> {
  const preferredProvider = deps.sessionMetadataService?.getProvider(sessionId);
  const resolved = await findSessionSummaryAcrossProviders(
    project,
    sessionId,
    project.id,
    toProviderResolutionDeps(deps),
    preferredProvider,
  );
  if (resolved) return resolved.source.reader;
  if (preferredProvider === "agy" && deps.agyReaderFactory) {
    return deps.agyReaderFactory(project.path);
  }
  return deps.readerFactory(project);
}

function toProviderResolutionDeps(deps: SessionsDeps): ProviderResolutionDeps {
  return {
    readerFactory: deps.readerFactory,
    sessionIndexService: deps.sessionIndexService,
    sessionMetadataService: deps.sessionMetadataService,
    codexSessionsDir: deps.codexSessionsDir,
    codexReaderFactory: deps.codexReaderFactory,
    geminiSessionsDir: deps.geminiSessionsDir,
    geminiReaderFactory: deps.geminiReaderFactory,
    geminiHashToCwd: deps.geminiScanner?.getHashToCwd(),
    piSessionsDir: deps.piSessionsDir,
    piReaderFactory: deps.piReaderFactory,
    mcodeReaderFactory: deps.mcodeReaderFactory,
    agyReaderFactory: deps.agyReaderFactory,
    dshReaderFactory: deps.dshReaderFactory,
  };
}

async function resolveArchiveTarget(
  deps: SessionsDeps,
  sessionId: string,
): Promise<ArchiveTarget | null> {
  const projects = await deps.scanner.listProjects();
  const preferredProvider = deps.sessionMetadataService?.getProvider(sessionId);

  for (const project of projects) {
    const resolved = await findSessionSummaryAcrossProviders(
      project,
      sessionId,
      project.id,
      toProviderResolutionDeps(deps),
      preferredProvider,
    );
    if (!resolved) continue;

    const sessionFilePath = await findArchiveSessionFilePath(
      project,
      resolved.source.reader,
      resolved.source.sessionDir,
      sessionId,
    );
    if (!sessionFilePath) continue;

    return {
      project,
      summary: resolved.summary,
      provider: resolved.summary.provider ?? resolved.source.provider,
      sessionFilePath,
    };
  }

  return null;
}

function findArchiveSessionFilePath(
  project: Project,
  reader: ISessionReader,
  sourceSessionDir: string,
  sessionId: string,
): Promise<string | null> {
  return resolveSessionSourceFile(project, reader, sourceSessionDir, sessionId);
}

function archiveHttpStatus(error: ArchiveError): 400 | 404 | 409 | 500 {
  switch (error.code) {
    case "unsupported_provider":
      return 400;
    case "session_not_found":
    case "not_archived":
      return 404;
    case "already_archived":
    case "restore_conflict":
      return 409;
    case "archive_failed":
    case "restore_failed":
      return 500;
  }
}

function emitArchiveFileEvents(
  deps: SessionsDeps,
  record: ArchivedSessionRecord,
  changeType: "create" | "delete",
): void {
  if (!deps.eventBus) return;

  const providerRoot =
    record.provider === "cursor"
      ? dirname(record.files[0]?.originalPath ?? "")
      : record.provider === "codex"
        ? deps.codexSessionsDir
        : record.provider === "pi"
          ? deps.piSessionsDir
          : deps.claudeProjectsDir;
  if (!providerRoot) return;

  for (const file of record.files) {
    if (file.kind !== "session") continue;
    deps.eventBus.emit({
      type: "file-change",
      provider: record.provider,
      path: file.directory
        ? join(file.originalPath, "store.db")
        : file.originalPath,
      relativePath: relative(
        providerRoot,
        file.directory
          ? join(file.originalPath, "store.db")
          : file.originalPath,
      ),
      changeType,
      timestamp: new Date().toISOString(),
      fileType: "session",
    });
  }
}

/**
 * Record that Yep started this session, and where.
 *
 * The project is persisted as the reverse index behind
 * `GET /api/sessions/:sessionId/locate`: without it, resolving a bare session
 * id means scanning every project with every provider reader. This is the only
 * point in the request where the session id and its project are both known for
 * certain, and `project` is already post-recovery, so a stale projectId from
 * the URL never gets persisted.
 */
async function recordYepSessionOrigin(
  deps: SessionsDeps,
  sessionId: string,
  project: Project,
): Promise<void> {
  if (!deps.sessionMetadataService) return;

  await deps.sessionMetadataService.setCreatedBy(sessionId, "yep");
  await deps.sessionMetadataService.setProjectLocation(
    sessionId,
    project.id,
    project.path,
  );
  deps.eventBus?.emit({
    type: "session-metadata-changed",
    sessionId,
    projectId: project.id,
    timestamp: new Date().toISOString(),
  });
}

export function createSessionsRoutes(deps: SessionsDeps): Hono {
  const routes = new Hono();
  const codexEventStoreSources = normalizeCodexEventStoreSources(
    deps.codexEventStoreSources ?? [],
  );
  const codexProjectionCache =
    deps.codexProjectionCache ?? new CodexProjectionCache();
  /**
   * Bounds the canonical overlay's own work. Deliberately not a bound on the
   * whole canonical phase: journal replay precedes it and cannot be interrupted,
   * so charging replay here only ever converted a slow load into no canonical
   * view at all.
   */
  const canonicalOverlayBudgetMs = Math.max(
    1,
    deps.canonicalOverlayBudgetMs ?? 2_000,
  );
  const generatedArtifactUploadManager =
    deps.generatedArtifactUploadManager ?? new UploadManager();
  const runtimeController =
    deps.runtimeController ?? new EmbeddedRuntimeController(deps.supervisor);

  /**
   * The `/` list for the input. Live from the provider when a process runs;
   * for Pi, the last list Pi reported for this directory otherwise, so an idle
   * session still offers its commands (sending one resumes the session).
   */
  const loadSlashCommands = async (
    process:
      | { id: string; supportsDynamicCommands?: boolean }
      | null
      | undefined,
    provider: string | undefined,
    projectPath: string,
  ): Promise<SlashCommand[] | null> => {
    if (process?.supportsDynamicCommands) {
      const live = await runtimeController
        .getSupportedCommands(process.id)
        // A provider that is still starting (Pi before its RPC is ready)
        // must not fail the whole session load; init carries the list.
        .catch(() => null);
      if (live) return live;
    }
    if (provider === "pi") {
      return readPiCommandCache(projectPath).catch(() => null);
    }
    if (
      provider === "mcode" ||
      provider === "cursor" ||
      provider === "agy" ||
      provider === "dsh"
    ) {
      return readAgentCommandCache(provider, projectPath).catch(() => null);
    }
    return null;
  };
  const agentCommandService =
    deps.agentCommandService ?? new AgentCommandService();
  const sessionInteractionService =
    deps.sessionInteractionService ??
    new SessionInteractionService({
      runtimeController,
      codexBridgeService: deps.codexBridgeService,
      sessionMetadataService: deps.sessionMetadataService,
      eventBus: deps.eventBus,
    });
  const sessionCommandService =
    deps.sessionCommandService ??
    new SessionCommandService({
      runtimeController,
      scanner: deps.scanner,
      readerFactory: deps.readerFactory,
      sessionInteractionService,
      sessionMetadataService: deps.sessionMetadataService,
      eventBus: deps.eventBus,
      serverSettingsService: deps.serverSettingsService,
      modelInfoService: deps.modelInfoService,
      recentsService: deps.recentsService,
      codexSessionsDir: deps.codexSessionsDir,
      codexReaderFactory: deps.codexReaderFactory,
      geminiScanner: deps.geminiScanner,
      geminiSessionsDir: deps.geminiSessionsDir,
      geminiReaderFactory: deps.geminiReaderFactory,
      piSessionsDir: deps.piSessionsDir,
      piReaderFactory: deps.piReaderFactory,
      mcodeReaderFactory: deps.mcodeReaderFactory,
      agyReaderFactory: deps.agyReaderFactory,
      dshReaderFactory: deps.dshReaderFactory,
    });
  const getCodexReader = (projectPath: string): CodexSessionReader | null =>
    deps.codexReaderFactory?.(projectPath) ??
    (deps.codexSessionsDir
      ? new CodexSessionReader({
          sessionsDir: deps.codexSessionsDir,
          projectPath,
        })
      : null);
  const getCodexForkBranchState = async (
    project: Project,
    sessionId: string,
    currentSummary: SessionSummary,
    selectedBranchId?: string,
  ): Promise<SessionBranchState | undefined> => {
    const historyReader = deps.codexAppServerHistoryReader;
    const catalog = deps.codexSessionCatalog;
    if (
      !historyReader ||
      typeof historyReader.getForkBranchState !== "function" ||
      !catalog ||
      typeof catalog.getSnapshot !== "function" ||
      !isCodexProviderName(currentSummary.provider)
    ) {
      return undefined;
    }

    const projectPath = canonicalizeProjectPath(project.path);
    const candidates = new Map<string, CodexForkBranchCandidate>();
    const snapshot = await catalog.getSnapshot().catch(() => null);
    for (const summary of snapshot?.byProjectPath.get(projectPath) ?? []) {
      if (!isCodexProviderName(summary.provider)) continue;
      candidates.set(summary.id, {
        id: summary.id,
        forkParentSessionId: summary.forkParentSessionId,
        createdAt: summary.createdAt,
        updatedAt: summary.updatedAt,
        provider: summary.provider,
      });
    }

    // Native `forkedFromId` wins. The sidecar supplies first-prompt forks,
    // where Codex must use thread/start and therefore has no native parent.
    for (const [candidateId, metadata] of Object.entries(
      deps.sessionMetadataService?.getAllMetadata() ?? {},
    )) {
      if (
        !metadata.forkParentSessionId ||
        !isCodexProviderName(metadata.provider) ||
        !metadata.projectPath ||
        canonicalizeProjectPath(metadata.projectPath) !== projectPath
      ) {
        continue;
      }
      const existing = candidates.get(candidateId);
      candidates.set(candidateId, {
        id: candidateId,
        forkParentSessionId:
          existing?.forkParentSessionId ?? metadata.forkParentSessionId,
        forkTargetMessageId:
          existing?.forkTargetMessageId ?? metadata.forkTargetMessageId,
        createdAt: existing?.createdAt,
        updatedAt: existing?.updatedAt,
        provider: existing?.provider ?? metadata.provider,
      });
    }

    const currentMetadata = deps.sessionMetadataService?.getMetadata(sessionId);
    const current = candidates.get(sessionId);
    candidates.set(sessionId, {
      id: sessionId,
      forkParentSessionId:
        current?.forkParentSessionId ??
        currentMetadata?.forkParentSessionId ??
        currentSummary.forkParentSessionId,
      forkTargetMessageId:
        current?.forkTargetMessageId ?? currentMetadata?.forkTargetMessageId,
      createdAt: current?.createdAt ?? currentSummary.createdAt,
      updatedAt: current?.updatedAt ?? currentSummary.updatedAt,
      provider: current?.provider ?? currentSummary.provider,
    });
    return historyReader.getForkBranchState(
      sessionId,
      [...candidates.values()],
      selectedBranchId,
    );
  };
  registerSessionDisplayRoutes(routes, {
    displayService: deps.sessionDisplayService,
    scanner: deps.scanner,
    providerResolution: toProviderResolutionDeps(deps),
    codexAppServerHistoryReader: deps.codexAppServerHistoryReader,
    getCanonicalSessionId: (sessionId) =>
      deps.sessionMetadataService?.getCanonicalSessionId?.(sessionId) ??
      sessionId,
    getPersistedProvider: (sessionId) =>
      deps.sessionMetadataService?.getProvider(sessionId),
    getBranchState: getCodexForkBranchState,
    getRuntimeState: async (sessionId) => {
      // A runtime that cannot be asked is not proof that nothing runs. Say
      // so instead of reporting the session as unowned.
      let runtimeUnavailable = false;
      const [process, bridgeView] = await Promise.all([
        runtimeController
          .getProcessSnapshotForSession(sessionId)
          .catch((error: unknown) => {
            runtimeUnavailable = true;
            getLogger().warn(
              { err: error, sessionId },
              "Runtime state unavailable for session display",
            );
            return null;
          }),
        getBridgeSessionView(deps, sessionId),
      ]);
      const pendingInputRequest = await sessionCommandService.getPendingInput(
        sessionId,
        { processSnapshot: process },
      );
      const externalActive =
        (deps.externalTracker?.isExternal(sessionId) ?? false) ||
        (bridgeView !== null && isActiveBridgeSessionView(bridgeView));
      const lifecycle = resolveSessionLifecycle({
        process,
        pendingInput: pendingInputRequest !== null,
        externalActive,
        externalActivity:
          bridgeView?.activity ??
          deps.externalTracker?.getExternalActivity?.(sessionId),
        runtimeUnavailable,
      });
      return {
        provider: process?.provider ?? bridgeView?.session.provider,
        projectId: process?.projectId ?? bridgeView?.session.projectId,
        owner: lifecycle.runtime.ownership.owner,
        toolsMayBeActive: lifecycle.toolsMayBeActive,
        pendingInputRequest,
        ...(process
          ? {
              processState: process.state,
              hasPendingBackgroundWork:
                lifecycle.runtime.hasPendingBackgroundWork === true,
              ...(lifecycle.runtime.backgroundWork &&
              lifecycle.runtime.backgroundWork.length > 0
                ? { backgroundWork: lifecycle.runtime.backgroundWork }
                : {}),
              ...(process.lastTurnOutcome
                ? { lastTurnOutcome: process.lastTurnOutcome }
                : {}),
            }
          : {}),
        ...(runtimeUnavailable ? { runtimeUnavailable } : {}),
      };
    },
  });
  // GET /api/archive/sessions - List physically archived sessions.
  routes.get("/archive/sessions", (c) => {
    if (!deps.sessionArchiveService) {
      return c.json({ error: "Session archive service not available" }, 503);
    }
    return c.json({
      archiveDir: deps.sessionArchiveService.getArchiveDir(),
      sessions: deps.sessionArchiveService.listArchivedSessions(),
    });
  });

  // GET /api/archive/sessions/:sessionId - Get one archived session manifest record.
  routes.get("/archive/sessions/:sessionId", (c) => {
    if (!deps.sessionArchiveService) {
      return c.json({ error: "Session archive service not available" }, 503);
    }
    const record = deps.sessionArchiveService.getArchivedSession(
      c.req.param("sessionId"),
    );
    if (!record) {
      return c.json({ error: "Archived session not found" }, 404);
    }
    return c.json({ session: record });
  });

  // GET /api/sessions/:sessionId/locate - Resolve a bare session id to its
  // owning project.
  //
  // Every other read path is keyed by projectId + sessionId, so an id on its
  // own (copied from the UI, pasted into an agent running elsewhere, quoted in
  // a bug report) is not addressable. This is the one route that turns one
  // back into a location.
  routes.get("/sessions/:sessionId/locate", async (c) => {
    const requestedSessionId = c.req.param("sessionId");
    const opaqueFeishuReference = /^feishu-[a-f0-9]{32}$/.test(
      requestedSessionId,
    );
    const inboxRecord = opaqueFeishuReference
      ? deps.feishuInbox?.findByTempId(requestedSessionId)
      : undefined;
    if (opaqueFeishuReference && !inboxRecord?.sessionId) {
      return c.json({ error: "Session not found" }, 404);
    }
    const sessionId = inboxRecord?.sessionId ?? requestedSessionId;
    const location = await locateSession(deps, sessionId);
    if (!location) {
      return c.json({ error: "Session not found" }, 404);
    }
    return c.json({
      session: {
        ...location,
        requestedSessionId,
      },
    });
  });

  // GET /api/projects/:projectId/sessions/:sessionId/source-file - Physical
  // provider file backing this session.
  //
  // "Copy session info" hands a session to an agent on another machine. A bare
  // id plus a UI link is not openable there, and the client cannot derive the
  // path: each provider has its own layout, and only the owning reader knows
  // it. Resolved on demand so session lists never pay a filesystem stat per row.
  routes.get(
    "/projects/:projectId/sessions/:sessionId/source-file",
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      const requestedSessionId = c.req.param("sessionId");
      if (!isLocatableSessionId(requestedSessionId)) {
        return c.json({ error: "Invalid session id" }, 400);
      }
      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) {
        return c.json({ error: "Project not found" }, 404);
      }
      // Mirrors the detail route: a page can still carry a provider's
      // temporary bootstrap id after it was swapped for the durable one.
      const sessionId =
        deps.sessionMetadataService?.getCanonicalSessionId?.(
          requestedSessionId,
        ) ?? requestedSessionId;

      const reader = await resolveReaderForSession(deps, project, sessionId);
      const path = await resolveSessionSourceFile(
        project,
        reader,
        project.sessionDir,
        sessionId,
      );
      const executor = path
        ? findOwningRemoteExecutor(
            path,
            deps.serverSettingsService?.getSetting("remoteExecutors"),
          )
        : undefined;

      return c.json({
        path,
        ...(executor && { remoteHost: executor.host }),
      });
    },
  );

  // GET /api/projects/:projectId/agent-commands?provider=&sessionId= -
  // Commands and skills for the composer. Works without a session (new
  // session form) and for idle sessions; a running process answers live.
  routes.get("/projects/:projectId/agent-commands", async (c) => {
    const projectId = c.req.param("projectId");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    const provider = c.req.query("provider")?.trim();
    if (!provider) {
      return c.json({ error: "provider is required" }, 400);
    }
    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }
    const sessionId = c.req.query("sessionId")?.trim() || undefined;
    const process = sessionId
      ? await runtimeController
          .getProcessSnapshotForSession(sessionId)
          .catch(() => null)
      : null;
    const liveProcess = process?.provider === provider ? process : null;
    const listing = await agentCommandService.list(provider, project.path, {
      ...(liveProcess?.supportsDynamicCommands
        ? {
            liveCommands: () =>
              runtimeController.getSupportedCommands(liveProcess.id),
            liveCommandsUpdatedAt: liveProcess.startedAt,
          }
        : {}),
      ...(liveProcess && provider === "codex" && sessionId
        ? {
            liveCodexSkills: async () => {
              const result = await runtimeController.executeCodexControl({
                sessionId,
                request: { control: "skills/list" },
              });
              if (!result.ok) throw new Error(result.error.message);
              return result.data;
            },
          }
        : {}),
    });
    return c.json(listing);
  });

  // GET /api/projects/:projectId/sessions/:sessionId/agents - Get agent mappings
  // Used to find agent sessions for pending Tasks on page reload
  routes.get("/projects/:projectId/sessions/:sessionId/agents", async (c) => {
    const projectId = c.req.param("projectId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    const sessionId = c.req.param("sessionId");
    const reader = await resolveReaderForSession(deps, project, sessionId);
    const mappings = await reader.getAgentMappings(sessionId);

    return c.json({ mappings });
  });

  // GET /api/projects/:projectId/sessions/:sessionId/agents/:agentId - Get agent session content
  // Used for lazy-loading completed Tasks
  routes.get(
    "/projects/:projectId/sessions/:sessionId/agents/:agentId",
    async (c) => {
      const projectId = c.req.param("projectId");
      const agentId = c.req.param("agentId");
      const sessionId = c.req.param("sessionId");

      // Validate projectId format at API boundary
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }

      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) {
        return c.json({ error: "Project not found" }, 404);
      }

      const reader = await resolveReaderForSession(deps, project, sessionId);
      const agentSession = await reader.getAgentSession(agentId, sessionId);

      if (!agentSession) {
        return c.json({ error: "Agent session not found" }, 404);
      }

      // Agent transcripts use the same renderers as the parent session, so
      // apply the complete persisted augmentation pipeline, not Markdown only.
      await augmentPersistedSessionMessages(agentSession.messages);

      return c.json(agentSession);
    },
  );

  // Resolve the provider through the root conversation, then read only a
  // verified descendant. A child itself is absent from top-level summaries.
  routes.get(
    "/projects/:projectId/sessions/:sessionId/agent-tree/:agentId",
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) return c.json({ error: "Project not found" }, 404);

      const rootSessionId = c.req.param("sessionId");
      const reader = await resolveReaderForSession(
        deps,
        project,
        rootSessionId,
      );
      const agentSession = await reader.getAgentSessionInTree?.(
        c.req.param("agentId"),
        rootSessionId,
        {
          includeInheritedContext:
            c.req.query("includeInheritedContext") === "true",
        },
      );
      if (!agentSession) {
        return c.json({ error: "Agent session not found" }, 404);
      }
      await augmentPersistedSessionMessages(agentSession.messages);
      if (agentSession.inheritedMessages) {
        await augmentPersistedSessionMessages(agentSession.inheritedMessages);
      }
      return c.json(agentSession);
    },
  );

  // GET /api/projects/:projectId/sessions/:sessionId/swarm - Read-only native Swarm board & member snapshot
  routes.get("/projects/:projectId/sessions/:sessionId/swarm", async (c) => {
    const projectId = c.req.param("projectId");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) return c.json({ error: "Project not found" }, 404);

    const requestedSessionId = c.req.param("sessionId");
    const process =
      await runtimeController.getProcessSnapshotForSession(requestedSessionId);
    const liveProcess = process?.projectId === projectId ? process : undefined;
    const sessionId =
      liveProcess?.sessionId ??
      deps.sessionMetadataService?.getCanonicalSessionId?.(
        requestedSessionId,
      ) ??
      requestedSessionId;

    let reader = await resolveReaderForSession(deps, project, sessionId);
    if (
      !reader.getSwarmSnapshot &&
      liveProcess?.provider === "agy" &&
      deps.agyReaderFactory
    ) {
      reader = deps.agyReaderFactory(project.path);
    }

    const rawSince = c.req.query("sinceSeq");
    const rawLimit = c.req.query("limit");
    const sinceSeq =
      rawSince !== undefined && /^\d+$/.test(rawSince)
        ? Number(rawSince)
        : undefined;
    const limit =
      rawLimit !== undefined && /^\d+$/.test(rawLimit)
        ? Number(rawLimit)
        : undefined;

    const snapshot = await reader.getSwarmSnapshot?.(sessionId, {
      ...(sinceSeq !== undefined ? { sinceSeq } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (!snapshot) {
      return c.json({ error: "Swarm not found" }, 404);
    }
    return c.json(snapshot);
  });

  // GET /api/projects/:projectId/sessions/:sessionId/metadata - Get session metadata only (no messages)
  // Lightweight endpoint for refreshing title, status, etc. without re-fetching all messages
  routes.get("/projects/:projectId/sessions/:sessionId/metadata", async (c) => {
    const projectId = c.req.param("projectId");
    const requestedSessionId = c.req.param("sessionId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    // Check if session is actively owned by a process. A temporary bootstrap
    // ID resolves to its durable ID, exactly like the full session read, so a
    // page opened before the provider reported its ID can move onto it.
    let process =
      await runtimeController.getProcessSnapshotForSession(requestedSessionId);
    const sessionId =
      process?.sessionId ??
      deps.sessionMetadataService?.getCanonicalSessionId?.(
        requestedSessionId,
      ) ??
      requestedSessionId;
    if (!process && sessionId !== requestedSessionId) {
      process = await runtimeController.getProcessSnapshotForSession(sessionId);
    }
    const bridgeView = await getBridgeSessionView(deps, sessionId);
    const bridgedSession =
      bridgeView?.session.projectId === projectId ? bridgeView : null;
    // The view already carries the sidecar's liveness verdict, so no extra
    // `/sessions/:id/active` round-trip is needed on every session open.
    const isBridgeSessionLive =
      bridgedSession !== null && isActiveBridgeSessionView(bridgedSession);

    // Check if session is being controlled by an external program
    const isExternal =
      (deps.externalTracker?.isExternal(sessionId) ?? false) ||
      isBridgeSessionLive;

    const runtime = deriveSessionRuntime({
      process,
      externalActive: isExternal,
      externalActivity:
        bridgedSession?.activity ??
        deps.externalTracker?.getExternalActivity?.(sessionId),
    });
    const ownership = runtime.ownership;

    // Get session metadata (custom title, archived, starred)
    const metadata = deps.sessionMetadataService?.getMetadata(sessionId);

    // Get notification data (lastSeenAt, hasUnread)
    const lastSeenEntry = deps.notificationService?.getLastSeen(sessionId);
    const lastSeenAt = lastSeenEntry?.timestamp;

    // Get pending input request from active process
    const activePendingInputRequest =
      await sessionCommandService.getPendingInput(sessionId, {
        processSnapshot: process,
      });
    const pendingInputType =
      pendingInputTypeFromProcess(process) ??
      bridgedSession?.pendingInputType ??
      (activePendingInputRequest
        ? activePendingInputRequest.type === "tool-approval"
          ? "tool-approval"
          : "user-question"
        : undefined);

    // Read minimal session info from disk (just for title/timestamps, no messages)
    const metadataProvider = deps.sessionMetadataService?.getProvider(
      sessionId,
    ) as ProviderName | undefined;

    // Available slash commands (live process, or Pi's last known list)
    const slashCommands = await loadSlashCommands(
      process,
      process?.provider ?? metadataProvider,
      project.path,
    );
    const catalogSummary = bridgedSession
      ? null
      : await deps.codexSessionCatalog
          ?.getSessionSummary(sessionId, project.path)
          .catch(() => null);
    const providerResolutionDeps = toProviderResolutionDeps(deps);
    const cheapResolutionDeps = deps.codexSessionCatalog
      ? (({
          codexSessionsDir: _codexSessionsDir,
          codexReaderFactory: _codexReaderFactory,
          ...remaining
        }) => remaining)(providerResolutionDeps)
      : providerResolutionDeps;
    const sessionSummaryResult =
      bridgedSession || catalogSummary
        ? null
        : await findSessionSummaryAcrossProviders(
            project,
            sessionId,
            projectId as UrlProjectId,
            cheapResolutionDeps,
            metadataProvider ?? process?.provider,
          );
    const sessionSummary =
      bridgedSession?.session ??
      catalogSummary ??
      sessionSummaryResult?.summary ??
      null;

    if (!sessionSummary && !process) {
      return c.json({ error: "Session not found" }, 404);
    }

    // Calculate hasUnread if we have session summary
    const hasUnread =
      deps.notificationService && sessionSummary
        ? deps.notificationService.hasUnread(
            sessionId,
            sessionSummary.updatedAt,
          )
        : undefined;
    const resolvedProvider =
      sessionSummary?.provider ??
      metadataProvider ??
      process?.provider ??
      project.provider;
    const forkBranchState =
      sessionSummary && isCodexProviderName(resolvedProvider)
        ? await getCodexForkBranchState(project, sessionId, {
            ...sessionSummary,
            provider: resolvedProvider,
            forkParentSessionId:
              metadata?.forkParentSessionId ??
              sessionSummary.forkParentSessionId,
          })
        : undefined;
    const forkFamilyRootId = forkBranchState?.branches[0]?.sessionId;
    // Pi edit forks are separate native session files, and the summary index
    // never carries their family. Without it the display transport has no
    // branch options, so an edited prompt rendered without its switcher.
    const readerBranchState =
      !forkBranchState && sessionSummaryResult?.source.reader.getBranchState
        ? await sessionSummaryResult.source.reader
            .getBranchState(sessionId)
            .catch((error: unknown) => {
              getLogger().warn(
                {
                  event: "session_metadata_branch_state_failed",
                  sessionId,
                  provider: sessionSummaryResult.source.provider,
                  error: error instanceof Error ? error.message : String(error),
                },
                "Session metadata omitted its edit-fork branch state",
              );
              return undefined;
            })
        : undefined;
    const forkFamilyRootSummary = forkFamilyRootId
      ? await deps.codexSessionCatalog
          ?.getSessionSummary(forkFamilyRootId, project.path)
          .catch(() => null)
      : null;

    return c.json({
      session: {
        id: sessionId,
        projectId,
        title:
          metadata?.forkFamilyTitle ??
          forkFamilyRootSummary?.title ??
          sessionSummary?.title ??
          null,
        fullTitle:
          metadata?.forkFamilyFullTitle ??
          metadata?.forkFamilyTitle ??
          forkFamilyRootSummary?.fullTitle ??
          forkFamilyRootSummary?.title ??
          sessionSummary?.fullTitle ??
          null,
        createdAt: sessionSummary?.createdAt ?? new Date().toISOString(),
        updatedAt: sessionSummary?.updatedAt ?? new Date().toISOString(),
        ...(catalogSummary && !bridgedSession
          ? {}
          : { messageCount: sessionSummary?.messageCount ?? 0 }),
        userQuestions: sessionSummary?.userQuestions,
        ownership,
        provider: resolvedProvider,
        parentSessionId: sessionSummary?.parentSessionId,
        forkParentSessionId:
          metadata?.forkParentSessionId ?? sessionSummary?.forkParentSessionId,
        forkFamilySessionIds: forkBranchState
          ? [
              ...new Set([
                sessionId,
                ...forkBranchState.branches.map((branch) => branch.sessionId),
              ]),
            ]
          : undefined,
        model: process?.model ?? sessionSummary?.model ?? metadata?.model,
        reasoningEffort:
          process?.reasoningEffort ?? sessionSummary?.reasoningEffort,
        serviceTier:
          process?.serviceTier ??
          sessionSummary?.serviceTier ??
          (isCodexProviderName(resolvedProvider)
            ? metadata?.codexServiceTier
            : undefined),
        originator: sessionSummary?.originator,
        createdBy: metadata?.createdBy ?? sessionSummary?.createdBy,
        originChannel: metadata?.originChannel ?? sessionSummary?.originChannel,
        cliVersion: sessionSummary?.cliVersion,
        source: sessionSummary?.source,
        approvalPolicy: sessionSummary?.approvalPolicy,
        sandboxPolicy: sessionSummary?.sandboxPolicy,
        branchState:
          forkBranchState ?? readerBranchState ?? sessionSummary?.branchState,
        codexBranchState: forkBranchState ?? sessionSummary?.codexBranchState,
        contextUsage: sessionSummary?.contextUsage,
        cumulativeUsage: sessionSummary?.cumulativeUsage,
        compactCount: sessionSummary?.compactCount,
        compactEvents: sessionSummary?.compactEvents,
        lastTurnStatus: bridgedSession
          ? bridgedSession.session.lastTurnStatus
          : presentRuntimeLastTurnStatus(
              sessionSummary?.lastTurnStatus,
              runtime,
              process,
            ),
        lastErrorMessage: bridgedSession
          ? bridgedSession.session.lastErrorMessage
          : sessionSummary?.lastErrorMessage,
        retryStatus: process
          ? process.retryStatus
          : bridgedSession
            ? bridgedSession.session.retryStatus
            : sessionSummary?.retryStatus,
        customTitle: metadata?.customTitle,
        aiTitle: metadata?.aiTitle ?? sessionSummary?.aiTitle,
        isArchived: metadata?.isArchived,
        isStarred: metadata?.isStarred,
        isProviderPinned: sessionSummary?.isProviderPinned,
        pendingInputType,
        activity: runtime.activity,
        runtime,
        lastSeenAt,
        hasUnread,
      },
      ownership,
      runtime,
      pendingInputRequest: activePendingInputRequest,
      slashCommands,
      ...getSessionPermissionModeState(deps, sessionId, process),
    });
  });

  // GET /api/projects/:projectId/sessions/:sessionId/context-status
  // Structured context-window breakdown. When a live SDK Process exists we
  // call the SDK's getContextUsage() for the full category/MCP/skills/memory
  // breakdown. Otherwise we fall back to the coarse estimate read from JSONL.
  routes.get(
    "/projects/:projectId/sessions/:sessionId/context-status",
    async (c) => {
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");

      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }

      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) {
        return c.json({ error: "Project not found" }, 404);
      }

      const process =
        await runtimeController.getProcessSnapshotForSession(sessionId);

      // Live path — SDK-backed breakdown.
      if (process) {
        // Opportunistically probe initializationResult() once per process so
        // ModelInfoService learns the real context window (and persists it),
        // even if the user never opens this modal again.
        if (deps.modelInfoService) {
          // Fire and forget; the runtime guarantees this probe only runs once
          // for each live process.
          void runtimeController
            .probeInitializationResult(sessionId)
            .then((init) => {
              if (!init || !init.models) return;
              for (const m of init.models) {
                if (m.contextWindow && m.contextWindow > 0) {
                  deps.modelInfoService?.recordContextWindow(
                    m.id,
                    m.contextWindow,
                    process.provider,
                  );
                }
              }
            })
            .catch(() => {
              // Already logged inside provider; nothing to do here.
            });
        }

        try {
          const usage = await runtimeController.getContextUsage(sessionId);
          // Validate shape: an empty {} from a not-yet-initialized SDK is
          // truthy but would crash the client when it iterates over
          // `categories`. Only accept fully-formed SDK payloads; otherwise
          // fall through to the JSONL estimate.
          if (usage && Array.isArray(usage.categories)) {
            // Persist the live max-tokens against the resolved model so the
            // fallback path stays accurate after this process exits.
            const modelForCache = process.model ?? usage.model;
            if (modelForCache && usage.rawMaxTokens > 0) {
              deps.modelInfoService?.recordContextWindow(
                modelForCache,
                usage.rawMaxTokens,
                process.provider,
              );
            }
            if (usage.rawMaxTokens > 0) {
              deps.modelInfoService?.recordSessionContextWindow(
                sessionId,
                usage.rawMaxTokens,
                process.provider,
              );
            }

            // The SDK breakdown describes the *current turn*'s context-window
            // fill — categories/MCP tools/skills/etc. It does not surface
            // session-level cumulative usage (input/output/cache totals
            // across every turn). Read those from the persisted JSONL so the
            // modal can show Claude Code's `/status`-style numbers even
            // while the agent is live.
            let cumulativeUsage: ContextCumulativeUsage | undefined;
            let compactEvents: ContextCompactEvent[] | undefined;
            try {
              const summaryResult = await findSessionSummaryAcrossProviders(
                project,
                sessionId,
                projectId as UrlProjectId,
                toProviderResolutionDeps(deps),
                process.provider,
              );
              cumulativeUsage = summaryResult?.summary?.cumulativeUsage;
              compactEvents = summaryResult?.summary?.compactEvents;
            } catch {
              // Cumulative is best-effort; never block the SDK breakdown.
            }

            const payload: ContextStatusResponse = {
              ...usage,
              cumulativeUsage,
              compactEvents,
            };
            return c.json(payload);
          }
        } catch {
          // fall through to estimate
        }
      }

      // Estimate path — derive from JSONL via the session reader.
      const metadataProvider = deps.sessionMetadataService?.getProvider(
        sessionId,
      ) as ProviderName | undefined;
      const sessionSummaryResult = await findSessionSummaryAcrossProviders(
        project,
        sessionId,
        projectId as UrlProjectId,
        toProviderResolutionDeps(deps),
        metadataProvider ?? process?.provider,
      );
      const sessionSummary = sessionSummaryResult?.summary ?? null;
      const providerName: ProviderName | undefined =
        sessionSummary?.provider ??
        metadataProvider ??
        process?.provider ??
        project.provider;
      const model = sessionSummary?.model;

      if (providerName === "cursor") {
        // Cursor saves its native window and category estimates in store.db.
        // Do not substitute a model heuristic or Claude's larger-window tier.
        const payload: ContextStatusResponse = {
          source: "native",
          model: model ?? process?.model,
          contextUsage: sessionSummary?.contextUsage,
        };
        return c.json(payload);
      }

      const summaryWindow = sessionSummary?.contextUsage?.contextWindow;
      const cachedWindow = deps.modelInfoService?.getCachedContextWindow(
        model,
        providerName,
        sessionId,
      );
      const baseContextWindow =
        summaryWindow ??
        cachedWindow ??
        deps.modelInfoService?.getContextWindow(
          model,
          providerName,
          sessionId,
        ) ??
        getModelContextWindow(model, providerName);

      // Re-derive percentage with the (possibly cached) contextWindow so the
      // estimate isn't pinned to the reader's heuristic. Also escalate
      // upward when usage exceeds the resolved window — covers 1M sessions
      // whose [1m] suffix was stripped before being written to JSONL.
      let contextUsage = sessionSummary?.contextUsage;
      const escalatedWindow =
        contextUsage && contextUsage.inputTokens > 0
          ? escalateContextWindow(
              baseContextWindow,
              contextUsage.inputTokens,
              providerName,
            )
          : baseContextWindow;

      if (contextUsage && escalatedWindow > 0) {
        contextUsage = {
          ...contextUsage,
          percentage: Math.round(
            (contextUsage.inputTokens / escalatedWindow) * 100,
          ),
          contextWindow: escalatedWindow,
        };
      }

      const payload: ContextStatusResponse = {
        source: "jsonl",
        model,
        contextWindow: escalatedWindow,
        contextWindowFromCache:
          summaryWindow !== undefined || cachedWindow !== undefined,
        contextUsage,
        cumulativeUsage: sessionSummary?.cumulativeUsage,
        compactEvents: sessionSummary?.compactEvents,
      };
      return c.json(payload);
    },
  );

  // GET /api/projects/:projectId/sessions/:sessionId - Get session detail
  // Optional query params:
  //   ?afterMessageId=<id> - incremental forward-fetch (append new messages)
  //   ?tailCompactions=<n> - return only last N compact boundaries worth of messages
  //   ?beforeMessageId=<id> - cursor for loading older chunks (used with tailCompactions)
  //   ?aroundMessageId=<id> - return a bounded window centered on a target message
  //   ?afterWindowMessageId=<id> - return the next bounded window after a cursor
  //   ?rolloutRevision=<revision> - reject a cursor from a different file snapshot
  //   ?branchId=<id> - derived branch id to render
  //   ?deferMedia=1 - omit inline Pi image payloads from the first response
  //   ?deferThinking=1 - omit Pi thinking blocks from the first response
  //   ?view=canonical - explicitly request canonical overlay; default is legacy
  //   ?projection=inspector - return only body-free Inspector index messages
  routes.get("/projects/:projectId/sessions/:sessionId", async (c) => {
    const serverTiming = new ServerTimingRecorder(SESSION_DETAIL_TIMING_NAMES);
    const applyServerTiming = () => {
      c.header("Server-Timing", serverTiming.headerValue());
    };
    const projectId = c.req.param("projectId");
    const requestedSessionId = c.req.param("sessionId");
    const afterMessageId = c.req.query("afterMessageId");
    const tailCompactionsParam = c.req.query("tailCompactions");
    const beforeMessageId = c.req.query("beforeMessageId");
    const aroundMessageId = c.req.query("aroundMessageId");
    const afterWindowMessageId = c.req.query("afterWindowMessageId");
    const rolloutRevision = c.req.query("rolloutRevision");
    const branchId = c.req.query("branchId");
    const deferMedia = ["1", "true"].includes(
      c.req.query("deferMedia")?.toLowerCase() ?? "",
    );
    const deferThinking = ["1", "true"].includes(
      c.req.query("deferThinking")?.toLowerCase() ?? "",
    );
    const maxMessagesParam = c.req.query("maxMessages");
    const viewParam = c.req.query("view");
    const canonicalViewRequested = viewParam === "canonical";
    const inspectorProjectionRequested =
      c.req.query("projection") === "inspector";
    const tailCompactions =
      tailCompactionsParam !== undefined
        ? Number.parseInt(tailCompactionsParam, 10)
        : undefined;
    const maxMessages =
      maxMessagesParam !== undefined
        ? Number.parseInt(maxMessagesParam, 10)
        : undefined;

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      applyServerTiming();
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    // Use getOrCreateProject to support Codex projects that may not be in the scan cache yet
    const project = await serverTiming.measure("projectLookup", () =>
      deps.scanner.getOrCreateProject(projectId),
    );
    if (!project) {
      applyServerTiming();
      return c.json({ error: "Project not found" }, 404);
    }

    // Check if session is actively owned by a process
    let process =
      await runtimeController.getProcessSnapshotForSession(requestedSessionId);
    const sessionId =
      process?.sessionId ??
      deps.sessionMetadataService?.getCanonicalSessionId?.(
        requestedSessionId,
      ) ??
      requestedSessionId;
    if (!process && sessionId !== requestedSessionId) {
      process = await runtimeController.getProcessSnapshotForSession(sessionId);
    }
    const bridgeView = await serverTiming.measure("bridgeView", () =>
      getBridgeSessionView(deps, sessionId),
    );
    const bridgedSession =
      bridgeView?.session.projectId === projectId ? bridgeView : null;
    // The view already carries the sidecar's liveness verdict, so no extra
    // `/sessions/:id/active` round-trip is needed on every session open.
    const isBridgeSessionLive =
      bridgedSession !== null && isActiveBridgeSessionView(bridgedSession);

    // Check if session is being controlled by an external program
    const isExternal =
      (deps.externalTracker?.isExternal(sessionId) ?? false) ||
      isBridgeSessionLive;

    // Check if we've ever owned this session (for orphan detection)
    // Only mark tools as "aborted" if we owned the session and know it terminated
    const wasEverOwned = await runtimeController.wasEverOwned(sessionId);

    // Always try to read from disk first (even for owned sessions)
    const reader = deps.readerFactory(project);
    const boundedMaxMessages =
      maxMessages !== undefined && !Number.isNaN(maxMessages) && maxMessages > 0
        ? maxMessages
        : undefined;
    const boundedTailCompactions =
      tailCompactions !== undefined &&
      !Number.isNaN(tailCompactions) &&
      tailCompactions > 0
        ? tailCompactions
        : undefined;
    const usesWindowPagination =
      !afterMessageId && Boolean(aroundMessageId || afterWindowMessageId);
    const readerAfterMessageId = usesWindowPagination
      ? undefined
      : afterMessageId;
    const readerOptions = {
      // Only include orphaned tool info if:
      // 1. We previously owned the session (not external)
      // 2. No active process (tools aren't potentially in progress)
      // When we own the session, tools without results might be pending approval
      includeOrphans: wasEverOwned && !process,
      branchId,
      deferMedia,
      deferThinking,
      inspectorProjection: inspectorProjectionRequested,
      maxMessages: boundedMaxMessages,
      tailCompactions: boundedTailCompactions,
      beforeMessageId,
      aroundMessageId,
      afterWindowMessageId,
      rolloutRevision: rolloutRevision ?? undefined,
    };
    let loadedSession: Awaited<ReturnType<ISessionReader["getSession"]>>;
    let historyFallbackReason: CodexHistoryFallbackReason | undefined;
    let fallbackHistoryCapabilityMs: number | undefined;
    const pageReadStartedAt = performance.now();
    try {
      const persistedProvider =
        deps.sessionMetadataService?.getProvider(sessionId);
      const catalogSummary =
        !process && !persistedProvider && !isCodexProviderName(project.provider)
          ? await deps.codexSessionCatalog
              ?.getSessionSummary(sessionId, project.path)
              .catch(() => null)
          : null;
      const preferredProvider =
        process?.provider ??
        persistedProvider ??
        catalogSummary?.provider ??
        project.provider;
      if (
        deps.codexAppServerHistoryReader &&
        isCodexProviderName(preferredProvider)
      ) {
        const appServerHistory =
          await deps.codexAppServerHistoryReader.getSession(
            sessionId,
            project.id,
            project.path,
            readerAfterMessageId,
            readerOptions,
          );
        if (appServerHistory.kind === "loaded") {
          loadedSession = appServerHistory.session;
        } else {
          historyFallbackReason = appServerHistory.reason;
          fallbackHistoryCapabilityMs = appServerHistory.historyCapabilityMs;
          loadedSession = await reader.getSession(
            sessionId,
            project.id,
            readerAfterMessageId,
            readerOptions,
          );
        }
      } else {
        loadedSession = await reader.getSession(
          sessionId,
          project.id,
          readerAfterMessageId,
          readerOptions,
        );
      }

      // For mixed projects, fall back to the other providers' session stores if
      // the primary reader didn't find the session. Candidate ordering and
      // reader construction are shared with findSessionSummaryAcrossProviders.
      if (!loadedSession) {
        const projectGroup = normalizeProviderGroup(project.provider);
        for (const source of resolveSessionSources(
          project,
          toProviderResolutionDeps(deps),
        )) {
          if (normalizeProviderGroup(source.provider) === projectGroup)
            continue;
          loadedSession = await source.reader.getSession(
            sessionId,
            project.id,
            readerAfterMessageId,
            readerOptions,
          );
          if (loadedSession) break;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === "ROLLOUT_CURSOR_STALE") {
        serverTiming.set("pageRead", performance.now() - pageReadStartedAt);
        applyServerTiming();
        return c.json(
          {
            error: "Codex session cursor belongs to an older file revision",
            code: "SESSION_HISTORY_CURSOR_STALE",
          },
          409,
        );
      }
      if (message === "ROLLOUT_CHANGED_DURING_SCAN") {
        serverTiming.set("pageRead", performance.now() - pageReadStartedAt);
        applyServerTiming();
        return c.json(
          {
            error: "Codex session changed while it was being loaded",
            code: "SESSION_HISTORY_CHANGED",
          },
          409,
        );
      }
      if (
        message.includes("SESSION_HISTORY_UNAVAILABLE") ||
        (error instanceof Error &&
          error.name === "CodexHistoryUnavailableError")
      ) {
        serverTiming.set("pageRead", performance.now() - pageReadStartedAt);
        applyServerTiming();
        return c.json(
          {
            error:
              "Codex rollback history is unavailable within the safe load budget",
            code: "SESSION_HISTORY_UNAVAILABLE",
          },
          503,
        );
      }
      if (
        message.includes("admission budget") ||
        message.includes("scan exceeds") ||
        (error instanceof Error && error.name === "CodexRolloutScanError")
      ) {
        serverTiming.set("pageRead", performance.now() - pageReadStartedAt);
        applyServerTiming();
        return c.json(
          {
            error: "Codex session history exceeds the configured load budget",
            code: "SESSION_HISTORY_BUDGET_EXCEEDED",
          },
          413,
        );
      }
      throw error;
    }

    const historyReadTimings = loadedSession?.historyReadTimings;
    serverTiming.set(
      "historyCapability",
      historyReadTimings?.historyCapabilityMs ?? fallbackHistoryCapabilityMs,
    );
    serverTiming.set("summaryScan", historyReadTimings?.summaryScanMs);
    serverTiming.set(
      "pageRead",
      historyReadTimings?.pageReadMs ?? performance.now() - pageReadStartedAt,
    );
    serverTiming.add("normalize", historyReadTimings?.normalizeMs);

    const readerPagination = loadedSession?.pagination;
    const readerPaginationApplied = loadedSession?.paginationApplied === true;
    const appServerHistorySelected =
      loadedSession?.historySource === "codex-app-server";
    const codexRolloutBytes = loadedSession?.codexRolloutBytes;
    const codexCanonicalAdmissionAllowed =
      codexRolloutBytes === undefined ||
      codexRolloutBytes <= CODEX_CANONICAL_MAX_ROLLOUT_BYTES;
    let session = serverTiming.measureSync("normalize", () =>
      loadedSession
        ? normalizeSession(loadedSession, { deferMedia, deferThinking })
        : null,
    );
    let codexCanonicalView:
      | {
          requested: true;
          source: string;
          sourceKind: "provider" | "legacy-bridge-full" | "custom" | "rollout";
          coverage:
            | "retained-complete-prefix"
            | "retained-partial-leading-gap"
            | "rollout-only";
          fallback: "rollout";
          fallbackReason?: string;
          firstAvailableSequence?: number;
          lastSequence?: number;
        }
      | undefined =
      canonicalViewRequested && !appServerHistorySelected
        ? {
            requested: true,
            source: "rollout",
            sourceKind: "rollout",
            coverage: "rollout-only",
            fallback: "rollout",
            fallbackReason: "canonical_source_not_selected",
          }
        : undefined;

    // The Codex reader applies bounded windows before normalization. Keep the
    // parsed bound for canonical overlay admission, but do not slice the page
    // a second time below.
    if (
      session &&
      !appServerHistorySelected &&
      canonicalViewRequested &&
      isCodexProviderName(session.provider) &&
      !codexCanonicalAdmissionAllowed
    ) {
      codexCanonicalView = {
        requested: true,
        source: "rollout",
        sourceKind: "rollout",
        coverage: "rollout-only",
        fallback: "rollout",
        fallbackReason: "rollout_budget_exceeded",
      };
      getLogger().debug(
        {
          sessionId,
          rolloutBytes: codexRolloutBytes,
          maxRolloutBytes: CODEX_CANONICAL_MAX_ROLLOUT_BYTES,
          reason: "rollout_budget_exceeded",
        },
        "Canonical Codex overlay skipped for large rollout",
      );
    }

    if (
      session &&
      !appServerHistorySelected &&
      canonicalViewRequested &&
      codexCanonicalAdmissionAllowed &&
      isCodexProviderName(session.provider) &&
      codexEventStoreSources.length > 0
    ) {
      const canonicalStartedMs = Date.now();
      // Declared outside the try so a failure log can say which phase consumed
      // the budget. A cold journal replay that eats all 2 s is indistinguishable
      // from a slow overlay without it.
      let journalReplayMs: number | undefined;
      try {
        const selectStartedAt = performance.now();
        const selected = await serverTiming.measure("canonicalSelect", () =>
          selectCodexEventSourceWithCache(
            codexEventStoreSources,
            sessionId,
            codexProjectionCache,
          ),
        );
        journalReplayMs = performance.now() - selectStartedAt;
        // The budget starts here, after the journal is in memory. Selection and
        // replay are an uninterruptible cold-load cost that no amount of budget
        // can shorten, and including them meant the overlay was skipped because
        // *loading* was slow rather than because projecting was. Everything from
        // this point on -- the artifact scan and the overlay itself -- is work
        // this budget can actually bound.
        const budgetStartedMs = Date.now();
        if (selected) {
          codexCanonicalView = {
            requested: true,
            source: selected.sourceId,
            sourceKind: selected.sourceKind,
            coverage: selected.coverage.completePrefix
              ? "retained-complete-prefix"
              : "retained-partial-leading-gap",
            fallback: "rollout",
            ...(!selected.coverage.completePrefix
              ? { fallbackReason: "journal_leading_gap" }
              : {}),
            firstAvailableSequence: selected.coverage.firstAvailableSequence,
            lastSequence: selected.coverage.lastSequence,
          };
          // A windowed request only builds and matches the recent candidate
          // tail, which is what makes long sessions affordable, so viability
          // depends on it. Computed here rather than just before the overlay
          // because the decision has to precede the artifact scan below.
          const canWindowCanonicalTail =
            boundedMaxMessages !== undefined &&
            afterMessageId === undefined &&
            beforeMessageId === undefined &&
            aroundMessageId === undefined &&
            afterWindowMessageId === undefined &&
            branchId === undefined;
          const candidateWindow = canWindowCanonicalTail
            ? boundedMaxMessages
            : undefined;
          const viability = assessCanonicalOverlayViability({
            eventCount: selected.events.length,
            ...(candidateWindow === undefined
              ? {}
              : { maxCandidateCount: candidateWindow }),
          });
          if (!viability.viable) {
            // Bail before the generated-artifact scan: it walks every replayed
            // event, and an out-of-bounds session used to pay for that scan only
            // to have the result discarded by the very next statement.
            throw new CodexOverlayNotViableError(viability);
          }
          let generatedArtifacts: GeneratedArtifactManifest[] = [];
          try {
            generatedArtifacts =
              await generatedArtifactUploadManager.listReplayableGeneratedArtifacts(
                { projectId: project.id, sessionId },
                selected.events,
              );
          } catch {
            // Artifact recovery is fail-closed and must not suppress the rest
            // of the canonical refresh projection.
            getLogger().warn(
              { sessionId },
              "Canonical Codex generated artifacts unavailable on refresh",
            );
          }
          const overlayStartedMs = Date.now();
          const sessionMessages = session.messages;
          const overlay = serverTiming.measureSync("canonicalOverlay", () =>
            overlayCanonicalCodexSessionMessages(
              sessionId,
              sessionMessages,
              selected.events,
              {
                appendUnmatched: afterMessageId === undefined,
                ...(afterMessageId === undefined ? {} : { afterMessageId }),
                generatedArtifacts,
                sourceId: selected.sourceId,
                projectionCache: codexProjectionCache,
                startedMs: budgetStartedMs,
                budgetMs: canonicalOverlayBudgetMs,
                ...(candidateWindow === undefined
                  ? {}
                  : { maxCandidateCount: candidateWindow }),
              },
            ),
          );
          session = {
            ...session,
            messages: overlay.messages,
            ...(overlay.turnHealth ?? {}),
          };
          getLogger().debug(
            {
              sessionId,
              sourceId: selected.sourceId,
              warm: selected.warm,
              eventCount: overlay.eventCount,
              projectedMessageCount: overlay.projectedMessageCount,
              journalReplayMs,
              overlayMs: Date.now() - overlayStartedMs,
              totalMs: Date.now() - canonicalStartedMs,
              cacheSize: codexProjectionCache.size,
            },
            "Canonical Codex overlay completed",
          );
        }
      } catch (error) {
        // Refresh remains available from the provider rollout if a canonical
        // journal is temporarily unreadable, is known to be out of bounds, or
        // blows the soft time budget. Those are three different situations and
        // the log has to say which one happened: this line previously recorded
        // neither the error name nor its message, so a hard event-limit
        // rejection appeared as `budgetExceeded: false` with an unexplained
        // duration, and 98% of these entries were misread as budget timeouts.
        const notViable = error instanceof CodexOverlayNotViableError;
        const budgetExceeded = error instanceof CodexOverlayBudgetExceededError;
        const details = {
          sessionId,
          outcome: notViable
            ? ("skipped" as const)
            : budgetExceeded
              ? ("budget_exceeded" as const)
              : ("failed" as const),
          ...(notViable ? { reason: error.reason } : {}),
          eventCount:
            error instanceof CodexOverlayBudgetExceededError ||
            error instanceof CodexOverlayNotViableError
              ? error.eventCount
              : undefined,
          ...(notViable ? { maxEvents: error.maxEvents } : {}),
          budgetExceeded,
          budgetMs: canonicalOverlayBudgetMs,
          errorName: error instanceof Error ? error.name : typeof error,
          errorMessage: error instanceof Error ? error.message : String(error),
          journalReplayMs,
          totalMs: Date.now() - canonicalStartedMs,
        };
        codexCanonicalView = {
          requested: true,
          source: "rollout",
          sourceKind: "rollout",
          coverage: "rollout-only",
          fallback: "rollout",
          fallbackReason:
            error instanceof CodexEventSourceAdmissionError
              ? "canonical_source_budget_exceeded"
              : notViable
                ? `canonical_${error.reason}`
                : budgetExceeded
                  ? "canonical_budget_exceeded"
                  : "canonical_read_failed",
        };
        if (notViable) {
          // A known bound, not a fault: every request for this session takes
          // this path, so warning on each one is pure noise.
          getLogger().debug(
            details,
            "Canonical Codex overlay skipped; using legacy normalization",
          );
        } else {
          getLogger().warn(
            details,
            "Canonical Codex session overlay unavailable; using legacy normalization",
          );
        }
      }
    }

    if (
      session &&
      !appServerHistorySelected &&
      !canonicalViewRequested &&
      afterMessageId === undefined &&
      codexCanonicalAdmissionAllowed &&
      isCodexProviderName(session.provider) &&
      codexEventStoreSources.length > 0
    ) {
      const errorOverlayStartedMs = Date.now();
      try {
        const selected = await serverTiming.measure("canonicalSelect", () =>
          selectCodexProviderErrorEventSource(
            codexEventStoreSources,
            sessionId,
          ),
        );
        if (selected) {
          const sessionMessages = session.messages;
          const overlay = serverTiming.measureSync("canonicalOverlay", () =>
            overlayCodexProviderErrorMessages(
              sessionId,
              sessionMessages,
              selected.events,
            ),
          );
          session = {
            ...session,
            messages: overlay.messages,
            ...(overlay.turnHealth ?? {}),
          };
          getLogger().debug(
            {
              sessionId,
              sourceId: selected.sourceId,
              eventCount: overlay.eventCount,
              projectedMessageCount: overlay.projectedMessageCount,
              totalMs: Date.now() - errorOverlayStartedMs,
            },
            "Codex provider error overlay completed",
          );
        }
      } catch {
        // The rollout remains the compatibility baseline. A journal read or
        // validation failure must not make the normal session endpoint fail.
        getLogger().warn(
          {
            sessionId,
            totalMs: Date.now() - errorOverlayStartedMs,
          },
          "Codex provider error overlay unavailable; using legacy normalization",
        );
      }
    }

    if (session && isCodexProviderName(session.provider)) {
      const forkBranchState = await getCodexForkBranchState(
        project,
        sessionId,
        session,
        branchId,
      );
      if (forkBranchState) {
        session = {
          ...session,
          branchState: forkBranchState,
          codexBranchState: forkBranchState,
          messages: annotateBranchMessages(session.messages, forkBranchState, {
            includeCodexAlias: true,
          }),
        };
      }
    }

    const runtime = deriveSessionRuntime({
      process,
      externalActive: isExternal,
      externalActivity:
        bridgedSession?.activity ??
        deps.externalTracker?.getExternalActivity?.(sessionId),
      fallbackOwnership: session?.ownership,
    });
    const ownership = runtime.ownership;

    // Get pending input request from active process (for tool approval prompts)
    // This ensures clients get pending requests immediately without waiting for SSE
    const activePendingInputRequest =
      await sessionCommandService.getPendingInput(sessionId, {
        processSnapshot: process,
      });
    const livePendingInputType =
      pendingInputTypeFromProcess(process) ??
      bridgedSession?.pendingInputType ??
      (activePendingInputRequest
        ? activePendingInputRequest.type === "tool-approval"
          ? "tool-approval"
          : "user-question"
        : undefined);

    // Get available slash commands from active process (for "/" button in toolbar)
    // The init message that normally carries these gets discarded from the SSE buffer
    // after ~30s, so we attach them to the REST response for reliable delivery.
    const slashCommands = await loadSlashCommands(
      process,
      process?.provider ??
        session?.provider ??
        deps.sessionMetadataService?.getProvider(sessionId),
      project.path,
    );

    if (!session) {
      // Session file doesn't exist yet - only valid if we own the process
      if (process) {
        // Get raw messages from process memory
        const sdkMessages = process.messageHistory;
        // Convert to client format
        const processMessages = sdkMessagesToClientMessages(sdkMessages, {
          model: process.model,
          provider: process.provider,
          deferMedia,
          deferThinking,
        });
        await augmentPersistedSessionMessages(processMessages);
        // Extract context usage from raw SDK messages (has usage field)
        // Use process.contextWindow (captured from result messages) as primary source
        const mis = deps.modelInfoService;
        const sdkContextWindow = process.contextWindow;
        const contextUsage = extractContextUsageFromSDKMessages(
          sdkMessages,
          process.model,
          process.provider,
          sdkContextWindow
            ? () => sdkContextWindow
            : mis
              ? (m, p) => mis.getContextWindow(m, p, sessionId)
              : undefined,
        );
        // Cache SDK-reported context window for future JSONL reads
        if (mis && sdkContextWindow && process.model) {
          mis.recordContextWindow(
            process.model,
            sdkContextWindow,
            process.provider,
          );
        }
        if (mis && sdkContextWindow) {
          mis.recordSessionContextWindow(
            sessionId,
            sdkContextWindow,
            process.provider,
          );
        }
        // Get metadata even for new sessions (in case it was set before file was written)
        const metadata = deps.sessionMetadataService?.getMetadata(sessionId);
        // Get notification data for new sessions too
        const lastSeenEntry = deps.notificationService?.getLastSeen(sessionId);
        const newSessionUpdatedAt = new Date().toISOString();
        const hasUnread = deps.notificationService
          ? deps.notificationService.hasUnread(sessionId, newSessionUpdatedAt)
          : undefined;
        applyServerTiming();
        return c.json({
          session: {
            id: sessionId,
            projectId,
            title: null,
            createdAt: new Date().toISOString(),
            updatedAt: newSessionUpdatedAt,
            messageCount: processMessages.length,
            ownership,
            pendingInputType: livePendingInputType,
            activity: runtime.activity,
            runtime,
            messages: processMessages,
            customTitle: metadata?.customTitle,
            aiTitle: metadata?.aiTitle,
            isArchived: metadata?.isArchived,
            isStarred: metadata?.isStarred,
            createdBy: metadata?.createdBy,
            originChannel: metadata?.originChannel,
            lastSeenAt: lastSeenEntry?.timestamp,
            hasUnread,
            provider: process.provider,
            model: process.model,
            reasoningEffort: process.reasoningEffort,
            serviceTier: process.serviceTier,
            retryStatus: process.retryStatus,
            contextUsage,
          },
          messages: processMessages,
          ownership,
          runtime,
          pendingInputRequest: activePendingInputRequest,
          slashCommands,
          ...(codexCanonicalView && { codexCanonicalView }),
          ...getSessionPermissionModeState(deps, sessionId, process),
        });
      }
      if (bridgedSession) {
        const metadata = deps.sessionMetadataService?.getMetadata(sessionId);
        const lastSeenEntry = deps.notificationService?.getLastSeen(sessionId);
        const hasUnread = deps.notificationService
          ? deps.notificationService.hasUnread(
              sessionId,
              bridgedSession.session.updatedAt,
            )
          : undefined;
        applyServerTiming();
        return c.json({
          session: {
            ...bridgedSession.session,
            messages: [],
            customTitle: metadata?.customTitle,
            aiTitle: metadata?.aiTitle ?? bridgedSession.session.aiTitle,
            isArchived: metadata?.isArchived,
            isStarred: metadata?.isStarred,
            createdBy: metadata?.createdBy ?? bridgedSession.session.createdBy,
            originChannel:
              metadata?.originChannel ?? bridgedSession.session.originChannel,
            ownership,
            pendingInputType: livePendingInputType,
            activity: runtime.activity,
            runtime,
            lastSeenAt: lastSeenEntry?.timestamp,
            hasUnread,
          },
          messages: [],
          ownership,
          runtime,
          pendingInputRequest: activePendingInputRequest,
          slashCommands,
          ...(codexCanonicalView && { codexCanonicalView }),
          ...getSessionPermissionModeState(deps, sessionId, process),
        });
      }
      applyServerTiming();
      return c.json({ error: "Session not found" }, 404);
    }

    // Get session metadata (custom title, archived, starred)
    const metadata = deps.sessionMetadataService?.getMetadata(sessionId);
    if (metadata?.forkFamilyTitle) {
      session = {
        ...session,
        title: metadata.forkFamilyTitle,
        fullTitle: metadata.forkFamilyFullTitle ?? metadata.forkFamilyTitle,
      };
    }
    if (loadedSession?.historySource === "codex-app-server" && metadata) {
      session = {
        ...session,
        model: session.model ?? metadata.model,
        codexModelProvider:
          session.codexModelProvider ?? metadata.codexModelProvider,
      };
    }

    // Get notification data (lastSeenAt, hasUnread)
    const lastSeenEntry = deps.notificationService?.getLastSeen(sessionId);
    const lastSeenAt = lastSeenEntry?.timestamp;
    const hasUnread = deps.notificationService
      ? deps.notificationService.hasUnread(sessionId, session.updatedAt)
      : undefined;

    // Codex applies bounded windows in the reader, before normalization. Legacy
    // providers (and small rollback rollouts) keep the route-level slicer.
    let paginationInfo: PaginationInfo | undefined = readerPagination;
    if (!readerPaginationApplied && aroundMessageId && !afterMessageId) {
      const sliced = sliceAroundMessage(
        session.messages,
        aroundMessageId,
        boundedMaxMessages ?? 100,
      );
      session = { ...session, messages: sliced.messages };
      paginationInfo = sliced.pagination;
    } else if (
      !readerPaginationApplied &&
      afterWindowMessageId &&
      !afterMessageId
    ) {
      const sliced = sliceAfterMessage(
        session.messages,
        afterWindowMessageId,
        boundedMaxMessages ?? 100,
      );
      session = { ...session, messages: sliced.messages };
      paginationInfo = sliced.pagination;
    } else if (
      !readerPaginationApplied &&
      tailCompactions !== undefined &&
      !Number.isNaN(tailCompactions) &&
      tailCompactions > 0 &&
      !afterMessageId
    ) {
      const sliced = sliceAtCompactBoundaries(
        session.messages,
        tailCompactions,
        beforeMessageId,
        boundedMaxMessages,
      );
      session = { ...session, messages: sliced.messages };
      paginationInfo = sliced.pagination;
    }

    // Inspector reads keep only safe, body-free index metadata. Do this before
    // renderer augmentation so hidden tools never pay diff/Markdown work and
    // no augment field can accidentally widen the public projection.
    const responseMessages = inspectorProjectionRequested
      ? projectSessionInspectorMessages(session.messages)
      : session.messages;
    if (!inspectorProjectionRequested) {
      // Keep persisted rendering in lockstep with stream augmentation behavior.
      await serverTiming.measure("augment", () =>
        augmentPersistedSessionMessages(responseMessages),
      );
    }

    const persistedPendingInputRequest =
      activePendingInputRequest === null &&
      (session.provider === "claude" || session.provider === "claude-ollama")
        ? getPersistedAskUserQuestionInputRequest(session.messages, sessionId)
        : null;
    const pendingInputRequest =
      activePendingInputRequest ?? persistedPendingInputRequest;
    const pendingInputType =
      pendingInputTypeFromRequest(pendingInputRequest) ?? livePendingInputType;

    // Override context usage with SDK-reported context window from live process
    // The reader uses hardcoded defaults; the process captures the real value at runtime
    let { contextUsage } = session;
    if (process?.contextWindow && contextUsage) {
      const cw = process.contextWindow;
      contextUsage = {
        ...contextUsage,
        percentage: Math.round((contextUsage.inputTokens / cw) * 100),
        contextWindow: cw,
      };
      // Cache for future reads without a live process
      deps.modelInfoService?.recordContextWindow(
        process.model ?? session.model ?? "",
        cw,
        process.provider,
      );
      deps.modelInfoService?.recordSessionContextWindow(
        sessionId,
        cw,
        process.provider,
      );
    }

    // `messages` is returned once at the top level. Spreading `session` here
    // used to emit a byte-identical second copy that no client ever read, which
    // doubled the serialized message payload on every session open.
    const {
      messages: _sessionMessages,
      messageCount: normalizedMessageCount,
      ...sessionWithoutMessages
    } = session;

    applyServerTiming();
    return conditionalJson(c, {
      session: {
        ...sessionWithoutMessages,
        ...(bridgedSession
          ? { messageCount: bridgedSession.session.messageCount }
          : appServerHistorySelected
            ? {}
            : { messageCount: normalizedMessageCount }),
        ownership,
        pendingInputType,
        activity: runtime.activity,
        runtime,
        contextUsage,
        customTitle: metadata?.customTitle,
        aiTitle: metadata?.aiTitle ?? session.aiTitle,
        isArchived: metadata?.isArchived,
        isStarred: metadata?.isStarred,
        createdBy: metadata?.createdBy ?? session.createdBy,
        originChannel: metadata?.originChannel ?? session.originChannel,
        // Live configuration is available before rollout persistence. Modern
        // Codex turn_context records do not persist the service tier at all.
        model:
          process?.model ??
          bridgedSession?.session.model ??
          session.model ??
          metadata?.model,
        reasoningEffort:
          process?.reasoningEffort ??
          bridgedSession?.session.reasoningEffort ??
          session.reasoningEffort,
        serviceTier:
          process?.serviceTier ??
          bridgedSession?.session.serviceTier ??
          session.serviceTier ??
          (isCodexProviderName(session.provider)
            ? metadata?.codexServiceTier
            : undefined),
        lastTurnStatus: bridgedSession
          ? bridgedSession.session.lastTurnStatus
          : presentRuntimeLastTurnStatus(
              session.lastTurnStatus,
              runtime,
              process,
            ),
        lastErrorMessage: bridgedSession
          ? bridgedSession.session.lastErrorMessage
          : session.lastErrorMessage,
        retryStatus: process
          ? process.retryStatus
          : bridgedSession
            ? bridgedSession.session.retryStatus
            : session.retryStatus,
        lastSeenAt,
        hasUnread,
      },
      messages: responseMessages,
      ownership,
      runtime,
      pendingInputRequest,
      slashCommands,
      ...getSessionPermissionModeState(deps, sessionId, process),
      ...(paginationInfo && { pagination: paginationInfo }),
      ...(loadedSession?.historySource && {
        historySource: loadedSession.historySource,
      }),
      ...(historyFallbackReason && { historyFallbackReason }),
      ...(codexCanonicalView && { codexCanonicalView }),
    });
  });

  // POST /api/projects/:projectId/sessions - Start new session
  routes.post("/projects/:projectId/sessions", async (c) => {
    let body: StartSessionBody;
    try {
      body = await c.req.json<StartSessionBody>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const result = await sessionCommandService.start({
      projectId: c.req.param("projectId"),
      body,
    });
    return c.json(result.body, result.status);
  });

  // POST /api/projects/:projectId/sessions/create - Create session without
  // starting the agent. This supports the upload-first two-phase flow.
  routes.post("/projects/:projectId/sessions/create", async (c) => {
    let body: CreateSessionBody = {};
    try {
      body = await c.req.json<CreateSessionBody>();
    } catch {
      // Body is optional for this endpoint.
    }

    const result = await sessionCommandService.create({
      projectId: c.req.param("projectId"),
      body,
    });
    return c.json(result.body, result.status);
  });

  // POST /api/projects/:projectId/sessions/:sessionId/resume - Resume session
  routes.post("/projects/:projectId/sessions/:sessionId/resume", async (c) => {
    let body: StartSessionBody;
    try {
      body = await c.req.json<StartSessionBody>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const result = await sessionCommandService.resume({
      projectId: c.req.param("projectId"),
      sessionId: c.req.param("sessionId"),
      body,
    });
    return c.json(result.body, result.status);
  });

  // Dedicated control endpoint: never steer, queue, or acquire parent
  // ownership. Only `create` may restore an inactive parent process (without
  // a user turn); sessions another process controls are never restored.
  routes.post("/sessions/:sessionId/side-conversation", async (c) => {
    const parsed = SideConversationRequestSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success)
      return c.json({ error: "Invalid side conversation request" }, 400);
    const sessionId = c.req.param("sessionId");
    const projectId = c.req.query("projectId");
    return c.json(
      await sessionCommandService.sideConversation({
        sessionId,
        request: parsed.data,
        ...(projectId && isUrlProjectId(projectId) ? { projectId } : {}),
        allowRestore: !(deps.externalTracker?.isExternal(sessionId) ?? false),
      }),
    );
  });

  // POST /api/sessions/:sessionId/messages - Queue message
  routes.post("/sessions/:sessionId/messages", async (c) => {
    let body: QueueSessionMessageBody;
    try {
      body = await c.req.json<QueueSessionMessageBody>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const result = await sessionCommandService.queue({
      sessionId: c.req.param("sessionId"),
      body,
    });
    return c.json(result.body, result.status);
  });

  // Session-scoped Pi compaction also works after the resident process exits.
  routes.post("/projects/:projectId/sessions/:sessionId/compact", async (c) => {
    const projectId = c.req.param("projectId");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = parseCompactRequestBody(body);
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const sessionId = c.req.param("sessionId");
    if (deps.externalTracker?.isExternal(sessionId)) {
      return c.json(
        {
          error: "Pi session is controlled by an external process",
          code: "session_external",
        },
        409,
      );
    }
    try {
      const result = await sessionCommandService.compactPiSession({
        projectId,
        sessionId,
        ...parsed.options,
      });
      return c.json(result.body, result.status);
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error ? error.message : "Pi compaction failed",
        },
        502,
      );
    }
  });

  // POST /api/projects/:projectId/sessions/:sessionId/codex-control - Resume
  // an inactive Codex session without a model turn, then run a control that
  // is safe to start from idle: compaction, or a read-only goal fetch so the
  // goal dialog can attach to the restored process.
  routes.post(
    "/projects/:projectId/sessions/:sessionId/codex-control",
    async (c) => {
      let body: {
        request?: CodexNativeControlRequest;
        resume?: CreateSessionBody;
      };
      try {
        body = await c.req.json<{
          request?: CodexNativeControlRequest;
          resume?: CreateSessionBody;
        }>();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const request = body?.request;
      if (
        !request ||
        typeof request !== "object" ||
        !isCodexNativeControlMethod((request as { control?: unknown }).control)
      ) {
        return c.json({ error: "Supported Codex control is required" }, 400);
      }
      if (
        request.control !== "thread/compact/start" &&
        request.control !== "thread/goal/get"
      ) {
        return c.json(
          {
            error:
              "Only Codex compaction or goal lookup can auto-resume a session",
          },
          400,
        );
      }
      if (
        body.resume !== undefined &&
        (body.resume === null ||
          typeof body.resume !== "object" ||
          Array.isArray(body.resume))
      ) {
        return c.json({ error: "resume must be an object" }, 400);
      }

      const sessionId = c.req.param("sessionId");
      if (deps.externalTracker?.isExternal(sessionId)) {
        return c.json(
          {
            error: "Codex session is controlled by an external process",
            code: "session_external",
          },
          409,
        );
      }

      const result = await sessionCommandService.resumeCodexControl({
        projectId: c.req.param("projectId"),
        sessionId,
        request,
        body: body.resume,
      });
      return c.json(result.body, result.status);
    },
  );

  // POST /api/sessions/:sessionId/codex-control - Execute a bounded,
  // capability-gated control against an already-active Codex app-server.
  routes.post("/sessions/:sessionId/codex-control", async (c) => {
    let request: CodexNativeControlRequest;
    try {
      request = await c.req.json<CodexNativeControlRequest>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (
      !request ||
      typeof request !== "object" ||
      !isCodexNativeControlMethod((request as { control?: unknown }).control)
    ) {
      return c.json({ error: "Supported Codex control is required" }, 400);
    }

    const result = await sessionCommandService.executeCodexControl({
      sessionId: c.req.param("sessionId"),
      request,
    });
    return c.json(result.body, result.status);
  });

  // DELETE /api/sessions/:sessionId/deferred/:tempId - Cancel a deferred message
  routes.delete("/sessions/:sessionId/deferred/:tempId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const tempId = c.req.param("tempId");

    const process =
      await runtimeController.getProcessSnapshotForSession(sessionId);
    if (!process) {
      return c.json({ error: "No active process for session" }, 404);
    }

    const { cancelled } = await runtimeController.cancelDeferredMessage(
      sessionId,
      tempId,
    );
    if (!cancelled) {
      return c.json({ error: "Deferred message not found" }, 404);
    }

    return c.json({ cancelled: true });
  });

  // PUT /api/sessions/:sessionId/mode - Update permission mode without sending a message
  routes.put("/sessions/:sessionId/mode", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json<{ mode: PermissionMode }>();

    if (!isPermissionMode(body.mode)) {
      return c.json({ error: "Invalid or missing permission mode" }, 400);
    }

    const result = await sessionCommandService.setPermissionMode(
      sessionId,
      body.mode,
    );
    return c.json(result.body, result.status);
  });

  // PUT /api/sessions/:sessionId/hold - Set hold (soft pause) mode
  routes.put("/sessions/:sessionId/hold", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json<{ hold: boolean }>();

    if (typeof body.hold !== "boolean") {
      return c.json({ error: "hold is required (boolean)" }, 400);
    }

    const holdResult = await runtimeController.setHold({
      sessionId,
      hold: body.hold,
    });
    if (!holdResult.ok) {
      return c.json({ error: "No active process for session" }, 404);
    }

    return c.json({
      isHeld: holdResult.isHeld,
      holdSince: holdResult.holdSince,
      state: holdResult.state,
    });
  });

  // GET /api/sessions/:sessionId/pending-input - Get pending input request
  routes.get("/sessions/:sessionId/pending-input", async (c) => {
    const sessionId = c.req.param("sessionId");

    // Same owner priority as session detail and POST /input: an owned process
    // that reports no pending request must still surface a bridge-held one,
    // otherwise the client polls a null it can never resolve.
    // The snapshot's pendingInputRequest is Process.getPendingInputRequest()
    // (queue head, mock `waiting-input` state included), so no second runtime
    // round-trip is needed here.
    const process =
      await runtimeController.getProcessSnapshotForSession(sessionId);
    const request = await sessionCommandService.getPendingInput(sessionId, {
      processSnapshot: process,
    });

    return c.json({ request });
  });

  // GET /api/sessions/:sessionId/process - Get process info for a session
  routes.get("/sessions/:sessionId/process", async (c) => {
    const sessionId = c.req.param("sessionId");

    const process = await runtimeController.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ process: null });
    }

    return c.json({ process });
  });

  // POST /api/sessions/:sessionId/input - Respond to input request
  routes.post("/sessions/:sessionId/input", async (c) => {
    const sessionId = c.req.param("sessionId");

    // Parse and validate the body exactly once, before any owner lookup, so
    // the two paths cannot diverge on validation order or error wording.
    let body: SessionInputResponseBody;
    try {
      body = await c.req.json<SessionInputResponseBody>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const result = await sessionCommandService.respondToInput(sessionId, body);
    return c.json(result.body, result.status);
  });

  // POST /api/sessions/:sessionId/mark-seen - Mark session as seen (read)
  routes.post("/sessions/:sessionId/mark-seen", async (c) => {
    // A page may still be open under a provider's temporary ID.
    const sessionId =
      deps.sessionMetadataService?.getCanonicalSessionId?.(
        c.req.param("sessionId"),
      ) ?? c.req.param("sessionId");

    if (!deps.notificationService) {
      return c.json({ error: "Notification service not available" }, 503);
    }

    let body: { timestamp?: string; messageId?: string } = {};
    try {
      body = await c.req.json();
    } catch {
      // Body is optional
    }

    await deps.notificationService.markSeen(
      sessionId,
      body.timestamp,
      body.messageId,
    );

    return c.json({ marked: true });
  });

  // DELETE /api/sessions/:sessionId/mark-seen - Mark session as unread
  routes.delete("/sessions/:sessionId/mark-seen", async (c) => {
    const sessionId =
      deps.sessionMetadataService?.getCanonicalSessionId?.(
        c.req.param("sessionId"),
      ) ?? c.req.param("sessionId");

    if (!deps.notificationService) {
      return c.json({ error: "Notification service not available" }, 503);
    }

    await deps.notificationService.clearSession(sessionId);

    // Emit event so other tabs/clients can update
    if (deps.eventBus) {
      deps.eventBus.emit({
        type: "session-seen",
        sessionId,
        timestamp: "", // Empty timestamp signals "unread"
      });
    }

    return c.json({ marked: false });
  });

  // GET /api/notifications/last-seen - Get all last seen entries
  routes.get("/notifications/last-seen", async (c) => {
    if (!deps.notificationService) {
      return c.json({ error: "Notification service not available" }, 503);
    }

    return c.json({ lastSeen: deps.notificationService.getAllLastSeen() });
  });

  // GET /api/debug/metadata - Debug endpoint to inspect metadata service state
  routes.get("/debug/metadata", (c) => {
    if (!deps.sessionMetadataService) {
      return c.json(
        { error: "Session metadata service not available", available: false },
        503,
      );
    }

    const allMetadata = deps.sessionMetadataService.getAllMetadata();
    const sessionCount = Object.keys(allMetadata).length;
    const starredCount = Object.values(allMetadata).filter(
      (m) => m.isStarred,
    ).length;
    const archivedCount = Object.values(allMetadata).filter(
      (m) => m.isArchived,
    ).length;
    const filePath = deps.sessionMetadataService.getFilePath();

    return c.json({
      available: true,
      filePath,
      sessionCount,
      starredCount,
      archivedCount,
    });
  });

  // POST /api/projects/:projectId/sessions/:sessionId/title - Explicitly generate a title
  routes.post("/projects/:projectId/sessions/:sessionId/title", async (c) => {
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    if (!deps.sessionTitleService) {
      return c.json(
        {
          error: "Session title generation is not configured",
          code: "not_configured",
        },
        503,
      );
    }

    try {
      const title = await deps.sessionTitleService.generateTitleManually(
        sessionId,
        projectId,
      );
      return c.json({ title });
    } catch (error) {
      if (error instanceof ManualSessionTitleError) {
        const body = { error: error.message, code: error.code };
        switch (error.code) {
          case "not_configured":
          case "service_stopped":
            return c.json(body, 503);
          case "already_in_flight":
            return c.json(body, 409);
          case "session_not_found":
            return c.json(body, 404);
          case "insufficient_context":
            return c.json(body, 422);
          case "model_failed":
            return c.json(body, 502);
        }
      }

      getLogger().warn(
        { err: error, sessionId, projectId },
        "Failed to generate session title",
      );
      return c.json({ error: "Failed to generate session title" }, 500);
    }
  });

  // PUT /api/sessions/:sessionId/metadata - Update session metadata (title, archived, pinned)
  routes.put("/sessions/:sessionId/metadata", async (c) => {
    const sessionId = c.req.param("sessionId");

    if (!deps.sessionMetadataService) {
      return c.json({ error: "Session metadata service not available" }, 503);
    }

    let body: {
      title?: string;
      archived?: boolean;
      pinned?: boolean;
      /** Legacy request field accepted during the pin migration. */
      starred?: boolean;
    } = {};
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    // At least one field must be provided
    if (
      body.title === undefined &&
      body.archived === undefined &&
      body.pinned === undefined &&
      body.starred === undefined
    ) {
      return c.json(
        { error: "At least title, archived, or pinned must be provided" },
        400,
      );
    }

    let archiveResult:
      | {
          physical: boolean;
          action: "archive" | "restore" | "already_archived";
          record?: ArchivedSessionRecord;
        }
      | undefined;

    if (body.archived === true && deps.sessionArchiveService) {
      const activeProcess =
        await runtimeController.getProcessSnapshotForSession(sessionId);
      const bridgeView = await getBridgeSessionView(deps, sessionId);
      const isBridgeSessionLive =
        bridgeView !== null && isActiveBridgeSessionView(bridgeView);
      const runtime = deriveSessionRuntime({
        process: activeProcess,
        externalActive:
          (deps.externalTracker?.isExternal(sessionId) ?? false) ||
          isBridgeSessionLive,
        externalActivity:
          bridgeView?.activity ??
          deps.externalTracker?.getExternalActivity?.(sessionId),
      });

      if (!runtime.canArchive) {
        return c.json(
          {
            error:
              runtime.archiveBlockReason ??
              "This session cannot be archived right now.",
            code: runtime.archiveBlockCode,
            runtime,
          },
          409,
        );
      }

      const target = await resolveArchiveTarget(deps, sessionId);
      if (!target) {
        return c.json({ error: "Session file not found for archive" }, 404);
      }

      if (usesMetadataOnlyArchive(target.provider)) {
        archiveResult = { physical: false, action: "archive" };
      } else {
        if (activeProcess) {
          await runtimeController.abortProcess(activeProcess.id);
        }
        try {
          const record = await deps.sessionArchiveService.archiveSession({
            sessionId,
            provider: target.provider,
            project: target.project,
            summary: target.summary,
            sessionFilePath: target.sessionFilePath,
            reason: "manual",
          });
          deps.scanner.invalidateCache();
          deps.codexScanner?.invalidateCache();
          deps.cursorScanner?.invalidateCache();
          deps.mcodeScanner?.invalidateCache();
          deps.agyScanner?.invalidateCache();
          emitArchiveFileEvents(deps, record, "delete");
          archiveResult = { physical: true, action: "archive", record };
        } catch (error) {
          if (
            error instanceof ArchiveError &&
            error.code === "already_archived"
          ) {
            archiveResult = {
              physical: true,
              action: "already_archived",
              record: deps.sessionArchiveService.getArchivedSession(sessionId),
            };
          } else if (error instanceof ArchiveError) {
            return c.json(
              { error: error.message, code: error.code },
              archiveHttpStatus(error),
            );
          } else {
            return c.json({ error: "Failed to archive session" }, 500);
          }
        }
      }
    }

    if (body.archived === false && deps.sessionArchiveService) {
      try {
        const { record } =
          await deps.sessionArchiveService.restoreSession(sessionId);
        if (record.provider === "codex") {
          archiveResult = { physical: false, action: "restore" };
        } else {
          deps.scanner.invalidateCache();
          deps.codexScanner?.invalidateCache();
          deps.cursorScanner?.invalidateCache();
          deps.mcodeScanner?.invalidateCache();
          deps.agyScanner?.invalidateCache();
          emitArchiveFileEvents(deps, record, "create");
          archiveResult = { physical: true, action: "restore", record };
        }
      } catch (error) {
        if (error instanceof ArchiveError && error.code === "not_archived") {
          // Existing metadata-only archives still unarchive normally.
          archiveResult = { physical: false, action: "restore" };
        } else if (error instanceof ArchiveError) {
          return c.json(
            { error: error.message, code: error.code },
            archiveHttpStatus(error),
          );
        } else {
          return c.json({ error: "Failed to restore archived session" }, 500);
        }
      }
    }

    const pinned = body.pinned ?? body.starred;
    await deps.sessionMetadataService.updateMetadata(sessionId, {
      title: body.title,
      archived: body.archived,
      // `isStarred` remains the on-disk compatibility key. There is only one
      // durable bit; existing favorites immediately become pins.
      starred: pinned,
    });

    // Emit SSE event so sidebar and other clients can update
    if (deps.eventBus) {
      deps.eventBus.emit({
        type: "session-metadata-changed",
        sessionId,
        title: body.title,
        archived: body.archived,
        pinned,
        starred: pinned,
        timestamp: new Date().toISOString(),
      });
    }

    return c.json({ updated: true, archive: archiveResult });
  });

  // POST /api/projects/:projectId/sessions/:sessionId/clone - Clone a session
  routes.post("/projects/:projectId/sessions/:sessionId/clone", async (c) => {
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    // Check provider supports cloning
    const supportedProviders = ["claude", "codex", "codex-oss"];
    if (!supportedProviders.includes(project.provider)) {
      return c.json(
        { error: `Clone is not supported for ${project.provider} sessions` },
        400,
      );
    }

    let body: { title?: string; provider?: ProviderName } = {};
    try {
      body = await c.req.json();
    } catch {
      // Body is optional
    }

    try {
      // Get session directory from project
      const sessionDir = project.sessionDir;
      if (!sessionDir) {
        return c.json({ error: "Session directory not found" }, 500);
      }

      // Get original session to extract title for the clone
      const reader = deps.readerFactory(project);
      let originalSession = await reader.getSessionSummary(
        sessionId,
        projectId,
      );
      let cloneProvider: ProviderName = project.provider;

      let result: { newSessionId: string; entries: number };

      const shouldCloneFromCodex =
        isCodexProviderName(body.provider) ||
        isCodexProviderName(project.provider) ||
        (!originalSession && project.provider === "claude");

      if (shouldCloneFromCodex) {
        const codexReader = getCodexReader(project.path);
        if (!codexReader) {
          return c.json({ error: "Codex session reader not available" }, 500);
        }
        const filePath = await codexReader.getSessionFilePath(sessionId);
        if (!filePath) {
          return c.json({ error: "Session file not found" }, 404);
        }

        originalSession =
          originalSession ??
          (await codexReader.getSessionSummary(sessionId, projectId)) ??
          null;
        cloneProvider =
          originalSession?.provider ??
          body.provider ??
          (isCodexProviderName(project.provider) ? project.provider : "codex");
        result = await cloneCodexSession(filePath);
        codexReader.invalidateCache();
        deps.codexScanner?.invalidateCache();
      } else {
        result = await cloneClaudeSession(sessionDir, sessionId);
      }

      // Build clone title: use provided title, or derive from original
      let cloneTitle = body.title;
      if (!cloneTitle && deps.sessionMetadataService) {
        // Check for custom title first, then fall back to auto-generated title
        const originalMetadata =
          deps.sessionMetadataService.getMetadata(sessionId);
        const originalTitle =
          originalMetadata?.customTitle ??
          originalMetadata?.aiTitle ??
          originalSession?.aiTitle ??
          originalSession?.title;
        if (originalTitle) {
          cloneTitle = `${originalTitle} [cloned]`;
        }
      }

      // Set the clone title
      if (cloneTitle && deps.sessionMetadataService) {
        await deps.sessionMetadataService.updateMetadata(result.newSessionId, {
          title: cloneTitle,
        });
      }

      return c.json({
        sessionId: result.newSessionId,
        messageCount: result.entries,
        clonedFrom: sessionId,
        provider: cloneProvider,
      });
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to clone session";
      return c.json({ error: message }, 500);
    }
  });

  // ============ Worker Queue Endpoints ============

  // GET /api/status/workers - Get worker activity for safe restart indicator
  routes.get("/status/workers", async (c) => {
    const activity = await runtimeController.getWorkerActivity();
    return c.json({ ...activity, runtimeMode: runtimeController.mode });
  });

  // GET /api/queue - Get all queued requests
  routes.get("/queue", async (c) => {
    const queueStatus = await runtimeController.getQueueStatus();
    return c.json(queueStatus);
  });

  // GET /api/queue/:queueId - Get specific queue entry position
  routes.get("/queue/:queueId", async (c) => {
    const queueId = c.req.param("queueId");
    const position = await runtimeController.getQueuePosition(queueId);

    if (position === undefined) {
      return c.json({ error: "Queue entry not found" }, 404);
    }

    return c.json({ queueId, position });
  });

  // DELETE /api/queue/:queueId - Cancel a queued request
  routes.delete("/queue/:queueId", async (c) => {
    const queueId = c.req.param("queueId");

    const { cancelled } = await runtimeController.cancelQueuedRequest(queueId);
    if (!cancelled) {
      return c.json(
        { error: "Queue entry not found or already processed" },
        404,
      );
    }

    return c.json({ cancelled: true });
  });

  return routes;
}
