import { z } from "zod";

/**
 * Antigravity CLI (`agy`) sign-in state exposed to clients. Credentials live
 * in the OS keyring of the Yep host; neither the authorization code nor any
 * token is ever echoed back.
 */
export type AgyLoginStatus =
  /** Waiting for the user to paste the authorization code. */
  | "pending"
  /** Code submitted; agy is exchanging it and Yep is verifying. */
  | "submitting"
  | "completed"
  | "failed"
  | "canceled";

export interface AgyLoginState {
  status: AgyLoginStatus;
  /** Google OAuth URL printed by `agy acp --login`. */
  authUrl: string | null;
  error: string | null;
  startedAt: string;
}

export interface AgyAccountResponse {
  installed: boolean;
  authenticated: boolean;
  /** Absolute path of the agy binary Yep uses, when installed. */
  agyPath: string | null;
  login: AgyLoginState | null;
  /** Signed-in account email from Language Server `GetUserStatus`, when available. */
  email?: string | null;
  /** Signed-in subscription tier name (e.g. "Google AI Ultra"), when available. */
  plan?: string | null;
}

/**
 * One quota window as `agy -p /usage --output-format json` reports it.
 * `window` is agy's own name (`5h`, `weekly`, or whatever it adds next).
 */
export interface AgyUsageBucket {
  id: string;
  name: string;
  window: string;
  /** 0..1, exactly as agy reports it. */
  remainingFraction: number;
  /** RFC3339 UTC, or null when agy reported no reset time. */
  resetTime: string | null;
}

/** Models in a group share its weekly and five-hour limits. */
export interface AgyUsageGroup {
  name: string;
  /** Parsed from `Models within this group: …`; empty when not listed. */
  models: string[];
  buckets: AgyUsageBucket[];
}

export interface AgyCredits {
  remaining: number;
  upgradeUrl: string | null;
}

export type AgyUsageState =
  | "ok"
  | "not-installed"
  | "signed-out"
  /** agy itself reported no quota (e.g. enterprise workspace). */
  | "unavailable"
  /** Spawn failure, timeout, or an answer Yep could not parse. */
  | "error";

export interface AgyUsageResponse {
  state: AgyUsageState;
  groups: AgyUsageGroup[];
  /** `/credits` answer; null when it was not available. */
  credits: AgyCredits | null;
  message: string | null;
  fetchedAt: string | null;
  /** True when returning previously cached quota following a failed refresh. */
  stale?: boolean;
}

// =============================================================================
// Antigravity Native Swarm Snapshot Contract
// =============================================================================

export const AgySwarmMemberStateSchema = z.enum([
  "working",
  "waiting",
  "stopped",
  "killed",
]);
export type AgySwarmMemberState = z.infer<typeof AgySwarmMemberStateSchema>;

export const AgySwarmMemberSummarySchema = z
  .object({
    name: z.string().min(1).max(128),
    conversationId: z.string().min(1).max(256),
    role: z.string().min(1).max(64),
    /** True for system observer roles such as `narrator` and `monitor`. */
    isAuxiliaryRole: z.boolean(),
    model: z.string().min(1).max(128).optional(),
    modelDisplayName: z.string().min(1).max(128).optional(),
    workspaceMode: z.string().min(1).max(64).optional(),
    channels: z.array(z.string().min(1).max(64)).max(64).optional(),
    state: AgySwarmMemberStateSchema,
    killed: z.boolean(),
    activity: z.string().max(512).optional(),
    errorMessage: z.string().max(1_024).optional(),
    quotaExhausted: z.boolean().optional(),
    stepCount: z.number().int().nonnegative().optional(),
    toolUseCount: z.number().int().nonnegative().optional(),
    totalTokens: z.number().int().nonnegative().optional(),
    lastReadSeq: z.number().int().nonnegative().optional(),
    lastPostSeq: z.number().int().nonnegative().optional(),
    updatedAt: z.string().min(1).optional(),
  })
  .strict();
export type AgySwarmMemberSummary = z.infer<typeof AgySwarmMemberSummarySchema>;

export const AgySwarmBoardControlSchema = z
  .object({
    op: z.string().min(1).max(64),
    channel: z.string().max(64).optional(),
    topic: z.string().max(512).optional(),
    members: z.array(z.string().min(1).max(128)).max(128).optional(),
  })
  .strict();
export type AgySwarmBoardControl = z.infer<typeof AgySwarmBoardControlSchema>;

export const AgySwarmBoardMessageSchema = z
  .object({
    seq: z.number().int().nonnegative(),
    agent: z.string().max(128),
    text: z.string(),
    time: z.string().optional(),
    kind: z.string().max(64).optional(),
    channel: z.string().max(64).optional(),
    control: AgySwarmBoardControlSchema.optional(),
  })
  .strict();
export type AgySwarmBoardMessage = z.infer<typeof AgySwarmBoardMessageSchema>;

export const AgySwarmChannelInfoSchema = z
  .object({
    name: z.string().min(1).max(64),
    topic: z.string().max(512).optional(),
    createdBy: z.string().max(128).optional(),
    archived: z.boolean().optional(),
  })
  .strict();
export type AgySwarmChannelInfo = z.infer<typeof AgySwarmChannelInfoSchema>;

export const AgySwarmOverviewSchema = z
  .object({
    goal: z
      .object({
        title: z.string().max(512),
        line: z.string().max(2_048).optional(),
      })
      .strict()
      .optional(),
    headline: z.string().max(512).optional(),
    runningSummary: z.string().max(4_096).optional(),
  })
  .strict();
export type AgySwarmOverview = z.infer<typeof AgySwarmOverviewSchema>;

export const AgySwarmSnapshotResponseSchema = z
  .object({
    sessionId: z.string().min(1),
    title: z.string().nullable(),
    /** Whether at least one business worker or coordinator turn is still live/unsettled. */
    active: z.boolean(),
    headSeq: z.number().int().nonnegative(),
    channels: z.array(z.string().min(1).max(64)),
    channelDetails: z.array(AgySwarmChannelInfoSchema).optional(),
    overview: AgySwarmOverviewSchema.optional(),
    coordinator: AgySwarmMemberSummarySchema.optional(),
    workers: z.array(AgySwarmMemberSummarySchema),
    auxiliaryMembers: z.array(AgySwarmMemberSummarySchema),
    boardMessages: z.array(AgySwarmBoardMessageSchema),
    hasEarlierMessages: z.boolean(),
  })
  .strict();
export type AgySwarmSnapshotResponse = z.infer<
  typeof AgySwarmSnapshotResponseSchema
>;

const AGY_EFFORT_TIERS: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
};

const AGY_EXACT_MODEL_LABELS: Record<string, string> = {
  "gemini-pro-orchestrator": "Orchestrator (Carbon)",
  "gemini-pro-orchestrator-neon": "Orchestrator (Neon)",
  "gemini-pro-orchestrator-argon": "Orchestrator (Argon)",
};

/**
 * Format an Antigravity CLI model slug (e.g. `gemini-4-carbon-low` or
 * `claude-opus-5-5-medium`) into a concise, human-readable label.
 */
export function formatAgyModelLabel(
  model: string | undefined,
): string | undefined {
  if (!model) return undefined;
  const trimmed = model.trim();
  if (!trimmed || trimmed === "default") return undefined;
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(AGY_EXACT_MODEL_LABELS, lower)) {
    return AGY_EXACT_MODEL_LABELS[lower];
  }

  const parts = lower.split("-").filter(Boolean);
  if (parts.length === 0) return trimmed;

  let tierLabel: string | undefined;
  const last = parts[parts.length - 1];
  if (last && Object.hasOwn(AGY_EFFORT_TIERS, last) && parts.length > 1) {
    tierLabel = AGY_EFFORT_TIERS[last];
    parts.pop();
  }

  // Collapse adjacent numeric version segments (e.g. ["claude", "opus", "5", "5"] -> "Claude Opus 5.5")
  const words: string[] = [];
  let numericRun: string[] = [];
  const flushNumeric = () => {
    if (numericRun.length > 0) {
      words.push(numericRun.join("."));
      numericRun = [];
    }
  };
  for (const token of parts) {
    if (/^\d+(?:\.\d+)?$/.test(token)) {
      numericRun.push(token);
      continue;
    }
    flushNumeric();
    if (token === "gpt") {
      words.push("GPT");
    } else if (token === "oss") {
      words.push("OSS");
    } else {
      words.push(token.charAt(0).toUpperCase() + token.slice(1));
    }
  }
  flushNumeric();

  const base = words.join(" ") || trimmed;
  return tierLabel ? `${base} (${tierLabel})` : base;
}
