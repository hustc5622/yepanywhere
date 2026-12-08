import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgySwarmSnapshotResponseSchema,
  formatAgyModelLabel,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionDisplayReducer } from "../../src/display/SessionDisplayReducer.js";
import { AgySessionReader } from "../../src/sessions/agy-reader.js";
import { readAgyTranscriptTail } from "../../src/sessions/agy-store.js";
import {
  classifyAgySwarmRole,
  hasActiveAgySwarmWorkersSync,
  listActiveAgySwarmBackgroundWorkSync,
  readAgySwarmSnapshotSync,
  summarizeAgyMemberTranscriptSync,
} from "../../src/sessions/agy-swarm.js";

interface TestSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: unknown[]): unknown };
  close(): void;
}

function openWritableTestDb(dbPath: string): TestSqliteDb {
  const mod = (
    process as unknown as {
      getBuiltinModule: (name: string) => {
        DatabaseSync: new (path: string) => TestSqliteDb;
      };
    }
  ).getBuiltinModule("node:sqlite");
  return new mod.DatabaseSync(dbPath);
}

const COORD_ID = "11111111-1111-4111-8111-111111111111";
const WORKER_CARBON_ID = "22222222-2222-4222-8222-222222222222";
const WORKER_NEON_ID = "33333333-3333-4333-8333-333333333333";
const HELPER_CHILD_ID = "44444444-4444-4444-8444-444444444444";
const NARRATOR_ID = "55555555-5555-4555-8555-555555555555";
const SUBAGENT_ID = "66666666-6666-4666-8666-666666666666";
const UNRELATED_ID = "99999999-9999-4999-8999-999999999999";

function writeLines(filePath: string, rows: unknown[]) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(
    filePath,
    `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
    "utf8",
  );
}

function initSummariesDb(
  dataDir: string,
  rows: Array<{
    id: string;
    parentId?: string;
    cwd: string;
    title?: string;
    stepCount?: number;
    status?: string;
  }>,
) {
  const dbPath = join(dataDir, "conversation_summaries.db");
  const db = openWritableTestDb(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT NOT NULL DEFAULT '',
      title TEXT,
      preview TEXT,
      step_count INTEGER NOT NULL DEFAULT 1,
      last_modified_time TEXT,
      last_user_input_time TEXT,
      workspace_uris TEXT,
      status TEXT
    );
  `);
  const insert = db.prepare(`
    INSERT INTO conversation_summaries (
      conversation_id, parent_conversation_id, title, preview, step_count,
      last_modified_time, last_user_input_time, workspace_uris, status
    ) VALUES (?, ?, ?, '', ?, '2026-12-02 04:00:00+00:00', '2026-12-02 04:00:00+00:00', ?, ?)
  `);
  for (const row of rows) {
    insert.run(
      row.id,
      row.parentId ?? "",
      row.title ?? null,
      row.stepCount ?? 4,
      JSON.stringify([`file://${row.cwd}`]),
      row.status ?? "CASCADE_RUN_STATUS_IDLE",
    );
  }
  db.close();
}

describe("Antigravity native Swarm & Subagent support", () => {
  const tempDirs: string[] = [];
  const createTempDataDir = () => {
    const dir = mkdtempSync(join(tmpdir(), "yep-agy-swarm-test-"));
    tempDirs.push(dir);
    mkdirSync(join(dir, "brain"), { recursive: true });
    mkdirSync(join(dir, "conversations"), { recursive: true });
    return dir;
  };

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies business workers vs narrator/monitor auxiliary roles", () => {
    expect(classifyAgySwarmRole("w-carbon", { role: "worker" })).toEqual({
      role: "worker",
      isAuxiliaryRole: false,
    });
    expect(classifyAgySwarmRole("narrator", { role: "worker" })).toEqual({
      role: "narrator",
      isAuxiliaryRole: true,
    });
    expect(classifyAgySwarmRole("narrator-2", { role: "narrator" })).toEqual({
      role: "narrator",
      isAuxiliaryRole: true,
    });
    expect(classifyAgySwarmRole("monitor", { role: "worker" })).toEqual({
      role: "monitor",
      isAuxiliaryRole: true,
    });
  });

  it("reads swarm snapshot, channels, overview, quota errors, and active worker liveness", async () => {
    const dataDir = createTempDataDir();
    const swarmDir = join(
      dataDir,
      "brain",
      COORD_ID,
      ".system_generated",
      "swarm",
    );
    mkdirSync(swarmDir, { recursive: true });

    // Coordinator transcript (settled)
    writeLines(
      join(
        dataDir,
        "brain",
        COORD_ID,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: new Date().toISOString(),
          content: "<USER_REQUEST>/swarm run checks</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: new Date().toISOString(),
          model: "gemini-4-carbon-low",
          content: "Started swarm.",
        },
      ],
    );

    // Worker 1 (`w-carbon`): actively running a command (not yielded yet)
    const lastWorkerActivity = new Date(Date.now() - 120_000).toISOString();
    writeLines(
      join(
        dataDir,
        "brain",
        WORKER_CARBON_ID,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: lastWorkerActivity,
          model: "gemini-4-carbon-low",
          input_tokens: 1200,
          output_tokens: 60,
          tool_calls: [
            {
              name: "run_command",
              args: {
                CommandLine: "pnpm test",
                toolSummary: "Run unit tests",
              },
            },
          ],
        },
      ],
    );

    // Worker 2 (`w-neon`): stopped on a quota exhaustion error
    writeLines(
      join(
        dataDir,
        "brain",
        WORKER_NEON_ID,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "ERROR_MESSAGE",
          created_at: new Date().toISOString(),
          error: "RESOURCE_EXHAUSTED: You have exhausted your capacity (429)",
        },
      ],
    );

    // Auxiliary narrator (`narrator`) with oversized view.json (>64KB ignored) and valid swarm/view.json
    writeLines(
      join(
        dataDir,
        "brain",
        NARRATOR_ID,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          created_at: new Date().toISOString(),
          tool_calls: [{ name: "swarm_wait", args: { since: 2 } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          created_at: new Date().toISOString(),
          content: "{}",
        },
      ],
    );

    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Carbon + Neon Verification",
        members: {
          coordinator: {
            conversation_id: COORD_ID,
            role: "coordinator",
            applied_model: "gemini-4-carbon-low",
            last_read_seq: 3,
            killed: false,
          },
          "w-carbon": {
            conversation_id: WORKER_CARBON_ID,
            role: "worker",
            applied_model: "gemini-4-carbon-low",
            workspace_mode: "share",
            killed: false,
          },
          "w-neon": {
            conversation_id: WORKER_NEON_ID,
            role: "worker",
            applied_model: "gemini-4-neon-low",
            killed: false,
          },
          narrator: {
            conversation_id: NARRATOR_ID,
            role: "worker",
            applied_model: "gemini-4-carbon-low",
            killed: false,
          },
        },
      }),
      "utf8",
    );

    writeFileSync(
      join(swarmDir, "plan.json"),
      JSON.stringify({
        goal: { title: "Verify dual-model Swarm", line: "Split work cleanly" },
      }),
      "utf8",
    );
    writeFileSync(
      join(swarmDir, "view.json"),
      JSON.stringify({ headline: "1 worker running, 1 needs model switch" }),
      "utf8",
    );

    writeLines(join(swarmDir, "board.jsonl"), [
      {
        seq: 1,
        agent: "coordinator",
        text: "",
        control: { op: "create", channel: "backend", topic: "Server tests" },
      },
      {
        seq: 2,
        agent: "coordinator",
        channel: "backend",
        kind: "brief",
        text: "@w-carbon Run the server suite",
        time: "2026-12-02 12:00:01",
      },
      {
        seq: 3,
        agent: "w-carbon",
        channel: "backend",
        text: "@coordinator [done] All tests green",
        time: "2026-12-02 12:00:09",
      },
    ]);

    const snapshot = readAgySwarmSnapshotSync(COORD_ID, { dataDir });
    expect(snapshot).not.toBeNull();
    expect(() => AgySwarmSnapshotResponseSchema.parse(snapshot)).not.toThrow();
    expect(snapshot?.title).toBe("Carbon + Neon Verification");
    expect(snapshot?.active).toBe(true);
    expect(snapshot?.channels).toEqual(["main", "backend"]);
    expect(snapshot?.overview).toEqual({
      goal: { title: "Verify dual-model Swarm", line: "Split work cleanly" },
      headline: "1 worker running, 1 needs model switch",
    });

    expect(snapshot?.workers.map((w) => w.name)).toEqual([
      "w-carbon",
      "w-neon",
    ]);
    expect(snapshot?.auxiliaryMembers.map((m) => m.name)).toEqual(["narrator"]);

    const carbon = snapshot?.workers.find((w) => w.name === "w-carbon");
    expect(carbon?.modelDisplayName).toBe("Gemini 4 Carbon (Low)");
    expect(carbon?.state).toBe("working");
    expect(carbon?.activity).toBe("Run unit tests");
    expect(carbon?.workspaceMode).toBe("share");

    const neon = snapshot?.workers.find((w) => w.name === "w-neon");
    expect(neon?.modelDisplayName).toBe("Gemini 4 Neon (Low)");
    expect(neon?.state).toBe("waiting");
    expect(neon?.quotaExhausted).toBe(true);

    // Active worker keeps `hasPendingBackgroundWork` true
    expect(hasActiveAgySwarmWorkersSync(COORD_ID, dataDir)).toBe(true);
    const workerItem = listActiveAgySwarmBackgroundWorkSync(
      COORD_ID,
      dataDir,
    ).find((item) => item.id === `swarm:${WORKER_CARBON_ID}`);
    expect(workerItem?.lastActivityAt).toBe(lastWorkerActivity);
    expect(workerItem?.startedAt).toBeUndefined();

    // Incremental board slice (`sinceSeq`) respects `limit`
    const delta = readAgySwarmSnapshotSync(COORD_ID, {
      dataDir,
      sinceSeq: 2,
    });
    expect(delta?.boardMessages.map((m) => m.seq)).toEqual([3]);
    expect(delta?.hasEarlierMessages).toBe(true);
    const limitedDelta = readAgySwarmSnapshotSync(COORD_ID, {
      dataDir,
      sinceSeq: 1,
      limit: 1,
    });
    expect(limitedDelta?.boardMessages.map((m) => m.seq)).toEqual([3]);
    expect(limitedDelta?.hasEarlierMessages).toBe(true);

    // Once `w-carbon` is killed, background liveness settles to false even
    // though auxiliary `narrator` remains alive and parked in `swarm_wait`.
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Carbon + Neon Verification",
        members: {
          coordinator: {
            conversation_id: COORD_ID,
            role: "coordinator",
            last_read_seq: 3,
            killed: false,
          },
          "w-carbon": {
            conversation_id: WORKER_CARBON_ID,
            role: "worker",
            killed: true,
          },
          "w-neon": {
            conversation_id: WORKER_NEON_ID,
            role: "worker",
            killed: true,
          },
          narrator: {
            conversation_id: NARRATOR_ID,
            role: "narrator",
            killed: false,
          },
        },
      }),
      "utf8",
    );
    expect(hasActiveAgySwarmWorkersSync(COORD_ID, dataDir)).toBe(false);

    // Narrator parked in `swarm_wait` counts as yielded in `readAgyTranscriptTail`
    const narratorTail = await readAgyTranscriptTail(
      join(
        dataDir,
        "brain",
        NARRATOR_ID,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
    );
    expect(narratorTail?.yielded).toBe(true);

    // Brand-new worker without a transcript yet (even if `wake_mode` starts as `mentions`)
    // counts as working / active background work during the startup grace window.
    writeFileSync(
      join(swarmDir, "members.json"),
      JSON.stringify({
        title: "Fresh Worker Startup",
        members: {
          coordinator: {
            conversation_id: COORD_ID,
            role: "coordinator",
            killed: false,
          },
          "w-fresh": {
            conversation_id: "77777777-7777-4777-8777-777777777777",
            role: "worker",
            wake_mode: "mentions",
            killed: false,
          },
        },
      }),
      "utf8",
    );
    expect(hasActiveAgySwarmWorkersSync(COORD_ID, dataDir)).toBe(true);
    const freshSnap = readAgySwarmSnapshotSync(COORD_ID, { dataDir });
    expect(freshSnap?.workers[0]?.state).toBe("working");
  });

  it("resolves nested worker helpers, invoke_subagent children, and system assignment briefs", async () => {
    const dataDir = createTempDataDir();
    const projectPath = join(dataDir, "workspace");
    mkdirSync(projectPath, { recursive: true });

    initSummariesDb(dataDir, [
      { id: COORD_ID, cwd: projectPath, title: "Main Swarm Session" },
      { id: WORKER_CARBON_ID, parentId: COORD_ID, cwd: projectPath },
      { id: HELPER_CHILD_ID, parentId: WORKER_CARBON_ID, cwd: projectPath },
      {
        id: SUBAGENT_ID,
        parentId: COORD_ID,
        cwd: projectPath,
        title: "Researcher",
      },
      { id: UNRELATED_ID, cwd: "/tmp/other-project", title: "Other" },
    ]);

    // Coordinator spawns both a swarm worker and an invoke_subagent Task
    writeLines(
      join(
        dataDir,
        "brain",
        COORD_ID,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-02T03:00:00Z",
          content: "<USER_REQUEST>/swarm</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-02T03:00:02Z",
          model: "gemini-4-carbon-low",
          tool_calls: [
            {
              name: "swarm",
              args: {
                action: "title",
                title: "Nested Tree Test",
              },
            },
            {
              name: "swarm",
              args: {
                action: "add",
                name: "w-carbon",
                model: "gemini-4-carbon-low",
                brief: "Own parser module",
              },
            },
            {
              name: "invoke_subagent",
              args: {
                TypeName: "research",
                Role: "Docs Researcher",
                Prompt: "Check API docs",
              },
            },
          ],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-02T03:00:03Z",
          content: '{"status":"titled","title":"Nested Tree Test"}',
        },
        {
          step_index: 3,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-02T03:00:04Z",
          content: JSON.stringify({
            status: "added",
            name: "w-carbon",
            model: "gemini-4-carbon-low",
            model_display_name: "Gemini 4 Carbon (Low)",
            conversation_id: WORKER_CARBON_ID,
          }),
        },
        {
          step_index: 4,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-02T03:00:05Z",
          content: JSON.stringify({
            conversationId: SUBAGENT_ID,
            status: "launched",
          }),
        },
        {
          step_index: 5,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-02T03:00:10Z",
          model: "gemini-4-carbon-low",
          content: "Workers launched.",
        },
      ],
    );

    // Nested helper transcript: no USER_INPUT, only SYSTEM_MESSAGE doorbell + assignment
    writeLines(
      join(
        dataDir,
        "brain",
        HELPER_CHILD_ID,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-02T03:00:06Z",
          content:
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T03:00:06Z sender=system priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #1\n</SYSTEM_MESSAGE>",
        },
        {
          step_index: 1,
          type: "SYSTEM_MESSAGE",
          created_at: "2026-12-02T03:00:06Z",
          content:
            "The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T03:00:06Z sender=22222222-2222-4222-8222-222222222222 priority=MESSAGE_PRIORITY_HIGH content=You have just started. Your assignment:\n\nVerify edge cases in parser_test.ts.\n</SYSTEM_MESSAGE>",
        },
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-02T03:00:12Z",
          model: "gemini-4-neon-low",
          input_tokens: 800,
          output_tokens: 50,
          content: "Edge cases verified.",
        },
      ],
    );

    const reader = new AgySessionReader({ dataDir, projectPath });
    const mappings = await reader.getAgentMappings(COORD_ID);
    expect(mappings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolUseId: "agy-call-1-1",
          agentId: WORKER_CARBON_ID,
        }),
        expect.objectContaining({
          toolUseId: "agy-call-1-2",
          agentId: SUBAGENT_ID,
        }),
      ]),
    );

    // Grandchild helper is verified and readable via `getAgentSessionInTree`
    const grandchild = await reader.getAgentSessionInTree(
      HELPER_CHILD_ID,
      COORD_ID,
    );
    expect(grandchild).not.toBeNull();
    expect(grandchild?.status).toBe("completed");
    expect(grandchild?.messages).toHaveLength(2);
    expect(grandchild?.messages[0]).toMatchObject({
      type: "user",
      message: {
        role: "user",
        content: [
          {
            type: "text",
            text: expect.stringContaining(
              "Verify edge cases in parser_test.ts.",
            ),
          },
        ],
      },
    });

    // Unrelated conversation outside the tree is rejected
    const forbidden = await reader.getAgentSessionInTree(
      UNRELATED_ID,
      COORD_ID,
    );
    expect(forbidden).toBeNull();

    // Display reducer pins a single deduplicated `swarm` card outside the folded process row
    const loaded = await reader.getSession(
      COORD_ID,
      toUrlProjectId(projectPath),
    );
    const reducer = new SessionDisplayReducer(
      { sessionId: COORD_ID, branchScopeId: "main", epoch: "e1" },
      "agy",
      { foldSettled: true },
    );
    reducer.restore(loaded?.precomputedPiMessages?.messages ?? []);
    reducer.setRuntime("completed");
    const snap = reducer.snapshot();
    const swarmNodes = snap.nodes.filter(
      (n) => n.type === "segment" && n.segment.type === "swarm",
    );
    expect(swarmNodes).toHaveLength(1);
    expect(swarmNodes[0]).toMatchObject({
      type: "segment",
      segment: {
        type: "swarm",
        title: "Nested Tree Test",
        memberNames: ["w-carbon"],
        active: true,
      },
    });
  });

  it("surfaces settled tool ERROR steps after STEP_ERROR_SETTLE_MS even when polled earlier", () => {
    const dataDir = createTempDataDir();
    const errWorkerId = "88888888-8888-4888-8888-888888888888";
    writeLines(
      join(
        dataDir,
        "brain",
        errWorkerId,
        ".system_generated",
        "logs",
        "transcript_full.jsonl",
      ),
      [
        {
          step_index: 0,
          type: "GENERIC",
          status: "ERROR",
          error: "RESOURCE_EXHAUSTED: quota exceeded",
        },
      ],
    );

    const realNow = Date.now();
    const nowSpy = vi.spyOn(Date, "now");
    try {
      // Initial poll immediately after write: error is still unsettled
      nowSpy.mockReturnValue(realNow);
      const early = summarizeAgyMemberTranscriptSync(errWorkerId, dataDir);
      expect(early?.errorMessage).toBeUndefined();
      expect(early?.quotaExhausted).toBeUndefined();

      // Poll again >60s later without any file modification: cache must settle error
      nowSpy.mockReturnValue(realNow + 65_000);
      const settled = summarizeAgyMemberTranscriptSync(errWorkerId, dataDir);
      expect(settled?.errorMessage).toContain("RESOURCE_EXHAUSTED");
      expect(settled?.quotaExhausted).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("handles Object.prototype property names safely in formatAgyModelLabel", () => {
    expect(typeof formatAgyModelLabel("constructor")).toBe("string");
    expect(typeof formatAgyModelLabel("gemini-toString")).toBe("string");
  });
});
