/**
 * Process-wide warm pool for Antigravity CLI (`agy acp`)'s embedded Connect
 * HTTP Language Server (`exa.language_server_pb.LanguageServerService/*`).
 *
 * Booting `agy acp` with `initialize` + read-only `session/list` loads the
 * keyring credentials, warms Google Cloud Code auth, and opens the loopback
 * Connect HTTP endpoint without creating any conversation on disk or spending
 * quota. Reusing one idle-evicting process lets quota (`RetrieveUserQuotaSummary`),
 * account/model catalog (`GetUserStatus`), and auth probes (`GetAuthStatus`)
 * finish in ~10–450 ms instead of cold-booting 260 MB CLI subprocesses.
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACPClient } from "./acp/client.js";
import {
  type AgyLanguageServer,
  callAgyLanguageServer,
  waitForAgyLanguageServerPort,
} from "./agy-fork.js";
import { agySpawnEnv } from "./agy.js";

const LS_BOOT_TIMEOUT_MS = 30_000;
const LS_RPC_TIMEOUT_MS = 20_000;
const LS_IDLE_TTL_MS = 10 * 60_000;

function currentAgyProxyKey(): string {
  return `${process.env.YEP_AGY_PROXY?.trim() ?? ""}\0${process.env.NO_PROXY?.trim() ?? ""}`;
}

export function isAgyLocalConnectionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /fetch failed|econnrefused|econnreset|socket|closed|epipe/i.test(
    message,
  );
}

interface WarmServerHandle {
  server: AgyLanguageServer;
  isAlive: () => boolean;
  close: () => Promise<void> | void;
  onExit?: (cb: () => void) => void;
}

interface WarmServerEntry {
  handle: WarmServerHandle;
  server: AgyLanguageServer;
  agyPath: string;
  proxyKey: string;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

export interface AgyLanguageServerPoolOptions {
  /** Override server boot for unit tests. */
  boot?: (
    agyPath: string,
    proxyKey: string,
    signal: AbortSignal,
  ) => Promise<WarmServerHandle>;
  /** Override Connect HTTP call for unit tests. */
  callServer?: typeof callAgyLanguageServer;
  /** Override idle eviction timeout for unit tests. */
  idleTtlMs?: number;
}

export interface AgyLanguageServerLease {
  server: AgyLanguageServer;
  /** True when an already-booted process was reused without cold boot. */
  reused: boolean;
  isAlive: () => boolean;
}

export class AgyLanguageServerPool {
  private entry: WarmServerEntry | null = null;
  private bootInFlight: Promise<{
    entry: WarmServerEntry;
    reused: boolean;
  }> | null = null;
  private bootKey: string | null = null;
  private bootController: AbortController | null = null;
  private bootingClose: (() => Promise<void> | void) | null = null;
  private generation = 0;
  private readonly bootImpl: (
    agyPath: string,
    proxyKey: string,
    signal: AbortSignal,
  ) => Promise<WarmServerHandle>;
  private readonly callServerImpl: typeof callAgyLanguageServer;
  private readonly idleTtlMs: number;
  private readonly onProcessExit = () => {
    try {
      void this.bootingClose?.();
    } catch {
      // Ignore sync exit cleanup errors.
    }
    try {
      void this.entry?.handle.close();
    } catch {
      // Ignore sync exit cleanup errors.
    }
  };
  private exitHookRegistered = false;

  constructor(options: AgyLanguageServerPoolOptions = {}) {
    this.bootImpl =
      options.boot ??
      ((agyPath, proxyKey, signal) =>
        this.bootDefaultServer(agyPath, proxyKey, signal));
    this.callServerImpl = options.callServer ?? callAgyLanguageServer;
    this.idleTtlMs = options.idleTtlMs ?? LS_IDLE_TTL_MS;
  }

  /** Acquire a booted embedded Language Server for `agyPath`. */
  async acquire(agyPath: string): Promise<AgyLanguageServerLease> {
    const { entry, reused } = await this.ensureServer(agyPath);
    return {
      server: entry.server,
      reused,
      isAlive: () => entry.handle.isAlive(),
    };
  }

  /** Extend the idle TTL of the current warm process, if still active. */
  touch(): void {
    if (this.entry) {
      this.touchIdleTimer(this.entry);
    }
  }

  /**
   * Call one Connect HTTP+JSON method on the warm Language Server, rebooting
   * once if a reused process died or refused the loopback connection.
   */
  async call(
    agyPath: string,
    method: string,
    body: Record<string, unknown> = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ data: unknown; reused: boolean }> {
    const timeoutMs = options.timeoutMs ?? LS_RPC_TIMEOUT_MS;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const lease = await this.acquire(agyPath);
      const signal = options.signal
        ? AbortSignal.any([AbortSignal.timeout(timeoutMs), options.signal])
        : AbortSignal.timeout(timeoutMs);
      try {
        const data = await this.callServerImpl(
          lease.server,
          method,
          body,
          signal,
        );
        this.touch();
        return { data, reused: lease.reused };
      } catch (error) {
        if (
          attempt === 1 &&
          lease.reused &&
          !options.signal?.aborted &&
          (!lease.isAlive() || isAgyLocalConnectionError(error))
        ) {
          await this.evict(lease.server);
          continue;
        }
        throw error;
      }
    }
    throw new Error("Antigravity Language Server call failed after retry");
  }

  /**
   * Evict a single failed warm server instance without invalidating a newer
   * instance or an already-running replacement boot started by a sibling call.
   */
  async evict(server: AgyLanguageServer): Promise<void> {
    if (!this.entry || this.entry.server !== server) return;
    const entry = this.entry;
    this.entry = null;
    if (!this.bootingClose) {
      this.unregisterExitHook();
    }
    await this.disposeEntry(entry);
  }

  private ensureServer(
    agyPath: string,
  ): Promise<{ entry: WarmServerEntry; reused: boolean }> {
    const proxyKey = currentAgyProxyKey();
    const key = `${agyPath}\0${proxyKey}`;
    if (
      this.entry &&
      this.entry.agyPath === agyPath &&
      this.entry.proxyKey === proxyKey &&
      this.entry.handle.isAlive()
    ) {
      this.touchIdleTimer(this.entry);
      return Promise.resolve({ entry: this.entry, reused: true });
    }
    if (this.bootInFlight && this.bootKey === key) {
      return this.bootInFlight;
    }
    // Synchronously install `bootInFlight` before any `await` so concurrent
    // callers (e.g. `Promise.all([GetUserStatus, GetAuthStatus])`) coalesce
    // onto a single `agy acp` boot instead of racing and leaking a child.
    const previousEntry = this.entry;
    this.entry = null;
    const previousController = this.bootController;
    const previousBootingClose = this.bootingClose;
    this.bootController = null;
    this.bootingClose = null;
    previousController?.abort();

    const controller = new AbortController();
    this.bootController = controller;
    const gen = ++this.generation;
    const boot = (async () => {
      if (previousBootingClose) {
        await Promise.resolve(previousBootingClose()).catch(() => undefined);
      }
      if (previousEntry) {
        await this.disposeEntry(previousEntry);
      }
      const handle = await this.bootImpl(agyPath, proxyKey, controller.signal);
      const entry: WarmServerEntry = {
        handle,
        server: handle.server,
        agyPath,
        proxyKey,
        idleTimer: null,
      };
      if (this.generation !== gen || controller.signal.aborted) {
        await this.disposeEntry(entry);
        throw new Error("Antigravity Language Server pool was invalidated");
      }
      handle.onExit?.(() => {
        if (this.entry === entry) {
          this.clearIdleTimer(entry);
          this.entry = null;
          if (!this.bootingClose) {
            this.unregisterExitHook();
          }
          void Promise.resolve(handle.close()).catch(() => undefined);
        }
      });
      this.entry = entry;
      this.registerExitHook();
      this.touchIdleTimer(entry);
      return { entry, reused: false };
    })().finally(() => {
      if (this.bootInFlight === boot) {
        this.bootInFlight = null;
        this.bootKey = null;
      }
      if (this.bootController === controller) {
        this.bootController = null;
      }
      if (!this.entry && !this.bootingClose) {
        this.unregisterExitHook();
      }
    });
    this.bootKey = key;
    this.bootInFlight = boot;
    return boot;
  }

  private async bootDefaultServer(
    agyPath: string,
    _proxyKey: string,
    signal: AbortSignal,
  ): Promise<WarmServerHandle> {
    const dir = await mkdtemp(join(tmpdir(), "yep-agy-ls-"));
    const logPath = join(dir, "acp.log");
    const token = randomBytes(24).toString("hex");
    const client = new ACPClient();
    const deadline = Date.now() + LS_BOOT_TIMEOUT_MS;
    let rpcFailure: Error | null = null;
    let cleanedUp = false;
    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      client.close();
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    };
    const onAbort = () => {
      client.close();
    };
    if (signal.aborted) {
      await cleanup();
      throw new Error("Antigravity Language Server boot was aborted");
    }
    signal.addEventListener("abort", onAbort, { once: true });
    this.bootingClose = cleanup;
    this.registerExitHook();

    const bootTimer = setTimeout(() => client.close(), LS_BOOT_TIMEOUT_MS);
    bootTimer.unref?.();

    try {
      const env = {
        ...(await agySpawnEnv(agyPath)),
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        ANTIGRAVITY_SERVER_CSRF_TOKEN: token,
      };
      await client.connect({
        command: agyPath,
        args: ["acp", "--log-file", logPath],
        cwd: tmpdir(),
        env,
      });
      await client.initialize({
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
      });
      const listed = client.listSessions();
      listed.catch((error: unknown) => {
        rpcFailure =
          error instanceof Error
            ? error
            : new Error(String(error ?? "unknown"));
      });
      const port = await waitForAgyLanguageServerPort(
        logPath,
        deadline,
        signal,
        () => rpcFailure,
        "agy did not report its language server port",
      );
      await listed;
      return {
        server: { port, token },
        isAlive: () => client.isAlive(),
        close: cleanup,
        onExit: (cb) => client.setExitCallback(cb),
      };
    } catch (error) {
      await cleanup();
      throw error;
    } finally {
      clearTimeout(bootTimer);
      signal.removeEventListener("abort", onAbort);
      if (this.bootingClose === cleanup) {
        this.bootingClose = null;
      }
    }
  }

  private touchIdleTimer(entry: WarmServerEntry): void {
    this.clearIdleTimer(entry);
    entry.idleTimer = setTimeout(() => {
      if (this.entry === entry) {
        void this.evict(entry.server);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: WarmServerEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private registerExitHook(): void {
    if (this.exitHookRegistered) return;
    this.exitHookRegistered = true;
    process.once("exit", this.onProcessExit);
  }

  private unregisterExitHook(): void {
    if (!this.exitHookRegistered) return;
    this.exitHookRegistered = false;
    process.off("exit", this.onProcessExit);
  }

  private async disposeEntry(entry: WarmServerEntry): Promise<void> {
    this.clearIdleTimer(entry);
    await Promise.resolve(entry.handle.close()).catch(() => undefined);
  }

  /** Close the warm process (if any) and abort/invalidate any in-flight boot. */
  async close(): Promise<void> {
    this.generation++;
    this.bootInFlight = null;
    this.bootKey = null;
    const controller = this.bootController;
    this.bootController = null;
    controller?.abort();
    const bootingClose = this.bootingClose;
    this.bootingClose = null;
    const entry = this.entry;
    this.entry = null;
    this.unregisterExitHook();
    if (bootingClose) {
      await Promise.resolve(bootingClose()).catch(() => undefined);
    }
    if (entry) {
      await this.disposeEntry(entry);
    }
  }
}

let sharedPool: AgyLanguageServerPool | null = null;

export function getAgyLanguageServerPool(): AgyLanguageServerPool {
  sharedPool ??= new AgyLanguageServerPool();
  return sharedPool;
}

export async function closeAgyLanguageServerPool(): Promise<void> {
  if (!sharedPool) return;
  await sharedPool.close();
}
