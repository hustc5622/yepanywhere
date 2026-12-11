import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAgyModelCatalog,
  parseAgyModelsOutput,
  parseAgyUserStatusIdentity,
  parseAgyUserStatusModels,
  resolveAgyModelChoice,
  splitPersistedAgyModel,
} from "../../../src/sdk/providers/agy-models.js";
import {
  buildAgyElicitationContent,
  planAgyQuestionnaire,
} from "../../../src/sdk/providers/agy-questions.js";
import {
  AgyProvider,
  DEFAULT_AGY_NO_PROXY,
  agySpawnEnv,
  agyToolResultText,
  convertAgyApproval,
  convertAgyUpdate,
  fromAgyMode,
  reconcileAgyBackgroundUnitsFromTranscript,
  recordAgyToolNames,
  toAgyMode,
} from "../../../src/sdk/providers/agy.js";
import { parseAgyTranscriptSteps } from "../../../src/sessions/agy-store.js";
import {
  canonicalizeAgyToolName,
  inferAgyNativeToolName,
  normalizeAgyToolArguments,
  splitAgyToolCallTarget,
} from "../../../src/sessions/agy-tools.js";

// `agy models` output captured from Antigravity CLI 1.5.16 (Google AI Ultra).
const MODELS_OUTPUT = [
  "Fetching available models...",
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
  "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
  "gemini-4-carbon-high\tGemini 4 Carbon (High)",
  "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "gemini-pro-orchestrator\tOrchestrator (Carbon)",
  "gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
  "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
  "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
  "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
  "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
].join("\n");

describe("agy model catalog", () => {
  it("groups tiered slugs into families with reasoning efforts", () => {
    const models = buildAgyModelCatalog(parseAgyModelsOutput(MODELS_OUTPUT));
    expect(models.map((model) => model.id)).toEqual([
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-pro-orchestrator-neon",
      "gemini-pro-orchestrator",
      "gemini-pro-orchestrator-argon",
      "gemini-3.8-flash",
      "gpt-oss-120b-medium",
    ]);
    const neon = models[0];
    expect(neon?.name).toBe("Gemini 4 Neon");
    expect(
      neon?.supportedReasoningEfforts?.map((e) => e.reasoningEffort),
    ).toEqual(["low", "medium", "high", "xhigh"]);
    expect(neon?.defaultReasoningEffort).toBe("high");
    // agy compacts at its own per-model limit, not the raw 1M Gemini window.
    expect(neon?.contextWindow).toBe(512_000);
    const carbon = models[1];
    expect(carbon?.name).toBe("Gemini 4 Carbon");
    expect(
      carbon?.supportedReasoningEfforts?.map((e) => e.reasoningEffort),
    ).toEqual(["low", "medium", "high"]);
    expect(carbon?.defaultReasoningEffort).toBe("high");
    expect(carbon?.contextWindow).toBe(512_000);
    // Orchestrator variants stay standalone with fixed reasoning budgets.
    expect(models[3]).toEqual({
      id: "gemini-pro-orchestrator",
      name: "Orchestrator (Carbon)",
      contextWindow: 512_000,
    });
    expect(models[5]?.contextWindow).toBe(256_000);
    // A single-tier slug stays whole, exactly like agy's ACP option value.
    expect(models[6]).toEqual({
      id: "gpt-oss-120b-medium",
      name: "GPT-OSS 120B (Medium)",
      contextWindow: 80_000,
    });
  });

  it("resolves families, persisted slugs and efforts", () => {
    const families = [
      "gemini-4-neon",
      "gemini-3.8-flash",
      "gpt-oss-120b-medium",
    ];
    expect(resolveAgyModelChoice(families, "gemini-4-neon", "xhigh")).toEqual({
      family: "gemini-4-neon",
      tier: "xhigh",
    });
    expect(
      resolveAgyModelChoice(families, "gemini-3.8-flash-low", undefined),
    ).toEqual({ family: "gemini-3.8-flash", tier: "low" });
    expect(
      resolveAgyModelChoice(families, "gpt-oss-120b-medium", "high"),
    ).toEqual({ family: "gpt-oss-120b-medium", tier: "high" });
    expect(resolveAgyModelChoice(families, "unknown", "high")).toBeNull();
  });

  it("parses models and account identity from Language Server GetUserStatus", () => {
    const statusBody = {
      userStatus: {
        name: "Alice",
        email: "alice@example.com",
        userTier: { name: "Google AI Ultra" },
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              modelId: "gemini-4-neon-high",
              label: "Gemini 4 Neon (High)",
            },
            {
              modelId: "gemini-4-neon-low",
              label: "Gemini 4 Neon (Low)",
            },
            {
              modelId: "gemini-pro-orchestrator-neon",
              label: "Orchestrator (Neon)",
            },
            {
              // Duplicate and malformed entries are skipped cleanly.
              modelId: "gemini-4-neon-high",
              label: "Duplicate",
            },
            {
              modelId: "bad slug!",
              label: "Invalid",
            },
          ],
        },
      },
    };
    const rows = parseAgyUserStatusModels(statusBody);
    expect(rows).toEqual([
      { slug: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
      { slug: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
      { slug: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    ]);
    const catalog = buildAgyModelCatalog(rows);
    expect(catalog.map((m) => m.id)).toEqual([
      "gemini-4-neon",
      "gemini-pro-orchestrator-neon",
    ]);
    expect(parseAgyUserStatusIdentity(statusBody)).toEqual({
      email: "alice@example.com",
      name: "Alice",
      plan: "Google AI Ultra",
    });
    expect(
      parseAgyUserStatusIdentity({
        userStatus: {
          email: "pro@example.com",
          planStatus: { planInfo: { planName: "Pro" } },
        },
      }),
    ).toEqual({
      email: "pro@example.com",
      name: null,
      plan: "Pro",
    });
  });
});

describe("agy permission modes", () => {
  const all = ["default", "accept-edits", "auto", "plan"];
  it("maps Yep modes onto agy execution modes", () => {
    expect(toAgyMode("default", all)).toBe("default");
    expect(toAgyMode("acceptEdits", all)).toBe("accept-edits");
    expect(toAgyMode("auto", all)).toBe("auto");
    expect(toAgyMode("plan", all)).toBe("plan");
    expect(toAgyMode("bypassPermissions", all)).toBe("auto");
  });

  it("falls back when the account has no auto mode", () => {
    const noAuto = ["default", "accept-edits", "plan"];
    expect(toAgyMode("auto", noAuto)).toBe("default");
    expect(toAgyMode("bypassPermissions", noAuto)).toBe("accept-edits");
  });

  it("treats an empty advertised mode list as unknown rather than disabling auto", () => {
    expect(toAgyMode("auto", [])).toBe("auto");
    expect(toAgyMode("bypassPermissions", [])).toBe("auto");
  });

  it("maps agy native modes back to Yep permission modes while preserving bypassPermissions", () => {
    expect(fromAgyMode("default", "auto")).toBe("default");
    expect(fromAgyMode("accept-edits", "default")).toBe("acceptEdits");
    expect(fromAgyMode("auto", "default")).toBe("auto");
    expect(fromAgyMode("plan", "default")).toBe("plan");
    expect(fromAgyMode("auto", "bypassPermissions")).toBe("bypassPermissions");
    expect(fromAgyMode("accept-edits", "bypassPermissions")).toBe(
      "bypassPermissions",
    );
    expect(fromAgyMode("plan", "bypassPermissions")).toBe("plan");
  });

  it("syncs Antigravity mode changes during and after a prompt and routes edit_file approvals", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agy-mode-sync-"));
    const agyPath = join(dir, "agy");
    const modeLogPath = join(dir, "modes.log");
    const fakeAgy = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const sid = "mode-sync-session";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
let buf = "";
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined) continue;
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    } else if (msg.method === "session/new") {
      send({
        id: msg.id,
        result: {
          sessionId: sid,
          modes: {
            currentModeId: "default",
            availableModes: [
              { id: "default", name: "Default" },
              { id: "accept-edits", name: "Accept edits" },
              { id: "auto", name: "Auto" },
              { id: "plan", name: "Plan" },
            ],
          },
        },
      });
    } else if (msg.method === "session/set_mode") {
      fs.appendFileSync(${JSON.stringify(modeLogPath)}, msg.params.modeId + "\n");
      send({ id: msg.id, result: {} });
    } else if (msg.method === "session/prompt") {
      // Simulate agy leaving plan mode on its own and asking permission for edit_file.
      send({
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "current_mode_update", currentModeId: "default" },
        },
      });
      send({
        id: 9001,
        method: "session/request_permission",
        params: {
          sessionId: sid,
          toolCall: {
            toolCallId: "call_edit_1",
            name: "edit_file",
            kind: "edit",
            title: "Edit foo.ts",
            rawInput: { Path: "/w/foo.ts", Target: "old", Replacement: "new" },
          },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
      });
      // Wait for permission response before completing the turn.
      process._pendingPromptId = msg.id;
    } else if (msg.id === 9001 && process._pendingPromptId !== undefined) {
      const promptId = process._pendingPromptId;
      process._pendingPromptId = undefined;
      send({ id: promptId, result: { stopReason: "end_turn" } });
      setTimeout(() => send({
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" },
        },
      }), 200);
    } else {
      send({ id: msg.id, result: {} });
    }
  }
});
`;
    await writeFile(agyPath, fakeAgy);
    await chmod(agyPath, 0o755);

    const approvals: Array<{
      toolName: string;
      input: unknown;
      respectProviderDecision?: boolean;
    }> = [];
    const provider = new AgyProvider({ agyPath, dataDir: dir });
    const session = await provider.startSession({
      cwd: dir,
      permissionMode: "plan",
      onToolApproval: async (toolName, input, opts) => {
        approvals.push({
          toolName,
          input,
          respectProviderDecision: opts.respectProviderDecision,
        });
        return { behavior: "allow" };
      },
    });
    const seen: unknown[] = [];
    const drain = (async () => {
      for await (const msg of session.iterator) {
        seen.push(msg);
      }
    })();

    try {
      session.queue.push({ text: "plan and edit", uuid: "u1" });
      await vi.waitFor(
        () => {
          expect(
            seen.some((m) => (m as { type?: string }).type === "result"),
          ).toBe(true);
        },
        { timeout: 10_000 },
      );

      expect(approvals).toEqual([
        {
          toolName: "Edit",
          input: expect.objectContaining({
            file_path: "/w/foo.ts",
            old_string: "old",
            new_string: "new",
          }),
          respectProviderDecision: true,
        },
      ]);

      await vi.waitFor(
        () =>
          expect(seen).toContainEqual(
            expect.objectContaining({
              type: "system",
              subtype: "mode_change",
              permissionMode: "acceptEdits",
            }),
          ),
        { timeout: 10_000 },
      );
      expect(seen).not.toContainEqual(
        expect.objectContaining({
          type: "system",
          subtype: "turn_started",
          origin: "agent",
        }),
      );
      // The mode change received while idle must also update the ACP cache.
      await session.setPermissionMode?.("plan");
      const { readFile } = await import("node:fs/promises");
      const appliedModes = (await readFile(modeLogPath, "utf8"))
        .trim()
        .split("\n");
      expect(appliedModes).toEqual(["plan", "plan"]);
    } finally {
      session.abort();
      await drain;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("agy questionnaire", () => {
  // Captured from `ask_question` elicitation (references/antigravity/probe).
  const schema = {
    type: "object",
    properties: {
      q1: {
        type: "string",
        title: "Which color do you prefer?",
        oneOf: [
          { const: "1", title: "red" },
          { const: "2", title: "blue" },
        ],
      },
      q1_other: {
        type: "string",
        title: "Other",
        description: "Optional free-form answer to: Which color do you prefer?",
      },
    },
  };

  it("plans one question with a custom answer slot", () => {
    const plan = planAgyQuestionnaire(schema, "The agent has a question.");
    expect(plan?.questions).toEqual([
      {
        id: "q1",
        question: "Which color do you prefer?",
        header: "Question",
        options: [
          { label: "red", value: "1", description: "" },
          { label: "blue", value: "2", description: "" },
        ],
        multiSelect: false,
        custom: true,
        required: false,
      },
    ]);
  });

  it("maps values, labels and free text back to the schema", () => {
    const plan = planAgyQuestionnaire(schema, undefined);
    if (!plan) throw new Error("plan expected");
    expect(buildAgyElicitationContent(plan, { q1: "2" })).toEqual({ q1: "2" });
    expect(buildAgyElicitationContent(plan, { q1: "blue" })).toEqual({
      q1: "2",
    });
    expect(buildAgyElicitationContent(plan, { q1: "green" })).toEqual({
      q1_other: "green",
    });
  });
});

describe("agy ACP update conversion", () => {
  const base = {
    toolCallId: "call_1",
    name: "run_command",
    kind: "execute",
    title: "ls -la",
    rawInput: { CommandLine: "ls -la", toolSummary: "List files" },
  };

  it("emits a tool row once and a result on completion", () => {
    const seen = new Map<string, { name: string; input: string }>();
    const started = convertAgyUpdate(
      { sessionUpdate: "tool_call", status: "in_progress", ...base } as never,
      "s1",
      seen,
    );
    expect(started).toHaveLength(1);
    const block = (
      started[0] as { message: { content: Array<Record<string, unknown>> } }
    ).message.content[0];
    expect(block).toMatchObject({
      type: "tool_use",
      id: "call_1",
      name: "Bash",
      input: { command: "ls -la", description: "List files" },
    });

    // pending (approval) → in_progress: same input, no duplicate row.
    expect(
      convertAgyUpdate(
        {
          sessionUpdate: "tool_call_update",
          status: "pending",
          ...base,
        } as never,
        "s1",
        seen,
      ),
    ).toHaveLength(0);

    const done = convertAgyUpdate(
      {
        sessionUpdate: "tool_call_update",
        status: "completed",
        ...base,
        rawOutput: { output: "a\nb\n", exit_code: 0 },
      } as never,
      "s1",
      seen,
    );
    expect(done).toHaveLength(1);
    expect(
      (done[0] as { message: { content: Array<Record<string, unknown>> } })
        .message.content[0],
    ).toMatchObject({
      type: "tool_result",
      tool_use_id: "call_1",
      content: "a\nb",
    });
  });

  it("reports agy's call-to-result time on live results", () => {
    const seen = new Map<string, { name: string; input: string }>();
    convertAgyUpdate(
      { sessionUpdate: "tool_call", status: "pending", ...base } as never,
      "s1",
      seen,
    );
    const done = convertAgyUpdate(
      {
        sessionUpdate: "tool_call_update",
        status: "completed",
        ...base,
        rawOutput: {
          output:
            "Created At: 2026-11-21T16:59:17+08:00\nCompleted At: 2026-11-21T16:59:24+08:00\nCommand exited with code 0.",
        },
      } as never,
      "s1",
      seen,
    );
    expect(
      (done[0] as { message: { content: Array<Record<string, unknown>> } })
        .message.content[0],
    ).toMatchObject({
      type: "tool_result",
      content: "Command exited with code 0.",
      durationMs: 7000,
    });
  });

  it("reads diff and text content as result text", () => {
    expect(
      agyToolResultText({
        rawOutput: {},
        content: [{ type: "content", content: { type: "text", text: "ok" } }],
      }),
    ).toBe("ok");
  });

  it("serializes structured JSON object rawOutput for swarm and board tools", () => {
    expect(
      agyToolResultText({
        rawOutput: {
          status: "added",
          name: "w-carbon",
          model: "gemini-4-carbon-low",
          conversation_id: "329654ba-64cf-4fea-95b3-44721d1c6005",
        },
        content: [],
      }),
    ).toBe(
      JSON.stringify({
        status: "added",
        name: "w-carbon",
        model: "gemini-4-carbon-low",
        conversation_id: "329654ba-64cf-4fea-95b3-44721d1c6005",
      }),
    );
  });
});

describe("agy vendor tool names", () => {
  it("records names from raw frames the SDK would strip", () => {
    const names = new Map<string, string>();
    recordAgyToolNames(
      {
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_9",
            name: "write_file",
            title: "File ../x.txt",
          },
        },
      },
      names,
    );
    recordAgyToolNames(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "session/request_permission",
        params: { toolCall: { toolCallId: "call_10", name: "run_command" } },
      },
      names,
    );
    expect([...names]).toEqual([
      ["call_9", "write_file"],
      ["call_10", "run_command"],
    ]);
    // The recorded name wins over the stripped update's title.
    const rows = convertAgyUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_9",
        status: "in_progress",
        kind: "edit",
        title: "File ../x.txt",
        rawInput: { Path: "/w/x.txt", Content: "hi" },
      } as never,
      "s",
      new Map(),
      names,
    );
    expect(
      (rows[0] as { message: { content: Array<Record<string, unknown>> } })
        .message.content[0],
    ).toMatchObject({ name: "Write", input: { file_path: "/w/x.txt" } });
  });

  it("infers names from argument shapes", () => {
    expect(inferAgyNativeToolName({ rawInput: { CommandLine: "ls" } })).toBe(
      "run_command",
    );
    expect(
      inferAgyNativeToolName({
        kind: "edit",
        rawInput: { Path: "/a", Content: "x", Overwrite: true },
      }),
    ).toBe("write_file");
    expect(
      inferAgyNativeToolName({ kind: "read", rawInput: { Path: "/a" } }),
    ).toBe("read_file");
    expect(
      inferAgyNativeToolName({ title: "Run ask_question", rawInput: {} }),
    ).toBe("ask_question");
    expect(
      inferAgyNativeToolName({
        rawInput: { TargetFile: "/a", TargetContent: "x" },
      }),
    ).toBe("replace_file_content");
    expect(
      inferAgyNativeToolName({
        kind: "edit",
        rawInput: { Path: "/a", Target: "old", Replacement: "" },
      }),
    ).toBe("edit_file");
    expect(canonicalizeAgyToolName("edit_file")).toBe("Edit");
    expect(
      normalizeAgyToolArguments("edit_file", {
        Path: "/w/foo.ts",
        Target: "before",
        Replacement: "after",
      }),
    ).toMatchObject({
      file_path: "/w/foo.ts",
      old_string: "before",
      new_string: "after",
    });
    expect(
      normalizeAgyToolArguments("edit_file", {
        Path: "/w/foo.ts",
        Edits: [
          { Target: "oldA", Replacement: "newA" },
          { Target: "oldB", Replacement: "newB" },
        ],
      }),
    ).toMatchObject({
      file_path: "/w/foo.ts",
      old_string: "oldA\n…\noldB",
      new_string: "newA\n…\nnewB",
    });
    expect(splitPersistedAgyModel("gemini-4-neon-high")).toEqual({
      model: "gemini-4-neon",
      reasoningEffort: "high",
    });
    expect(splitPersistedAgyModel("gpt-oss-120b-medium")).toEqual({
      model: "gpt-oss-120b-medium",
    });
    expect(splitPersistedAgyModel("gemini-pro-orchestrator-neon")).toEqual({
      model: "gemini-pro-orchestrator-neon",
    });

    const seen = new Map<string, { name: string; input: string }>();
    convertAgyUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_fast_read",
        kind: "read",
        status: "in_progress",
        rawInput: { Path: "/w/a.ts" },
      } as never,
      "s1",
      seen,
    );
    const fastCompleted = convertAgyUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_fast_read",
        status: "completed",
        rawOutput: "",
      } as never,
      "s1",
      seen,
      undefined,
      Date.now() - 5,
    );
    const resultBlock = (
      fastCompleted[0] as {
        message?: { content?: Array<{ durationMs?: number }> };
      }
    )?.message?.content?.[0];
    expect(typeof resultBlock?.durationMs).toBe("number");
    expect(resultBlock?.durationMs).toBeGreaterThanOrEqual(0);

    expect(
      inferAgyNativeToolName({
        rawInput: { steps: [{ title: "Run checks", status: "in_progress" }] },
      }),
    ).toBe("update_steps");
    expect(
      inferAgyNativeToolName({
        rawInput: {
          action: "add",
          name: "w-carbon",
          model: "gemini-4-carbon-low",
          brief: "Compute 17*23",
        },
      }),
    ).toBe("swarm");
    expect(inferAgyNativeToolName({ rawInput: { since: 0 } })).toBe(
      "read_board",
    );
    expect(
      inferAgyNativeToolName({ rawInput: { since: 2, mentions_only: true } }),
    ).toBe("swarm_wait");
    expect(
      inferAgyNativeToolName({
        rawInput: { text: "@coordinator [done] ok", channel: "main" },
      }),
    ).toBe("post_message");
    expect(
      inferAgyNativeToolName({
        rawInput: { Recipient: "conv-1", Message: "continue" },
      }),
    ).toBe("send_message");
    expect(canonicalizeAgyToolName("send_message")).toBe("agy_send_message");
    expect(canonicalizeAgyToolName("manage_subagents")).toBe(
      "agy_manage_subagents",
    );
    expect(
      normalizeAgyToolArguments("invoke_subagent", {
        TypeName: "research",
        Role: "Verifier",
        Prompt: "Check tests",
        Model: "pro",
      }),
    ).toMatchObject({
      description: "Verifier",
      subagent_type: "research",
      prompt: "Check tests",
      model: "pro",
    });
  });

  it("maps persistent approve_always decisions to allow_always options", () => {
    const request = {
      sessionId: "s1",
      toolCall: { toolCallId: "call_1", title: "git grep foo" },
      options: [
        { optionId: "once", name: "Allow once", kind: "allow_once" },
        { optionId: "always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject", name: "Deny", kind: "reject_once" },
      ],
    } as never;

    expect(
      convertAgyApproval(
        { behavior: "allow", providerDecision: "approve_always" },
        request,
      ),
    ).toEqual({ outcome: { outcome: "selected", optionId: "always" } });

    expect(convertAgyApproval({ behavior: "allow" }, request)).toEqual({
      outcome: { outcome: "selected", optionId: "once" },
    });

    expect(
      convertAgyApproval({ behavior: "deny", message: "no" }, request),
    ).toEqual({ outcome: { outcome: "selected", optionId: "reject" } });
  });
});

describe("agy spawn env", () => {
  const keys = [
    "YEP_AGY_PROXY",
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "ALL_PROXY",
    "NO_PROXY",
    "http_proxy",
    "https_proxy",
    "all_proxy",
    "no_proxy",
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));

  afterEach(() => {
    for (const key of keys) {
      if (saved[key] === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = saved[key];
    }
  });

  it("routes agy through a loopback split proxy and clears generic proxies", async () => {
    process.env.YEP_AGY_PROXY = "http://127.0.0.1:8485";
    Reflect.deleteProperty(process.env, "HTTPS_PROXY");
    Reflect.deleteProperty(process.env, "NO_PROXY");
    const env = await agySpawnEnv("/tmp/agy");
    // agy and the tools it starts see the local splitter, never the upstream.
    expect(env.HTTPS_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(env.https_proxy).toBe(env.HTTPS_PROXY);
    expect(env.HTTPS_PROXY).not.toContain("8485");
    expect(env.HTTP_PROXY).toBe("");
    expect(env.ALL_PROXY).toBe("");
    expect(env.NO_PROXY).toBe(DEFAULT_AGY_NO_PROXY);
    expect(env.PATH?.split(":")[0]).toBe("/tmp");
    // One splitter per process and upstream.
    expect((await agySpawnEnv("/tmp/agy")).HTTPS_PROXY).toBe(env.HTTPS_PROXY);
  });

  it("keeps an explicit NO_PROXY and never invents a proxy", async () => {
    process.env.YEP_AGY_PROXY = "http://127.0.0.1:8485";
    process.env.NO_PROXY = "localhost,example.test";
    expect((await agySpawnEnv("/tmp/agy")).NO_PROXY).toBe(
      "localhost,example.test",
    );

    Reflect.deleteProperty(process.env, "YEP_AGY_PROXY");
    process.env.HTTPS_PROXY = "http://proxy.example:3128";
    const env = await agySpawnEnv("/tmp/agy");
    // Without the opt-in agy inherits whatever the host already has.
    expect(env.HTTPS_PROXY).toBeUndefined();
    expect(env.HTTP_PROXY).toBeUndefined();
  });
});

describe("agy bridged subagent tool updates and causal background reconciliation", () => {
  const parentId = "f705ac1e-a526-4bfa-a20c-18e234ebe386";
  const childA = "cca3ad2f-e64f-430d-85ce-6c99960ba276";
  const childB = "ac8aba9b-a74f-4d38-877b-84cdb41dcad5";

  it("splits bridged <subagentId>:<callId> tool call ids and tags SDK messages as subagent traffic", () => {
    expect(
      splitAgyToolCallTarget("call_8534084312725517594", parentId),
    ).toEqual({ callId: "call_8534084312725517594" });
    expect(
      splitAgyToolCallTarget(`${childA}:call_12478464163624286478`, parentId),
    ).toEqual({
      subagentId: childA,
      callId: "call_12478464163624286478",
    });
    expect(
      splitAgyToolCallTarget(`${childA}:${childB}:call_999999`, parentId),
    ).toEqual({
      subagentId: childB,
      callId: "call_999999",
    });
    expect(splitAgyToolCallTarget(`${parentId}:call_111111`, parentId)).toEqual(
      {
        callId: "call_111111",
      },
    );

    const names = new Map<string, string>();
    const compositeId = `${childA}:call_12478464163624286478`;
    recordAgyToolNames(
      {
        method: "session/update",
        params: {
          sessionId: parentId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: compositeId,
            name: "call_mcp_tool",
          },
        },
      },
      names,
    );

    const seen = new Map<string, { name: string; input: string }>();
    const started = convertAgyUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: compositeId,
        title: "Create doc blocks",
        status: "in_progress",
        rawInput: {
          ServerName: "lark",
          ToolName: "docx_v1_documentBlockChildren_create",
        },
      } as never,
      parentId,
      seen,
      names,
    );
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({
      type: "assistant",
      session_id: parentId,
      isSubagent: true,
      isSidechain: true,
      agentId: childA,
      message: {
        role: "assistant",
        content: [
          {
            type: "tool_use",
            id: "call_12478464163624286478",
            name: "mcp__lark__docx_v1_documentBlockChildren_create",
          },
        ],
      },
    });

    const finished = convertAgyUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: compositeId,
        status: "failed",
        rawOutput: { error: "rate limit" },
      } as never,
      parentId,
      seen,
      names,
      Date.now() - 45,
    );
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({
      type: "user",
      session_id: parentId,
      isSubagent: true,
      isSidechain: true,
      agentId: childA,
      message: {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_12478464163624286478",
            is_error: true,
            content: "rate limit",
          },
        ],
      },
    });
  });

  it("upgrades synthetic invoke_subagent background units from persisted GENERIC receipts and retires same-turn wake-ups in causal step order", () => {
    const units = new Map([
      [
        `${parentId}/task-77`,
        {
          startedAt: 1_000,
          kind: "command" as const,
          label: "git clone",
          wakesSession: true,
          syntheticId: false,
        },
      ],
      [
        "subagent:call_sub_1",
        {
          startedAt: 2_000,
          kind: "subagent" as const,
          label: "Doc Writer A",
          wakesSession: true,
          syntheticId: true,
        },
      ],
      [
        "subagent:call_sub_2",
        {
          startedAt: 2_100,
          kind: "subagent" as const,
          label: "Doc Writer B",
          wakesSession: true,
          syntheticId: true,
        },
      ],
    ]);

    const steps = parseAgyTranscriptSteps(
      [
        JSON.stringify({
          step_index: 76,
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { name: "run_command", args: { CommandLine: "git clone" } },
          ],
        }),
        JSON.stringify({
          step_index: 77,
          type: "GENERIC",
          status: "RUNNING",
          content: `Created At: 2026-12-10T14:30:51+08:00\nTool is running as a background task with task id: ${parentId}/task-77`,
        }),
        JSON.stringify({
          step_index: 88,
          type: "SYSTEM_MESSAGE",
          content: `\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T06:31:46Z sender=${parentId}/task-77 priority=HIGH content=Task finished\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 201,
          type: "PLANNER_RESPONSE",
          tool_calls: [
            { name: "invoke_subagent", args: { Role: "Doc Writer A" } },
            { name: "invoke_subagent", args: { Role: "Doc Writer B" } },
          ],
        }),
        JSON.stringify({
          step_index: 202,
          type: "GENERIC",
          status: "DONE",
          content: `Created At: 2026-12-10T14:50:42+08:00\nCompleted At: 2026-12-10T14:50:51+08:00\nCreated the following subagent:\n{\n  "conversationId": "${childB}"\n}`,
        }),
        JSON.stringify({
          step_index: 203,
          type: "GENERIC",
          status: "DONE",
          content: `Created At: 2026-12-10T14:50:48+08:00\nCompleted At: 2026-12-10T14:50:51+08:00\nCreated the following subagent:\n{\n  "conversationId": "${childA}"\n}`,
        }),
        JSON.stringify({
          step_index: 206,
          type: "SYSTEM_MESSAGE",
          content: `\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T07:20:10Z sender=${childA} priority=HIGH content=Child A done\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 210,
          type: "SYSTEM_MESSAGE",
          content: `\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T07:31:21Z sender=${childB} priority=HIGH content=Child B done\n</SYSTEM_MESSAGE>`,
        }),
        JSON.stringify({
          step_index: 213,
          type: "PLANNER_RESPONSE",
          content: "All research and documents are complete.",
        }),
      ].join("\n"),
    );

    reconcileAgyBackgroundUnitsFromTranscript(steps, units);
    expect(units.size).toBe(0);
  });

  it("never lets an earlier SYSTEM_MESSAGE retire a synthetic timer started at a later step in the same turn", () => {
    const units = new Map([
      [
        "schedule:call_old_timer",
        {
          startedAt: 1_000,
          kind: "schedule" as const,
          label: "old timer",
          wakesSession: true,
          syntheticId: true,
          createdStep: 5,
        },
      ],
      [
        "schedule:call_new_timer",
        {
          startedAt: 3_000,
          kind: "schedule" as const,
          label: "new timer",
          wakesSession: true,
          syntheticId: true,
        },
      ],
    ]);

    const steps = parseAgyTranscriptSteps(
      [
        JSON.stringify({
          step_index: 12,
          type: "SYSTEM_MESSAGE",
          content:
            "\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-10T07:00:00Z sender=timer priority=HIGH content=Check progress\n</SYSTEM_MESSAGE>",
        }),
        JSON.stringify({
          step_index: 15,
          type: "PLANNER_RESPONSE",
          tool_calls: [{ name: "schedule", args: { DurationSeconds: 60 } }],
        }),
        JSON.stringify({
          step_index: 16,
          type: "GENERIC",
          status: "DONE",
          content: "Scheduled one-shot timer.",
        }),
      ].join("\n"),
    );

    reconcileAgyBackgroundUnitsFromTranscript(steps, units);
    expect([...units.keys()]).toEqual(["schedule:call_new_timer"]);
    expect(units.get("schedule:call_new_timer")?.createdStep).toBe(16);
  });
});
