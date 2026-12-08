import { SLASH_COMMAND_SESSION_KIND } from "@yep-anywhere/shared";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../api/client";
import type { GlobalSessionItem } from "../api/client";
import { useToastContext } from "../contexts/ToastContext";
import { useDrafts } from "../hooks/useDrafts";
import { useGlobalSessions } from "../hooks/useGlobalSessions";
import { resolvePreferredProjectId } from "../hooks/useRecentProject";
import { useRecentProjects } from "../hooks/useRecentProjects";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useSidebarNavPreference } from "../hooks/useSidebarPreference";
import { useI18n } from "../i18n";
import { activityBus } from "../lib/activityBus";
import { formatSmartTime } from "../lib/datetime";
import {
  compareSessionsByPinAndUpdatedAt,
  isSessionPinnedAnywhere,
} from "../lib/sessionOrdering";
import {
  type SessionStatusRollup,
  addToSessionStatusRollup,
  countSessionsNeedingInput,
  createSessionStatusRollup,
  resolveSessionStatusBadge,
} from "../lib/sessionStatusBadge";
import { MobileServerSwitcher } from "./MobileServerSwitcher";
import { ProjectGitStatusButton } from "./ProjectGitStatusButton";
import { RemoteProjectIcon } from "./RemoteProjectIcon";
import { SessionListItem } from "./SessionListItem";
import {
  SidebarIcons,
  SidebarNavItem,
  SidebarNavSection,
} from "./SidebarNavItem";
import { Skeleton } from "./Skeleton";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { YepAnywhereLogo } from "./YepAnywhereLogo";

const SWIPE_THRESHOLD = 50; // Minimum distance to trigger close
const SWIPE_ENGAGE_THRESHOLD = 15; // Minimum horizontal distance before swipe engages
const RECENT_SESSIONS_INITIAL = 12; // Initial number of recent sessions to show
const RECENT_SESSIONS_INCREMENT = 10; // How many more to show on each expand
/**
 * Any project touched within this window keeps at least one session in the
 * sidebar, even when busier projects fill up the global session limit.
 */
const PROJECT_COVERAGE_DAYS = 7;

const getSessionListTitle = (session: GlobalSessionItem): string | null =>
  session.customTitle ?? session.aiTitle ?? session.title ?? null;

interface SessionProjectGroup {
  key: string;
  projectId: string;
  projectName: string;
  sessions: GlobalSessionItem[];
  latestUpdatedAt: string;
  /** The group's session badges rolled up; same verdicts as the cards. */
  status: SessionStatusRollup;
  /** Titles of the sessions waiting on the user, for the row tooltip. */
  needsInputTitles: (string | null)[];
  unreadCount: number;
}

/** The badge the session card shows, from the same inputs it uses. */
function getSessionBadgeState(session: GlobalSessionItem) {
  return resolveSessionStatusBadge({
    pendingInputType: session.pendingInputType,
    activity: session.activity,
    retryStatus: session.retryStatus,
    lastTurnStatus: session.lastTurnStatus,
    lastErrorMessage: session.lastErrorMessage,
    interrupted: session.interrupted,
    hasPendingBackgroundWork: session.runtime?.hasPendingBackgroundWork,
    backgroundWork: session.runtime?.backgroundWork,
  });
}

function addSessionToGroupStatus(
  group: SessionProjectGroup,
  session: GlobalSessionItem,
): void {
  const state = getSessionBadgeState(session);
  addToSessionStatusRollup(group.status, state);
  if (state?.kind === "approval" || state?.kind === "question") {
    group.needsInputTitles.push(getSessionListTitle(session));
  }
}

function canArchiveSession(session: GlobalSessionItem): boolean {
  return !session.isArchived && session.runtime?.canArchive !== false;
}

/** Max number of busy session names to spell out before summarizing the rest. */
const MAX_BUSY_NAMES = 3;

/** Build a readable "A, B, C +N more" list of session titles for a toast. */
function formatSessionNames(
  titles: string[],
  t: ReturnType<typeof useI18n>["t"],
): string {
  let label = titles.slice(0, MAX_BUSY_NAMES).join(", ");
  if (titles.length > MAX_BUSY_NAMES) {
    label += ` ${t("bulkArchiveMore", { count: titles.length - MAX_BUSY_NAMES })}`;
  }
  return label;
}

function formatBusyNames(
  busy: GlobalSessionItem[],
  t: ReturnType<typeof useI18n>["t"],
): string {
  return formatSessionNames(
    busy.map((s) => getSessionListTitle(s) ?? t("sessionUntitled")),
    t,
  );
}

function groupSessionsByProject(
  sectionKey: string,
  sessions: GlobalSessionItem[],
): SessionProjectGroup[] {
  const groupsByProject = new Map<string, SessionProjectGroup>();

  for (const session of sessions) {
    const groupKey = `${sectionKey}:${session.projectId}`;
    const group = groupsByProject.get(groupKey);

    if (group) {
      group.sessions.push(session);
      addSessionToGroupStatus(group, session);
      if (session.hasUnread) group.unreadCount += 1;
      if (
        new Date(session.updatedAt).getTime() >
        new Date(group.latestUpdatedAt).getTime()
      ) {
        group.latestUpdatedAt = session.updatedAt;
      }
      continue;
    }

    const newGroup: SessionProjectGroup = {
      key: groupKey,
      projectId: session.projectId,
      projectName: session.projectName || session.projectId,
      sessions: [session],
      latestUpdatedAt: session.updatedAt,
      status: createSessionStatusRollup(),
      needsInputTitles: [],
      unreadCount: session.hasUnread ? 1 : 0,
    };
    addSessionToGroupStatus(newGroup, session);
    groupsByProject.set(groupKey, newGroup);
  }

  const groups = Array.from(groupsByProject.values());

  // Pins stay first within their project; project order follows the newest
  // session timestamp even when the hook updates existing sessions in place.
  for (const group of groups) {
    group.sessions.sort(compareSessionsByPinAndUpdatedAt);
  }

  return groups.sort(
    (a, b) =>
      new Date(b.latestUpdatedAt).getTime() -
      new Date(a.latestUpdatedAt).getTime(),
  );
}

interface SidebarSessionItemProps {
  session: GlobalSessionItem;
  showProjectName: boolean;
  basePath: string;
  isCurrent: boolean;
  hasDraft: boolean;
  isSelected: boolean;
  isSelectionMode: boolean;
  onSelect: (sessionId: string, selected: boolean) => void;
  onSelectForArchive: (sessionId: string) => void;
  onNavigate: () => void;
}

// Keep callbacks inside this boundary so a sibling's live event does not
// render every visible card. Selection, drafts and navigation remain reactive.
const SidebarSessionItem = memo(function SidebarSessionItem({
  session,
  showProjectName,
  basePath,
  isCurrent,
  hasDraft,
  isSelected,
  isSelectionMode,
  onSelect,
  onSelectForArchive,
  onNavigate,
}: SidebarSessionItemProps) {
  return (
    <SessionListItem
      sessionId={session.id}
      projectId={session.projectId}
      title={getSessionListTitle(session)}
      fullTitle={getSessionListTitle(session)}
      updatedAt={session.updatedAt}
      provider={session.provider}
      model={session.model}
      reasoningEffort={session.reasoningEffort}
      serviceTier={session.serviceTier}
      createdBy={session.createdBy}
      originator={session.originator}
      sessionSource={session.source}
      status={session.ownership}
      runtime={session.runtime}
      pendingInputType={session.pendingInputType}
      hasUnread={session.hasUnread}
      interrupted={session.interrupted}
      lastTurnStatus={session.lastTurnStatus}
      lastErrorMessage={session.lastErrorMessage}
      retryStatus={session.retryStatus}
      isPinned={session.isStarred}
      isProviderPinned={session.isProviderPinned}
      isArchived={session.isArchived}
      mode="compact"
      isCurrent={isCurrent}
      activity={session.activity}
      showProjectName={showProjectName}
      projectName={session.projectName}
      basePath={basePath}
      messageCount={session.messageCount}
      cumulativeUsage={session.cumulativeUsage}
      compactCount={session.compactCount}
      compactEvents={session.compactEvents}
      hasDraft={hasDraft}
      isSelected={isSelected}
      isSelectionMode={isSelectionMode}
      onSelect={isSelectionMode ? onSelect : undefined}
      onSelectForArchive={() => {
        onSelectForArchive(session.id);
      }}
      onNavigate={() => {
        if (isSelectionMode) {
          onSelect(session.id, !isSelected);
          return;
        }
        onNavigate();
      }}
    />
  );
});

interface SidebarProps {
  isOpen: boolean;
  onClose: () => void;
  onNavigate: () => void;

  /** Current session ID (for highlighting in sidebar) */
  currentSessionId?: string;

  /** Desktop mode: sidebar is always visible, no overlay */
  isDesktop?: boolean;
  /** Desktop mode: sidebar is collapsed (icons only) */
  isCollapsed?: boolean;
  /** Desktop mode: callback to toggle expanded/collapsed state */
  onToggleExpanded?: () => void;
  /** Desktop mode: current sidebar width in pixels */
  sidebarWidth?: number;
  /** Desktop mode: called when resize starts */
  onResizeStart?: () => void;
  /** Desktop mode: called during resize with new width */
  onResize?: (width: number) => void;
  /** Desktop mode: called when resize ends */
  onResizeEnd?: () => void;
}

export function Sidebar({
  isOpen,
  onClose,
  onNavigate,
  currentSessionId,
  // Desktop mode props
  isDesktop = false,
  isCollapsed = false,
  onToggleExpanded,
  sidebarWidth,
  onResizeStart,
  onResize,
  onResizeEnd,
}: SidebarProps) {
  const { t, locale } = useI18n();
  const { showToast } = useToastContext();
  // Base path for navigation links (empty — app is served at its own root).
  const basePath = useRemoteBasePath();
  const shouldLoadSessionLists = isDesktop ? !isCollapsed : isOpen;
  // The icon rail is the only navigation left when the desktop sidebar is
  // collapsed, so it ignores the fold preference and always shows the icons.
  const isIconRail = isDesktop && isCollapsed;
  const { isExpanded: isNavExpanded, toggleExpanded: toggleNavExpanded } =
    useSidebarNavPreference(isDesktop);
  const showNavLinks = isIconRail || isNavExpanded;

  // One combined list powers the project groups. `includePinned` asks the
  // server to append old pins that fall outside the ordinary top-N window.
  const {
    sessions: globalSessions,
    loading: globalLoading,
    refetch: refetchGlobalSessions,
  } = useGlobalSessions({
    limit: 50,
    includeStats: false,
    excludeSessionKind: SLASH_COMMAND_SESSION_KIND,
    projectCoverageDays: PROJECT_COVERAGE_DAYS,
    includePinned: true,
    enabled: shouldLoadSessionLists,
    liveUpdates: true,
    metadataLiveUpdates: true,
  });

  const sessionsLoading = globalLoading;

  const {
    recentProjects,
    projects,
    refetch: refetchProjects,
  } = useRecentProjects({
    enabled: shouldLoadSessionLists,
    // Group counts/activity come from the session cards, not project snapshots.
    liveUpdates: false,
  });
  const newSessionProjectId = resolvePreferredProjectId(
    projects,
    recentProjects[0]?.id,
  );
  const projectsById = useMemo(
    () => new Map(projects.map((project) => [project.id, project])),
    [projects],
  );

  const sidebarRef = useRef<HTMLElement>(null);
  const touchStartX = useRef<number | null>(null);
  const touchStartY = useRef<number | null>(null);
  const swipeEngaged = useRef<boolean>(false);
  const [swipeOffset, setSwipeOffset] = useState(0);
  const [isResizing, setIsResizing] = useState(false);
  const resizeStartX = useRef<number | null>(null);
  const resizeStartWidth = useRef<number | null>(null);
  const [recentProjectGroupsLimit, setRecentProjectGroupsLimit] = useState(
    RECENT_SESSIONS_INITIAL,
  );
  const [olderProjectGroupsLimit, setOlderProjectGroupsLimit] = useState(
    RECENT_SESSIONS_INITIAL,
  );
  const [isRefreshingSessions, setIsRefreshingSessions] = useState(false);
  const [gitSyncingProjectIds, setGitSyncingProjectIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const isGitSyncingRef = useRef(false);
  const [expandedProjectGroups, setExpandedProjectGroups] = useState<
    Set<string>
  >(() => new Set());
  const [selectedSessionIds, setSelectedSessionIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [isSelectionMode, setIsSelectionMode] = useState(false);
  const [isBulkArchivePending, setIsBulkArchivePending] = useState(false);

  const refetchSessionLists = useCallback(async () => {
    if (!shouldLoadSessionLists) return;

    await Promise.all([refetchGlobalSessions(), refetchProjects()]);
  }, [refetchGlobalSessions, refetchProjects, shouldLoadSessionLists]);

  const handleRefreshRecentSessions = useCallback(async () => {
    if (isRefreshingSessions) return;

    setIsRefreshingSessions(true);
    try {
      await refetchSessionLists();
    } finally {
      setIsRefreshingSessions(false);
    }
  }, [isRefreshingSessions, refetchSessionLists]);

  useEffect(() => {
    if (!shouldLoadSessionLists) return;

    // useGlobalSessions already reconciles sessions once on reconnect/refresh.
    const unsubscribeReconnect = activityBus.on("reconnect", () => {
      void refetchProjects();
    });
    const unsubscribeRefresh = activityBus.on("refresh", () => {
      void refetchProjects();
    });

    return () => {
      unsubscribeReconnect();
      unsubscribeRefresh();
    };
  }, [refetchProjects, shouldLoadSessionLists]);

  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0]?.clientX ?? null;
    touchStartY.current = e.touches[0]?.clientY ?? null;
    swipeEngaged.current = false;
    setSwipeOffset(0);
  };

  const handleTouchMove = (e: React.TouchEvent) => {
    if (touchStartX.current === null || touchStartY.current === null) return;
    const currentX = e.touches[0]?.clientX;
    const currentY = e.touches[0]?.clientY;
    if (currentX === undefined || currentY === undefined) return;

    const diffX = currentX - touchStartX.current;
    const diffY = currentY - touchStartY.current;

    // If not yet engaged, check if we should engage the swipe
    if (!swipeEngaged.current) {
      const absDiffX = Math.abs(diffX);
      const absDiffY = Math.abs(diffY);

      // Engage swipe only if:
      // 1. Horizontal movement exceeds threshold
      // 2. Horizontal movement is greater than vertical (user is swiping, not scrolling)
      // 3. Movement is to the left (closing gesture)
      if (
        absDiffX > SWIPE_ENGAGE_THRESHOLD &&
        absDiffX > absDiffY &&
        diffX < 0
      ) {
        swipeEngaged.current = true;
      } else {
        return; // Not engaged yet, don't track offset
      }
    }

    // Only allow swiping left (negative offset)
    if (diffX < 0) {
      setSwipeOffset(diffX);
    }
  };

  const handleTouchEnd = () => {
    if (swipeEngaged.current && swipeOffset < -SWIPE_THRESHOLD) {
      onClose();
    }
    touchStartX.current = null;
    touchStartY.current = null;
    swipeEngaged.current = false;
    setSwipeOffset(0);
  };

  // Desktop sidebar resize handlers
  const handleResizeMouseDown = (e: React.MouseEvent) => {
    if (!isDesktop || isCollapsed || !sidebarWidth) return;
    e.preventDefault();
    resizeStartX.current = e.clientX;
    resizeStartWidth.current = sidebarWidth;
    setIsResizing(true);
    onResizeStart?.();
  };

  useEffect(() => {
    if (!isResizing) return;

    const handleMouseMove = (e: MouseEvent) => {
      if (resizeStartX.current === null || resizeStartWidth.current === null)
        return;
      const diff = e.clientX - resizeStartX.current;
      const newWidth = resizeStartWidth.current + diff;
      onResize?.(newWidth);
    };

    const handleMouseUp = () => {
      resizeStartX.current = null;
      resizeStartWidth.current = null;
      setIsResizing(false);
      onResizeEnd?.();
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleMouseUp);

    return () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleMouseUp);
    };
  }, [isResizing, onResize, onResizeEnd]);

  // Sessions updated in the last 24 hours, plus every pinned session (Yep pins
  // and pins made in the provider's app, e.g. Cursor App). An old pin is
  // elevated into its project's recent card instead of living in a second,
  // independently maintained collection.
  // Ordering is applied after grouping by each project's latest activity.
  const recentSessions = useMemo(() => {
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const isWithinLastDay = (date: Date) => date.getTime() >= oneDayAgo;

    return globalSessions.filter(
      (s) =>
        !s.isArchived &&
        (isSessionPinnedAnywhere(s) || isWithinLastDay(new Date(s.updatedAt))),
    );
  }, [globalSessions]);

  // Older sessions (unpinned, non-archived, NOT in last 24 hours).
  const olderSessions = useMemo(() => {
    const oneDayAgo = Date.now() - 24 * 60 * 60 * 1000;
    const isOlderThanOneDay = (date: Date) => date.getTime() < oneDayAgo;

    return globalSessions.filter(
      (s) =>
        !isSessionPinnedAnywhere(s) &&
        !s.isArchived &&
        isOlderThanOneDay(new Date(s.updatedAt)),
    );
  }, [globalSessions]);

  const sidebarSessions = useMemo(
    () => [...recentSessions, ...olderSessions],
    [olderSessions, recentSessions],
  );

  const sidebarSessionsById = useMemo(
    () => new Map(sidebarSessions.map((session) => [session.id, session])),
    [sidebarSessions],
  );

  const selectedSessions = useMemo(
    () =>
      Array.from(selectedSessionIds)
        .map((id) => sidebarSessionsById.get(id))
        .filter((session): session is GlobalSessionItem => Boolean(session)),
    [selectedSessionIds, sidebarSessionsById],
  );

  useEffect(() => {
    setSelectedSessionIds((current) => {
      let changed = false;
      const next = new Set<string>();

      for (const id of current) {
        if (sidebarSessionsById.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      }

      return changed ? next : current;
    });
  }, [sidebarSessionsById]);

  const handleSelectSession = useCallback(
    (sessionId: string, selected: boolean) => {
      setSelectedSessionIds((current) => {
        const next = new Set(current);
        if (selected) {
          next.add(sessionId);
        } else {
          next.delete(sessionId);
        }
        return next;
      });
    },
    [],
  );

  const handleClearSelection = useCallback(() => {
    setSelectedSessionIds(new Set());
    setIsSelectionMode(false);
  }, []);

  const handleBulkArchiveSelected = useCallback(async () => {
    if (isBulkArchivePending || selectedSessions.length === 0) return;

    const archivableSessions = selectedSessions.filter(canArchiveSession);
    const busySessions = selectedSessions.filter(
      (s) => !s.isArchived && !canArchiveSession(s),
    );
    if (archivableSessions.length === 0) {
      showToast(
        busySessions.length > 0
          ? t("bulkArchiveSkippedNames", {
              names: formatBusyNames(busySessions, t),
            })
          : (selectedSessions[0]?.runtime?.archiveBlockReason ??
              t("sessionArchiveFailed")),
        "error",
      );
      return;
    }

    setIsBulkArchivePending(true);
    try {
      const results = await Promise.allSettled(
        archivableSessions.map((session) =>
          api.updateSessionMetadata(session.id, { archived: true }),
        ),
      );
      const succeeded = results.filter((r) => r.status === "fulfilled").length;
      const failed = results.length - succeeded;

      const parts: string[] = [];
      if (succeeded > 0) {
        parts.push(t("sidebarArchivedSelected", { count: succeeded }));
      }
      if (busySessions.length > 0) {
        parts.push(
          t("bulkArchiveSkippedNames", {
            names: formatBusyNames(busySessions, t),
          }),
        );
      }
      if (failed > 0) {
        parts.push(t("bulkArchiveFailed", { count: failed }));
      }
      if (parts.length > 0) {
        showToast(parts.join(" · "), failed > 0 ? "error" : "success");
      }
      handleClearSelection();
      await refetchSessionLists();
    } catch (err) {
      console.error("Failed to archive selected sidebar sessions:", err);
      showToast(
        err instanceof Error ? err.message : t("sessionArchiveFailed"),
        "error",
      );
    } finally {
      setIsBulkArchivePending(false);
    }
  }, [
    handleClearSelection,
    isBulkArchivePending,
    refetchSessionLists,
    selectedSessions,
    showToast,
    t,
  ]);

  // Track which sessions have unsent drafts in localStorage
  const drafts = useDrafts();

  const allRecentProjectGroups = useMemo(
    () => groupSessionsByProject("recent", recentSessions),
    [recentSessions],
  );

  const recentProjectGroups = useMemo(
    () => allRecentProjectGroups.slice(0, recentProjectGroupsLimit),
    [allRecentProjectGroups, recentProjectGroupsLimit],
  );

  const allOlderProjectGroups = useMemo(
    () => groupSessionsByProject("older", olderSessions),
    [olderSessions],
  );

  const olderProjectGroups = useMemo(
    () => allOlderProjectGroups.slice(0, olderProjectGroupsLimit),
    [allOlderProjectGroups, olderProjectGroupsLimit],
  );

  const autoExpandedSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    if (!currentSessionId) {
      autoExpandedSessionIdRef.current = null;
      return;
    }
    if (autoExpandedSessionIdRef.current === currentSessionId) return;

    const currentGroupKeys = [
      ...allRecentProjectGroups,
      ...allOlderProjectGroups,
    ]
      .filter((group) =>
        group.sessions.some(
          (session) =>
            session.id === currentSessionId ||
            (currentSessionId !== undefined &&
              (session.forkFamilySessionIds?.includes(currentSessionId) ??
                false)),
        ),
      )
      .map((group) => group.key);

    if (currentGroupKeys.length === 0) return;

    autoExpandedSessionIdRef.current = currentSessionId;
    setExpandedProjectGroups((current) => {
      let changed = false;
      const next = new Set(current);

      for (const key of currentGroupKeys) {
        if (!next.has(key)) {
          next.add(key);
          changed = true;
        }
      }

      return changed ? next : current;
    });
  }, [currentSessionId, allRecentProjectGroups, allOlderProjectGroups]);

  // Git repos rendered in the sidebar; the refresh button fetches their
  // remotes so ↓ counts can show commits others pushed (e.g. merged to main).
  const visibleGitProjectIds = useMemo(() => {
    const ids = new Set<string>();
    for (const group of [...recentProjectGroups, ...olderProjectGroups]) {
      if (projectsById.get(group.projectId)?.gitStatus?.isGitRepo) {
        ids.add(group.projectId);
      }
    }
    return [...ids];
  }, [olderProjectGroups, projectsById, recentProjectGroups]);

  const syncProjectGitRemotes = useCallback(
    async (projectIds: string[]) => {
      if (isGitSyncingRef.current || projectIds.length === 0) return;
      isGitSyncingRef.current = true;
      setGitSyncingProjectIds(new Set(projectIds));
      try {
        await api.fetchProjectGitRemotes(projectIds);
        await refetchProjects({ fresh: true });
      } catch (err) {
        console.error("Failed to fetch project git remotes:", err);
      } finally {
        isGitSyncingRef.current = false;
        setGitSyncingProjectIds(new Set());
      }
    },
    [refetchProjects],
  );

  const handleRefreshSidebar = useCallback(() => {
    void syncProjectGitRemotes(visibleGitProjectIds);
    void handleRefreshRecentSessions();
  }, [
    handleRefreshRecentSessions,
    syncProjectGitRemotes,
    visibleGitProjectIds,
  ]);

  const toggleProjectGroup = (groupKey: string) => {
    setExpandedProjectGroups((current) => {
      const next = new Set(current);
      if (next.has(groupKey)) {
        next.delete(groupKey);
      } else {
        next.add(groupKey);
      }
      return next;
    });
  };

  const handleSelectForArchive = useCallback(
    (sessionId: string) => {
      setIsSelectionMode(true);
      handleSelectSession(sessionId, true);
    },
    [handleSelectSession],
  );

  const renderSessionListItem = (
    session: GlobalSessionItem,
    showProjectName: boolean,
  ) => (
    <SidebarSessionItem
      key={session.id}
      session={session}
      showProjectName={showProjectName}
      basePath={basePath}
      isCurrent={
        session.id === currentSessionId ||
        (currentSessionId !== undefined &&
          (session.forkFamilySessionIds?.includes(currentSessionId) ?? false))
      }
      hasDraft={drafts.has(session.id)}
      isSelected={selectedSessionIds.has(session.id)}
      isSelectionMode={isSelectionMode}
      onSelect={handleSelectSession}
      onSelectForArchive={handleSelectForArchive}
      onNavigate={onNavigate}
    />
  );

  const renderProjectGroups = (groups: SessionProjectGroup[]) => (
    <div className="sidebar-project-groups">
      {groups.map((group) => {
        const isExpanded = expandedProjectGroups.has(group.key);
        const isCurrentGroup = group.sessions.some(
          (session) =>
            session.id === currentSessionId ||
            (currentSessionId !== undefined &&
              (session.forkFamilySessionIds?.includes(currentSessionId) ??
                false)),
        );
        const runningLabel = t("agentsRunning");
        const unreadLabel = t("globalSessionsStatusUnread");
        const needsInputCount = countSessionsNeedingInput(group.status);
        // Name the kind when every waiting session asks the same thing.
        const needsInputLabel =
          group.status.question === 0
            ? t("statusBadgeApproval")
            : group.status.approval === 0
              ? t("statusBadgeQuestion")
              : t("sidebarProjectNeedsInput");
        const needsInputTitle =
          needsInputCount > 0
            ? t("sidebarProjectNeedsInputTitle", {
                count: needsInputCount,
                names: formatSessionNames(
                  group.needsInputTitles.map(
                    (title) => title ?? t("sessionUntitled"),
                  ),
                  t,
                ),
              })
            : undefined;
        const project = projectsById.get(group.projectId);
        const gitStatus = project?.gitStatus;

        return (
          <div
            key={group.key}
            className={`sidebar-project-group${isCurrentGroup ? " is-current" : ""}`}
          >
            <div className="sidebar-project-row">
              <button
                type="button"
                className="sidebar-project-toggle"
                onClick={() => toggleProjectGroup(group.key)}
                aria-expanded={isExpanded}
                title={group.projectName}
              >
                <span
                  className={`sidebar-project-chevron${isExpanded ? " expanded" : ""}`}
                  aria-hidden="true"
                >
                  ›
                </span>
                <span className="sidebar-project-main">
                  <span className="sidebar-project-title">
                    <span className="sidebar-project-name">
                      {group.projectName}
                    </span>
                    <RemoteProjectIcon
                      isRemoteProject={project?.isRemoteProject}
                    />
                    {needsInputCount > 0 && (
                      <span
                        className="sidebar-project-status sidebar-project-status--needs-input"
                        title={needsInputTitle}
                        aria-label={needsInputTitle}
                      >
                        <span>{needsInputLabel}</span>
                        {needsInputCount > 1 && <span>{needsInputCount}</span>}
                      </span>
                    )}
                    {group.status.running > 0 && (
                      <span
                        className="sidebar-project-status sidebar-project-status--running"
                        title={`${group.status.running} ${runningLabel}`}
                        aria-label={`${group.status.running} ${runningLabel}`}
                      >
                        <ThinkingIndicator />
                        <span>{group.status.running}</span>
                      </span>
                    )}
                    {group.unreadCount > 0 && (
                      <span
                        className="sidebar-project-status sidebar-project-status--unread"
                        title={`${group.unreadCount} ${unreadLabel}`}
                        aria-label={`${group.unreadCount} ${unreadLabel}`}
                      >
                        <span
                          className="sidebar-project-unread-dot"
                          aria-hidden="true"
                        />
                        <span>{group.unreadCount}</span>
                      </span>
                    )}
                  </span>
                  <span className="sidebar-project-meta">
                    {t("projectSelectorSessionsCount", {
                      count: group.sessions.length,
                    })}
                    <span aria-hidden="true">·</span>
                    <span
                      title={new Date(group.latestUpdatedAt).toLocaleString(
                        locale,
                      )}
                    >
                      {formatSmartTime(group.latestUpdatedAt, locale)}
                    </span>
                  </span>
                </span>
              </button>
              <ProjectGitStatusButton
                status={gitStatus}
                projectName={group.projectName}
                isSyncing={gitSyncingProjectIds.has(group.projectId)}
              />
              <Link
                to={`${basePath}/new-session?projectId=${encodeURIComponent(group.projectId)}`}
                className="sidebar-project-new-session"
                onClick={onNavigate}
                title={t("sidebarNewSession")}
                aria-label={`${t("sidebarNewSession")}: ${group.projectName}`}
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <line x1="12" y1="5" x2="12" y2="19" />
                  <line x1="5" y1="12" x2="19" y2="12" />
                </svg>
              </Link>
            </div>
            {isExpanded && (
              <ul className="sidebar-session-list sidebar-project-session-list">
                {group.sessions.map((session) =>
                  renderSessionListItem(session, false),
                )}
              </ul>
            )}
          </div>
        );
      })}
    </div>
  );

  // In desktop mode, always render. In mobile mode, only render when open.
  if (!isDesktop && !isOpen) return null;

  // Sidebar toggle icon for desktop mode
  const SidebarToggleIcon = () => (
    <svg
      width="20"
      height="20"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1="9" y1="3" x2="9" y2="21" />
    </svg>
  );

  return (
    <>
      {/* Only show overlay in non-desktop mode */}
      {!isDesktop && (
        <div
          className="sidebar-overlay"
          onClick={onClose}
          onKeyDown={(e) => e.key === "Escape" && onClose()}
          role="button"
          tabIndex={0}
          aria-label={t("actionCloseSidebar")}
        />
      )}
      <aside
        ref={sidebarRef}
        className="sidebar"
        onTouchStart={!isDesktop ? handleTouchStart : undefined}
        onTouchMove={!isDesktop ? handleTouchMove : undefined}
        onTouchEnd={!isDesktop ? handleTouchEnd : undefined}
        style={
          !isDesktop && swipeOffset < 0
            ? { transform: `translateX(${swipeOffset}px)`, transition: "none" }
            : undefined
        }
      >
        <div className="sidebar-header">
          {isDesktop ? (
            <>
              {!isCollapsed && (
                <span className="sidebar-brand">
                  <YepAnywhereLogo />
                </span>
              )}
              <button
                type="button"
                className="sidebar-toggle"
                onClick={onToggleExpanded}
                title={
                  isCollapsed
                    ? t("actionExpandSidebar")
                    : t("actionCollapseSidebar")
                }
                aria-label={
                  isCollapsed
                    ? t("actionExpandSidebar")
                    : t("actionCollapseSidebar")
                }
                aria-expanded={!isCollapsed}
              >
                <SidebarToggleIcon />
              </button>
            </>
          ) : (
            /* Mobile mode: brand text + close button */
            <>
              <span className="sidebar-brand">
                <YepAnywhereLogo />
              </span>
              <button
                type="button"
                className="sidebar-close"
                onClick={onClose}
                aria-label={t("actionCloseSidebar")}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  aria-hidden="true"
                >
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            </>
          )}
        </div>

        <MobileServerSwitcher visible={shouldLoadSessionLists} />

        <div className="sidebar-actions">
          {/* New Session: link to most recent project's new session page */}
          <SidebarNavItem
            to={
              newSessionProjectId
                ? `/new-session?projectId=${encodeURIComponent(newSessionProjectId)}`
                : "/new-session"
            }
            icon={SidebarIcons.newSession}
            label={t("sidebarNewSession")}
            onClick={onNavigate}
            basePath={basePath}
          />
        </div>

        <div className="sidebar-sessions">
          {/* Page links scroll with the session list. They fold behind one
              heading so the mobile drawer opens straight onto sessions. */}
          <div className="sidebar-nav-group">
            {!isIconRail && (
              <h3 className="sidebar-section-title sidebar-collapsible-title">
                <button
                  type="button"
                  className="sidebar-section-toggle"
                  onClick={toggleNavExpanded}
                  aria-expanded={isNavExpanded}
                >
                  <span
                    className={`sidebar-section-chevron${
                      isNavExpanded ? " expanded" : ""
                    }`}
                    aria-hidden="true"
                  >
                    ›
                  </span>
                  <span>{t("sidebarSectionNavigation")}</span>
                </button>
              </h3>
            )}
            {showNavLinks && (
              <SidebarNavSection
                label={t("sidebarSectionNavigation")}
                layout="grid"
              >
                <SidebarNavItem
                  to="/sessions"
                  icon={SidebarIcons.allSessions}
                  label={t("sidebarAllSessions")}
                  onClick={onNavigate}
                  basePath={basePath}
                  inactiveWhenSearchParams={["kind"]}
                />
                <SidebarNavItem
                  to="/search"
                  icon={SidebarIcons.search}
                  label={t("sidebarSearch")}
                  onClick={onNavigate}
                  basePath={basePath}
                />
                <SidebarNavItem
                  to="/reports"
                  icon={SidebarIcons.reports}
                  label={t("sidebarReports")}
                  onClick={onNavigate}
                  basePath={basePath}
                />
                <SidebarNavItem
                  to="/uploads"
                  icon={SidebarIcons.uploads}
                  label={t("sidebarUploads")}
                  onClick={onNavigate}
                  basePath={basePath}
                />
                <SidebarNavItem
                  to="/projects"
                  icon={SidebarIcons.projects}
                  label={t("sidebarProjects")}
                  onClick={onNavigate}
                  basePath={basePath}
                />
                <SidebarNavItem
                  to="/terminal"
                  icon={SidebarIcons.terminal}
                  label={t("sidebarTerminal")}
                  onClick={onNavigate}
                  basePath={basePath}
                />
                <SidebarNavItem
                  to="/dsh"
                  icon={SidebarIcons.dsh}
                  label={t("sidebarDsh")}
                  onClick={onNavigate}
                  basePath={basePath}
                />
                <SidebarNavItem
                  to="/curl"
                  icon={SidebarIcons.curl}
                  label={t("curlTitle")}
                  onClick={onNavigate}
                  basePath={basePath}
                />
                <SidebarNavItem
                  to="/settings"
                  icon={SidebarIcons.settings}
                  label={t("sidebarSettings")}
                  onClick={onNavigate}
                  basePath={basePath}
                />
              </SidebarNavSection>
            )}
          </div>

          {isSelectionMode && (
            <div className="sidebar-bulk-toolbar is-active">
              <span className="sidebar-bulk-toolbar__count">
                {t("bulkSelectedCount", {
                  count: selectedSessionIds.size,
                })}
              </span>
              <div className="sidebar-bulk-toolbar__actions">
                <button
                  type="button"
                  className="sidebar-bulk-toolbar__button sidebar-bulk-toolbar__button--primary"
                  onClick={() => void handleBulkArchiveSelected()}
                  disabled={
                    isBulkArchivePending ||
                    selectedSessions.every(
                      (session) => !canArchiveSession(session),
                    )
                  }
                  title={t("bulkArchiveSelected")}
                >
                  <svg
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <polyline points="21 8 21 21 3 21 3 8" />
                    <rect x="1" y="3" width="22" height="5" />
                    <line x1="10" y1="12" x2="14" y2="12" />
                  </svg>
                  {t("bulkArchive")}
                </button>
                <button
                  type="button"
                  className="sidebar-bulk-toolbar__icon-button"
                  onClick={handleClearSelection}
                  disabled={isBulkArchivePending}
                  aria-label={t("sidebarCancelArchiveSelection")}
                  title={t("sidebarCancelArchiveSelection")}
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <line x1="18" y1="6" x2="6" y2="18" />
                    <line x1="6" y1="6" x2="18" y2="18" />
                  </svg>
                </button>
              </div>
            </div>
          )}

          {/* Global sessions list */}
          {recentSessions.length > 0 && (
            <div className="sidebar-section">
              <div className="sidebar-section-heading">
                <h3 className="sidebar-section-title">
                  {t("sidebarSectionLast24Hours")}
                </h3>
                <button
                  type="button"
                  className="sidebar-section-refresh"
                  onClick={handleRefreshSidebar}
                  disabled={isRefreshingSessions || sessionsLoading}
                  title={t("contextRefreshTooltip")}
                  aria-label={t("contextRefreshTooltip")}
                >
                  <svg
                    className={isRefreshingSessions ? "spinning" : undefined}
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M21 12a9 9 0 0 1-15.5 6.2" />
                    <path d="M3 12A9 9 0 0 1 18.5 5.8" />
                    <path d="M18 2v4h4" />
                    <path d="M6 22v-4H2" />
                  </svg>
                </button>
              </div>
              {renderProjectGroups(recentProjectGroups)}
              {allRecentProjectGroups.length > recentProjectGroupsLimit && (
                <button
                  type="button"
                  className="sidebar-show-more"
                  onClick={() =>
                    setRecentProjectGroupsLimit(
                      (prev) => prev + RECENT_SESSIONS_INCREMENT,
                    )
                  }
                >
                  {t("actionShowMore", {
                    count: Math.min(
                      RECENT_SESSIONS_INCREMENT,
                      allRecentProjectGroups.length - recentProjectGroupsLimit,
                    ),
                  })}
                </button>
              )}
            </div>
          )}

          {olderSessions.length > 0 && (
            <div className="sidebar-section">
              <h3 className="sidebar-section-title">
                {t("sidebarSectionOlder")}
              </h3>
              {renderProjectGroups(olderProjectGroups)}
              {allOlderProjectGroups.length > olderProjectGroupsLimit && (
                <button
                  type="button"
                  className="sidebar-show-more"
                  onClick={() =>
                    setOlderProjectGroupsLimit(
                      (prev) => prev + RECENT_SESSIONS_INCREMENT,
                    )
                  }
                >
                  {t("actionShowMore", {
                    count: Math.min(
                      RECENT_SESSIONS_INCREMENT,
                      allOlderProjectGroups.length - olderProjectGroupsLimit,
                    ),
                  })}
                </button>
              )}
            </div>
          )}

          {recentSessions.length === 0 &&
            olderSessions.length === 0 &&
            (sessionsLoading ? (
              <div className="sidebar-loading">
                {/* Mini skeleton matching compact session list rows. */}
                <Skeleton width="80%" height="0.95em" />
                <Skeleton width="60%" height="0.95em" />
                <Skeleton width="72%" height="0.95em" />
                <Skeleton width="50%" height="0.95em" />
              </div>
            ) : (
              <p className="sidebar-empty">{t("sidebarNoSessions")}</p>
            ))}
        </div>

        {/* Resize handle - desktop only, when expanded */}
        {isDesktop && !isCollapsed && (
          <div
            className={`sidebar-resize-handle ${isResizing ? "active" : ""}`}
            onMouseDown={handleResizeMouseDown}
            role="separator"
            aria-orientation="vertical"
            aria-label={t("actionResizeSidebar")}
            tabIndex={0}
          />
        )}
      </aside>
    </>
  );
}
