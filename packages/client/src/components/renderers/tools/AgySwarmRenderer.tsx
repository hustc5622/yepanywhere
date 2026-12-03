import { formatAgyModelLabel } from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { useOptionalSessionMetadata } from "../../../contexts/SessionMetadataContext";
import { useSubagentDetail } from "../../../contexts/SubagentDetailContext";
import { useOptionalSwarmBoard } from "../../../contexts/SwarmBoardContext";
import { useOptionalI18n } from "../../../i18n";
import english from "../../../i18n/en.json";
import type { ToolRenderer } from "./types";

type JsonRecord = Record<string, unknown>;
type SwarmLabelKey = Extract<keyof typeof english, `swarm${string}`>;

function SwarmLabel({ label, seq }: { label: SwarmLabelKey; seq?: number }) {
  const i18n = useOptionalI18n();
  return (
    i18n?.t(label, seq === undefined ? undefined : { seq }) ??
    (seq === undefined
      ? english[label]
      : english[label].replace("{seq}", String(seq)))
  );
}

const stateLabels = new Map<string, SwarmLabelKey>([
  ["working", "swarmStateWorking"],
  ["waiting", "swarmStateWaiting"],
  ["stopped", "swarmStateStopped"],
  ["killed", "swarmStateKilled"],
]);

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function getString(
  record: JsonRecord | null,
  ...keys: string[]
): string | undefined {
  if (!record) return undefined;
  for (const key of keys) {
    const val = record[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function getNumber(record: JsonRecord | null, key: string): number | undefined {
  const val = record?.[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function extractText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    const joined = value
      .map((item) => getString(asRecord(item), "text") ?? "")
      .join("");
    return joined || null;
  }
  const rec = asRecord(value);
  return getString(rec, "content", "text") ?? null;
}

function parseJsonResult(value: unknown): JsonRecord | null {
  const text = extractText(value);
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (asRecord(parsed)) return parsed as JsonRecord;
    } catch {
      // plain text fallback
    }
  }
  return asRecord(value);
}

function compactText(text: string, maxLen = 96): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length > maxLen
    ? `${flat.slice(0, maxLen - 1).trimEnd()}…`
    : flat;
}

function OpenAgentButton({
  conversationId,
  name,
}: {
  conversationId?: string;
  name?: string;
}) {
  const subagentDetail = useSubagentDetail();
  const sessionMeta = useOptionalSessionMetadata();
  const swarmBoard = useOptionalSwarmBoard();
  const i18n = useOptionalI18n();

  const resolvedId =
    conversationId ??
    (name ? swarmBoard?.resolveMemberConversationId(name) : undefined);
  const parentSessionId = sessionMeta?.sessionId ?? swarmBoard?.sessionId;

  if (!subagentDetail || !resolvedId || !parentSessionId) return null;

  return (
    <button
      type="button"
      className="display-swarm-btn swarm-tool-open-agent-btn"
      onClick={(e) => {
        e.stopPropagation();
        subagentDetail.openAgent({
          agentId: resolvedId,
          parentSessionId,
          name: name ? (name.startsWith("@") ? name : `@${name}`) : resolvedId,
        });
      }}
    >
      {i18n?.t("swarmOpenConversation") ?? "Conversation →"}
    </button>
  );
}

function KVRow({ label, value }: { label: ReactNode; value: ReactNode }) {
  return (
    <div className="agy-swarm-tool-kv">
      <span className="agy-swarm-tool-key">{label}</span>
      <span className="agy-swarm-tool-val">{value}</span>
    </div>
  );
}

// =============================================================================
// 1. `swarm` Tool Renderer
// =============================================================================

function SwarmToolUseView({ input }: { input: unknown }) {
  const rec = asRecord(input);
  const action = getString(rec, "action") ?? "swarm";
  const name = getString(rec, "name");
  const model = getString(rec, "model");
  const modelLabel = formatAgyModelLabel(model) ?? model;
  const workspace = getString(rec, "workspace");
  const title = getString(rec, "title");
  const brief = getString(rec, "brief");
  const channel = getString(rec, "channel");
  const op = getString(rec, "op");
  const topic = getString(rec, "topic");

  return (
    <div className="agy-swarm-tool-box">
      <div className="agy-swarm-tool-header">
        <span className="swarm-member-model">{action}</span>
        {name && <code className="swarm-member-name">@{name}</code>}
        {modelLabel && <span className="swarm-member-model">{modelLabel}</span>}
        {workspace && workspace !== "inherit" && (
          <span className="swarm-member-workspace">{workspace}</span>
        )}
        {channel && <span className="swarm-board-channel-tag">#{channel}</span>}
        {op && <span className="swarm-member-workspace">{op}</span>}
      </div>
      {title && (
        <KVRow label={<SwarmLabel label="swarmToolTitle" />} value={title} />
      )}
      {topic && (
        <KVRow label={<SwarmLabel label="swarmToolTopic" />} value={topic} />
      )}
      {brief && <div className="agy-swarm-tool-brief">{brief}</div>}
    </div>
  );
}

function SwarmToolResultView({
  result,
  isError,
  input,
}: {
  result: unknown;
  isError: boolean;
  input?: unknown;
}) {
  const parsed = parseJsonResult(result);
  const rawText = extractText(result);
  const inRec = asRecord(input);
  const action = getString(inRec, "action");

  if (isError || !parsed) {
    return (
      <pre className={`tool-fallback ${isError ? "tool-fallback-error" : ""}`}>
        <code>{rawText ?? JSON.stringify(result, null, 2)}</code>
      </pre>
    );
  }

  // `swarm add` result (single or batch members/added/workers)
  if (action === "add" || getString(parsed, "status") === "added") {
    const batchRaw =
      (Array.isArray(parsed.members) && parsed.members) ||
      (Array.isArray(parsed.added) && parsed.added) ||
      (Array.isArray(parsed.workers) && parsed.workers) ||
      null;
    const batchMembers = batchRaw
      ? batchRaw.flatMap((m) => (asRecord(m) ? [m as JsonRecord] : []))
      : [];
    if (batchMembers.length > 0) {
      return (
        <div className="agy-swarm-tool-box">
          <div className="agy-swarm-tool-header">
            <span className="swarm-board-tag swarm-board-tag--done">
              <SwarmLabel label="swarmToolAdded" />
            </span>
            <span className="swarm-board-seq">{batchMembers.length}</span>
          </div>
          <div className="swarm-member-list">
            {batchMembers.map((m, idx) => {
              const mName = getString(m, "name") ?? `member-${idx + 1}`;
              const mConvId = getString(m, "conversation_id", "conversationId");
              const mModelLabel =
                getString(m, "model_display_name") ??
                formatAgyModelLabel(getString(m, "model")) ??
                getString(m, "model");
              return (
                <div key={mConvId ?? mName} className="swarm-member-row">
                  <div className="swarm-member-identity">
                    <code className="swarm-member-name">@{mName}</code>
                    {mModelLabel && (
                      <span className="swarm-member-model">{mModelLabel}</span>
                    )}
                    <OpenAgentButton conversationId={mConvId} name={mName} />
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      );
    }

    const name = getString(parsed, "name") ?? getString(inRec, "name");
    const convId = getString(parsed, "conversation_id", "conversationId");
    const modelLabel =
      getString(parsed, "model_display_name") ??
      formatAgyModelLabel(getString(parsed, "model")) ??
      getString(parsed, "model");
    return (
      <div className="agy-swarm-tool-box">
        <div className="agy-swarm-tool-header">
          <span className="swarm-board-tag swarm-board-tag--done">
            <SwarmLabel label="swarmToolAdded" />
          </span>
          {name && <code className="swarm-member-name">@{name}</code>}
          {modelLabel && (
            <span className="swarm-member-model">{modelLabel}</span>
          )}
          <OpenAgentButton conversationId={convId} name={name} />
        </div>
      </div>
    );
  }

  // `swarm status` result
  if (Array.isArray(parsed.members)) {
    const title = getString(parsed, "title");
    const head = getNumber(parsed, "head");
    const members = parsed.members.flatMap((m) =>
      asRecord(m) ? [m as JsonRecord] : [],
    );
    return (
      <div className="agy-swarm-tool-box">
        {(title || head !== undefined) && (
          <div className="agy-swarm-tool-header">
            {title && <strong>{title}</strong>}
            {head !== undefined && (
              <span className="swarm-board-seq">head #{head}</span>
            )}
          </div>
        )}
        <div className="swarm-member-list">
          {members.map((m, idx) => {
            const mName = getString(m, "name") ?? `member-${idx}`;
            const role = getString(m, "role");
            const state = getString(m, "state") ?? "waiting";
            const stateLabel = stateLabels.get(state);
            const modelLabel =
              getString(m, "model_display_name") ??
              formatAgyModelLabel(getString(m, "model")) ??
              getString(m, "model");
            const convId = getString(m, "conversation_id", "conversationId");
            const isCoordinator =
              role === "coordinator" || mName === "coordinator";
            return (
              <div key={mName} className="swarm-member-row">
                <div className="swarm-member-identity">
                  <span
                    className={`swarm-member-dot ${
                      state === "working"
                        ? "is-working"
                        : state === "killed" || m.killed === true
                          ? "is-killed"
                          : "is-waiting"
                    }`}
                    aria-hidden="true"
                  />
                  <code className="swarm-member-name">@{mName}</code>
                  {modelLabel && (
                    <span className="swarm-member-model">{modelLabel}</span>
                  )}
                  <span className="swarm-member-state">
                    {stateLabel ? <SwarmLabel label={stateLabel} /> : state}
                  </span>
                </div>
                {!isCoordinator && (
                  <OpenAgentButton conversationId={convId} name={mName} />
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // `swarm models` result
  if (Array.isArray(parsed.models)) {
    const models = parsed.models.filter(
      (m): m is string => typeof m === "string",
    );
    const displayNames = asRecord(parsed.display_names);
    const quotas = asRecord(parsed.quotas);
    return (
      <div className="agy-swarm-tool-box">
        <div className="agy-swarm-models-grid">
          {models.map((slug) => {
            const label =
              getString(displayNames, slug) ??
              formatAgyModelLabel(slug) ??
              slug;
            const quotaRec = asRecord(quotas?.[slug]);
            const remaining = getString(quotaRec, "quota_remaining");
            return (
              <div key={slug} className="agy-swarm-model-pill">
                <span>{label}</span>
                {remaining && (
                  <span className="agy-swarm-model-quota">{remaining}</span>
                )}
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  // Generic action acknowledgment (`titled`, `killed`, `switched`, `channel`)
  const status = getString(parsed, "status") ?? "ok";
  const targetName = getString(parsed, "name") ?? getString(inRec, "name");
  const title = getString(parsed, "title");
  const modelLabel =
    getString(parsed, "model_display_name") ??
    formatAgyModelLabel(getString(parsed, "model"));

  return (
    <div className="agy-swarm-tool-box">
      <div className="agy-swarm-tool-header">
        <span className="swarm-board-tag swarm-board-tag--done">{status}</span>
        {targetName && <code className="swarm-member-name">@{targetName}</code>}
        {modelLabel && <span className="swarm-member-model">{modelLabel}</span>}
        {title && <span>{title}</span>}
      </div>
    </div>
  );
}

const agySwarmToolRenderer: ToolRenderer = {
  tool: "swarm",
  displayName: "Swarm",
  getDisplayName(input) {
    const action = getString(asRecord(input), "action");
    return action ? `Swarm (${action})` : "Swarm";
  },
  getUseSummary(input) {
    const rec = asRecord(input);
    const action = getString(rec, "action") ?? "swarm";
    const name = getString(rec, "name");
    const model = getString(rec, "model");
    const modelLabel = formatAgyModelLabel(model) ?? model;
    if (action === "add") {
      return `${name ? `@${name}` : "worker"}${modelLabel ? ` · ${modelLabel}` : ""}`;
    }
    if (action === "kill" && name) return `kill @${name}`;
    if (action === "title") return getString(rec, "title") ?? "title";
    if (action === "model") {
      return `${name ? `@${name} → ` : ""}${modelLabel ?? "model"}`;
    }
    return action;
  },
  getResultSummary(result, isError, input) {
    if (isError) return "failed";
    const parsed = parseJsonResult(result);
    const inRec = asRecord(input);
    const action = getString(inRec, "action");
    if (action === "add" || getString(parsed, "status") === "added") {
      const batch =
        (Array.isArray(parsed?.members) && parsed.members) ||
        (Array.isArray(parsed?.added) && parsed.added) ||
        (Array.isArray(parsed?.workers) && parsed.workers) ||
        null;
      if (batch && batch.length > 0) {
        return `added ${batch.length} members`;
      }
      const name = getString(parsed, "name") ?? getString(inRec, "name");
      const modelLabel =
        getString(parsed, "model_display_name") ??
        formatAgyModelLabel(getString(parsed, "model"));
      return `added ${name ? `@${name}` : ""}${modelLabel ? ` (${modelLabel})` : ""}`.trim();
    }
    if (Array.isArray(parsed?.members)) {
      return `${parsed.members.length} members`;
    }
    if (Array.isArray(parsed?.models)) {
      return `${parsed.models.length} models`;
    }
    return getString(parsed, "status") ?? "done";
  },
  renderToolUse(input) {
    return <SwarmToolUseView input={input} />;
  },
  renderToolResult(result, isError, _context, input) {
    return (
      <SwarmToolResultView result={result} isError={isError} input={input} />
    );
  },
};

// =============================================================================
// 2. `read_board`, `post_message`, `swarm_wait` Renderers
// =============================================================================

const agyReadBoardRenderer: ToolRenderer = {
  tool: "read_board",
  displayName: "Swarm Board Read",
  getUseSummary(input) {
    const rec = asRecord(input);
    const ch = getString(rec, "channel");
    const since = getNumber(rec, "since");
    return (
      `${ch ? `#${ch} ` : ""}${since !== undefined ? `since #${since}` : ""}`.trim() ||
      "board"
    );
  },
  getResultSummary(result, isError) {
    if (isError) return "failed";
    const parsed = parseJsonResult(result);
    const count = Array.isArray(parsed?.messages) ? parsed.messages.length : 0;
    const head = getNumber(parsed, "head");
    return `${count} posts${head !== undefined ? ` (head #${head})` : ""}`;
  },
  renderToolUse(input) {
    const rec = asRecord(input);
    const since = getNumber(rec, "since");
    const channel = getString(rec, "channel");
    return (
      <div className="agy-swarm-tool-box">
        <div className="agy-swarm-tool-header">
          {channel && (
            <span className="swarm-board-channel-tag">#{channel}</span>
          )}
          {since !== undefined && (
            <span className="swarm-board-seq">since #{since}</span>
          )}
        </div>
      </div>
    );
  },
  renderToolResult(result, isError) {
    const parsed = parseJsonResult(result);
    if (isError || !parsed || !Array.isArray(parsed.messages)) {
      return (
        <pre
          className={`tool-fallback ${isError ? "tool-fallback-error" : ""}`}
        >
          <code>{extractText(result) ?? JSON.stringify(result, null, 2)}</code>
        </pre>
      );
    }
    const msgs = parsed.messages.flatMap((m) =>
      asRecord(m) ? [m as JsonRecord] : [],
    );
    return (
      <div className="agy-swarm-tool-box">
        {msgs.length === 0 ? (
          <span className="agy-swarm-tool-muted">
            <SwarmLabel label="swarmToolNoNewMessages" />
          </span>
        ) : (
          <div className="swarm-board-list">
            {msgs.map((m, idx) => {
              const seq = getNumber(m, "seq") ?? idx + 1;
              const agent = getString(m, "agent") ?? "coordinator";
              const text = getString(m, "text") ?? "";
              return (
                <div key={seq} className="swarm-board-msg">
                  <div className="swarm-board-msg-header">
                    <span className="swarm-board-seq">#{seq}</span>
                    <code className="swarm-board-agent">@{agent}</code>
                  </div>
                  <div className="swarm-board-msg-body">{text}</div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  },
};

const agyPostMessageRenderer: ToolRenderer = {
  tool: "post_message",
  displayName: "Swarm Post",
  getUseSummary(input) {
    const rec = asRecord(input);
    const ch = getString(rec, "channel");
    const text = getString(rec, "text") ?? "";
    return `${ch && ch !== "main" ? `#${ch} ` : ""}${compactText(text, 60)}`.trim();
  },
  getResultSummary(result, isError, input) {
    if (isError) return "failed";
    const parsed = parseJsonResult(result);
    const seq = getNumber(parsed, "seq");
    const text = getString(asRecord(input), "text") ?? "";
    return `${seq !== undefined ? `#${seq} · ` : ""}${compactText(text, 50)}`;
  },
  renderToolUse(input) {
    const rec = asRecord(input);
    const channel = getString(rec, "channel");
    const text = getString(rec, "text") ?? "";
    return (
      <div className="agy-swarm-tool-box">
        {channel && channel !== "main" && (
          <div className="agy-swarm-tool-header">
            <span className="swarm-board-channel-tag">#{channel}</span>
          </div>
        )}
        <div className="swarm-board-msg-body">{text}</div>
      </div>
    );
  },
  renderToolResult(result, isError) {
    const parsed = parseJsonResult(result);
    if (isError || !parsed) {
      return (
        <pre
          className={`tool-fallback ${isError ? "tool-fallback-error" : ""}`}
        >
          <code>{extractText(result) ?? JSON.stringify(result, null, 2)}</code>
        </pre>
      );
    }
    const seq = getNumber(parsed, "seq");
    const status = getString(parsed, "status") ?? "posted";
    return (
      <div className="agy-swarm-tool-box">
        <div className="agy-swarm-tool-header">
          <span className="swarm-board-tag swarm-board-tag--done">
            {status}
          </span>
          {seq !== undefined && <span className="swarm-board-seq">#{seq}</span>}
        </div>
      </div>
    );
  },
};

const agySwarmWaitRenderer: ToolRenderer = {
  tool: "swarm_wait",
  displayName: "Swarm Wait",
  getUseSummary(input) {
    const since = getNumber(asRecord(input), "since");
    return since !== undefined ? `since #${since}` : "waiting on board";
  },
  getResultSummary(result, isError) {
    if (isError) return "failed";
    const parsed = parseJsonResult(result);
    const head = getNumber(parsed, "head");
    return head !== undefined ? `woke at #${head}` : "woke";
  },
  renderToolUse(input) {
    const rec = asRecord(input);
    const since = getNumber(rec, "since");
    return (
      <div className="agy-swarm-tool-box">
        <span className="agy-swarm-tool-muted">
          <SwarmLabel
            label={since === undefined ? "swarmToolWait" : "swarmToolWaitSince"}
            seq={since}
          />
        </span>
      </div>
    );
  },
  renderToolResult(result, isError) {
    const raw = extractText(result);
    if (isError) {
      return (
        <pre className="tool-fallback tool-fallback-error">
          <code>{raw ?? JSON.stringify(result, null, 2)}</code>
        </pre>
      );
    }
    return (
      <div className="agy-swarm-tool-box">
        <span className="agy-swarm-tool-muted">
          {raw || <SwarmLabel label="swarmToolWoke" />}
        </span>
      </div>
    );
  },
};

// =============================================================================
// 3. `agy_send_message` & `agy_manage_subagents` Renderers
// =============================================================================

const agySendMessageRenderer: ToolRenderer = {
  tool: "agy_send_message",
  displayName: "Send Subagent Message",
  getUseSummary(input) {
    const rec = asRecord(input);
    const recipient = getString(rec, "recipient", "Recipient") ?? "subagent";
    const message = getString(rec, "message", "Message") ?? "";
    return `→ ${recipient.slice(0, 12)} · ${compactText(message, 48)}`;
  },
  getResultSummary(_result, isError, input) {
    if (isError) return "failed";
    const rec = asRecord(input);
    const recipient = getString(rec, "recipient", "Recipient") ?? "subagent";
    return `sent → ${recipient.slice(0, 12)}`;
  },
  renderToolUse(input) {
    const rec = asRecord(input);
    const recipient = getString(rec, "recipient", "Recipient");
    const message = getString(rec, "message", "Message") ?? "";
    return (
      <div className="agy-swarm-tool-box">
        <div className="agy-swarm-tool-header">
          {recipient && <code className="swarm-member-name">{recipient}</code>}
          <OpenAgentButton conversationId={recipient} />
        </div>
        {message && <div className="agy-swarm-tool-brief">{message}</div>}
      </div>
    );
  },
  renderToolResult(result, isError) {
    const raw = extractText(result);
    return (
      <div className="agy-swarm-tool-box">
        <span className={`agy-swarm-tool-muted${isError ? " is-error" : ""}`}>
          {raw || (isError ? "Failed" : "Sent")}
        </span>
      </div>
    );
  },
};

const agyManageSubagentsRenderer: ToolRenderer = {
  tool: "agy_manage_subagents",
  displayName: "Manage Subagents",
  getUseSummary(input) {
    const rec = asRecord(input);
    return getString(rec, "action", "Action") ?? "list";
  },
  getResultSummary(_result, isError, input) {
    if (isError) return "failed";
    const rec = asRecord(input);
    return getString(rec, "action", "Action") ?? "done";
  },
  renderToolUse(input) {
    const rec = asRecord(input);
    const action = getString(rec, "action", "Action") ?? "list";
    const ids = Array.isArray(rec?.ConversationIds)
      ? rec.ConversationIds.filter((x): x is string => typeof x === "string")
      : [];
    return (
      <div className="agy-swarm-tool-box">
        <div className="agy-swarm-tool-header">
          <span className="swarm-member-model">{action}</span>
          {ids.map((id) => (
            <code key={id} className="swarm-member-name">
              {id.slice(0, 8)}
            </code>
          ))}
        </div>
      </div>
    );
  },
  renderToolResult(result, isError) {
    const raw = extractText(result);
    return (
      <pre className={`tool-fallback ${isError ? "tool-fallback-error" : ""}`}>
        <code>{raw ?? JSON.stringify(result, null, 2)}</code>
      </pre>
    );
  },
};

export const agySwarmRenderers: ToolRenderer[] = [
  agySwarmToolRenderer,
  agyReadBoardRenderer,
  agyPostMessageRenderer,
  agySwarmWaitRenderer,
  agySendMessageRenderer,
  agyManageSubagentsRenderer,
];
