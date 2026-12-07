/**
 * Warm Antigravity (`agy acp`) processes so starting or resuming a session
 * does not pay for the cold 230MB binary page-in, embedded language server
 * boot, keychain lookup, `loadCodeAssist`, and `fetchAvailableModels` on the
 * critical path.
 *
 * Unlike Cursor (`--model` is a startup flag and `newSession` creates a chat
 * eagerly), `agy acp` takes model/tier/mode via ACP per session and boots its
 * entire backend on a read-only `session/list` call without creating any
 * conversation on disk. One warm process per project therefore accelerates
 * both `session/new` and `session/resume` without leaving orphan sessions.
 *
 * The pool lives in-process, so external runtime mode must call `warmAgy`
 * inside the resident runtime (same pattern as `cursor-prepare.ts`).
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getLogger } from "../../logging/logger.js";
import { canonicalizeProjectPath } from "../../projects/paths.js";
import { ACPClient } from "./acp/client.js";
import { AGY_CLIENT_CAPABILITIES } from "./agy-acp-tools.js";
import {
  type AgyLanguageServer,
  callAgyLanguageServer,
  parseAgyLanguageServerHttpPort,
} from "./agy-fork.js";
import { agySpawnEnv, findAgyPath } from "./agy.js";

const log = getLogger();
const WARM_TTL_MS = 5 * 60_000;
/** Keep at most one idle warm process to bound memory (~50MB RSS). */
const MAX_WARM_CLIENTS = 1;
const SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_HANDSHAKE_TIMEOUT_MS = 30_000;
const DEFAULT_MCP_READY_TIMEOUT_MS = 5_000;
const DEFAULT_MCP_READY_POLL_MS = 150;
const MCP_READY_CALL_TIMEOUT_MS = 2_000;

let handshakeTimeoutMs = DEFAULT_HANDSHAKE_TIMEOUT_MS;
let sweepTimer: NodeJS.Timeout | null = null;

interface WarmEntry {
  promise: Promise<ACPClient>;
  controller: AbortController;
  at: number;
  proxyKey: string;
  client?: ACPClient;
}

const warmClients = new Map<string, WarmEntry>();
/** Tracks entries whose boot handshake has not settled yet (even after claim). */
const inFlightEntries = new Set<WarmEntry>();
/** Embedded Connect HTTP Language Server handle attached to a warm ACP client. */
const clientLanguageServers = new WeakMap<
  ACPClient,
  { server: AgyLanguageServer; logDir: string }
>();

/**
 * Return the embedded Language Server endpoint for a warm `ACPClient`, if it
 * booted with `--log-file` and reported its HTTP port.
 */
export function getAgyClientLanguageServer(
  client: ACPClient,
): AgyLanguageServer | null {
  return clientLanguageServers.get(client)?.server ?? null;
}

function cleanupClientLogDir(client: ACPClient): void {
  const meta = clientLanguageServers.get(client);
  if (!meta) return;
  clientLanguageServers.delete(client);
  void rm(meta.logDir, { recursive: true, force: true }).catch(() => undefined);
}

function currentProxyKey(): string {
  return `${process.env.YEP_AGY_PROXY?.trim() ?? ""}\0${process.env.NO_PROXY?.trim() ?? ""}`;
}

function warmKey(cwd: string): string {
  return canonicalizeProjectPath(cwd);
}

function withDeadline<T>(promise: Promise<T>, what: string): Promise<T> {
  const ms = handshakeTimeoutMs;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () =>
        reject(new Error(`Antigravity ${what} did not finish within ${ms}ms`)),
      ms,
    );
    timer.unref?.();
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/** Temp log directory + CSRF token used to discover an `agy acp` LS port. */
export interface AgyLanguageServerLaunch {
  logDir: string;
  logPath: string;
  token: string;
}

export async function prepareAgyLanguageServerLaunch(
  prefix = "yep-agy-ls-",
): Promise<AgyLanguageServerLaunch> {
  const logDir = await mkdtemp(join(tmpdir(), prefix));
  return {
    logDir,
    logPath: join(logDir, "acp.log"),
    token: randomBytes(24).toString("hex"),
  };
}

export function cleanupAgyLanguageServerLaunch(
  launch: Pick<AgyLanguageServerLaunch, "logDir"> | null | undefined,
): void {
  if (!launch) return;
  void rm(launch.logDir, { recursive: true, force: true }).catch(
    () => undefined,
  );
}

function wrapCloseCleanup(client: ACPClient, cleanup: () => void): void {
  const originalClose = client.close.bind(client);
  client.close = () => {
    cleanup();
    originalClose();
  };
}

/**
 * Parse the embedded Language Server HTTP port from an `agy acp --log-file`
 * log and attach it to `client` (wrapping `close()` to clean up `logDir`).
 * When no port was logged yet, keep `logDir` alive until `client.close()` so a
 * still-running subprocess writing to `--log-file` never hits `ENOENT`.
 */
export async function attachAgyClientLanguageServerFromLog(
  client: ACPClient,
  launch: AgyLanguageServerLaunch,
): Promise<AgyLanguageServer | null> {
  const logText = await readFile(launch.logPath, "utf8").catch(() => "");
  const port = parseAgyLanguageServerHttpPort(logText);
  if (!port) {
    if (client.isAlive()) {
      let cleaned = false;
      wrapCloseCleanup(client, () => {
        if (cleaned) return;
        cleaned = true;
        cleanupAgyLanguageServerLaunch(launch);
      });
    } else {
      cleanupAgyLanguageServerLaunch(launch);
    }
    return null;
  }
  const server: AgyLanguageServer = { port, token: launch.token };
  clientLanguageServers.set(client, { server, logDir: launch.logDir });
  wrapCloseCleanup(client, () => cleanupClientLogDir(client));
  return server;
}

function isPendingMcpStatus(status: unknown): boolean {
  return (
    status === undefined ||
    status === null ||
    status === 0 ||
    status === 1 ||
    status === "MCP_SERVER_STATUS_UNSPECIFIED" ||
    status === "MCP_SERVER_STATUS_PENDING"
  );
}

/**
 * Return the server IDs (or placeholders) still connecting in an `agy`
 * `LanguageServerService/GetMcpServerStates` response.
 */
export function listPendingAgyMcpServers(response: unknown): string[] {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return [];
  }
  const states = (response as { states?: unknown }).states;
  if (!Array.isArray(states) || states.length === 0) return [];
  const pending: string[] = [];
  for (const entry of states) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as {
      status?: unknown;
      spec?: { serverId?: unknown; name?: unknown };
      serverId?: unknown;
      name?: unknown;
    };
    if (!isPendingMcpStatus(record.status)) continue;
    const id =
      (typeof record.spec?.serverId === "string" && record.spec.serverId) ||
      (typeof record.serverId === "string" && record.serverId) ||
      (typeof record.spec?.name === "string" && record.spec.name) ||
      (typeof record.name === "string" && record.name) ||
      "unknown";
    pending.push(id);
  }
  return pending;
}

/**
 * Wait briefly for any stdio/HTTP MCP servers that `agy` started
 * asynchronously to leave `PENDING` before the first session/prompt runs, so
 * their tools are present in the initial system prompt. Never throws: if the
 * RPC is unsupported or a server stays pending past the budget, the session
 * proceeds normally.
 */
export async function waitForAgyMcpServersReady(
  server: AgyLanguageServer,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    pollMs?: number;
    isAlive?: () => boolean;
    callServer?: typeof callAgyLanguageServer;
  } = {},
): Promise<"ready" | "timeout" | "unavailable"> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_MCP_READY_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_MCP_READY_POLL_MS;
  const callServer = options.callServer ?? callAgyLanguageServer;
  const deadline = Date.now() + timeoutMs;
  let lastPending: string[] = [];

  while (true) {
    if (options.signal?.aborted || (options.isAlive && !options.isAlive())) {
      return "unavailable";
    }
    const remainingMs = deadline - Date.now();
    const callTimeoutMs = Math.max(
      100,
      Math.min(MCP_READY_CALL_TIMEOUT_MS, Math.max(remainingMs, 100)),
    );
    const callSignal = options.signal
      ? AbortSignal.any([AbortSignal.timeout(callTimeoutMs), options.signal])
      : AbortSignal.timeout(callTimeoutMs);
    try {
      const response = await callServer(
        server,
        "GetMcpServerStates",
        {},
        callSignal,
      );
      lastPending = listPendingAgyMcpServers(response);
      if (lastPending.length === 0) return "ready";
    } catch (error) {
      log.debug(
        { err: error },
        "Antigravity GetMcpServerStates check unavailable; continuing without waiting",
      );
      return "unavailable";
    }
    const sleepMs = Math.min(pollMs, deadline - Date.now());
    if (sleepMs <= 0) {
      log.warn(
        {
          event: "agy_mcp_ready_timeout",
          pendingServers: lastPending,
          timeoutMs,
        },
        "Antigravity MCP servers still pending after readiness wait; proceeding",
      );
      return "timeout";
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        options.signal?.removeEventListener("abort", onAbort);
        resolve();
      }, sleepMs);
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
    });
  }
}

export async function connectBootedAgy(
  cwd: string,
  options: { agyPath?: string; client?: ACPClient; signal?: AbortSignal } = {},
): Promise<ACPClient> {
  const agyPath = await findAgyPath(options.agyPath);
  if (!agyPath) {
    throw new Error("Antigravity CLI (agy) not found");
  }
  options.signal?.throwIfAborted();
  const client = options.client ?? new ACPClient();
  const launch = await prepareAgyLanguageServerLaunch("yep-agy-warm-");
  let expired = false;
  const cancel = () => {
    expired = true;
    client.close();
    cleanupAgyLanguageServerLaunch(launch);
  };
  options.signal?.addEventListener("abort", cancel, { once: true });
  try {
    await withDeadline(
      (async () => {
        const env = {
          ...(await agySpawnEnv(agyPath)),
          ANTIGRAVITY_SERVER_CSRF_TOKEN: launch.token,
        };
        if (expired) return;
        await client.connect({
          command: agyPath,
          args: ["acp", "--log-file", launch.logPath],
          cwd,
          env,
        });
        if (expired) return;
        await client.initialize(AGY_CLIENT_CAPABILITIES);
        if (expired) return;
        // Read-only session/list boots the embedded language server, reads
        // keyring credentials, and warms loadCodeAssist + fetchAvailableModels
        // without creating any conversation on disk.
        await client.listSessions();
      })(),
      "warm boot",
    );
    options.signal?.throwIfAborted();
    await attachAgyClientLanguageServerFromLog(client, launch);
    return client;
  } catch (error) {
    if (!expired) cancel();
    throw error;
  } finally {
    options.signal?.removeEventListener("abort", cancel);
  }
}

type WarmConnector = (cwd: string, signal: AbortSignal) => Promise<ACPClient>;
const defaultWarmConnector: WarmConnector = (cwd, signal) =>
  connectBootedAgy(cwd, { signal });
let warmConnector = defaultWarmConnector;

function closeEntry(entry: WarmEntry): Promise<void> {
  entry.controller.abort();
  return entry.promise.then((client) => client.close()).catch(() => undefined);
}

function ensureSweepTimer(): void {
  if (sweepTimer) return;
  sweepTimer = setInterval(() => {
    sweepExpired();
    if (warmClients.size === 0) stopSweepTimer();
  }, SWEEP_INTERVAL_MS);
  sweepTimer.unref?.();
}

function stopSweepTimer(): void {
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
}

function sweepExpired(): void {
  const now = Date.now();
  const proxyKey = currentProxyKey();
  for (const [key, entry] of warmClients) {
    const dead = entry.client !== undefined && !entry.client.isAlive();
    if (!dead && now - entry.at < WARM_TTL_MS && entry.proxyKey === proxyKey) {
      continue;
    }
    warmClients.delete(key);
    void closeEntry(entry);
  }
}

function takeOldest(entries: Map<string, WarmEntry>): WarmEntry | undefined {
  let oldest: [string, WarmEntry] | undefined;
  for (const entry of entries) {
    if (!oldest || entry[1].at < oldest[1].at) oldest = entry;
  }
  if (!oldest) return undefined;
  entries.delete(oldest[0]);
  return oldest[1];
}

function usableClient(client: ACPClient): ACPClient | null {
  if (client.isAlive()) return client;
  log.warn("Antigravity warm process exited while idle; starting a fresh one");
  client.close();
  return null;
}

/**
 * Pre-boot an idle `agy acp` process for `cwd`. Concurrent calls for the same
 * project share one boot; switching projects evicts the older warm process.
 */
export function warmAgyClient(input: { cwd: string }): Promise<void> {
  sweepExpired();
  const cwd = warmKey(input.cwd);
  const proxyKey = currentProxyKey();
  const existing = warmClients.get(cwd);
  if (
    existing &&
    existing.proxyKey === proxyKey &&
    (!existing.client || existing.client.isAlive())
  ) {
    existing.at = Date.now();
    return existing.promise.then(() => undefined);
  }
  if (existing) {
    warmClients.delete(cwd);
    void closeEntry(existing);
  }
  while (warmClients.size >= MAX_WARM_CLIENTS) {
    const evicted = takeOldest(warmClients);
    if (!evicted) break;
    void closeEntry(evicted);
  }
  const controller = new AbortController();
  const promise = warmConnector(cwd, controller.signal);
  const entry: WarmEntry = { promise, controller, at: Date.now(), proxyKey };
  warmClients.set(cwd, entry);
  inFlightEntries.add(entry);
  ensureSweepTimer();
  void promise.then(
    (client) => {
      inFlightEntries.delete(entry);
      entry.client = client;
      if (warmClients.get(cwd) === entry) {
        if (!client.isAlive()) {
          warmClients.delete(cwd);
          client.close();
          return;
        }
        if (typeof client.setExitCallback === "function") {
          client.setExitCallback(() => {
            if (warmClients.get(cwd) === entry) {
              warmClients.delete(cwd);
            }
            client.close();
          });
        }
      }
    },
    (error) => {
      inFlightEntries.delete(entry);
      if (warmClients.get(cwd)?.promise === promise) {
        warmClients.delete(cwd);
      }
      log.debug({ err: error, cwd }, "Antigravity warm boot failed");
    },
  );
  return promise.then(() => undefined);
}

/**
 * Claim a pre-booted `agy acp` client for `cwd`, if one exists (including one
 * still finishing its boot). Returns `null` on miss, abort, or failure.
 */
export async function claimWarmAgyClient(
  cwd: string,
  signal?: AbortSignal,
): Promise<ACPClient | null> {
  if (signal?.aborted) return null;
  sweepExpired();
  const key = warmKey(cwd);
  const entry = warmClients.get(key);
  if (!entry) return null;
  warmClients.delete(key);
  if (entry.proxyKey !== currentProxyKey()) {
    void closeEntry(entry);
    return null;
  }
  if (entry.client) {
    return usableClient(entry.client);
  }
  let onAbort: (() => void) | undefined;
  try {
    const client = await new Promise<ACPClient | null>((resolve, reject) => {
      if (signal) {
        onAbort = () => {
          void closeEntry(entry);
          resolve(null);
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      entry.promise.then(resolve, reject);
    });
    if (!client) return null;
    if (signal?.aborted) {
      client.close();
      return null;
    }
    return usableClient(client);
  } catch (error) {
    log.debug({ err: error, cwd: key }, "Antigravity warm claim failed");
    return null;
  } finally {
    if (signal && onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Close all pooled and in-flight warm `agy` clients (shutdown, sign-in, sign-out). */
export async function closeAllAgyWarmClients(): Promise<void> {
  const pending = new Set<WarmEntry>([
    ...warmClients.values(),
    ...inFlightEntries,
  ]);
  warmClients.clear();
  inFlightEntries.clear();
  stopSweepTimer();
  await Promise.all([...pending].map(closeEntry));
}

export function setAgyWarmTimeoutForTests(ms?: number): void {
  handshakeTimeoutMs = ms ?? DEFAULT_HANDSHAKE_TIMEOUT_MS;
}

export function setAgyWarmConnectorForTests(connector?: WarmConnector): void {
  warmConnector = connector ?? defaultWarmConnector;
}

export async function resetAgyWarmStateForTests(): Promise<void> {
  setAgyWarmTimeoutForTests();
  setAgyWarmConnectorForTests();
  await closeAllAgyWarmClients();
}
