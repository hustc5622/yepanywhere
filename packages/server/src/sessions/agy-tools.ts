/**
 * Antigravity CLI (`agy`) tool name / argument adaptation.
 *
 * agy's native tools use snake_case names with PascalCase arguments
 * (`run_command {CommandLine}`, `read_file {Path}`, `write_file {Path,
 * Content}`, `replace_file_content {TargetFile, TargetContent,
 * ReplacementContent}`, ...). Map them onto the names Yep's rich tool
 * renderers already understand and add the renderer field aliases, keeping
 * every native field for diagnostics.
 *
 * Observed names come from references/antigravity/probe traces; the rest
 * follow the community adapters in references/antigravity/community.
 */

import { withCanonicalFilePath } from "@yep-anywhere/shared";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const AGY_TOOL_NAMES: Record<string, string> = {
  run_command: "Bash",
  read_file: "Read",
  view_file: "Read",
  read_resource: "Read",
  write_file: "Write",
  write_to_file: "Write",
  edit_file: "Edit",
  replace_file_content: "Edit",
  multi_replace_file_content: "Edit",
  sed_file: "Edit",
  list_dir: "Glob",
  find_by_name: "Glob",
  grep_search: "Grep",
  search_web: "WebSearch",
  read_url_content: "WebFetch",
  invoke_subagent: "Task",
  send_message: "agy_send_message",
  manage_subagents: "agy_manage_subagents",
  ask_question: "AskUserQuestion",
  update_steps: "UpdatePlan",
};

function firstString(
  input: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/** `call_mcp_tool {ServerName, ToolName}` renders as Yep's `mcp__server__tool`. */
function mcpToolName(input: unknown): string | null {
  if (!isRecord(input)) return null;
  const server = firstString(input, ["ServerName", "serverName"]);
  const tool = firstString(input, ["ToolName", "toolName"]);
  return server && tool ? `mcp__${server}__${tool}` : null;
}

export function canonicalizeAgyToolName(name: string, input?: unknown): string {
  if (name === "call_mcp_tool") return mcpToolName(input) ?? name;
  return AGY_TOOL_NAMES[name] ?? name;
}

function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

export interface AgyNormalizedArtifact {
  userFacing: true;
  title?: string;
  summary?: string;
  updated?: true;
  requestFeedback?: boolean;
}

function extractMarkdownHeadingTitle(content: string): string | undefined {
  let fence: { char: "`" | "~"; length: number } | null = null;
  for (const rawLine of content.split(/\r?\n/u)) {
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/u.exec(rawLine);
    if (fenceMatch?.[1]) {
      const char = fenceMatch[1][0] as "`" | "~";
      const length = fenceMatch[1].length;
      if (!fence) {
        fence = { char, length };
        continue;
      }
      if (
        fence.char === char &&
        length >= fence.length &&
        rawLine.trim() === fenceMatch[1]
      ) {
        fence = null;
        continue;
      }
    }
    if (fence) continue;

    const heading = /^ {0,3}#\s+(.+?)\s*#*$/u.exec(rawLine);
    if (!heading?.[1]) continue;
    const cleaned = heading[1]
      .replace(/\[([^\]]+)\]\([^)]+\)/gu, "$1")
      .replace(/\*\*([^*]+)\*\*/gu, "$1")
      .trim();
    if (cleaned) return cleaned.slice(0, 512);
  }
  return undefined;
}

function extractAgyUserFacingArtifact(
  native: Record<string, unknown>,
  options: { content?: string; isEdit?: boolean } = {},
): AgyNormalizedArtifact | undefined {
  const rawMeta = parseMaybeJson(native.ArtifactMetadata);
  if (!isRecord(rawMeta) || rawMeta.UserFacing !== true) return undefined;

  const summary =
    typeof rawMeta.Summary === "string" && rawMeta.Summary.trim()
      ? rawMeta.Summary.trim().slice(0, 2_048)
      : undefined;
  const title = options.content
    ? extractMarkdownHeadingTitle(options.content)
    : undefined;
  const updated =
    options.isEdit === true ||
    native.Append === true ||
    native.Append === "true";
  const requestFeedback =
    typeof rawMeta.RequestFeedback === "boolean"
      ? rawMeta.RequestFeedback
      : undefined;

  return {
    userFacing: true,
    ...(title ? { title } : {}),
    ...(summary ? { summary } : {}),
    ...(updated ? { updated: true } : {}),
    ...(requestFeedback !== undefined ? { requestFeedback } : {}),
  };
}

/** AskUserQuestion input from `ask_question {questions:[{question, options, is_multi_select}]}`. */
function adaptQuestions(input: Record<string, unknown>): unknown[] {
  const raw = Array.isArray(input.questions) ? input.questions : [];
  return raw.filter(isRecord).map((question, index) => ({
    id: `q${index + 1}`,
    question: typeof question.question === "string" ? question.question : "",
    header:
      typeof question.header === "string" && question.header.trim()
        ? question.header.trim()
        : "Question",
    options: (Array.isArray(question.options) ? question.options : [])
      .filter((option): option is string => typeof option === "string")
      .map((label) => ({ label, description: "" })),
    multiSelect: question.is_multi_select === true,
  }));
}

/**
 * Build structured `{ questions, answers }` details for a persisted agy
 * `ask_question` tool result so `AskUserQuestionRenderer` and turn-continuation
 * boundaries work identically on replayed transcripts and live sessions.
 */
export function parseAgyAskQuestionDetails(
  normalizedArgs: Record<string, unknown> | undefined,
  cleanedOutput: string,
  isError: boolean,
):
  | {
      questions: unknown[];
      answers?: Record<string, string | string[]>;
    }
  | undefined {
  if (isError || !normalizedArgs) return undefined;
  const rawQuestions = normalizedArgs.questions;
  if (!Array.isArray(rawQuestions) || rawQuestions.length === 0) {
    return undefined;
  }
  const questions = rawQuestions.filter(isRecord);
  if (questions.length === 0) return undefined;

  const answers: Record<string, string | string[]> = {};
  const trimmed = cleanedOutput.trim();

  const resolveOptionValue = (
    question: Record<string, unknown>,
    rawValue: string,
  ): string => {
    const val = rawValue.trim();
    const options = (
      Array.isArray(question.options) ? question.options : []
    ).filter(isRecord);
    if (/^\d+$/.test(val)) {
      const idx = Number(val) - 1;
      const opt = idx >= 0 ? options[idx] : undefined;
      if (typeof opt?.label === "string" && opt.label) return opt.label;
    }
    const exact = options.find(
      (opt) =>
        typeof opt.label === "string" &&
        opt.label.toLowerCase() === val.toLowerCase(),
    );
    return typeof exact?.label === "string" ? exact.label : val;
  };

  const assignAnswer = (
    question: Record<string, unknown>,
    rawAnswer: unknown,
    otherText?: unknown,
  ) => {
    const key =
      (typeof question.id === "string" && question.id) ||
      (typeof question.question === "string" && question.question) ||
      "";
    if (!key) return;
    const values: string[] = [];
    if (Array.isArray(rawAnswer)) {
      for (const item of rawAnswer) {
        if (typeof item === "string" && item.trim()) {
          values.push(resolveOptionValue(question, item));
        }
      }
    } else if (typeof rawAnswer === "string" && rawAnswer.trim()) {
      values.push(resolveOptionValue(question, rawAnswer));
    }
    if (typeof otherText === "string" && otherText.trim()) {
      values.push(otherText.trim());
    }
    if (values.length === 0) return;
    answers[key] =
      question.multiSelect === true || values.length > 1
        ? values
        : (values[0] ?? "");
  };

  if (trimmed) {
    const parsed = parseMaybeJson(trimmed);
    if (isRecord(parsed)) {
      const source = isRecord(parsed.answers) ? parsed.answers : parsed;
      for (const q of questions) {
        const qid = typeof q.id === "string" ? q.id : "";
        const qText = typeof q.question === "string" ? q.question : "";
        const rawVal =
          (qid ? source[qid] : undefined) ??
          (qText ? source[qText] : undefined);
        const otherVal = qid ? source[`${qid}_other`] : undefined;
        assignAnswer(q, rawVal, otherVal);
      }
    } else if (Array.isArray(parsed)) {
      parsed.filter(isRecord).forEach((entry, idx) => {
        const qText =
          typeof entry.question === "string" ? entry.question.trim() : "";
        const target =
          questions.find(
            (q) =>
              typeof q.question === "string" && q.question.trim() === qText,
          ) ?? questions[idx];
        if (target) {
          assignAnswer(
            target,
            entry.answer ?? entry.answers ?? entry.selected ?? entry.value,
          );
        }
      });
    } else {
      // Plain-text fallback: match `Answer: ...` lines or `<question>: <answer>`
      const answerLines = [
        ...trimmed.matchAll(/^\s*(?:answer|selected)\s*:\s*(.+)$/gimu),
      ]
        .map((m) => m[1]?.trim() ?? "")
        .filter(Boolean);
      if (answerLines.length > 0 && answerLines.length <= questions.length) {
        answerLines.forEach((ans, idx) => {
          const target = questions[idx];
          if (target) assignAnswer(target, ans);
        });
      } else if (questions.length === 1 && !trimmed.includes("\n")) {
        const single = questions[0];
        if (single) assignAnswer(single, trimmed);
      } else {
        for (const q of questions) {
          const qText = typeof q.question === "string" ? q.question.trim() : "";
          if (!qText) continue;
          const idx = trimmed.indexOf(qText);
          if (idx < 0) continue;
          const after = trimmed.slice(idx + qText.length);
          const lineMatch = /^\s*[:\n-]+\s*([^\n]+)/u.exec(after);
          if (lineMatch?.[1]) assignAnswer(q, lineMatch[1]);
        }
      }
    }
  }

  return {
    questions,
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
  };
}

/** UpdatePlan input from `update_steps {steps:[{title, status}]}`. */
function adaptPlanSteps(
  input: Record<string, unknown>,
): Array<{ step: string; status: "pending" | "in_progress" | "completed" }> {
  const raw = Array.isArray(input.steps) ? input.steps : [];
  return raw.flatMap((entry) => {
    if (!isRecord(entry) || typeof entry.title !== "string") return [];
    const title = entry.title.trim();
    if (!title) return [];
    const rawStatus =
      typeof entry.status === "string" ? entry.status.trim().toLowerCase() : "";
    const status =
      rawStatus === "done" || rawStatus === "completed"
        ? "completed"
        : rawStatus === "in_progress"
          ? "in_progress"
          : "pending";
    const suffix =
      rawStatus === "skipped"
        ? " (skipped)"
        : rawStatus === "failed"
          ? " (failed)"
          : "";
    return [{ step: `${title}${suffix}`, status }];
  });
}

export function normalizeAgyToolArguments(
  nativeName: string,
  input: unknown,
): Record<string, unknown> {
  const native = isRecord(input) ? { ...input } : {};
  switch (nativeName) {
    case "run_command": {
      const command = firstString(native, ["CommandLine", "command"]);
      const description = firstString(native, ["toolSummary"]);
      return {
        ...native,
        ...(command ? { command } : {}),
        ...(description ? { description } : {}),
      };
    }
    case "read_file":
    case "view_file":
    case "read_resource": {
      const filePath = firstString(native, ["AbsolutePath", "Path", "path"]);
      const start = native.StartLine;
      const end = native.EndLine;
      return withCanonicalFilePath({
        ...native,
        ...(filePath ? { file_path: filePath } : {}),
        ...(typeof start === "number" ? { offset: start } : {}),
        ...(typeof start === "number" && typeof end === "number"
          ? { limit: Math.max(0, end - start + 1) }
          : {}),
      });
    }
    case "write_file":
    case "write_to_file": {
      const filePath = firstString(native, [
        "TargetFile",
        "AbsolutePath",
        "Path",
        "path",
      ]);
      const content = firstString(native, ["CodeContent", "Content"]) ?? "";
      const artifact = extractAgyUserFacingArtifact(native, { content });
      return withCanonicalFilePath({
        ...native,
        ...(filePath ? { file_path: filePath } : {}),
        content,
        ...(artifact ? { artifact } : {}),
      });
    }
    case "edit_file":
    case "replace_file_content":
    case "sed_file": {
      const filePath = firstString(native, [
        "TargetFile",
        "AbsolutePath",
        "Path",
        "path",
      ]);
      let oldString =
        typeof native.Target === "string"
          ? native.Target
          : typeof native.TargetContent === "string"
            ? native.TargetContent
            : "";
      let newString =
        typeof native.Replacement === "string"
          ? native.Replacement
          : typeof native.ReplacementContent === "string"
            ? native.ReplacementContent
            : "";
      if (!oldString && !newString) {
        const edits = parseMaybeJson(native.Edits);
        const pairs = (Array.isArray(edits) ? edits : []).filter(isRecord);
        if (pairs.length > 0) {
          oldString = pairs
            .map((edit) =>
              typeof edit.Target === "string"
                ? edit.Target
                : typeof edit.TargetContent === "string"
                  ? edit.TargetContent
                  : "",
            )
            .join("\n…\n");
          newString = pairs
            .map((edit) =>
              typeof edit.Replacement === "string"
                ? edit.Replacement
                : typeof edit.ReplacementContent === "string"
                  ? edit.ReplacementContent
                  : "",
            )
            .join("\n…\n");
        }
      }
      const artifact = extractAgyUserFacingArtifact(native, { isEdit: true });
      return withCanonicalFilePath({
        ...native,
        ...(filePath ? { file_path: filePath } : {}),
        old_string: oldString,
        new_string: newString,
        ...(artifact ? { artifact } : {}),
      });
    }
    case "multi_replace_file_content": {
      const filePath = firstString(native, [
        "TargetFile",
        "AbsolutePath",
        "Path",
      ]);
      const chunks = parseMaybeJson(native.ReplacementChunks);
      const pairs = (Array.isArray(chunks) ? chunks : []).filter(isRecord);
      const artifact = extractAgyUserFacingArtifact(native, { isEdit: true });
      return withCanonicalFilePath({
        ...native,
        ...(filePath ? { file_path: filePath } : {}),
        old_string: pairs
          .map((chunk) =>
            typeof chunk.TargetContent === "string" ? chunk.TargetContent : "",
          )
          .join("\n…\n"),
        new_string: pairs
          .map((chunk) =>
            typeof chunk.ReplacementContent === "string"
              ? chunk.ReplacementContent
              : "",
          )
          .join("\n…\n"),
        ...(artifact ? { artifact } : {}),
      });
    }
    case "list_dir":
    case "find_by_name": {
      const path = firstString(native, ["DirectoryPath", "SearchDirectory"]);
      return {
        ...native,
        pattern: firstString(native, ["Pattern"]) ?? "*",
        ...(path ? { path } : {}),
      };
    }
    case "grep_search": {
      const path = firstString(native, ["SearchPath", "SearchDirectory"]);
      return {
        ...native,
        pattern: firstString(native, ["Query", "Pattern"]) ?? "",
        ...(path ? { path } : {}),
      };
    }
    case "search_web":
      return {
        ...native,
        query: firstString(native, ["query", "Query"]) ?? "",
      };
    case "read_url_content":
      return {
        ...native,
        url: firstString(native, ["Url", "URL", "url"]) ?? "",
        prompt: "",
      };
    case "invoke_subagent": {
      const prompt = firstString(native, ["Prompt", "Task", "Input"]) ?? "";
      const model = firstString(native, ["Model", "model"]);
      return {
        ...native,
        description:
          firstString(native, ["Description", "Role", "TypeName"]) ?? "",
        prompt,
        subagent_type: firstString(native, ["TypeName", "Role"]) ?? "agent",
        ...(model && model !== "inherit" ? { model } : {}),
      };
    }
    case "send_message": {
      const recipient = firstString(native, ["Recipient", "recipient"]) ?? "";
      const message = firstString(native, ["Message", "message"]) ?? "";
      return {
        ...native,
        recipient,
        message,
      };
    }
    case "manage_subagents": {
      const action = firstString(native, ["Action", "action"]) ?? "";
      return {
        ...native,
        action,
      };
    }
    case "ask_question":
      return { ...native, questions: adaptQuestions(native) };
    case "update_steps":
      return { ...native, plan: adaptPlanSteps(native) };
    case "call_mcp_tool": {
      const args = parseMaybeJson(native.Arguments);
      return isRecord(args) ? args : native;
    }
    default:
      return native;
  }
}

/**
 * Best-effort native tool name for an ACP tool call whose vendor `name` field
 * was not observed (the ACP SDK's schema parsing drops it). Uses agy's
 * PascalCase argument shapes, then the `kind`/`title` projection.
 */
export function inferAgyNativeToolName(update: {
  kind?: unknown;
  title?: unknown;
  rawInput?: unknown;
}): string {
  const input = isRecord(update.rawInput) ? update.rawInput : {};
  const has = (key: string) => input[key] !== undefined;
  if (has("CommandLine")) return "run_command";
  if (Array.isArray(input.questions)) return "ask_question";
  if (Array.isArray(input.steps)) return "update_steps";
  if (has("ServerName") && has("ToolName")) return "call_mcp_tool";
  if (has("TypeName") && has("Prompt")) return "invoke_subagent";
  if (has("Recipient") && has("Message")) return "send_message";
  if (
    has("ConversationIds") ||
    (typeof input.Action === "string" &&
      !has("TaskId") &&
      (input.Action === "kill_all" ||
        (typeof update.title === "string" && /subagent/i.test(update.title))))
  ) {
    return "manage_subagents";
  }
  if (
    typeof input.action === "string" &&
    (has("brief") ||
      has("workspace") ||
      has("fork") ||
      has("tasks") ||
      ["status", "models", "add", "model", "kill", "title", "channel"].includes(
        input.action,
      ))
  ) {
    return "swarm";
  }
  if (has("mentions_only")) return "swarm_wait";
  if (has("since")) {
    return typeof update.title === "string" && /wait/i.test(update.title)
      ? "swarm_wait"
      : "read_board";
  }
  if (
    typeof input.text === "string" &&
    !has("Recipient") &&
    Object.keys(input).every((key) => key === "text" || key === "channel")
  ) {
    return "post_message";
  }
  if (has("ReplacementChunks")) return "multi_replace_file_content";
  if (has("Target") || has("Replacement")) return "edit_file";
  if (has("TargetContent") || has("ReplacementContent")) {
    return "replace_file_content";
  }
  if (
    (has("Content") || has("CodeContent")) &&
    (has("Path") || has("TargetFile"))
  ) {
    return has("TargetFile") ? "write_to_file" : "write_file";
  }
  if (has("Url") || has("URL")) return "read_url_content";
  if (has("DirectoryPath")) return "list_dir";
  if (has("SearchDirectory") && has("Pattern")) return "find_by_name";
  if (has("Query") || has("SearchPath")) return "grep_search";
  if (typeof input.query === "string") return "search_web";
  if (update.kind === "read" && (has("Path") || has("AbsolutePath"))) {
    return has("AbsolutePath") ? "view_file" : "read_file";
  }
  const title = typeof update.title === "string" ? update.title.trim() : "";
  const run = /^Run ([a-z_]+)$/.exec(title);
  if (run?.[1]) return run[1];
  return title || "tool";
}

export interface AgyToolTiming {
  createdAtMs?: number;
  completedAtMs?: number;
  /** Call-to-result time agy recorded; absent while the call has not ended. */
  durationMs?: number;
}

function bookkeepingTime(text: string, label: string): number | undefined {
  const match = new RegExp(`^${label} At: ([^\n]+)$`, "mu").exec(text);
  const ms = match?.[1] ? Date.parse(match[1].trim()) : Number.NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * Per-call timing from agy's result bookkeeping lines. A planner step that
 * emits many calls persists all of them under the step's own start, so these
 * lines are the only per-call start and end agy records (live and on disk).
 */
export function readAgyToolTiming(text: string | undefined): AgyToolTiming {
  if (!text) return {};
  const head = text.slice(0, 512);
  const createdAtMs = bookkeepingTime(head, "Created");
  const completedAtMs = bookkeepingTime(head, "Completed");
  return {
    ...(createdAtMs !== undefined ? { createdAtMs } : {}),
    ...(completedAtMs !== undefined ? { completedAtMs } : {}),
    ...(createdAtMs !== undefined &&
    completedAtMs !== undefined &&
    completedAtMs >= createdAtMs
      ? { durationMs: completedAtMs - createdAtMs }
      : {}),
  };
}

/**
 * agy prefixes tool results with bookkeeping lines (`Created At: …`,
 * `Completed At: …`, sometimes repeated) and wraps failures as
 * `Encountered error in step execution: …`. Keep only the payload.
 */
export function cleanAgyToolOutput(text: string): string {
  return text
    .replace(/^(?:(?:Created|Completed) At: [^\n]*\n?)+/u, "")
    .replace(/^Encountered error in step execution: /u, "")
    .trimEnd();
}

const AGY_UUID_EXACT_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AGY_V1_REALM_RE = /^[A-Za-z0-9_-]{1,64}$/;
const AGY_V1_ACTOR_RE =
  /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9_.-]{0,63})?$/;
const AGY_V1_LEAF_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export function isValidAgyConversationId(id: string): boolean {
  if (!id || id.includes("..")) return false;
  if (AGY_UUID_EXACT_RE.test(id)) return true;
  if (!id.startsWith("v1/")) return false;
  const parts = id.split("/");
  return (
    parts.length === 4 &&
    AGY_V1_REALM_RE.test(parts[1] ?? "") &&
    AGY_V1_ACTOR_RE.test(parts[2] ?? "") &&
    AGY_V1_LEAF_RE.test(parts[3] ?? "")
  );
}

export interface AgyToolCallTarget {
  /** Owning child conversation id when `agy acp` bridged a subagent call over the parent session. */
  subagentId?: string;
  /** Tool call id local to that conversation (`call_<digits>`, `toolu_...`, etc.). */
  callId: string;
}

/**
 * Split `agy acp`'s bridged `<subagentConversationId>:<callId>` tool call ids.
 *
 * When a subagent or Swarm worker executes a bridged tool (such as MCP),
 * `agy acp` emits `session/update` under the parent `sessionId` and prefixes
 * `toolCallId` with the child conversation id. Stripping that prefix yields
 * both the owning subagent id and the local call id persisted in the child's
 * own conversation store.
 */
export function splitAgyToolCallTarget(
  rawToolCallId: string,
  parentSessionId?: string | null,
): AgyToolCallTarget {
  let remaining = rawToolCallId;
  let ownerId: string | undefined;
  for (;;) {
    const colon = remaining.indexOf(":");
    if (colon <= 0 || colon >= remaining.length - 1) break;
    const candidate = remaining.slice(0, colon);
    if (!isValidAgyConversationId(candidate)) break;
    ownerId = candidate;
    remaining = remaining.slice(colon + 1);
  }
  if (ownerId && ownerId !== parentSessionId) {
    return { subagentId: ownerId, callId: remaining };
  }
  return { callId: remaining };
}
