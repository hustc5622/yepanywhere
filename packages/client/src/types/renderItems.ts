import type { CodexAsyncMessage } from "@yep-anywhere/shared";
import type { SessionDisplaySegment } from "@yep-anywhere/shared";
import type { ContentBlock, Message } from "../types";

/**
 * RenderItem types for the preprocessed message rendering system.
 *
 * Instead of rendering Message[] directly, we preprocess into RenderItem[]
 * that pairs tool_use with tool_result for unified display.
 */

export type RenderItem =
  | TextItem
  | ThinkingItem
  | ToolCallItem
  | UserPromptItem
  | SessionSetupItem
  | SystemItem
  | DisplayToolGroupItem
  | DisplayProcessItem
  | DisplayArtifactItem
  | DisplaySwarmItem
  | CodexNativeItem;

/** Base fields shared by all render items */
interface RenderItemBase {
  /** Source JSONL messages that contributed to this item (for debugging) */
  sourceMessages: Message[];
  /** True if this item is from a Task subagent */
  isSubagent?: boolean;
}

export interface TextItem extends RenderItemBase {
  type: "text";
  id: string;
  text: string;
  /** Codex assistant phase; commentary is an explicit model progress update. */
  phase?: "commentary" | "final_answer";
  asyncMessage?: CodexAsyncMessage;
  /** True if this text is still being streamed */
  isStreaming?: boolean;
  /** Pre-rendered HTML from server (for completed messages) */
  augmentHtml?: string;
}

export interface ThinkingItem extends RenderItemBase {
  type: "thinking";
  id: string;
  thinking: string;
  signature?: string;
  status: "streaming" | "complete";
  /**
   * Handle for reasoning that arrived as a bounded preview.
   *
   * The display page never ships full reasoning bodies; rows created from it
   * carry this handle so expanding can fetch the remainder on demand.
   */
  detail?: ThinkingDetailRef;
}

export interface ThinkingDetailRef {
  projectId: string;
  sessionId: string;
  revision: string;
  branchId?: string;
  detailRef: string;
  /** True when the inline text is only a preview of a longer body. */
  truncated: boolean;
}

export interface ToolCallItem extends RenderItemBase {
  type: "tool_call";
  id: string; // tool_use.id
  toolName: string; // tool_use.name
  toolInput: unknown; // tool_use.input
  toolResult?: ToolResultData; // undefined while pending
  status: "pending" | "complete" | "error" | "aborted";
  /** Live streaming output preview while the tool is still running. */
  partialOutput?: string;
}

export interface ToolResultData {
  content: string;
  isError: boolean;
  /** Structured result from JSONL toolUseResult field */
  structured?: unknown;
}

export interface UserPromptItem extends RenderItemBase {
  type: "user_prompt";
  id: string;
  content: string | ContentBlock[];
}

export interface SessionSetupItem extends RenderItemBase {
  type: "session_setup";
  id: string;
  title: string;
  prompts: Array<string | ContentBlock[]>;
}

export interface SystemItem extends RenderItemBase {
  type: "system";
  id: string;
  subtype: "compact_boundary" | "status" | "init" | string;
  content: string;
  /** For status subtype: the current status (e.g., "compacting") */
  status?: "compacting" | null;
}

export type DisplayToolGroupSegment = Extract<
  SessionDisplaySegment,
  { type: "tool_group" | "action_required" }
>;

/** Lightweight group header whose normalized messages load only on expand. */
export interface DisplayToolGroupItem extends RenderItemBase {
  type: "display_tool_group";
  id: string;
  group: DisplayToolGroupSegment;
  projectId: string;
  sessionId: string;
  revision: string;
  branchId?: string;
  /** Suppress coordination logs only when this group belongs to the main timeline. */
  mainTimeline?: boolean;
  /** Native task/wait rows that already represent these call ids. */
  representedAgentCallIds?: string[];
}

/**
 * Collapsed working steps of a settled answer. The folded members (reasoning,
 * progress updates, tool groups) load only when the reader expands the row.
 */
export interface DisplayProcessItem extends RenderItemBase {
  type: "display_process";
  id: string;
  process: Extract<SessionDisplaySegment, { type: "process" }>;
  projectId: string;
  sessionId: string;
  revision: string;
  branchId?: string;
}

/**
 * User-facing document artifact card kept outside the folded working steps.
 */
export interface DisplayArtifactItem extends RenderItemBase {
  type: "display_artifact";
  id: string;
  artifact: Extract<SessionDisplaySegment, { type: "artifact" }>;
  projectId: string;
  sessionId: string;
  branchId?: string;
}

/**
 * Antigravity native Swarm board summary card kept outside folded working steps.
 */
export interface DisplaySwarmItem extends RenderItemBase {
  type: "display_swarm";
  id: string;
  swarm: Extract<SessionDisplaySegment, { type: "swarm" }>;
  projectId: string;
  sessionId: string;
  branchId?: string;
}

/**
 * Codex app-server native ThreadItem projected through the canonical overlay.
 *
 * The server emits these as system messages with `subtype: "codex_native_item"`
 * carrying a `codexThreadItem` payload. The client splits them out from generic
 * system messages so dedicated renderers can surface plan, sub-agent activity,
 * and collaboration tool-call content that the generic system renderer would
 * silently drop.
 */
export interface CodexSubagentCommunicationPreview {
  text?: string;
  encrypted: boolean;
  truncated?: boolean;
}

export interface CodexSubagentActivity {
  entryKind?: "spawn" | "followup";
  /** A paginated terminal event whose dispatch is not in the loaded history. */
  orphanTerminal?: boolean;
  /** Stable event identities retain replay deduplication after aggregation. */
  events: Array<{
    id: string;
    nativeId?: string;
    kind: string;
    /** Scoped message identity retains its original execution on replay. */
    communicationKey?: string;
  }>;
  task?: CodexSubagentCommunicationPreview;
  result?: CodexSubagentCommunicationPreview;
}

export interface CodexNativeItem extends RenderItemBase {
  type: "codex_native_item";
  id: string;
  /** Project context for links to child conversations in the display page. */
  projectId?: string;
  /** The projected ThreadItem payload (type + item-specific fields). */
  threadItem: {
    type: string;
    id?: string;
    [key: string]: unknown;
  };
  /** Whether this item is mid-stream ("started") or finished ("completed"). */
  lifecycle: "started" | "completed";
  /** The Codex thread id this item belongs to, when known. */
  threadId?: string;
  /** The Codex turn id this item belongs to, when known. */
  turnId?: string;
  /** One child execution, assembled from its lifecycle events. */
  subagentActivity?: CodexSubagentActivity;
}
