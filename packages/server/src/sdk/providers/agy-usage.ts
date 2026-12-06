/**
 * Antigravity CLI quota, read from agy's embedded Language Server RPCs:
 *
 *   LanguageServerService/RetrieveUserQuotaSummary
 *   LanguageServerService/GetUserStatus
 *
 * Keeping one idle-evicting warm `agy acp` process lets quota checks and
 * refreshes finish in ~30–450 ms (matching `/usage` inside the interactive
 * CLI) instead of cold-booting two 260 MB `agy -p` processes (~7–12 s).
 * Booting with `initialize` + read-only `session/list` spends no quota and
 * creates no conversation on disk.
 *
 * If the embedded Language Server RPC is unavailable or returns an unexpected
 * shape (for example after an upstream protocol change), reading falls back
 * transparently to agy's read-only print-mode commands:
 *
 *   agy -p /usage --output-format json
 *   agy -p /credits --output-format json
 *
 * The print-mode argv must stay exact: adding `--disable-slash-commands`
 * would turn `/usage` into a real, billed prompt, so the parser refuses any
 * answer that ran a turn or names another command.
 *
 * Only a successful answer is cached; concurrent reads share one read.
 */

import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import type {
  AgyCredits,
  AgyUsageBucket,
  AgyUsageGroup,
  AgyUsageResponse,
} from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";
import { type AgyLanguageServer, callAgyLanguageServer } from "./agy-fork.js";
import {
  type AgyLanguageServerPool,
  getAgyLanguageServerPool,
  isAgyLocalConnectionError,
} from "./agy-ls-pool.js";
import { getAgyUpstreamFailure } from "./agy-network.js";
import { agyProxyUnavailableMessage, agySpawnEnv, findAgyPath } from "./agy.js";

const execFileAsync = promisify(execFile);
const log = getLogger();

const CACHE_TTL_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 60_000;
const LS_RPC_TIMEOUT_MS = 20_000;
const SIGNED_OUT =
  /please sign in|not logged in|not signed in|authentication required/i;
const NO_QUOTA = /no quota summary|quota.*unavailable|not eligible/i;
const MODELS_PREFIX = /^models within this group:\s*/i;

const TRANSIENT_NETWORK_ERRORS = [
  /bad gateway/i,
  /\b502\b/,
  /upstream proxy (closed|timed out|failed)/i,
  /connection reset/i,
  /socket hang up/i,
  /econnreset/i,
  /etimedout/i,
  /unexpected eof/i,
];

export function isTransientAgyNetworkError(error: unknown): boolean {
  const failed = asRecord(error);
  const text = `${error instanceof Error ? error.message : ""} ${
    typeof failed?.stdout === "string" ? failed.stdout : ""
  } ${typeof failed?.stderr === "string" ? failed.stderr : ""}`;
  return TRANSIENT_NETWORK_ERRORS.some((pattern) => pattern.test(text));
}

export function humanizeAgyErrorMessage(raw: string): string {
  if (/bad gateway|\b502\b/i.test(raw)) {
    return "Google proxy returned Bad Gateway (502). Please check network proxy.";
  }
  if (/eligibility check failed/i.test(raw)) {
    return "Google eligibility check failed. Please check network proxy or sign in again.";
  }
  if (/upstream proxy (closed|timed out|failed)/i.test(raw)) {
    return "Google upstream proxy connection failed. Please check proxy settings.";
  }
  if (/timed out|timeout|did not answer/i.test(raw)) {
    return "Command timed out while waiting for Google response.";
  }
  const cleaned = raw
    .replace(/^Command failed:.*?\/agy\s+[^\n:]*(:\s*error:\s*|:\s*)/i, "")
    .replace(/^error:\s*/i, "")
    .trim();
  return cleaned.slice(0, 300) || raw.slice(0, 300);
}

export interface AgyCommandOutput {
  stdout: string;
  stderr: string;
}

/** Runs `agy -p <command> --output-format json`; rejects like execFile. */
export type AgyCommandRunner = (
  agyPath: string,
  command: "/usage" | "/credits",
) => Promise<AgyCommandOutput>;

const defaultRunner: AgyCommandRunner = async (agyPath, command) => {
  const { stdout, stderr } = await execFileAsync(
    agyPath,
    ["-p", command, "--output-format", "json"],
    {
      // No workspace: the answer must not depend on (or touch) a project.
      cwd: tmpdir(),
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf-8",
      env: {
        ...process.env,
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
        ...(await agySpawnEnv(agyPath)),
      },
    },
  );
  return { stdout, stderr };
};

type ParsedCommand =
  | { ok: true; data: Record<string, unknown> }
  | {
      ok: false;
      state: "signed-out" | "unavailable" | "error";
      message: string;
    };

/**
 * Validates one print-mode answer for a read-only command. Exported because
 * it is the whole contract with the closed-source binary.
 */
export function parseAgyCommandOutput(
  output: AgyCommandOutput,
  expected: readonly string[],
): ParsedCommand {
  if (SIGNED_OUT.test(`${output.stdout}\n${output.stderr}`)) {
    return { ok: false, state: "signed-out", message: "Not signed in" };
  }
  const json = asRecord(parseJsonObject(output.stdout));
  if (!json) {
    return {
      ok: false,
      state: "error",
      message: "agy did not answer with JSON",
    };
  }
  if (json.status === "ERROR") {
    return {
      ok: false,
      state: "unavailable",
      message:
        asText(json.error) ??
        asText(asRecord(json.error)?.message) ??
        asText(json.response) ??
        "agy reported an error",
    };
  }
  if (json.status !== "SUCCESS") {
    return {
      ok: false,
      state: "error",
      message: `agy answered with status ${JSON.stringify(json.status)}`,
    };
  }
  // Guard against a slash command that became a real (billed) agent turn.
  if (json.num_turns !== 0) {
    return {
      ok: false,
      state: "error",
      message: `agy ran ${JSON.stringify(json.num_turns)} turns for a read-only command`,
    };
  }
  const command = asRecord(json.command);
  const name = asText(command?.name)?.toLowerCase();
  if (!name || !expected.includes(name)) {
    return {
      ok: false,
      state: "error",
      message: `agy answered with command ${JSON.stringify(command?.name)}`,
    };
  }
  const data = asRecord(command?.data);
  if (!data) {
    return { ok: false, state: "error", message: "agy answered without data" };
  }
  return { ok: true, data };
}

function parseModelsFromDescription(description: string | null): string[] {
  if (!description || !MODELS_PREFIX.test(description)) return [];
  return description
    .replace(MODELS_PREFIX, "")
    .replace(/\.$/, "")
    .split(",")
    .map((model) => model.trim())
    .filter(Boolean);
}

/**
 * Normalize a bucket reset timestamp.
 *
 * Drops:
 * - Missing or unparseable timestamps
 * - Non-positive Unix epoch timestamps (agy print-mode serializes an unset
 *   protobuf Timestamp for an unused bucket as `"1970-01-01T00:00:00Z"`)
 * - Placeholder reset times on unused (100% remaining) buckets: Google
 *   returns a drifting `now + window` timestamp for unused Gemini buckets
 *   until the first request actually starts the window.
 */
export function normalizeAgyResetTime(
  raw: unknown,
  remainingFraction: number,
): string | null {
  if (remainingFraction >= 1) return null;
  const text = asText(raw);
  if (!text) return null;
  const ms = Date.parse(text);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return text;
}

/** Groups from `/usage` `command.data.groups`; null when the shape is unknown. */
export function parseAgyUsageGroups(
  data: Record<string, unknown>,
): AgyUsageGroup[] | null {
  if (!Array.isArray(data.groups)) return null;
  const groups: AgyUsageGroup[] = [];
  for (const value of data.groups) {
    const record = asRecord(value);
    if (!record) continue;
    const buckets = (Array.isArray(record.buckets) ? record.buckets : [])
      .map(parseBucket)
      .filter((bucket): bucket is AgyUsageBucket => bucket !== null);
    groups.push({
      name: asText(record.name) ?? "",
      models: parseModelsFromDescription(asText(record.description)),
      buckets,
    });
  }
  return groups;
}

export function parseAgyCredits(
  data: Record<string, unknown>,
): AgyCredits | null {
  const remaining = data.remaining_credits;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
    return null;
  }
  const upgrade = asText(data.upgrade_uri);
  return {
    remaining,
    upgradeUrl: upgrade && /^https:\/\//i.test(upgrade) ? upgrade : null,
  };
}

/**
 * Parse `LanguageServerService/RetrieveUserQuotaSummary` Connect JSON.
 * Returns null when the response does not contain a `groups` array.
 */
export function parseAgyLanguageServerQuotaSummary(
  body: unknown,
): AgyUsageGroup[] | null {
  const root = asRecord(body);
  const payload = asRecord(root?.response) ?? root;
  if (!payload || !Array.isArray(payload.groups)) return null;
  const groups: AgyUsageGroup[] = [];
  for (const value of payload.groups) {
    const record = asRecord(value);
    if (!record) continue;
    const buckets = (Array.isArray(record.buckets) ? record.buckets : [])
      .map(parseLanguageServerBucket)
      .filter((bucket): bucket is AgyUsageBucket => bucket !== null);
    groups.push({
      name: asText(record.displayName) ?? asText(record.name) ?? "",
      models: parseModelsFromDescription(asText(record.description)),
      buckets,
    });
  }
  return groups;
}

/**
 * Parse Google One AI credits from `LanguageServerService/GetUserStatus`.
 * Returns null when the account has no Google One AI credit entry.
 */
export function parseAgyLanguageServerCredits(
  body: unknown,
): AgyCredits | null {
  const root = asRecord(body);
  const userStatus = asRecord(root?.userStatus ?? root?.user_status);
  const userTier = asRecord(userStatus?.userTier ?? userStatus?.user_tier);
  if (!userTier) return null;
  const rawCredits = userTier.availableCredits ?? userTier.available_credits;
  if (!Array.isArray(rawCredits)) return null;
  const g1 = rawCredits
    .map(asRecord)
    .find(
      (entry) =>
        entry !== null &&
        (entry.creditType === "GOOGLE_ONE_AI" ||
          entry.credit_type === "GOOGLE_ONE_AI"),
    );
  if (!g1) return null;
  // Proto3 JSON omits int64 zero values and encodes non-zero int64 as strings.
  const rawAmount = g1.creditAmount ?? g1.credit_amount;
  const remaining =
    rawAmount === undefined
      ? 0
      : typeof rawAmount === "number"
        ? rawAmount
        : typeof rawAmount === "string" && rawAmount.trim() !== ""
          ? Number(rawAmount)
          : Number.NaN;
  if (!Number.isFinite(remaining)) return null;
  const upgrade = asText(
    userTier.upgradeSubscriptionUri ?? userTier.upgrade_subscription_uri,
  );
  return {
    remaining,
    upgradeUrl: upgrade && /^https:\/\//i.test(upgrade) ? upgrade : null,
  };
}

function parseBucket(value: unknown): AgyUsageBucket | null {
  const record = asRecord(value);
  if (!record) return null;
  const fraction = record.remaining_fraction;
  // A bucket without a finite share is dropped rather than shown as 0%.
  if (typeof fraction !== "number" || !Number.isFinite(fraction)) return null;
  const name = asText(record.name);
  const id = asText(record.id) ?? name;
  if (!id) return null;
  const remainingFraction = Math.min(1, Math.max(0, fraction));
  return {
    id,
    name: name ?? id,
    window: asText(record.window) ?? "",
    remainingFraction,
    resetTime: normalizeAgyResetTime(record.reset_time, remainingFraction),
  };
}

function parseLanguageServerBucket(value: unknown): AgyUsageBucket | null {
  const record = asRecord(value);
  if (!record) return null;
  const name = asText(record.displayName) ?? asText(record.name);
  const id = asText(record.bucketId) ?? asText(record.id) ?? name;
  if (!id) return null;
  const window = asText(record.window) ?? "";
  const rawReset = record.resetTime ?? record.reset_time;
  const rawFraction = record.remainingFraction ?? record.remaining_fraction;
  // Proto3 JSON omits float32 `0` (100% used / exhausted). Treat an omitted
  // fraction as 0 when the bucket still carries window or resetTime metadata.
  let fraction: number;
  if (rawFraction === undefined) {
    if (!window && !asText(rawReset)) return null;
    fraction = 0;
  } else if (typeof rawFraction === "number" && Number.isFinite(rawFraction)) {
    fraction = rawFraction;
  } else {
    return null;
  }
  const remainingFraction = Math.min(1, Math.max(0, fraction));
  return {
    id,
    name: name ?? id,
    window,
    remainingFraction,
    resetTime: normalizeAgyResetTime(rawReset, remainingFraction),
  };
}

export type AgyLanguageServerReadOutcome =
  | { kind: "result"; response: AgyUsageResponse }
  | { kind: "fallback"; reason: string };

export type AgyLanguageServerUsageReader = (
  agyPath: string,
  options: { fresh: boolean; now: () => number },
) => Promise<AgyLanguageServerReadOutcome>;

async function queryLanguageServerUsage(
  server: AgyLanguageServer,
  forceRefresh: boolean,
): Promise<{ quotaBody: unknown; statusBody: unknown | null }> {
  const signal = AbortSignal.timeout(LS_RPC_TIMEOUT_MS);
  const [quotaBody, statusBody] = await Promise.all([
    callAgyLanguageServer(
      server,
      "RetrieveUserQuotaSummary",
      forceRefresh ? { forceRefresh: true } : {},
      signal,
    ),
    callAgyLanguageServer(server, "GetUserStatus", {}, signal).catch(
      () => null,
    ),
  ]);
  return { quotaBody, statusBody };
}

function createPooledLanguageServerReader(
  pool: AgyLanguageServerPool,
): AgyLanguageServerUsageReader {
  return async (agyPath, options): Promise<AgyLanguageServerReadOutcome> => {
    let attempt = 0;
    while (attempt < 2) {
      attempt++;
      let lease: Awaited<ReturnType<AgyLanguageServerPool["acquire"]>>;
      try {
        lease = await pool.acquire(agyPath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (SIGNED_OUT.test(message)) {
          const upstreamFailure = getAgyUpstreamFailure();
          if (upstreamFailure) {
            return {
              kind: "result",
              response: failure(
                "error",
                agyProxyUnavailableMessage(upstreamFailure),
              ),
            };
          }
          return {
            kind: "result",
            response: failure("signed-out", "Not signed in"),
          };
        }
        return { kind: "fallback", reason: message };
      }

      try {
        // Fresh reads and warm reuses ask the Language Server to refresh from
        // Google (~450 ms); right after a cold boot, `session/list` just
        // warmed the quota summary so the default call returns in ~25 ms.
        const forceRefresh = options.fresh || lease.reused;
        const { quotaBody, statusBody } = await queryLanguageServerUsage(
          lease.server,
          forceRefresh,
        );
        pool.touch();
        const groups = parseAgyLanguageServerQuotaSummary(quotaBody);
        if (!groups) {
          return {
            kind: "fallback",
            reason: "RetrieveUserQuotaSummary returned unexpected shape",
          };
        }
        const credits = statusBody
          ? parseAgyLanguageServerCredits(statusBody)
          : null;
        return {
          kind: "result",
          response: {
            state: "ok",
            groups,
            credits,
            message: null,
            fetchedAt: new Date(options.now()).toISOString(),
          },
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (SIGNED_OUT.test(message)) {
          await pool.evict(lease.server);
          const upstreamFailure = getAgyUpstreamFailure();
          if (upstreamFailure) {
            return {
              kind: "result",
              response: failure(
                "error",
                agyProxyUnavailableMessage(upstreamFailure),
              ),
            };
          }
          return {
            kind: "result",
            response: failure("signed-out", "Not signed in"),
          };
        }
        if (NO_QUOTA.test(message)) {
          return {
            kind: "result",
            response: failure("unavailable", humanizeAgyErrorMessage(message)),
          };
        }
        // If a warm process died mid-flight or refused loopback connection,
        // evict only that instance and retry once with a fresh boot.
        if (
          attempt === 1 &&
          lease.reused &&
          (!lease.isAlive() || isAgyLocalConnectionError(error))
        ) {
          await pool.evict(lease.server);
          continue;
        }
        // Retry once on transient upstream proxy/network errors without reboot.
        if (attempt === 1 && isTransientAgyNetworkError(error)) {
          log.debug(
            { event: "agy_usage_ls_transient_retry" },
            "Retrying transient failure in Antigravity Language Server quota RPC",
          );
          await new Promise((resolve) => setTimeout(resolve, 800));
          continue;
        }
        const status = asRecord(error)?.status;
        if (status === 404 || /unimplemented/i.test(message)) {
          return { kind: "fallback", reason: message };
        }
        if (
          isTransientAgyNetworkError(error) ||
          /timed out|aborted/i.test(message)
        ) {
          return {
            kind: "result",
            response: failure("error", humanizeAgyErrorMessage(message)),
          };
        }
        return { kind: "fallback", reason: message };
      }
    }
    return { kind: "fallback", reason: "exhausted Language Server retries" };
  };
}

export interface AgyUsageServiceOptions {
  /** Fast embedded Language Server reader; null disables it and uses `run`. */
  readViaLanguageServer?: AgyLanguageServerUsageReader | null;
  /** Optional cleanup called by `invalidate()` (e.g. close warm LS process). */
  closeLanguageServer?: () => Promise<void> | void;
}

export class AgyUsageService {
  private cache: { at: number; value: AgyUsageResponse } | null = null;
  private inFlight: Promise<AgyUsageResponse> | null = null;
  private generation = 0;
  private readonly lsReader: AgyLanguageServerUsageReader | null;
  private readonly closeLs: (() => Promise<void> | void) | null;

  constructor(
    private readonly resolveAgyPath: () => Promise<string | null> = () =>
      findAgyPath(),
    private readonly run: AgyCommandRunner = defaultRunner,
    private readonly now: () => number = Date.now,
    options?: AgyUsageServiceOptions,
  ) {
    if (options && "readViaLanguageServer" in options) {
      this.lsReader = options.readViaLanguageServer ?? null;
      this.closeLs = options.closeLanguageServer ?? null;
    } else if (run === defaultRunner) {
      const pool = getAgyLanguageServerPool();
      this.lsReader = createPooledLanguageServerReader(pool);
      this.closeLs = () => pool.close();
    } else {
      // Custom command runner injected (typically in unit tests): exercise it
      // directly unless a Language Server reader was also supplied.
      this.lsReader = null;
      this.closeLs = null;
    }
  }

  /** Drop cached quota and close any warm Language Server process (sign-in/out). */
  async invalidate(): Promise<void> {
    this.generation++;
    this.cache = null;
    this.inFlight = null;
    await this.closeLs?.();
  }

  async getUsage(options: { fresh?: boolean } = {}): Promise<AgyUsageResponse> {
    const cached = this.cache;
    if (!options.fresh && cached && this.now() - cached.at < CACHE_TTL_MS) {
      return cached.value;
    }
    if (this.inFlight) return this.inFlight;
    const gen = this.generation;
    const read = this.read(Boolean(options.fresh))
      .then((value) => {
        if (gen !== this.generation) {
          return value;
        }
        if (value.state === "ok") {
          this.cache = { at: this.now(), value };
          return value;
        }
        // When a fresh refresh fails with network/proxy issues, fall back to
        // previously cached quota rather than presenting an empty/broken card.
        if (
          (value.state === "error" || value.state === "unavailable") &&
          this.cache?.value &&
          this.cache.value.state === "ok"
        ) {
          log.warn(
            { event: "agy_usage_stale_fallback", error: value.message },
            "Returning cached Antigravity quota after fresh read failure",
          );
          return {
            ...this.cache.value,
            stale: true,
            message: value.message,
          };
        }
        return value;
      })
      .finally(() => {
        if (this.inFlight === read) this.inFlight = null;
      });
    this.inFlight = read;
    return read;
  }

  private async read(fresh: boolean): Promise<AgyUsageResponse> {
    const agyPath = await this.resolveAgyPath();
    if (!agyPath) return failure("not-installed", null);

    if (this.lsReader) {
      try {
        const outcome = await this.lsReader(agyPath, {
          fresh,
          now: this.now,
        });
        if (outcome.kind === "result") {
          const response = outcome.response;
          if (
            response.state === "ok" &&
            !response.credits &&
            this.cache?.value?.credits
          ) {
            return { ...response, credits: this.cache.value.credits };
          }
          return response;
        }
        log.debug(
          { event: "agy_usage_ls_fallback", reason: outcome.reason },
          "Falling back to agy print-mode quota commands",
        );
      } catch (error) {
        log.debug(
          {
            event: "agy_usage_ls_fallback",
            reason: error instanceof Error ? error.message : String(error),
          },
          "Falling back to agy print-mode quota commands after error",
        );
      }
    }

    return this.readViaPrintCommands(agyPath);
  }

  private async readViaPrintCommands(
    agyPath: string,
  ): Promise<AgyUsageResponse> {
    const [usage, credits] = await Promise.all([
      this.command(agyPath, "/usage", ["usage", "quota"]),
      this.command(agyPath, "/credits", ["credits"]),
    ]);
    if (!usage.ok) {
      log.debug(
        {
          event: "agy_usage_failed",
          state: usage.state,
          message: usage.message,
        },
        "Antigravity usage read failed",
      );
      return failure(usage.state, usage.message);
    }
    const groups = parseAgyUsageGroups(usage.data);
    if (!groups) {
      return failure("error", "agy answered /usage without any groups");
    }
    let creditsData = credits.ok ? parseAgyCredits(credits.data) : null;
    if (!creditsData && this.cache?.value?.credits) {
      creditsData = this.cache.value.credits;
    }
    return {
      state: "ok",
      groups,
      credits: creditsData,
      message: null,
      fetchedAt: new Date(this.now()).toISOString(),
    };
  }

  private async runWithRetry(
    agyPath: string,
    command: "/usage" | "/credits",
  ): Promise<AgyCommandOutput> {
    try {
      return await this.run(agyPath, command);
    } catch (firstError) {
      if (!isTransientAgyNetworkError(firstError)) {
        throw firstError;
      }
      log.debug(
        { event: "agy_usage_transient_retry", command },
        "Retrying transient failure in Antigravity command",
      );
      await new Promise((resolve) => setTimeout(resolve, 800));
      return await this.run(agyPath, command);
    }
  }

  private async command(
    agyPath: string,
    command: "/usage" | "/credits",
    expected: readonly string[],
  ): Promise<ParsedCommand> {
    try {
      return parseAgyCommandOutput(
        await this.runWithRetry(agyPath, command),
        expected,
      );
    } catch (error) {
      // A failed process still carries what it printed; a signed-out agy
      // may report the reason on the way out.
      const failed = asRecord(error);
      const printed = {
        stdout: typeof failed?.stdout === "string" ? failed.stdout : "",
        stderr: typeof failed?.stderr === "string" ? failed.stderr : "",
      };
      if (SIGNED_OUT.test(`${printed.stdout}\n${printed.stderr}`)) {
        return { ok: false, state: "signed-out", message: "Not signed in" };
      }
      const rawMessage =
        failed?.killed === true
          ? `agy did not answer ${command} within ${COMMAND_TIMEOUT_MS / 1000}s`
          : error instanceof Error
            ? error.message
            : String(error);
      return {
        ok: false,
        state: "error",
        message: humanizeAgyErrorMessage(rawMessage),
      };
    }
  }
}

function failure(
  state: Exclude<AgyUsageResponse["state"], "ok">,
  message: string | null,
): AgyUsageResponse {
  return { state, groups: [], credits: null, message, fetchedAt: null };
}

/** The whole stdout, or its first JSON-object line behind any banner. */
function parseJsonObject(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Fall through to line scanning.
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      return JSON.parse(trimmed);
    } catch {}
  }
  return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

let shared: AgyUsageService | null = null;

export function getAgyUsageService(): AgyUsageService {
  shared ??= new AgyUsageService();
  return shared;
}
