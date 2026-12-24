import { stat } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import type { HttpBindings } from "@hono/node-server";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import type { RemoteExecutorConfig } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { compress } from "hono/compress";
import {
  ArchiveError,
  type ArchiveProvider,
  type ArchivedSessionRecord,
  type SessionArchiveService,
} from "./archive/index.js";
import { usesMetadataOnlyArchive } from "./archive/policy.js";
import type { AuthService } from "./auth/AuthService.js";
import { createAuthRoutes } from "./auth/routes.js";
import type { FeishuBindingStore } from "./channels/feishu/binding-store.js";
import type { FeishuDurableInbox } from "./channels/feishu/inbox.js";
import type { FeishuOperationStore } from "./channels/feishu/operation-store.js";
import type { FeishuChannelService } from "./channels/feishu/service.js";
import { CodexAccountsService } from "./codex-bridge/CodexAccountsService.js";
import { readCodexAccountProfiles } from "./codex-bridge/codex-account-home.js";
import type { CodexBridgeController } from "./codex-bridge/types.js";
import { CodexAppServerHistoryReader } from "./codex-history/CodexAppServerHistoryReader.js";
import { getCodexHistoryClient } from "./codex-history/CodexHistoryClient.js";
import { CodexSessionCatalog } from "./codex-history/CodexSessionCatalog.js";
import type { SessionTitleGenerationConfig } from "./config.js";
import { SessionDisplayService } from "./display/SessionDisplayService.js";
import type { FrontendProxy } from "./frontend/index.js";
import type {
  SessionContentIndexService,
  SessionIndexService,
} from "./indexes/index.js";
import type { InteractionBroker } from "./interactions/InteractionBroker.js";
import { SessionInteractionService } from "./interactions/SessionInteractionService.js";
import { LlmGatewayKeysService } from "./llm-gateways/LlmGatewayKeysService.js";
import { getLogger } from "./logging/logger.js";
import type {
  ProjectMetadataService,
  SessionMetadata,
  SessionMetadataService,
} from "./metadata/index.js";
import { updateAllowedHosts } from "./middleware/allowed-hosts.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import {
  corsMiddleware,
  hostCheckMiddleware,
  requireCustomHeader,
} from "./middleware/security.js";
import type { NotificationService } from "./notifications/index.js";
import { AgySessionScanner } from "./projects/agy-scanner.js";
import {
  CODEX_SESSIONS_DIR,
  CodexSessionScanner,
} from "./projects/codex-scanner.js";
import { CursorSessionScanner } from "./projects/cursor-scanner.js";
import { DshSessionScanner } from "./projects/dsh-scanner.js";
import {
  GEMINI_TMP_DIR,
  GeminiSessionScanner,
} from "./projects/gemini-scanner.js";
import { McodeSessionScanner } from "./projects/mcode-scanner.js";
import { CLAUDE_PROJECTS_DIR } from "./projects/paths.js";
import { PiSessionScanner } from "./projects/pi-scanner.js";
import { ProjectScanner } from "./projects/scanner.js";
import {
  type NativePushService,
  PushNotifier,
  type PushService,
} from "./push/index.js";
import { createPushRoutes } from "./push/routes.js";
import type { RecentsService } from "./recents/index.js";
import { createActivityRoutes } from "./routes/activity.js";
import { createBrowserProfilesRoutes } from "./routes/browser-profiles.js";
import { createClientLogsRoutes } from "./routes/client-logs.js";
import { createCodexAccountsRoutes } from "./routes/codex-accounts.js";
import { createCodexBridgeRoutes } from "./routes/codex-bridge.js";
import { createCodexImageRoutes } from "./routes/codex-images.js";
import {
  type CodexTranscriptStoreSource,
  createCodexTranscriptRoutes,
  createDefaultCodexTranscriptStoreSources,
} from "./routes/codex-transcript.js";
import { createConnectionsRoutes } from "./routes/connections.js";
import { createCurlRoutes } from "./routes/curl.js";
import { createDebugStreamingRoutes } from "./routes/debug-streaming.js";
import {
  createDeployRoutes,
  getDeploymentAvailability,
} from "./routes/deploy.js";
import { createDevRoutes } from "./routes/dev.js";
import { createFeishuChannelRoutes } from "./routes/feishu-channel.js";
import { createFeishuUserAuthRoutes } from "./routes/feishu-user-auth.js";
import { createFilesRoutes } from "./routes/files.js";
import { createFsRoutes } from "./routes/fs.js";
import { createGitStatusRoutes } from "./routes/git-status.js";
import { createGlobalSessionsRoutes } from "./routes/global-sessions.js";
import { createHarnessUpdateRoutes } from "./routes/harness-updates.js";
import { health } from "./routes/health.js";
import { createInboxRoutes } from "./routes/inbox.js";
import { createLlmGatewayKeysRoutes } from "./routes/llm-gateway-keys.js";
import { createLocalFileRoutes } from "./routes/local-file.js";
import { createLocalImageRoutes } from "./routes/local-image.js";
import { createNetworkBindingRoutes } from "./routes/network-binding.js";
import { createOnboardingRoutes } from "./routes/onboarding.js";
import { createProcessesRoutes } from "./routes/processes.js";
import { createProjectsRoutes } from "./routes/projects.js";
import { buildProviderProjectCatalog } from "./routes/provider-catalog.js";
import { createProvidersRoutes } from "./routes/providers.js";
import { createRecentsRoutes } from "./routes/recents.js";
import { createReportsRoutes } from "./routes/reports.js";
import { createSearchRoutes } from "./routes/search.js";
import { createServerAdminRoutes } from "./routes/server-admin.js";
import { createServerInfoRoutes } from "./routes/server-info.js";
import {
  createPublicSessionShareRoutes,
  createSessionShareRoutes,
  createSessionTranscriptRoutes,
} from "./routes/session-shares.js";
import { createSessionsRoutes } from "./routes/sessions.js";
import { createSettingsRoutes } from "./routes/settings.js";
import { createSharingRoutes } from "./routes/sharing.js";
import { type UploadDeps, createUploadRoutes } from "./routes/upload.js";
import { createVersionRoutes } from "./routes/version.js";
import { EmbeddedRuntimeController } from "./runtime/EmbeddedRuntimeController.js";
import { RuntimeEventStore } from "./runtime/RuntimeEventStore.js";
import type { RuntimeController } from "./runtime/types.js";
import { agySpawnEnv } from "./sdk/providers/agy.js";
import {
  configureClaudeRemoteExecutors,
  configureClaudeSessionFileObserver,
  getProvider,
} from "./sdk/providers/index.js";
import { isProviderEnabled } from "./sdk/providers/policy.js";
import type { ClaudeSDK, PermissionMode } from "./sdk/types.js";
import type { BrowserProfileService } from "./services/BrowserProfileService.js";
import type { ConnectedBrowsersService } from "./services/ConnectedBrowsersService.js";
import { HarnessUpdateService } from "./services/HarnessUpdateService.js";
import type { ModelInfoService } from "./services/ModelInfoService.js";
import type { NetworkBindingService } from "./services/NetworkBindingService.js";
import type { OhMyRouterBenchmarkService } from "./services/OhMyRouterBenchmarkService.js";
import type { ServerSettingsService } from "./services/ServerSettingsService.js";
import { SessionCommandService } from "./services/SessionCommandService.js";
import { SessionTitleService } from "./services/SessionTitleService.js";
import type { SharingService } from "./services/SharingService.js";
import { SessionShareService } from "./session-shares/SessionShareService.js";
import { createInProcessSessionPayloadLoader } from "./session-shares/session-payload-loader.js";
import {
  type AgyForkLineage,
  AgySessionReader,
} from "./sessions/agy-reader.js";
import { AGY_BRAIN_DIR, AGY_DATA_DIR } from "./sessions/agy-store.js";
import { CodexSessionReader } from "./sessions/codex-reader.js";
import { resolveExistingCodexRolloutPath } from "./sessions/codex-rollout-file.js";
import {
  getCodexSessionManifest,
  invalidateCodexSessionManifest,
} from "./sessions/codex-session-manifest.js";
import {
  CURSOR_ACP_SESSIONS_DIR,
  CursorSessionReader,
} from "./sessions/cursor-reader.js";
import { DshSessionReader } from "./sessions/dsh-reader.js";
import { DSH_SESSIONS_DIR } from "./sessions/dsh-store.js";
import { GeminiSessionReader } from "./sessions/gemini-reader.js";
import { McodeSessionReader } from "./sessions/mcode-reader.js";
import { MCODE_SESSIONS_DIR } from "./sessions/mcode-store.js";
import { PI_SESSIONS_DIR } from "./sessions/pi-files.js";
import { PiSessionReader } from "./sessions/pi-reader.js";
import { normalizeProviderGroup } from "./sessions/provider-groups.js";
import {
  findSessionSummaryAcrossProviders,
  listSessionsAcrossProviders,
  resolveSessionSources,
} from "./sessions/provider-resolution.js";
import { ClaudeSessionReader } from "./sessions/reader.js";
import { loadSessionTitleContext } from "./sessions/session-title-context.js";
import type { ISessionReader } from "./sessions/types.js";
import { ExternalSessionTracker } from "./supervisor/ExternalSessionTracker.js";
import { Supervisor } from "./supervisor/Supervisor.js";
import type { Project, SessionSummary } from "./supervisor/types.js";
import type { EventBus } from "./watcher/index.js";
import { LifecycleWebhookService } from "./webhooks/LifecycleWebhookService.js";

export interface AppOptions {
  /** Legacy SDK interface for mock SDK (for testing) */
  sdk?: ClaudeSDK;
  projectsDir?: string; // override for testing
  idleTimeoutMs?: number;
  defaultPermissionMode?: PermissionMode;
  /** EventBus for file change events */
  eventBus?: EventBus;
  /** WebSocket upgrader from @hono/node-ws (optional) */
  upgradeWebSocket?: UploadDeps["upgradeWebSocket"];
  /** NotificationService for tracking session read state */
  notificationService?: NotificationService;
  /** SessionMetadataService for custom titles and archive status */
  sessionMetadataService?: SessionMetadataService;
  /** ProjectMetadataService for persisting added projects */
  projectMetadataService?: ProjectMetadataService;
  /** SessionIndexService for caching session summaries */
  sessionIndexService?: SessionIndexService;
  /** SessionContentIndexService for full-text content search */
  sessionContentIndexService?: SessionContentIndexService;
  /** Physical cold archive service for moving old provider JSONL files out of hot scan paths */
  sessionArchiveService?: SessionArchiveService;
  /** Project scanner cache TTL in ms (0 = rescan every request). */
  projectScanCacheTtlMs?: number;
  /** Maximum concurrent workers. 0 = unlimited (default) */
  maxWorkers?: number;
  /** Idle threshold in milliseconds for preemption */
  idlePreemptThresholdMs?: number;
  /** Release live provider processes idle longer than this (0 = never) */
  residentIdleTtlMs?: number;
  /** Frontend proxy for dev mode (proxies non-API requests to Vite) */
  frontendProxy?: FrontendProxy;
  /** PushService for web push notifications */
  pushService?: PushService;
  /** NativePushService for Android FCM notifications */
  nativePushService?: NativePushService;
  /** RecentsService for tracking recently visited sessions */
  recentsService?: RecentsService;
  /** Maximum upload file size in bytes. 0 = unlimited */
  maxUploadSizeBytes?: number;
  /** Maximum queue size for pending requests. 0 = unlimited */
  maxQueueSize?: number;
  /** AuthService for cookie-based auth (optional) */
  authService?: AuthService;
  /** Whether auth is disabled by env var (--auth-disable). Bypasses all auth. */
  authDisabled?: boolean;
  /** Whether to trust reverse-proxy forwarding headers (X-Forwarded-Proto, X-Real-IP). */
  trustProxy?: boolean;
  /** Desktop auth token for Tauri app. Requests with matching X-Desktop-Token header bypass auth. */
  desktopAuthToken?: string;
  /** Server host (for server-info endpoint) */
  serverHost?: string;
  /** Server port (for server-info endpoint) */
  serverPort?: number;
  /** Unique installation identifier (for server-info endpoint) */
  installId?: string;
  /** Data directory for persistent state (for onboarding state) */
  dataDir?: string;
  /** NetworkBindingService for runtime binding configuration */
  networkBindingService?: NetworkBindingService;
  /**
   * Holder for network binding change callbacks.
   * The callbacks are set after startServer() initializes the servers.
   */
  networkBindingCallbackHolder?: {
    onLocalhostPortChange?: (
      port: number,
    ) => Promise<{ success: boolean; error?: string; redirectUrl?: string }>;
    onNetworkBindingChange?: (
      config: { host: string; port: number } | null,
    ) => Promise<{ success: boolean; error?: string }>;
  };
  /** ConnectedBrowsersService for tracking active browser connections */
  connectedBrowsers?: ConnectedBrowsersService;
  /** BrowserProfileService for tracking browser profile origins */
  browserProfileService?: BrowserProfileService;
  /** ServerSettingsService for server-wide settings */
  serverSettingsService?: ServerSettingsService;
  /** Keep filesystem watchers in sync with shared Claude session sources. */
  onRemoteExecutorsChanged?: (
    executors: RemoteExecutorConfig[],
  ) => void | Promise<void>;
  /** Runs OhMyRouter model throughput benchmarks from the settings API. */
  ohmyrouterBenchmarkService?: OhMyRouterBenchmarkService;
  /** ModelInfoService for cached model metadata (context windows, etc.) */
  modelInfoService?: ModelInfoService;
  /** SharingService for session sharing */
  sharingService?: SharingService;
  /** Read-only share-link store; defaults to one under `dataDir`. */
  sessionShareService?: SessionShareService;
  /** Codex bridge for externally launched `codex --remote` TUI sessions. */
  codexBridgeService?: CodexBridgeController;
  /** Canonical Codex transcript sources. Primarily injectable for tests/embedders. */
  codexTranscriptStoreSources?: readonly CodexTranscriptStoreSource[];
  /** Self-hosted Feishu/Lark channel configuration and lifecycle. */
  feishuChannelService?: FeishuChannelService;
  /** Protected Feishu scope-to-session bindings exposed to authenticated admins. */
  feishuBindingStore?: FeishuBindingStore;
  /** Durable Feishu event identities used for recovery and opaque deep links. */
  feishuInbox?: FeishuDurableInbox;
  /** Broker-owned interaction projections used for aggregate diagnostics. */
  feishuOperationStore?: FeishuOperationStore;
  /** Adapter-wide readiness, including persistence and recovery. */
  feishuChannelReady?: () => boolean;
  /** User-triggered AI title generation settings. */
  sessionTitleGeneration?: SessionTitleGenerationConfig;
  /** If non-empty, only these provider names are exposed via the API. */
  enabledProviders?: string[];
  /** Whether voice input is enabled. Default: true */
  voiceInputEnabled?: boolean;
  /** Directory containing Markdown report documents for the Reports page. */
  reportsDir?: string;
  /**
   * Optional reverse-proxy URL prefix (e.g. "/yep" when Caddy mounts us at
   * https://host/yep/...). Empty string / omitted = serve at root.
   */
  basePath?: string;
  /** Runtime facade for live agent operations. Defaults to embedded Supervisor mode. */
  runtimeController?: RuntimeController;
  /** Durable authority shared by every interaction channel. */
  interactionBroker?: InteractionBroker;
}

export interface AppResult {
  sessionDisplayService: SessionDisplayService;
  app: Hono<{ Bindings: HttpBindings }>;
  /** Supervisor instance for debug API access */
  supervisor: Supervisor;
  /** Runtime facade used by live session routes */
  runtimeController: RuntimeController;
  /** Provider-neutral pending-input application authority. */
  sessionInteractionService: SessionInteractionService;
  /** Provider-neutral application boundary for session commands. */
  sessionCommandService: SessionCommandService;
  /** Durable CAS authority used by every interaction channel. */
  interactionBroker: InteractionBroker;
  /** Project scanner for debug API access */
  scanner: ProjectScanner;
  /** Session reader factory for debug API access */
  readerFactory: (project: Project) => ISessionReader;
}

const AUTO_ARCHIVE_AGE_DAYS = 7;
const AUTO_ARCHIVE_AGE_MS = AUTO_ARCHIVE_AGE_DAYS * 24 * 60 * 60 * 1000;

/**
 * Smallest response worth compressing.
 *
 * Below roughly a packet's worth of payload the CPU and header cost outweigh the
 * saving, and most small responses here are status probes on the hot path.
 */
const COMPRESSION_THRESHOLD_BYTES = 1024;

function normalizeArchiveProviderName(
  provider: string | undefined,
): ArchiveProvider | null {
  const group = normalizeProviderGroup(provider);
  // Auto-archive only sweeps claude/codex session files.
  return group === "claude" || group === "codex" ? group : null;
}

async function findSessionFileForArchive(
  project: Project,
  reader: ISessionReader,
  sourceSessionDir: string,
  sessionId: string,
): Promise<string | null> {
  const direct = await reader.getSessionFilePath?.(sessionId);
  if (direct) return direct;

  const dirs = [
    sourceSessionDir,
    project.sessionDir,
    ...(project.mergedSessionDirs ?? []),
  ];
  const seen = new Set<string>();
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    const candidate = join(dir, `${sessionId}.jsonl`);
    try {
      const stats = await stat(candidate);
      if (stats.isFile()) return candidate;
    } catch {
      // Try the next candidate.
    }
  }

  return null;
}

function emitArchiveFileChange(
  eventBus: EventBus | undefined,
  record: ArchivedSessionRecord,
  roots: { claudeProjectsDir: string; codexSessionsDir: string },
  changeType: "create" | "delete",
): void {
  if (!eventBus) return;

  const providerRoot =
    record.provider === "codex"
      ? roots.codexSessionsDir
      : roots.claudeProjectsDir;

  for (const file of record.files) {
    if (file.kind !== "session") continue;
    eventBus.emit({
      type: "file-change",
      provider: record.provider,
      path: file.originalPath,
      relativePath: relative(providerRoot, file.originalPath),
      changeType,
      timestamp: new Date().toISOString(),
      fileType: "session",
    });
  }
}

export function shouldSkipAutoArchiveForPinnedSession(
  session: Pick<SessionSummary, "isStarred" | "isProviderPinned">,
  metadata: Pick<SessionMetadata, "isStarred"> | undefined,
): boolean {
  // A pin in the provider's own app (e.g. Cursor App) is read-only to Yep and
  // signals the same intent to keep the session around.
  if (session.isProviderPinned) return true;
  // `isStarred` is the legacy persisted key now interpreted as the session's
  // pin. Keeping the same bit preserves existing favorites and their retention
  // protection without a second source of truth.
  return metadata?.isStarred ?? session.isStarred ?? false;
}

/**
 * Durable event journal for the embedded runtime.
 *
 * Without it `subscribeSession` can only replay `Process.getMessageHistory()`,
 * which keeps roughly the last 15–30 seconds. A shell that is disconnected for
 * longer — the mobile shell drops its subscriptions whenever the document is
 * hidden — therefore loses every message produced in the meantime and can only
 * recover by reloading the persisted transcript. Journaling to disk (the same
 * store the standalone runtime worker uses) lets a reconnect resume from the
 * client's last message id instead.
 *
 * Disabled without a data directory (route tests, embedded fixtures) or when
 * `YEP_RUNTIME_EVENT_JOURNAL=0`.
 */
export function createEmbeddedRuntimeEventStore(
  dataDir: string | undefined,
): RuntimeEventStore | undefined {
  if (!dataDir || process.env.YEP_RUNTIME_EVENT_JOURNAL === "0") {
    return undefined;
  }
  const store = new RuntimeEventStore({
    eventsDir: join(dataDir, "runtime", "events"),
  });
  void store.warmSessionIndex();
  return store;
}

export function createApp(options: AppOptions): AppResult {
  configureClaudeRemoteExecutors(
    options.serverSettingsService?.getSetting("remoteExecutors") ?? [],
  );

  // When running behind a reverse proxy that adds a path prefix (Caddy
  // exposes us at /yep/), wrap the Hono instance so every subsequent
  // .use/.route/.get call matches the prefixed URL automatically — we
  // never have to remember to template `${basePath}/api/...` anywhere
  // below.
  const basePath = options.basePath ?? "";
  const root = new Hono<{ Bindings: HttpBindings }>();
  const app = basePath ? root.basePath(basePath) : root;

  // Response compression, registered before the security middleware so it wraps
  // every `/api/*` response including error bodies.
  //
  // Session payloads are dominated by server-rendered augment output — on a
  // measured 1.72 MB pi session response, `_highlightedContentHtml` alone was
  // 1.49 MB (73%) — and that HTML is highly redundant: gzip took the whole body
  // to 0.238 MB, a 7.2:1 ratio. Uncompressed that response needed roughly two
  // minutes over a throttled remote tunnel.
  //
  // Hono's middleware is safe to apply broadly here: it skips responses that
  // already carry `Content-Encoding` or `Transfer-Encoding` (so `streamSSE`
  // output is untouched, and `text/event-stream` is excluded from its
  // compressible-type list as well), skips non-compressible content types (the
  // APK and image downloads served through `stream()`), honours
  // `Cache-Control: no-transform`, and leaves bodies under the threshold alone.
  app.use("/api/*", compress({ threshold: COMPRESSION_THRESHOLD_BYTES }));

  // Security middleware: host validation, CORS, custom header requirement
  app.use("/api/*", hostCheckMiddleware);
  app.use("/api/*", corsMiddleware);
  app.use("/api/*", requireCustomHeader);

  // Auth middleware (if authService is provided)
  // The middleware checks authService.isEnabled() dynamically
  if (options.authService) {
    app.use(
      "/api/*",
      createAuthMiddleware({
        authService: options.authService,
        authDisabled: options.authDisabled,
        desktopAuthToken: options.desktopAuthToken,
        basePath,
        trustProxy: options.trustProxy,
      }),
    );
  }

  // Auth routes (always mounted if authService is provided)
  // This allows checking auth status and enabling/disabling from settings
  if (options.authService) {
    app.route(
      "/api/auth",
      createAuthRoutes({
        authService: options.authService,
        authDisabled: options.authDisabled,
        desktopAuthToken: options.desktopAuthToken,
        basePath,
        trustProxy: options.trustProxy,
      }),
    );
  }

  // Create dependencies
  const providerEnabled = (name: string): boolean =>
    isProviderEnabled(name, options.enabledProviders);
  const codexEnabled = providerEnabled("codex") || providerEnabled("codex-oss");
  const geminiEnabled =
    providerEnabled("gemini") || providerEnabled("gemini-acp");
  const codexScanner = codexEnabled ? new CodexSessionScanner() : undefined;
  const geminiScanner = geminiEnabled ? new GeminiSessionScanner() : undefined;
  const piScanner = providerEnabled("pi")
    ? new PiSessionScanner({ sessionsDir: PI_SESSIONS_DIR })
    : undefined;
  const cursorScanner = providerEnabled("cursor")
    ? new CursorSessionScanner()
    : undefined;
  const mcodeScanner = providerEnabled("mcode")
    ? new McodeSessionScanner()
    : undefined;
  const agyScanner = providerEnabled("agy")
    ? new AgySessionScanner()
    : undefined;
  // DeepSeek Harness is read-only: sessions are listed and displayed, while
  // the embedded dsh Web UI owns every mutation.
  const dshScanner = providerEnabled("dsh")
    ? new DshSessionScanner()
    : undefined;
  const scanner = new ProjectScanner({
    projectsDir: options.projectsDir,
    remoteExecutors:
      options.serverSettingsService?.getSetting("remoteExecutors") ?? [],
    codexScanner,
    geminiScanner,
    piScanner,
    cursorScanner,
    mcodeScanner,
    agyScanner,
    dshScanner,
    enableCodex: codexEnabled,
    enableGemini: geminiEnabled,
    enablePi: Boolean(piScanner),
    enableCursor: Boolean(cursorScanner),
    enableMcode: Boolean(mcodeScanner),
    enableAgy: Boolean(agyScanner),
    enableDsh: Boolean(dshScanner),
    projectMetadataService: options.projectMetadataService,
    eventBus: options.eventBus,
    cacheTtlMs: options.projectScanCacheTtlMs,
    snapshotCachePath: options.dataDir
      ? join(options.dataDir, "indexes", "project-snapshot.json")
      : undefined,
  });
  configureClaudeSessionFileObserver((update) => {
    scanner.invalidateCache();
    options.eventBus?.emit({
      type: "file-change",
      provider: "claude",
      path: update.localPath,
      relativePath: relative(update.projectsDir, update.localPath),
      changeType: "modify",
      timestamp: new Date().toISOString(),
      fileType: "session",
    });
  });
  const readerCache = new Map<string, ISessionReader>();
  const maxReaderCacheSize = 500;

  // Pi readers cache parsed sessions. That cache is large, so invalidate only
  // the file that changed instead of making every project reparse its whole
  // history.
  options.eventBus?.subscribe((event) => {
    if (event.type !== "file-change" || event.provider !== "pi") {
      return;
    }
    for (const reader of readerCache.values()) {
      if (reader instanceof PiSessionReader) {
        reader.invalidateFile(event.path);
      }
    }
  });

  const getOrCreateReader = <T extends ISessionReader>(
    key: string,
    factory: () => T,
  ): T => {
    const cached = readerCache.get(key);
    if (cached) return cached as T;

    const reader = factory();
    readerCache.set(key, reader);

    while (readerCache.size > maxReaderCacheSize) {
      const oldestKey = readerCache.keys().next().value;
      if (!oldestKey) break;
      readerCache.delete(oldestKey);
    }

    return reader;
  };

  /**
   * Create a session reader appropriate for the project's provider.
   * Routes call this with the project to get the right reader.
   */
  // agy keeps no fork lineage; Yep's metadata records its edit forks.
  const agyForkLineage = (): AgyForkLineage[] => {
    const lineage: AgyForkLineage[] = [];
    for (const [sessionId, metadata] of Object.entries(
      options.sessionMetadataService?.getAllMetadata() ?? {},
    )) {
      if (metadata.provider !== "agy" || !metadata.forkParentSessionId) {
        continue;
      }
      lineage.push({
        sessionId,
        forkParentSessionId: metadata.forkParentSessionId,
        forkTargetMessageId: metadata.forkTargetMessageId,
      });
    }
    return lineage;
  };
  const readerFactory = (project: Project): ISessionReader => {
    const mergedKey =
      project.mergedSessionDirs && project.mergedSessionDirs.length > 0
        ? `::merged=${project.mergedSessionDirs.join(",")}`
        : "";

    switch (project.provider) {
      case "codex":
      case "codex-oss":
        return getOrCreateReader(
          `codex::${project.sessionDir}::${project.path}`,
          () =>
            new CodexSessionReader({
              sessionsDir: project.sessionDir,
              projectPath: project.path,
            }),
        );
      case "gemini":
      case "gemini-acp":
        return getOrCreateReader(
          `gemini::${GEMINI_TMP_DIR}::${project.path}`,
          () =>
            new GeminiSessionReader({
              sessionsDir: GEMINI_TMP_DIR,
              projectPath: project.path,
              hashToCwd: geminiScanner?.getHashToCwd(),
            }),
        );
      case "claude":
      case "claude-ollama": {
        const mis = options.modelInfoService;
        return getOrCreateReader(
          `claude::${project.sessionDir}${mergedKey}`,
          () =>
            new ClaudeSessionReader({
              sessionDir: project.sessionDir,
              additionalDirs: project.mergedSessionDirs,
              getContextWindow: mis
                ? (model, provider, sessionId) =>
                    mis.getContextWindow(model, provider, sessionId)
                : undefined,
            }),
        );
      }
      case "pi": {
        const mis = options.modelInfoService;
        return getOrCreateReader(
          `pi::${PI_SESSIONS_DIR}::${project.path}`,
          () =>
            new PiSessionReader({
              sessionsDir: PI_SESSIONS_DIR,
              projectPath: project.path,
              getContextWindow: mis
                ? (model, provider, sessionId) =>
                    mis.getCachedContextWindow(model, provider, sessionId)
                : undefined,
            }),
        );
      }
      case "cursor":
        return getOrCreateReader(
          `cursor::${CURSOR_ACP_SESSIONS_DIR}::${project.path}`,
          () =>
            new CursorSessionReader({
              sessionsDir: CURSOR_ACP_SESSIONS_DIR,
              projectPath: project.path,
            }),
        );
      case "dsh":
        return getOrCreateReader(
          `dsh::${DSH_SESSIONS_DIR}::${project.path}`,
          () =>
            new DshSessionReader({
              sessionsDir: DSH_SESSIONS_DIR,
              projectPath: project.path,
            }),
        );
      case "agy": {
        const mis = options.modelInfoService;
        return getOrCreateReader(
          `agy::${AGY_DATA_DIR}::${project.path}`,
          () =>
            new AgySessionReader({
              projectPath: project.path,
              getForkLineage: agyForkLineage,
              getContextWindow: mis
                ? (model, provider, sessionId) =>
                    mis.getCachedContextWindow(model, provider, sessionId)
                : undefined,
            }),
        );
      }
      case "mcode": {
        const mis = options.modelInfoService;
        return getOrCreateReader(
          `mcode::${MCODE_SESSIONS_DIR}::${project.path}`,
          () =>
            new McodeSessionReader({
              sessionsDir: MCODE_SESSIONS_DIR,
              projectPath: project.path,
              getContextWindow: mis
                ? (model, provider, sessionId) =>
                    mis.getCachedContextWindow(model, provider, sessionId)
                : undefined,
            }),
        );
      }
      // Fallback keeps the switch exhaustive over ProviderName; unknown
      // providers read as Claude (matches the client's GenericProvider).
      default: {
        const mis = options.modelInfoService;
        return getOrCreateReader(
          `claude::${project.sessionDir}${mergedKey}`,
          () =>
            new ClaudeSessionReader({
              sessionDir: project.sessionDir,
              additionalDirs: project.mergedSessionDirs,
              getContextWindow: mis
                ? (model, provider, sessionId) =>
                    mis.getContextWindow(model, provider, sessionId)
                : undefined,
            }),
        );
      }
    }
  };
  const codexReaderFactory = (projectPath: string): CodexSessionReader =>
    getOrCreateReader(
      `codex-extra::${CODEX_SESSIONS_DIR}::${projectPath}`,
      () =>
        new CodexSessionReader({
          sessionsDir: CODEX_SESSIONS_DIR,
          projectPath,
        }),
    );
  const codexHistoryClient =
    codexEnabled && !options.sdk
      ? getCodexHistoryClient({
          resolveThreadCodexHome: (sessionId) => {
            const accountId =
              options.sessionMetadataService?.getCodexAccountId?.(sessionId);
            if (!accountId || accountId === "default") return undefined;
            // History databases are private per home even though rollouts are
            // shared. Reading another home's empty projection is not history.
            const profile = readCodexAccountProfiles(options.dataDir).find(
              (account) => account.id === accountId,
            );
            if (!profile)
              throw new Error("Codex history account is unavailable");
            return profile.codexHome;
          },
        })
      : undefined;
  const codexAppServerHistoryReader = codexHistoryClient
    ? new CodexAppServerHistoryReader({
        client: codexHistoryClient,
        readInterAgentMessages: (sessionId, projectPath, turnIds, itemIds) =>
          codexReaderFactory(projectPath).getInterAgentMessages(
            sessionId,
            turnIds,
            itemIds,
          ),
        readInterAgentRevision: (sessionId, projectPath) =>
          codexReaderFactory(projectPath).getInterAgentRevision(sessionId),
      })
    : undefined;
  const codexSessionCatalog = codexHistoryClient
    ? new CodexSessionCatalog({
        client: codexHistoryClient,
        sessionsDir: CODEX_SESSIONS_DIR,
      })
    : undefined;
  codexScanner?.setSessionCatalog(codexSessionCatalog);
  options.eventBus?.subscribe((event) => {
    if (event.type !== "file-change" || event.provider !== "codex") return;
    invalidateCodexSessionManifest(CODEX_SESSIONS_DIR);
    const match = basename(event.path).match(
      /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i,
    );
    if (match?.[1] && event.changeType === "delete") {
      codexSessionCatalog?.invalidateSession(match[1]);
    } else {
      // Create/modify must not evict a manifest-confirmed row while the state
      // DB is still catching up. Expire the snapshot and let reconciliation
      // refresh it in place; only a confirmed delete removes the overlay.
      codexSessionCatalog?.invalidate();
    }
  });
  const geminiReaderFactory = (projectPath: string): GeminiSessionReader =>
    getOrCreateReader(
      `gemini-extra::${GEMINI_TMP_DIR}::${projectPath}`,
      () =>
        new GeminiSessionReader({
          sessionsDir: GEMINI_TMP_DIR,
          projectPath,
          hashToCwd: geminiScanner?.getHashToCwd(),
        }),
    );
  const piReaderFactory = (projectPath: string): PiSessionReader =>
    getOrCreateReader(`pi::${PI_SESSIONS_DIR}::${projectPath}`, () => {
      const mis = options.modelInfoService;
      return new PiSessionReader({
        sessionsDir: PI_SESSIONS_DIR,
        projectPath,
        getContextWindow: mis
          ? (model, provider, sessionId) =>
              mis.getCachedContextWindow(model, provider, sessionId)
          : undefined,
      });
    });
  const cursorReaderFactory = (projectPath: string): CursorSessionReader =>
    getOrCreateReader(
      `cursor-extra::${CURSOR_ACP_SESSIONS_DIR}::${projectPath}`,
      () =>
        new CursorSessionReader({
          sessionsDir: CURSOR_ACP_SESSIONS_DIR,
          projectPath,
        }),
    );
  const mcodeReaderFactory = (projectPath: string): McodeSessionReader =>
    getOrCreateReader(
      `mcode-extra::${MCODE_SESSIONS_DIR}::${projectPath}`,
      () => {
        const mis = options.modelInfoService;
        return new McodeSessionReader({
          sessionsDir: MCODE_SESSIONS_DIR,
          projectPath,
          getContextWindow: mis
            ? (model, provider, sessionId) =>
                mis.getCachedContextWindow(model, provider, sessionId)
            : undefined,
        });
      },
    );
  const agyReaderFactory = (projectPath: string): AgySessionReader =>
    getOrCreateReader(`agy-extra::${AGY_DATA_DIR}::${projectPath}`, () => {
      const mis = options.modelInfoService;
      return new AgySessionReader({
        projectPath,
        getForkLineage: agyForkLineage,
        getContextWindow: mis
          ? (model, provider, sessionId) =>
              mis.getCachedContextWindow(model, provider, sessionId)
          : undefined,
      });
    });
  const dshReaderFactory = dshScanner
    ? (projectPath: string): DshSessionReader =>
        getOrCreateReader(
          `dsh-extra::${DSH_SESSIONS_DIR}::${projectPath}`,
          () =>
            new DshSessionReader({
              sessionsDir: DSH_SESSIONS_DIR,
              projectPath,
            }),
        )
    : undefined;
  const getSessionSummary = async (sessionId: string, projectId: string) => {
    const project = await scanner.getProject(projectId);
    if (!project) return null;
    const resolved = await findSessionSummaryAcrossProviders(
      project,
      sessionId,
      project.id,
      {
        readerFactory,
        sessionMetadataService: options.sessionMetadataService,
        codexSessionsDir: CODEX_SESSIONS_DIR,
        codexReaderFactory,
        geminiSessionsDir: GEMINI_TMP_DIR,
        geminiReaderFactory,
        geminiHashToCwd: geminiScanner?.getHashToCwd(),
        piSessionsDir: PI_SESSIONS_DIR,
        piReaderFactory,
        mcodeReaderFactory,
        agyReaderFactory,
        dshReaderFactory,
        cursorSessionsDir: CURSOR_ACP_SESSIONS_DIR,
        cursorReaderFactory,
      },
      options.sessionMetadataService?.getProvider(sessionId),
    );
    return resolved?.summary ?? null;
  };
  const supervisor = new Supervisor({
    // Claude Code used to be the implicit provider. Codex is the supported
    // default now; tests can still supply the legacy mock SDK explicitly.
    provider: options.sdk ? undefined : (getProvider("codex") ?? undefined),
    sdk: options.sdk,
    idleTimeoutMs: options.idleTimeoutMs,
    defaultPermissionMode: options.defaultPermissionMode,
    eventBus: options.eventBus,
    maxWorkers: options.maxWorkers,
    idlePreemptThresholdMs: options.idlePreemptThresholdMs,
    residentIdleTtlMs: options.residentIdleTtlMs,
    maxQueueSize: options.maxQueueSize,
    enabledProviders: options.enabledProviders,
    // Save executor for remote sessions to support resume
    onSessionExecutor: options.sessionMetadataService
      ? (sessionId, executor) =>
          options.sessionMetadataService?.setExecutor(sessionId, executor) ??
          Promise.resolve()
      : undefined,
    onSessionIdChanged: options.sessionMetadataService
      ? async (oldSessionId, newSessionId, projectId) => {
          await options.sessionMetadataService?.remapSessionId(
            oldSessionId,
            newSessionId,
          );
          options.eventBus?.emit({
            type: "session-metadata-changed",
            sessionId: newSessionId,
            projectId,
            timestamp: new Date().toISOString(),
          });
        }
      : undefined,
    onSessionSummary: getSessionSummary,
  });
  const runtimeController =
    options.runtimeController ??
    new EmbeddedRuntimeController(
      supervisor,
      options.eventBus,
      createEmbeddedRuntimeEventStore(options.dataDir),
    );
  const sessionInteractionService = new SessionInteractionService({
    runtimeController,
    codexBridgeService: options.codexBridgeService,
    sessionMetadataService: options.sessionMetadataService,
    eventBus: options.eventBus,
    interactionBroker: options.interactionBroker,
  });
  const interactionBroker = sessionInteractionService.getInteractionBroker();
  const sessionCommandService = new SessionCommandService({
    runtimeController,
    scanner,
    readerFactory,
    sessionInteractionService,
    sessionMetadataService: options.sessionMetadataService,
    eventBus: options.eventBus,
    serverSettingsService: options.serverSettingsService,
    modelInfoService: options.modelInfoService,
    recentsService: options.recentsService,
    codexSessionsDir: CODEX_SESSIONS_DIR,
    codexReaderFactory,
    geminiScanner,
    geminiSessionsDir: GEMINI_TMP_DIR,
    geminiReaderFactory,
    piSessionsDir: PI_SESSIONS_DIR,
    piReaderFactory,
    mcodeReaderFactory,
    agyReaderFactory,
    dshReaderFactory,
    enabledProviders: options.enabledProviders,
  });

  // Bridge clients observe the shared Codex upstream and
  // replay lifecycle changes onto the EventBus. Teach them which sessions the
  // agent runtime owns so they stay silent about ownership for owned sessions;
  // otherwise a bridge poll racing the runtime's own ownership event flips
  // the client into a transient "external session" banner during resume.
  //
  // This must go through runtimeController, not the local Supervisor: with an
  // external runtime the processes live in another process and the Supervisor
  // created above owns nothing, so asking it would report every runtime-owned
  // session as external.
  const bridgeOwnershipResolver = async (sessionId: string): Promise<boolean> =>
    Boolean(await runtimeController.getProcessForSession(sessionId));
  options.codexBridgeService?.setOwnershipResolver?.(bridgeOwnershipResolver);

  // Create external session tracker if eventBus is available
  const externalTracker = options.eventBus
    ? new ExternalSessionTracker({
        eventBus: options.eventBus,
        supervisor,
        scanner,
        decayMs: 30000, // 30 seconds
        // Callback to get session summary for new external sessions
        // projectId is now UrlProjectId (base64url) - ExternalSessionTracker converts it
        getSessionSummary,
        getRuntimeProcess: (sessionId) =>
          runtimeController.getProcessForSession(sessionId),
        listRuntimeProcesses: () => runtimeController.listProcesses(),
      })
    : undefined;

  let sessionTitleService: SessionTitleService | undefined;
  if (
    options.eventBus &&
    options.sessionMetadataService &&
    options.sessionTitleGeneration?.enabled
  ) {
    sessionTitleService = new SessionTitleService({
      eventBus: options.eventBus,
      metadataService: options.sessionMetadataService,
      ...options.sessionTitleGeneration,
      loadSession: async (sessionId, projectId) => {
        const project = await scanner.getProject(projectId);
        if (!project) return null;
        const resolved = await findSessionSummaryAcrossProviders(
          project,
          sessionId,
          project.id,
          {
            readerFactory,
            sessionMetadataService: options.sessionMetadataService,
            codexSessionsDir: CODEX_SESSIONS_DIR,
            codexReaderFactory,
            geminiSessionsDir: GEMINI_TMP_DIR,
            geminiReaderFactory,
            geminiHashToCwd: geminiScanner?.getHashToCwd(),
            piSessionsDir: PI_SESSIONS_DIR,
            piReaderFactory,
            mcodeReaderFactory,
            agyReaderFactory,
            dshReaderFactory,
          },
          options.sessionMetadataService?.getProvider(sessionId),
        );
        if (!resolved) return null;
        const session = await loadSessionTitleContext(
          resolved.source.reader,
          sessionId,
          project.id,
          codexAppServerHistoryReader &&
            normalizeProviderGroup(resolved.summary.provider) === "codex"
            ? {
                getSession: async (id, pid, after, readOptions = {}) => {
                  const result = await codexAppServerHistoryReader.getSession(
                    id,
                    pid,
                    project.path,
                    after,
                    { ...readOptions, titleProjection: true },
                  );
                  return result.kind === "loaded" ? result.session : null;
                },
              }
            : undefined,
        );
        if (!session) return null;

        const metadata = options.sessionMetadataService?.getMetadata(sessionId);
        return {
          ...session,
          customTitle: metadata?.customTitle ?? session.customTitle,
          aiTitle: metadata?.aiTitle ?? session.aiTitle,
        };
      },
    });
    // Do not call SessionTitleService.start(): that legacy hook subscribes to
    // lifecycle events and performs automatic/backfill generation. The product
    // path is intentionally manual-only through the POST route below.
    getLogger().info(
      {
        model: options.sessionTitleGeneration.model,
        apiBase: options.sessionTitleGeneration.apiBase,
        subModule: options.sessionTitleGeneration.subModule,
        retryMaxAttempts: options.sessionTitleGeneration.retryMaxAttempts,
      },
      "[SessionTitleService] Manual title generation enabled",
    );
  }

  if (options.sessionArchiveService) {
    const archiveService = options.sessionArchiveService;
    archiveService.startDailyScheduler(async () => {
      const cutoffMs = Date.now() - AUTO_ARCHIVE_AGE_MS;
      const projects = await scanner.listProjects();
      const providerCatalog = await buildProviderProjectCatalog({
        projects,
        codexScanner,
        geminiScanner,
        piScanner,
        cursorScanner,
        mcodeScanner,
        agyScanner,
        dshScanner,
      });
      const roots = {
        claudeProjectsDir: options.projectsDir ?? CLAUDE_PROJECTS_DIR,
        codexSessionsDir: CODEX_SESSIONS_DIR,
      };
      const resolutionDeps = {
        readerFactory,
        codexSessionsDir: CODEX_SESSIONS_DIR,
        codexReaderFactory,
        geminiSessionsDir: GEMINI_TMP_DIR,
        geminiReaderFactory,
        geminiHashToCwd: geminiScanner?.getHashToCwd(),
        piSessionsDir: PI_SESSIONS_DIR,
        piReaderFactory,
        mcodeReaderFactory,
        agyReaderFactory,
        dshReaderFactory,
        cursorSessionsDir: CURSOR_ACP_SESSIONS_DIR,
        cursorReaderFactory,
      };
      const seenSessionIds = new Set<string>();
      let archivedCount = 0;
      let skippedCount = 0;
      let failedCount = 0;

      getLogger().info(
        `[SessionArchiveService] Auto-archive scan started (olderThanDays=${AUTO_ARCHIVE_AGE_DAYS})`,
      );

      for (const project of projects) {
        const sources = resolveSessionSources(
          project,
          resolutionDeps,
          providerCatalog,
        );

        for (const source of sources) {
          const archiveProvider = normalizeArchiveProviderName(source.provider);
          if (!archiveProvider) continue;

          let sessions: SessionSummary[];
          try {
            sessions = options.sessionIndexService
              ? await options.sessionIndexService.getSessionsWithCache(
                  source.sessionDir,
                  project.id,
                  source.reader,
                  { allowStale: true },
                )
              : await source.reader.listSessions(project.id);
          } catch (error) {
            failedCount++;
            getLogger().warn(
              { err: error, projectId: project.id, provider: source.provider },
              "[SessionArchiveService] Failed to list sessions for auto-archive",
            );
            continue;
          }

          for (const session of sessions) {
            if (seenSessionIds.has(session.id)) continue;
            seenSessionIds.add(session.id);

            const updatedAtMs = new Date(session.updatedAt).getTime();
            if (!Number.isFinite(updatedAtMs) || updatedAtMs >= cutoffMs) {
              skippedCount++;
              continue;
            }
            if (archiveService.isArchived(session.id)) {
              skippedCount++;
              continue;
            }
            const metadata = options.sessionMetadataService?.getMetadata(
              session.id,
            );
            if (metadata?.isArchived) {
              skippedCount++;
              continue;
            }
            if (shouldSkipAutoArchiveForPinnedSession(session, metadata)) {
              skippedCount++;
              continue;
            }
            if (
              (await runtimeController.getProcessForSession(session.id)) ||
              externalTracker?.isExternal(session.id)
            ) {
              skippedCount++;
              continue;
            }

            try {
              if (usesMetadataOnlyArchive(archiveProvider)) {
                // Never move a Codex rollout or emit a synthetic file deletion.
                // Without metadata storage there is nothing safe to archive.
                if (!options.sessionMetadataService) {
                  skippedCount++;
                  continue;
                }
                await options.sessionMetadataService.setArchived(
                  session.id,
                  true,
                );
                archivedCount++;
                options.eventBus?.emit({
                  type: "session-metadata-changed",
                  sessionId: session.id,
                  projectId: session.projectId,
                  archived: true,
                  timestamp: new Date().toISOString(),
                });
                continue;
              }
              const sessionFilePath = await findSessionFileForArchive(
                project,
                source.reader,
                source.sessionDir,
                session.id,
              );
              if (!sessionFilePath) {
                skippedCount++;
                continue;
              }

              const record = await archiveService.archiveSession({
                sessionId: session.id,
                provider: archiveProvider,
                project,
                summary: session,
                sessionFilePath,
                reason: "auto",
              });
              archivedCount++;

              await options.sessionMetadataService?.setArchived(
                session.id,
                true,
              );
              options.eventBus?.emit({
                type: "session-metadata-changed",
                sessionId: session.id,
                projectId: session.projectId,
                archived: true,
                timestamp: new Date().toISOString(),
              });
              emitArchiveFileChange(options.eventBus, record, roots, "delete");
            } catch (error) {
              if (
                error instanceof ArchiveError &&
                (error.code === "already_archived" ||
                  error.code === "unsupported_provider")
              ) {
                skippedCount++;
                continue;
              }
              failedCount++;
              getLogger().warn(
                { err: error, sessionId: session.id },
                "[SessionArchiveService] Failed to auto-archive session",
              );
            }
          }
        }
      }

      if (archivedCount > 0) {
        scanner.invalidateCache();
        codexScanner?.invalidateCache();
      }
      getLogger().info(
        `[SessionArchiveService] Auto-archive scan finished archived=${archivedCount} skipped=${skippedCount} failed=${failedCount}`,
      );
    });
  }

  // Create PushNotifier if push notifications are enabled
  // This sends push notifications when sessions need user input
  if (options.eventBus && options.pushService) {
    new PushNotifier({
      eventBus: options.eventBus,
      pushService: options.pushService,
      nativePushService: options.nativePushService,
      notificationService: options.notificationService,
      sessionMetadataService: options.sessionMetadataService,
      runtimeController,
      supervisor,
      bridgeControllers: [options.codexBridgeService],
      connectedBrowsers: options.connectedBrowsers,
    });
  }

  if (options.eventBus && options.serverSettingsService) {
    new LifecycleWebhookService({
      eventBus: options.eventBus,
      runtimeController,
      supervisor,
      serverSettingsService: options.serverSettingsService,
    });
  }

  // Health check (outside /api — needs CORS for Tauri desktop app)
  app.use("/health/*", corsMiddleware);
  app.route("/health", health);

  // Version check (outside /api for easy access)
  app.route(
    "/api/version",
    createVersionRoutes({
      installId: options.installId,
      voiceInputEnabled: options.voiceInputEnabled,
      isDeploymentAvailable: () =>
        getDeploymentAvailability({ dataDir: options.dataDir }).available,
    }),
  );

  // Server info (host/port binding info for Local Access settings)
  if (options.serverHost && options.serverPort) {
    app.route(
      "/api/server-info",
      createServerInfoRoutes({
        host: options.serverHost,
        port: options.serverPort,
        installId: options.installId,
      }),
    );
  }

  // Server admin routes (restart, always available for remote clients)
  app.route(
    "/api/server",
    createServerAdminRoutes({
      supervisor,
      runtimeController,
      notificationService: options.notificationService,
      dataDir: options.dataDir,
    }),
  );

  app.route(
    "/api/deploy",
    createDeployRoutes({
      dataDir: options.dataDir,
    }),
  );

  // Network binding routes (runtime port/interface configuration)
  if (
    options.networkBindingService &&
    options.networkBindingCallbackHolder &&
    options.eventBus
  ) {
    app.route(
      "/api/network-binding",
      createNetworkBindingRoutes({
        networkBindingService: options.networkBindingService,
        eventBus: options.eventBus,
        onLocalhostPortChange: async (port) => {
          const callback =
            options.networkBindingCallbackHolder?.onLocalhostPortChange;
          if (!callback) {
            return { success: false, error: "Callback not configured" };
          }
          return callback(port);
        },
        onNetworkBindingChange: async (config) => {
          const callback =
            options.networkBindingCallbackHolder?.onNetworkBindingChange;
          if (!callback) {
            return { success: false, error: "Callback not configured" };
          }
          return callback(config);
        },
      }),
    );
  }

  // Onboarding routes (first-run wizard state)
  if (options.dataDir) {
    app.route(
      "/api/onboarding",
      createOnboardingRoutes({ dataDir: options.dataDir }),
    );
  }

  // Client logs routes (remote log collection for connection diagnostics)
  if (options.dataDir) {
    app.route(
      "/api/client-logs",
      createClientLogsRoutes({ dataDir: options.dataDir }),
    );
  }

  if (options.codexBridgeService) {
    app.route(
      "/api/codex-bridge",
      createCodexBridgeRoutes({
        codexBridgeService: options.codexBridgeService,
      }),
    );
  }

  // Multi-account Codex usage / login (works independently of the bridge).
  if (options.dataDir) {
    app.route(
      "/api/codex-accounts",
      createCodexAccountsRoutes({
        codexAccountsService: new CodexAccountsService({
          dataDir: options.dataDir,
        }),
      }),
    );
  }

  // Selectable LLM gateway keys (Pi sessions pick one per session).
  app.route(
    "/api/llm-gateway-keys",
    createLlmGatewayKeysRoutes({
      llmGatewayKeysService: new LlmGatewayKeysService(),
    }),
  );

  const codexTranscriptStoreSources =
    options.codexTranscriptStoreSources ??
    (options.dataDir
      ? createDefaultCodexTranscriptStoreSources({
          dataDir: options.dataDir,
          providerEventStorePath:
            process.env.YEP_CODEX_EVENT_STORE_PATH?.trim(),
        })
      : []);

  const sessionDisplayService = new SessionDisplayService({
    runtime: runtimeController,
  });

  // Mount API routes
  app.route(
    "/api/projects",
    createProjectsRoutes({
      scanner,
      readerFactory,
      supervisor,
      runtimeController,
      externalTracker,
      notificationService: options.notificationService,
      sessionMetadataService: options.sessionMetadataService,
      projectMetadataService: options.projectMetadataService,
      sessionIndexService: options.sessionIndexService,
      codexScanner,
      codexSessionsDir: CODEX_SESSIONS_DIR,
      codexReaderFactory,
      codexSessionCatalog,
      geminiScanner,
      geminiSessionsDir: GEMINI_TMP_DIR,
      geminiReaderFactory,
      piScanner,
      cursorScanner,
      mcodeScanner,
      agyScanner,
      dshScanner,
      piSessionsDir: PI_SESSIONS_DIR,
      piReaderFactory,
      mcodeReaderFactory,
      agyReaderFactory,
      dshReaderFactory,
      codexBridgeService: options.codexBridgeService,
    }),
  );
  app.route(
    "/api",
    createSessionsRoutes({
      sessionDisplayService,
      runtimeController,
      supervisor,
      scanner,
      readerFactory,
      feishuInbox: options.feishuInbox,
      externalTracker,
      notificationService: options.notificationService,
      sessionMetadataService: options.sessionMetadataService,
      sessionTitleService,
      eventBus: options.eventBus,
      codexScanner,
      codexSessionsDir: CODEX_SESSIONS_DIR,
      codexReaderFactory,
      codexAppServerHistoryReader,
      codexSessionCatalog,
      sessionIndexService: options.sessionIndexService,
      geminiScanner,
      geminiSessionsDir: GEMINI_TMP_DIR,
      geminiReaderFactory,
      piScanner,
      cursorScanner,
      mcodeScanner,
      agyScanner,
      dshScanner,
      piSessionsDir: PI_SESSIONS_DIR,
      piReaderFactory,
      mcodeReaderFactory,
      agyReaderFactory,
      dshReaderFactory,
      serverSettingsService: options.serverSettingsService,
      modelInfoService: options.modelInfoService,
      recentsService: options.recentsService,
      codexBridgeService: options.codexBridgeService,
      codexEventStoreSources: codexTranscriptStoreSources,
      sessionInteractionService,
      sessionCommandService,
      sessionArchiveService: options.sessionArchiveService,
      claudeProjectsDir: options.projectsDir ?? CLAUDE_PROJECTS_DIR,
    }),
  );
  app.route(
    "/api/processes",
    createProcessesRoutes({
      runtimeController,
      supervisor,
      scanner,
      readerFactory,
      processSessionSourceFactory: (process, project) => {
        const persistedProvider = options.sessionMetadataService?.getProvider(
          process.sessionId,
        );
        const provider = persistedProvider ?? process.provider;

        switch (provider) {
          case "codex":
          case "codex-oss":
            return {
              reader: codexReaderFactory(project.path),
              sessionDir: CODEX_SESSIONS_DIR,
            };
          case "gemini":
          case "gemini-acp":
            return {
              reader: geminiReaderFactory(project.path),
              sessionDir: GEMINI_TMP_DIR,
            };
          case "pi":
            return {
              reader: piReaderFactory(project.path),
              sessionDir: PI_SESSIONS_DIR,
            };
          case "cursor":
            return {
              reader: cursorReaderFactory(project.path),
              sessionDir: CURSOR_ACP_SESSIONS_DIR,
            };
          case "mcode":
            return {
              reader: mcodeReaderFactory(project.path),
              sessionDir: MCODE_SESSIONS_DIR,
            };
          case "agy":
            return {
              reader: agyReaderFactory(project.path),
              sessionDir: AGY_BRAIN_DIR,
            };
          case "dsh":
            return {
              reader:
                dshReaderFactory?.(project.path) ??
                new DshSessionReader({
                  sessionsDir: DSH_SESSIONS_DIR,
                  projectPath: project.path,
                }),
              sessionDir: DSH_SESSIONS_DIR,
            };
          default:
            return {
              reader: readerFactory(project),
              sessionDir: project.sessionDir,
            };
        }
      },
      sessionIndexService: options.sessionIndexService,
      sessionMetadataService: options.sessionMetadataService,
    }),
  );

  // Inbox routes (cross-project session aggregation)
  app.route(
    "/api/inbox",
    createInboxRoutes({
      scanner,
      readerFactory,
      supervisor,
      runtimeController,
      notificationService: options.notificationService,
      sessionIndexService: options.sessionIndexService,
      sessionMetadataService: options.sessionMetadataService,
      codexScanner,
      codexSessionsDir: CODEX_SESSIONS_DIR,
      codexReaderFactory,
      geminiScanner,
      geminiSessionsDir: GEMINI_TMP_DIR,
      geminiReaderFactory,
      piScanner,
      cursorScanner,
      mcodeScanner,
      agyScanner,
      dshScanner,
      piSessionsDir: PI_SESSIONS_DIR,
      piReaderFactory,
      mcodeReaderFactory,
      agyReaderFactory,
      dshReaderFactory,
      codexBridgeService: options.codexBridgeService,
    }),
  );

  // Global sessions route (flat list of all sessions for navigation)
  app.route(
    "/api/sessions",
    createGlobalSessionsRoutes({
      scanner,
      readerFactory,
      supervisor,
      runtimeController,
      externalTracker,
      notificationService: options.notificationService,
      sessionIndexService: options.sessionIndexService,
      sessionMetadataService: options.sessionMetadataService,
      codexScanner,
      codexSessionsDir: CODEX_SESSIONS_DIR,
      codexReaderFactory,
      codexSessionCatalog,
      geminiScanner,
      geminiSessionsDir: GEMINI_TMP_DIR,
      geminiReaderFactory,
      piScanner,
      cursorScanner,
      mcodeScanner,
      agyScanner,
      dshScanner,
      piSessionsDir: PI_SESSIONS_DIR,
      piReaderFactory,
      mcodeReaderFactory,
      agyReaderFactory,
      dshReaderFactory,
      eventBus: options.eventBus,
      codexBridgeService: options.codexBridgeService,
    }),
  );

  app.route(
    "/api/sessions",
    createCodexTranscriptRoutes({ sources: codexTranscriptStoreSources }),
  );

  // Search routes (full-text content search across sessions)
  if (options.sessionContentIndexService) {
    app.route(
      "/api/search",
      createSearchRoutes({
        scanner,
        readerFactory,
        sessionContentIndexService: options.sessionContentIndexService,
        sessionMetadataService: options.sessionMetadataService,
        codexScanner,
        codexSessionsDir: CODEX_SESSIONS_DIR,
        codexReaderFactory,
        geminiScanner,
        geminiSessionsDir: GEMINI_TMP_DIR,
        geminiReaderFactory,
        piScanner,
        cursorScanner,
        mcodeScanner,
        agyScanner,
        dshScanner,
        piSessionsDir: PI_SESSIONS_DIR,
        piReaderFactory,
        mcodeReaderFactory,
        agyReaderFactory,
        dshReaderFactory,
        cursorSessionsDir: CURSOR_ACP_SESSIONS_DIR,
        cursorReaderFactory,
      }),
    );
  }

  // Files routes (file browser)
  app.route("/api/projects", createFilesRoutes({ scanner }));

  // Git status routes
  app.route("/api/projects", createGitStatusRoutes({ scanner }));

  // Recents routes (recently visited sessions)
  if (options.recentsService) {
    app.route(
      "/api/recents",
      createRecentsRoutes({
        recentsService: options.recentsService,
        notificationService: options.notificationService,
        sessionMetadataService: options.sessionMetadataService,
        scanner,
        readerFactory,
        sessionIndexService: options.sessionIndexService,
        codexScanner,
        codexSessionsDir: CODEX_SESSIONS_DIR,
        codexReaderFactory,
        geminiScanner,
        geminiSessionsDir: GEMINI_TMP_DIR,
        geminiReaderFactory,
        piScanner,
        cursorScanner,
        mcodeScanner,
        agyScanner,
        dshScanner,
        piSessionsDir: PI_SESSIONS_DIR,
        piReaderFactory,
        mcodeReaderFactory,
        agyReaderFactory,
        dshReaderFactory,
        cursorSessionsDir: CURSOR_ACP_SESSIONS_DIR,
        cursorReaderFactory,
      }),
    );
  }

  // cURL requests use the same auth and custom-header middleware as other APIs.
  if (options.dataDir) {
    app.route("/api/curl", createCurlRoutes(options.dataDir));
  }

  // Reports routes (report document listing, reading, and uploads)
  app.route(
    "/api/reports",
    createReportsRoutes({
      reportsDir: options.reportsDir,
      dataDir: options.dataDir,
      basePath: options.basePath,
      maxUploadSizeBytes: options.maxUploadSizeBytes,
    }),
  );

  // Provider routes (multi-provider detection)
  app.route(
    "/api/harness-updates",
    createHarnessUpdateRoutes({
      enabledProviders: options.enabledProviders,
      service: new HarnessUpdateService({
        isBusy: async (id) =>
          (await runtimeController.listProcesses()).some(
            (process) =>
              !process.executor &&
              (process.provider === id ||
                (id === "codex" && process.provider === "codex-oss")) &&
              (process.queueDepth > 0 ||
                ["in-turn", "waiting-input", "hold"].includes(process.state)),
          ),
        prepareEnv: async (id, executablePath) => {
          if (id !== "agy") return undefined;
          const { AGY_CLI_DISABLE_AUTO_UPDATE: _disabled, ...env } =
            await agySpawnEnv(executablePath);
          return env;
        },
      }),
    }),
  );
  app.route(
    "/api/providers",
    createProvidersRoutes({
      runtimeController,
      modelInfoService: options.modelInfoService,
      enabledProviders: options.enabledProviders,
    }),
  );

  // Server settings routes
  if (options.serverSettingsService) {
    app.route(
      "/api/settings",
      createSettingsRoutes({
        serverSettingsService: options.serverSettingsService,
        onAllowedHostsChanged: updateAllowedHosts,
        onRemoteExecutorsChanged: async (executors) => {
          configureClaudeRemoteExecutors(executors);
          scanner.setRemoteExecutors(executors);
          await options.onRemoteExecutorsChanged?.(executors);
          await runtimeController.updateProviderSettings({
            claudeRemoteExecutors: executors,
          });
        },
        ohmyrouterBenchmarkService: options.ohmyrouterBenchmarkService,
      }),
    );
  }

  if (options.feishuChannelService) {
    app.route(
      "/api/auth/feishu",
      createFeishuUserAuthRoutes(options.feishuChannelService),
    );
    app.route(
      "/api/channels/feishu",
      createFeishuChannelRoutes({
        feishuChannelService: options.feishuChannelService,
        bindingStore: options.feishuBindingStore,
        inbox: options.feishuInbox,
        operationStore: options.feishuOperationStore,
        isChannelReady: options.feishuChannelReady,
      }),
    );
  }

  // Transcript export and read-only share links. Captures replay the session
  // detail route in-process, so a share shows exactly what the owner sees.
  const loadSessionPayload = createInProcessSessionPayloadLoader({
    fetch: (request, env) => app.fetch(request, env as HttpBindings),
    basePath,
  });
  const sessionShareService =
    options.sessionShareService ??
    (options.dataDir
      ? new SessionShareService({
          dataDir: options.dataDir,
          loadSession: loadSessionPayload,
        })
      : undefined);
  app.route(
    "/api",
    createSessionTranscriptRoutes({ loadSession: loadSessionPayload }),
  );
  if (sessionShareService) {
    app.route(
      "/api",
      createSessionShareRoutes({ shareService: sessionShareService }),
    );
    // Exempted from login by the auth middleware (see PUBLIC_API_PREFIX).
    app.route(
      "/api/public",
      createPublicSessionShareRoutes({ shareService: sessionShareService }),
    );
  }

  // Sharing routes (session snapshot sharing via Worker)
  if (options.sharingService) {
    app.route(
      "/api/sharing",
      createSharingRoutes({ sharingService: options.sharingService }),
    );
  }

  // Connections routes (list connected browser profiles)
  if (options.connectedBrowsers) {
    app.route(
      "/api/connections",
      createConnectionsRoutes({
        connectedBrowsers: options.connectedBrowsers,
        pushService: options.pushService,
      }),
    );
  }

  // Browser profiles routes (list browser profiles with origins)
  if (options.browserProfileService) {
    app.route(
      "/api/browser-profiles",
      createBrowserProfilesRoutes({
        browserProfileService: options.browserProfileService,
        pushService: options.pushService,
      }),
    );
  }

  // Upload routes (WebSocket file uploads)
  if (options.upgradeWebSocket) {
    app.route(
      "/api",
      createUploadRoutes({
        scanner,
        upgradeWebSocket: options.upgradeWebSocket,
        maxUploadSizeBytes: options.maxUploadSizeBytes,
      }),
    );
  }

  app.route(
    "/api/sessions",
    createCodexImageRoutes({
      resolveSessionFile: async (sessionId) => {
        const manifest = await getCodexSessionManifest(CODEX_SESSIONS_DIR);
        const entry = manifest.byId.get(sessionId);
        return entry ? resolveExistingCodexRolloutPath(entry.filePath) : null;
      },
    }),
  );

  // Local media and document previews are available for any path the server
  // can read; access is gated by the normal API authentication only.
  app.route("/api/local-image", createLocalImageRoutes());
  app.route("/api/local-file", createLocalFileRoutes({ basePath }));
  // Unified file preview API; the routes above are thin wrappers over the
  // same core (packages/server/src/file-preview).
  app.route("/api/fs", createFsRoutes({ scanner }));

  // Push notification routes
  if (options.pushService) {
    app.route(
      "/api/push",
      createPushRoutes({
        pushService: options.pushService,
        nativePushService: options.nativePushService,
      }),
    );
  }

  // Activity routes (file watching)
  if (options.eventBus) {
    app.route(
      "/api/activity",
      createActivityRoutes({
        eventBus: options.eventBus,
        connectedBrowsers: options.connectedBrowsers,
        browserProfileService: options.browserProfileService,
      }),
    );

    // Dev routes (manual reload workflow) - mounted when manual reload is enabled
    const isDevMode =
      process.env.NO_BACKEND_RELOAD === "true" ||
      process.env.NO_FRONTEND_RELOAD === "true" ||
      (process.env.NODE_ENV !== "production" &&
        runtimeController.mode === "external");
    if (isDevMode) {
      console.log("[Dev] Mounting dev routes at /api/dev");
      app.route(
        "/api/dev",
        createDevRoutes({
          eventBus: options.eventBus,
          dataDir: options.dataDir,
          runtimeMode: runtimeController.mode,
        }),
      );
    }
  }

  // Debug streaming routes (always mounted in dev, useful for debugging markdown rendering)
  if (process.env.NODE_ENV !== "production") {
    app.route("/api/debug", createDebugStreamingRoutes());
  }

  // Frontend proxy fallback: proxy all non-API requests to Vite dev server
  // This must be the last route to act as a catch-all
  if (options.frontendProxy) {
    const proxy = options.frontendProxy;
    app.all("*", (c) => {
      const { incoming, outgoing } = c.env;
      proxy.web(incoming, outgoing);
      return RESPONSE_ALREADY_SENT;
    });
  }

  return {
    app,
    sessionDisplayService,
    supervisor,
    runtimeController,
    sessionInteractionService,
    sessionCommandService,
    interactionBroker,
    scanner,
    readerFactory,
  };
}

// Default app for backwards compatibility (health check only)
// Full API requires createApp() with SDK injection
export const app = new Hono();
app.route("/health", health);
