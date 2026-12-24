import { parseSideConversationCommand } from "@yep-anywhere/shared";
import type {
  ProviderName,
  SessionDisplayPage,
  SlashCommand,
  UserQuestionAnswers,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Link,
  useLocation,
  useNavigate,
  useParams,
  useSearchParams,
} from "react-router-dom";
import { api, isQueuedResumeSessionResponse } from "../api/client";
import { DisplaySchemaMismatchNotice } from "../components/DisplaySchemaMismatchNotice";
import { ExpandableSessionTitle } from "../components/ExpandableSessionTitle";
import { FileViewer } from "../components/FileViewer";
import { GoalModal } from "../components/GoalModal";
import { PinIcon } from "../components/PinIcon";
import { ProcessInfoModal } from "../components/ProcessInfoModal";
import { ProviderPinBadge } from "../components/ProviderPinBadge";
import { RemoteProjectIcon } from "../components/RemoteProjectIcon";
import { SessionInspector } from "../components/SessionInspector";
import { SessionMenu, type SessionMenuProps } from "../components/SessionMenu";
import type { SessionModelPickerProps } from "../components/SessionModelPicker";
import {
  SessionSearchBar,
  type SessionSearchOccurrence,
} from "../components/SessionSearchBar";
import { SessionTitleGenerationStatus } from "../components/SessionTitleGenerationStatus";
import { SideConversationPanel } from "../components/SideConversationPanel";
import { SubagentDetailProvider } from "../components/SubagentDetailProvider";
import { TranscriptRendererProvider } from "../components/TranscriptRendererProvider";
import { SwarmBoardProvider } from "../components/blocks/DisplaySwarmCard";
import {
  StreamingMarkdownProvider,
  useStreamingMarkdownContext,
} from "../contexts/StreamingMarkdownContext";
import { useToastContext } from "../contexts/ToastContext";
import { useActivityBusState } from "../hooks/useActivityBusState";
import { useAgentCommandCatalog } from "../hooks/useAgentCommandCatalog";
import { useAgentCommandListing } from "../hooks/useAgentCommandListing";
import { useComposerUploads } from "../hooks/useComposerUploads";
import { useConnection } from "../hooks/useConnection";
import { useDeveloperMode } from "../hooks/useDeveloperMode";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useDocumentVisibility } from "../hooks/useDocumentVisibility";
import { useDraftAttachments } from "../hooks/useDraftAttachments";
import type { DraftControls } from "../hooks/useDraftPersistence";
import { useEngagementTracking } from "../hooks/useEngagementTracking";
import { useHideSplashOnReady } from "../hooks/useHideSplashOnReady";
import { getModelSetting, getThinkingSetting } from "../hooks/useModelSettings";
import { usePendingModelSelection } from "../hooks/usePendingModelSelection";
import { useProject } from "../hooks/useProjects";
import { useProviders } from "../hooks/useProviders";
import { recordSessionVisit } from "../hooks/useRecentSessions";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import {
  type StreamingMarkdownCallbacks,
  useSession,
} from "../hooks/useSession";
import { useSessionInspectorHistory } from "../hooks/useSessionInspectorHistory";
import { useSessionInspectorPreference } from "../hooks/useSessionInspectorPreference";
import { useSideConversation } from "../hooks/useSideConversation";
import { useI18n } from "../i18n";
import { useNavigationLayout } from "../layouts";
import { stripAttachmentTokensForTitle } from "../lib/attachmentTokens";
import {
  leadingSlashCommandName,
  terminalOnlyCommand,
} from "../lib/cliSlashCommands";
import {
  type CodexGoalShortcut,
  type CodexSkillCommand,
  parseCodexSlashCommand,
  resolveCodexSkillInputs,
} from "../lib/codexInputCommands";
import { isDisplaySchemaMismatchError } from "../lib/displaySchemaMismatch";
import { normalizeExternalHttpUrl } from "../lib/externalUrl";
import { getMessageId } from "../lib/mergeMessages";
import { isStalePendingInputError } from "../lib/pendingInputError";
import { pendingPromptStatusKey } from "../lib/pendingPromptFeedback";
import {
  MAX_PI_COMPACT_INSTRUCTIONS_LENGTH,
  parsePiSlashCommand,
} from "../lib/piInputCommands";
import {
  collapseCodexSubagentActivities,
  preprocessMessages,
} from "../lib/preprocessMessages";
import {
  type PreprocessMessagesCache,
  preprocessMessagesCached,
} from "../lib/preprocessMessagesCache";
import { projectCodexMainTimeline } from "../lib/preprocessMessagesSubagents";
import { getProviderPermissionModes } from "../lib/providerPermissionModes";
import { restorePromptAttachments } from "../lib/restorePromptAttachments";
import {
  requireStartedHistoricalEdit,
  resolveBranchNavigationFocus,
  resolveBranchNavigationTarget,
  resolveSessionEditSubmission,
  shouldRestoreHistoricalEditAfterFailure,
  supportsHistoricalMessageEditing,
} from "../lib/sessionBranching";
import {
  buildSessionDisplayRenderItems,
  formatSessionDisplayNotice,
  mergeSessionInspectorMessages,
} from "../lib/sessionDisplay";
import {
  type EditUserPromptRequest,
  needsPromptAttachmentHydration,
  parseUserPromptContent,
} from "../lib/userPromptContent";
import type { Message, Session, SessionNavigationState } from "../types";
import { getSessionDisplayTitle } from "../utils";
import { SessionComposer, SessionTranscript } from "./SessionStreamPanes";

export interface EmbeddedSessionChange {
  sessionId: string;
  branchId?: string;
  navigationState?: SessionNavigationState | null;
  replace?: boolean;
}

export interface EmbeddedSessionViewProps {
  projectId: string;
  sessionId: string;
  branchId?: string;
  initialNavigationState?: SessionNavigationState | null;
  onSessionChange?: (change: EmbeddedSessionChange) => void;
  onClose?: () => void;
  closeLabel?: string;
  openFullSessionLabel?: string;
}

export function EmbeddedSessionView({
  projectId,
  sessionId,
  branchId,
  initialNavigationState,
  onSessionChange,
  onClose,
  closeLabel,
  openFullSessionLabel,
}: EmbeddedSessionViewProps) {
  return (
    <StreamingMarkdownProvider>
      <TranscriptRendererProvider>
        <SessionPageContent
          key={`${projectId}:${sessionId}`}
          projectId={projectId}
          sessionId={sessionId}
          embedded
          initialBranchId={branchId}
          initialNavigationState={initialNavigationState}
          onSessionChange={onSessionChange}
          onClose={onClose}
          closeLabel={closeLabel}
          openFullSessionLabel={openFullSessionLabel}
        />
      </TranscriptRendererProvider>
    </StreamingMarkdownProvider>
  );
}

export function SessionPage() {
  const { projectId, sessionId } = useParams<{
    projectId: string;
    sessionId: string;
  }>();

  // Guard against missing params - this shouldn't happen with proper routing
  if (!projectId || !sessionId) {
    return <SessionPageInvalidRoute />;
  }

  // Key ensures component remounts on session change, resetting all state
  // Wrap with StreamingMarkdownProvider for server-rendered markdown streaming
  return (
    <StreamingMarkdownProvider>
      <TranscriptRendererProvider>
        <SessionPageContent
          key={`${projectId}:${sessionId}`}
          projectId={projectId}
          sessionId={sessionId}
        />
      </TranscriptRendererProvider>
    </StreamingMarkdownProvider>
  );
}

function SessionPageInvalidRoute() {
  const { t } = useI18n();
  return <div className="error">{t("sessionInvalidUrl")}</div>;
}

function isCodexAppServerProvider(
  provider: ProviderName | string | undefined | null,
): provider is "codex" {
  return provider === "codex";
}

function calculateDisplayForkExcludedTurns(
  page: SessionDisplayPage | null,
  messageId: string,
): number | null {
  if (!page) return null;
  const questions = page.turns.flatMap((turn) =>
    turn.question ? [turn.question] : [],
  );
  const index = questions.findIndex(
    (question) => question.messageId === messageId,
  );
  if (index < 0) return null;
  const excluded = questions.length - index;
  return excluded > 0 ? excluded : null;
}

function getApprovalAgentName(
  provider: ProviderName | string | undefined | null,
): string {
  switch (provider) {
    case "codex":
    case "codex-oss":
      return "Codex";
    case "gemini":
    case "gemini-acp":
      return "Gemini";
    case "pi":
      return "Pi";
    case "cursor":
      return "Cursor";
    case "mcode":
      return "MiniMax Code";
    case "agy":
      return "Antigravity";
    case "dsh":
      return "dsh";
    default:
      return "Claude";
  }
}

function getArchiveBlockReasonForState(
  owner: "self" | "external" | "none",
  processState: string,
): string {
  if (processState === "waiting-input") {
    return "This session is waiting for input. Respond or stop it before archiving.";
  }
  if (processState === "hold") {
    return "This session is on hold. Resume or stop it before archiving.";
  }
  if (processState === "in-turn") {
    return "This session is currently running. Wait for it to finish or stop it before archiving.";
  }
  if (owner === "external") {
    return "This session is controlled by an active external process. Wait for it to finish before archiving.";
  }
  return "This session cannot be archived right now.";
}

function calculateCodexForkExcludedTurns(
  messages: Message[],
  editedUuid: string,
): number | null {
  const userPrompts = preprocessMessages(messages).filter(
    (item) => item.type === "user_prompt",
  );
  const editedIndex = userPrompts.findIndex((item) =>
    item.sourceMessages.some((message) => getMessageId(message) === editedUuid),
  );
  if (editedIndex < 0) return null;

  const excludedTurns = userPrompts.length - editedIndex;
  return excludedTurns > 0 ? excludedTurns : null;
}

function hasBranchChoices(session: Session | null | undefined): boolean {
  const branchState = session?.branchState ?? session?.codexBranchState;
  return (
    branchState?.branches.some(
      (branch) =>
        branch.siblingCount > 1 &&
        (session?.provider !== "codex" || branch.sessionId === session.id),
    ) ?? false
  );
}

function useStableCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result,
): (...args: Args) => Result {
  const callbackRef = useRef(callback);
  useEffect(() => {
    callbackRef.current = callback;
  });
  return useCallback((...args: Args) => callbackRef.current(...args), []);
}

const NO_PROVIDER_COMMANDS: SlashCommand[] = [];

function SessionPageContent({
  projectId,
  sessionId,
  embedded = false,
  initialBranchId,
  initialNavigationState,
  onSessionChange,
  onClose,
  closeLabel,
  openFullSessionLabel,
}: {
  projectId: string;
  sessionId: string;
  embedded?: boolean;
  initialBranchId?: string;
  initialNavigationState?: SessionNavigationState | null;
  onSessionChange?: (change: EmbeddedSessionChange) => void;
  onClose?: () => void;
  closeLabel?: string;
  openFullSessionLabel?: string;
}) {
  const { t } = useI18n();
  const { openSidebar, isWideScreen } = useNavigationLayout();
  const basePath = useRemoteBasePath();
  const { project } = useProject(projectId);
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const [embeddedBranchId, setEmbeddedBranchId] = useState<string | undefined>(
    initialBranchId,
  );
  useEffect(() => {
    setEmbeddedBranchId(initialBranchId);
  }, [initialBranchId]);
  const selectedBranchId = embedded
    ? embeddedBranchId
    : searchParams.get("branch") || undefined;
  const displayHistoryEnabled = embedded
    ? true
    : searchParams.get("history") !== "legacy";
  // Get initial status and title from navigation state (passed by NewSessionPage)
  // This allows SSE to connect immediately and show optimistic title without waiting for getSession
  // Also get provider so provider-specific controls can render immediately
  const navState = embedded
    ? (initialNavigationState ?? null)
    : (location.state as SessionNavigationState | null);
  const initialStatus = navState?.initialStatus;
  const initialTitle = navState?.initialTitle;
  const initialProvider = navState?.initialProvider;
  const initialBranchFocus = resolveBranchNavigationFocus(
    navState,
    selectedBranchId,
  );

  const navigateToSession = useCallback(
    (
      nextSessionId: string,
      options?: {
        branchId?: string;
        replace?: boolean;
        state?: SessionNavigationState | null;
      },
    ) => {
      if (embedded && onSessionChange) {
        onSessionChange({
          sessionId: nextSessionId,
          branchId: options?.branchId,
          navigationState: options?.state,
          replace: options?.replace,
        });
        return;
      }
      const query = options?.branchId
        ? `?${new URLSearchParams({ branch: options.branchId }).toString()}`
        : "";
      navigate(
        `${basePath}/projects/${projectId}/sessions/${nextSessionId}${query}`,
        {
          replace: options?.replace,
          state: options?.state,
        },
      );
    },
    [basePath, embedded, navigate, onSessionChange, projectId],
  );

  // Get streaming markdown context for server-rendered markdown streaming
  const streamingMarkdownContext = useStreamingMarkdownContext();

  // Memoize the callbacks object to avoid recreating on every render
  const streamingMarkdownCallbacks = useMemo<
    StreamingMarkdownCallbacks | undefined
  >(() => {
    if (!streamingMarkdownContext) return undefined;
    return {
      onAugment: streamingMarkdownContext.dispatchAugment,
      onPending: streamingMarkdownContext.dispatchPending,
      onStreamEnd: streamingMarkdownContext.dispatchStreamEnd,
      setCurrentMessageId: streamingMarkdownContext.setCurrentMessageId,
      captureHtml: streamingMarkdownContext.captureStreamingHtml,
    };
  }, [streamingMarkdownContext]);

  const {
    session,
    messages,
    displayPage,
    displayQuestions,
    displayQuestionCoverage,
    hydratedLiveTailDetailRef,
    displayActivity,
    agentContent,
    setAgentContent,
    toolUseToAgent,
    toolUseToAgentIds,
    markdownAugments,
    status,
    processState,
    turnHealth,
    isCompacting,
    pendingInputRequest,
    actualSessionId,
    permissionMode,
    loading,
    error,
    connected,
    sessionUpdatesConnected,
    lastStreamActivityAt,
    seenStreamActivityAt,
    setStatus,
    setProcessState,
    setPermissionMode,
    setHold,
    isHeld,
    pendingMessages,
    addPendingMessage,
    removePendingMessage,
    updatePendingMessage,
    clearAwaitingTurnMessages,
    deferredMessages,
    slashCommandDetails,
    setSessionModel,
    sessionTools,
    mcpServers,
    pagination,
    loadingOlder,
    loadingNewer,
    loadingTargetMessage,
    loadOlderMessages,
    loadNewerMessages,
    loadTargetMessageWindow,
    updateActiveWindowFollowingBottom,
    activeWindowTrimRevision,
    reconnectStream,
    truncateMessagesBefore,
    refreshSessionMessages,
    beginHistoryRewriteSync,
    historyRewritePending,
    markPendingInputResolved,
  } = useSession(
    projectId,
    sessionId,
    initialStatus,
    streamingMarkdownCallbacks,
    selectedBranchId,
    displayHistoryEnabled,
  );
  const retryActionLink = normalizeExternalHttpUrl(
    turnHealth?.retryStatus?.actionLink,
  );
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  // Dismiss cold-start splash once the session has loaded (covers deep-link
  // launches that land directly on a session URL).
  useHideSplashOnReady(!embedded && (!loading || error !== null));
  const preprocessCacheRef = useRef<PreprocessMessagesCache | null>(null);

  // Developer mode settings
  const { holdModeEnabled, showConnectionBars } = useDeveloperMode();

  // Session connection bar state for active session update streams
  const { connectionState } = useActivityBusState();
  const hasSessionUpdateStream =
    status.owner === "self" || status.owner === "external";
  const sessionConnectionStatus =
    !showConnectionBars || !hasSessionUpdateStream
      ? "idle"
      : sessionUpdatesConnected
        ? "connected"
        : connectionState === "reconnecting"
          ? "connecting"
          : "disconnected";

  // Effective provider for immediate display before session data loads
  const effectiveProvider = session?.provider ?? initialProvider;
  // Pi and MiniMax Code never confirm their prose echo from the live stream, so
  // an insert bubble is released when the turn settles and the persisted
  // transcript takes over. Providers that expand the prompt before persisting
  // it would otherwise leave the bubble behind for good.
  const pendingTurnStateRef = useRef(processState);
  useEffect(() => {
    const wasRunning = pendingTurnStateRef.current !== "idle";
    pendingTurnStateRef.current = processState;
    if (!wasRunning || processState !== "idle") return;
    if (
      effectiveProvider !== "pi" &&
      effectiveProvider !== "mcode" &&
      effectiveProvider !== "agy" &&
      effectiveProvider !== "dsh"
    )
      return;
    clearAwaitingTurnMessages();
  }, [clearAwaitingTurnMessages, effectiveProvider, processState]);
  const approvalAgentName = getApprovalAgentName(effectiveProvider);
  useEffect(() => {
    if (effectiveProvider !== "cursor" || !session?.id) return;
    void api
      .warmCursorSession({ projectId, model: session.model })
      .catch(() => undefined);
  }, [effectiveProvider, projectId, session?.id, session?.model]);

  const [scrollTrigger, setScrollTrigger] = useState(0);
  const draftControlsRef = useRef<DraftControls | null>(null);
  const handleDraftControlsReady = useCallback((controls: DraftControls) => {
    draftControlsRef.current = controls;
  }, []);
  const { showToast } = useToastContext();

  // Historical edit boundary for the next send.
  // Claude uses `parentUuid` as its resume point. Native edit-fork providers
  // use the persisted prompt's own `uuid`. Codex keeps the legacy
  // `rollbackNumTurns` wire field as a trailing-turn exclusion count for a
  // source-preserving native fork.
  const [editRewind, setEditRewind] = useState<{
    parentUuid: string | null;
    uuid: string;
    preview: string;
    rollbackNumTurns?: number | null;
    /** Entry timestamp used to resolve the authoritative Codex fork boundary. */
    timestamp?: string;
  } | null>(null);
  const [isRestoringEdit, setIsRestoringEdit] = useState(false);
  const editRestoreGenerationRef = useRef(0);
  useEffect(
    () => () => {
      editRestoreGenerationRef.current += 1;
    },
    [],
  );
  const [pendingBranchFocusId, setPendingBranchFocusId] = useState<
    string | null
  >(initialBranchFocus.branchId);
  const [pendingEditBranchRefresh, setPendingEditBranchRefresh] =
    useState(false);
  const editBranchRefreshAttemptsRef = useRef(0);
  const editBranchRefreshTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const forkBranchRefreshSessionRef = useRef<string | null>(null);
  // Deep-link target message (from search or cross-session branch navigation).
  const [targetMessageId, setTargetMessageId] = useState<string | null>(
    initialBranchFocus.messageId,
  );
  const [sideVisible, setSideVisible] = useState(false);
  const hasSideConversation =
    !embedded &&
    (effectiveProvider === "codex" ||
      effectiveProvider === "pi" ||
      effectiveProvider === "agy");
  const side = useSideConversation(
    actualSessionId,
    hasSideConversation,
    sideVisible,
    projectId,
  );
  const [isInspectorDrawerOpen, setInspectorDrawerOpen] = useState(false);
  const openSideConversation = useCallback(() => {
    setSideVisible(true);
    setInspectorDrawerOpen(false);
  }, []);
  const {
    isExpanded: isInspectorExpanded,
    setIsExpanded: setInspectorExpanded,
  } = useSessionInspectorPreference();
  const [isSessionSearchOpen, setSessionSearchOpen] = useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = useState<string | null>(
    null,
  );
  // Set only when the current target came from the in-session find.
  const [targetOccurrence, setTargetOccurrence] = useState<number | null>(null);
  const pageVisible = useDocumentVisibility();
  const isInspectorVisible =
    pageVisible &&
    !sideVisible &&
    (isWideScreen ? isInspectorExpanded : isInspectorDrawerOpen);
  const {
    messages: legacyInspectorMessages,
    loading: legacyInspectorLoading,
    error: legacyInspectorError,
    load: loadLegacyInspectorHistory,
  } = useSessionInspectorHistory({
    projectId,
    sessionId: actualSessionId,
    branchId: selectedBranchId,
    revision: displayPage?.revision,
    processState,
    enabled: isInspectorVisible,
    onError: () => showToast(t("sessionInspectorDetailsLoadFailed"), "error"),
  });
  const [openFileTabs, setOpenFileTabs] = useState<string[]>([]);
  const [activeWorkbenchTab, setActiveWorkbenchTab] = useState("chat");
  const openOrFocusFileTab = useCallback((path: string) => {
    setOpenFileTabs((current) =>
      current.includes(path) ? current : [...current, path],
    );
    setActiveWorkbenchTab(path);
  }, []);
  const closeFileTab = useCallback((path: string) => {
    setOpenFileTabs((current) => {
      const index = current.indexOf(path);
      const next = current.filter((item) => item !== path);
      setActiveWorkbenchTab((active) =>
        active === path ? (next[Math.max(0, index - 1)] ?? "chat") : active,
      );
      return next;
    });
  }, []);
  const handleTargetFocused = useCallback(() => {
    setTargetMessageId(null);
  }, []);
  const handleSelectMessage = useCallback((messageId: string) => {
    if (!messageId) return;
    setTargetOccurrence(null);
    setTargetMessageId(messageId);
  }, []);
  const handleSelectSearchMatch = useCallback(
    (match: SessionSearchOccurrence) => {
      if (!match.messageId) return;
      setTargetOccurrence(match.occurrence);
      setTargetMessageId(match.messageId);
    },
    [],
  );
  const handleOpenSessionSearch = useCallback(() => {
    setSessionSearchOpen(true);
  }, []);
  const handleCloseSessionSearch = useCallback(() => {
    setSessionSearchOpen(false);
    setSessionSearchQuery(null);
  }, []);

  const inspectorMessages = useMemo(
    () =>
      isInspectorVisible
        ? mergeSessionInspectorMessages(legacyInspectorMessages, messages)
        : [],
    [isInspectorVisible, legacyInspectorMessages, messages],
  );

  // React Router can reuse this component when only the session parameter
  // changes, so useState initializers alone are not enough for cross-session
  // branch focus. Reset both targets whenever a different session is entered.
  // biome-ignore lint/correctness/useExhaustiveDependencies: navigation focus is intentionally consumed on session changes
  useEffect(() => {
    const focus = resolveBranchNavigationFocus(navState, selectedBranchId);
    setPendingBranchFocusId(focus.branchId);
    setTargetOccurrence(null);
    setTargetMessageId(focus.messageId);
  }, [sessionId]);

  const sessionBranchState = session?.branchState ?? session?.codexBranchState;
  const hasCurrentBranchChoices =
    session?.id === sessionId && hasBranchChoices(session);
  const isViewingHistoricalBranch = useMemo(() => {
    if (!selectedBranchId || !sessionBranchState) return false;
    const selectedBranch = sessionBranchState.branches.find(
      (branch) => branch.id === selectedBranchId,
    );
    return selectedBranch ? !selectedBranch.isActive : false;
  }, [selectedBranchId, sessionBranchState]);

  const handleSelectBranch = useCallback(
    (branchId: string) => {
      const target = resolveBranchNavigationTarget(
        branchId,
        sessionId,
        sessionBranchState,
      );
      if (target.crossesSession) {
        navigateToSession(target.sessionId, {
          branchId: target.branchId,
          state: {
            initialProvider: effectiveProvider,
            targetBranchId: target.focusBranchId,
            targetMessageId: target.focusMessageId,
          },
        });
        return;
      }

      setPendingBranchFocusId(branchId);
      if (embedded) {
        setEmbeddedBranchId(branchId);
        return;
      }
      setSearchParams(
        (current) => {
          const next = new URLSearchParams(current);
          next.set("branch", branchId);
          return next;
        },
        { replace: false },
      );
    },
    [
      effectiveProvider,
      embedded,
      navigateToSession,
      sessionBranchState,
      sessionId,
      setSearchParams,
    ],
  );

  const handleBranchFocused = useCallback(() => {
    setPendingBranchFocusId(null);
  }, []);

  const clearEditBranchRefreshTimer = useCallback(() => {
    if (editBranchRefreshTimerRef.current) {
      clearTimeout(editBranchRefreshTimerRef.current);
      editBranchRefreshTimerRef.current = null;
    }
  }, []);

  const queueEditBranchRefresh = useCallback(
    (expectedPrompt: string) => {
      if (isCodexAppServerProvider(effectiveProvider)) {
        beginHistoryRewriteSync({
          expectedPrompt,
          previousActiveBranchId: sessionBranchState?.activeBranchId ?? null,
        });
        setPendingEditBranchRefresh(false);
        return;
      }
      editBranchRefreshAttemptsRef.current = 0;
      clearEditBranchRefreshTimer();
      setPendingEditBranchRefresh(true);
    },
    [
      beginHistoryRewriteSync,
      clearEditBranchRefreshTimer,
      effectiveProvider,
      sessionBranchState?.activeBranchId,
    ],
  );

  const clearSelectedBranchAfterEdit = useCallback(() => {
    setPendingBranchFocusId(null);
    if (!selectedBranchId) return;
    if (embedded) {
      setEmbeddedBranchId(undefined);
      return;
    }
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete("branch");
        return next;
      },
      { replace: true },
    );
  }, [embedded, selectedBranchId, setSearchParams]);

  useEffect(() => clearEditBranchRefreshTimer, [clearEditBranchRefreshTimer]);

  useEffect(() => {
    if (
      !navState?.refreshBranchAfterNavigation ||
      forkBranchRefreshSessionRef.current === sessionId
    ) {
      return;
    }
    forkBranchRefreshSessionRef.current = sessionId;
    editBranchRefreshAttemptsRef.current = 0;
    clearEditBranchRefreshTimer();
    setPendingEditBranchRefresh(true);
  }, [clearEditBranchRefreshTimer, navState, sessionId]);

  useEffect(() => {
    if (!pendingEditBranchRefresh) return;
    if (hasCurrentBranchChoices) {
      clearEditBranchRefreshTimer();
      setPendingEditBranchRefresh(false);
      return;
    }

    let cancelled = false;
    const refreshActiveBranch = async () => {
      clearSelectedBranchAfterEdit();
      const refreshedSession = await refreshSessionMessages({ branchId: null });
      if (cancelled) return;

      const attempt = editBranchRefreshAttemptsRef.current;
      if (
        (refreshedSession?.id === sessionId &&
          hasBranchChoices(refreshedSession)) ||
        attempt >= 9
      ) {
        setPendingEditBranchRefresh(false);
        return;
      }

      editBranchRefreshAttemptsRef.current = attempt + 1;
      editBranchRefreshTimerRef.current = setTimeout(
        refreshActiveBranch,
        Math.min(1_500, 300 + attempt * 200),
      );
    };

    clearEditBranchRefreshTimer();
    editBranchRefreshTimerRef.current = setTimeout(refreshActiveBranch, 150);

    return () => {
      cancelled = true;
      clearEditBranchRefreshTimer();
    };
  }, [
    clearEditBranchRefreshTimer,
    clearSelectedBranchAfterEdit,
    pendingEditBranchRefresh,
    refreshSessionMessages,
    hasCurrentBranchChoices,
    sessionId,
  ]);

  // Sharing: check if configured (hidden unless sharing.json exists on server)
  const [sharingConfigured, setSharingConfigured] = useState(false);
  useEffect(() => {
    api
      .getSharingStatus()
      .then((res) => setSharingConfigured(res.configured))
      .catch(() => {});
  }, []);

  // Connection for uploads (uses WebSocket when enabled)
  const connection = useConnection();

  // Commands and skills: the running process when there is one, else the
  // provider's last report for this project, else its skill directories.
  const ownedProcessId = status.owner === "self" ? status.processId : undefined;
  const { listing: commandListing, refresh: refreshCommandListing } =
    useAgentCommandListing({
      projectId,
      provider: effectiveProvider,
      sessionId: actualSessionId ?? sessionId,
      refreshKey: `${status.owner}:${ownedProcessId ?? ""}:${processState === "idle" ? "idle" : "busy"}`,
    });
  const codexSkills = useMemo<CodexSkillCommand[]>(
    () =>
      effectiveProvider === "codex"
        ? (commandListing?.skills ?? []).flatMap((skill) =>
            skill.path
              ? [
                  {
                    name: skill.name,
                    path: skill.path,
                    ...(skill.description
                      ? { description: skill.description }
                      : {}),
                  },
                ]
              : [],
          )
        : [],
    [commandListing, effectiveProvider],
  );
  // The init message / session load carries the live list; the listing
  // covers idle sessions and providers whose list arrives later (ACP).
  const providerCommands =
    slashCommandDetails.length > 0
      ? slashCommandDetails
      : (commandListing?.commands ?? NO_PROVIDER_COMMANDS);

  // Get provider capabilities based on session's provider
  const { providers } = useProviders();
  const currentProviderInfo = useMemo(() => {
    if (!effectiveProvider) return null;
    return providers.find((p) => p.name === effectiveProvider) ?? null;
  }, [effectiveProvider, providers]);
  // Default to true for backwards compatibility (except slash commands)
  const supportsPermissionMode =
    currentProviderInfo?.supportsPermissionMode ?? true;
  const permissionModes = useMemo(
    () =>
      getProviderPermissionModes(
        effectiveProvider,
        currentProviderInfo?.permissionModes,
      ),
    [currentProviderInfo?.permissionModes, effectiveProvider],
  );
  const supportsThinkingToggle =
    currentProviderInfo?.supportsThinkingToggle ?? true;
  // Pre-boot an idle agy ACP process while viewing an unowned agy session so
  // the next message does not pay the full cold startup (~4s+) on send.
  useEffect(() => {
    if (
      effectiveProvider !== "agy" ||
      !pageVisible ||
      !projectId ||
      status.owner !== "none" ||
      !session?.id
    ) {
      return;
    }
    void api.warmAgySession({ projectId }).catch(() => undefined);
  }, [effectiveProvider, pageVisible, projectId, session?.id, status.owner]);
  const supportsSlashCommands = currentProviderInfo?.supportsSlashCommands;
  // The Codex CLI lists `/fast` when the session's model offers the tier.
  const codexFastMode =
    effectiveProvider === "codex" &&
    (session?.codexModelProvider ?? "openai") === "openai" &&
    (currentProviderInfo?.models ?? []).some(
      (model) =>
        (model.providerModelId ?? model.id) === session?.model &&
        model.supportsFastMode === true,
    );
  const commandButtons = useAgentCommandCatalog({
    provider: effectiveProvider,
    supportsSlashCommands,
    providerCommands,
    codexSkills,
    codexFastMode,
    availability: {
      scope: "session",
      ownsProcess: status.owner === "self",
      // Sending a message resumes an idle session, so its provider commands
      // (Claude init list, Pi cache) stay usable.
      canResume: status.owner === "none",
      // A side conversation forks the live provider process.
      hasSideConversation: hasSideConversation && status.owner === "self",
    },
  });

  // Inline title editing state
  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [isRenaming, setIsRenaming] = useState(false);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const isSavingTitleRef = useRef(false);

  // Local metadata state (for optimistic updates)
  // Reset when session changes to avoid showing stale data from previous session
  const [localCustomTitle, setLocalCustomTitle] = useState<string | undefined>(
    undefined,
  );
  const [localIsArchived, setLocalIsArchived] = useState<boolean | undefined>(
    undefined,
  );
  const [localIsPinned, setLocalIsPinned] = useState<boolean | undefined>(
    undefined,
  );
  const [localHasUnread, setLocalHasUnread] = useState<boolean | undefined>(
    undefined,
  );
  const [isGeneratingTitle, setIsGeneratingTitle] = useState(false);

  // Reset local metadata state when sessionId changes
  // biome-ignore lint/correctness/useExhaustiveDependencies: intentionally reset on sessionId change
  useEffect(() => {
    setLocalCustomTitle(undefined);
    setLocalIsArchived(undefined);
    setLocalIsPinned(undefined);
    setLocalHasUnread(undefined);
    setIsGeneratingTitle(false);
  }, [sessionId]);

  // Record session visit for recents tracking
  useEffect(() => {
    recordSessionVisit(sessionId, projectId);
  }, [sessionId, projectId]);

  // Navigate to new session ID when temp ID is replaced with real SDK session ID
  // This ensures the URL stays in sync with the actual session
  useEffect(() => {
    if (actualSessionId && actualSessionId !== sessionId) {
      // Use replace to avoid creating a history entry for the temp ID
      navigateToSession(actualSessionId, {
        replace: true,
        state: navState, // Preserve initial state for seamless transition
      });
    }
  }, [actualSessionId, sessionId, navigateToSession, navState]);

  // File attachment state. Persisted alongside the draft text so the inline
  // `@[name]` tokens keep working after navigating away and back.
  const [attachments, setAttachments] = useDraftAttachments(
    `draft-attachments-${sessionId}`,
  );
  // Upload-on-attach with selection order and in-flight tracking (shared
  // with the side chat composer); handleSend waits for pending uploads.
  const uploads = useComposerUploads({
    projectId,
    sessionId,
    state: [attachments, setAttachments],
    onError: useCallback(
      (file: File, err: unknown) => {
        console.error("Upload failed:", err);
        showToast(
          t("sessionUploadFailed", {
            file: file.name,
            message: err instanceof Error ? err.message : String(err),
          }),
          "error",
        );
      },
      [showToast, t],
    ),
  });

  const handleEditUserPrompt = useCallback(
    async ({
      text,
      attachments: promptAttachments,
      uuid,
      parentUuid,
    }: EditUserPromptRequest) => {
      if (isViewingHistoricalBranch) return;
      const rollbackNumTurns = isCodexAppServerProvider(effectiveProvider)
        ? (calculateDisplayForkExcludedTurns(displayPage, uuid) ??
          calculateCodexForkExcludedTurns(messagesRef.current, uuid))
        : null;
      const editedMessage = messagesRef.current.find(
        (message) => getMessageId(message) === uuid,
      );
      const displayQuestion = displayPage?.turns
        .flatMap((turn) => (turn.question ? [turn.question] : []))
        .find((question) => question.messageId === uuid);
      const timestamp =
        typeof editedMessage?.timestamp === "string"
          ? editedMessage.timestamp
          : displayQuestion?.timestamp;
      const generation = ++editRestoreGenerationRef.current;
      setIsRestoringEdit(true);
      try {
        let files = promptAttachments;
        if (needsPromptAttachmentHydration(files)) {
          const fullMessage = await api.getSession(
            projectId,
            actualSessionId,
            undefined,
            {
              aroundMessageId: uuid,
              maxMessages: 1,
              deferMedia: false,
              ...(selectedBranchId ? { branchId: selectedBranchId } : {}),
            },
          );
          if (generation !== editRestoreGenerationRef.current) return;
          const source = fullMessage.messages.find(
            (message) => getMessageId(message) === uuid,
          );
          const content = source?.message?.content ?? source?.content;
          if (content === undefined)
            throw new Error("Original message unavailable");
          files = parseUserPromptContent(content).uploadedFiles;
          if (files.length < promptAttachments.length) {
            throw new Error("Original message attachments unavailable");
          }
        }
        const restored = await restorePromptAttachments(
          { text, attachments: files },
          connection,
          projectId,
          sessionId,
        );
        if (generation !== editRestoreGenerationRef.current) return;
        // Existing uploads belong to the draft being replaced. Ignore their
        // eventual completions so they cannot enter this historical edit.
        uploads.cancelPending();
        uploads.setOrder(restored.attachments.map((file) => file.id));
        setAttachments(restored.attachments);
        setEditRewind({
          parentUuid,
          uuid,
          preview: text,
          rollbackNumTurns,
          timestamp,
        });
        draftControlsRef.current?.setText(restored.text);
        setScrollTrigger((prev) => prev + 1);
      } catch (error) {
        if (generation !== editRestoreGenerationRef.current) return;
        showToast(
          t("sessionEditAttachmentsRestoreFailed", {
            message: error instanceof Error ? error.message : String(error),
          }),
          "error",
        );
      } finally {
        if (generation === editRestoreGenerationRef.current)
          setIsRestoringEdit(false);
      }
    },
    [
      actualSessionId,
      connection,
      displayPage,
      effectiveProvider,
      isViewingHistoricalBranch,
      projectId,
      sessionId,
      selectedBranchId,
      setAttachments,
      showToast,
      t,
      uploads.cancelPending,
      uploads.setOrder,
    ],
  );

  const handleCancelEdit = useCallback(() => {
    editRestoreGenerationRef.current += 1;
    if (isRestoringEdit) {
      setIsRestoringEdit(false);
      return;
    }
    setEditRewind(null);
    draftControlsRef.current?.clearDraft();
    uploads.cancelPending();
    setAttachments([]);
  }, [isRestoringEdit, setAttachments, uploads.cancelPending]);

  // Approval panel collapsed state (separate from message input collapse)
  const [approvalCollapsed, setApprovalCollapsed] = useState(false);

  // Process info modal state
  const [showProcessInfoModal, setShowProcessInfoModal] = useState(false);

  // Composer model/effort for the next send; null keeps the session's own.
  const [pendingModelSelection, setPendingModelSelection] =
    usePendingModelSelection(sessionId);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [showGoalModal, setShowGoalModal] = useState(false);
  const [goalInitialObjective, setGoalInitialObjective] = useState("");
  /**
   * Pi compaction request in flight. `starting` runs right away (idle or
   * resumed session) and shows the compacting row optimistically, like Codex;
   * `queued` waits for the active turn, whose spinner must stay accurate.
   */
  const [piCompactionRequest, setPiCompactionRequest] = useState<
    "starting" | "queued" | null
  >(null);
  const [isStartingCodexCompaction, setIsStartingCodexCompaction] =
    useState(false);

  // Track user engagement to mark session as "seen".
  // Opening a session counts as reading the current content even when an
  // external terminal owns the process; future external writes can make it
  // unread again via updatedAt.
  //
  // We use two timestamps:
  // - activityAt: max(session summary update, coalesced stream activity) - triggers the mark-seen action
  // - updatedAt: latest visible session activity - the timestamp we record
  //
  // This separation prevents a race condition where SSE timestamps (client clock)
  // could be ahead of the persisted session summary time, causing sessions to
  // never become unread again after viewing.
  const sessionUpdatedAt = session?.updatedAt ?? null;
  const activityAt = useMemo(() => {
    if (!sessionUpdatedAt && !seenStreamActivityAt) return null;
    if (!sessionUpdatedAt) return seenStreamActivityAt;
    if (!seenStreamActivityAt) return sessionUpdatedAt;
    // Return the more recent timestamp. Stream ticks are coalesced so this
    // trigger moves at most about once a second.
    return sessionUpdatedAt > seenStreamActivityAt
      ? sessionUpdatedAt
      : seenStreamActivityAt;
  }, [sessionUpdatedAt, seenStreamActivityAt]);
  useEngagementTracking({
    sessionId,
    activityAt,
    updatedAt: sessionUpdatedAt,
    lastSeenAt: session?.lastSeenAt,
    hasUnread: session?.hasUnread,
    enabled: Boolean(session),
  });

  /**
   * Pi compacts between turns: the request is accepted right away (so the
   * composer clears) and the live stream shows the compacting indicator. The
   * HTTP call resolves when the compaction finishes or fails.
   */
  const requestPiCompaction = (customInstructions?: string): boolean => {
    if (isCompacting || piCompactionRequest) {
      showToast(t("codexCompactAlreadyRunning"), "info");
      return false;
    }
    if (status.owner === "external") {
      showToast(t("piCompactExternalSessionRequired"), "error");
      return false;
    }
    const queuedBehindTurn = status.owner === "self" && processState !== "idle";
    if (queuedBehindTurn) {
      showToast(t("piCompactQueuedAfterTurn"), "info");
    }
    setPiCompactionRequest(queuedBehindTurn ? "queued" : "starting");
    setScrollTrigger((prev) => prev + 1);
    void api
      .compactPiSession(projectId, actualSessionId ?? sessionId, {
        customInstructions,
      })
      .then((result) => {
        setStatus({ owner: "self", processId: result.processId });
        showToast(t("sessionCompacted"), "success");
      })
      .catch((err: unknown) => {
        console.error("Failed to compact Pi session:", err);
        const errorMsg = err instanceof Error ? err.message : String(err);
        showToast(t("sessionCompactFailed", { message: errorMsg }), "error");
      })
      .finally(() => setPiCompactionRequest(null));
    return true;
  };

  const requestCodexCompaction = async (): Promise<boolean> => {
    if (isCompacting || isStartingCodexCompaction) {
      showToast(t("codexCompactAlreadyRunning"), "info");
      return false;
    }
    if (status.owner === "external") {
      showToast(t("codexCompactExternalSessionRequired"), "error");
      return false;
    }
    if (
      status.owner === "self" &&
      status.processId &&
      processState !== "idle"
    ) {
      showToast(t("codexCompactActiveSessionRequired"), "error");
      return false;
    }

    setIsStartingCodexCompaction(true);
    setScrollTrigger((prev) => prev + 1);
    try {
      if (status.owner === "self" && status.processId) {
        await api.executeCodexControl(actualSessionId ?? sessionId, {
          control: "thread/compact/start",
        });
      } else {
        const result = await api.resumeAndExecuteCodexControl(
          projectId,
          actualSessionId ?? sessionId,
          { control: "thread/compact/start" },
          {
            mode: permissionMode,
            model: session?.model ?? getModelSetting(),
            thinking: getThinkingSetting(),
            reasoningEffort: session?.reasoningEffort,
            provider: "codex",
            codexModelProvider: session?.codexModelProvider,
            executor: session?.executor,
          },
        );
        setStatus({ owner: "self", processId: result.processId });
      }
      showToast(t("sessionCompactionStarted"), "success");
      return true;
    } catch (err) {
      console.error("Failed to compact Codex session:", err);
      const errorMsg = err instanceof Error ? err.message : String(err);
      showToast(t("sessionCompactFailed", { message: errorMsg }), "error");
      return false;
    } finally {
      setIsStartingCodexCompaction(false);
    }
  };

  const requestCodexReview = async (
    instructions?: string,
  ): Promise<boolean> => {
    if (status.owner !== "self" || !status.processId) {
      showToast(t("codexReviewSessionNotRunning"), "error");
      return false;
    }
    setScrollTrigger((prev) => prev + 1);
    try {
      await api.executeCodexControl(actualSessionId ?? sessionId, {
        control: "review/start",
        target: instructions
          ? { type: "custom", instructions }
          : { type: "uncommittedChanges" },
        delivery: "inline",
      });
      showToast(t("codexReviewStarted"), "success");
      return true;
    } catch (err) {
      console.error("Failed to start Codex review:", err);
      const errorMsg = err instanceof Error ? err.message : String(err);
      showToast(t("codexReviewFailed", { message: errorMsg }), "error");
      return false;
    }
  };

  /**
   * The Codex process that owns this session's goal. Like the Codex TUI, a
   * goal can be changed on an inactive thread: restore the process without a
   * model turn (read-only `thread/goal/get`) and attach to it.
   */
  const ensureCodexGoalProcess = async (): Promise<string | null> => {
    if (status.owner === "self" && status.processId) return status.processId;
    if (status.owner === "external") {
      showToast(t("codexGoalExternalSession"), "error");
      return null;
    }
    try {
      const result = await api.resumeAndExecuteCodexControl(
        projectId,
        actualSessionId ?? sessionId,
        { control: "thread/goal/get" },
        {
          mode: permissionMode,
          model: session?.model ?? getModelSetting(),
          thinking: getThinkingSetting(),
          reasoningEffort: session?.reasoningEffort,
          provider: "codex",
          codexModelProvider: session?.codexModelProvider,
          executor: session?.executor,
        },
      );
      setStatus({ owner: "self", processId: result.processId });
      return result.processId;
    } catch (err) {
      console.error("Failed to restore Codex session for goal:", err);
      const message = err instanceof Error ? err.message : String(err);
      showToast(t("codexGoalResumeFailed", { message }), "error");
      return null;
    }
  };

  const openCodexGoal = async (objective?: string): Promise<boolean> => {
    if (!(await ensureCodexGoalProcess())) return false;
    setGoalInitialObjective(objective ?? "");
    setShowGoalModal(true);
    return true;
  };

  /** `/goal pause|resume|clear` act directly, as in the Codex TUI. */
  const runCodexGoalShortcut = async (
    action: CodexGoalShortcut,
  ): Promise<boolean> => {
    const processId = await ensureCodexGoalProcess();
    if (!processId) return false;
    try {
      const result = await api.processGoal(processId, { action });
      showToast(result.response, "success");
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showToast(t("sessionGoalActionFailed", { message }), "error");
      return false;
    }
  };
  const openCodexGoalRef = useRef(openCodexGoal);
  openCodexGoalRef.current = openCodexGoal;

  /** `/model` opens the composer picker; the choice applies on next send. */
  const openModelSwitch = (): boolean => {
    if (!effectiveProvider) {
      showToast(t("slashCommandNeedsSession", { command: "model" }), "error");
      return false;
    }
    setModelPickerOpen(true);
    return true;
  };
  const openModelSwitchRef = useRef(openModelSwitch);
  openModelSwitchRef.current = openModelSwitch;

  const handleSend = async (text: string, interruptBeforeSend = false) => {
    if (isRestoringEdit) return;
    const sideCommand = parseSideConversationCommand(text);
    if (sideCommand) {
      if (editRewind || attachments.length > 0 || uploads.hasPendingUploads) {
        draftControlsRef.current?.restoreFromStorage();
        showToast(
          t(editRewind ? "sideChatHistoricalEdit" : "sideChatAttachments"),
          "error",
        );
        return;
      }
      if (!hasSideConversation) {
        draftControlsRef.current?.restoreFromStorage();
        showToast(t("sideChatUnavailable"), "error");
        return;
      }
      setSideVisible(true);
      setInspectorDrawerOpen(false);
      if (
        !sideCommand.text ||
        (side.supported && (await side.send(sideCommand.text)))
      )
        draftControlsRef.current?.clearDraft();
      else draftControlsRef.current?.restoreFromStorage();
      return;
    }
    if (effectiveProvider === "codex" || effectiveProvider === "pi") {
      // The menu mirrors the CLI's `/` list; its terminal-only entries would
      // reach the model as plain text, so they are refused here.
      const terminalOnly = terminalOnlyCommand(
        effectiveProvider,
        text,
        providerCommands.map((command) => command.name),
      );
      if (terminalOnly) {
        draftControlsRef.current?.restoreFromStorage();
        showToast(
          t("slashCommandTerminalOnly", {
            command: terminalOnly,
            provider: effectiveProvider === "codex" ? "Codex" : "Pi",
          }),
          "error",
        );
        return;
      }
      if (!editRewind && leadingSlashCommandName(text) === "model") {
        if (openModelSwitch()) draftControlsRef.current?.clearDraft();
        else draftControlsRef.current?.restoreFromStorage();
        return;
      }
    }
    if (effectiveProvider === "codex") {
      const command = parseCodexSlashCommand(text);
      if (command.kind === "invalid-compact-args") {
        draftControlsRef.current?.restoreFromStorage();
        showToast(t("codexCompactBareCommandRequired"), "error");
        return;
      }
      if (command.kind === "compact") {
        if (await requestCodexCompaction()) {
          draftControlsRef.current?.clearDraft();
        } else {
          draftControlsRef.current?.restoreFromStorage();
        }
        return;
      }
      if (command.kind === "review" && !editRewind) {
        if (await requestCodexReview(command.instructions)) {
          draftControlsRef.current?.clearDraft();
        } else {
          draftControlsRef.current?.restoreFromStorage();
        }
        return;
      }
      if (command.kind === "goal" && !editRewind) {
        if (
          await (command.action
            ? runCodexGoalShortcut(command.action)
            : openCodexGoal(command.objective))
        ) {
          draftControlsRef.current?.clearDraft();
        } else {
          draftControlsRef.current?.restoreFromStorage();
        }
        return;
      }
    }
    if (effectiveProvider === "pi" && !editRewind) {
      const command = parsePiSlashCommand(text);
      if (command.kind === "compact-instructions-too-long") {
        draftControlsRef.current?.restoreFromStorage();
        showToast(
          t("piCompactInstructionsTooLong", {
            max: MAX_PI_COMPACT_INSTRUCTIONS_LENGTH,
          }),
          "error",
        );
        return;
      }
      if (command.kind === "compact") {
        if (requestPiCompaction(command.customInstructions)) {
          draftControlsRef.current?.clearDraft();
        } else {
          draftControlsRef.current?.restoreFromStorage();
        }
        return;
      }
    }

    const resolvedCodexInputs =
      effectiveProvider === "codex"
        ? resolveCodexSkillInputs(text, codexSkills)
        : [];
    const codexInputs =
      resolvedCodexInputs.length > 0 ? resolvedCodexInputs : undefined;

    // Add to pending queue and get tempId to pass to server
    const tempId = addPendingMessage(text);
    // Mid-turn input is steered into the running turn: Pi and MiniMax Code only
    // pick it up after the current tool calls finish, and their live display
    // transport drops the prose echo. Say what the prompt is waiting for so the
    // bubble does not vanish into an empty transcript.
    const pendingStatusKey = pendingPromptStatusKey(
      effectiveProvider,
      status.owner,
      processState,
    );
    const pendingStatus = pendingStatusKey ? t(pendingStatusKey) : undefined;
    if (pendingStatus)
      updatePendingMessage(tempId, {
        status: pendingStatus,
        awaitingTurn: true,
      });
    let historicalEditPostAttempted = false;
    let historicalEditRequestStarted = false;
    setProcessState("in-turn"); // Optimistic: show processing indicator immediately
    setScrollTrigger((prev) => prev + 1); // Force scroll to bottom

    // Capture already-completed attachments
    const currentAttachments = [...attachments];
    // The composer's model choice for this send (null keeps the session's).
    const modelChoice = pendingModelSelection;
    const nextModel = modelChoice?.model ?? session?.model;
    const nextReasoningEffort = modelChoice
      ? (modelChoice.reasoningEffort ??
        (modelChoice.model ? undefined : session?.reasoningEffort))
      : session?.reasoningEffort;
    const nextModelSwitch = modelChoice?.model !== undefined;
    const nextEffortSwitch = modelChoice?.reasoningEffort !== undefined;
    const queueModelChoice = modelChoice
      ? {
          ...(modelChoice.model ? { model: modelChoice.model } : {}),
          ...(modelChoice.reasoningEffort ? { effortSwitch: true } : {}),
        }
      : undefined;

    // Wait for any in-flight uploads to complete before sending
    const pendingAtSendTime = uploads.pendingUploads();
    if (pendingAtSendTime.length > 0) {
      updatePendingMessage(tempId, { status: t("sessionUploading") });
      setAttachments([]); // Clear input area immediately
      const results = await Promise.all(pendingAtSendTime);
      for (const result of results) {
        if (result) currentAttachments.push(result);
      }
      currentAttachments.sort(
        (left, right) =>
          uploads.orderRef.current.indexOf(left.id) -
          uploads.orderRef.current.indexOf(right.id),
      );
      // Remove uploaded files that uploads.attach added to state during the wait
      // (they're already captured in currentAttachments). Preserve any new uploads
      // started after send was clicked.
      const sentIds = new Set(currentAttachments.map((a) => a.id));
      setAttachments((prev) => prev.filter((a) => !sentIds.has(a.id)));
      updatePendingMessage(tempId, { status: pendingStatus });
    } else {
      setAttachments([]);
    }

    try {
      // Provider-specific edit semantics: Codex and Pi create a
      // new native session while preserving the source; Claude resumes
      // through the prompt parent.
      if (editRewind) {
        const model = nextModel ?? getModelSetting();
        const thinking = supportsThinkingToggle
          ? getThinkingSetting()
          : undefined;
        const sessionOptions = {
          mode: permissionMode,
          model,
          thinking,
          reasoningEffort: nextReasoningEffort,
          provider: effectiveProvider,
          executor: session?.executor,
          codexInputs,
          modelSwitch: nextModelSwitch,
          effortSwitch: nextEffortSwitch,
        };
        const attachmentsArg =
          currentAttachments.length > 0 ? currentAttachments : undefined;
        const rollbackNumTurns = isCodexAppServerProvider(effectiveProvider)
          ? (editRewind.rollbackNumTurns ??
            calculateDisplayForkExcludedTurns(displayPage, editRewind.uuid) ??
            calculateCodexForkExcludedTurns(messages, editRewind.uuid))
          : editRewind.rollbackNumTurns;
        const editSubmission = resolveSessionEditSubmission(effectiveProvider, {
          ...editRewind,
          rollbackNumTurns,
        });
        if (editSubmission.kind === "codex-fork") {
          historicalEditPostAttempted = true;
          const result = await requireStartedHistoricalEdit(
            await api.resumeSession(
              projectId,
              sessionId,
              text,
              sessionOptions,
              attachmentsArg,
              tempId,
              undefined,
              editSubmission.rollbackNumTurns,
              // Original prompt identity so the server can recompute the
              // fork exclusion count from the persisted Codex turn tree.
              {
                messageId: editRewind.uuid,
                timestamp: editRewind.timestamp,
                text: editRewind.preview,
              },
            ),
            api.cancelQueuedRequest,
          );
          historicalEditRequestStarted = true;
          if (result.sessionId === sessionId) {
            throw new Error(
              "Codex edit fork did not return a new native session ID",
            );
          }
          setEditRewind(null);
          draftControlsRef.current?.clearDraft();
          clearSelectedBranchAfterEdit();
          // This optimistic message belongs to the unchanged source page.
          // The fork receives its own provider echo/history after navigation.
          removePendingMessage(tempId);
          navigateToSession(result.sessionId, {
            state: {
              initialStatus: {
                owner: "self",
                processId: result.processId,
              },
              initialProvider: effectiveProvider,
              initialTitle: session?.title ?? undefined,
              refreshBranchAfterNavigation: true,
            },
          });
        } else if (editSubmission.kind === "claude-resume") {
          historicalEditPostAttempted = true;
          const result = await requireStartedHistoricalEdit(
            await api.resumeSession(
              projectId,
              sessionId,
              text,
              sessionOptions,
              attachmentsArg,
              tempId,
              editSubmission.resumeSessionAt,
            ),
            api.cancelQueuedRequest,
          );
          historicalEditRequestStarted = true;
          truncateMessagesBefore(editRewind.uuid, tempId);
          setEditRewind(null);
          draftControlsRef.current?.clearDraft();
          setStatus({ owner: "self", processId: result.processId });
          clearSelectedBranchAfterEdit();
          queueEditBranchRefresh(text);
          if (result.sessionId !== sessionId) {
            navigateToSession(result.sessionId);
          } else {
            reconnectStream();
          }
        } else if (editSubmission.kind === "edit-fork") {
          historicalEditPostAttempted = true;
          const result = await requireStartedHistoricalEdit(
            await api.resumeSession(
              projectId,
              sessionId,
              text,
              sessionOptions,
              attachmentsArg,
              tempId,
              editSubmission.resumeSessionAt,
            ),
            api.cancelQueuedRequest,
          );
          historicalEditRequestStarted = true;
          if (result.sessionId === sessionId) {
            throw new Error(
              `${effectiveProvider ?? "The provider"} edit fork did not return a new native session ID`,
            );
          }
          setEditRewind(null);
          draftControlsRef.current?.clearDraft();
          // This pending bubble belongs to the old page. The new session gets
          // its own provider echo/history after navigation.
          removePendingMessage(tempId);
          navigateToSession(result.sessionId, {
            state: {
              initialStatus: {
                owner: "self",
                processId: result.processId,
              },
              initialProvider: effectiveProvider,
              // Metadata can load before the edited prompt reaches the
              // fork's file; poll until its branch switcher is derivable.
              refreshBranchAfterNavigation: true,
            },
          });
        } else if (editSubmission.kind === "start-new") {
          // Existing Claude behavior for its first prompt: no ancestor exists.
          historicalEditPostAttempted = true;
          const result = await requireStartedHistoricalEdit(
            await api.startSession(
              projectId,
              text,
              sessionOptions,
              attachmentsArg,
            ),
            api.cancelQueuedRequest,
          );
          historicalEditRequestStarted = true;
          setEditRewind(null);
          draftControlsRef.current?.clearDraft();
          removePendingMessage(tempId);
          navigateToSession(result.sessionId);
        } else if (editSubmission.kind === "invalid-codex-boundary") {
          throw new Error("Could not determine Codex fork point");
        } else {
          throw new Error(
            `Editing historical messages is not supported for ${effectiveProvider ?? "this provider"}`,
          );
        }
        if (modelChoice) setPendingModelSelection(null);
        return;
      }

      if (status.owner === "none") {
        // Resume the session with current permission mode and model settings
        // Use session's existing model if available (important for non-Claude providers),
        // otherwise fall back to user's model preference for new Claude sessions
        const model = nextModel ?? getModelSetting();
        const thinking = supportsThinkingToggle
          ? getThinkingSetting()
          : undefined;
        // Use effectiveProvider to ensure correct provider even if session data hasn't loaded
        // effectiveProvider = session?.provider ?? initialProvider (from navigation state)
        const result = await api.resumeSession(
          projectId,
          sessionId,
          text,
          {
            mode: permissionMode,
            model,
            thinking,
            reasoningEffort: nextReasoningEffort,
            provider: effectiveProvider,
            executor: session?.executor,
            codexInputs,
            modelSwitch: nextModelSwitch,
            effortSwitch: nextEffortSwitch,
          },
          currentAttachments.length > 0 ? currentAttachments : undefined,
          tempId,
        );
        if (isQueuedResumeSessionResponse(result)) {
          if (modelChoice) {
            setSessionModel(nextModel, nextReasoningEffort ?? null);
            setPendingModelSelection(null);
          }
          updatePendingMessage(tempId, {
            status: `Queued (#${result.position}) — waiting to start`,
          });
          setProcessState("idle");
          draftControlsRef.current?.clearDraft();
          showToast(
            `Request queued at position ${result.position}. It has not started yet.`,
            "info",
          );
          return;
        }
        // Update status to trigger SSE connection
        setStatus({ owner: "self", processId: result.processId });
        if (result.sessionId !== sessionId) {
          navigateToSession(result.sessionId);
        }
      } else {
        // Queue to existing process with current permission mode and thinking setting
        const thinking = supportsThinkingToggle
          ? getThinkingSetting()
          : undefined;
        const result = await api.queueMessage(
          sessionId,
          text,
          permissionMode,
          currentAttachments.length > 0 ? currentAttachments : undefined,
          tempId,
          thinking,
          nextReasoningEffort,
          false,
          codexInputs,
          effectiveProvider === "codex" && interruptBeforeSend,
          queueModelChoice,
        );
        // If process was restarted due to thinking mode change, reconnect stream
        if (result.restarted && result.processId) {
          setStatus({ owner: "self", processId: result.processId });
          reconnectStream();
        }
      }
      // The choice now belongs to the session: it is the default next time.
      if (modelChoice) {
        setSessionModel(nextModel, nextReasoningEffort ?? null);
        setPendingModelSelection(null);
      }
      // Success - clear the draft from localStorage
      draftControlsRef.current?.clearDraft();
    } catch (err) {
      console.error("Failed to send:", err);

      // Check if process is dead (404) - auto-retry with resumeSession
      const is404 =
        err instanceof Error &&
        (err.message.includes("404") ||
          err.message.includes("No active process"));
      if (is404 && !editRewind) {
        try {
          const model = nextModel ?? getModelSetting();
          const thinking = supportsThinkingToggle
            ? getThinkingSetting()
            : undefined;
          const result = await api.resumeSession(
            projectId,
            sessionId,
            text,
            {
              mode: permissionMode,
              model,
              thinking,
              reasoningEffort: nextReasoningEffort,
              provider: effectiveProvider,
              executor: session?.executor,
              codexInputs,
              modelSwitch: nextModelSwitch,
              effortSwitch: nextEffortSwitch,
            },
            currentAttachments.length > 0 ? currentAttachments : undefined,
            tempId,
          );
          if (isQueuedResumeSessionResponse(result)) {
            if (modelChoice) {
              setSessionModel(nextModel, nextReasoningEffort ?? null);
              setPendingModelSelection(null);
            }
            updatePendingMessage(tempId, {
              status: `Queued (#${result.position}) — waiting to start`,
            });
            setProcessState("idle");
            draftControlsRef.current?.clearDraft();
            showToast(
              `Request queued at position ${result.position}. It has not started yet.`,
              "info",
            );
            return;
          }
          if (modelChoice) {
            setSessionModel(nextModel, nextReasoningEffort ?? null);
            setPendingModelSelection(null);
          }
          setStatus({ owner: "self", processId: result.processId });
          if (result.sessionId !== sessionId) {
            navigateToSession(result.sessionId);
          }
          draftControlsRef.current?.clearDraft();
          return;
        } catch (retryErr) {
          console.error("Failed to resume session:", retryErr);
          // Fall through to error handling below
        }
      }

      // Remove from pending queue and restore draft on error
      removePendingMessage(tempId);
      const restoreHistoricalEdit =
        !editRewind ||
        shouldRestoreHistoricalEditAfterFailure(
          err,
          historicalEditRequestStarted,
          historicalEditPostAttempted,
        );
      if (editRewind && restoreHistoricalEdit) {
        setEditRewind(editRewind);
      }
      if (restoreHistoricalEdit) {
        draftControlsRef.current?.restoreFromStorage();
        setAttachments(currentAttachments); // Restore attachments on error
      } else {
        // The POST may already be running. Remove all retry affordances so the
        // user cannot accidentally create a duplicate historical fork.
        setEditRewind(null);
        draftControlsRef.current?.clearDraft();
        setAttachments([]);
      }
      const errorCode = (err as { code?: string })?.code;
      if (
        errorCode === "interrupt_send_failed" ||
        errorCode === "interrupt_not_supported" ||
        errorCode === "interrupt_send_in_progress"
      ) {
        // Preserve the state received from the stream: a failed interrupt
        // may leave the old turn running, while a timeout may follow its end.
        showToast(
          t(
            errorCode === "interrupt_send_in_progress"
              ? "sessionInterruptSendInProgress"
              : "sessionInterruptSendFailed",
          ),
          "error",
        );
      } else {
        setProcessState("idle");
        const errorMsg = err instanceof Error ? err.message : String(err);
        showToast(t("sessionSendFailed", { message: errorMsg }), "error");
      }
    }
  };

  const handleQueue = async (text: string) => {
    if (isRestoringEdit) return;
    const tempId = addPendingMessage(text);
    setScrollTrigger((prev) => prev + 1);

    // Capture already-completed attachments
    const currentAttachments = [...attachments];
    const modelChoice = pendingModelSelection;
    const nextModel = modelChoice?.model ?? session?.model;
    const nextReasoningEffort = modelChoice
      ? (modelChoice.reasoningEffort ??
        (modelChoice.model ? undefined : session?.reasoningEffort))
      : session?.reasoningEffort;
    const queueModelChoice = modelChoice
      ? {
          ...(modelChoice.model ? { model: modelChoice.model } : {}),
          ...(modelChoice.reasoningEffort ? { effortSwitch: true } : {}),
        }
      : undefined;

    // Wait for any in-flight uploads to complete before queuing
    const pendingAtSendTime = uploads.pendingUploads();
    if (pendingAtSendTime.length > 0) {
      updatePendingMessage(tempId, { status: t("sessionUploading") });
      setAttachments([]);
      const results = await Promise.all(pendingAtSendTime);
      for (const result of results) {
        if (result) currentAttachments.push(result);
      }
      currentAttachments.sort(
        (left, right) =>
          uploads.orderRef.current.indexOf(left.id) -
          uploads.orderRef.current.indexOf(right.id),
      );
      const sentIds = new Set(currentAttachments.map((a) => a.id));
      setAttachments((prev) => prev.filter((a) => !sentIds.has(a.id)));
      updatePendingMessage(tempId, { status: t("sessionQueuedWaiting") });
    } else {
      setAttachments([]);
      updatePendingMessage(tempId, { status: t("sessionQueuedWaiting") });
    }

    try {
      const thinking = supportsThinkingToggle
        ? getThinkingSetting()
        : undefined;
      const resolvedCodexInputs =
        effectiveProvider === "codex"
          ? resolveCodexSkillInputs(text, codexSkills)
          : [];
      await api.queueMessage(
        sessionId,
        text,
        permissionMode,
        currentAttachments.length > 0 ? currentAttachments : undefined,
        tempId,
        thinking,
        nextReasoningEffort,
        true, // deferred
        resolvedCodexInputs.length > 0 ? resolvedCodexInputs : undefined,
        undefined,
        queueModelChoice,
      );
      if (modelChoice) {
        setSessionModel(nextModel, nextReasoningEffort ?? null);
        setPendingModelSelection(null);
      }
      // Keep the bubble until the server's deferred-queue snapshot carries the
      // tempId: the queued prompt is then visible and cancellable right away
      // instead of disappearing while the round trip completes.
      draftControlsRef.current?.clearDraft();
    } catch (err) {
      console.error("Failed to queue deferred message:", err);
      removePendingMessage(tempId);
      draftControlsRef.current?.restoreFromStorage();
      setAttachments(currentAttachments);
      const errorMsg = err instanceof Error ? err.message : String(err);
      showToast(t("sessionQueueFailed", { message: errorMsg }), "error");
    }
  };

  const modelPicker = useMemo<SessionModelPickerProps | undefined>(
    () =>
      !effectiveProvider
        ? undefined
        : {
            provider: effectiveProvider,
            sessionModel: session?.model ?? navState?.initialModel,
            sessionReasoningEffort:
              session?.reasoningEffort ?? navState?.initialReasoningEffort,
            selection: pendingModelSelection,
            onSelectionChange: setPendingModelSelection,
            open: modelPickerOpen,
            onOpenChange: setModelPickerOpen,
            disabled: isRestoringEdit,
          },
    [
      effectiveProvider,
      isRestoringEdit,
      modelPickerOpen,
      navState?.initialModel,
      navState?.initialReasoningEffort,
      pendingModelSelection,
      session?.model,
      session?.reasoningEffort,
      setPendingModelSelection,
    ],
  );

  const handleCustomCommand = useCallback(
    (command: string) => {
      if (
        (effectiveProvider === "codex" || effectiveProvider === "pi") &&
        terminalOnlyCommand(effectiveProvider, `/${command}`, [])
      ) {
        showToast(
          t("slashCommandTerminalOnly", {
            command,
            provider: effectiveProvider === "codex" ? "Codex" : "Pi",
          }),
          "error",
        );
        return true;
      }
      if (command === "model") {
        openModelSwitchRef.current();
        return true;
      }
      // Picking `/goal` from the menu opens the dialog directly (restoring
      // an inactive session first); typing `/goal <objective>` and sending
      // prefills it instead.
      if (
        command === "goal" &&
        effectiveProvider === "codex" &&
        status.owner !== "external"
      ) {
        void openCodexGoalRef.current();
        return true;
      }
      return false;
    },
    [effectiveProvider, status.owner, showToast, t],
  );

  const handleAbort = async () => {
    if (status.owner === "self" && status.processId) {
      // Try interrupt first (graceful stop), fall back to abort if not supported
      try {
        const result = await api.interruptProcess(status.processId);
        if (result.interrupted) {
          // Successfully interrupted - process is still alive
          return;
        }
        // Interrupt not supported or failed, fall back to abort
      } catch {
        // Interrupt endpoint failed (404 = old server, or other error)
      }
      // Fall back to abort (kills the process)
      await api.abortProcess(status.processId);
    }
  };

  const handleStalePendingInput = useCallback(() => {
    markPendingInputResolved("waiting-input");
  }, [markPendingInputResolved]);

  const handleApprove = useCallback(async () => {
    if (pendingInputRequest) {
      try {
        await api.respondToInput(sessionId, pendingInputRequest.id, "approve");
        markPendingInputResolved("in-turn");
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (isStalePendingInputError(err)) {
          handleStalePendingInput();
          return;
        }
        const msg = status ? `Error ${status}` : t("sessionApproveFailed");
        showToast(msg, "error");
      }
    }
  }, [
    sessionId,
    pendingInputRequest,
    markPendingInputResolved,
    handleStalePendingInput,
    showToast,
    t,
  ]);

  const handleApproveAcceptEdits = useCallback(async () => {
    if (pendingInputRequest) {
      try {
        // Approve and switch to acceptEdits mode
        await api.respondToInput(
          sessionId,
          pendingInputRequest.id,
          "approve_accept_edits",
        );
        // Update local permission mode
        setPermissionMode("acceptEdits");
        markPendingInputResolved("in-turn");
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (isStalePendingInputError(err)) {
          handleStalePendingInput();
          return;
        }
        const msg = status ? `Error ${status}` : t("sessionApproveFailed");
        showToast(msg, "error");
      }
    }
  }, [
    sessionId,
    pendingInputRequest,
    setPermissionMode,
    markPendingInputResolved,
    handleStalePendingInput,
    showToast,
    t,
  ]);

  const handleApproveForSession = useCallback(async () => {
    if (pendingInputRequest) {
      try {
        await api.respondToInput(
          sessionId,
          pendingInputRequest.id,
          "approve_for_session",
        );
        markPendingInputResolved("in-turn");
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (isStalePendingInputError(err)) {
          handleStalePendingInput();
          return;
        }
        const msg = status ? `Error ${status}` : t("sessionApproveFailed");
        showToast(msg, "error");
      }
    }
  }, [
    sessionId,
    pendingInputRequest,
    markPendingInputResolved,
    handleStalePendingInput,
    showToast,
    t,
  ]);

  const handleApproveStrictAutoReview = useCallback(async () => {
    if (pendingInputRequest) {
      try {
        await api.respondToInput(
          sessionId,
          pendingInputRequest.id,
          "approve_strict_auto_review",
        );
        markPendingInputResolved("in-turn");
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (isStalePendingInputError(err)) {
          handleStalePendingInput();
          return;
        }
        const msg = status ? `Error ${status}` : t("sessionApproveFailed");
        showToast(msg, "error");
      }
    }
  }, [
    sessionId,
    pendingInputRequest,
    markPendingInputResolved,
    handleStalePendingInput,
    showToast,
    t,
  ]);

  const handleApproveAlways = useCallback(async () => {
    if (pendingInputRequest) {
      try {
        await api.respondToInput(
          sessionId,
          pendingInputRequest.id,
          "approve_always",
        );
        markPendingInputResolved("in-turn");
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (isStalePendingInputError(err)) {
          handleStalePendingInput();
          return;
        }
        const msg = status ? `Error ${status}` : t("sessionApproveFailed");
        showToast(msg, "error");
      }
    }
  }, [
    sessionId,
    pendingInputRequest,
    markPendingInputResolved,
    handleStalePendingInput,
    showToast,
    t,
  ]);

  const handleDeny = useCallback(async () => {
    if (pendingInputRequest) {
      try {
        await api.respondToInput(sessionId, pendingInputRequest.id, "deny");
        markPendingInputResolved("in-turn");
      } catch (err) {
        const status = (err as { status?: number }).status;
        if (isStalePendingInputError(err)) {
          handleStalePendingInput();
          return;
        }
        const msg = status ? `Error ${status}` : t("sessionDenyFailed");
        showToast(msg, "error");
      }
    }
  }, [
    sessionId,
    pendingInputRequest,
    markPendingInputResolved,
    handleStalePendingInput,
    showToast,
    t,
  ]);

  const handleDenyWithFeedback = useCallback(
    async (feedback: string) => {
      if (pendingInputRequest) {
        try {
          await api.respondToInput(
            sessionId,
            pendingInputRequest.id,
            "deny",
            undefined,
            feedback,
          );
          markPendingInputResolved("in-turn");
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (isStalePendingInputError(err)) {
            handleStalePendingInput();
            return;
          }
          const msg = status ? `Error ${status}` : t("sessionFeedbackFailed");
          showToast(msg, "error");
        }
      }
    },
    [
      sessionId,
      pendingInputRequest,
      markPendingInputResolved,
      handleStalePendingInput,
      showToast,
      t,
    ],
  );

  const handleQuestionSubmit = useCallback(
    async (answers: UserQuestionAnswers) => {
      if (pendingInputRequest) {
        try {
          await api.respondToInput(
            sessionId,
            pendingInputRequest.id,
            "approve",
            answers,
          );
          markPendingInputResolved("in-turn");
        } catch (err) {
          const status = (err as { status?: number }).status;
          if (isStalePendingInputError(err)) {
            handleStalePendingInput();
            return;
          }
          const msg = status ? `Error ${status}` : t("sessionAnswerFailed");
          showToast(msg, "error");
        }
      }
    },
    [
      sessionId,
      pendingInputRequest,
      markPendingInputResolved,
      handleStalePendingInput,
      showToast,
      t,
    ],
  );

  // Check if pending request is an AskUserQuestion
  const isAskUserQuestion = pendingInputRequest?.toolName === "AskUserQuestion";
  const isPersistedInputRequest = pendingInputRequest?.source === "persisted";

  // If process is actively in-turn or waiting for input, don't mark tools as orphaned.
  // "orphanedToolUseIds" from server just means "no result yet" - but if the process is
  // in-turn (e.g., executing a Task subagent) or waiting for approval, they're not orphaned.
  // Also suppress orphan marking when the session stream is disconnected - we can't trust
  // processState without the stream, so show tools as pending (spinner) rather than
  // incorrectly marking them as interrupted.
  const activeToolApproval =
    processState === "in-turn" ||
    processState === "waiting-input" ||
    (hasSessionUpdateStream && !sessionUpdatesConnected);

  const renderItems = useMemo(() => {
    const displayItems = displayPage
      ? buildSessionDisplayRenderItems(displayPage, {
          projectId,
          branchId: selectedBranchId,
          branchState: session?.branchState ?? session?.codexBranchState,
          omitToolGroupDetailRef: hydratedLiveTailDetailRef,
          formatNotice: (notice) => formatSessionDisplayNotice(notice, t),
        })
      : [];
    const timelineMessages = displayPage
      ? messages.filter((message) => message._source !== "jsonl")
      : messages;
    const result = preprocessMessagesCached(
      timelineMessages,
      {
        markdown: markdownAugments,
        activeToolApproval,
      },
      preprocessCacheRef.current,
    );
    preprocessCacheRef.current = result.cache;
    const combined = [...displayItems, ...result.renderItems];
    return effectiveProvider === "codex" || effectiveProvider === "codex-oss"
      ? projectCodexMainTimeline(combined)
      : collapseCodexSubagentActivities(combined);
  }, [
    displayPage,
    effectiveProvider,
    hydratedLiveTailDetailRef,
    messages,
    markdownAugments,
    activeToolApproval,
    projectId,
    selectedBranchId,
    session?.branchState,
    session?.codexBranchState,
    t,
  ]);

  // Detect if session has pending tool calls without results
  // This can happen when the session is unowned but was active in another process (VS Code, CLI)
  // that is waiting for user input (tool approval, question answer)
  const hasPendingToolCalls = useMemo(() => {
    if (status.owner !== "none") return false;
    if (displayHistoryEnabled)
      return displayActivity?.state === "waiting-input";
    return renderItems.some(
      (item) =>
        (item.type === "tool_call" &&
          item.status === "pending" &&
          item.toolResult === undefined) ||
        (item.type === "display_tool_group" && item.group.status === "running"),
    );
  }, [
    renderItems,
    status.owner,
    displayHistoryEnabled,
    displayActivity?.state,
  ]);

  // Compute display title - priority:
  // 1. Local custom title (user renamed in this session)
  // 2. Session title from server
  // 3. Initial title from navigation state (optimistic, before server responds)
  // 4. "Untitled" as final fallback
  const sessionTitle = getSessionDisplayTitle(session);
  const displayTitle = stripAttachmentTokensForTitle(
    localCustomTitle ??
      (sessionTitle !== "Untitled" ? sessionTitle : null) ??
      initialTitle ??
      t("sessionUntitled"),
  );
  const isArchived = localIsArchived ?? session?.isArchived ?? false;
  // `isStarred` is the persisted compatibility bit; the product semantics are
  // now pinning, so existing favorites become pins without a migration.
  const isPinned = localIsPinned ?? session?.isStarred ?? false;
  const isRuntimeBusy =
    processState === "in-turn" ||
    processState === "waiting-input" ||
    processState === "hold" ||
    session?.runtime?.isBusy === true;
  const canArchive =
    isArchived ||
    (session?.runtime?.canArchive ??
      !(isRuntimeBusy || status.owner === "external"));
  const archiveBlockReason =
    session?.runtime?.archiveBlockReason ??
    getArchiveBlockReasonForState(status.owner, processState);

  // Update browser tab title
  useDocumentTitle(project?.name, displayTitle, !embedded);

  const handleStartEditingTitle = () => {
    setRenameValue(displayTitle);
    setIsEditingTitle(true);
    // Focus the input and select all text after it renders
    setTimeout(() => {
      renameInputRef.current?.focus();
      renameInputRef.current?.select();
    }, 0);
  };

  const handleCancelEditingTitle = () => {
    // Don't cancel if we're in the middle of saving
    if (isSavingTitleRef.current) return;
    setIsEditingTitle(false);
    setRenameValue("");
  };

  // On blur, save if value changed (handles mobile keyboard dismiss on Enter)
  const handleTitleBlur = () => {
    // Don't interfere if we're already saving
    if (isSavingTitleRef.current) return;
    // If value is empty or unchanged, just cancel
    if (!renameValue.trim() || renameValue.trim() === displayTitle) {
      handleCancelEditingTitle();
      return;
    }
    // Otherwise save (handles mobile Enter which blurs before keydown fires)
    handleSaveTitle();
  };

  const handleSaveTitle = async () => {
    if (!renameValue.trim() || isRenaming) return;
    isSavingTitleRef.current = true;
    setIsRenaming(true);
    try {
      await api.updateSessionMetadata(sessionId, { title: renameValue.trim() });
      setLocalCustomTitle(renameValue.trim());
      setIsEditingTitle(false);
      showToast(t("sessionRenamed"), "success");
    } catch (err) {
      console.error("Failed to rename session:", err);
      showToast(t("sessionRenameFailed"), "error");
    } finally {
      setIsRenaming(false);
      isSavingTitleRef.current = false;
    }
  };

  const handleTitleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSaveTitle();
    } else if (e.key === "Escape") {
      e.preventDefault();
      handleCancelEditingTitle();
    }
  };

  const handleToggleArchive = async () => {
    const newArchived = !isArchived;
    if (newArchived && !canArchive) {
      showToast(archiveBlockReason, "error");
      return;
    }
    try {
      await api.updateSessionMetadata(sessionId, { archived: newArchived });
      setLocalIsArchived(newArchived);
      showToast(
        newArchived ? t("sessionArchived") : t("sessionUnarchived"),
        "success",
      );
    } catch (err) {
      console.error("Failed to update archive status:", err);
      showToast(
        err instanceof Error ? err.message : t("sessionArchiveFailed"),
        "error",
      );
    }
  };

  const handleTogglePin = async () => {
    const newPinned = !isPinned;
    try {
      await api.updateSessionMetadata(sessionId, { pinned: newPinned });
      setLocalIsPinned(newPinned);
      showToast(
        newPinned ? t("sessionPinned") : t("sessionUnpinned"),
        "success",
      );
    } catch (err) {
      console.error("Failed to update pin status:", err);
      showToast(t("sessionPinFailed"), "error");
    }
  };

  const hasUnread = localHasUnread ?? session?.hasUnread ?? false;

  const handleToggleRead = async () => {
    const newHasUnread = !hasUnread;
    setLocalHasUnread(newHasUnread);
    try {
      if (newHasUnread) {
        await api.markSessionUnread(sessionId);
      } else {
        await api.markSessionSeen(sessionId);
      }
      showToast(
        newHasUnread ? t("sessionMarkedUnread") : t("sessionMarkedRead"),
        "success",
      );
    } catch (err) {
      console.error("Failed to update read status:", err);
      setLocalHasUnread(undefined); // Revert on error
      showToast(t("sessionReadFailed"), "error");
    }
  };

  const handleTerminate = async () => {
    if (status.owner === "self" && status.processId) {
      try {
        await api.abortProcess(status.processId);
        showToast(t("sessionTerminated"), "success");
      } catch (err) {
        console.error("Failed to terminate session:", err);
        const errorMsg = err instanceof Error ? err.message : String(err);
        showToast(t("sessionTerminateFailed", { message: errorMsg }), "error");
      }
    }
  };

  const handleCompact = async () => {
    if (effectiveProvider === "codex") {
      await requestCodexCompaction();
      return;
    }
    if (effectiveProvider === "pi" || effectiveProvider === "dsh") {
      requestPiCompaction();
      return;
    }
    if (status.owner === "self" && status.processId) {
      try {
        await api.compactProcess(status.processId);
        showToast(t("sessionCompacted"), "success");
      } catch (err) {
        console.error("Failed to compact session:", err);
        const errorMsg = err instanceof Error ? err.message : String(err);
        showToast(t("sessionCompactFailed", { message: errorMsg }), "error");
      }
    }
  };

  const handleShare = useCallback(async () => {
    try {
      const { snapshotSession } = await import(
        "../lib/sharing/snapshotSession"
      );
      const html = snapshotSession(displayTitle);
      const result = await api.shareSession(html, displayTitle);
      await navigator.clipboard.writeText(result.url);
      showToast(t("sessionLinkCopied"), "success");
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("sessionShareFailed");
      showToast(msg, "error");
    }
  }, [displayTitle, showToast, t]);

  const sendMessage = useStableCallback(handleSend);
  const queueMessage = useStableCallback(handleQueue);
  const abortTurn = useStableCallback(handleAbort);

  if (error)
    return isDisplaySchemaMismatchError(error) ? (
      <DisplaySchemaMismatchNotice detail={error.detail} />
    ) : (
      <div className="error">
        {t("sessionErrorPrefix")} {error.message}
      </div>
    );

  // Sidebar icon component
  const SidebarIcon = () => (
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

  const SessionOutlineIcon = () => (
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
      <line x1="4" y1="6" x2="20" y2="6" />
      <line x1="4" y1="12" x2="14" y2="12" />
      <line x1="4" y1="18" x2="18" y2="18" />
    </svg>
  );

  const SessionSearchIcon = () => (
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
      <circle cx="11" cy="11" r="8" />
      <line x1="21" y1="21" x2="16.65" y2="16.65" />
    </svg>
  );

  const SessionInfoIcon = () => (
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
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );

  const sessionMenuProps:
    | Omit<
        SessionMenuProps,
        "useFixedPositioning" | "useEllipsisIcon" | "className" | "triggerLabel"
      >
    | undefined = !loading
    ? {
        sessionId: actualSessionId,
        projectId,
        title: displayTitle,
        isPinned,
        isArchived,
        hasUnread,
        provider: effectiveProvider,
        processId: status.owner === "self" ? status.processId : undefined,
        canArchive,
        archiveBlockReason,
        onTogglePin: handleTogglePin,
        onToggleArchive: handleToggleArchive,
        onToggleRead: handleToggleRead,
        onRename: handleStartEditingTitle,
        onTitleGenerated: (generatedTitle) => {
          setLocalCustomTitle(generatedTitle);
        },
        onTitleGenerationStateChange: setIsGeneratingTitle,
        onClone: (newSessionId) => {
          navigateToSession(newSessionId);
        },
        onTerminate: handleTerminate,
        onCompact:
          ((session?.provider === "pi" || session?.provider === "dsh") &&
            status.owner !== "external") ||
          (session?.provider === "codex" &&
            status.owner === "self" &&
            status.processId)
            ? handleCompact
            : undefined,
        onGoal:
          session?.provider === "codex" && status.owner !== "external"
            ? () => void openCodexGoal()
            : session?.provider === "dsh" &&
                status.owner === "self" &&
                status.processId
              ? () => {
                  setGoalInitialObjective("");
                  setShowGoalModal(true);
                }
              : undefined,
        sharingConfigured,
        onShare: handleShare,
      }
    : undefined;

  const fullSessionUrl = `${basePath}/projects/${projectId}/sessions/${actualSessionId}`;

  const content = (
    <div
      className={
        embedded
          ? "embedded-session-view"
          : isWideScreen
            ? "main-content-wrapper session-main-wrapper"
            : "main-content-mobile"
      }
    >
      <div
        inert={!embedded && sideVisible && !isWideScreen ? true : undefined}
        className={
          embedded
            ? "embedded-session-view-inner"
            : isWideScreen
              ? "main-content-constrained"
              : "main-content-mobile-inner"
        }
      >
        <header className="session-header">
          <div className="session-header-inner">
            <div className="session-header-left">
              {/* Desktop sidebar controls live in the sidebar itself. */}
              {!embedded && !isWideScreen && (
                <button
                  type="button"
                  className="sidebar-toggle"
                  onClick={openSidebar}
                  title={t("sessionOpenSidebar")}
                  aria-label={t("sessionOpenSidebar")}
                >
                  <SidebarIcon />
                </button>
              )}
              {/* Project breadcrumb */}
              {!embedded && project?.name && (
                <Link
                  to={`${basePath}/sessions?project=${projectId}`}
                  className="project-breadcrumb"
                  title={project.name}
                >
                  <RemoteProjectIcon
                    isRemoteProject={project.isRemoteProject}
                  />
                  {project.name.length > 12
                    ? `${project.name.slice(0, 12)}...`
                    : project.name}
                </Link>
              )}
              <div className="session-title-row">
                {isPinned && (
                  <span
                    className="pin-indicator-inline"
                    role="img"
                    aria-label={t("sessionPinnedLabel")}
                    title={t("sessionPinnedLabel")}
                  >
                    <PinIcon size={12} />
                  </span>
                )}
                {session?.isProviderPinned && (
                  <ProviderPinBadge provider={session.provider} />
                )}
                {loading ? (
                  <span className="session-title-skeleton" />
                ) : isEditingTitle ? (
                  <input
                    ref={renameInputRef}
                    type="text"
                    className="session-title-input"
                    value={renameValue}
                    onChange={(e) => setRenameValue(e.target.value)}
                    onKeyDown={handleTitleKeyDown}
                    onBlur={handleTitleBlur}
                    disabled={isRenaming}
                  />
                ) : (
                  <>
                    <ExpandableSessionTitle
                      title={displayTitle}
                      fullTitle={session?.fullTitle}
                    />
                    {isGeneratingTitle && <SessionTitleGenerationStatus />}
                  </>
                )}
                {!loading && isArchived && (
                  <span className="archived-badge">
                    {t("sessionArchivedBadge")}
                  </span>
                )}
                {sessionMenuProps && (
                  <SessionMenu
                    {...sessionMenuProps}
                    useFixedPositioning
                    useEllipsisIcon
                  />
                )}
              </div>
            </div>
            <div className="session-header-right">
              <button
                type="button"
                className={`session-search-button${
                  isSessionSearchOpen ? " active" : ""
                }`}
                onClick={() =>
                  isSessionSearchOpen
                    ? handleCloseSessionSearch()
                    : handleOpenSessionSearch()
                }
                title={t("sessionSearchTitle")}
                aria-label={t("sessionSearchTitle")}
                aria-expanded={isSessionSearchOpen}
                aria-controls={
                  isSessionSearchOpen ? "session-search-panel" : undefined
                }
                aria-keyshortcuts="Control+F Meta+F"
              >
                <SessionSearchIcon />
              </button>
              {!embedded &&
                (!isWideScreen || !isInspectorExpanded || sideVisible) && (
                  <button
                    type="button"
                    className="session-inspector-toggle"
                    onClick={() => {
                      setSideVisible(false);
                      if (isWideScreen) {
                        setInspectorExpanded(true);
                      } else {
                        setInspectorDrawerOpen(true);
                      }
                    }}
                    title={
                      isWideScreen
                        ? t("sessionInspectorExpand")
                        : t("sessionInspectorOpen")
                    }
                    aria-label={
                      isWideScreen
                        ? t("sessionInspectorExpand")
                        : t("sessionInspectorOpen")
                    }
                    aria-controls="session-inspector-panel"
                    aria-expanded={
                      isWideScreen ? isInspectorExpanded : isInspectorDrawerOpen
                    }
                  >
                    <SessionOutlineIcon />
                  </button>
                )}
              {!loading && session && (
                <button
                  type="button"
                  className="session-info-button"
                  onClick={() => setShowProcessInfoModal(true)}
                  title={t("sessionViewInfo")}
                  aria-label={t("sessionViewInfo")}
                >
                  <SessionInfoIcon />
                </button>
              )}
              {embedded && (
                <Link
                  to={fullSessionUrl}
                  state={navState}
                  className="session-embedded-action"
                  title={
                    openFullSessionLabel ?? t("reportsAnalysisOpenFullSession")
                  }
                  aria-label={
                    openFullSessionLabel ?? t("reportsAnalysisOpenFullSession")
                  }
                >
                  <svg
                    width="15"
                    height="15"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <path d="M15 3h6v6" />
                    <path d="M10 14 21 3" />
                    <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
                  </svg>
                </Link>
              )}
              {embedded && onClose && (
                <button
                  type="button"
                  className="session-embedded-action"
                  onClick={onClose}
                  title={closeLabel ?? t("reportsAnalysisClosePanel")}
                  aria-label={closeLabel ?? t("reportsAnalysisClosePanel")}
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
              )}
            </div>
          </div>
        </header>

        <SessionSearchBar
          isOpen={isSessionSearchOpen}
          projectId={projectId}
          sessionId={sessionId}
          onOpen={handleOpenSessionSearch}
          onClose={handleCloseSessionSearch}
          onSelectMatch={handleSelectSearchMatch}
          onQueryChange={setSessionSearchQuery}
          disableGlobalShortcut={embedded}
        />

        {session?.parentSessionId && (
          <Link
            className="subagent-parent-banner"
            to={`${basePath}/projects/${projectId}/sessions/${session.parentSessionId}`}
          >
            <span className="subagent-parent-banner-icon" aria-hidden="true">
              ↖
            </span>
            <span className="subagent-parent-banner-text">
              {t("sessionSubagentBanner")}
            </span>
            <span className="subagent-parent-banner-link">
              {t("sessionSubagentBannerLink")}
            </span>
          </Link>
        )}

        {/* Process Info Modal */}
        {showProcessInfoModal && session && (
          <ProcessInfoModal
            sessionId={actualSessionId}
            provider={session.provider}
            model={session.model}
            status={status}
            processState={processState}
            contextUsage={session.contextUsage}
            originator={session.originator}
            cliVersion={session.cliVersion}
            sessionSource={session.source}
            approvalPolicy={session.approvalPolicy}
            sandboxPolicy={session.sandboxPolicy}
            createdAt={session.createdAt}
            sessionStreamConnected={sessionUpdatesConnected}
            lastSessionEventAt={lastStreamActivityAt}
            onClose={() => setShowProcessInfoModal(false)}
          />
        )}

        {/* Provider-native Goal lifecycle dialog (Codex). */}
        {showGoalModal && status.owner === "self" && status.processId && (
          <GoalModal
            processId={status.processId}
            initialObjective={goalInitialObjective}
            onClose={() => setShowGoalModal(false)}
          />
        )}

        {status.owner === "external" && (
          <div className="external-session-warning">
            {t("sessionExternalWarning")}
          </div>
        )}

        {hasPendingToolCalls && (
          <div className="external-session-warning pending-tool-warning">
            {t("sessionPendingElsewhereWarning")}
          </div>
        )}

        <div
          className="editor-tabbar"
          role="tablist"
          aria-label={t("editorTabs" as never)}
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeWorkbenchTab === "chat"}
            className={`editor-tab${activeWorkbenchTab === "chat" ? " is-active" : ""}`}
            onClick={() => setActiveWorkbenchTab("chat")}
          >
            <span className="editor-tab-label">
              {t("editorTabChat" as never)}
            </span>
          </button>
          {openFileTabs.map((path) => (
            <div
              key={path}
              role="presentation"
              className={`editor-tab editor-tab--file${activeWorkbenchTab === path ? " is-active" : ""}`}
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeWorkbenchTab === path}
                className="editor-tab-main"
                onClick={() => setActiveWorkbenchTab(path)}
                title={path}
              >
                <TabFileIcon />
                <span className="editor-tab-label">
                  {path.split("/").pop() ?? path}
                </span>
              </button>
              <button
                type="button"
                className="editor-tab-close"
                onClick={() => closeFileTab(path)}
                aria-label={t("editorClose" as never)}
                title={t("editorClose" as never)}
              >
                ×
              </button>
            </div>
          ))}
        </div>

        <div
          className={`session-workbench-chat${activeWorkbenchTab === "chat" ? "" : " workbench-hidden"}`}
          style={
            activeWorkbenchTab === "chat"
              ? { display: "contents" }
              : { display: "none" }
          }
        >
          <SessionTranscript
            loading={loading}
            projectId={projectId}
            projectPath={project?.path ?? null}
            sessionId={sessionId}
            actualSessionId={actualSessionId}
            provider={session?.provider}
            messages={messages}
            renderItems={renderItems}
            isProcessing={status.owner === "self" && processState === "in-turn"}
            latestTurnUsesUpdateTime={
              status.owner === "external" ||
              (status.owner === "self" && processState === "waiting-input")
            }
            lastActivityAt={lastStreamActivityAt}
            isCompacting={
              isCompacting ||
              isStartingCodexCompaction ||
              piCompactionRequest === "starting"
            }
            scrollTrigger={scrollTrigger + activeWindowTrimRevision}
            pendingMessages={pendingMessages}
            deferredMessages={deferredMessages}
            markdownAugments={markdownAugments}
            activeToolApproval={activeToolApproval}
            hasOlderMessages={
              displayPage
                ? Boolean(displayPage.nextCursor)
                : pagination?.hasOlderMessages
            }
            hasNewerMessages={pagination?.hasNewerMessages}
            loadingOlder={loadingOlder}
            loadingNewer={loadingNewer}
            loadingTargetMessage={loadingTargetMessage}
            onLoadOlderMessages={loadOlderMessages}
            onLoadNewerMessages={loadNewerMessages}
            onLoadTargetMessage={loadTargetMessageWindow}
            onFollowingBottomChange={updateActiveWindowFollowingBottom}
            onEditUserPrompt={
              !isViewingHistoricalBranch &&
              supportsHistoricalMessageEditing(session?.provider)
                ? handleEditUserPrompt
                : undefined
            }
            onSelectBranch={handleSelectBranch}
            focusBranchId={pendingBranchFocusId}
            onBranchFocused={handleBranchFocused}
            targetMessageId={targetMessageId}
            targetOccurrence={targetOccurrence}
            searchQuery={isSessionSearchOpen ? sessionSearchQuery : null}
            onTargetFocused={handleTargetFocused}
            transcriptKey={`${sessionId}:${selectedBranchId ?? ""}`}
            agentContent={agentContent}
            setAgentContent={setAgentContent}
            toolUseToAgent={toolUseToAgent}
            toolUseToAgentIds={toolUseToAgentIds}
            displayActivity={displayActivity}
            displayRevision={displayPage?.revision}
            sessionUpdatesConnected={sessionUpdatesConnected}
            selectedBranchId={selectedBranchId}
            hasSideConversation={hasSideConversation}
            openSideConversation={openSideConversation}
            onCloseSideConversation={side.close}
            sideConversationBusy={side.busy}
          />
          <SessionComposer
            sessionConnectionStatus={sessionConnectionStatus}
            pendingInputRequest={pendingInputRequest}
            actualSessionId={actualSessionId}
            sessionId={sessionId}
            projectId={projectId}
            isAskUserQuestion={isAskUserQuestion}
            isPersistedInputRequest={isPersistedInputRequest}
            hasSideConversation={hasSideConversation}
            sideVisible={sideVisible}
            openSideConversation={openSideConversation}
            approvalAgentName={approvalAgentName}
            provider={effectiveProvider}
            approvalCollapsed={approvalCollapsed}
            setApprovalCollapsed={setApprovalCollapsed}
            permissionMode={permissionMode}
            setPermissionMode={setPermissionMode}
            holdModeEnabled={holdModeEnabled}
            isHeld={isHeld}
            setHold={setHold}
            supportsPermissionMode={supportsPermissionMode}
            permissionModes={permissionModes}
            supportsThinkingToggle={supportsThinkingToggle}
            contextUsage={session?.contextUsage}
            status={status}
            processState={processState}
            onAbort={abortTurn}
            turnHealth={turnHealth}
            retryActionLink={retryActionLink}
            isRestoringEdit={isRestoringEdit}
            onCancelEdit={handleCancelEdit}
            historyRewritePending={historyRewritePending}
            onSend={sendMessage}
            onQueue={queueMessage}
            editRewindActive={Boolean(editRewind)}
            attachments={attachments}
            onAttach={uploads.attach}
            onAttachExisting={uploads.attachExisting}
            onRemoveAttachment={(id) => uploads.remove([id])}
            onRestoreAttachment={uploads.restoreFile}
            attachmentOrder={uploads.orderRef.current}
            uploadProgress={uploads.uploadProgress}
            commandButtons={commandButtons}
            onCommandMenuOpen={refreshCommandListing}
            onCustomCommand={handleCustomCommand}
            modelPicker={modelPicker}
            onDraftControlsReady={handleDraftControlsReady}
            onQuestionSubmit={handleQuestionSubmit}
            onDeny={handleDeny}
            onApprove={handleApprove}
            onApproveAcceptEdits={handleApproveAcceptEdits}
            onApproveForSession={handleApproveForSession}
            onApproveStrictAutoReview={handleApproveStrictAutoReview}
            onApproveAlways={handleApproveAlways}
            onDenyWithFeedback={handleDenyWithFeedback}
          />
        </div>
        {openFileTabs.map((path) => (
          <div
            key={path}
            className={`file-panel${activeWorkbenchTab === path ? " is-active" : ""}`}
          >
            <FileViewer
              fileRef={{ path, projectId }}
              onClose={() => closeFileTab(path)}
            />
          </div>
        ))}
      </div>
      {!embedded && (
        <SideConversationPanel
          side={side}
          projectId={projectId}
          projectPath={project?.path ?? null}
          sessionId={actualSessionId}
          provider={effectiveProvider}
          visible={sideVisible}
          mobile={!isWideScreen}
          parentStatus={t(
            pendingInputRequest
              ? "sideChatMainWaiting"
              : processState === "in-turn"
                ? "sideChatMainRunning"
                : "sideChatMainIdle",
          )}
          onClose={() => setSideVisible(false)}
          onBringBack={(text) => {
            if (editRewind) {
              showToast(t("sideChatHistoricalEdit"), "error");
              return;
            }
            const existing = draftControlsRef.current?.getText?.() ?? "";
            draftControlsRef.current?.setText(
              [existing, t("sideChatHandoff", { content: text })]
                .filter(Boolean)
                .join("\n\n"),
            );
            setSideVisible(false);
          }}
        />
      )}
      {!embedded &&
        (isWideScreen ? (
          isInspectorExpanded && !sideVisible ? (
            <SessionInspector
              branchId={selectedBranchId}
              presentation="sidebar"
              onClose={() => setInspectorExpanded(false)}
              messages={inspectorMessages}
              userQuestions={
                displayPage ? displayQuestions : session?.userQuestions
              }
              questionCoverage={
                displayPage ? displayQuestionCoverage : "complete"
              }
              hasLegacyDetails={
                !displayPage || legacyInspectorMessages !== null
              }
              legacyDetailsLoading={legacyInspectorLoading}
              legacyDetailsError={legacyInspectorError}
              onLoadLegacyDetails={
                legacyInspectorError
                  ? () => loadLegacyInspectorHistory(true)
                  : undefined
              }
              markdownAugments={markdownAugments}
              activeToolApproval={activeToolApproval}
              projectId={projectId}
              sessionId={actualSessionId}
              sessionTitle={displayTitle}
              provider={effectiveProvider}
              model={session?.model ?? navState?.initialModel}
              reasoningEffort={
                session?.reasoningEffort ?? navState?.initialReasoningEffort
              }
              serviceTier={session?.serviceTier ?? navState?.initialServiceTier}
              basePath={basePath}
              status={status}
              processState={processState}
              sessionMenuProps={sessionMenuProps}
              onSelectMessage={handleSelectMessage}
              onOpenFile={openOrFocusFileTab}
            />
          ) : null
        ) : (
          <SessionInspector
            branchId={selectedBranchId}
            presentation="drawer"
            isOpen={isInspectorDrawerOpen && !sideVisible}
            onClose={() => setInspectorDrawerOpen(false)}
            messages={inspectorMessages}
            userQuestions={
              displayPage ? displayQuestions : session?.userQuestions
            }
            questionCoverage={
              displayPage ? displayQuestionCoverage : "complete"
            }
            hasLegacyDetails={!displayPage || legacyInspectorMessages !== null}
            legacyDetailsLoading={legacyInspectorLoading}
            legacyDetailsError={legacyInspectorError}
            onLoadLegacyDetails={
              legacyInspectorError
                ? () => loadLegacyInspectorHistory(true)
                : undefined
            }
            markdownAugments={markdownAugments}
            activeToolApproval={activeToolApproval}
            projectId={projectId}
            sessionId={actualSessionId}
            sessionTitle={displayTitle}
            provider={effectiveProvider}
            model={session?.model ?? navState?.initialModel}
            reasoningEffort={
              session?.reasoningEffort ?? navState?.initialReasoningEffort
            }
            serviceTier={session?.serviceTier ?? navState?.initialServiceTier}
            basePath={basePath}
            status={status}
            processState={processState}
            sessionMenuProps={sessionMenuProps}
            onSelectMessage={handleSelectMessage}
            onOpenFile={openOrFocusFileTab}
          />
        ))}
    </div>
  );
  return (
    <SubagentDetailProvider
      key={`${projectId}:${actualSessionId}`}
      projectId={projectId}
      projectPath={project?.path ?? null}
      sessionId={actualSessionId}
    >
      <SwarmBoardProvider projectId={projectId} sessionId={actualSessionId}>
        {content}
      </SwarmBoardProvider>
    </SubagentDetailProvider>
  );
}

function TabFileIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 3v5h5" />
      <path d="M6 3h8l5 5v13H6z" />
    </svg>
  );
}
