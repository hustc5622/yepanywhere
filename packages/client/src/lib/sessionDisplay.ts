import type {
  SessionBranchState,
  SessionDisplayNode,
  SessionDisplayPage,
  SessionDisplaySegment,
  SessionDisplayTurn,
  SessionDisplayUserContent,
} from "@yep-anywhere/shared";
import type { useI18n } from "../i18n";
import type { ContentBlock, Message } from "../types";
import type { RenderItem } from "../types/renderItems";
import {
  collapseCodexSubagentActivities,
  projectCodexMainTimeline,
} from "./preprocessMessagesSubagents";

type DisplayNotice = Extract<SessionDisplaySegment, { type: "notice" }>;
type Translate = ReturnType<typeof useI18n>["t"];

/** Localized one-line label for lightweight display notices. */
export function formatSessionDisplayNotice(
  notice: DisplayNotice,
  t: Translate,
): string {
  const detail = notice.message ?? notice.title;
  const withDetail = (label: string) =>
    detail && detail !== label ? `${label}: ${detail}` : label;
  switch (notice.kind) {
    case "session_setup":
      return t("sessionDisplaySetup", { count: notice.count ?? 1 });
    case "compaction":
      return t("sessionDisplayCompaction");
    case "warning":
      return withDetail(t("sessionDisplayWarning"));
    case "turn_aborted":
      return t("sessionDisplayTurnAborted");
    case "goal":
      return withDetail(t("sessionDisplayGoal"));
    case "plan":
      return withDetail(t("sessionDisplayPlan"));
    case "subagent":
      return withDetail(t("sessionDisplaySubagent"));
    case "inter_agent_message":
      return withDetail(t("codexAgentCommunication"));
    case "agent_wait":
      return t("codexAgentWaiting");
    case "provider_event":
      if (notice.title === "cursor-task") {
        return notice.message
          ? t("sessionDisplayCursorTask", { detail: notice.message })
          : t("sessionDisplayCursorTaskBare");
      }
      return withDetail(t("sessionDisplayProviderEvent"));
  }
}

export interface BuildSessionDisplayRenderItemsOptions {
  projectId: string;
  branchId?: string;
  branchState?: SessionBranchState;
  /** Raw self-owned live tail already rendered from in-memory messages. */
  omitToolGroupDetailRef?: string | null;
  formatNotice: (notice: DisplayNotice) => string;
}

/**
 * Keep the persisted, body-free Inspector index while layering the bounded
 * live tail on top. Exact message replays are removed here; duplicate tool ids
 * from source-native live/persisted shapes are reconciled by preprocessMessages.
 */
export function mergeSessionInspectorMessages(
  indexed: readonly Message[] | null,
  live: readonly Message[],
): Message[] {
  if (!indexed) return [...live];
  const indexedIds = new Set(
    indexed.map((message) => message.uuid ?? message.id).filter(Boolean),
  );
  const indexedCorrelations = new Set(
    indexed
      .map((message) => message.codexCorrelationKey)
      .filter((value): value is string => Boolean(value)),
  );
  return [
    ...indexed,
    ...live.filter((message) => {
      const id = message.uuid ?? message.id;
      const correlation =
        typeof message.codexCorrelationKey === "string"
          ? message.codexCorrelationKey
          : undefined;
      return (
        (!id || !indexedIds.has(id)) &&
        (!correlation || !indexedCorrelations.has(correlation))
      );
    }),
  ];
}

/**
 * Reconnect safe index rows split across transport pages to their owning user
 * prompt, then remove the internal boundary markers before preprocessing.
 */
export function resolveSessionInspectorNavigation(
  messages: readonly Message[],
): Message[] {
  let currentQuestionId: string | undefined;
  const resolved: Message[] = [];
  for (const message of messages) {
    if (message.inspectorQuestionBoundary) {
      currentQuestionId =
        message.inspectorNavigationMessageId ?? message.uuid ?? message.id;
      continue;
    }
    if (currentQuestionId && !message.inspectorNavigationMessageId) {
      resolved.push({
        ...message,
        inspectorNavigationMessageId: currentQuestionId,
      });
    } else {
      resolved.push(message);
    }
  }
  return resolved;
}

export function buildSessionDisplayRenderItems(
  page: SessionDisplayPage,
  options: BuildSessionDisplayRenderItemsOptions,
): RenderItem[] {
  const items: RenderItem[] = [];

  for (const turn of page.turns) {
    if (turn.question) {
      const source = questionSourceMessage(
        page,
        turn.id,
        turn.question,
        options,
      );
      items.push({
        type: "user_prompt",
        id: turn.question.messageId,
        content: projectUserContent(turn.question.content),
        sourceMessages: [source],
      });
    }

    for (const segment of turn.segments) {
      const source = segmentSourceMessage(
        turn.id,
        segment.id,
        segment.timestamp,
        segment.type === "assistant_text"
          ? segment.codexCorrelationKey
          : undefined,
        contentSearchIds(segment),
      );
      switch (segment.type) {
        case "assistant_text":
          items.push({
            type: "text",
            id: segment.id,
            text: segment.content,
            ...(segment.asyncMessage
              ? { asyncMessage: segment.asyncMessage }
              : {}),
            ...(segment.streaming ? { isStreaming: true } : {}),
            ...(segment.renderedHtml
              ? { augmentHtml: segment.renderedHtml }
              : {}),
            ...(segment.phase === "progress"
              ? { phase: "commentary" as const }
              : segment.phase === "final"
                ? { phase: "final_answer" as const }
                : {}),
            sourceMessages: [source],
          });
          break;
        case "thinking":
          items.push({
            type: "thinking",
            id: segment.id,
            thinking: segment.content,
            status: "complete",
            detail: {
              projectId: options.projectId,
              sessionId: page.sessionId,
              revision: page.revision,
              ...(options.branchId ? { branchId: options.branchId } : {}),
              detailRef: segment.detailRef,
              truncated: segment.truncated === true,
            },
            sourceMessages: [source],
          });
          break;
        case "tool_group":
        case "action_required":
          if (
            segment.type === "tool_group" &&
            segment.detailRef === options.omitToolGroupDetailRef
          ) {
            break;
          }
          items.push({
            type: "display_tool_group",
            id: segment.id,
            group: segment,
            projectId: options.projectId,
            sessionId: page.sessionId,
            revision: page.revision,
            ...(options.branchId ? { branchId: options.branchId } : {}),
            sourceMessages: [source],
          });
          break;
        case "error":
          items.push({
            type: "system",
            id: segment.id,
            subtype: "error",
            content: segment.message,
            sourceMessages: [source],
          });
          break;
        case "process":
          items.push({
            type: "display_process",
            id: segment.id,
            process: segment,
            projectId: options.projectId,
            sessionId: page.sessionId,
            revision: page.revision,
            ...(options.branchId ? { branchId: options.branchId } : {}),
            // The end time keeps the turn's "last updated" and duration
            // covering the folded work, not just the visible answer.
            sourceMessages: segment.endedAt
              ? [
                  source,
                  segmentSourceMessage(
                    turn.id,
                    `${segment.id}:end`,
                    segment.endedAt,
                  ),
                ]
              : [source],
          });
          break;
        case "artifact":
          items.push({
            type: "display_artifact",
            id: segment.id,
            artifact: segment,
            projectId: options.projectId,
            sessionId: page.sessionId,
            ...(options.branchId ? { branchId: options.branchId } : {}),
            sourceMessages: [source],
          });
          break;
        case "swarm":
          items.push({
            type: "display_swarm",
            id: segment.id,
            swarm: segment,
            projectId: options.projectId,
            sessionId: page.sessionId,
            ...(options.branchId ? { branchId: options.branchId } : {}),
            sourceMessages: [source],
          });
          break;
        case "notice":
          if (segment.kind === "agent_wait" && segment.agentWait) {
            items.push({
              type: "codex_native_item",
              id: segment.id,
              projectId: options.projectId,
              threadId: page.sessionId,
              turnId:
                typeof source.codexTurnId === "string"
                  ? source.codexTurnId
                  : undefined,
              threadItem: segment.agentWait,
              lifecycle:
                segment.agentWait.status === "running"
                  ? "started"
                  : "completed",
              sourceMessages: [source],
            });
            break;
          }
          if (segment.kind === "subagent" && segment.subagent) {
            items.push({
              type: "codex_native_item",
              id: segment.id,
              projectId: options.projectId,
              threadId: page.sessionId,
              turnId:
                typeof source.codexTurnId === "string"
                  ? source.codexTurnId
                  : undefined,
              threadItem: {
                type: "subAgentActivity",
                ...segment.subagent,
                id: segment.subagent.eventId ?? segment.id,
              },
              lifecycle: segment.status === "running" ? "started" : "completed",
              sourceMessages: [source],
            });
            break;
          }
          if (
            segment.kind === "inter_agent_message" &&
            segment.interAgentMessage
          ) {
            items.push({
              type: "codex_native_item",
              id: segment.id,
              projectId: options.projectId,
              threadId: page.sessionId,
              turnId:
                typeof source.codexTurnId === "string"
                  ? source.codexTurnId
                  : undefined,
              threadItem: segment.interAgentMessage,
              lifecycle: "completed",
              sourceMessages: [source],
            });
            break;
          }
          items.push({
            type: "system",
            id: segment.id,
            subtype:
              segment.kind === "warning"
                ? "warning"
                : segment.kind === "compaction"
                  ? "compact_boundary"
                  : segment.kind === "turn_aborted"
                    ? "turn_aborted"
                    : `display_${segment.kind}`,
            content: options.formatNotice(segment),
            sourceMessages: [source],
          });
          break;
      }
    }
  }

  return collapseCodexSubagentActivities(items);
}

/**
 * Render items for the members of one expanded `process` fold, using the same
 * segment mapping and Codex timeline projection as the main transcript.
 */
export function buildSessionDisplayProcessItems(
  nodes: readonly SessionDisplayNode[],
  options: Omit<BuildSessionDisplayRenderItemsOptions, "branchState"> & {
    sessionId: string;
    revision: string;
    provider?: string;
  },
): RenderItem[] {
  const turns: SessionDisplayTurn[] = [];
  for (const node of nodes) {
    if (node.type !== "segment") continue;
    let turn = turns.at(-1);
    if (!turn || turn.id !== node.turnId) {
      turn = { id: node.turnId, question: null, segments: [] };
      turns.push(turn);
    }
    turn.segments.push(node.segment);
  }
  const items = buildSessionDisplayRenderItems(
    { sessionId: options.sessionId, revision: options.revision, turns },
    options,
  );
  return options.provider === "codex" || options.provider === "codex-oss"
    ? projectCodexMainTimeline(items)
    : items;
}

function questionSourceMessage(
  page: SessionDisplayPage,
  turnId: string,
  question: NonNullable<SessionDisplayPage["turns"][number]["question"]>,
  options: BuildSessionDisplayRenderItemsOptions,
): Message {
  // Fork metadata may arrive after the display snapshot was cached. Resolve
  // the stable prompt id again so its switcher appears without reloading the
  // transcript (or waiting for another provider event).
  const option = options.branchState?.branches.find(
    (candidate) => candidate.id === question.messageId,
  );
  const branch = option ? { ...option, branchId: option.id } : question.branch;
  const siblingBranches = branch
    ? (options.branchState?.branches.filter(
        (candidate) => candidate.parentId === branch.parentId,
      ) ?? [])
    : [];
  const branchMetadata = branch
    ? {
        sessionId: page.sessionId,
        branchId: branch.branchId,
        activeBranchId: options.branchState?.activeBranchId ?? null,
        selectedBranchId: options.branchState?.selectedBranchId ?? null,
        parentId: branch.parentId,
        siblingIndex: branch.siblingIndex,
        siblingCount: branch.siblingCount,
        alternatives: siblingBranches,
      }
    : undefined;
  const content = projectUserContent(question.content);
  return {
    uuid: question.messageId,
    id: question.messageId,
    type: "user",
    role: "user",
    content,
    message: { role: "user", content },
    parentUuid: question.parentMessageId ?? null,
    timestamp: question.timestamp,
    _source: "jsonl",
    ...(question.clientUserMessageId
      ? { clientUserMessageId: question.clientUserMessageId }
      : {}),
    ...(question.codexCorrelationKey
      ? { codexCorrelationKey: question.codexCorrelationKey }
      : {}),
    codexTurnId: turnId.startsWith("turn:")
      ? turnId.slice("turn:".length)
      : turnId,
    ...(branchMetadata ? { branch: branchMetadata } : {}),
  };
}

/** Source message ids that content search may report for this segment. */
function contentSearchIds(
  segment: SessionDisplaySegment,
): string[] | undefined {
  if (segment.type === "assistant_text" && segment.messageId)
    return [segment.messageId];
  if (segment.type === "process" && segment.messageIds?.length)
    return segment.messageIds;
  return undefined;
}

function segmentSourceMessage(
  turnId: string,
  id: string,
  timestamp: string | undefined,
  codexCorrelationKey?: string,
  searchIds?: string[],
): Message {
  return {
    uuid: id,
    id,
    type: "assistant",
    role: "assistant",
    timestamp,
    ...(codexCorrelationKey ? { codexCorrelationKey } : {}),
    ...(searchIds?.length ? { _contentSearchIds: searchIds } : {}),
    codexTurnId: turnId.startsWith("turn:")
      ? turnId.slice("turn:".length)
      : turnId,
    _source: "jsonl",
  };
}

function projectUserContent(
  content: SessionDisplayUserContent,
): string | ContentBlock[] {
  if (typeof content === "string") return content;
  return content.map((block): ContentBlock => {
    if (block.type === "text") return block;
    switch (block.kind) {
      case "image":
        return {
          type: "input_image",
          deferred: true,
          ...(block.mimeType ? { mime_type: block.mimeType } : {}),
        };
      case "audio":
        return {
          type: "input_audio",
          deferred: true,
          ...(block.mimeType ? { mime_type: block.mimeType } : {}),
        };
      case "document":
      case "file":
        return {
          type: "document",
          deferred: true,
          ...(block.mimeType ? { mime_type: block.mimeType } : {}),
        };
    }
  });
}
