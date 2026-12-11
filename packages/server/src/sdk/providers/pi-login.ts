/**
 * Yep-driven sign-in for Pi's Google AI Ultra plan.
 *
 * `pi auth login google-ai-ultra` needs a terminal: it prints a Google OAuth
 * URL, listens on 127.0.0.1 for the browser callback, and also accepts the
 * final callback URL on stdin. Yep never reads the saved credential. The
 * child is official `pi`, so the OAuth client stays the one Google approved
 * for Pi, and the credential lands in `~/.pi/agent/auth.json`.
 */

import { type ChildProcess, spawn } from "node:child_process";
import { PI_GOOGLE_AI_ULTRA_PROVIDER_ID } from "@yep-anywhere/shared";
import type { PiGoogleUltraLoginState } from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";
import { findPiCliPath } from "../cli-detection.js";
import { googleSplitProxyEnv } from "./agy-network.js";
import { piProvider } from "./pi.js";
import {
  invalidateGoogleAiUltraCache,
  loadGoogleAiUltraCatalog,
  normalizePiGoogleUltraCallback,
  parsePiGoogleUltraLoginUrl,
} from "./pi-google-ultra.js";

const URL_TIMEOUT_MS = 30_000;
const CODE_TIMEOUT_MS = 15 * 60_000;
const EXCHANGE_TIMEOUT_MS = 60_000;
const LOGOUT_TIMEOUT_MS = 30_000;
const OUTPUT_TAIL = 8_000;

const log = getLogger();

/**
 * `script` cannot allocate a pty unless its own stdin is already a tty.
 * This bridge gives Pi a real pty and forwards the pipes Yep holds.
 * SIGTERM kills the pty child, which `pty.fork` places in its own session.
 */
const PTY_BRIDGE = String.raw`
import os, pty, select, signal, sys
cmd = sys.argv[1:]
if not cmd:
    raise SystemExit(2)
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
def stop(signum, _frame):
    try:
        os.kill(pid, signal.SIGTERM)
    except OSError:
        pass
    raise SystemExit(128 + signum)
signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
stdin_fd = sys.stdin.fileno()
stdout = sys.stdout.buffer
watch_stdin = True
while True:
    reads = [fd]
    if watch_stdin:
        reads.append(stdin_fd)
    try:
        ready, _, _ = select.select(reads, [], [], 0.5)
    except InterruptedError:
        continue
    if fd in ready:
        try:
            data = os.read(fd, 8192)
        except OSError:
            data = b""
        if data:
            stdout.write(data)
            stdout.flush()
        else:
            break
    if watch_stdin and stdin_fd in ready:
        data = os.read(stdin_fd, 8192)
        if not data:
            watch_stdin = False
        else:
            try:
                os.write(fd, data)
            except OSError:
                break
    wpid, status = os.waitpid(pid, os.WNOHANG)
    if wpid != 0:
        raise SystemExit(os.waitstatus_to_exitcode(status))
os.waitpid(pid, 0)
`;

export async function spawnPiGoogleUltraLogin(
  piPath: string,
): Promise<ChildProcess> {
  return spawn(
    "python3",
    [
      "-c",
      PTY_BRIDGE,
      piPath,
      "auth",
      "login",
      PI_GOOGLE_AI_ULTRA_PROVIDER_ID,
      "--no-browser",
    ],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: await loginEnv(),
    },
  );
}

async function loginEnv(): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PI_SKIP_VERSION_CHECK: "1",
    ...(await googleSplitProxyEnv()),
  };
  // Always store the credential where a terminal `pi` on this host reads it.
  delete env.PI_CODING_AGENT_DIR;
  return env;
}

function loginErrorText(output: string): string {
  const lines = output
    .replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line && !line.includes("accounts.google.com"));
  const reported =
    lines.find((line) => /fail|error|cancel/i.test(line)) ?? lines.at(-1);
  return (reported ?? "Sign-in failed").slice(0, 500);
}

interface ActiveLogin {
  state: PiGoogleUltraLoginState;
  child: ChildProcess;
  output: string;
  timer: ReturnType<typeof setTimeout>;
}

export class PiGoogleUltraLoginService {
  private active: ActiveLogin | null = null;
  private finished: PiGoogleUltraLoginState | null = null;

  constructor(
    private readonly resolvePiPath: () => Promise<string | null> = () =>
      findPiCliPath(),
    private readonly spawnLogin: (
      piPath: string,
    ) => ChildProcess | Promise<ChildProcess> = spawnPiGoogleUltraLogin,
    private readonly onSignedIn: () => void = () => {
      invalidateGoogleAiUltraCache();
      piProvider.invalidateModelCatalog();
    },
  ) {}

  getLoginState(): PiGoogleUltraLoginState | null {
    return this.active ? { ...this.active.state } : this.finished;
  }

  async getAccount(options: { fresh?: boolean } = {}): Promise<{
    installed: boolean;
    authenticated: boolean;
    piPath: string | null;
    login: PiGoogleUltraLoginState | null;
  }> {
    const piPath = await this.resolvePiPath();
    if (!piPath) {
      return {
        installed: false,
        authenticated: false,
        piPath: null,
        login: this.getLoginState(),
      };
    }
    if (options.fresh) this.onSignedIn();
    const catalog = await loadGoogleAiUltraCatalog(piPath, {
      fresh: options.fresh,
    });
    return {
      installed: true,
      authenticated: catalog.authenticated,
      piPath,
      login: this.getLoginState(),
    };
  }

  async startLogin(): Promise<PiGoogleUltraLoginState> {
    this.cancelLogin();
    const piPath = await this.resolvePiPath();
    if (!piPath) throw new Error("Pi CLI is not installed");

    const child = await this.spawnLogin(piPath);
    const login: ActiveLogin = {
      state: {
        status: "pending",
        authUrl: null,
        error: null,
        startedAt: new Date().toISOString(),
      },
      child,
      output: "",
      timer: setTimeout(() => {
        this.finish(login, "failed", "Sign-in timed out");
      }, CODE_TIMEOUT_MS),
    };
    login.timer.unref?.();
    this.active = login;
    this.finished = null;

    const url = new Promise<string>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("pi did not print a sign-in link"));
      }, URL_TIMEOUT_MS);
      timeout.unref?.();
      const settle = () => {
        const found = parsePiGoogleUltraLoginUrl(login.output);
        if (found) {
          clearTimeout(timeout);
          resolve(found);
        }
      };
      const take = (chunk: Buffer) => {
        login.output = (login.output + chunk.toString("utf8")).slice(
          -OUTPUT_TAIL,
        );
        settle();
      };
      child.stdout?.on("data", take);
      child.stderr?.on("data", take);
      child.once("error", (error) => {
        clearTimeout(timeout);
        reject(error);
      });
      child.once("exit", () => {
        clearTimeout(timeout);
        reject(new Error(loginErrorText(login.output)));
      });
    });
    child.stdin?.on("error", () => {
      // EPIPE when pi exits first; its exit is reported separately.
    });
    child.once("exit", (code) => {
      void this.onExit(login, code);
    });

    try {
      login.state.authUrl = await url;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.finish(login, "failed", message);
      throw new Error(message);
    }
    log.info(
      { event: "pi_google_ultra_login_started" },
      "Pi Google AI Ultra sign-in started",
    );
    return { ...login.state };
  }

  async submitCallback(raw: unknown): Promise<PiGoogleUltraLoginState> {
    const login = this.active;
    if (!login || login.state.status !== "pending") {
      throw new Error("No Pi Google sign-in is waiting for a callback");
    }
    const callback = normalizePiGoogleUltraCallback(raw);
    if (!callback) {
      throw new Error("Paste the final callback URL from the browser");
    }
    login.state.status = "submitting";
    clearTimeout(login.timer);
    login.timer = setTimeout(() => {
      this.finish(login, "failed", "pi did not finish the sign-in in time");
    }, EXCHANGE_TIMEOUT_MS);
    login.timer.unref?.();
    const done = new Promise<void>((resolve) => {
      if (login.child.exitCode !== null) resolve();
      else login.child.once("exit", () => resolve());
    });
    login.child.stdin?.write(`${callback}\n`);
    await done;
    for (let i = 0; i < 40 && this.active === login; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    return this.getLoginState() ?? { ...login.state };
  }

  cancelLogin(): void {
    const login = this.active;
    if (!login) return;
    this.finish(login, "canceled", null);
  }

  async logout(): Promise<void> {
    this.cancelLogin();
    const piPath = await this.resolvePiPath();
    if (!piPath) throw new Error("Pi CLI is not installed");
    const env = await loginEnv();
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(
        piPath,
        ["auth", "logout", PI_GOOGLE_AI_ULTRA_PROVIDER_ID],
        { stdio: ["ignore", "pipe", "pipe"], env },
      );
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("pi auth logout timed out"));
      }, LOGOUT_TIMEOUT_MS);
      timer.unref?.();
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr = (stderr + chunk.toString("utf8")).slice(-500);
      });
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (exitCode) => {
        clearTimeout(timer);
        if (exitCode !== 0) {
          reject(new Error(loginErrorText(stderr) || "pi auth logout failed"));
          return;
        }
        resolve(exitCode);
      });
    });
    if (code !== 0) throw new Error("pi auth logout failed");
    this.onSignedIn();
    log.info({ event: "pi_google_ultra_logout" }, "Pi Google AI Ultra signed out");
  }

  private async onExit(login: ActiveLogin, code: number | null): Promise<void> {
    if (this.active !== login) return;
    if (code !== 0) {
      this.finish(
        login,
        "failed",
        login.state.status === "pending"
          ? `pi exited before sign-in finished: ${loginErrorText(login.output)}`
          : loginErrorText(login.output),
      );
      return;
    }
    this.onSignedIn();
    const piPath = await this.resolvePiPath();
    const authenticated = piPath
      ? (await loadGoogleAiUltraCatalog(piPath, { fresh: true })).authenticated
      : false;
    if (this.active !== login) return;
    this.finish(
      login,
      authenticated ? "completed" : "failed",
      authenticated
        ? null
        : "pi reported success but Google AI Ultra is still signed out",
    );
  }

  private finish(
    login: ActiveLogin,
    status: Exclude<PiGoogleUltraLoginStatus, "pending" | "submitting">,
    error: string | null,
  ): void {
    if (this.active !== login) return;
    clearTimeout(login.timer);
    this.active = null;
    if (login.child.exitCode === null && !login.child.killed) {
      login.child.kill("SIGTERM");
    }
    login.state = { ...login.state, status, error, authUrl: null };
    this.finished = { ...login.state };
    log.info(
      {
        event: "pi_google_ultra_login_finished",
        status,
        ...(error ? { error } : {}),
      },
      "Pi Google AI Ultra sign-in finished",
    );
  }
}

type PiGoogleUltraLoginStatus = PiGoogleUltraLoginState["status"];

let shared: PiGoogleUltraLoginService | null = null;

export function getPiGoogleUltraLoginService(): PiGoogleUltraLoginService {
  if (!shared) shared = new PiGoogleUltraLoginService();
  return shared;
}
