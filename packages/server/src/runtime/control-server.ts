import { timingSafeEqual } from "node:crypto";
import { SideConversationRequestSchema } from "@yep-anywhere/shared";
import { type Context, Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { pendingInputTypeFromRequest } from "../sessions/session-runtime.js";
import { parseCompactRequestBody } from "./compact-request.js";
import type {
  CreateRuntimeSessionRequest,
  QueueRuntimeMessageRequest,
  ResumeRuntimeSessionRequest,
  RuntimeCodexControlRequest,
  RuntimeController,
  RuntimeHoldProcessRequest,
  RuntimeInputResponseRequest,
  RuntimePermissionModeRequest,
  RuntimeProviderSettings,
  StartRuntimeSessionRequest,
} from "./types.js";
import { RUNTIME_STREAM_HEARTBEAT_MS } from "./types.js";

export interface RuntimeControlServerOptions {
  controller: RuntimeController;
  token: string;
  onShutdown?: () => void | Promise<void>;
}

interface LongRunningOutcome {
  status: number;
  body: unknown;
}

/**
 * Model-bound control calls (compaction, side questions, native controls) can
 * outlast any fixed HTTP timeout. Answer with headers at once, heartbeat while
 * the work runs, and send the outcome as the final event, so the shell can
 * tell slow model work from a wedged runtime.
 */
function longRunning(
  c: Context,
  work: () => Promise<LongRunningOutcome>,
): Response {
  return streamSSE(c, async (stream) => {
    let writes = Promise.resolve();
    const write = (send: () => Promise<unknown>) => {
      writes = writes
        .then(async () => {
          await send();
        })
        .catch(() => {});
      return writes;
    };
    const heartbeat = setInterval(() => {
      void write(() => stream.write(": heartbeat\n\n"));
    }, RUNTIME_STREAM_HEARTBEAT_MS);
    heartbeat.unref();
    try {
      await write(() => stream.write(": accepted\n\n"));
      let outcome: LongRunningOutcome;
      try {
        outcome = await work();
      } catch (error) {
        console.error("[AgentRuntime] Control request failed:", error);
        outcome = { status: 500, body: { error: "Internal runtime error" } };
      }
      await write(() => stream.writeSSE({ data: JSON.stringify(outcome) }));
    } finally {
      clearInterval(heartbeat);
    }
  });
}

function tokensMatch(actual: string | undefined, expected: string): boolean {
  const prefix = "Bearer ";
  if (!actual?.startsWith(prefix)) return false;
  const supplied = Buffer.from(actual.slice(prefix.length));
  const wanted = Buffer.from(expected);
  return supplied.length === wanted.length && timingSafeEqual(supplied, wanted);
}

export function createRuntimeControlApp(
  options: RuntimeControlServerOptions,
): Hono {
  const app = new Hono();
  const { controller } = options;

  app.use("*", async (c, next) => {
    if (!tokensMatch(c.req.header("authorization"), options.token)) {
      return c.json({ error: "Unauthorized" }, 401);
    }
    await next();
  });

  app.onError((error, c) => {
    console.error("[AgentRuntime] Control request failed:", error);
    return c.json({ error: "Internal runtime error" }, 500);
  });

  app.get("/status", async (c) => c.json(await controller.getStatus()));
  app.get("/workers", async (c) =>
    c.json(await controller.getWorkerActivity()),
  );
  app.put("/provider-settings", async (c) => {
    const body = await c.req.json<RuntimeProviderSettings>();
    await controller.updateProviderSettings(body);
    return c.json({ ok: true });
  });
  app.post("/cursor/prepare", async (c) => {
    const body = await c.req.json<{
      cwd: string;
      model?: string;
      permissionMode?: RuntimePermissionModeRequest["mode"];
    }>();
    await controller.prepareCursorSession(body);
    return c.json({ ok: true });
  });
  app.post("/cursor/prepare/discard", async (c) => {
    const body = await c.req.json<{ cwd: string; model?: string }>();
    await controller.discardCursorPrepare(body);
    return c.json({ ok: true });
  });
  app.post("/cursor/warm", async (c) => {
    const body = await c.req.json<{ cwd?: string; model?: string }>();
    if (body.cwd)
      await controller.warmCursorAuth({ cwd: body.cwd, model: body.model });
    return c.json({ ok: true });
  });
  app.post("/agy/warm", async (c) => {
    const body = await c.req.json<{ cwd?: string }>();
    if (body.cwd) await controller.warmAgy?.({ cwd: body.cwd });
    return c.json({ ok: true });
  });
  app.post("/agy/warm/close", async (c) => {
    await controller.closeAgyWarm?.();
    return c.json({ ok: true });
  });
  app.get("/processes", async (c) =>
    c.json({ processes: await controller.listProcesses() }),
  );
  app.get("/process-snapshots", async (c) =>
    c.json({ processes: await controller.listProcessSnapshots() }),
  );
  app.get("/processes/recently-terminated", async (c) =>
    c.json({
      processes: await controller.listRecentlyTerminatedProcesses(),
    }),
  );
  app.get("/processes/:processId", async (c) =>
    c.json({ process: await controller.getProcess(c.req.param("processId")) }),
  );
  app.post("/processes/:processId/cancel", async (c) =>
    c.json(await controller.abortProcess(c.req.param("processId"))),
  );
  app.post("/processes/:processId/interrupt", async (c) =>
    c.json(await controller.interruptProcess(c.req.param("processId"))),
  );
  app.get("/processes/:processId/models", async (c) =>
    c.json({
      models: await controller.getSupportedModels(c.req.param("processId")),
    }),
  );
  app.get("/processes/:processId/commands", async (c) =>
    c.json({
      commands: await controller.getSupportedCommands(c.req.param("processId")),
    }),
  );
  app.post("/processes/:processId/model", async (c) => {
    const body = await c.req.json<{ model?: string }>();
    return c.json(
      await controller.setModel(c.req.param("processId"), body.model),
    );
  });

  app.post("/processes/:processId/compact", async (c) => {
    const parsed = parseCompactRequestBody(
      await c.req.json().catch(() => ({})),
    );
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const processId = c.req.param("processId");
    return longRunning(c, async () => {
      try {
        return {
          status: 200,
          body: await controller.compact(processId, parsed.options),
        };
      } catch (error) {
        // Surface the provider's reason (e.g. nothing to compact) instead of
        // the generic error text so the shell can show it to the user.
        return {
          status: 502,
          body: {
            error: error instanceof Error ? error.message : "Compact failed",
          },
        };
      }
    });
  });
  app.post("/processes/:processId/reasoning-effort", async (c) => {
    const body = await c.req
      .json<{ effort?: unknown }>()
      .catch(() => ({}) as { effort?: unknown });
    if (typeof body.effort !== "string" || !body.effort.trim()) {
      return c.json({ error: "effort is required" }, 400);
    }
    try {
      return c.json(
        await controller.setReasoningEffort(
          c.req.param("processId"),
          body.effort,
        ),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error
              ? error.message
              : "Reasoning effort change failed",
        },
        502,
      );
    }
  });

  app.post("/processes/:processId/goal", async (c) => {
    const body = await c.req
      .json<{ action?: unknown; objective?: unknown }>()
      .catch(() => ({}) as { action?: unknown; objective?: unknown });
    const action = body.action;
    if (
      action !== "show" &&
      action !== "set" &&
      action !== "replace" &&
      action !== "pause" &&
      action !== "resume" &&
      action !== "clear"
    ) {
      return c.json({ error: "Invalid action" }, 400);
    }
    const objective =
      typeof body.objective === "string" ? body.objective : undefined;
    const processId = c.req.param("processId");
    try {
      // null means the process is gone or has no native goals; the shell
      // turns that into its own "not supported" response.
      return c.json(
        action === "show"
          ? await controller.getGoal(processId)
          : await controller.goalAction(processId, action, objective),
      );
    } catch (error) {
      return c.json(
        {
          error: error instanceof Error ? error.message : "Goal action failed",
        },
        502,
      );
    }
  });

  app.post("/sessions", async (c) => {
    const body = await c.req.json<
      StartRuntimeSessionRequest | CreateRuntimeSessionRequest
    >();
    return c.json(
      "message" in body
        ? await controller.startSession(body)
        : await controller.createSession(body),
    );
  });
  app.post("/sessions/:sessionId/resume", async (c) => {
    const body =
      await c.req.json<Omit<ResumeRuntimeSessionRequest, "sessionId">>();
    return c.json(
      await controller.resumeSession({
        ...body,
        sessionId: c.req.param("sessionId"),
      }),
    );
  });
  app.post("/sessions/:sessionId/messages", async (c) => {
    const body =
      await c.req.json<Omit<QueueRuntimeMessageRequest, "sessionId">>();
    return c.json(
      await controller.queueMessage({
        ...body,
        sessionId: c.req.param("sessionId"),
      }),
    );
  });
  app.get("/sessions/:sessionId/process", async (c) =>
    c.json({
      process: await controller.getProcessForSession(c.req.param("sessionId")),
    }),
  );
  app.get("/sessions/:sessionId/snapshot", async (c) =>
    c.json({
      process: await controller.getProcessSnapshotForSession(
        c.req.param("sessionId"),
      ),
    }),
  );
  app.get("/sessions/:sessionId/ownership-history", async (c) =>
    c.json({
      wasEverOwned: await controller.wasEverOwned(c.req.param("sessionId")),
    }),
  );
  app.get("/sessions/:sessionId/pending-input", async (c) =>
    c.json({
      request: await controller.getPendingInputRequest(
        c.req.param("sessionId"),
      ),
    }),
  );
  app.post("/sessions/:sessionId/input", async (c) => {
    const body =
      await c.req.json<Omit<RuntimeInputResponseRequest, "sessionId">>();
    return c.json(
      await controller.respondToInput({
        ...body,
        sessionId: c.req.param("sessionId"),
      }),
    );
  });
  app.put("/sessions/:sessionId/mode", async (c) => {
    const body =
      await c.req.json<Omit<RuntimePermissionModeRequest, "sessionId">>();
    return c.json(
      await controller.setPermissionMode({
        ...body,
        sessionId: c.req.param("sessionId"),
      }),
    );
  });
  app.post("/sessions/:sessionId/side-conversation", async (c) => {
    const parsed = SideConversationRequestSchema.safeParse(
      await c.req.json().catch(() => null),
    );
    if (!parsed.success)
      return c.json({ error: "Invalid side conversation request" }, 400);
    const sessionId = c.req.param("sessionId");
    return longRunning(c, async () => ({
      status: 200,
      body: (await controller.sideConversation?.(sessionId, parsed.data)) ?? {
        supported: false,
        reason: "unsupported",
      },
    }));
  });
  app.post("/sessions/:sessionId/codex-control", async (c) => {
    const body =
      await c.req.json<Omit<RuntimeCodexControlRequest, "sessionId">>();
    const sessionId = c.req.param("sessionId");
    return longRunning(c, async () => ({
      status: 200,
      body: await controller.executeCodexControl({ ...body, sessionId }),
    }));
  });
  app.put("/sessions/:sessionId/hold", async (c) => {
    const body =
      await c.req.json<Omit<RuntimeHoldProcessRequest, "sessionId">>();
    return c.json(
      await controller.setHold({
        ...body,
        sessionId: c.req.param("sessionId"),
      }),
    );
  });
  app.post("/sessions/:sessionId/deferred", async (c) => {
    const body = await c.req.json<{
      message: QueueRuntimeMessageRequest["message"];
    }>();
    return c.json(
      await controller.deferMessage(c.req.param("sessionId"), body.message),
    );
  });
  app.delete("/sessions/:sessionId/deferred/:tempId", async (c) =>
    c.json(
      await controller.cancelDeferredMessage(
        c.req.param("sessionId"),
        c.req.param("tempId"),
      ),
    ),
  );
  app.get("/sessions/:sessionId/context-usage", async (c) =>
    c.json({
      contextUsage: await controller.getContextUsage(c.req.param("sessionId")),
    }),
  );
  app.post("/sessions/:sessionId/initialization-result", async (c) =>
    c.json({
      result: await controller.probeInitializationResult(
        c.req.param("sessionId"),
      ),
    }),
  );

  app.get("/queue", async (c) => c.json(await controller.getQueueStatus()));
  app.get("/queue/:queueId", async (c) =>
    c.json({
      position: await controller.getQueuePosition(c.req.param("queueId")),
    }),
  );
  app.delete("/queue/:queueId", async (c) =>
    c.json(await controller.cancelQueuedRequest(c.req.param("queueId"))),
  );

  const eventsHandler = async (c: Context) => {
    const sessionId = c.req.query("sessionId");
    if (!sessionId) {
      return c.json({ error: "sessionId is required" }, 400);
    }

    type BufferedEvent = { eventType: string; data: unknown };
    const buffered: BufferedEvent[] = [];
    let writer: ((event: BufferedEvent) => Promise<void>) | null = null;
    let finished = false;
    let finishStream: (() => void) | null = null;

    const subscription = await controller.subscribeSession(
      sessionId,
      (eventType, data) => {
        const event = { eventType, data };
        if (writer) {
          void writer(event).finally(() => {
            if (eventType === "complete") finishStream?.();
          });
        } else {
          buffered.push(event);
        }
        if (eventType === "complete") finished = true;
      },
      {
        replayAfterMessageId: c.req.query("lastMessageId"),
        displayProjection: c.req.query("displayProjection") === "true",
        afterSeq: c.req.query("afterSeq")
          ? Number.parseInt(c.req.query("afterSeq") as string, 10)
          : undefined,
        signal: c.req.raw.signal,
      },
    );

    if (!subscription) {
      return c.json({ error: "No active process for session" }, 404);
    }

    return streamSSE(c, async (stream) => {
      let writeChain = Promise.resolve();
      writer = (event) => {
        writeChain = writeChain.then(() =>
          stream.writeSSE({ data: JSON.stringify(event) }),
        );
        return writeChain;
      };

      for (const event of buffered.splice(0)) {
        await writer(event);
      }

      if (finished) {
        subscription.cleanup();
        return;
      }

      // A session can be silent for a whole tool call. The heartbeat lets the
      // shell tell a quiet session from a wedged runtime.
      const heartbeat = setInterval(() => {
        writeChain = writeChain
          .then(async () => {
            await stream.write(": heartbeat\n\n");
          })
          .catch(() => {});
      }, RUNTIME_STREAM_HEARTBEAT_MS);
      heartbeat.unref();
      try {
        await new Promise<void>((resolve) => {
          finishStream = resolve;
          stream.onAbort(resolve);
        });
        await writeChain.catch(() => {});
      } finally {
        clearInterval(heartbeat);
        subscription.cleanup();
      }
    });
  };

  app.get("/events", eventsHandler);

  app.get("/replay", async (c) => {
    const afterSeq = c.req.query("afterSeq");
    const types = c.req.query("types")?.split(",").filter(Boolean);
    return c.json({
      events: await controller.replay({
        processId: c.req.query("processId"),
        sessionId: c.req.query("sessionId"),
        afterSeq: afterSeq ? Number.parseInt(afterSeq, 10) : undefined,
        ...(c.req.query("allProcesses") === "true"
          ? { allProcesses: true }
          : {}),
        ...(types?.length ? { types } : {}),
      }),
    });
  });

  app.get("/activity-events", async (c) => {
    const buffered: unknown[] = [];
    let writer: ((event: unknown) => Promise<void>) | null = null;
    const subscription = await controller.subscribeActivity((event) => {
      if (writer) void writer(event);
      else buffered.push(event);
    });
    if (!subscription) {
      return c.json({ error: "Runtime activity stream unavailable" }, 503);
    }

    return streamSSE(c, async (stream) => {
      let writeChain = Promise.resolve();
      let finished = false;
      let finishStream!: () => void;
      const closed = new Promise<void>((resolve) => {
        finishStream = () => {
          finished = true;
          resolve();
        };
      });
      stream.onAbort(finishStream);
      const enqueue = (write: () => Promise<unknown>) => {
        writeChain = writeChain
          .then(async () => {
            if (!finished) await write();
          })
          .catch(finishStream);
        return writeChain;
      };
      const writeEvent = (event: unknown) =>
        enqueue(() => stream.writeSSE({ data: JSON.stringify({ event }) }));
      // Activity can be silent for an entire long turn. Flush headers now and
      // keep the HTTP stream alive independently of session message traffic.
      const heartbeat = setInterval(() => {
        void enqueue(() => stream.write(": heartbeat\n\n"));
      }, RUNTIME_STREAM_HEARTBEAT_MS);
      heartbeat.unref();
      try {
        await enqueue(() => stream.write(": connected\n\n"));
        if (c.req.query("reconcile") === "true") {
          // Subscribe before reading snapshots, then drain buffered changes so
          // a turn ending during reconciliation cannot disappear in the gap.
          const [processes, terminated, activity] = await Promise.all([
            controller.listProcessSnapshots(),
            controller.listRecentlyTerminatedProcesses(),
            controller.getWorkerActivity(),
          ]);
          const timestamp = new Date().toISOString();
          const liveIds = new Set(
            processes.map((process) => process.sessionId),
          );
          await writeEvent({
            type: "worker-activity-changed",
            ...activity,
            timestamp,
          });
          for (const process of processes) {
            await writeEvent({
              type: "session-status-changed",
              sessionId: process.sessionId,
              projectId: process.projectId,
              ownership: {
                owner: "self",
                processId: process.id,
                permissionMode: process.permissionMode,
                modeVersion: process.modeVersion,
              },
              activity: process.state,
              timestamp,
            });
            await writeEvent({
              type: "process-state-changed",
              sessionId: process.sessionId,
              projectId: process.projectId,
              activity: process.state,
              pendingInputType: pendingInputTypeFromRequest(
                process.pendingInputRequest,
              ),
              retryStatus: process.retryStatus,
              ...(process.hasPendingBackgroundWork
                ? {
                    hasPendingBackgroundWork: true,
                    ...(process.backgroundWork &&
                    process.backgroundWork.length > 0
                      ? { backgroundWork: process.backgroundWork }
                      : {}),
                  }
                : {}),
              timestamp,
            });
          }
          for (const process of terminated) {
            if (liveIds.has(process.sessionId)) continue;
            await writeEvent({
              type: "session-status-changed",
              sessionId: process.sessionId,
              projectId: process.projectId,
              ownership: { owner: "none" },
              timestamp,
            });
          }
          for (const process of processes) {
            await writeEvent({
              type: "session-updated",
              sessionId: process.sessionId,
              projectId: process.projectId,
              timestamp,
            });
          }
        }
        // Set the writer synchronously with draining the buffer: newly arriving
        // events are appended to the same write chain after buffered events.
        for (const event of buffered.splice(0)) void writeEvent(event);
        writer = writeEvent;
        await closed;
      } finally {
        clearInterval(heartbeat);
        writer = null;
        subscription.cleanup();
      }
    });
  });

  app.post("/shutdown", async (c) => {
    let body: { abortActive?: boolean } = {};
    try {
      body = await c.req.json<{ abortActive?: boolean }>();
    } catch {
      // Empty body means detach/stop without aborting active work.
    }
    await controller.shutdown({ abortActive: body.abortActive === true });
    if (options.onShutdown) {
      setTimeout(() => void options.onShutdown?.(), 25);
    }
    return c.json({ shuttingDown: true });
  });

  return app;
}
