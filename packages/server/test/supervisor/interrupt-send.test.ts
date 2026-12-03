import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MessageQueue,
  getUserPromptProjection,
} from "../../src/sdk/messageQueue.js";
import type { SDKMessage } from "../../src/sdk/types.js";
import { Process } from "../../src/supervisor/Process.js";

const processes: Process[] = [];

function setup(
  interruptFn: (() => Promise<void>) | null = vi.fn(async () => {}),
) {
  const buffered: IteratorResult<SDKMessage>[] = [];
  let waiting: ((value: IteratorResult<SDKMessage>) => void) | undefined;
  const push = (value: IteratorResult<SDKMessage>) => {
    if (waiting) {
      const resolve = waiting;
      waiting = undefined;
      resolve(value);
    } else {
      buffered.push(value);
    }
  };
  const queue = new MessageQueue({ preserveClientMetadata: true });
  const steerFn = vi.fn(async () => true);
  const process = new Process(
    {
      next: () => {
        const next = buffered.shift();
        return next
          ? Promise.resolve(next)
          : new Promise((resolve) => {
              waiting = resolve;
            });
      },
    },
    {
      projectPath: "/test",
      projectId: "project-1",
      sessionId: "session-1",
      provider: "codex",
      queue,
      idleTimeoutMs: 60_000,
      interruptFn: interruptFn ?? undefined,
      steerFn,
      abortFn: () => push({ done: true, value: undefined }),
    },
  );
  processes.push(process);
  const users: SDKMessage[] = [];
  process.subscribe((event) => {
    if (event.type === "message" && event.message.type === "user")
      users.push(event.message);
  });
  return {
    process,
    queue,
    steerFn,
    interruptFn,
    users,
    push,
    endTurn: () =>
      push({ done: false, value: { type: "result", session_id: "session-1" } }),
  };
}

afterEach(() => {
  for (const process of processes.splice(0)) process.terminate("test_complete");
  vi.useRealTimers();
});

describe("deferred messages", () => {
  it.each(["before", "after"])(
    "starts the next turn when a deferred request arrives %s completion",
    async (arrival) => {
      const { process, queue, users, steerFn, endTurn } = setup();
      const queues: unknown[] = [];
      process.subscribe((event) => {
        if (event.type === "deferred-queue") queues.push(event.messages);
      });
      if (arrival === "after") {
        endTurn();
        await vi.waitFor(() => expect(process.state.type).toBe("idle"));
      }

      process.deferMessage({ text: "Follow up", tempId: "follow-up" });
      if (arrival === "before") {
        expect(queue.depth).toBe(0);
        expect(users).toHaveLength(0);
        endTurn();
      }

      await vi.waitFor(() => expect(queue.depth).toBe(1));
      expect(process.state.type).toBe("in-turn");
      expect(process.getDeferredQueueSummary()).toEqual([]);
      expect(queues.at(-1)).toEqual([]);
      expect(users).toMatchObject([{ tempId: "follow-up" }]);
      expect(steerFn).not.toHaveBeenCalled();
      const input = (await queue.generator().next()).value;
      expect(getUserPromptProjection(input).internalPrompt).toBe("Follow up");
      expect(input?.uuid).toBe(users[0]?.uuid);
    },
  );

  it("starts only one of several idle submissions and drains the rest in order", async () => {
    const { process, queue, users, endTurn } = setup();
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));

    for (const text of ["First", "Second", "Third"]) {
      process.deferMessage({ text, tempId: text });
    }
    expect(queue.depth).toBe(1);
    expect(process.getDeferredQueueSummary()).toMatchObject([
      { content: "Second" },
      { content: "Third" },
    ]);

    const inputs = queue.generator();
    for (const text of ["First", "Second", "Third"]) {
      await vi.waitFor(() => expect(queue.depth).toBe(1));
      expect(process.state.type).toBe("in-turn");
      expect(
        getUserPromptProjection((await inputs.next()).value).internalPrompt,
      ).toBe(text);
      endTurn();
    }
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));
    expect(process.getDeferredQueueSummary()).toEqual([]);
    expect(users.map((message) => message.tempId)).toEqual([
      "First",
      "Second",
      "Third",
    ]);
  });

  it("keeps messages visible as blocked when the idle provider can no longer accept input", async () => {
    const { process, queue, users, endTurn } = setup();
    queue.close();
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));

    process.deferMessage({ text: "Keep this message", tempId: "blocked" });
    expect(process.getDeferredQueueSummary()).toMatchObject([
      { tempId: "blocked", blocked: true },
    ]);
    expect(users).toHaveLength(0);
    expect(queue.depth).toBe(0);
    expect(process.state.type).toBe("idle");
  });
});

describe("interrupt and send", () => {
  it("retains deferred inputs when a closing provider emits its final result", async () => {
    const { process, queue, users, endTurn } = setup();
    process.deferMessage({ text: "Still waiting", tempId: "deferred" });
    queue.close();
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));
    expect(process.getDeferredQueueSummary()).toMatchObject([
      { tempId: "deferred", content: "Still waiting" },
    ]);
    expect(users).toHaveLength(0);
    expect(queue.depth).toBe(0);
  });

  it("includes attachments in queue events and reconnect summaries", () => {
    const { process } = setup();
    const events: unknown[] = [];
    process.subscribe((event) => {
      if (event.type === "deferred-queue") events.push(event.messages);
    });
    const attachments = [
      {
        id: "image-1",
        name: "image.png",
        originalName: "Screenshot.png",
        path: "/uploads/project/session/image.png",
        size: 1234,
        mimeType: "image/png",
      },
      {
        id: "file-1",
        name: "notes.txt",
        originalName: "notes.txt",
        path: "/uploads/project/session/notes.txt",
        size: 24,
        mimeType: "text/plain",
      },
    ];
    process.deferMessage({ text: "", tempId: "attachments-only", attachments });
    expect(process.getDeferredQueueSummary()).toMatchObject([
      { content: "", tempId: "attachments-only", attachments },
    ]);
    expect(events).toEqual([process.getDeferredQueueSummary()]);
    process.cancelDeferredMessage("attachments-only");
    expect(events.at(-1)).toEqual([]);
  });

  it("waits for the terminal event after an early interrupt acknowledgement", async () => {
    const { process, queue, interruptFn, steerFn, users, endTurn } = setup();
    const sent = process.queueMessage(
      { text: "Use the new snapshot", tempId: "new" },
      { interruptBeforeSend: true },
    );
    await vi.waitFor(() => expect(interruptFn).toHaveBeenCalledTimes(1));
    expect(queue.depth).toBe(0);
    expect(users).toHaveLength(0);
    endTurn();
    await expect(sent).resolves.toMatchObject({ success: true });
    expect(queue.depth).toBe(1);
    expect(steerFn).not.toHaveBeenCalled();
    expect(process.state.type).toBe("in-turn");
    expect(users).toMatchObject([{ tempId: "new", isOptimistic: true }]);
  });

  it("reserves the next turn ahead of deferred messages when the terminal event arrives first", async () => {
    let acknowledge!: () => void;
    const ack = new Promise<void>((resolve) => {
      acknowledge = resolve;
    });
    const { process, queue, steerFn, endTurn } = setup(() => ack);
    process.deferMessage({ text: "Queued task", tempId: "deferred" });
    const sent = process.queueMessage(
      { text: "Urgent correction" },
      { interruptBeforeSend: true },
    );
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));
    process.deferMessage({ text: "Arrived after completion", tempId: "late" });
    expect(queue.depth).toBe(0);
    expect(process.getDeferredQueueSummary()).toMatchObject([
      { tempId: "deferred" },
      { tempId: "late" },
    ]);
    acknowledge();
    await expect(sent).resolves.toMatchObject({ success: true });
    const inputs = queue.generator();
    expect(
      getUserPromptProjection((await inputs.next()).value).internalPrompt,
    ).toBe("Urgent correction");
    expect(process.getDeferredQueueSummary()).toHaveLength(2);
    endTurn();
    await vi.waitFor(() => expect(queue.depth).toBe(1));
    expect(
      getUserPromptProjection((await inputs.next()).value).internalPrompt,
    ).toBe("Queued task");
    endTurn();
    await vi.waitFor(() => expect(queue.depth).toBe(1));
    expect(
      getUserPromptProjection((await inputs.next()).value).internalPrompt,
    ).toBe("Arrived after completion");
    expect(process.getDeferredQueueSummary()).toEqual([]);
    expect(steerFn).not.toHaveBeenCalled();
  });

  it("sends normally if the turn has already ended", async () => {
    const { process, queue, interruptFn, endTurn } = setup();
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));
    await expect(
      process.queueMessage(
        { text: "Follow up" },
        { interruptBeforeSend: true },
      ),
    ).resolves.toMatchObject({ success: true });
    expect(interruptFn).not.toHaveBeenCalled();
    expect(queue.depth).toBe(1);
  });

  it("accepts a natural completion racing an interrupt rejection", async () => {
    let rejectInterrupt!: (error: Error) => void;
    const ack = new Promise<void>((_, reject) => {
      rejectInterrupt = reject;
    });
    const { process, queue, endTurn } = setup(() => ack);
    const sent = process.queueMessage(
      { text: "Follow up" },
      { interruptBeforeSend: true },
    );
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));
    rejectInterrupt(new Error("no active turn to interrupt"));
    await expect(sent).resolves.toMatchObject({ success: true });
    expect(queue.depth).toBe(1);
  });

  it("does not admit or steer a message after interruption fails", async () => {
    const { process, queue, steerFn, users } = setup(async () => {
      throw new Error("transport unavailable");
    });
    process.deferMessage({ text: "Queued task", tempId: "deferred" });
    await expect(
      process.queueMessage(
        { text: "Correction" },
        { interruptBeforeSend: true },
      ),
    ).resolves.toEqual({ success: false, error: "interrupt_send_failed" });
    expect(queue.depth).toBe(0);
    expect(users).toHaveLength(0);
    expect(steerFn).not.toHaveBeenCalled();
    expect(process.getDeferredQueueSummary()).toHaveLength(1);
    expect(process.state.type).toBe("in-turn");
  });

  it("rejects a second interrupt while the first send is in progress", async () => {
    const { process, interruptFn, queue, endTurn } = setup();
    const first = process.queueMessage(
      { text: "First correction" },
      { interruptBeforeSend: true },
    );
    await expect(
      process.queueMessage(
        { text: "Second correction" },
        { interruptBeforeSend: true },
      ),
    ).resolves.toEqual({ success: false, error: "interrupt_send_in_progress" });
    endTurn();
    await expect(first).resolves.toMatchObject({ success: true });
    expect(interruptFn).toHaveBeenCalledTimes(1);
    expect(queue.depth).toBe(1);
  });

  it("rejects unsupported interruption without quietly queueing", async () => {
    const { process, queue, users } = setup(null);
    await expect(
      process.queueMessage(
        { text: "Correction" },
        { interruptBeforeSend: true },
      ),
    ).resolves.toEqual({ success: false, error: "interrupt_not_supported" });
    expect(queue.depth).toBe(0);
    expect(users).toHaveLength(0);
  });

  it.each([false, true])(
    "bounds the wait when terminal event received=%s",
    async (terminalReceived) => {
      vi.useFakeTimers();
      const { process, queue, users, endTurn } = setup(
        () => new Promise(() => {}),
      );
      const sent = process.queueMessage(
        { text: "Correction" },
        { interruptBeforeSend: true },
      );
      if (terminalReceived) endTurn();
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(sent).resolves.toEqual({
        success: false,
        error: "interrupt_send_failed",
      });
      expect(queue.depth).toBe(0);
      expect(users).toHaveLength(0);
    },
  );

  it("terminates with Process aborted instead of replaying a stale turn error on intentional abort", async () => {
    const { process, push, endTurn } = setup();
    const terminated: Array<{ reason: string; error?: Error }> = [];
    process.subscribe((event) => {
      if (event.type === "terminated") {
        terminated.push({ reason: event.reason, error: event.error });
      }
    });

    push({
      done: false,
      value: {
        type: "error",
        session_id: "session-1",
        error: "workspace routing discovery failed",
      } as SDKMessage,
    });
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));

    await process.abort();

    expect(terminated).toHaveLength(1);
    expect(terminated[0]?.reason).toBe("Process aborted");
    expect(terminated[0]?.error).toBeUndefined();
  });

  it("uses getProviderExitError when a resident Codex process exits unexpectedly after an error", async () => {
    const { process, push, endTurn } = setup();
    const terminated: Array<{ reason: string; error?: Error }> = [];
    process.subscribe((event) => {
      if (event.type === "terminated") {
        terminated.push({ reason: event.reason, error: event.error });
      }
    });

    push({
      done: false,
      value: {
        type: "error",
        session_id: "session-1",
        error: "workspace routing discovery failed",
      } as SDKMessage,
    });
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));

    push({ done: true, value: undefined });
    await vi.waitFor(() => expect(terminated).toHaveLength(1));

    expect(terminated[0]?.reason).toBe("workspace routing discovery failed");
    expect(terminated[0]?.error?.stack).toContain("getProviderExitError");
    expect(terminated[0]?.error?.stack).not.toContain(
      "getProviderInitializationError",
    );
  });

  it("does not replay an earlier failed turn error when a later turn exits silently", async () => {
    const { process, push, endTurn } = setup();
    const terminated: Array<{ reason: string; error?: Error }> = [];
    process.subscribe((event) => {
      if (event.type === "terminated") {
        terminated.push({ reason: event.reason, error: event.error });
      }
    });

    // Turn 1 fails with a provider error and completes its turn boundary
    push({
      done: false,
      value: {
        type: "error",
        session_id: "session-1",
        error: "workspace routing discovery failed",
      } as SDKMessage,
    });
    endTurn();
    await vi.waitFor(() => expect(process.state.type).toBe("idle"));

    // Turn 2 starts and emits activity, then the provider exits silently (EOF)
    push({
      done: false,
      value: {
        type: "user",
        session_id: "session-1",
        message: { role: "user", content: "Second prompt" },
      } as SDKMessage,
    });
    push({
      done: false,
      value: {
        type: "assistant",
        session_id: "session-1",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Working on it..." }],
        },
      } as SDKMessage,
    });
    push({ done: true, value: undefined });

    await vi.waitFor(() => expect(terminated).toHaveLength(1));
    expect(terminated[0]?.reason).not.toContain(
      "workspace routing discovery failed",
    );
  });
});
