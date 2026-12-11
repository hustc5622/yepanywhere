import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgyProvider } from "../../../src/sdk/providers/agy.js";
import type { AgentSession, SDKMessage } from "../../../src/sdk/types.js";

const SESSION = "5940bac3-fc12-4736-acc7-4f9b98076acc";

/**
 * `agy acp` modelled on the real trace (references/antigravity/probe/step7):
 * the prompt starts a background command and resolves `end_turn`; when the
 * command finishes agy wakes itself (`SYSTEM_MESSAGE`), streams the reply
 * with no prompt in flight, and sends no end-of-turn signal. The transcript
 * is the only record of where that turn ends.
 */
const FAKE_AGY = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const sid = "${SESSION}";
const dir = path.join(process.env.FAKE_AGY_DATA, "brain", sid, ".system_generated", "logs");
fs.mkdirSync(dir, { recursive: true });
const transcript = path.join(dir, "transcript_full.jsonl");
let step = 0;
const write = (type, extra = {}) => fs.appendFileSync(transcript, JSON.stringify({ step_index: step++, source: "MODEL", type, status: "DONE", created_at: new Date().toISOString(), ...extra }) + "\n");
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const update = (u) => send({ method: "session/update", params: { sessionId: sid, update: u } });
const chunk = (text) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let wakeHold = 0;
let steerId = null;
let cancelled = false;
async function wake() {
  update({ sessionUpdate: "tool_call_update", toolCallId: "call_bg", status: "completed", rawOutput: { output: "BG_DONE_42" } });
  write("SYSTEM_MESSAGE", { source: "SYSTEM" });
  await sleep(300 + wakeHold);
  if (cancelled) return;
  chunk("The background task finished.");
  write("PLANNER_RESPONSE", { content: "The background task finished." });
  if (steerId !== null) {
    send({ id: steerId, result: { stopReason: "end_turn" } });
    steerId = null;
  }
}
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "session/cancel") { cancelled = true; continue; }
    if (msg.id === undefined) continue;
    if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: sid } });
    else if (msg.method === "session/prompt") {
      const text = msg.params.prompt.map((b) => b.text ?? "").join("");
      if (text === "cancel-me") {
        // A cancelled turn leaves its call open; agy never reports on it.
        update({ sessionUpdate: "tool_call", toolCallId: "call_cancel", status: "in_progress", title: "sleep", rawInput: { CommandLine: "sleep 60" } });
        send({ id: msg.id, result: { stopReason: "cancelled" } });
      } else if (text === "sync-unclosed") {
        // A synchronous tool whose terminal update was missed must not stay in openCalls after end_turn.
        update({ sessionUpdate: "tool_call", toolCallId: "call_sync_read", status: "in_progress", title: "read_file", rawInput: { Path: "/tmp/a.txt" } });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (text === "cancelled-tool") {
        // A tool explicitly cancelled during the turn must be cleared from openCalls.
        update({ sessionUpdate: "tool_call", toolCallId: "call_bg_cancelled", status: "in_progress", title: "sleep", rawInput: { CommandLine: "sleep 60" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "call_bg_cancelled", status: "cancelled" });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
      } else if (text === "bg-task-completed-update") {
        // Real agy pattern for backgrounded commands / schedule / invoke_subagent:
        // ACP emits tool_call_update(status: "completed") immediately with the task id,
        // then later wakes the agent via SYSTEM_MESSAGE.
        write("USER_INPUT", { source: "USER_EXPLICIT", content: "<USER_REQUEST>bg</USER_REQUEST>" });
        update({ sessionUpdate: "tool_call", toolCallId: "call_bg_imm", status: "in_progress", title: "Run run_command", rawInput: { CommandLine: "sleep 2" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: "call_bg_imm", status: "completed", rawOutput: { output: "Tool is running as a background task with task id: /tmp/brain/task-21" } });
        chunk("Waiting on task-21.");
        write("PLANNER_RESPONSE", { content: "Waiting on task-21." });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
        setTimeout(async () => {
          write("SYSTEM_MESSAGE", { source: "SYSTEM", content: "\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-06T07:14:00Z sender=/tmp/brain/task-21 priority=HIGH content=Task finished\n</SYSTEM_MESSAGE>" });
          await sleep(150);
          chunk("task-21 done.");
          write("PLANNER_RESPONSE", { content: "task-21 done." });
        }, 700);
      } else if (text === "subagent-same-turn") {
        const child = "cca3ad2f-e64f-430d-85ce-6c99960ba276";
        write("USER_INPUT", { source: "USER_EXPLICIT", content: "<USER_REQUEST>subagent-same-turn</USER_REQUEST>" });
        update({ sessionUpdate: "tool_call", toolCallId: "call_sub_1", name: "invoke_subagent", status: "in_progress", title: "Launch subagent", rawInput: { TypeName: "self", Role: "Writer", Prompt: "Write doc" } });
        // Real agy emits empty live output on invoke_subagent completion; the conversationId only lands in GENERIC on disk.
        update({ sessionUpdate: "tool_call_update", toolCallId: "call_sub_1", status: "completed", rawOutput: {} });
        write("PLANNER_RESPONSE", { tool_calls: [{ name: "invoke_subagent", args: { TypeName: "self", Role: "Writer", Prompt: "Write doc" } }] });
        write("GENERIC", { status: "DONE", content: "Created At: 2026-12-10T06:50:42Z\nCompleted At: 2026-12-10T06:50:51Z\nCreated the following subagent:\n{\n  \"conversationId\": \"" + child + "\"\n}" });
        chunk("Subagent launched.");
        write("PLANNER_RESPONSE", { content: "Subagent launched." });
        // Bridged subagent MCP tool calls stream under the parent sessionId with <childId>:<callId>.
        update({ sessionUpdate: "tool_call", toolCallId: child + ":call_child_mcp_1", name: "call_mcp_tool", status: "in_progress", title: "Create blocks", rawInput: { ServerName: "lark", ToolName: "docx_create" } });
        update({ sessionUpdate: "tool_call_update", toolCallId: child + ":call_child_mcp_1", status: "completed", rawOutput: { output: "ok" } });
        write("SYSTEM_MESSAGE", { source: "SYSTEM", content: "\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T07:20:10Z sender=" + child + " priority=HIGH content=Doc written\n</SYSTEM_MESSAGE>" });
        chunk("Final summary.");
        write("PLANNER_RESPONSE", { content: "Final summary." });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
        // Trailing idle subagent tool call (e.g. Swarm worker while parent is idle) must not open an agentTurn.
        setTimeout(() => {
          update({ sessionUpdate: "tool_call", toolCallId: child + ":call_child_idle_2", name: "call_mcp_tool", status: "in_progress", title: "Idle worker call", rawInput: { ServerName: "lark", ToolName: "docx_get" } });
          update({ sessionUpdate: "tool_call_update", toolCallId: child + ":call_child_idle_2", status: "completed", rawOutput: { output: "done" } });
        }, 120);
      } else if (text.startsWith("start")) {
        wakeHold = text === "start-slow" ? 2500 : 0;
        write("USER_INPUT", { source: "USER_EXPLICIT", content: "<USER_REQUEST>" + text + "</USER_REQUEST>" });
        update({ sessionUpdate: "tool_call", toolCallId: "call_bg", status: "in_progress", title: "sleep", rawInput: { CommandLine: "sleep 1 && echo BG_DONE_42" } });
        write("PLANNER_RESPONSE", { tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 1" } }] });
        write("GENERIC", { status: "RUNNING", content: "Tool is running as a background task" });
        chunk("Started.");
        write("PLANNER_RESPONSE", { content: "Started." });
        send({ id: msg.id, result: { stopReason: "end_turn" } });
        // Observed in the real trace: the last chunks can trail the response.
        setTimeout(() => chunk(" (trailing)"), 100);
        setTimeout(wake, 400);
      } else {
        // A prompt sent while agy works joins the running turn and resolves
        // when that turn ends.
        steerId = msg.id;
      }
    } else send({ id: msg.id, result: {} });
  }
});
`;

describe("agy agent-initiated turns", () => {
  let dir: string;
  let agyPath: string;
  let session: AgentSession | undefined;

  beforeEach(async () => {
    vi.stubEnv("YEP_AGY_PROXY", "");
    dir = await mkdtemp(join(tmpdir(), "agy-wake-"));
    agyPath = join(dir, "agy");
    await writeFile(agyPath, FAKE_AGY);
    await chmod(agyPath, 0o755);
    await mkdir(join(dir, "data"), { recursive: true });
    vi.stubEnv("FAKE_AGY_DATA", join(dir, "data"));
  });

  afterEach(async () => {
    session?.abort();
    session = undefined;
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  async function start(): Promise<SDKMessage[]> {
    const provider = new AgyProvider({ agyPath, dataDir: join(dir, "data") });
    session = await provider.startSession({
      cwd: dir,
      permissionMode: "default",
    });
    const seen: SDKMessage[] = [];
    const iterator = session.iterator;
    void (async () => {
      for (;;) {
        const next = await iterator.next();
        if (next.done) return;
        seen.push(next.value);
      }
    })();
    return seen;
  }

  const markers = (seen: SDKMessage[]) =>
    seen.flatMap((m) => {
      if (m.type === "result") return [`result:${m.turnStatus}`];
      if (m.type === "user" && typeof m.uuid === "string")
        return Array.isArray(m.message?.content) &&
          m.message.content.some(
            (b: { type?: string }) => b.type === "tool_result",
          )
          ? ["tool_result"]
          : ["user"];
      if (m.type === "system" && m.subtype === "turn_started")
        return ["turn_started"];
      return [];
    });

  it("reports a background-task wake-up as its own turn", async () => {
    const seen = await start();
    session?.queue.push({ text: "start", uuid: "client-1" });
    await vi.waitFor(
      () => {
        expect(seen.filter((m) => m.type === "result")).toHaveLength(2);
      },
      { timeout: 10_000 },
    );
    expect(markers(seen)).toEqual([
      "user",
      "result:completed",
      "turn_started",
      "tool_result",
      "result:completed",
    ]);
    expect(
      seen.find((m) => m.type === "system" && m.subtype === "turn_started"),
    ).toMatchObject({ origin: "agent", session_id: SESSION });
    // The background command finished: nothing keeps the idle process now.
    expect(session?.hasPendingBackgroundWork?.()).toBe(false);
    // The finishing reply streamed inside the woken turn.
    const lastUser = seen.findLastIndex((m) => m.type === "result");
    const wokenText = seen
      .slice(0, lastUser)
      .filter((m) => m.type === "assistant")
      .map((m) => JSON.stringify(m.message?.content));
    expect(wokenText.some((t) => t.includes("background task finished"))).toBe(
      true,
    );
  }, 20_000);

  it("keeps the process while a background command is still running", async () => {
    const seen = await start();
    session?.queue.push({ text: "start-slow", uuid: "client-1" });
    await vi.waitFor(
      () => expect(seen.filter((m) => m.type === "result")).toHaveLength(1),
      { timeout: 10_000 },
    );
    expect(session?.hasPendingBackgroundWork?.()).toBe(true);
  }, 20_000);

  it("does not keep a cancelled turn's open call as background work", async () => {
    const seen = await start();
    session?.queue.push({ text: "cancel-me", uuid: "client-1" });
    await vi.waitFor(
      () => expect(seen.filter((m) => m.type === "result")).toHaveLength(1),
      { timeout: 10_000 },
    );
    expect(markers(seen).at(-1)).toBe("result:interrupted");
    expect(session?.hasPendingBackgroundWork?.()).toBe(false);
  }, 20_000);

  it("drops unclosed synchronous tools and cancelled calls on end_turn", async () => {
    const seen = await start();
    session?.queue.push({ text: "sync-unclosed", uuid: "client-sync" });
    await vi.waitFor(
      () => expect(seen.filter((m) => m.type === "result")).toHaveLength(1),
      { timeout: 10_000 },
    );
    expect(session?.hasPendingBackgroundWork?.()).toBe(false);

    session?.queue.push({ text: "cancelled-tool", uuid: "client-cancelled" });
    await vi.waitFor(
      () => expect(seen.filter((m) => m.type === "result")).toHaveLength(2),
      { timeout: 10_000 },
    );
    expect(session?.hasPendingBackgroundWork?.()).toBe(false);
  }, 20_000);

  it("lets a prompt join a turn agy started and end with it", async () => {
    const seen = await start();
    session?.queue.push({ text: "start-slow", uuid: "client-1" });
    await vi.waitFor(() => expect(markers(seen)).toContain("turn_started"), {
      timeout: 10_000,
    });
    await expect(
      session?.steer?.({ text: "also say hi", uuid: "client-2" }),
    ).resolves.toEqual({ accepted: true });
    await vi.waitFor(
      () => {
        expect(seen.filter((m) => m.type === "result")).toHaveLength(2);
      },
      { timeout: 10_000 },
    );
    expect(markers(seen).at(-1)).toBe("result:completed");
  }, 20_000);

  it("ends a cancelled wake-up as interrupted", async () => {
    const seen = await start();
    session?.queue.push({ text: "start-slow", uuid: "client-1" });
    await vi.waitFor(() => expect(markers(seen)).toContain("turn_started"), {
      timeout: 10_000,
    });
    await session?.interrupt?.();
    await vi.waitFor(
      () => {
        expect(seen.filter((m) => m.type === "result")).toHaveLength(2);
      },
      { timeout: 10_000 },
    );
    expect(markers(seen).at(-1)).toBe("result:interrupted");
  }, 20_000);

  it("does not mistake the end of a prompt's text for a new turn", async () => {
    const seen = await start();
    session?.queue.push({ text: "start-slow", uuid: "client-1" });
    await vi.waitFor(
      () => {
        expect(seen.filter((m) => m.type === "result")).toHaveLength(2);
      },
      { timeout: 15_000 },
    );
    // Exactly one woken turn: the trailing chunk of the prompt's own reply
    // must not open a second one.
    expect(markers(seen).filter((m) => m === "turn_started")).toHaveLength(1);
  }, 20_000);

  it("retains hasPendingBackgroundWork when a backgrounded tool immediately reports completed in ACP and clears it after the SYSTEM_MESSAGE wake-up", async () => {
    const seen = await start();
    session?.queue.push({
      text: "bg-task-completed-update",
      uuid: "client-bg",
    });
    await vi.waitFor(
      () => expect(seen.filter((m) => m.type === "result")).toHaveLength(1),
      { timeout: 10_000 },
    );
    // Turn 1 ended and call_bg_imm already emitted status="completed", yet task-21 is still running!
    expect(session?.hasPendingBackgroundWork?.()).toBe(true);
    expect(session?.getPendingBackgroundWork?.()).toEqual([
      expect.objectContaining({
        id: "/tmp/brain/task-21",
        kind: "command",
        label: "sleep 2",
        wakesSession: true,
      }),
    ]);

    await vi.waitFor(
      () => expect(seen.filter((m) => m.type === "result")).toHaveLength(2),
      { timeout: 15_000 },
    );
    expect(session?.hasPendingBackgroundWork?.()).toBe(false);
    expect(session?.getPendingBackgroundWork?.()).toEqual([]);
  }, 20_000);

  it("isolates bridged subagent tool calls from the parent turn and retires same-turn subagents without stuck background state", async () => {
    const child = "cca3ad2f-e64f-430d-85ce-6c99960ba276";
    const seen = await start();
    session?.queue.push({
      text: "subagent-same-turn",
      uuid: "client-sub",
    });
    await vi.waitFor(
      () => expect(seen.filter((m) => m.type === "result")).toHaveLength(1),
      { timeout: 10_000 },
    );
    // Same-turn invoke_subagent already reported via SYSTEM_MESSAGE before end_turn.
    expect(session?.hasPendingBackgroundWork?.()).toBe(false);
    expect(session?.getPendingBackgroundWork?.()).toEqual([]);

    // Wait for the idle-phase bridged subagent tool updates to arrive as well.
    await vi.waitFor(
      () => {
        const subMsgs = seen.filter((m) => m.isSubagent === true);
        expect(subMsgs.length).toBeGreaterThanOrEqual(4);
      },
      { timeout: 10_000 },
    );
    // Bridged child tool calls while idle must never start a parent agentTurn.
    expect(markers(seen)).not.toContain("turn_started");

    const subMsgs = seen.filter((m) => m.isSubagent === true);
    for (const msg of subMsgs) {
      expect(msg.agentId).toBe(child);
      expect(msg.isSidechain).toBe(true);
      const block = Array.isArray(msg.message?.content)
        ? (msg.message.content[0] as { id?: string; tool_use_id?: string })
        : undefined;
      const id = block?.id ?? block?.tool_use_id ?? "";
      expect(id.startsWith("call_child_")).toBe(true);
      expect(id.includes(":")).toBe(false);
    }
  }, 20_000);
});
