import { describe, expect, it, vi } from "vitest";
import {
  AgyUsageService,
  humanizeAgyErrorMessage,
  normalizeAgyResetTime,
  parseAgyCommandOutput,
  parseAgyCredits,
  parseAgyLanguageServerCredits,
  parseAgyLanguageServerQuotaSummary,
  parseAgyUsageGroups,
} from "../../../src/sdk/providers/agy-usage.js";

// Captured from `agy -p /usage --output-format json` (agy 1.5.14).
const USAGE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t90%\t…",
  duration_seconds: 0,
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      description: "Within each group, models share a weekly limit…",
      groups: [
        {
          name: "Gemini Models",
          description:
            "Models within this group: Gemini 4 Neon, Gemini 4 Hydrogen, Orchestrator (Neon), Gemini 3.8 Flash",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.899398684501648,
              reset_time: "2026-11-28T08:57:53Z",
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.661708652973175,
              reset_time: "2026-11-21T13:57:53Z",
            },
          ],
        },
        {
          name: "Gemini 4 Argon",
          description: "For paid Pro plans, Argon quota is separate.",
          buckets: [
            {
              id: "gemini-argon-wtu-weekly",
              name: "Gemini 4 Argon Weekly Limit",
              window: "weekly",
              remaining_fraction: 1,
              reset_time: "2026-11-28T12:30:56Z",
            },
            { id: "broken", name: "No fraction", window: "5h" },
          ],
        },
      ],
    },
  },
});

const CREDITS = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  num_turns: 0,
  command: {
    name: "credits",
    data: {
      remaining_credits: 0,
      upgrade_uri: "https://antigravity.google/g1-upgrade",
    },
  },
});

const ok = (stdout: string) => ({ stdout, stderr: "" });

describe("agy usage parsing", () => {
  it("reads groups, models and buckets from a real answer", () => {
    const parsed = parseAgyCommandOutput(ok(USAGE), ["usage", "quota"]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const groups = parseAgyUsageGroups(parsed.data);
    expect(groups).toEqual([
      {
        name: "Gemini Models",
        models: [
          "Gemini 4 Neon",
          "Gemini 4 Hydrogen",
          "Orchestrator (Neon)",
          "Gemini 3.8 Flash",
        ],
        buckets: [
          {
            id: "gemini-weekly",
            name: "Weekly Limit Remaining",
            window: "weekly",
            remainingFraction: 0.899398684501648,
            resetTime: "2026-11-28T08:57:53Z",
          },
          {
            id: "gemini-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: 0.661708652973175,
            resetTime: "2026-11-21T13:57:53Z",
          },
        ],
      },
      {
        name: "Gemini 4 Argon",
        models: [],
        buckets: [
          {
            id: "gemini-argon-wtu-weekly",
            name: "Gemini 4 Argon Weekly Limit",
            window: "weekly",
            remainingFraction: 1,
            // Unused (100% remaining) windows have not started yet; drop the
            // drifting `now + window` placeholder timestamp.
            resetTime: null,
          },
        ],
      },
    ]);
  });

  it("reads credits", () => {
    const parsed = parseAgyCommandOutput(ok(CREDITS), ["credits"]);
    expect(parsed.ok && parseAgyCredits(parsed.data)).toEqual({
      remaining: 0,
      upgradeUrl: "https://antigravity.google/g1-upgrade",
    });
  });

  it("drops epoch-zero and unused-window placeholder reset times", () => {
    expect(normalizeAgyResetTime("1970-01-01T00:00:00Z", 0.5)).toBeNull();
    expect(normalizeAgyResetTime("1969-12-31T23:59:59Z", 0.5)).toBeNull();
    expect(normalizeAgyResetTime("not-a-date", 0.5)).toBeNull();
    expect(normalizeAgyResetTime("2026-12-06T15:21:00Z", 1)).toBeNull();
    expect(normalizeAgyResetTime("2026-12-06T07:39:20Z", 0.997)).toBe(
      "2026-12-06T07:39:20Z",
    );
    expect(normalizeAgyResetTime("2026-12-06T07:39:20Z", 0)).toBe(
      "2026-12-06T07:39:20Z",
    );
  });

  it("parses Language Server RetrieveUserQuotaSummary and GetUserStatus", () => {
    const groups = parseAgyLanguageServerQuotaSummary({
      response: {
        groups: [
          {
            displayName: "Gemini Models",
            description:
              "Models within this group: Gemini 4 Neon, Gemini 4 Carbon",
            buckets: [
              {
                bucketId: "gemini-5h",
                displayName: "Five Hour Limit Remaining",
                window: "5h",
                remainingFraction: 0.9924,
                resetTime: "2026-12-06T07:39:20Z",
              },
              {
                // Proto3 JSON omits remainingFraction when 0 (exhausted).
                bucketId: "gemini-weekly",
                displayName: "Weekly Limit Remaining",
                window: "weekly",
                resetTime: "2026-12-13T02:39:20Z",
              },
            ],
          },
          {
            displayName: "Claude and GPT models",
            description:
              "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              {
                bucketId: "3p-5h",
                displayName: "Five Hour Limit Remaining",
                window: "5h",
                remainingFraction: 1,
              },
            ],
          },
        ],
      },
    });
    expect(groups).toEqual([
      {
        name: "Gemini Models",
        models: ["Gemini 4 Neon", "Gemini 4 Carbon"],
        buckets: [
          {
            id: "gemini-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: 0.9924,
            resetTime: "2026-12-06T07:39:20Z",
          },
          {
            id: "gemini-weekly",
            name: "Weekly Limit Remaining",
            window: "weekly",
            remainingFraction: 0,
            resetTime: "2026-12-13T02:39:20Z",
          },
        ],
      },
      {
        name: "Claude and GPT models",
        models: ["Claude Opus 5.5", "Claude Sonnet 5.5"],
        buckets: [
          {
            id: "3p-5h",
            name: "Five Hour Limit Remaining",
            window: "5h",
            remainingFraction: 1,
            resetTime: null,
          },
        ],
      },
    ]);

    expect(
      parseAgyLanguageServerCredits({
        userStatus: {
          userTier: {
            upgradeSubscriptionUri: "https://antigravity.google/g1-upgrade",
            availableCredits: [
              {
                creditType: "GOOGLE_ONE_AI",
                minimumCreditAmountForUsage: "50",
              },
            ],
          },
        },
      }),
    ).toEqual({
      remaining: 0,
      upgradeUrl: "https://antigravity.google/g1-upgrade",
    });

    expect(
      parseAgyLanguageServerCredits({
        userStatus: {
          userTier: {
            upgradeSubscriptionUri: "https://antigravity.google/g1-upgrade",
            availableCredits: [
              { creditType: "GOOGLE_ONE_AI", creditAmount: "1250" },
            ],
          },
        },
      }),
    ).toEqual({
      remaining: 1250,
      upgradeUrl: "https://antigravity.google/g1-upgrade",
    });

    expect(
      parseAgyLanguageServerCredits({ userStatus: { userTier: {} } }),
    ).toBeNull();
  });

  it("refuses an answer that ran a real turn or another command", () => {
    const turn = JSON.parse(USAGE);
    turn.num_turns = 1;
    expect(
      parseAgyCommandOutput(ok(JSON.stringify(turn)), ["usage"]),
    ).toMatchObject({ ok: false, state: "error" });
    expect(parseAgyCommandOutput(ok(CREDITS), ["usage"])).toMatchObject({
      ok: false,
      state: "error",
    });
  });

  it("maps signed-out, agy errors and non-JSON output", () => {
    expect(
      parseAgyCommandOutput(
        { stdout: "", stderr: "Please sign in to continue" },
        ["usage"],
      ),
    ).toMatchObject({ ok: false, state: "signed-out" });
    expect(
      parseAgyCommandOutput(
        ok(
          JSON.stringify({
            status: "ERROR",
            error: "no quota summary is available for this account",
          }),
        ),
        ["usage"],
      ),
    ).toEqual({
      ok: false,
      state: "unavailable",
      message: "no quota summary is available for this account",
    });
    expect(parseAgyCommandOutput(ok("banner\n"), ["usage"])).toMatchObject({
      ok: false,
      state: "error",
    });
    // A banner line before the JSON answer is tolerated.
    expect(
      parseAgyCommandOutput(ok(`Updating…\n${USAGE}\n`), ["usage"]).ok,
    ).toBe(true);
  });
});

describe("AgyUsageService", () => {
  const runner = () =>
    vi.fn(async (_path: string, command: "/usage" | "/credits") =>
      ok(command === "/usage" ? USAGE : CREDITS),
    );

  it("combines usage and credits, caches success and shares one read", async () => {
    const run = runner();
    let now = 1_000_000;
    const service = new AgyUsageService(
      async () => "/h/agy",
      run,
      () => now,
    );
    const [first, second] = await Promise.all([
      service.getUsage(),
      service.getUsage(),
    ]);
    expect(first).toBe(second);
    expect(first.state).toBe("ok");
    expect(first.groups).toHaveLength(2);
    expect(first.credits).toEqual({
      remaining: 0,
      upgradeUrl: "https://antigravity.google/g1-upgrade",
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledWith("/h/agy", "/usage");

    await service.getUsage();
    expect(run).toHaveBeenCalledTimes(2);
    await service.getUsage({ fresh: true });
    expect(run).toHaveBeenCalledTimes(4);
    now += 5 * 60_000 + 1;
    await service.getUsage();
    expect(run).toHaveBeenCalledTimes(6);
  });

  it("keeps usage when /credits fails and does not cache failures", async () => {
    const run = vi.fn(async (_path: string, command: "/usage" | "/credits") => {
      if (command === "/credits") throw new Error("boom");
      return ok(USAGE);
    });
    const service = new AgyUsageService(async () => "/h/agy", run);
    const result = await service.getUsage();
    expect(result.state).toBe("ok");
    expect(result.credits).toBeNull();

    const signedOut = new AgyUsageService(
      async () => "/h/agy",
      vi.fn(async () => {
        throw Object.assign(new Error("exit 1"), {
          stdout: "",
          stderr: "Please sign in",
        });
      }),
    );
    expect((await signedOut.getUsage()).state).toBe("signed-out");
    expect((await signedOut.getUsage()).state).toBe("signed-out");
  });

  it("retries transient network errors like Bad Gateway", async () => {
    let attempts = 0;
    const run = vi.fn(async (_path: string, command: "/usage" | "/credits") => {
      if (command === "/usage") {
        attempts++;
        if (attempts === 1) {
          throw Object.assign(
            new Error(
              'error: Eligibility check failed: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": Bad Gateway',
            ),
            { stderr: "Bad Gateway" },
          );
        }
        return ok(USAGE);
      }
      return ok(CREDITS);
    });
    const service = new AgyUsageService(async () => "/h/agy", run);
    const result = await service.getUsage();
    expect(result.state).toBe("ok");
    expect(attempts).toBe(2);
  });

  it("returns stale cached quota when a fresh read fails with a proxy error", async () => {
    let fail = false;
    const run = vi.fn(async (_path: string, command: "/usage" | "/credits") => {
      if (fail) {
        throw new Error("upstream proxy timed out");
      }
      return ok(command === "/usage" ? USAGE : CREDITS);
    });
    const service = new AgyUsageService(async () => "/h/agy", run);
    const initial = await service.getUsage();
    expect(initial.state).toBe("ok");
    expect(initial.stale).toBeUndefined();

    // Next fresh read fails with proxy error; should return stale cache
    fail = true;
    const refreshed = await service.getUsage({ fresh: true });
    expect(refreshed.state).toBe("ok");
    expect(refreshed.stale).toBe(true);
    expect(refreshed.groups).toEqual(initial.groups);
    expect(refreshed.message).toContain(
      "Google upstream proxy connection failed",
    );
  });

  it("inherits previously cached credits when credits command fails", async () => {
    let failCredits = false;
    const run = vi.fn(async (_path: string, command: "/usage" | "/credits") => {
      if (command === "/credits" && failCredits) {
        throw new Error("credits unavailable");
      }
      return ok(command === "/usage" ? USAGE : CREDITS);
    });
    const service = new AgyUsageService(async () => "/h/agy", run);
    const first = await service.getUsage();
    expect(first.credits?.remaining).toBe(0);

    failCredits = true;
    const second = await service.getUsage({ fresh: true });
    expect(second.state).toBe("ok");
    expect(second.credits?.remaining).toBe(0);
  });

  it("reports a missing CLI without spawning", async () => {
    const run = runner();
    const service = new AgyUsageService(async () => null, run);
    expect(await service.getUsage()).toEqual({
      state: "not-installed",
      groups: [],
      credits: null,
      message: null,
      fetchedAt: null,
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("prefers the Language Server reader and falls back to print commands on fallback outcome", async () => {
    const run = runner();
    const closeLs = vi.fn();
    let useFallback = false;
    const lsReader = vi.fn(
      async (_agyPath: string, opts: { fresh: boolean; now: () => number }) => {
        if (useFallback) {
          return { kind: "fallback" as const, reason: "rpc unavailable" };
        }
        return {
          kind: "result" as const,
          response: {
            state: "ok" as const,
            groups: [
              {
                name: "Gemini Models",
                models: ["Gemini 4 Neon"],
                buckets: [
                  {
                    id: "gemini-5h",
                    name: "Five Hour Limit Remaining",
                    window: "5h",
                    remainingFraction: 0.75,
                    resetTime: "2026-12-06T07:39:20Z",
                  },
                ],
              },
            ],
            credits: {
              remaining: 0,
              upgradeUrl: "https://antigravity.google/g1-upgrade",
            },
            message: null,
            fetchedAt: new Date(opts.now()).toISOString(),
          },
        };
      },
    );

    const service = new AgyUsageService(
      async () => "/h/agy",
      run,
      () => 1_700_000_000_000,
      { readViaLanguageServer: lsReader, closeLanguageServer: closeLs },
    );

    const fast = await service.getUsage();
    expect(fast.state).toBe("ok");
    expect(fast.groups[0]?.buckets[0]?.remainingFraction).toBe(0.75);
    expect(lsReader).toHaveBeenCalledWith(
      "/h/agy",
      expect.objectContaining({ fresh: false }),
    );
    expect(run).not.toHaveBeenCalled();

    await service.invalidate();
    expect(closeLs).toHaveBeenCalledTimes(1);

    useFallback = true;
    const fallback = await service.getUsage({ fresh: true });
    expect(fallback.state).toBe("ok");
    expect(lsReader).toHaveBeenCalledWith(
      "/h/agy",
      expect.objectContaining({ fresh: true }),
    );
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("isolates in-flight reads across invalidate() so stale account quota is never cached", async () => {
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let call = 0;
    const lsReader = vi.fn(
      async (_agyPath: string, opts: { now: () => number }) => {
        const idx = ++call;
        if (idx === 1) {
          await firstBlocked;
        }
        return {
          kind: "result" as const,
          response: {
            state: "ok" as const,
            groups: [
              {
                name: idx === 1 ? "Old Account" : "New Account",
                models: [],
                buckets: [],
              },
            ],
            credits: null,
            message: null,
            fetchedAt: new Date(opts.now()).toISOString(),
          },
        };
      },
    );
    const service = new AgyUsageService(
      async () => "/h/agy",
      runner(),
      () => 1_700_000_000_000,
      { readViaLanguageServer: lsReader },
    );

    const oldPromise = service.getUsage();
    await service.invalidate();
    const freshPromise = service.getUsage();
    releaseFirst();

    const [oldResult, freshResult] = await Promise.all([
      oldPromise,
      freshPromise,
    ]);
    expect(oldResult.groups[0]?.name).toBe("Old Account");
    expect(freshResult.groups[0]?.name).toBe("New Account");
    const cached = await service.getUsage();
    expect(cached.groups[0]?.name).toBe("New Account");
    expect(lsReader).toHaveBeenCalledTimes(2);
  });

  it("humanizes AbortSignal.timeout error messages", () => {
    expect(
      humanizeAgyErrorMessage("The operation was aborted due to timeout"),
    ).toBe("Command timed out while waiting for Google response.");
  });
});
