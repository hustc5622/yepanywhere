import type { SessionDisplaySnapshot } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type DisplaySourcePage,
  SessionDisplayService,
  compactDisplayMessage,
} from "../../src/display/SessionDisplayService.js";
import type { Message } from "../../src/supervisor/types.js";

/**
 * Pi and MiniMax Code publish tool blocks live and read prose back from the
 * session file. A mid-turn insert is the exception: it is a plain user prompt
 * with no tool blocks, and the persisted read cannot carry Yep's client
 * identity. It must therefore stream immediately, then be re-keyed to the
 * persisted row instead of duplicated.
 */
const selection = { projectId: "project", sessionId: "session" };

function questions(snapshot: SessionDisplaySnapshot) {
  return snapshot.nodes.flatMap((node) =>
    node.type === "question" ? [node.question] : [],
  );
}

const services: SessionDisplayService[] = [];
afterEach(() => {
  for (const service of services.splice(0)) service.dispose();
});

function fixture() {
  let push: (type: string, data: unknown) => void = () => {};
  const initial: DisplaySourcePage = {
    provider: "pi",
    messages: [
      {
        uuid: "run-user",
        type: "user",
        message: { role: "user", content: "Run the tests" },
      },
      {
        uuid: "run-assistant",
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "tool_use", id: "tool-1", name: "bash" }],
        },
      },
    ] as Message[],
    activity: "running",
    stamp: "1",
  };
  const source = {
    stamp: vi.fn(async () => "1"),
    read: vi.fn(async () => initial),
    detail: vi.fn(async () => [] as Message[]),
  };
  const runtime = {
    getProcessForSession: vi.fn(async () => ({ id: "process" }) as never),
    subscribeSession: vi.fn(async (_id: string, emit: typeof push) => {
      push = emit;
      return { cleanup: vi.fn() };
    }),
  };
  const service = new SessionDisplayService({ runtime, pollMs: 60_000 });
  service.configureSource(source);
  services.push(service);
  return {
    service,
    source,
    push: (type: string, data: unknown) => push(type, data),
  };
}

function optimisticPrompt(
  text: string,
  tempId: string,
  uuid: string,
  timestamp = new Date().toISOString(),
) {
  return {
    type: "user",
    uuid,
    clientUserMessageId: uuid,
    tempId,
    timestamp,
    isOptimistic: true,
    message: { role: "user", content: text },
  };
}

describe("SessionDisplayService pi mid-turn prompts", () => {
  it("shows an inserted prompt before it is persisted", async () => {
    const { service, push } = fixture();
    await service.subscribe(selection, vi.fn());

    push("message", optimisticPrompt("insert this", "t2", "client-2"));

    const shown = questions(await service.snapshot(selection));
    expect(shown.map((question) => question.content)).toContain("insert this");
    expect(shown.at(-1)?.tempId).toBe("t2");
  });

  it("still drops live assistant prose, which the persisted read supplies", async () => {
    const { service, push } = fixture();
    await service.subscribe(selection, vi.fn());

    push("message", {
      type: "assistant",
      uuid: "live-prose",
      message: { role: "assistant", content: "streamed prose" },
    });

    expect(JSON.stringify(await service.snapshot(selection))).not.toContain(
      "streamed prose",
    );
  });

  it("adopts the client identity when the persisted prompt arrives", async () => {
    const { service, source, push } = fixture();
    await service.subscribe(selection, vi.fn());
    push("message", optimisticPrompt("insert this", "t2", "client-2"));

    // Pi persisted the insert under its own entry id and never stored Yep's.
    source.read.mockResolvedValue({
      provider: "pi",
      messages: [
        {
          uuid: "run-user",
          type: "user",
          message: { role: "user", content: "Run the tests" },
        },
        {
          uuid: "run-assistant",
          type: "assistant",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tool-1", name: "bash" }],
          },
        },
        {
          uuid: "insert-entry",
          type: "user",
          message: { role: "user", content: "insert this" },
        },
      ] as Message[],
      activity: "running",
      stamp: "2",
    });
    source.stamp.mockResolvedValue("2");
    push("message", { type: "result", uuid: "step-done" });

    await vi.waitFor(async () => {
      const shown = questions(await service.snapshot(selection));
      expect(shown).toHaveLength(2);
      expect(shown.at(-1)).toMatchObject({
        messageId: "insert-entry",
        tempId: "t2",
        clientUserMessageId: "client-2",
      });
    });
  });

  it("drops an insert the provider never persisted once the turn settles", async () => {
    const { service, source, push } = fixture();
    await service.subscribe(selection, vi.fn());
    // The prompt was published long enough ago that its turn has ended.
    push(
      "message",
      optimisticPrompt(
        "dropped insert",
        "t3",
        "client-3",
        new Date(Date.now() - 60_000).toISOString(),
      ),
    );

    // An aborted turn clears Pi's steering queue without persisting it.
    source.read.mockResolvedValue({
      provider: "pi",
      messages: [
        {
          uuid: "run-user",
          type: "user",
          message: { role: "user", content: "Run the tests" },
        },
      ] as Message[],
      activity: "completed",
      stamp: "2",
    });
    source.stamp.mockResolvedValue("2");
    push("message", { type: "result", uuid: "step-done" });

    await vi.waitFor(async () => {
      const shown = questions(await service.snapshot(selection));
      expect(shown.map((question) => question.content)).toEqual([
        "Run the tests",
      ]);
    });
  });
});

describe("SessionDisplayService agy overlay settlement and follow-up prompts", () => {
  function agyFixture(initial: DisplaySourcePage) {
    let push: (type: string, data: unknown) => void = () => {};
    const source = {
      stamp: vi.fn(async () => initial.stamp),
      read: vi.fn(async () => initial),
      detail: vi.fn(async () => [] as Message[]),
    };
    const runtime = {
      getProcessForSession: vi.fn(async () => ({ id: "process" }) as never),
      subscribeSession: vi.fn(async (_id: string, emit: typeof push) => {
        push = emit;
        return { cleanup: vi.fn() };
      }),
    };
    const service = new SessionDisplayService({ runtime, pollMs: 60_000 });
    service.configureSource(source);
    services.push(service);
    return {
      service,
      source,
      push: (type: string, data: unknown) => push(type, data),
    };
  }

  it("does not let an unmatched live tool keep a settled agy turn running", async () => {
    const { service, source, push } = agyFixture({
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          timestamp: new Date(Date.now() - 10_000).toISOString(),
          message: { role: "user", content: "Inspect docs" },
        },
      ] as Message[],
      activity: "running",
      stamp: "1",
    });
    await service.subscribe(selection, vi.fn());

    push("message", {
      type: "assistant",
      uuid: "live-tool-use",
      timestamp: new Date(Date.now() - 8_000).toISOString(),
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_orphaned_mcp",
            name: "mcp__lark__read",
            input: {},
          },
        ],
      },
    });
    push("message", {
      type: "user",
      uuid: "live-tool-result",
      timestamp: new Date(Date.now() - 7_000).toISOString(),
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_orphaned_mcp",
            content: "ok",
          },
        ],
      },
    });

    // Persisted transcript settles with a different/fallback tool id and final answer.
    source.read.mockResolvedValue({
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          timestamp: new Date(Date.now() - 10_000).toISOString(),
          message: { role: "user", content: "Inspect docs" },
        },
        {
          uuid: "agy-step-1",
          type: "assistant",
          timestamp: new Date(Date.now() - 8_000).toISOString(),
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "agy-call-1-0",
                name: "mcp__lark__read",
                input: {},
              },
            ],
          },
        },
        {
          uuid: "agy-step-2",
          type: "user",
          timestamp: new Date(Date.now() - 7_000).toISOString(),
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "agy-call-1-0",
                content: "ok",
              },
            ],
          },
        },
        {
          uuid: "agy-step-3",
          type: "assistant",
          timestamp: new Date(Date.now() - 1_000).toISOString(),
          codexMessagePhase: "final_answer",
          message: { role: "assistant", content: "Done inspecting." },
        },
      ] as Message[],
      activity: "completed",
      stamp: "2",
    });
    source.stamp.mockResolvedValue("2");
    push("message", { type: "result", turnStatus: "completed" });
    push("status", { state: "idle" });

    await vi.waitFor(async () => {
      const snap = await service.snapshot(selection);
      expect(snap.activity.state).toBe("completed");
      expect(JSON.stringify(snap.nodes)).not.toContain("call_orphaned_mcp");
    });
  });

  it("queues a forced refresh when result arrives during an in-flight read", async () => {
    const initial: DisplaySourcePage = {
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          message: { role: "user", content: "Hello" },
        },
      ] as Message[],
      activity: "running",
      stamp: "1",
    };
    const { service, source, push } = agyFixture(initial);
    await service.subscribe(selection, vi.fn());

    let releaseFirst!: (page: DisplaySourcePage) => void;
    const firstPending = new Promise<DisplaySourcePage>((resolve) => {
      releaseFirst = resolve;
    });
    const completedPage: DisplaySourcePage = {
      ...initial,
      messages: [
        ...initial.messages,
        {
          uuid: "agy-step-1",
          type: "assistant",
          codexMessagePhase: "final_answer",
          message: { role: "assistant", content: "Finished." },
        } as Message,
      ],
      activity: "completed",
      stamp: "2",
    };

    let readCount = 0;
    source.read.mockImplementation(() => {
      readCount += 1;
      return readCount === 1 ? firstPending : Promise.resolve(completedPage);
    });
    source.stamp.mockResolvedValue("2");

    // Start an in-flight refresh (e.g. from tool completion or poll).
    push("message", {
      type: "user",
      uuid: "live-result-1",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "call_1", content: "ok" },
        ],
      },
    });
    // While that read is still pending, turn ends and forces a refresh.
    push("message", { type: "result", turnStatus: "completed" });
    push("status", { state: "idle" });

    // Resolve the stale in-flight read as still running.
    releaseFirst({ ...initial, activity: "running", stamp: "1b" });

    await vi.waitFor(async () => {
      const snap = await service.snapshot(selection);
      expect(readCount).toBeGreaterThanOrEqual(2);
      expect(snap.activity.state).toBe("completed");
    });
  });

  it("preserves prompt client identity across provider echo and does not hijack older identical prompts", async () => {
    const oldTime = new Date(Date.now() - 10 * 60_000).toISOString();
    const nowTime = new Date().toISOString();
    const { service, source, push } = agyFixture({
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          timestamp: oldTime,
          message: { role: "user", content: "继续" },
        },
        {
          uuid: "agy-step-1",
          type: "assistant",
          timestamp: oldTime,
          codexMessagePhase: "final_answer",
          message: { role: "assistant", content: "第一轮回复" },
        },
      ] as Message[],
      activity: "completed",
      stamp: "1",
    });
    await service.subscribe(selection, vi.fn());

    // User sends another identical prompt "继续".
    push(
      "message",
      optimisticPrompt("继续", "t-follow", "client-follow", nowTime),
    );
    // Provider echoes the same uuid without tempId / clientUserMessageId.
    push("message", {
      type: "user",
      uuid: "client-follow",
      timestamp: nowTime,
      message: { role: "user", content: "继续" },
    });

    // Source still only has the old persisted turn while the new turn runs.
    source.read.mockResolvedValue({
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          timestamp: oldTime,
          message: { role: "user", content: "继续" },
        },
        {
          uuid: "agy-step-1",
          type: "assistant",
          timestamp: oldTime,
          codexMessagePhase: "final_answer",
          message: { role: "assistant", content: "第一轮回复" },
        },
      ] as Message[],
      activity: "running",
      stamp: "2",
    });
    source.stamp.mockResolvedValue("2");
    push("status", { state: "in-turn" });

    await vi.waitFor(async () => {
      const shown = questions(await service.snapshot(selection));
      expect(shown).toHaveLength(2);
      expect(shown[0]?.tempId).toBeUndefined();
      expect(shown[1]).toMatchObject({
        content: "继续",
        tempId: "t-follow",
        clientUserMessageId: "client-follow",
      });
    });

    // Once the new prompt persists, it adopts tempId & clientUserMessageId.
    const persistedFollowTime = new Date(Date.now() + 500).toISOString();
    source.read.mockResolvedValue({
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          timestamp: oldTime,
          message: { role: "user", content: "继续" },
        },
        {
          uuid: "agy-step-1",
          type: "assistant",
          timestamp: oldTime,
          codexMessagePhase: "final_answer",
          message: { role: "assistant", content: "第一轮回复" },
        },
        {
          uuid: "agy-step-2",
          type: "user",
          timestamp: persistedFollowTime,
          message: { role: "user", content: "继续" },
        },
      ] as Message[],
      activity: "running",
      stamp: "3",
    });
    source.stamp.mockResolvedValue("3");
    push("message", { type: "result", turnStatus: "completed" });

    await vi.waitFor(async () => {
      const shown = questions(await service.snapshot(selection));
      expect(shown).toHaveLength(2);
      expect(shown[0]?.messageId).toBe("agy-step-0");
      expect(shown[0]?.tempId).toBeUndefined();
      expect(shown[1]).toMatchObject({
        messageId: "agy-step-2",
        tempId: "t-follow",
        clientUserMessageId: "client-follow",
      });
    });
  });

  it("immediately retires fresh unmatched overlay tools when the settled transcript ends with a final assistant reply", async () => {
    const nowMs = Date.now();
    const { service, source, push } = agyFixture({
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          timestamp: new Date(nowMs - 2_000).toISOString(),
          message: { role: "user", content: "Generate comparison" },
        },
      ] as Message[],
      activity: "running",
      stamp: "1",
    });
    await service.subscribe(selection, vi.fn());
    push("status", { state: "in-turn" });

    // Live overlay tool emitted at millisecond precision right before turn end.
    const liveMs = new Date(nowMs).toISOString();
    push("message", {
      type: "assistant",
      uuid: "live-mcp-use",
      timestamp: liveMs,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_fresh_unmatched",
            name: "mcp__lark__wiki_v2_spaceNode_list",
            input: {},
          },
        ],
      },
    });
    push("message", {
      type: "user",
      uuid: "live-mcp-result",
      timestamp: liveMs,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_fresh_unmatched",
            content: "ok",
            durationMs: 120,
          },
        ],
      },
    });

    // Persisted agy transcript truncates created_at to whole seconds (earlier than liveMs)
    // and omits codexMessagePhase (or uses Pi/mcode style plain text).
    const secondTruncated = new Date(nowMs - 600).toISOString();
    source.read.mockResolvedValue({
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          timestamp: new Date(nowMs - 2_000).toISOString(),
          message: { role: "user", content: "Generate comparison" },
        },
        {
          uuid: "agy-step-1",
          type: "assistant",
          timestamp: secondTruncated,
          message: {
            role: "assistant",
            content: [
              {
                type: "tool_use",
                id: "agy-call-1-0",
                name: "mcp__lark__wiki_v2_spaceNode_list",
                input: {},
              },
            ],
          },
        },
        {
          uuid: "agy-step-2",
          type: "user",
          timestamp: secondTruncated,
          message: {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "agy-call-1-0",
                content: "ok",
                durationMs: 120,
              },
            ],
          },
        },
        {
          uuid: "agy-step-3",
          type: "assistant",
          timestamp: secondTruncated,
          message: {
            role: "assistant",
            content: [{ type: "text", text: "交付结果已完成。" }],
          },
        },
      ] as Message[],
      activity: "completed",
      stamp: "2",
    });
    source.stamp.mockResolvedValue("2");
    push("message", { type: "result", turnStatus: "completed" });
    push("status", { state: "idle" });

    await vi.waitFor(async () => {
      const snap = await service.snapshot(selection);
      expect(snap.activity.state).toBe("completed");
      expect(JSON.stringify(snap.nodes)).not.toContain("call_fresh_unmatched");
      expect(
        snap.nodes.map((node) =>
          node.type === "segment" ? node.segment.type : node.type,
        ),
      ).toEqual(["question", "process", "assistant_text"]);
    });
  });

  it("preserves AskUserQuestion questions and answers in compactDisplayMessage", () => {
    const compacted = compactDisplayMessage({
      uuid: "ask-1",
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_q1",
            name: "AskUserQuestion",
            input: {
              questions: [
                {
                  id: "q1",
                  question: "Pick mode?",
                  header: "Question",
                  options: [{ label: "A", description: "" }],
                },
              ],
              answers: { q1: "A" },
            },
          },
        ],
      },
    });
    const content = (compacted.message as { content: unknown[] })
      .content[0] as {
      input: Record<string, unknown>;
    };
    expect(content.input.questions).toHaveLength(1);
    expect(content.input.answers).toEqual({ q1: "A" });
  });

  it("does not drop newer agent-initiated overlay tools emitted well after the previous settled reply", async () => {
    const nowMs = Date.now();
    const oldReplyTime = new Date(nowMs - 60_000).toISOString();
    const { service, source, push } = agyFixture({
      provider: "agy",
      messages: [
        {
          uuid: "agy-step-0",
          type: "user",
          timestamp: new Date(nowMs - 65_000).toISOString(),
          message: { role: "user", content: "Run background job" },
        },
        {
          uuid: "agy-step-1",
          type: "assistant",
          timestamp: oldReplyTime,
          message: { role: "assistant", content: "Started in background." },
        },
      ] as Message[],
      activity: "completed",
      stamp: "1",
    });
    await service.subscribe(selection, vi.fn());

    // A new agent-initiated turn emits a tool event 60s later before status
    // flips to in-turn.
    push("message", {
      type: "assistant",
      uuid: "live-new-turn-tool",
      timestamp: new Date(nowMs).toISOString(),
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_woken_tool",
            name: "Read",
            input: { file_path: "/tmp/output.log" },
          },
        ],
      },
    });
    source.stamp.mockResolvedValue("2");
    push("message", { type: "result", turnStatus: "completed" });

    await vi.waitFor(async () => {
      const snap = await service.snapshot(selection);
      expect(JSON.stringify(snap.nodes)).toContain("/tmp/output.log");
    });
  });
});
