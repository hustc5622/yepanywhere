/**
 * Official Pi Google AI Ultra plan.
 *
 * Availability comes from `pi auth check` and `pi --list-models`. Yep does not
 * open `~/.pi/agent/auth.json`. Set `YEP_PI_GOOGLE_AI_ULTRA=off` to hide the
 * plan even when Pi is signed in (tests do this).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { googleSplitProxyEnv } from "./agy-network.js";
import {
  PI_GOOGLE_AI_ULTRA_MODEL_PREFIX,
  PI_GOOGLE_AI_ULTRA_PROVIDER_ID,
} from "@yep-anywhere/shared";
import type { ModelInfo } from "@yep-anywhere/shared";

const AUTH_TIMEOUT_MS = 8_000;
const LIST_TIMEOUT_MS = 8_000;
const READY_TTL_MS = 60_000;
const MISS_TTL_MS = 15_000;
const CONTEXT_WINDOW = 1_048_576;
const MAX_OUTPUT_TOKENS = 65_536;

interface KnownUltraModel {
  id: string;
  name: string;
  efforts: string[];
}

/** Metadata for the models Pi 1.9 ships on this plan. Unknown ids still list. */
const KNOWN_ULTRA_MODELS: readonly KnownUltraModel[] = [
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    efforts: ["low", "medium", "high", "xhigh"],
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    efforts: ["low", "medium", "high"],
  },
  {
    id: "gemini-3.5-flash-lite",
    name: "Gemini 3.5 Flash-Lite",
    efforts: ["low", "medium", "high"],
  },
];

export interface GoogleAiUltraCatalog {
  authenticated: boolean;
  models: ModelInfo[];
}

interface CacheEntry extends GoogleAiUltraCatalog {
  at: number;
}

let cache: CacheEntry | null = null;

export function isGoogleAiUltraDisabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return env.YEP_PI_GOOGLE_AI_ULTRA?.trim().toLowerCase() === "off";
}

export function invalidateGoogleAiUltraCache(): void {
  cache = null;
}

/** `pi auth check --json` stdout. Extra log lines around the object are ignored. */
export function parseGoogleAiUltraAuthCheck(stdout: string): boolean {
  const start = stdout.indexOf("{");
  const end = stdout.lastIndexOf("}");
  if (start < 0 || end <= start) return false;
  try {
    const parsed = JSON.parse(stdout.slice(start, end + 1)) as {
      status?: unknown;
      provider?: unknown;
    };
    return (
      parsed.status === "ready" &&
      parsed.provider === PI_GOOGLE_AI_ULTRA_PROVIDER_ID
    );
  } catch {
    return false;
  }
}

/** Model ids from `pi --list-models google-ai-ultra`. */
export function parseGoogleAiUltraModelIds(stdout: string): string[] {
  const ids: string[] = [];
  for (const line of stdout.split(/\r?\n/u)) {
    const parts = line.trim().split(/\s+/u);
    if (parts[0] !== PI_GOOGLE_AI_ULTRA_PROVIDER_ID) continue;
    const id = parts[1];
    if (!id || id === "model") continue;
    ids.push(id);
  }
  return ids;
}

/** First Google OAuth URL in Pi's sign-in banner. Control characters are stripped. */
export function parsePiGoogleUltraLoginUrl(output: string): string | null {
  const cleaned = output
    .replace(/\u001b\[[0-9;]*[A-Za-z]/gu, "")
    .replace(/\r/gu, "");
  const match = /https:\/\/accounts\.google\.com\/\S+/u.exec(cleaned);
  if (!match) return null;
  return match[0].replace(/[)\]>"']+$/u, "");
}

/** One pasted line: the localhost callback URL, or whatever Pi asked for. */
export function normalizePiGoogleUltraCallback(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim();
  if (!code || code.length > 4096 || /[\r\n]/u.test(code)) return null;
  return code;
}

export function googleAiUltraModelInfo(bareModelId: string): ModelInfo {
  const known = KNOWN_ULTRA_MODELS.find((model) => model.id === bareModelId);
  const efforts = known?.efforts ?? ["low", "medium", "high"];
  return {
    id: `${PI_GOOGLE_AI_ULTRA_MODEL_PREFIX}${bareModelId}`,
    name: known?.name ?? bareModelId,
    description: "Google AI Ultra",
    contextWindow: CONTEXT_WINDOW,
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    supportsEffort: true,
    defaultReasoningEffort: "medium",
    supportedReasoningEfforts: efforts.map((reasoningEffort) => ({
      reasoningEffort,
    })),
  };
}

function orderedModelIds(listed: readonly string[]): string[] {
  if (listed.length === 0) return KNOWN_ULTRA_MODELS.map((model) => model.id);
  const knownOrder = KNOWN_ULTRA_MODELS.map((model) => model.id);
  const listedSet = new Set(listed);
  const ordered = knownOrder.filter((id) => listedSet.has(id));
  for (const id of listed) {
    if (!ordered.includes(id)) ordered.push(id);
  }
  return ordered;
}

interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

async function runPi(
  piPath: string,
  args: string[],
  timeoutMs: number,
): Promise<CommandResult> {
  const env = {
    ...process.env,
    PI_SKIP_VERSION_CHECK: "1",
    ...(await googleSplitProxyEnv()),
  };
  return new Promise((resolve) => {
    const child: ChildProcess = spawn(piPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(null);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString("utf8")).slice(-8_000);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-2_000);
    });
    child.once("error", () => finish(null));
    child.once("exit", (code) => finish(code));
  });
}

async function probe(
  piPath: string,
): Promise<GoogleAiUltraCatalog> {
  const auth = await runPi(
    piPath,
    [
      "auth",
      "check",
      "--provider",
      PI_GOOGLE_AI_ULTRA_PROVIDER_ID,
      "--json",
      "--no-refresh",
    ],
    AUTH_TIMEOUT_MS,
  );
  if (!parseGoogleAiUltraAuthCheck(auth.stdout)) {
    return { authenticated: false, models: [] };
  }
  const listed = await runPi(
    piPath,
    ["--list-models", PI_GOOGLE_AI_ULTRA_PROVIDER_ID],
    LIST_TIMEOUT_MS,
  );
  const ids = parseGoogleAiUltraModelIds(listed.stdout);
  return {
    authenticated: true,
    models: orderedModelIds(ids).map(googleAiUltraModelInfo),
  };
}

/** Cached sign-in and model list. `fresh` bypasses the cache. */
export async function loadGoogleAiUltraCatalog(
  piPath: string,
  options: { fresh?: boolean } = {},
): Promise<GoogleAiUltraCatalog> {
  if (isGoogleAiUltraDisabled()) return { authenticated: false, models: [] };
  const now = Date.now();
  if (!options.fresh && cache) {
    const ttl = cache.authenticated ? READY_TTL_MS : MISS_TTL_MS;
    if (now - cache.at < ttl) {
      return { authenticated: cache.authenticated, models: cache.models };
    }
  }
  const catalog = await probe(piPath);
  cache = { ...catalog, at: now };
  return catalog;
}
