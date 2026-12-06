import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it } from "vitest";
import { AgySessionReader } from "../../src/sessions/agy-reader.js";
import {
  agySessionIdFromWatchPath,
  annotateAgyReplyPhases,
  buildAgyPiSession,
  extractAgyPayloadCallIds,
  findAgySessionRecord,
  listAgySessionRecords,
  parseAgyTime,
  pickAgyWorkspace,
  readAgyTranscript,
  readAgyUserText,
} from "../../src/sessions/agy-store.js";
import {
  canonicalizeAgyToolName,
  cleanAgyToolOutput,
  normalizeAgyToolArguments,
  readAgyToolTiming,
} from "../../src/sessions/agy-tools.js";
import { convertPiSession } from "../../src/sessions/normalization.js";

function openSqlite() {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    | {
        DatabaseSync: new (
          path: string,
        ) => {
          exec(sql: string): void;
          prepare(sql: string): { run(...params: unknown[]): unknown };
          close(): void;
        };
      }
    | undefined;
  if (!sqlite) throw new Error("node:sqlite unavailable");
  return sqlite;
}

const SESSION_ID = "fddfa614-7d5b-4c2e-aa2a-fcc2793821a6";
const CHILD_ID = "11111111-2222-4333-8444-555555555555";
const EMPTY_ID = "e1bd2f4e-d2e6-46df-8ca2-cc6b65b57c16";

// Rows shaped like references/antigravity/probe transcript_full.jsonl.
const STEPS = [
  {
    step_index: 0,
    source: "USER_EXPLICIT",
    type: "USER_INPUT",
    status: "DONE",
    created_at: "2026-11-21T08:58:00Z",
    content:
      "<USER_REQUEST>\nCreate note.txt then run ls.\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nThe current local time is: x.\n</ADDITIONAL_METADATA>",
  },
  {
    step_index: 1,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-11-21T08:58:00Z",
    model: "gemini-3.8-flash-low",
    input_tokens: 2159,
    cache_read_tokens: 6631,
    output_tokens: 73,
    thinking: "Plan the two calls.",
    tool_calls: [
      {
        name: "write_file",
        args: { Content: "probe ok", Path: "/w/note.txt" },
      },
      {
        name: "run_command",
        args: { CommandLine: "ls -la", toolSummary: "List directory" },
      },
    ],
  },
  {
    step_index: 2,
    source: "MODEL",
    type: "GENERIC",
    status: "DONE",
    created_at: "2026-11-21T08:58:04Z",
    content:
      "Created At: 2026-11-21T16:58:04+08:00\nCompleted At: 2026-11-21T16:58:07+08:00\nCreated file.",
  },
  {
    step_index: 3,
    source: "MODEL",
    type: "GENERIC",
    status: "ERROR",
    created_at: "2026-11-21T08:58:04Z",
    error: "user denied permission to run command:\nls -la",
    content: "Created At: x\nEncountered error in step execution: denied",
  },
  {
    step_index: 4,
    source: "SYSTEM",
    type: "SYSTEM_MESSAGE",
    status: "DONE",
    created_at: "2026-11-21T09:00:09Z",
    content: "<SYSTEM_MESSAGE>background tasks stopped</SYSTEM_MESSAGE>",
  },
  {
    step_index: 5,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: "2026-11-21T09:00:10Z",
    model: "gemini-4-neon-high",
    content: "Done.",
  },
  {
    step_index: 6,
    source: "SYSTEM",
    type: "CHECKPOINT",
    status: "DONE",
    created_at: "2026-11-21T09:01:00Z",
    content: "# Resuming from a compaction",
  },
];

describe("agy store", () => {
  let dataDir: string;
  afterEach(async () => {
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
  });

  async function seed(): Promise<void> {
    dataDir = await mkdtemp(join(tmpdir(), "agy-store-"));
    await mkdir(join(dataDir, "conversations"), { recursive: true });
    const logs = join(
      dataDir,
      "brain",
      SESSION_ID,
      ".system_generated",
      "logs",
    );
    await mkdir(logs, { recursive: true });
    await writeFile(
      join(logs, "transcript_full.jsonl"),
      `${STEPS.map((step) => JSON.stringify(step)).join("\n")}\n{"step_index":`,
    );

    const { DatabaseSync } = openSqlite();
    const catalog = new DatabaseSync(
      join(dataDir, "conversation_summaries.db"),
    );
    catalog.exec(`CREATE TABLE conversation_summaries (
      conversation_id text PRIMARY KEY, title text NOT NULL DEFAULT '',
      preview text NOT NULL DEFAULT '', step_count integer NOT NULL DEFAULT 0,
      last_modified_time datetime NOT NULL, workspace_uris text NOT NULL,
      status text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '',
      last_user_input_time datetime NOT NULL)`);
    const insert = catalog.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    insert.run(
      SESSION_ID,
      "Write a note",
      "Write a note",
      7,
      "2026-11-21 09:01:00.123456+00:00",
      JSON.stringify(["file:///w"]),
      "CASCADE_RUN_STATUS_IDLE",
      "",
      "2026-11-21 08:58:00+00:00",
    );
    // Subagent runs and never-prompted sessions are not listed.
    insert.run(
      CHILD_ID,
      "child",
      "",
      3,
      "2026-11-21 09:02:00+00:00",
      JSON.stringify(["file:///w"]),
      "",
      SESSION_ID,
      "2026-11-21 09:02:00+00:00",
    );
    insert.run(
      EMPTY_ID,
      "",
      "",
      0,
      "0001-01-01 00:00:00+00:00",
      JSON.stringify(["file:///w"]),
      "",
      "",
      "0001-01-01 00:00:00+00:00",
    );
    catalog.close();

    const conversation = new DatabaseSync(
      join(dataDir, "conversations", `${SESSION_ID}.db`),
    );
    conversation.exec(
      "CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer, step_payload blob)",
    );
    const step = conversation.prepare(
      "INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)",
    );
    step.run(
      1,
      15,
      Buffer.from(
        "\u0012\u0018call_2435139212849124346\u0012\u0018call_2435139212849126127",
      ),
    );
    step.run(2, 132, Buffer.from("\u0012\u0018call_2435139212849124346"));
    step.run(3, 132, Buffer.from("\u0012\u0018call_2435139212849126127"));
    conversation.close();
  }

  it("lists root conversations with their workspace", async () => {
    await seed();
    const records = await listAgySessionRecords({ dataDir });
    expect(records.map((record) => record.sessionId)).toEqual([SESSION_ID]);
    expect(records[0]).toMatchObject({
      cwd: "/w",
      title: "Write a note",
      stepCount: 7,
      updatedAtMs: Date.parse("2026-11-21T09:01:00.123Z"),
    });
    expect(await findAgySessionRecord(CHILD_ID, { dataDir })).toBeNull();
  });

  it("projects steps into a Pi session with ACP tool ids", async () => {
    await seed();
    const record = await findAgySessionRecord(SESSION_ID, { dataDir });
    if (!record) throw new Error("record expected");
    const session = await readAgyTranscript(record);
    const summary = session?.entries.map((entry) =>
      entry.type === "message"
        ? {
            role: entry.message.role,
            ...("toolCallId" in entry.message
              ? {
                  toolCallId: entry.message.toolCallId,
                  isError: entry.message.isError,
                }
              : {}),
          }
        : { type: entry.type },
    );
    expect(summary).toEqual([
      { role: "user" },
      { role: "assistant" },
      {
        role: "toolResult",
        toolCallId: "call_2435139212849124346",
        isError: false,
      },
      {
        role: "toolResult",
        toolCallId: "call_2435139212849126127",
        isError: true,
      },
      { role: "assistant" },
      { type: "compaction" },
    ]);
    const user = session?.entries[0];
    expect(user?.type === "message" && user.message.content).toEqual([
      { type: "text", text: "Create note.txt then run ls." },
    ]);
    const assistant = session?.entries[1];
    if (assistant?.type !== "message" || assistant.message.role !== "assistant")
      throw new Error("assistant expected");
    expect(assistant.message.model).toBe("gemini-3.8-flash-low");
    expect(assistant.message.content).toEqual([
      { type: "thinking", thinking: "Plan the two calls." },
      {
        type: "toolCall",
        id: "call_2435139212849124346",
        name: "Write",
        arguments: {
          Content: "probe ok",
          Path: "/w/note.txt",
          file_path: "/w/note.txt",
          content: "probe ok",
        },
      },
      {
        type: "toolCall",
        id: "call_2435139212849126127",
        name: "Bash",
        arguments: {
          CommandLine: "ls -la",
          toolSummary: "List directory",
          command: "ls -la",
          description: "List directory",
        },
      },
    ]);
    const written = session?.entries[2];
    expect(
      written?.type === "message" &&
        written.message.role === "toolResult" &&
        written.message.content,
    ).toEqual([{ type: "text", text: "Created file." }]);
    // The result is stamped when the call ended and carries agy's own
    // call-to-result time, not the planner step's shared start.
    expect(written?.timestamp).toBe("2026-11-21T08:58:07.000Z");
    expect(
      written?.type === "message" &&
        written.message.role === "toolResult" &&
        written.message.durationMs,
    ).toBe(3000);
    const denied = session?.entries[3];
    expect(
      denied?.type === "message" &&
        denied.message.role === "toolResult" &&
        "durationMs" in denied.message,
    ).toBe(false);
  });

  it("falls back to synthesized ids without the conversation store", async () => {
    await seed();
    const record = await findAgySessionRecord(SESSION_ID, { dataDir });
    if (!record) throw new Error("record expected");
    const session = await readAgyTranscript({
      ...record,
      conversationDbPath: join(dataDir, "missing.db"),
    });
    const ids = session?.entries.flatMap((entry) =>
      entry.type === "message" && entry.message.role === "toolResult"
        ? [entry.message.toolCallId]
        : [],
    );
    expect(ids).toEqual(["agy-call-1-0", "agy-call-1-1"]);
  });

  it("summarizes sessions for a project", async () => {
    await seed();
    const reader = new AgySessionReader({ dataDir, projectPath: "/w" });
    const sessions = await reader.listSessions("p" as UrlProjectId);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      id: SESSION_ID,
      provider: "agy",
      title: "Write a note",
      createdAt: "2026-11-21T08:58:00.000Z",
    });
    const other = new AgySessionReader({ dataDir, projectPath: "/elsewhere" });
    expect(await other.listSessions("p" as UrlProjectId)).toEqual([]);
  });

  it("sizes the context meter by agy's compaction limit, not 1M", async () => {
    await seed();
    // A model-info cache that knows nothing falls back to agy's own table;
    // the reader must ask as provider "agy", not Pi's gateway defaults.
    const asked: (string | undefined)[] = [];
    const reader = new AgySessionReader({
      dataDir,
      projectPath: "/w",
      getContextWindow: (_model, provider) => {
        asked.push(provider);
        return undefined;
      },
    });
    const [summary] = await reader.listSessions("p" as UrlProjectId);
    // The fixture ends with a CHECKPOINT, so the fill is unknown but the
    // window is still reported (gemini-4-neon → 512K).
    expect(summary?.contextUsage).toMatchObject({
      contextWindow: 512_000,
      unknown: true,
    });
    expect(asked).toContain("agy");
    expect(asked).not.toContain("pi");
  });
});

describe("agy store helpers", () => {
  it("parses Go timestamps and the zero time", () => {
    expect(parseAgyTime("2026-11-21 08:58:04.649217+00:00")).toBe(
      Date.parse("2026-11-21T08:58:04.649Z"),
    );
    expect(parseAgyTime("0001-01-01 00:00:00+00:00")).toBeNull();
  });

  it("prefers the requested spelling of an aliased workspace", () => {
    expect(
      pickAgyWorkspace(JSON.stringify(["file:///private/tmp", "file:///tmp"])),
    ).toBe(process.platform === "darwin" ? "/tmp" : "/private/tmp");
    if (process.platform === "darwin") {
      // agy lists the two spellings in either order.
      expect(
        pickAgyWorkspace(
          JSON.stringify(["file:///tmp", "file:///private/tmp"]),
        ),
      ).toBe("/tmp");
    }
    expect(pickAgyWorkspace(JSON.stringify(["file:///a", "file:///b"]))).toBe(
      "/a",
    );
    expect(pickAgyWorkspace("not json")).toBeNull();
  });

  it("extracts the typed prompt and cleans tool output", () => {
    expect(
      readAgyUserText(
        "<USER_REQUEST>\nhi\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>x</USER_SETTINGS_CHANGE>",
      ),
    ).toBe("hi");
    expect(
      cleanAgyToolOutput(
        "Created At: a\nCompleted At: b\nCreated At: a\nCompleted At: b\nok\n",
      ),
    ).toBe("ok");
  });

  it("reads per-call timing from result bookkeeping lines", () => {
    expect(
      readAgyToolTiming(
        "Created At: 2026-11-22T23:48:53+08:00\nCompleted At: 2026-11-22T23:50:15+08:00\nCreated At: 2026-11-22T23:48:53+08:00\nCompleted At: 2026-11-22T23:50:15+08:00\nMade 1 replacement",
      ),
    ).toEqual({
      createdAtMs: Date.parse("2026-11-22T15:48:53Z"),
      completedAtMs: Date.parse("2026-11-22T15:50:15Z"),
      durationMs: 82_000,
    });
    // A background task has started but not ended.
    expect(
      readAgyToolTiming(
        "Created At: 2026-11-22T23:52:10+08:00\nTool is running as a background task",
      ),
    ).toEqual({ createdAtMs: Date.parse("2026-11-22T15:52:10Z") });
    expect(readAgyToolTiming("Created At: x\nok")).toEqual({});
    expect(readAgyToolTiming(undefined)).toEqual({});
  });

  it("maps watched paths to conversation ids", () => {
    expect(
      agySessionIdFromWatchPath(
        `/h/.gemini/antigravity-cli/brain/${SESSION_ID}/.system_generated/logs/transcript_full.jsonl`,
      ),
    ).toBe(SESSION_ID);
    expect(
      agySessionIdFromWatchPath(
        `${SESSION_ID}/.system_generated/logs/transcript_full.jsonl`,
      ),
    ).toBe(SESSION_ID);
    expect(agySessionIdFromWatchPath("/h/other/file")).toBeNull();
  });

  it("extracts numeric and alphanumeric protobuf call ids without trailing tag bytes", () => {
    const first = "call_01AbCdEfGhIjKlMnOpQr";
    const second = "toolu_01XyZ987654321_abc";
    const payload = Buffer.concat([
      Buffer.from([0x12, first.length]),
      Buffer.from(first, "utf8"),
      // Field 6 wire type 2 tag is 0x32 ('2'), an ASCII digit right after the id!
      Buffer.from([0x32, second.length]),
      Buffer.from(second, "utf8"),
      Buffer.from([0x32, 0x01, 0x78]),
    ]);
    expect(extractAgyPayloadCallIds(payload)).toEqual([first, second]);
  });

  it("ignores snake_case tool names like call_mcp_tool and embedded fallback ids", () => {
    const first = "call_18374649028957449318";
    const toolName = "call_mcp_tool";
    const second = "call_18374649028957447303";
    const argText = "unrelated text mentioning call_9999999999999999999";
    const payload = Buffer.concat([
      Buffer.from([0x12, first.length]),
      Buffer.from(first, "utf8"),
      Buffer.from([0x1a, toolName.length]),
      Buffer.from(toolName, "utf8"),
      Buffer.from([0x22, argText.length]),
      Buffer.from(argText, "utf8"),
      Buffer.from([0x12, second.length]),
      Buffer.from(second, "utf8"),
    ]);
    expect(extractAgyPayloadCallIds(payload)).toEqual([first, second]);
  });

  it("recovers ACP call ids from following GENERIC steps when PLANNER_RESPONSE omits them", async () => {
    const piSession = await buildAgyPiSession(
      [
        {
          stepIndex: 1,
          type: "PLANNER_RESPONSE",
          media: [],
          toolCalls: [
            { name: "call_mcp_tool", args: { ServerName: "lark" } },
            { name: "read_file", args: { Path: "/w/a.ts" } },
          ],
        },
        {
          stepIndex: 2,
          type: "SYSTEM_MESSAGE",
          status: "DONE",
          content: "<SYSTEM_MESSAGE>noop</SYSTEM_MESSAGE>",
          media: [],
          toolCalls: [],
        },
        {
          stepIndex: 3,
          type: "GENERIC",
          status: "DONE",
          content: "mcp ok",
          media: [],
          toolCalls: [],
        },
        {
          stepIndex: 4,
          type: "GENERIC",
          status: "DONE",
          content: "file ok",
          media: [],
          toolCalls: [],
        },
      ],
      { sessionId: SESSION_ID, cwd: "/w", createdAtMs: 1_000 },
      new Map([
        [1, []],
        [3, ["call_3000018869510623064"]],
        [4, ["call_3000018869510623065"]],
      ]),
    );
    const assistant = piSession.entries[0];
    expect(
      assistant?.type === "message" &&
        assistant.message.role === "assistant" &&
        assistant.message.content
          .filter((b) => b.type === "toolCall")
          .map((b) => b.id),
    ).toEqual(["call_3000018869510623064", "call_3000018869510623065"]);
    const results = piSession.entries
      .slice(1)
      .map((entry) =>
        entry.type === "message" && entry.message.role === "toolResult"
          ? entry.message.toolCallId
          : null,
      );
    expect(results).toEqual([
      "call_3000018869510623064",
      "call_3000018869510623065",
    ]);
  });

  it("adapts edit_file and update_steps and preserves GENERIC media images", async () => {
    expect(canonicalizeAgyToolName("edit_file")).toBe("Edit");
    expect(
      normalizeAgyToolArguments("edit_file", {
        Path: "/w/src/a.ts",
        Target: "oldLine",
        Replacement: "",
      }),
    ).toMatchObject({
      file_path: "/w/src/a.ts",
      old_string: "oldLine",
      new_string: "",
    });

    expect(canonicalizeAgyToolName("update_steps")).toBe("UpdatePlan");
    expect(
      normalizeAgyToolArguments("update_steps", {
        steps: [
          { title: "Step one", status: "done" },
          { title: "Step two", status: "in_progress" },
          { title: "Step three", status: "skipped" },
        ],
      }),
    ).toMatchObject({
      plan: [
        { step: "Step one", status: "completed" },
        { step: "Step two", status: "in_progress" },
        { step: "Step three (skipped)", status: "pending" },
      ],
    });

    const piSession = await buildAgyPiSession(
      [
        {
          stepIndex: 1,
          type: "PLANNER_RESPONSE",
          media: [],
          toolCalls: [{ name: "read_file", args: { Path: "/w/shot.png" } }],
        },
        {
          stepIndex: 2,
          type: "GENERIC",
          status: "DONE",
          content:
            "Created At: 2026-11-21T16:58:04+08:00\nCompleted At: 2026-11-21T16:58:05+08:00\n",
          media: [{ mimeType: "image/png", uri: "file:///w/shot.png" }],
          toolCalls: [],
        },
      ],
      { sessionId: SESSION_ID, cwd: "/w", createdAtMs: 1_000 },
      new Map(),
      { deferMedia: true },
    );
    const toolResult = piSession.entries[1];
    expect(
      toolResult?.type === "message" &&
        toolResult.message.role === "toolResult" &&
        toolResult.message.content,
    ).toEqual([
      { type: "image", data: "", mimeType: "image/png", deferred: true },
    ]);
  });
});

describe("agy reply phases", () => {
  const assistant = (uuid: string, content: unknown[]) =>
    ({
      type: "assistant",
      uuid,
      message: { role: "assistant", content },
    }) as never;

  it("keeps replies to the user outside the folded work", () => {
    const messages = annotateAgyReplyPhases([
      // Pause while background tasks run: text, no tool call.
      assistant("agy-step-102", [
        { type: "text", text: "Running both checks." },
      ]),
      // Report next to a question.
      assistant("agy-step-153", [
        { type: "text", text: "Report…" },
        { type: "tool_use", id: "c1", name: "AskUserQuestion", input: {} },
      ]),
      // Narration of ordinary work.
      assistant("agy-step-155", [
        { type: "text", text: "Let me check the migrations." },
        { type: "tool_use", id: "c2", name: "Bash", input: {} },
      ]),
      // Longer single-paragraph narration still belongs to the work fold.
      assistant("agy-step-158", [
        {
          type: "text",
          text: "已完成 2026 最新 16GB 显卡适配开源模型盘点与全谱系量化技术底层机制梳理，接下来整合本轮全部 30+ 组真机实测数据，输出完整技术报告与选型手册。",
        },
        { type: "tool_use", id: "c2b", name: "Write", input: {} },
      ]),
      // Structured explanation answering a user question while also kicking off tools.
      assistant("agy-step-159", [
        {
          type: "text",
          text: [
            "先直接揭晓为什么 `Qwen3.6-35B-A3B` 表现突出：",
            "1. **双重降维架构**：35B 总参每步仅激活 3B 稀疏专家，同时 75% 层采用 Gated DeltaNet 线性注意力，256K KV 缓存缩减四分之三；",
            "2. **真机实测表现**：满血 256K 下 Decode 仍达 42.4 tok/s，三针检索全中且无页抖动悬崖。",
            "",
            "---",
            "",
            "接下来开始清理过渡权重并同步注册表。",
          ].join("\n"),
        },
        { type: "tool_use", id: "c2c", name: "Read", input: {} },
      ]),
      // Tool-only and thinking-only steps.
      assistant("agy-step-156", [
        { type: "tool_use", id: "c3", name: "Read", input: {} },
      ]),
      assistant("agy-step-157", [{ type: "thinking", thinking: "hmm" }]),
      // Not an agy step id (live stream rows).
      assistant("live-1", [{ type: "text", text: "streamed" }]),
    ]) as Array<{ uuid: string; codexMessagePhase?: string }>;
    expect(
      messages.map((message) => [message.uuid, message.codexMessagePhase]),
    ).toEqual([
      ["agy-step-102", "final_answer"],
      ["agy-step-153", "final_answer"],
      ["agy-step-155", undefined],
      ["agy-step-158", undefined],
      ["agy-step-159", "final_answer"],
      ["agy-step-156", undefined],
      ["agy-step-157", undefined],
      ["live-1", undefined],
    ]);
  });

  it("extracts user-facing ArtifactMetadata and heading titles from file tools", () => {
    const created = normalizeAgyToolArguments("write_file", {
      Path: "/tmp/brain/c1/quant_report.md",
      Content: [
        "```python",
        "# comment inside code fence",
        "```",
        "# **本地大模型量化技术全景报告**",
        "",
        "Body...",
      ].join("\n"),
      ArtifactMetadata: {
        UserFacing: true,
        Summary: "涵盖 Q3_K 与 IQ3 底层原理及 16GB 显卡模型选型。",
        RequestFeedback: false,
      },
    });
    expect(created.artifact).toEqual({
      userFacing: true,
      title: "本地大模型量化技术全景报告",
      summary: "涵盖 Q3_K 与 IQ3 底层原理及 16GB 显卡模型选型。",
      requestFeedback: false,
    });

    const appended = normalizeAgyToolArguments("write_file", {
      Path: "/tmp/brain/c1/quant_report.md",
      Append: true,
      Content: "\n## 五、附录\n",
      ArtifactMetadata: JSON.stringify({
        UserFacing: true,
        Summary: "已追加 18 款入库模型标定总表。",
        RequestFeedback: false,
      }),
    });
    expect(appended.artifact).toEqual({
      userFacing: true,
      summary: "已追加 18 款入库模型标定总表。",
      updated: true,
      requestFeedback: false,
    });

    const internalOnly = normalizeAgyToolArguments("write_file", {
      Path: "/tmp/brain/c1/scratch/helper.py",
      Content: "# not an artifact",
      ArtifactMetadata: {
        UserFacing: false,
        Summary: "internal scratch",
        RequestFeedback: false,
      },
    });
    expect(internalOnly.artifact).toBeUndefined();
  });

  it("ignores call_mcp_tool and stray call_<digits> in args while aligning parallel batch call IDs", async () => {
    const protoString = (s: string) =>
      Buffer.concat([Buffer.from([s.length]), Buffer.from(s, "latin1")]);
    const plannerPayload = Buffer.concat([
      protoString("call_8062047885158597401"),
      protoString("call_8062047885158596884"),
      protoString("call_mcp_tool"),
      // Stray literal inside tool arguments that does not appear on any GENERIC result step:
      protoString("call_999999999999"),
      protoString("call_8062047885158600463"),
      protoString("call_mcp_tool"),
      protoString("call_8062047885158599946"),
      protoString("call_mcp_tool"),
    ]);
    const extracted = extractAgyPayloadCallIds(plannerPayload);
    expect(extracted).not.toContain("call_mcp_tool");

    const session = await buildAgyPiSession(
      [
        {
          stepIndex: 0,
          type: "USER_INPUT",
          content: "<USER_REQUEST>verify</USER_REQUEST>",
          media: [],
          toolCalls: [],
        },
        {
          stepIndex: 1,
          type: "PLANNER_RESPONSE",
          media: [],
          toolCalls: [
            { name: "update_steps", args: { steps: [] } },
            {
              name: "call_mcp_tool",
              args: { ServerName: "lark", ToolName: "doc_raw" },
            },
            {
              name: "call_mcp_tool",
              args: { ServerName: "lark", ToolName: "block_list" },
            },
            {
              name: "call_mcp_tool",
              args: { ServerName: "lark", ToolName: "wiki_list" },
            },
          ],
        },
        {
          stepIndex: 2,
          type: "GENERIC",
          status: "DONE",
          content: "OK",
          media: [],
          toolCalls: [],
        },
        {
          stepIndex: 3,
          type: "GENERIC",
          status: "DONE",
          content: "ok",
          media: [],
          toolCalls: [],
        },
        {
          stepIndex: 4,
          type: "GENERIC",
          status: "DONE",
          content: "ok",
          media: [],
          toolCalls: [],
        },
        {
          stepIndex: 5,
          type: "GENERIC",
          status: "DONE",
          content: "ok",
          media: [],
          toolCalls: [],
        },
      ],
      { sessionId: SESSION_ID, cwd: "/w", createdAtMs: 1_000 },
      new Map([
        [1, extracted],
        [2, ["call_8062047885158597401"]],
        [3, ["call_8062047885158596884"]],
        [4, ["call_8062047885158600463"]],
        [5, ["call_8062047885158599946"]],
      ]),
    );

    const plannerEntry = session.entries[1];
    expect(
      plannerEntry?.type === "message" &&
        plannerEntry.message.role === "assistant" &&
        plannerEntry.message.content.flatMap((b) =>
          b.type === "toolCall" ? [b.id] : [],
        ),
    ).toEqual([
      "call_8062047885158597401",
      "call_8062047885158596884",
      "call_8062047885158600463",
      "call_8062047885158599946",
    ]);
  });

  it("replays structured AskUserQuestion results with option labels and custom answers", async () => {
    const session = await buildAgyPiSession(
      [
        {
          stepIndex: 0,
          type: "USER_INPUT",
          content: "<USER_REQUEST>ask me</USER_REQUEST>",
          media: [],
          toolCalls: [],
        },
        {
          stepIndex: 1,
          type: "PLANNER_RESPONSE",
          media: [],
          toolCalls: [
            {
              name: "ask_question",
              args: {
                questions: [
                  {
                    question: "Preferred mode?",
                    options: ["Mode A", "Mode B"],
                    is_multi_select: false,
                  },
                ],
              },
            },
          ],
        },
        {
          stepIndex: 2,
          type: "GENERIC",
          status: "DONE",
          content:
            'Created At: 2026-12-06T07:15:00Z\nCompleted At: 2026-12-06T07:15:05Z\n{"q1":"2"}',
          media: [],
          toolCalls: [],
        },
      ],
      { sessionId: SESSION_ID, cwd: "/w", createdAtMs: 1_000 },
      new Map(),
    );

    const converted = convertPiSession(session);
    const resultMsg = converted.messages.find(
      (m) => m.tool_use_id === "agy-call-1-0",
    );
    expect(resultMsg?.toolUseResult).toEqual({
      questions: [
        {
          id: "q1",
          question: "Preferred mode?",
          header: "Question",
          options: [
            { label: "Mode A", description: "" },
            { label: "Mode B", description: "" },
          ],
          multiSelect: false,
        },
      ],
      answers: { q1: "Mode B" },
    });
  });

  it("splits persisted model tiers, marks cancelled/swarm_wait statuses, and advances settled final timestamp", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "agy-meta-"));
    try {
      const sqlite = openSqlite();
      const db = new sqlite.DatabaseSync(
        join(tempDir, "conversation_summaries.db"),
      );
      db.exec(`CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        step_count INTEGER,
        last_modified_time TEXT,
        last_user_input_time TEXT,
        workspace_uris TEXT,
        status TEXT,
        parent_conversation_id TEXT
      )`);
      const insert = db.prepare(
        "INSERT INTO conversation_summaries VALUES (?, ?, '', ?, ?, ?, ?, ?, '')",
      );
      const idDone = "aaaaaaaa-1111-4111-8111-111111111111";
      const idCancelled = "bbbbbbbb-2222-4222-8222-222222222222";
      const idSwarmWait = "cccccccc-3333-4333-8333-333333333333";

      insert.run(
        idDone,
        "Done session",
        2,
        "2026-12-06 07:15:25+00:00",
        "2026-12-06 07:13:40+00:00",
        JSON.stringify(["file:///w"]),
        "CASCADE_RUN_STATUS_IDLE",
      );
      insert.run(
        idCancelled,
        "Cancelled session",
        2,
        "2026-12-06 07:20:00+00:00",
        "2026-12-06 07:19:50+00:00",
        JSON.stringify(["file:///w"]),
        "CASCADE_RUN_STATUS_CANCELED",
      );
      insert.run(
        idSwarmWait,
        "Swarm waiting",
        3,
        "2026-12-06 07:30:00+00:00",
        "2026-12-06 07:29:00+00:00",
        JSON.stringify(["file:///w"]),
        "CASCADE_RUN_STATUS_IDLE",
      );
      db.close();

      const writeSteps = async (id: string, rows: unknown[]) => {
        const logDir = join(tempDir, "brain", id, ".system_generated", "logs");
        await mkdir(logDir, { recursive: true });
        await writeFile(
          join(logDir, "transcript_full.jsonl"),
          `${rows.map((r) => JSON.stringify(r)).join("\n")}\n`,
        );
      };

      await writeSteps(idDone, [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-06T07:13:40Z",
          content: "<USER_REQUEST>hi</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-06T07:15:21Z",
          model: "gemini-4-neon-high",
          content: "Final answer.",
        },
      ]);
      await writeSteps(idCancelled, [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-06T07:19:50Z",
          content: "<USER_REQUEST>stop</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-06T07:19:55Z",
          model: "gpt-oss-120b-medium",
          tool_calls: [
            { name: "run_command", args: { CommandLine: "sleep 5" } },
          ],
        },
      ]);
      await writeSteps(idSwarmWait, [
        {
          step_index: 0,
          type: "USER_INPUT",
          created_at: "2026-12-06T07:29:00Z",
          content: "<USER_REQUEST>/swarm go</USER_REQUEST>",
        },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: "2026-12-06T07:29:10Z",
          tool_calls: [{ name: "swarm_wait", args: { since: 1 } }],
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          created_at: "2026-12-06T07:30:00Z",
          content: "New message",
        },
      ]);

      const reader = new AgySessionReader({
        dataDir: tempDir,
        projectPath: "/w",
      });
      const list = await reader.listSessions("p" as UrlProjectId);
      const byId = new Map(list.map((s) => [s.id, s]));

      expect(byId.get(idDone)).toMatchObject({
        model: "gemini-4-neon",
        reasoningEffort: "high",
        lastTurnStatus: "completed",
        source: "cli",
      });
      expect(byId.get(idCancelled)).toMatchObject({
        model: "gpt-oss-120b-medium",
        reasoningEffort: undefined,
        lastTurnStatus: "interrupted",
      });
      expect(byId.get(idSwarmWait)?.lastTurnStatus).toBe("completed");

      const loadedDone = await reader.getSession(idDone, "p" as UrlProjectId);
      expect(
        loadedDone?.precomputedPiMessages?.messages.at(-1)?.timestamp,
      ).toBe("2026-12-06T07:15:25.000Z");
      // Raw PiSessionContent keeps original step created_at for edit-fork matching.
      expect(
        loadedDone?.data.provider === "agy" &&
          loadedDone.data.session.activeEntries.at(-1)?.timestamp,
      ).toBe("2026-12-06T07:15:21.000Z");
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});
