import { describe, expect, it, vi } from "vitest";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import type {
  AgentProvider,
  StartSessionOptions,
} from "../../src/sdk/providers/types.js";
import { Supervisor } from "../../src/supervisor/Supervisor.js";

function createFakeAgyProvider(options: {
  initReasoningEffort?: string;
  onSetReasoningEffort?: (effort: string) => Promise<void>;
}) {
  let startCount = 0;
  const setReasoningEffortCalls: string[] = [];

  const provider = {
    name: "agy",
    displayName: "Antigravity",
    supportsPermissionMode: true,
    supportsThinkingToggle: false,
    supportsSlashCommands: true,
    startSession: async (startOpts: StartSessionOptions) => {
      startCount += 1;
      const queue = new MessageQueue();
      if (startOpts.initialMessage) queue.push(startOpts.initialMessage);
      const sessionId = startOpts.resumeSessionId ?? "agy-session-1";
      return {
        iterator: (async function* () {
          yield {
            type: "system" as const,
            subtype: "init",
            session_id: sessionId,
            model: startOpts.model ?? "gemini-4-neon",
            reasoningEffort:
              startOpts.reasoningEffort ?? options.initReasoningEffort,
          };
          for await (const _message of queue.generator()) {
            yield {
              type: "result" as const,
              session_id: sessionId,
            };
          }
        })(),
        queue,
        abort: () => {
          queue.close();
        },
        setReasoningEffort: async (effort: string) => {
          setReasoningEffortCalls.push(effort);
          if (options.onSetReasoningEffort) {
            await options.onSetReasoningEffort(effort);
          }
        },
      };
    },
  } as unknown as AgentProvider;

  return {
    provider,
    getStartCount: () => startCount,
    setReasoningEffortCalls,
  };
}

describe("Supervisor agy reasoning launch settings", () => {
  it("does not restart agy when global Claude thinking/effort is sent on queueMessage", async () => {
    const fake = createFakeAgyProvider({ initReasoningEffort: "high" });
    const supervisor = new Supervisor({ provider: fake.provider });
    try {
      const proc = await supervisor.startSession(
        "/tmp/agy-test",
        { text: "first" },
        "auto",
        {
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
      );
      expect("id" in proc).toBe(true);
      if (!("id" in proc)) return;

      const queued = await supervisor.queueMessageToSession(
        proc.sessionId,
        "/tmp/agy-test",
        { text: "second" },
        "auto",
        {
          model: "gemini-4-neon",
          thinking: { type: "adaptive" },
          effort: "xhigh",
          reasoningEffort: "high",
        },
      );

      expect(queued.success).toBe(true);
      expect(queued.restarted).toBe(false);
      expect(fake.getStartCount()).toBe(1);
      expect(fake.setReasoningEffortCalls).toEqual([]);
    } finally {
      await supervisor.shutdown();
    }
  });

  it("does not restart agy when init resolved the same reasoningEffort that the client echoes back", async () => {
    const fake = createFakeAgyProvider({ initReasoningEffort: "high" });
    const supervisor = new Supervisor({ provider: fake.provider });
    try {
      // Mirrors resuming a persisted agy session whose tiered slug had no
      // separate reasoningEffort field, while agy's init reported "high".
      const proc = await supervisor.resumeSession(
        "agy-resumed-session",
        "/tmp/agy-test",
        { text: "resume turn" },
        "auto",
        {
          model: "gemini-4-neon-high",
        },
      );
      expect("id" in proc).toBe(true);
      if (!("id" in proc)) return;

      const queued = await supervisor.queueMessageToSession(
        proc.sessionId,
        "/tmp/agy-test",
        { text: "follow up" },
        "auto",
        {
          model: "gemini-4-neon",
          thinking: { type: "adaptive" },
          effort: "xhigh",
          reasoningEffort: "high",
        },
      );

      expect(queued.success).toBe(true);
      expect(queued.restarted).toBe(false);
      expect(fake.getStartCount()).toBe(1);
      expect(fake.setReasoningEffortCalls).toEqual([]);
    } finally {
      await supervisor.shutdown();
    }
  });

  it("applies reasoningEffort changes in-place without restarting agy", async () => {
    const fake = createFakeAgyProvider({ initReasoningEffort: "high" });
    const supervisor = new Supervisor({ provider: fake.provider });
    try {
      const proc = await supervisor.startSession(
        "/tmp/agy-test",
        { text: "first" },
        "auto",
        {
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
      );
      expect("id" in proc).toBe(true);
      if (!("id" in proc)) return;

      const firstChange = await supervisor.queueMessageToSession(
        proc.sessionId,
        "/tmp/agy-test",
        { text: "second" },
        "auto",
        {
          model: "gemini-4-neon",
          reasoningEffort: "xhigh",
        },
      );
      expect(firstChange.success).toBe(true);
      expect(firstChange.restarted).toBe(false);
      expect(fake.getStartCount()).toBe(1);
      expect(fake.setReasoningEffortCalls).toEqual(["xhigh"]);

      // Subsequent message with the newly applied effort neither restarts nor re-applies.
      const followUp = await supervisor.queueMessageToSession(
        proc.sessionId,
        "/tmp/agy-test",
        { text: "third" },
        "auto",
        {
          model: "gemini-4-neon",
          reasoningEffort: "xhigh",
        },
      );
      expect(followUp.success).toBe(true);
      expect(followUp.restarted).toBe(false);
      expect(fake.getStartCount()).toBe(1);
      expect(fake.setReasoningEffortCalls).toEqual(["xhigh"]);
    } finally {
      await supervisor.shutdown();
    }
  });

  it("falls back to restarting if in-place setReasoningEffort throws", async () => {
    const onSetReasoningEffort = vi.fn(async () => {
      throw new Error("boom");
    });
    const fake = createFakeAgyProvider({
      initReasoningEffort: "high",
      onSetReasoningEffort,
    });
    const supervisor = new Supervisor({ provider: fake.provider });
    try {
      const proc = await supervisor.startSession(
        "/tmp/agy-test",
        { text: "first" },
        "auto",
        {
          model: "gemini-4-neon",
          reasoningEffort: "high",
        },
      );
      expect("id" in proc).toBe(true);
      if (!("id" in proc)) return;

      const queued = await supervisor.queueMessageToSession(
        proc.sessionId,
        "/tmp/agy-test",
        { text: "second" },
        "auto",
        {
          model: "gemini-4-neon",
          reasoningEffort: "medium",
        },
      );
      expect(onSetReasoningEffort).toHaveBeenCalledWith("medium");
      expect(queued.success).toBe(true);
      expect(queued.restarted).toBe(true);
      expect(fake.getStartCount()).toBe(2);
    } finally {
      await supervisor.shutdown();
    }
  });
});
