import {
  type BackgroundWorkItem,
  isSideConversationOnlyBackgroundWork,
} from "@yep-anywhere/shared";
import { useEffect, useState } from "react";
import { useSubagentDetail } from "../contexts/SubagentDetailContext";
import { useOptionalSwarmBoard } from "../contexts/SwarmBoardContext";
import { useI18n } from "../i18n";
import {
  backgroundWorkItemTitle,
  backgroundWorkKindLabel,
  formatBackgroundWorkTiming,
} from "../lib/backgroundWork";

const DEFAULT_VISIBLE_ITEMS = 3;
const TIMING_TICK_MS = 15_000;

export interface BackgroundWorkBannerProps {
  items?: BackgroundWorkItem[];
  onOpenSideConversation?: () => void;
  onCloseSideConversation?: () => void | Promise<void>;
  sideConversationBusy?: boolean;
}

export function BackgroundWorkBanner({
  items,
  onOpenSideConversation,
  onCloseSideConversation,
  sideConversationBusy = false,
}: BackgroundWorkBannerProps) {
  const { t } = useI18n();
  const swarmBoard = useOptionalSwarmBoard();
  const subagentDetail = useSubagentDetail();
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [showAll, setShowAll] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasTimedItems = Boolean(
    items?.some(
      (item) => item.startedAt || item.nextRunAt || item.lastActivityAt,
    ),
  );
  useEffect(() => {
    if (!hasTimedItems) return;
    setNowMs(Date.now());
    const timer = setInterval(() => setNowMs(Date.now()), TIMING_TICK_MS);
    return () => clearInterval(timer);
  }, [hasTimedItems]);

  if (!items || items.length === 0) {
    return (
      <div className="display-tool-group-state" role="status">
        {t("sessionDisplayBackground")}
      </div>
    );
  }

  const toggleDetail = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  if (isSideConversationOnlyBackgroundWork(items)) {
    const primary = items[0];
    const running = items.some((item) => item.status === "running");
    const questionSummary =
      primary && primary.label !== "Side conversation"
        ? primary.label
        : undefined;
    const secondaryText = primary?.detail ?? questionSummary;
    const timing = primary
      ? formatBackgroundWorkTiming(primary, nowMs, t)
      : null;

    return (
      <div
        className="background-work-banner background-work-banner--side"
        role="status"
      >
        <div className="background-work-banner__header">
          <span
            className={`background-work-banner__dot${running ? " is-pulsing" : ""}`}
            aria-hidden="true"
          />
          <span className="background-work-banner__title">
            {running
              ? t("sessionDisplaySideConversationRunning")
              : t("sessionDisplaySideConversationIdle")}
          </span>
          {timing && <span className="background-work-meta">{timing}</span>}
          <span className="background-work-actions">
            {onOpenSideConversation && (
              <button
                type="button"
                className="background-work-action"
                onClick={onOpenSideConversation}
              >
                {t("backgroundWorkOpenSide")}
              </button>
            )}
            {onCloseSideConversation && (
              <button
                type="button"
                className="background-work-action background-work-action--subtle"
                disabled={sideConversationBusy}
                onClick={() => void onCloseSideConversation()}
              >
                {t("backgroundWorkCloseSide")}
              </button>
            )}
          </span>
        </div>
        {secondaryText && (
          <div className="background-work-banner__note">{secondaryText}</div>
        )}
      </div>
    );
  }

  const nonSideItems = items.filter(
    (item) => item.kind !== "side_conversation",
  );
  const wakesSession = nonSideItems.some((item) => item.wakesSession !== false);
  const heading = wakesSession
    ? nonSideItems.length > 1
      ? t("sessionDisplayBackgroundCount", {
          count: String(nonSideItems.length),
        })
      : t("sessionDisplayBackground")
    : nonSideItems.length > 1
      ? t("sessionDisplayBackgroundDaemonCount", {
          count: String(nonSideItems.length),
        })
      : t("sessionDisplayBackgroundDaemon");

  const visibleItems = showAll ? items : items.slice(0, DEFAULT_VISIBLE_ITEMS);
  const hiddenCount = items.length - visibleItems.length;

  return (
    <div className="background-work-banner" role="status">
      <div className="background-work-banner__header">
        <span
          className="background-work-banner__dot is-pulsing"
          aria-hidden="true"
        />
        <span className="background-work-banner__title">{heading}</span>
      </div>
      <ul className="background-work-list">
        {visibleItems.map((item) => {
          const title = backgroundWorkItemTitle(item, t);
          const timing = formatBackgroundWorkTiming(item, nowMs, t);
          const detailExpanded = expandedIds.has(item.id);
          const recurringLabel = item.recurring
            ? item.kind === "command"
              ? t("backgroundWorkDaemon")
              : t("backgroundWorkRecurring")
            : null;
          const sideStateLabel =
            item.kind === "side_conversation"
              ? item.status === "running"
                ? t("backgroundWorkSideRunning")
                : t("backgroundWorkSideIdle")
              : null;

          const target = item.target;
          const subagentTargetId =
            target?.type === "subagent"
              ? target.agentId
              : target?.type === "swarm"
                ? target.agentId
                : undefined;
          const swarmTargetTab =
            target?.type === "swarm" ? target.tab : undefined;

          return (
            <li key={item.id} className="background-work-item">
              <div className="background-work-item__row">
                <span
                  className={`background-work-kind background-work-kind--${item.kind}`}
                >
                  {backgroundWorkKindLabel(item.kind, t)}
                </span>
                <span className="background-work-label" title={title}>
                  {title}
                </span>
                {recurringLabel && (
                  <span className="background-work-tag">{recurringLabel}</span>
                )}
                {sideStateLabel && (
                  <span className="background-work-tag">{sideStateLabel}</span>
                )}
                {timing && (
                  <span className="background-work-meta">{timing}</span>
                )}
                <span className="background-work-actions">
                  {item.detail && (
                    <button
                      type="button"
                      className="background-work-action background-work-action--subtle"
                      aria-expanded={detailExpanded}
                      onClick={() => toggleDetail(item.id)}
                    >
                      {detailExpanded
                        ? t("backgroundWorkHideDetail")
                        : t("backgroundWorkShowDetail")}
                    </button>
                  )}
                  {subagentTargetId && subagentDetail && (
                    <button
                      type="button"
                      className="background-work-action"
                      onClick={() =>
                        subagentDetail.openAgent({
                          agentId: subagentTargetId,
                          name: item.label,
                          status: item.status,
                        })
                      }
                    >
                      {t("backgroundWorkOpenSubagent")}
                    </button>
                  )}
                  {target?.type === "swarm" && swarmBoard && (
                    <button
                      type="button"
                      className="background-work-action"
                      onClick={() =>
                        swarmBoard.openBoard({ tab: swarmTargetTab })
                      }
                    >
                      {t("backgroundWorkOpenSwarm")}
                    </button>
                  )}
                  {target?.type === "side_conversation" &&
                    onOpenSideConversation && (
                      <button
                        type="button"
                        className="background-work-action"
                        onClick={onOpenSideConversation}
                      >
                        {t("backgroundWorkOpenSide")}
                      </button>
                    )}
                  {target?.type === "side_conversation" &&
                    onCloseSideConversation && (
                      <button
                        type="button"
                        className="background-work-action background-work-action--subtle"
                        disabled={sideConversationBusy}
                        onClick={() => void onCloseSideConversation()}
                      >
                        {t("backgroundWorkCloseSide")}
                      </button>
                    )}
                </span>
              </div>
              {detailExpanded && item.detail && (
                <div className="background-work-detail">{item.detail}</div>
              )}
            </li>
          );
        })}
      </ul>
      {(hiddenCount > 0 ||
        (showAll && items.length > DEFAULT_VISIBLE_ITEMS)) && (
        <div className="background-work-banner__footer">
          <button
            type="button"
            className="background-work-action background-work-action--subtle"
            onClick={() => setShowAll((prev) => !prev)}
          >
            {showAll
              ? t("backgroundWorkShowLess")
              : t("backgroundWorkShowAll", { count: String(items.length) })}
          </button>
        </div>
      )}
    </div>
  );
}
