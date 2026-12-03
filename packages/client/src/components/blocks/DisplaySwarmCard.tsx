import type {
  AgySwarmBoardMessage,
  AgySwarmMemberSummary,
  AgySwarmSnapshotResponse,
} from "@yep-anywhere/shared";
import { formatAgyModelLabel } from "@yep-anywhere/shared";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../../api/client";
import { useSubagentDetail } from "../../contexts/SubagentDetailContext";
import {
  SwarmBoardContext,
  type SwarmBoardOpenOptions,
  type SwarmBoardTab,
  useOptionalSwarmBoard,
} from "../../contexts/SwarmBoardContext";
import { useDocumentVisibility } from "../../hooks/useDocumentVisibility";
import { useI18n } from "../../i18n";
import type { DisplaySwarmItem } from "../../types/renderItems";
import { DetailPanel, useDetailPanelHistoryHandoff } from "../ui/DetailPanel";

const SWARM_POLL_INTERVAL_MS = 3_000;

// Remember explicit expand/collapse choices across virtualized row remounts.
const expandedSwarmCards = new Map<string, boolean>();
function rememberSwarmExpanded(key: string, value: boolean): void {
  expandedSwarmCards.delete(key);
  expandedSwarmCards.set(key, value);
  while (expandedSwarmCards.size > 300) {
    const first = expandedSwarmCards.keys().next().value;
    if (!first) break;
    expandedSwarmCards.delete(first);
  }
}

export function resetDisplaySwarmStateForTests(): void {
  expandedSwarmCards.clear();
}

function SwarmHubIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="display-swarm-icon"
    >
      <circle cx="8" cy="8" r="2.1" stroke="currentColor" strokeWidth="1.25" />
      <circle cx="3" cy="3.5" r="1.5" stroke="currentColor" strokeWidth="1.2" />
      <circle
        cx="13"
        cy="3.5"
        r="1.5"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <circle
        cx="3"
        cy="12.5"
        r="1.5"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <circle
        cx="13"
        cy="12.5"
        r="1.5"
        stroke="currentColor"
        strokeWidth="1.2"
      />
      <path
        d="M4.3 4.5 6.4 6.5M11.7 4.5 9.6 6.5M4.3 11.5 6.4 9.5M11.7 11.5 9.6 9.5"
        stroke="currentColor"
        strokeWidth="1.15"
        strokeLinecap="round"
      />
    </svg>
  );
}

const BOARD_TOKEN_RE = /(\[done\]|\[stall\]|@#?[A-Za-z0-9_-]+)/giu;

function renderHighlightedBoardText(text: string): ReactNode[] {
  const parts = text.split(BOARD_TOKEN_RE);
  return parts.map((part, idx) => {
    const key = `${idx}:${part.slice(0, 12)}`;
    const lower = part.toLowerCase();
    if (lower === "[done]") {
      return (
        <span key={key} className="swarm-board-tag swarm-board-tag--done">
          {part}
        </span>
      );
    }
    if (lower === "[stall]") {
      return (
        <span key={key} className="swarm-board-tag swarm-board-tag--stall">
          {part}
        </span>
      );
    }
    if (part.startsWith("@")) {
      return (
        <span key={key} className="swarm-board-mention">
          {part}
        </span>
      );
    }
    return part;
  });
}

function formatBoardShortTime(raw: string | undefined): string | null {
  if (!raw) return null;
  const match = /(\d{2}:\d{2}:\d{2})/.exec(raw);
  return match?.[1] ?? raw;
}

function memberStateLabel(
  state: AgySwarmMemberSummary["state"],
  t: ReturnType<typeof useI18n>["t"],
): string {
  switch (state) {
    case "working":
      return t("swarmStateWorking");
    case "waiting":
      return t("swarmStateWaiting");
    case "stopped":
      return t("swarmStateStopped");
    case "killed":
      return t("swarmStateKilled");
  }
}

function SwarmMemberRow({
  member,
  onOpenConversation,
}: {
  member: AgySwarmMemberSummary;
  onOpenConversation?: (id: string, name: string) => void;
}) {
  const { t } = useI18n();
  const modelLabel =
    member.modelDisplayName ??
    formatAgyModelLabel(member.model) ??
    member.model;
  const hasError = Boolean(member.errorMessage);
  const dotClass = hasError
    ? "is-error"
    : member.state === "working"
      ? "is-working"
      : member.state === "killed"
        ? "is-killed"
        : "is-waiting";

  return (
    <div
      className={`swarm-member-row ${hasError ? "has-error" : ""}`}
      data-testid={`swarm-member-${member.name}`}
    >
      <div className="swarm-member-main">
        <div className="swarm-member-identity">
          <span className={`swarm-member-dot ${dotClass}`} aria-hidden="true" />
          <code className="swarm-member-name">@{member.name}</code>
          {modelLabel && (
            <span className="swarm-member-model" title={member.model}>
              {modelLabel}
            </span>
          )}
          {member.workspaceMode && member.workspaceMode !== "inherit" && (
            <span className="swarm-member-workspace">
              {member.workspaceMode}
            </span>
          )}
          <span className={`swarm-member-state state-${member.state}`}>
            {memberStateLabel(member.state, t)}
          </span>
          {member.quotaExhausted && (
            <span className="swarm-member-quota-badge">
              {t("swarmQuotaExhausted")}
            </span>
          )}
        </div>

        {(member.errorMessage || member.activity) && (
          <div
            className={`swarm-member-activity ${member.errorMessage ? "is-error" : ""}`}
          >
            {member.errorMessage ?? member.activity}
          </div>
        )}
      </div>

      {onOpenConversation && (
        <button
          type="button"
          className="display-swarm-btn swarm-member-open-btn"
          onClick={() => onOpenConversation(member.conversationId, member.name)}
        >
          {t("swarmOpenConversation")}
        </button>
      )}
    </div>
  );
}

function SwarmBoardMessagesView({
  snapshot,
  selectedChannel,
  onSelectChannel,
  onOpenConversation,
}: {
  snapshot: AgySwarmSnapshotResponse;
  selectedChannel: string;
  onSelectChannel: (channel: string) => void;
  onOpenConversation?: (id: string, name: string) => void;
}) {
  const { t } = useI18n();

  const memberIdByName = useMemo(() => {
    const map = new Map<string, string>();
    for (const m of snapshot.workers) map.set(m.name, m.conversationId);
    for (const m of snapshot.auxiliaryMembers)
      map.set(m.name, m.conversationId);
    return map;
  }, [snapshot.workers, snapshot.auxiliaryMembers]);

  const visibleMessages = useMemo(() => {
    if (selectedChannel === "*") return snapshot.boardMessages;
    return snapshot.boardMessages.filter((msg) => {
      const ch = msg.channel || "main";
      return ch === selectedChannel;
    });
  }, [snapshot.boardMessages, selectedChannel]);

  const showChannelFilter = snapshot.channels.length > 1;

  return (
    <div className="swarm-board-messages-wrap">
      {showChannelFilter && (
        <div className="swarm-channel-chips" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={selectedChannel === "*"}
            className={`swarm-channel-chip ${selectedChannel === "*" ? "is-active" : ""}`}
            onClick={() => onSelectChannel("*")}
          >
            {t("swarmChannelAll")}
          </button>
          {snapshot.channels.map((ch) => (
            <button
              key={ch}
              type="button"
              role="tab"
              aria-selected={selectedChannel === ch}
              className={`swarm-channel-chip ${selectedChannel === ch ? "is-active" : ""}`}
              onClick={() => onSelectChannel(ch)}
            >
              #{ch}
            </button>
          ))}
        </div>
      )}

      {visibleMessages.length === 0 ? (
        <div className="display-swarm-empty">{t("swarmBoardEmpty")}</div>
      ) : (
        <div className="swarm-board-list" data-testid="swarm-board-messages">
          {visibleMessages.map((msg: AgySwarmBoardMessage) => {
            const workerConvId = memberIdByName.get(msg.agent);
            const channelName = msg.channel || "main";
            const shortTime = formatBoardShortTime(msg.time);

            if (msg.control) {
              return (
                <div
                  key={`ctrl-${msg.seq}`}
                  className="swarm-board-control-row"
                >
                  <span className="swarm-board-seq">#{msg.seq}</span>
                  <span>
                    {msg.control.op}
                    {msg.control.channel ? ` #${msg.control.channel}` : ""}
                    {msg.control.topic ? ` — ${msg.control.topic}` : ""}
                  </span>
                </div>
              );
            }

            return (
              <div key={msg.seq} className="swarm-board-msg">
                <div className="swarm-board-msg-header">
                  <span className="swarm-board-seq">#{msg.seq}</span>
                  {workerConvId && onOpenConversation ? (
                    <button
                      type="button"
                      className="swarm-board-agent-btn"
                      onClick={() =>
                        onOpenConversation(workerConvId, msg.agent)
                      }
                    >
                      @{msg.agent}
                    </button>
                  ) : (
                    <code className="swarm-board-agent">
                      {msg.agent ? `@${msg.agent}` : t("swarmCoordinatorLabel")}
                    </code>
                  )}
                  {channelName !== "main" && (
                    <span className="swarm-board-channel-tag">
                      #{channelName}
                    </span>
                  )}
                  {msg.kind === "brief" && (
                    <span className="swarm-board-kind-tag">brief</span>
                  )}
                  {shortTime && (
                    <span className="swarm-board-time">{shortTime}</span>
                  )}
                </div>
                <div className="swarm-board-msg-body">
                  {renderHighlightedBoardText(msg.text)}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function SwarmBoardBody({
  snapshot,
  parentSessionId,
  activeTab,
  onSelectTab,
  selectedChannel,
  onSelectChannel,
  onRefresh,
  loading,
  onBeforeOpenConversation,
}: {
  snapshot: AgySwarmSnapshotResponse;
  parentSessionId: string;
  activeTab: SwarmBoardTab;
  onSelectTab: (tab: SwarmBoardTab) => void;
  selectedChannel: string;
  onSelectChannel: (channel: string) => void;
  onRefresh?: () => void;
  loading?: boolean;
  onBeforeOpenConversation?: () => void;
}) {
  const { t } = useI18n();
  const subagentDetail = useSubagentDetail();
  const handoffPanelHistory = useDetailPanelHistoryHandoff();
  const [auxExpanded, setAuxExpanded] = useState(false);
  const tabId = useId();
  const openConversation = subagentDetail
    ? (agentId: string, name: string) => {
        if (onBeforeOpenConversation) {
          handoffPanelHistory?.();
          onBeforeOpenConversation();
        }
        subagentDetail.openAgent({
          agentId,
          parentSessionId,
          name: `@${name}`,
        });
      }
    : undefined;

  const auxNames = useMemo(
    () => snapshot.auxiliaryMembers.map((m) => m.name).join(", "),
    [snapshot.auxiliaryMembers],
  );
  const auxHasIssue = useMemo(
    () =>
      snapshot.auxiliaryMembers.some(
        (m) => Boolean(m.errorMessage) || Boolean(m.quotaExhausted),
      ),
    [snapshot.auxiliaryMembers],
  );

  const overviewLine =
    snapshot.overview?.headline ??
    snapshot.overview?.goal?.line ??
    snapshot.overview?.runningSummary;

  return (
    <div className="swarm-board-body">
      {(snapshot.overview?.goal?.title || overviewLine) && (
        <div className="swarm-overview-banner">
          {snapshot.overview?.goal?.title && (
            <div className="swarm-overview-title">
              {snapshot.overview.goal.title}
            </div>
          )}
          {overviewLine && (
            <div className="swarm-overview-line">{overviewLine}</div>
          )}
        </div>
      )}

      <div className="swarm-board-toolbar">
        <div className="swarm-board-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            id={`${tabId}-workers`}
            aria-controls={`${tabId}-workers-panel`}
            aria-selected={activeTab === "workers"}
            className={`swarm-board-tab ${activeTab === "workers" ? "is-active" : ""}`}
            onClick={() => onSelectTab("workers")}
          >
            {t("swarmTabWorkers")}
            <span className="swarm-board-tab-count">
              {snapshot.workers.length}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            id={`${tabId}-board`}
            aria-controls={`${tabId}-board-panel`}
            aria-selected={activeTab === "board"}
            className={`swarm-board-tab ${activeTab === "board" ? "is-active" : ""}`}
            onClick={() => onSelectTab("board")}
          >
            {t("swarmTabBoard")}
            {snapshot.headSeq > 0 && (
              <span className="swarm-board-tab-count">#{snapshot.headSeq}</span>
            )}
          </button>
        </div>

        {onRefresh && (
          <button
            type="button"
            className="display-swarm-btn"
            onClick={onRefresh}
            disabled={loading}
          >
            {t("swarmRefresh")}
          </button>
        )}
      </div>

      <div
        role="tabpanel"
        id={`${tabId}-${activeTab}-panel`}
        aria-labelledby={`${tabId}-${activeTab}`}
      >
        {activeTab === "workers" ? (
          <div className="swarm-workers-section">
            {snapshot.workers.length === 0 ? (
              <div className="display-swarm-empty">
                {t("swarmWorkersEmpty")}
              </div>
            ) : (
              <div className="swarm-member-list">
                {snapshot.workers.map((worker) => (
                  <SwarmMemberRow
                    key={worker.conversationId}
                    member={worker}
                    onOpenConversation={openConversation}
                  />
                ))}
              </div>
            )}

            {snapshot.auxiliaryMembers.length > 0 && (
              <div
                className="swarm-auxiliary-section"
                data-testid="swarm-auxiliary-section"
              >
                <button
                  type="button"
                  className="swarm-auxiliary-toggle"
                  aria-expanded={auxExpanded}
                  onClick={() => setAuxExpanded((prev) => !prev)}
                >
                  <span className="swarm-auxiliary-chevron" aria-hidden="true">
                    {auxExpanded ? "▾" : "▸"}
                  </span>
                  <span>
                    {t("swarmAuxiliaryRolesToggle", { names: auxNames })}
                  </span>
                  {auxHasIssue && (
                    <span className="swarm-auxiliary-issue-badge">
                      {t("swarmAuxiliaryErrorBadge")}
                    </span>
                  )}
                </button>
                {auxExpanded && (
                  <div className="swarm-member-list swarm-auxiliary-list">
                    {snapshot.auxiliaryMembers.map((aux) => (
                      <SwarmMemberRow
                        key={aux.conversationId}
                        member={aux}
                        onOpenConversation={openConversation}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        ) : (
          <SwarmBoardMessagesView
            snapshot={snapshot}
            selectedChannel={selectedChannel}
            onSelectChannel={onSelectChannel}
            onOpenConversation={openConversation}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Session-scoped provider that hosts the slide-over Swarm Board DetailPanel
 * and shares the latest fetched Swarm snapshot across inline cards, tool
 * renderers, and the `/swarm board` footer button.
 */
export function SwarmBoardProvider({
  projectId,
  sessionId,
  children,
}: {
  projectId: string;
  sessionId: string;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const pageVisible = useDocumentVisibility();
  const [isOpen, setIsOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<SwarmBoardTab>("workers");
  const [selectedChannel, setSelectedChannel] = useState<string>("*");
  const [snapshot, setSnapshot] = useState<AgySwarmSnapshotResponse | null>(
    null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);
  const requestGen = useRef(0);
  const inFlightRef = useRef(false);
  const sessionKeyRef = useRef(`${projectId}:${sessionId}`);

  // Reset provider state if projectId/sessionId changes without remounting, and
  // invalidate in-flight requests on unmount.
  useEffect(() => {
    const nextKey = `${projectId}:${sessionId}`;
    if (sessionKeyRef.current !== nextKey) {
      sessionKeyRef.current = nextKey;
      requestGen.current += 1;
      inFlightRef.current = false;
      setIsOpen(false);
      setActiveTab("workers");
      setSelectedChannel("*");
      setSnapshot(null);
      setLoading(false);
      setError(false);
    }
    return () => {
      requestGen.current += 1;
      inFlightRef.current = false;
    };
  }, [projectId, sessionId]);

  const publishSnapshot = useCallback((next: AgySwarmSnapshotResponse) => {
    setSnapshot(next);
    setError(false);
  }, []);

  const refreshSnapshot = useCallback(
    async (options?: { skipIfInFlight?: boolean }) => {
      if (!projectId || !sessionId) return;
      if (options?.skipIfInFlight && inFlightRef.current) return;
      const gen = ++requestGen.current;
      inFlightRef.current = true;
      setLoading(true);
      try {
        const next = await api.getSessionSwarm(projectId, sessionId);
        if (gen !== requestGen.current) return;
        setSnapshot(next);
        setError(false);
      } catch {
        if (gen === requestGen.current) setError(true);
      } finally {
        if (gen === requestGen.current) {
          inFlightRef.current = false;
          setLoading(false);
        }
      }
    },
    [projectId, sessionId],
  );

  const openBoard = useCallback(
    (options?: SwarmBoardOpenOptions) => {
      if (options?.tab) setActiveTab(options.tab);
      if (options?.channel) setSelectedChannel(options.channel);
      setIsOpen(true);
      void refreshSnapshot();
    },
    [refreshSnapshot],
  );

  const closeBoard = useCallback(() => {
    setIsOpen(false);
  }, []);

  // Poll while the side panel is open and the swarm is active.
  useEffect(() => {
    if (!isOpen || !pageVisible || !snapshot?.active) return;
    const timer = setInterval(() => {
      void refreshSnapshot({ skipIfInFlight: true });
    }, SWARM_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [isOpen, pageVisible, snapshot?.active, refreshSnapshot]);

  const resolveMemberConversationId = useCallback(
    (rawName: string): string | undefined => {
      if (!snapshot) return undefined;
      const clean = rawName.replace(/^@/, "").trim();
      if (!clean) return undefined;
      if (snapshot.coordinator?.name === clean) {
        return snapshot.coordinator.conversationId;
      }
      return (
        snapshot.workers.find((w) => w.name === clean)?.conversationId ??
        snapshot.auxiliaryMembers.find((m) => m.name === clean)?.conversationId
      );
    },
    [snapshot],
  );

  const contextValue = useMemo(
    () => ({
      projectId,
      sessionId,
      isOpen,
      activeTab,
      selectedChannel,
      snapshot,
      loading,
      error,
      openBoard,
      closeBoard,
      setActiveTab,
      setSelectedChannel,
      refreshSnapshot,
      publishSnapshot,
      resolveMemberConversationId,
    }),
    [
      projectId,
      sessionId,
      isOpen,
      activeTab,
      selectedChannel,
      snapshot,
      loading,
      error,
      openBoard,
      closeBoard,
      refreshSnapshot,
      publishSnapshot,
      resolveMemberConversationId,
    ],
  );

  const panelTitle = snapshot?.title?.trim() || t("swarmBoardPanelTitle");

  return (
    <SwarmBoardContext.Provider value={contextValue}>
      {children}
      {isOpen && (
        <DetailPanel
          title={
            <span className="swarm-panel-header-title">
              <SwarmHubIcon />
              <span>{panelTitle}</span>
            </span>
          }
          onClose={closeBoard}
          ariaLabel={panelTitle}
        >
          <div
            className="swarm-panel-container"
            data-testid="swarm-board-panel"
          >
            {loading && !snapshot && (
              <div className="display-swarm-status">{t("swarmLoading")}</div>
            )}
            {error && !snapshot && (
              <div className="display-swarm-status is-error">
                <span>{t("swarmLoadFailed")}</span>
                <button
                  type="button"
                  className="display-swarm-btn"
                  onClick={() => void refreshSnapshot()}
                >
                  {t("swarmRetry")}
                </button>
              </div>
            )}
            {snapshot && (
              <SwarmBoardBody
                snapshot={snapshot}
                parentSessionId={sessionId}
                activeTab={activeTab}
                onSelectTab={setActiveTab}
                selectedChannel={selectedChannel}
                onSelectChannel={setSelectedChannel}
                onRefresh={() => void refreshSnapshot()}
                loading={loading}
                onBeforeOpenConversation={closeBoard}
              />
            )}
          </div>
        </DetailPanel>
      )}
    </SwarmBoardContext.Provider>
  );
}

/**
 * Pinned Swarm board card rendered in the main session timeline outside folded
 * working steps, mirroring `DisplayArtifactCard`.
 */
export function DisplaySwarmCard({ item }: { item: DisplaySwarmItem }) {
  const { t } = useI18n();
  const pageVisible = useDocumentVisibility();
  const boardCtx = useOptionalSwarmBoard();
  const { swarm } = item;

  const stateKey = `${item.projectId}:${item.sessionId}:${item.branchId ?? "active"}:${swarm.id}`;
  const [expanded, setExpanded] = useState(
    () => expandedSwarmCards.get(stateKey) ?? true,
  );
  const [inlineTab, setInlineTab] = useState<SwarmBoardTab>("workers");
  const [inlineChannel, setInlineChannel] = useState<string>("*");
  const [localSnapshot, setLocalSnapshot] =
    useState<AgySwarmSnapshotResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const generation = useRef(0);
  const inFlight = useRef(false);
  const loadedStamp = useRef<string | null>(null);

  // Share context snapshot when bound to the same session.
  const sessionBoard = boardCtx?.sessionId === item.sessionId ? boardCtx : null;
  const sharedSnapshot = sessionBoard?.snapshot;
  const publishSnapshot = sessionBoard?.publishSnapshot;
  const snapshot = sharedSnapshot ?? localSnapshot;
  const stamp = `${stateKey}:${swarm.version ?? 0}`;

  const fetchSnapshot = useCallback(async () => {
    if (!item.projectId || !item.sessionId || inFlight.current) return;
    const req = ++generation.current;
    inFlight.current = true;
    setLoading(true);
    try {
      const next = await api.getSessionSwarm(item.projectId, item.sessionId);
      if (req !== generation.current) return;
      loadedStamp.current = stamp;
      setLocalSnapshot(next);
      setError(false);
      publishSnapshot?.(next);
    } catch {
      if (req === generation.current) setError(true);
    } finally {
      if (req === generation.current) {
        inFlight.current = false;
        setLoading(false);
      }
    }
  }, [item.projectId, item.sessionId, publishSnapshot, stamp]);

  // Fetch on mount / expand or whenever the display reducer bumps `swarm.version`.
  useEffect(() => {
    if (!expanded) {
      setLoading(false);
      return;
    }
    if (loadedStamp.current !== stamp) {
      void fetchSnapshot();
    } else {
      setLoading(false);
    }
    return () => {
      generation.current++;
      inFlight.current = false;
    };
  }, [expanded, stamp, fetchSnapshot]);

  // Poll every 3s while active and visible (skip duplicate poll if side panel is already polling).
  const isSwarmActive = snapshot ? snapshot.active : swarm.active === true;
  useEffect(() => {
    if (!expanded || !pageVisible || !isSwarmActive) return;
    if (sessionBoard?.isOpen) return;
    const timer = setInterval(() => {
      void fetchSnapshot();
    }, SWARM_POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [
    expanded,
    pageVisible,
    isSwarmActive,
    sessionBoard?.isOpen,
    fetchSnapshot,
  ]);

  const toggleExpanded = useCallback(() => {
    setExpanded((current) => {
      const next = !current;
      rememberSwarmExpanded(stateKey, next);
      return next;
    });
  }, [stateKey]);

  const headingTitle =
    snapshot?.title?.trim() ||
    swarm.title?.trim() ||
    t("swarmCardDefaultTitle");
  const workerCount =
    snapshot?.workers.length ?? swarm.memberNames?.length ?? 0;

  const overallState: "active" | "waiting" | "completed" = useMemo(() => {
    if (snapshot) {
      if (snapshot.active) return "active";
      if (
        snapshot.workers.length > 0 &&
        snapshot.workers.every((w) => w.killed)
      ) {
        return "completed";
      }
      return snapshot.workers.length > 0 ? "waiting" : "completed";
    }
    return swarm.active ? "active" : "completed";
  }, [snapshot, swarm.active]);

  const statusText =
    overallState === "active"
      ? t("swarmStatusActive")
      : overallState === "waiting"
        ? t("swarmStatusWaiting")
        : t("swarmStatusCompleted");

  return (
    <div
      className={`display-swarm timeline-item ${expanded ? "expanded" : "collapsed"}`}
      data-testid="display-swarm"
    >
      <div className="display-swarm-card">
        <div className="display-swarm-top">
          <div className="display-swarm-eyebrow">
            <SwarmHubIcon />
            <span className="display-swarm-badge">{t("swarmCardBadge")}</span>
            <span
              className={`display-swarm-status-pill status-${overallState}`}
            >
              {statusText}
            </span>
            {workerCount > 0 && (
              <span className="display-swarm-count">
                {t("swarmWorkerCount", { count: workerCount })}
              </span>
            )}
          </div>

          <div className="display-swarm-actions">
            <button
              type="button"
              className="display-swarm-btn"
              onClick={toggleExpanded}
              aria-expanded={expanded}
            >
              {expanded ? t("swarmCollapse") : t("swarmExpand")}
            </button>
            {sessionBoard && (
              <button
                type="button"
                className="display-swarm-btn display-swarm-btn--primary"
                onClick={() => sessionBoard.openBoard()}
              >
                {t("swarmOpenBoardPanel")}
              </button>
            )}
          </div>
        </div>

        <button
          type="button"
          className="display-swarm-title-btn"
          onClick={toggleExpanded}
          aria-expanded={expanded}
        >
          <span className="display-swarm-title">{headingTitle}</span>
        </button>

        {!expanded && swarm.memberNames && swarm.memberNames.length > 0 && (
          <div className="display-swarm-collapsed-members">
            {swarm.memberNames.map((name) => (
              <code key={name} className="swarm-member-chip">
                @{name}
              </code>
            ))}
          </div>
        )}

        {expanded && (
          <div className="display-swarm-body">
            {loading && !snapshot && (
              <div className="display-swarm-status">{t("swarmLoading")}</div>
            )}
            {error && !snapshot && (
              <div className="display-swarm-status is-error">
                <span>{t("swarmLoadFailed")}</span>
                <button
                  type="button"
                  className="display-swarm-btn"
                  onClick={() => void fetchSnapshot()}
                >
                  {t("swarmRetry")}
                </button>
              </div>
            )}
            {snapshot && (
              <SwarmBoardBody
                snapshot={snapshot}
                parentSessionId={item.sessionId}
                activeTab={inlineTab}
                onSelectTab={setInlineTab}
                selectedChannel={inlineChannel}
                onSelectChannel={setInlineChannel}
                onRefresh={() => void fetchSnapshot()}
                loading={loading}
              />
            )}
          </div>
        )}
      </div>
    </div>
  );
}
