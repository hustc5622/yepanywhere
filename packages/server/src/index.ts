import { execFile } from "node:child_process";
import * as fs from "node:fs";
import {
  type Server as HttpsServer,
  createServer as createHttpsServer,
} from "node:https";
import type { Server as NetServer } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import { createNodeWebSocket } from "@hono/node-ws";
import type { RemoteExecutorConfig } from "@yep-anywhere/shared";
import { createApp } from "./app.js";
import { SessionArchiveService } from "./archive/index.js";
import { AuthService } from "./auth/AuthService.js";
import { getRuntimeBuildInfo } from "./build-info.js";
import { FeishuChannelRuntime } from "./channels/feishu/channel-runtime.js";
import { CodexBridgeHttpClient } from "./codex-bridge/CodexBridgeHttpClient.js";
import { CodexBridgeService } from "./codex-bridge/CodexBridgeService.js";
import type { CodexBridgeController } from "./codex-bridge/types.js";
import { shutdownCodexHistoryClient } from "./codex-history/CodexHistoryClient.js";
import {
  closeCodexCorrelationDebugLogger,
  initCodexCorrelationDebugLogger,
} from "./codex/correlationDebugLogger.js";
import { loadConfig } from "./config.js";
import { DshWebService } from "./dsh/web-service.js";
import {
  attachUnifiedUpgradeHandler,
  createFrontendProxy,
  createStaticRoutes,
} from "./frontend/index.js";
import { ensureSelfSignedCertificate } from "./https/self-signed.js";
import {
  type HotReloadableTlsLoader,
  createHotReloadableTlsLoader,
} from "./https/tls-loader.js";
import {
  SessionContentIndexService,
  SessionIndexService,
} from "./indexes/index.js";
import { InteractionBroker } from "./interactions/InteractionBroker.js";
import type { SessionInteractionService } from "./interactions/SessionInteractionService.js";
import { maskApiKey } from "./llm-gateways/gateway-keys.js";
import {
  LLM_GATEWAYS_ENV,
  resolveLlmGatewayChannelsDetailed,
  resolveLlmGatewayOverlayPath,
} from "./llm-gateways/index.js";
import {
  getLogFilePath,
  initLogger,
  interceptConsole,
} from "./logging/index.js";
import { startEventLoopWatchdog } from "./maintenance/event-loop-watchdog.js";
import {
  setDebugContext,
  startMaintenanceServer,
} from "./maintenance/index.js";
import {
  ProjectMetadataService,
  SessionMetadataService,
} from "./metadata/index.js";
import { updateAllowedHosts } from "./middleware/allowed-hosts.js";
import { installProxyProtocol } from "./network/proxy-protocol.js";
import { NotificationService } from "./notifications/index.js";
import { CodexSessionScanner } from "./projects/codex-scanner.js";
import { GeminiSessionScanner } from "./projects/gemini-scanner.js";
import { PiSessionScanner } from "./projects/pi-scanner.js";
import { ProjectScanner } from "./projects/scanner.js";
import {
  NativePushService,
  PushService,
  getOrCreateVapidKeys,
} from "./push/index.js";
import { RecentsService } from "./recents/index.js";
import { DSH_WEB_PATH, createDshRoutes } from "./routes/dsh.js";
import { createUploadRoutes } from "./routes/upload.js";
import { createWsRoutes } from "./routes/ws.js";
import { HttpRuntimeController } from "./runtime/HttpRuntimeController.js";
import { attachExternalRuntime } from "./runtime/external-runtime-attach.js";
import type { RuntimeController } from "./runtime/types.js";
import { detectCodexCli } from "./sdk/cli-detection.js";
import { initMessageLogger } from "./sdk/messageLogger.js";
import { closeAgyLanguageServerPool } from "./sdk/providers/agy-ls-pool.js";
import { codexProvider } from "./sdk/providers/index.js";
import { isProviderEnabled } from "./sdk/providers/policy.js";
import {
  BrowserProfileService,
  ConnectedBrowsersService,
  InstallService,
  ModelInfoService,
  NetworkBindingService,
  OhMyRouterBenchmarkService,
  ServerSettingsService,
  SharingService,
} from "./services/index.js";
import { AGY_BRAIN_DIR } from "./sessions/agy-store.js";
import {
  CURSOR_ACP_SESSIONS_DIR,
  CURSOR_CHATS_DIR,
  resolveCursorHostSessionsDirs,
} from "./sessions/cursor-reader.js";
import { DSH_SESSIONS_DIR } from "./sessions/dsh-store.js";
import { MCODE_SESSIONS_DIR } from "./sessions/mcode-store.js";
import { PI_SESSIONS_DIR } from "./sessions/pi-files.js";
import { ClaudeSessionReader } from "./sessions/reader.js";
import { pendingInputTypeFromRequest } from "./sessions/session-runtime.js";
import { TerminalService } from "./terminal/TerminalService.js";
import { UploadManager } from "./uploads/manager.js";
import {
  type BusEvent,
  EventBus,
  FileWatcher,
  FocusedSessionWatchManager,
  SourceWatcher,
} from "./watcher/index.js";

// Several provider sessions can attach process-level listeners concurrently.
process.setMaxListeners(50);

/**
 * Idle keep-alive window for HTTP connections.
 *
 * Node's default is 5 s, which is fine on loopback but expensive behind a
 * tunnel. Establishing a connection through frp costs roughly two round trips
 * (visitor -> frps, then frps -> frpc `StartWorkConn` and the work connection
 * back), measured at ~40-70 ms against our frps hosts. With a 5 s window a user
 * who reads one screen and then taps a session pays that again, and HTTP/1.1
 * opens up to six connections for the first paint. A window longer than typical
 * think time keeps those connections warm instead.
 */
const HTTP_KEEP_ALIVE_TIMEOUT_MS = 70_000;

/**
 * `headersTimeout` must exceed `keepAliveTimeout`, otherwise Node can tear down
 * a socket that is legitimately idle between keep-alive requests.
 */
const HTTP_HEADERS_TIMEOUT_MS = 75_000;

function applyKeepAliveTuning(server: ReturnType<typeof serve>): void {
  // `ServerType` also covers HTTP/2 servers, which do not expose these knobs.
  const tunable = server as {
    keepAliveTimeout?: number;
    headersTimeout?: number;
  };
  if (typeof tunable.keepAliveTimeout === "number") {
    tunable.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  }
  if (typeof tunable.headersTimeout === "number") {
    tunable.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;
  }
}

/**
 * Let a local frpc (`transport.proxyProtocolVersion = "v2"`) tell us the real
 * client address. Only loopback peers are trusted; see network/proxy-protocol.
 */
function enableProxyProtocol(server: ReturnType<typeof serve>): void {
  if (config.proxyProtocol === "off") return;
  installProxyProtocol(server as unknown as NetServer, {
    onInvalid: (reason, peer) => {
      console.warn(
        `[ProxyProtocol] Dropped connection from ${peer ?? "unknown"}: ${reason}`,
      );
    },
  });
}

function isRecoverablePipeError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; message?: unknown };
  return (
    value.code === "EPIPE" ||
    (typeof value.message === "string" &&
      (value.message.includes("write EPIPE") ||
        value.message.includes("not ready for writing")))
  );
}

// A provider child may close its stdin while an asynchronous write is pending.
// A broken child pipe is recoverable; an unrelated uncaught exception is not.
// The latter exits non-zero so launchd can perform a throttled restart.
process.on("unhandledRejection", (reason) => {
  const message =
    reason instanceof Error ? reason.message : String(reason ?? "unknown");
  const stack = reason instanceof Error ? reason.stack : undefined;

  if (isRecoverablePipeError(reason)) {
    console.warn(
      `[unhandledRejection] Recoverable provider pipe error: ${message}`,
    );
  } else {
    console.error(`[unhandledRejection] ${message}`);
    if (stack) {
      console.error(stack);
    }
  }
});

const config = loadConfig();
codexProvider.configureBridgeExecution({
  mode: config.codexBridgeMode,
  controlUrl: config.codexBridgeControlUrl,
  authToken: config.desktopAuthToken,
  authTokenFile: config.runtimeTokenFile,
});

// Track services for graceful shutdown (set after createApp)
let runtimeControllerForShutdown: RuntimeController | null = null;
let codexBridgeForShutdown: CodexBridgeController | null = null;
let feishuChannelRuntimeForShutdown: FeishuChannelRuntime | null = null;
let terminalServiceForShutdown: TerminalService | null = null;
let sessionArchiveServiceForShutdown: SessionArchiveService | null = null;
let sessionInteractionServiceForShutdown: SessionInteractionService | null =
  null;
let interactionBrokerForShutdown: InteractionBroker | null = null;
let tlsLoaderForShutdown: HotReloadableTlsLoader | null = null;
let dedicatedTlsServerForShutdown: ReturnType<typeof serve> | null = null;
let isShuttingDown = false;
let disposeSessionDisplays: (() => void) | undefined;
const externalRuntimeAttachAbort = new AbortController();

/**
 * Graceful shutdown handler.
 * Embedded mode owns and aborts agent children. External mode only detaches
 * the shell subscriptions so a web/API replacement cannot interrupt work.
 */
async function gracefulShutdown(signal: string, exitCode = 0): Promise<void> {
  if (isShuttingDown) {
    console.log(`[Shutdown] Already shutting down, ignoring ${signal}`);
    return;
  }
  isShuttingDown = true;

  console.log(`[Shutdown] Received ${signal}, cleaning up...`);
  externalRuntimeAttachAbort.abort();
  disposeSessionDisplays?.();

  if (feishuChannelRuntimeForShutdown) {
    try {
      await feishuChannelRuntimeForShutdown.shutdown();
      console.log("[Shutdown] Feishu channel runtime shut down");
    } catch {
      console.error("[Shutdown] Error shutting down Feishu channel runtime");
    }
  }

  if (runtimeControllerForShutdown) {
    const abortActive = runtimeControllerForShutdown.mode === "embedded";
    try {
      await runtimeControllerForShutdown.shutdown({ abortActive });
      console.log(
        abortActive
          ? "[Shutdown] Embedded agent runtime shut down"
          : "[Shutdown] Detached from external agent runtime",
      );
    } catch (error) {
      console.error("[Shutdown] Error shutting down runtime facade:", error);
    }
  }

  if (codexBridgeForShutdown) {
    try {
      await codexBridgeForShutdown.shutdown?.();
      console.log("[Shutdown] Codex bridge shut down");
    } catch (error) {
      console.error("[Shutdown] Error shutting down Codex bridge:", error);
    }
  }

  shutdownCodexHistoryClient();

  sessionInteractionServiceForShutdown?.dispose();
  sessionInteractionServiceForShutdown = null;
  interactionBrokerForShutdown?.shutdown();
  interactionBrokerForShutdown = null;

  if (terminalServiceForShutdown) {
    try {
      terminalServiceForShutdown.shutdown();
      console.log("[Shutdown] Terminal service shut down");
    } catch (error) {
      console.error("[Shutdown] Error shutting down terminal service:", error);
    }
  }

  if (sessionArchiveServiceForShutdown) {
    try {
      sessionArchiveServiceForShutdown.stopDailyScheduler();
      console.log("[Shutdown] Session archive scheduler stopped");
    } catch (error) {
      console.error(
        "[Shutdown] Error stopping session archive scheduler:",
        error,
      );
    }
  }

  if (tlsLoaderForShutdown) {
    tlsLoaderForShutdown.close();
    tlsLoaderForShutdown = null;
  }
  if (dedicatedTlsServerForShutdown) {
    try {
      dedicatedTlsServerForShutdown.close();
    } catch {
      // Ignore close errors during shutdown
    }
    dedicatedTlsServerForShutdown = null;
  }

  try {
    await closeAgyLanguageServerPool();
  } catch (error) {
    console.error(
      "[Shutdown] Error closing Antigravity Language Server pool:",
      error,
    );
  }

  closeCodexCorrelationDebugLogger();
  console.log("[Shutdown] Cleanup complete, exiting");
  process.exit(exitCode);
}

// Register shutdown handlers early
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
startEventLoopWatchdog("server");
process.on("uncaughtException", (error) => {
  if (isRecoverablePipeError(error)) {
    console.warn(
      `[uncaughtException] Recoverable provider pipe error: ${error.message}`,
    );
    return;
  }

  console.error("[uncaughtException] Fatal server error:", error);
  void gracefulShutdown("uncaughtException", 1).catch(() => process.exit(1));
});

// Initialize logging early to capture all output
initLogger({
  logDir: config.logDir,
  logFile: config.logFile,
  consoleLevel: config.logLevel,
  fileLevel: config.logFileLevel,
  logToFile: config.logToFile,
  prettyPrint: config.logPretty,
});
interceptConsole();

// Initialize SDK message logger (if LOG_SDK_MESSAGES=true)
initMessageLogger();
initCodexCorrelationDebugLogger();

// Log configuration for discoverability
console.log(`[Config] Data dir: ${config.dataDir}`);
console.log(
  `[Config] Log file: ${getLogFilePath({ logDir: config.logDir, logFile: config.logFile })}`,
);
const runtimeBuildInfo = await getRuntimeBuildInfo();
console.log(
  `[Build] id=${runtimeBuildInfo.buildId} version=${runtimeBuildInfo.version} git=${runtimeBuildInfo.gitCommit?.slice(0, 12) ?? "unknown"} dirty=${String(runtimeBuildInfo.gitDirty)} source=${runtimeBuildInfo.source} builtAt=${runtimeBuildInfo.builtAt}`,
);

function parseCodexVersion(raw: string | undefined): string | null {
  if (!raw) return null;
  const match = raw.match(/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/);
  return match ? match[0] : null;
}

function readExpectedCodexVersionFromPackageJson(): string | null {
  const candidatePaths = [
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../../package.json",
    ),
    path.resolve(process.cwd(), "package.json"),
  ];

  for (const packageJsonPath of candidatePaths) {
    try {
      if (!fs.existsSync(packageJsonPath)) {
        continue;
      }

      const parsed = JSON.parse(
        fs.readFileSync(packageJsonPath, "utf-8"),
      ) as unknown;
      if (!parsed || typeof parsed !== "object") {
        continue;
      }

      const root = parsed as {
        yepAnywhere?: { codexCli?: { expectedVersion?: string } };
      };
      const expected = root.yepAnywhere?.codexCli?.expectedVersion;
      if (typeof expected === "string" && expected.trim().length > 0) {
        return expected.trim();
      }
    } catch {
      // Ignore malformed/unavailable package.json and try next candidate path.
    }
  }

  return null;
}

async function warnIfCodexVersionMismatch(): Promise<void> {
  const expectedRaw = readExpectedCodexVersionFromPackageJson();
  if (!expectedRaw) {
    return;
  }

  const expected = parseCodexVersion(expectedRaw) ?? expectedRaw;
  const codexInfo = await detectCodexCli();
  if (!codexInfo.found || !codexInfo.version) {
    return;
  }

  const actual = parseCodexVersion(codexInfo.version) ?? codexInfo.version;
  if (actual === expected) {
    return;
  }

  console.warn(
    `[Codex] Version mismatch: expected ${expected} (package.json yepAnywhere.codexCli.expectedVersion), detected ${actual}. Codex behavior may be unpredictable until versions align.`,
  );
}

await warnIfCodexVersionMismatch();

/**
 * Report rejected gateway entries once at startup.
 *
 * Extra gateway channels are resolved lazily by their consumers, and an
 * invalid entry is skipped there so one typo cannot take the working default
 * gateway down. Without this warning that skip would be silent, and the only
 * symptom would be a model that never appears in the picker.
 */
function warnAboutLlmGatewayConfig(): void {
  const { channels, problems } = resolveLlmGatewayChannelsDetailed(process.env);
  for (const problem of problems) {
    console.warn(
      `[LLM gateways] Ignoring ${LLM_GATEWAYS_ENV}/overlay entry "${problem.entry}": ${problem.reason}`,
    );
  }
  if (channels.length === 0) return;
  // A retired credential answers `/models` exactly like a live one, so the
  // first visible symptom of a stale key is a failed turn inside a provider
  // process. Print a masked fingerprint of the configured key so "did this
  // server pick up the rotated key" is answerable without restarting it —
  // enough to tell two keys apart, never enough to use one. Logs are
  // collected, shared and exported, so the full credential must not cross
  // this boundary.
  console.log(
    `[LLM gateways] Active channels: ${channels
      .map(
        (channel) =>
          `${channel.id}(${channel.apiBase}, key ${maskApiKey(channel.apiKey)})`,
      )
      .join(", ")}`,
  );
  const overlayPath = resolveLlmGatewayOverlayPath(process.env);
  if (overlayPath) {
    console.log(
      `[LLM gateways] Credentials overlay (re-read while running): ${overlayPath}`,
    );
  }
}

warnAboutLlmGatewayConfig();

// Create EventBus and FileWatchers for all provider directories
const eventBus = new EventBus();
const fileWatchers: FileWatcher[] = [];
const fileWatcherByKey = new Map<string, FileWatcher>();
const persistentWatcherKeys = new Set<string>();
const codexBridgeService: CodexBridgeController | undefined =
  config.codexBridgeMode === "disabled"
    ? undefined
    : config.codexBridgeMode === "external"
      ? new CodexBridgeHttpClient({
          baseUrl: config.codexBridgeControlUrl,
          eventBus,
          authToken: config.desktopAuthToken,
          authTokenFile: config.runtimeTokenFile,
        })
      : new CodexBridgeService({
          enabled: config.codexBridgeEnabled,
          host: config.codexBridgeHost,
          port: config.codexBridgePort,
          upstreamUrl: config.codexBridgeUpstreamUrl,
          upstreamStartPort: config.codexBridgeUpstreamStartPort,
          lightUpstreamArgs: config.codexBridgeLightUpstreamArgs,
          clearUpstreamArgs: config.codexBridgeClearUpstreamArgs,
          fullUpstreamArgs: config.codexBridgeFullUpstreamArgs,
          journalMode: config.codexBridgeJournalMode,
          eventBus,
          authToken: config.desktopAuthToken,
          authTokenFile: config.runtimeTokenFile,
          statePath: path.join(config.dataDir, "codex-bridge", "sessions.json"),
        });
console.log(
  `[CodexBridge] mode=${config.codexBridgeMode}${
    config.codexBridgeMode === "external"
      ? ` control=${config.codexBridgeControlUrl}`
      : ""
  } journal=${config.codexBridgeJournalMode}`,
);
// Helper to create watcher if directory exists
function createWatcherIfExists(
  watchDir: string,
  provider:
    | "claude"
    | "gemini"
    | "codex"
    | "pi"
    | "cursor"
    | "mcode"
    | "agy"
    | "dsh",
  ensureDirectory = false,
  persistent = false,
  periodicRescanOverrideMs?: number,
): void {
  const key = `${provider}:${path.resolve(watchDir)}`;
  if (fileWatcherByKey.has(key)) {
    if (persistent) persistentWatcherKeys.add(key);
    return;
  }
  if (ensureDirectory) {
    try {
      fs.mkdirSync(watchDir, { recursive: true });
    } catch (error) {
      console.warn(
        `[FileWatcher] Unable to create ${provider} replica directory (${watchDir}):`,
        error,
      );
      return;
    }
  }
  if (fs.existsSync(watchDir)) {
    const periodicRescanMs =
      periodicRescanOverrideMs ??
      (provider === "codex" ? config.codexWatchPeriodicRescanMs : 0);

    const watcher = new FileWatcher({
      watchDir,
      provider,
      eventBus,
      debounceMs: 200,
      periodicRescanMs,
    });
    watcher.start();
    fileWatchers.push(watcher);
    fileWatcherByKey.set(key, watcher);
    if (persistent) persistentWatcherKeys.add(key);
  } else {
    console.log(`[FileWatcher] Skipping ${provider} (${watchDir} not found)`);
  }
}

function syncClaudeSharedSessionWatchers(
  executors: RemoteExecutorConfig[],
): void {
  const desired = new Set(
    executors.flatMap((executor) => {
      const projectsDir = executor.sessionStorage?.localProjectsDir;
      return executor.sessionStorage?.mode === "shared" && projectsDir
        ? [`claude:${path.resolve(projectsDir)}`]
        : [];
    }),
  );

  for (const [key, watcher] of fileWatcherByKey.entries()) {
    if (
      !key.startsWith("claude:") ||
      persistentWatcherKeys.has(key) ||
      desired.has(key)
    ) {
      continue;
    }
    watcher.stop();
    fileWatcherByKey.delete(key);
  }

  for (const executor of executors) {
    const projectsDir = executor.sessionStorage?.localProjectsDir;
    if (executor.sessionStorage?.mode === "shared" && projectsDir) {
      createWatcherIfExists(projectsDir, "claude", false, false, 5_000);
    }
  }
}

// Create watchers for session directories only (not full provider dirs)
// This reduces inotify pressure and memory usage
// Claude's directory stores local replicas of the authoritative VM JSONL files.
createWatcherIfExists(config.claudeSessionsDir, "claude", true, true);
createWatcherIfExists(config.geminiSessionsDir, "gemini", false, true);
createWatcherIfExists(config.codexSessionsDir, "codex", false, true);
createWatcherIfExists(PI_SESSIONS_DIR, "pi", true, true);
const cursorWatchDebounceMs =
  process.platform === "darwin" || process.platform === "win32" ? 5_000 : 0;
for (const cursorWatchDir of [
  CURSOR_ACP_SESSIONS_DIR,
  CURSOR_CHATS_DIR,
  ...resolveCursorHostSessionsDirs(),
]) {
  createWatcherIfExists(
    cursorWatchDir,
    "cursor",
    false,
    true,
    cursorWatchDebounceMs,
  );
}
if (isProviderEnabled("mcode", config.enabledProviders)) {
  createWatcherIfExists(MCODE_SESSIONS_DIR, "mcode", false, true);
}
if (isProviderEnabled("agy", config.enabledProviders)) {
  // Antigravity CLI transcripts (brain/<id>/.system_generated/logs/...).
  createWatcherIfExists(AGY_BRAIN_DIR, "agy", false, true);
}
if (isProviderEnabled("dsh", config.enabledProviders)) {
  // Read-only DeepSeek Harness logs; dsh Web and the dsh CLI append here.
  createWatcherIfExists(DSH_SESSIONS_DIR, "dsh", false, true);
}

// When running without tsx watch (NO_BACKEND_RELOAD=true), start source watcher
// to notify the UI when server code changes and needs manual reload
if (process.env.NO_BACKEND_RELOAD === "true") {
  const sourceWatcher = new SourceWatcher({ eventBus });
  sourceWatcher.start();
}

// Create and initialize services (all use config.dataDir for state)
const notificationService = new NotificationService({
  eventBus,
  dataDir: config.dataDir,
});
const sessionMetadataService = new SessionMetadataService({
  dataDir: config.dataDir,
});
const projectMetadataService = new ProjectMetadataService({
  dataDir: config.dataDir,
});
const sessionIndexService = new SessionIndexService({
  projectsDir: config.claudeProjectsDir,
  dataDir: path.join(config.dataDir, "indexes"),
  fullValidationIntervalMs: config.sessionIndexFullValidationMs,
  fullValidationMinIntervalMs: config.sessionIndexFullValidationMinMs,
  maxConcurrentFullValidations: config.sessionIndexMaxConcurrentFullValidations,
  writeLockTimeoutMs: config.sessionIndexWriteLockTimeoutMs,
  writeLockStaleMs: config.sessionIndexWriteLockStaleMs,
  eventBus,
});
const sessionContentIndexService = new SessionContentIndexService({
  projectsDir: config.claudeProjectsDir,
  dataDir: path.join(config.dataDir, "indexes", "content"),
  writeLockTimeoutMs: config.sessionIndexWriteLockTimeoutMs,
  writeLockStaleMs: config.sessionIndexWriteLockStaleMs,
  eventBus,
});
const pushService = new PushService({ dataDir: config.dataDir });
const nativePushService = new NativePushService({ dataDir: config.dataDir });
const browserProfileService = new BrowserProfileService({
  dataDir: config.dataDir,
});
const recentsService = new RecentsService({ dataDir: config.dataDir });
const authService = new AuthService({
  dataDir: config.dataDir,
  sessionTtlMs: config.authSessionTtlMs,
  maxSessionTtlMs: config.authSessionMaxTtlMs,
  cookieSecret: config.authCookieSecret,
});
const installService = new InstallService({
  dataDir: config.dataDir,
});
const networkBindingService = new NetworkBindingService({
  dataDir: config.dataDir,
  cliPortOverride: config.cliPortOverride ? config.port : undefined,
  cliHostOverride: config.cliHostOverride ? config.host : undefined,
  defaultPort: 3400,
});
const connectedBrowsersService = new ConnectedBrowsersService(eventBus);
const serverSettingsService = new ServerSettingsService({
  dataDir: config.dataDir,
});
const ohmyrouterBenchmarkService = new OhMyRouterBenchmarkService({
  serverSettingsService,
});
const sharingService = new SharingService({
  dataDir: config.dataDir,
});
const modelInfoService = new ModelInfoService({ dataDir: config.dataDir });
const sessionArchiveService = new SessionArchiveService({
  dataDir: config.dataDir,
});
const interactionBroker = new InteractionBroker({ dataDir: config.dataDir });
const explicitPublicServerUrl =
  process.env.YEP_SERVER_URL?.trim() ||
  process.env.YEP_ANYWHERE_SERVER_URL?.trim() ||
  undefined;
const feishuChannelRuntime = new FeishuChannelRuntime({
  dataDir: config.dataDir,
  localServerUrl:
    process.env.YEP_FEISHU_MCP_SERVER_URL?.trim() ||
    `${config.httpsSelfSigned ? "https" : "http"}://127.0.0.1:${config.port}${config.basePath}`,
  maxUploadSizeBytes: config.maxUploadSizeBytes,
  ...(codexBridgeService?.getUsage
    ? {
        readCodexUsage: async () => {
          const response = await codexBridgeService.getUsage?.({ fresh: true });
          if (!response?.usage) {
            throw new Error(
              response?.error ?? "Codex usage snapshot is unavailable",
            );
          }
          return response.usage;
        },
      }
    : {}),
  ...(explicitPublicServerUrl
    ? { publicBaseUrl: explicitPublicServerUrl }
    : {}),
  onDiagnostic: (code) => {
    console.warn(`[Feishu] Channel runtime diagnostic: ${code}`);
  },
});
feishuChannelRuntimeForShutdown = feishuChannelRuntime;

async function startServer() {
  let tlsOptions: { key: Buffer; cert: Buffer } | undefined;
  if (config.httpsSelfSigned) {
    const certResult = ensureSelfSignedCertificate({
      dataDir: config.dataDir,
      host: config.host,
    });
    tlsOptions = {
      key: certResult.key,
      cert: certResult.cert,
    };
    console.log(
      `[HTTPS] ${certResult.generated ? "Generated" : "Using existing"} self-signed certificate at ${certResult.certPath}`,
    );
  }
  const serverProtocol = tlsOptions ? "https" : "http";

  // Initialize services (loads state from disk)
  // InstallService first since it generates the installation ID used by other services
  await installService.initialize();
  await notificationService.initialize();
  await sessionMetadataService.initialize();
  await projectMetadataService.initialize();
  await sessionIndexService.initialize();
  await sessionContentIndexService.initialize();
  await sessionArchiveService.initialize();
  await interactionBroker.initialize();
  interactionBrokerForShutdown = interactionBroker;
  await feishuChannelRuntime.prepare(eventBus);
  await pushService.initialize();
  await nativePushService.initialize();
  await browserProfileService.initialize();
  await recentsService.initialize();
  const importedRecentReadMarkers =
    await notificationService.importLastSeenFromRecents(
      recentsService.getRecents(),
    );
  if (importedRecentReadMarkers > 0) {
    console.log(
      `[NotificationService] Imported ${importedRecentReadMarkers} read marker(s) from recents`,
    );
  }
  // A page opened under a provider's temporary session ID records its visit and
  // read marker under that ID. Both runtime modes publish the durable ID on the
  // bus (external mode replays it at startup), so move that state over here.
  eventBus.subscribe((event) => {
    if (event.type !== "session-id-changed") return;
    void Promise.all([
      recentsService.remapSessionId(event.oldSessionId, event.newSessionId),
      notificationService.remapSessionId(
        event.oldSessionId,
        event.newSessionId,
      ),
    ]).catch((error) => {
      console.error(
        "[SessionIdChange] Failed to move recents/read state to the durable ID:",
        error,
      );
    });
  });
  await authService.initialize();
  await serverSettingsService.initialize();
  syncClaudeSharedSessionWatchers(
    serverSettingsService.getSetting("remoteExecutors") ?? [],
  );
  await ohmyrouterBenchmarkService.initialize();
  await sharingService.initialize();
  await modelInfoService.initialize();
  await networkBindingService.initialize();
  await codexBridgeService?.start?.();

  // Seed allowed hosts middleware from persisted settings
  updateAllowedHosts(serverSettingsService.getSetting("allowedHosts"));

  // Log auth status
  if (config.authDisabled) {
    console.log("[Auth] Cookie auth disabled by --auth-disable flag");
  } else if (authService.isEnabled()) {
    console.log("[Auth] Cookie auth enabled (configured in settings)");
  } else {
    console.log("[Auth] Cookie auth not enabled (enable in Settings)");
  }

  // Load or auto-create VAPID keys for push notifications
  const vapidKeys = await getOrCreateVapidKeys();
  pushService.setVapidKeys(vapidKeys);
  console.log("[Push] VAPID keys loaded, push notifications enabled");
  console.log(
    `[Push] Native Android push ${nativePushService.isConfigured() ? "enabled" : "disabled (FCM credentials not configured)"}`,
  );

  // Determine if we're in production mode (no Vite dev server)
  const isProduction = process.env.NODE_ENV === "production";
  const isDev = !isProduction;

  // Frontend serving setup - create proxy before app so it can be passed in
  let frontendProxy: ReturnType<typeof createFrontendProxy> | undefined;

  if (config.serveFrontend && isDev) {
    // Development: proxy to Vite dev server
    frontendProxy = createFrontendProxy({ vitePort: config.vitePort });
    console.log(
      `[Frontend] Proxying to Vite at http://localhost:${config.vitePort}`,
    );
  }

  // Callback holder for network binding changes - will be set after servers are created
  const networkBindingCallbackHolder: {
    onLocalhostPortChange?: (
      port: number,
    ) => Promise<{ success: boolean; error?: string; redirectUrl?: string }>;
    onNetworkBindingChange?: (
      config: { host: string; port: number } | null,
    ) => Promise<{ success: boolean; error?: string }>;
  } = {};

  // Determine effective port for server-info (CLI override or saved setting)
  const effectiveServerPort = networkBindingService.getLocalhostPort();
  const effectiveLocalhostUrl = `${serverProtocol}://127.0.0.1:${effectiveServerPort}`;
  console.log(`Server URL: ${effectiveLocalhostUrl}`);

  // Create the app first (without WebSocket support initially)
  // We'll add WebSocket routes after setting up WebSocket support
  const configuredRuntimeController =
    config.runtimeMode === "external"
      ? new HttpRuntimeController({
          baseUrl: config.runtimeControlUrl,
          tokenFile: config.runtimeTokenFile,
        })
      : undefined;
  const applyRuntimeEvent = async (event: BusEvent): Promise<void> => {
    if (event.type === "session-id-changed") {
      await sessionMetadataService.remapSessionId(
        event.oldSessionId,
        event.newSessionId,
      );
      if (event.executor) {
        await sessionMetadataService.setExecutor(
          event.newSessionId,
          event.executor,
        );
      }
      eventBus.emit(event);
      eventBus.emit({
        type: "session-metadata-changed",
        sessionId: event.newSessionId,
        projectId: event.projectId,
        timestamp: new Date().toISOString(),
      });
      return;
    }

    eventBus.emit(
      event.type === "worker-activity-changed"
        ? { ...event, runtimeMode: "external" }
        : event,
    );
  };
  let runtimeEventChain = Promise.resolve();
  const enqueueRuntimeEvent = (event: BusEvent): Promise<void> => {
    const work = runtimeEventChain
      .catch(() => {})
      .then(() => applyRuntimeEvent(event));
    runtimeEventChain = work;
    return work;
  };
  console.log(
    configuredRuntimeController
      ? `[AgentRuntime] mode=external control=${config.runtimeControlUrl}`
      : "[AgentRuntime] mode=embedded",
  );

  const dshWebService = new DshWebService(path.join(config.dataDir, "dsh-web"));
  const {
    app,
    sessionDisplayService,
    supervisor,
    runtimeController,
    sessionInteractionService,
    sessionCommandService,
    scanner,
  } = createApp({
    dshWebService,
    projectsDir: config.claudeProjectsDir,
    idleTimeoutMs: config.idleTimeoutMs,
    defaultPermissionMode: config.defaultPermissionMode,
    eventBus,
    // Note: uploadeWebSocket not passed yet - will be added below
    notificationService,
    sessionMetadataService,
    projectMetadataService,
    sessionIndexService,
    sessionContentIndexService,
    sessionArchiveService,
    projectScanCacheTtlMs: config.projectScanCacheTtlMs,
    maxWorkers: config.maxWorkers,
    idlePreemptThresholdMs: config.idlePreemptThresholdMs,
    residentIdleTtlMs: config.residentIdleTtlMs,
    pushService,
    nativePushService,
    recentsService,
    authService,
    authDisabled: config.authDisabled,
    trustProxy: config.trustProxy,
    desktopAuthToken: config.desktopAuthToken,
    // Note: frontendProxy not passed - will be added below
    serverHost: "127.0.0.1", // Always report localhost as main binding
    serverPort: effectiveServerPort,
    installId: installService.getInstallId(),
    dataDir: config.dataDir,
    networkBindingService,
    networkBindingCallbackHolder,
    connectedBrowsers: connectedBrowsersService,
    browserProfileService,
    serverSettingsService,
    onRemoteExecutorsChanged: syncClaudeSharedSessionWatchers,
    ohmyrouterBenchmarkService,
    sharingService,
    codexBridgeService,
    feishuChannelService: feishuChannelRuntime.service,
    feishuBindingStore: feishuChannelRuntime.bindingStore,
    feishuInbox: feishuChannelRuntime.inbox,
    feishuOperationStore: feishuChannelRuntime.operationStore,
    feishuChannelReady: () => feishuChannelRuntime.isOperational(),
    sessionTitleGeneration: config.sessionTitleGeneration,
    modelInfoService,
    enabledProviders: config.enabledProviders,
    voiceInputEnabled: config.voiceInputEnabled,
    maxUploadSizeBytes: config.maxUploadSizeBytes,
    basePath: config.basePath,
    runtimeController: configuredRuntimeController,
    interactionBroker,
  });

  await feishuChannelRuntime.start({ eventBus, sessionCommandService });

  if (configuredRuntimeController) {
    const publishRuntimeSnapshot = async (): Promise<void> => {
      const [activity, processes] = await Promise.all([
        runtimeController.getWorkerActivity(),
        runtimeController.listProcessSnapshots(),
      ]);
      eventBus.emit({
        type: "worker-activity-changed",
        ...activity,
        runtimeMode: "external",
        timestamp: new Date().toISOString(),
      });
      for (const process of processes) {
        eventBus.emit({
          type: "session-status-changed",
          sessionId: process.sessionId,
          projectId: process.projectId,
          ownership: {
            owner: "self",
            processId: process.id,
            permissionMode: process.permissionMode,
            modeVersion: process.modeVersion,
          },
          timestamp: new Date().toISOString(),
        });
        eventBus.emit({
          type: "process-state-changed",
          sessionId: process.sessionId,
          projectId: process.projectId,
          activity: process.state,
          pendingInputType: pendingInputTypeFromRequest(
            process.pendingInputRequest,
          ),
          timestamp: new Date().toISOString(),
        });
      }
    };
    // Serving must not wait on the runtime: a wedged runtime would otherwise
    // keep the whole web UI down until it recovers.
    void attachExternalRuntime({
      runtime: configuredRuntimeController,
      providerSettings: () => ({
        claudeRemoteExecutors:
          serverSettingsService.getSetting("remoteExecutors") ?? [],
      }),
      applyEvent: enqueueRuntimeEvent,
      onAttached: publishRuntimeSnapshot,
      signal: externalRuntimeAttachAbort.signal,
    });
  }

  const focusedPiScanner = isProviderEnabled("pi", config.enabledProviders)
    ? new PiSessionScanner({ sessionsDir: PI_SESSIONS_DIR })
    : undefined;
  if (focusedPiScanner) {
    eventBus.subscribe((event) => {
      if (event.type === "file-change" && event.provider === "pi") {
        focusedPiScanner.invalidateCache();
      }
    });
  }
  const emptyFocusedScanner = {
    getSessionsForProject: async () => [],
  };
  const focusedSessionWatchManager = new FocusedSessionWatchManager({
    scanner,
    codexScanner:
      isProviderEnabled("codex", config.enabledProviders) ||
      isProviderEnabled("codex-oss", config.enabledProviders)
        ? new CodexSessionScanner({ sessionsDir: config.codexSessionsDir })
        : emptyFocusedScanner,
    geminiScanner:
      isProviderEnabled("gemini", config.enabledProviders) ||
      isProviderEnabled("gemini-acp", config.enabledProviders)
        ? new GeminiSessionScanner({ sessionsDir: config.geminiSessionsDir })
        : emptyFocusedScanner,
    piScanner: focusedPiScanner,
  });

  // Set service references for graceful shutdown
  disposeSessionDisplays = () => sessionDisplayService.dispose();
  runtimeControllerForShutdown = runtimeController;
  sessionInteractionServiceForShutdown = sessionInteractionService;
  codexBridgeForShutdown = codexBridgeService ?? null;
  sessionArchiveServiceForShutdown = sessionArchiveService;

  // The external runtime controller was already started above. The embedded one
  // is created inside createApp(), so open its durable event journal here.
  // Journaling is best effort: losing it costs reconnect replay depth, not the
  // ability to run sessions.
  if (!configuredRuntimeController) {
    try {
      await runtimeController.start();
    } catch (error) {
      console.error(
        "[AgentRuntime] Failed to start embedded runtime journal:",
        error,
      );
    }
  }

  // Set up debug context for maintenance server
  setDebugContext({
    supervisor,
    claudeSessionsDir: config.claudeSessionsDir,
    getSessionReader: async (projectPath: string) => {
      // Find the project by scanning - projectPath is the absolute path
      const projects = await scanner.listProjects();
      const project = projects.find((p) => p.path === projectPath);
      if (!project || project.provider !== "claude") return null;
      return new ClaudeSessionReader({ sessionDir: project.sessionDir });
    },
  });

  // Create WebSocket support with the main app
  // This must use the same app instance that has the routes
  // We get wss for the unified upgrade handler (instead of using injectWebSocket)
  const { wss, upgradeWebSocket } = createNodeWebSocket({ app });

  app.route(
    "/",
    createDshRoutes({
      service: dshWebService,
      basePath: config.basePath,
      upgradeWebSocket,
      auth: {
        authService,
        authDisabled: config.authDisabled,
        desktopAuthToken: config.desktopAuthToken,
        basePath: config.basePath,
        trustProxy: config.trustProxy,
      },
    }),
  );

  // Add upload routes with WebSocket support
  // These must be added BEFORE the frontend proxy catch-all
  const uploadScanner = new ProjectScanner({
    projectsDir: config.claudeProjectsDir,
    enableCodex: false,
    enableGemini: false,
    enablePi: false,
    enableCursor: false,
  });
  const uploadRoutes = createUploadRoutes({
    scanner: uploadScanner,
    upgradeWebSocket,
    maxUploadSizeBytes: config.maxUploadSizeBytes,
  });
  app.route("/api", uploadRoutes);

  // Add the local WebSocket route (/api/ws)
  // This allows clients to make HTTP-like requests, subscriptions, and uploads over WebSocket
  const baseUrl = `${serverProtocol}://${config.host}:${config.port}`;
  const wsUploadManager = new UploadManager({
    maxUploadSizeBytes: config.maxUploadSizeBytes,
  });
  const terminalService = new TerminalService();
  terminalServiceForShutdown = terminalService;
  const wsHandler = createWsRoutes({
    sessionDisplayService,
    upgradeWebSocket,
    app,
    baseUrl,
    basePath: config.basePath,
    runtimeController,
    eventBus,
    uploadManager: wsUploadManager,
    connectedBrowsers: connectedBrowsersService,
    browserProfileService,
    focusedSessionWatchManager,
    terminalService,
  });
  app.get("/api/ws", wsHandler);

  // Serve stable (emergency) UI from /_stable/ path if available
  // This bypasses HMR and serves pre-built assets directly
  if (config.serveFrontend && fs.existsSync(config.stableDistPath)) {
    const stableRoutes = createStaticRoutes({
      distPath: config.stableDistPath,
      basePath: "/_stable",
    });
    app.route("/_stable", stableRoutes);
    console.log(
      `[Frontend] Stable UI available at /_stable/ from ${config.stableDistPath}`,
    );
  }

  // Add frontend proxy as the final catch-all (AFTER all API routes including uploads)
  if (frontendProxy) {
    const proxy = frontendProxy;
    app.all("*", (c) => {
      const { incoming, outgoing } = c.env;
      proxy.web(incoming, outgoing);
      return RESPONSE_ALREADY_SENT;
    });
  }

  // Production: serve static files (must be added after API routes)
  if (config.serveFrontend && isProduction) {
    const distExists = fs.existsSync(config.clientDistPath);
    if (distExists) {
      const staticRoutes = createStaticRoutes({
        distPath: config.clientDistPath,
        // Hono's `root.basePath(prefix)` only filters which routes match — it
        // does NOT strip the prefix from `c.req.path`. Pass it through so the
        // static handler can map "/yep/assets/foo.js" back to "assets/foo.js"
        // before resolving against distPath. Without this, every asset request
        // misses on disk and falls back to index.html with text/html, which
        // trips the browser's strict MIME check on module scripts.
        basePath: config.basePath || undefined,
      });
      app.route("/", staticRoutes);
      console.log(
        `[Frontend] Serving static files from ${config.clientDistPath}`,
      );
    } else {
      console.warn(
        `[Frontend] Warning: dist not found at ${config.clientDistPath}. Run 'pnpm build' first.`,
      );
    }
  }

  // Determine effective port (CLI override or saved setting or default)
  const effectivePort = networkBindingService.getLocalhostPort();

  // Track servers for multi-socket management
  let localhostServer: ReturnType<typeof serve>;
  let networkServer: ReturnType<typeof serve> | null = null;

  // Helper to create a server with WebSocket support
  function createServer(
    port: number,
    hostname: string,
    onReady?: (info: { port: number }) => void,
    options?: { fatalOnError?: boolean },
  ): ReturnType<typeof serve> {
    const { fatalOnError = false } = options ?? {};
    const server = tlsOptions
      ? serve(
          {
            fetch: app.fetch,
            port,
            hostname,
            createServer: createHttpsServer,
            serverOptions: tlsOptions,
          },
          onReady,
        )
      : serve({ fetch: app.fetch, port, hostname }, onReady);

    applyKeepAliveTuning(server);
    enableProxyProtocol(server);

    server.on("error", (error: unknown) => {
      const err = error as NodeJS.ErrnoException;
      const listenUrl = `${serverProtocol}://${hostname}:${port}`;
      console.error(
        `[Server] Failed to bind ${listenUrl}: ${err.message ?? "Unknown error"}`,
      );
      if (err.code === "EADDRINUSE") {
        console.error(
          `[Server] Port ${port} is already in use. Stop the existing process or run with a different PORT.`,
        );
      }
      if (fatalOnError) {
        process.exit(1);
      }
    });

    attachUnifiedUpgradeHandler(server, {
      frontendProxy,
      // When BASE_PATH is set, the API routes live at `${basePath}/api/*`;
      // upgrade routing must match the same prefix or WS handshakes for
      // `/yep/api/ws` end up at the frontend proxy and 404.
      isApiPath: (urlPath) =>
        urlPath.startsWith(`${config.basePath}/api`) ||
        urlPath.startsWith(`${config.basePath}${DSH_WEB_PATH}/`),
      app,
      wss,
    });
    return server;
  }

  async function waitForServerListening(
    server: ReturnType<typeof serve>,
    listenUrl: string,
  ): Promise<void> {
    if (server.listening) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      let timeout: NodeJS.Timeout | null = null;
      const cleanup = () => {
        if (timeout) {
          clearTimeout(timeout);
        }
        server.off("listening", onListening);
        server.off("error", onError);
      };
      const onListening = () => {
        cleanup();
        resolve();
      };
      const onError = (error: unknown) => {
        cleanup();
        reject(error instanceof Error ? error : new Error(String(error)));
      };

      server.once("listening", onListening);
      server.once("error", onError);
      timeout = setTimeout(() => {
        cleanup();
        reject(new Error(`Timed out waiting for ${listenUrl} to listen`));
      }, 5000);

      if (server.listening) {
        onListening();
      }
    });
  }

  // Callback for localhost port changes (test-first pattern)
  async function onLocalhostPortChange(
    newPort: number,
  ): Promise<{ success: boolean; error?: string; redirectUrl?: string }> {
    const currentPort = networkBindingService.getLocalhostPort();

    // If port hasn't changed, no action needed
    if (newPort === currentPort) {
      return { success: true };
    }

    try {
      // Test-first: try to bind new port before closing old one
      const testServer = tlsOptions
        ? serve(
            {
              fetch: app.fetch,
              port: newPort,
              hostname: "127.0.0.1",
              createServer: createHttpsServer,
              serverOptions: tlsOptions,
            },
            () => {},
          )
        : serve(
            { fetch: app.fetch, port: newPort, hostname: "127.0.0.1" },
            () => {},
          );

      // If we got here, the port is available
      // Close the test server and the old server
      await waitForServerListening(
        testServer,
        `${serverProtocol}://127.0.0.1:${newPort}`,
      );
      testServer.close();

      // Close old localhost server
      localhostServer.close();

      // Create new localhost server
      localhostServer = createServer(
        newPort,
        "127.0.0.1",
        (info) => {
          console.log(
            `[NetworkBinding] Localhost server restarted on port ${info.port}`,
          );
        },
        { fatalOnError: true },
      );
      await waitForServerListening(
        localhostServer,
        `${serverProtocol}://127.0.0.1:${newPort}`,
      );

      return {
        success: true,
        // Only include redirectUrl if port actually changed
        redirectUrl: `${serverProtocol}://127.0.0.1:${newPort}`,
      };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Failed to bind port";
      console.error(
        `[NetworkBinding] Failed to bind port ${newPort}:`,
        message,
      );
      return { success: false, error: message };
    }
  }

  // Track whether we're currently bound to 0.0.0.0 (which covers localhost)
  let boundToAllInterfaces = false;

  // Callback for network socket changes
  async function onNetworkBindingChange(
    bindConfig: { host: string; port: number } | null,
  ): Promise<{ success: boolean; error?: string }> {
    const isBindingToAllInterfaces =
      bindConfig?.host === "0.0.0.0" || bindConfig?.host === "::";
    const localhostPort = networkBindingService.getLocalhostPort();
    const samePortAsLocalhost = bindConfig?.port === localhostPort;
    const needsLocalhostClose = isBindingToAllInterfaces && samePortAsLocalhost;

    try {
      // Close existing network server if running
      if (networkServer) {
        networkServer.close();
        networkServer = null;
        console.log("[NetworkBinding] Network socket closed");
      }

      // If we were bound to 0.0.0.0 and now we're not, rebind localhost
      if (boundToAllInterfaces && !isBindingToAllInterfaces) {
        localhostServer = createServer(
          localhostPort,
          "127.0.0.1",
          (info) => {
            console.log(
              `[NetworkBinding] Localhost server rebound on port ${info.port}`,
            );
          },
          { fatalOnError: true },
        );
        await waitForServerListening(
          localhostServer,
          `${serverProtocol}://127.0.0.1:${localhostPort}`,
        );
        boundToAllInterfaces = false;
      }

      // Create new network server if config provided
      if (bindConfig) {
        // If binding to 0.0.0.0 on the same port as localhost, we need to
        // close the localhost server first since 0.0.0.0 includes 127.0.0.1
        if (needsLocalhostClose) {
          localhostServer.close();
          console.log(
            "[NetworkBinding] Closed localhost server to bind to all interfaces",
          );
        }

        try {
          networkServer = createServer(
            bindConfig.port,
            bindConfig.host,
            (info) => {
              const networkUrl = `${serverProtocol}://${bindConfig.host}:${info.port}`;
              console.log(`Server URL: ${networkUrl}`);
              console.log(
                `[NetworkBinding] Network socket listening on ${bindConfig.host}:${info.port}`,
              );
            },
          );
          await waitForServerListening(
            networkServer,
            `${serverProtocol}://${bindConfig.host}:${bindConfig.port}`,
          );
          // Only set this flag after successful binding
          if (needsLocalhostClose) {
            boundToAllInterfaces = true;
          }
        } catch (bindError) {
          networkServer?.close();
          networkServer = null;
          // If we closed localhost but failed to bind network, recover localhost
          if (needsLocalhostClose) {
            console.log(
              "[NetworkBinding] Recovering localhost server after failed bind",
            );
            localhostServer = createServer(
              localhostPort,
              "127.0.0.1",
              (info) => {
                console.log(
                  `[NetworkBinding] Localhost server recovered on port ${info.port}`,
                );
              },
              { fatalOnError: true },
            );
            await waitForServerListening(
              localhostServer,
              `${serverProtocol}://127.0.0.1:${localhostPort}`,
            );
          }
          throw bindError;
        }
      }

      return { success: true };
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : "Failed to bind network socket";
      console.error("[NetworkBinding] Failed to bind network socket:", message);
      return { success: false, error: message };
    }
  }

  // Wire up the callbacks to the holder so routes can use them
  networkBindingCallbackHolder.onLocalhostPortChange = onLocalhostPortChange;
  networkBindingCallbackHolder.onNetworkBindingChange = onNetworkBindingChange;

  // Create the main localhost server
  const expectedServerUrl = `${serverProtocol}://127.0.0.1:${effectivePort}`;
  console.log(`[Server] Starting on ${expectedServerUrl}`);
  localhostServer = createServer(
    effectivePort,
    "127.0.0.1",
    (info) => {
      // Write port to file if requested (for test harnesses)
      if (config.portFile) {
        fs.writeFileSync(config.portFile, String(info.port));
      }

      const serverUrl = `${serverProtocol}://127.0.0.1:${info.port}`;
      console.log(`Server URL: ${serverUrl}`);
      console.log(`Server running at ${serverUrl}`);
      console.log(`Projects dir: ${config.claudeProjectsDir}`);
      console.log(`Permission mode: ${config.defaultPermissionMode}`);

      if (config.openBrowser) {
        const platform = os.platform();
        let cmd: string;
        let args: string[];
        if (platform === "darwin") {
          cmd = "open";
          args = [serverUrl];
        } else if (platform === "win32") {
          cmd = "cmd";
          args = ["/c", "start", "", serverUrl];
        } else {
          // Detect WSL: use cmd.exe to open in Windows browser
          let isWsl = false;
          try {
            isWsl = fs
              .readFileSync("/proc/version", "utf-8")
              .toLowerCase()
              .includes("microsoft");
          } catch {}
          if (isWsl) {
            cmd = "cmd.exe";
            args = ["/c", "start", "", serverUrl];
          } else {
            cmd = "xdg-open";
            args = [serverUrl];
          }
        }
        execFile(cmd, args, (err) => {
          if (err) {
            console.warn(`Could not open browser: ${err.message}`);
          }
        });
      }

      // Notify all connected clients that the backend has restarted
      // This allows other tabs to clear their "reload needed" banner
      eventBus.emit({
        type: "backend-reloaded",
        timestamp: new Date().toISOString(),
      });
    },
    { fatalOnError: true },
  );
  await waitForServerListening(
    localhostServer,
    `${serverProtocol}://127.0.0.1:${effectivePort}`,
  );

  // Start network socket if enabled in saved settings (and not CLI-overridden)
  const networkConfig = networkBindingService.getNetworkConfig();
  if (
    networkConfig.enabled &&
    networkConfig.host &&
    !networkBindingService.isNetworkOverridden()
  ) {
    const networkPort = networkConfig.port ?? effectivePort;
    const result = await onNetworkBindingChange({
      host: networkConfig.host,
      port: networkPort,
    });
    if (!result.success) {
      throw new Error(result.error ?? "Failed to bind saved network socket");
    }
  }

  // If CLI host override was specified (not localhost), also bind to that interface
  // This handles the case where user runs `yepanywhere --host 0.0.0.0`
  if (
    config.cliHostOverride &&
    config.host !== "127.0.0.1" &&
    config.host !== "localhost"
  ) {
    const result = await onNetworkBindingChange({
      host: config.host,
      port: effectivePort,
    });
    if (!result.success) {
      throw new Error(result.error ?? "Failed to bind CLI network socket");
    }
  }

  // Start optional dedicated HTTPS listener (e.g. TLS_PORT=8443 for TCP frp
  // end-to-end TLS while keeping the primary HTTP port untouched for local
  // scripts, deploy/hot-apply, Feishu runtime, and reverse proxies).
  if (config.tlsPort > 0) {
    const defaultCertPath = path.join(config.dataDir, "tls", "server.crt");
    const defaultKeyPath = path.join(config.dataDir, "tls", "server.key");
    const certPath = config.tlsCertPath ?? defaultCertPath;
    const keyPath = config.tlsKeyPath ?? defaultKeyPath;

    if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
      throw new Error(
        `TLS_PORT=${config.tlsPort} is enabled, but TLS certificate files were not found (${certPath}, ${keyPath}). Run scripts/setup-private-tls.sh or set TLS_CERT_PATH and TLS_KEY_PATH.`,
      );
    }

    const tlsLoader = createHotReloadableTlsLoader({ certPath, keyPath });
    tlsLoaderForShutdown = tlsLoader;
    const certInfo = tlsLoader.getCertificateInfo();
    const dedicatedTlsServer = serve(
      {
        fetch: app.fetch,
        port: config.tlsPort,
        hostname: config.tlsHost,
        createServer: createHttpsServer,
        serverOptions: tlsLoader.initialOptions,
      },
      (info) => {
        console.log(
          `[HTTPS] Dedicated TLS listener running at https://${config.tlsHost}:${info.port}${config.basePath}`,
        );
        if (certInfo) {
          console.log(
            `[HTTPS] Loaded certificate subject="${certInfo.subject}" san="${certInfo.subjectAltName ?? "none"}" validTo="${certInfo.validTo}"`,
          );
        }
      },
    );
    applyKeepAliveTuning(dedicatedTlsServer);
    enableProxyProtocol(dedicatedTlsServer);
    tlsLoader.attachServer(dedicatedTlsServer as unknown as HttpsServer);
    dedicatedTlsServerForShutdown = dedicatedTlsServer;
    dedicatedTlsServer.on("error", (error: unknown) => {
      const err = error as NodeJS.ErrnoException;
      console.error(
        `[HTTPS] Failed to bind https://${config.tlsHost}:${config.tlsPort}: ${err.message ?? "Unknown error"}`,
      );
      process.exit(1);
    });
    attachUnifiedUpgradeHandler(dedicatedTlsServer, {
      frontendProxy,
      isApiPath: (urlPath) =>
        urlPath.startsWith(`${config.basePath}/api`) ||
        urlPath.startsWith(`${config.basePath}${DSH_WEB_PATH}/`),
      app,
      wss,
    });
    await waitForServerListening(
      dedicatedTlsServer,
      `https://${config.tlsHost}:${config.tlsPort}`,
    );
  }

  // Start maintenance server on separate port (for out-of-band diagnostics)
  // This runs independently from the main server and can be used to debug
  // issues even when the main server is unresponsive
  // Port values: 0 = disabled, -1 = auto-assign, >0 = specific port
  if (config.maintenancePort !== 0) {
    startMaintenanceServer({
      port: config.maintenancePort < 0 ? 0 : config.maintenancePort,
      portFile: config.maintenancePortFile,
      host: "127.0.0.1", // Maintenance always on localhost
      mainServerPort: effectivePort,
    });
  }

  // Export callbacks for use by API routes (via app options)
  return { onLocalhostPortChange, onNetworkBindingChange };
}

startServer().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
