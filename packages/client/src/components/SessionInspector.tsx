import type {
  AgySwarmSnapshotResponse,
  MarkdownAugment,
  SessionFileActivity,
  SessionFileActivityKind,
  SessionFileCoverageReason,
  SessionQuestion,
} from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { useSubagentDetail } from "../contexts/SubagentDetailContext";
import { useOptionalSwarmBoard } from "../contexts/SwarmBoardContext";
import { useOptionalToastContext } from "../contexts/ToastContext";
import { useDocumentVisibility } from "../hooks/useDocumentVisibility";
import { useGitStatus } from "../hooks/useGitStatus";
import { useSessionFileIndex } from "../hooks/useSessionFileIndex";
import { useI18n } from "../i18n";
import { writeClipboardText } from "../lib/clipboard";
import {
  type CodexAgentStatus,
  codexAgentStatusLabel,
  normalizeCodexAgentStatus,
} from "../lib/codexAgentStatus";
import { formatSmartTime } from "../lib/datetime";
import {
  type ActiveToolApproval,
  isNativeGoalStateItem,
  isNativePlanProgressItem,
  isPlanProgressItem,
  preprocessMessages,
} from "../lib/preprocessMessages";
import type {
  ContentBlock,
  Message,
  ProviderName,
  SessionStatus,
} from "../types";
import type {
  CodexNativeItem,
  RenderItem,
  ToolCallItem,
} from "../types/renderItems";
import { FilePreviewPanel } from "./FilePreviewPanel";
import { ProviderBadge } from "./ProviderBadge";
import { RepoTree } from "./RepoTree";
import { SessionFileDiffPanel } from "./SessionFileDiffPanel";
import {
  SessionMenu,
  type SessionMenuProps,
  copySessionInfo,
} from "./SessionMenu";
import { SessionSavedFilePanel } from "./SessionSavedFilePanel";
import { CodexNativeGoalBlock } from "./blocks/codex/CodexNativeGoalBlock";
import {
  type ChecklistItem,
  normalizeChecklistStatus,
} from "./renderers/tools/Checklist";

type InspectorPresentation = "sidebar" | "drawer";
type InspectorTab = "questions" | "files" | "checks" | "git";
type FileActivityKind = SessionFileActivityKind;
type CheckStatus = "passed" | "failed" | "running" | "pending";
type CodexMessagePhase = "commentary" | "final_answer";
type TFunction = ReturnType<typeof useI18n>["t"];

const COVERAGE_REASON_KEYS: Record<
  SessionFileCoverageReason,
  Parameters<TFunction>[0]
> = {
  "byte-budget": "sessionSavedCoverageBudget",
  "too-large": "sessionSavedCoverageFileSize",
  "entry-limit": "sessionSavedCoverageEntries",
  "file-unavailable": "sessionSavedCoverageUnavailable",
  "execution-partial": "sessionSavedCoverageExecution",
  "workspace-mismatch": "sessionSavedCoverageWorkspace",
};

type InspectorSessionMenuProps = Omit<
  SessionMenuProps,
  "useFixedPositioning" | "useEllipsisIcon" | "className" | "triggerLabel"
>;

interface SessionInspectorProps {
  presentation: InspectorPresentation;
  isOpen?: boolean;
  onClose?: () => void;
  messages: Message[];
  userQuestions?: SessionQuestion[];
  questionCoverage?: "complete" | "partial" | "unavailable";
  hasLegacyDetails?: boolean;
  legacyDetailsLoading?: boolean;
  legacyDetailsError?: boolean;
  onLoadLegacyDetails?: () => void | Promise<void>;
  onOpenFile?: (path: string) => void;
  markdownAugments?: Record<string, MarkdownAugment>;
  activeToolApproval?: ActiveToolApproval;
  projectId: string;
  sessionId: string;
  sessionTitle?: string | null;
  branchId?: string;
  provider?: ProviderName;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  basePath?: string;
  status: SessionStatus;
  processState?: string;
  sessionMenuProps?: InspectorSessionMenuProps;
  onSelectMessage: (messageId: string) => void;
}

interface QuestionItem {
  id: string;
  text: string;
  timestamp?: string;
  clientUserMessageId?: string;
  codexCorrelationKey?: string;
}

interface CheckItem {
  id: string;
  command: string;
  label: string;
  status: CheckStatus;
  messageId: string;
  timestamp?: string;
  lastIndex: number;
}

interface PlanProgress {
  title: string;
  completed: number;
  total: number;
  items: ChecklistItem[];
  note?: string;
}

interface CodexGoalState {
  objective: string;
  status: string | undefined;
  tokenBudget: number | null | undefined;
  tokensUsed: number | undefined;
  timeUsedSeconds: number | undefined;
}

/** A provider-native subagent session spawned from this session's task tool. */
interface SubagentItem {
  /** Child session id (target of the navigation link). */
  sessionId: string;
  description: string;
  agent?: string;
  status: CodexAgentStatus | "started";
}

interface CodexChannelSummary {
  phase: CodexMessagePhase;
  count: number;
}

const BASE_TAB_KEYS: InspectorTab[] = ["questions", "files", "checks", "git"];

const MUTATING_FILE_TOOLS = new Set([
  "Edit",
  "MultiEdit",
  "NotebookEdit",
  "Write",
  "apply_patch",
  "applyPatch",
]);
const READ_FILE_TOOLS = new Set(["Read"]);
const SEARCH_FILE_TOOLS = new Set(["Glob", "Grep"]);
const CHECK_COMMAND_RE =
  /\b((pnpm|npm|yarn|bun)\s+(--filter\s+\S+\s+)?(run\s+)?(lint|typecheck|test(?::e2e)?|build)\b|tsc\b|vitest\b|playwright\s+test\b|biome\s+check\b)/i;

export function SessionInspector({
  presentation,
  isOpen = true,
  onClose,
  messages,
  userQuestions,
  questionCoverage = "complete",
  hasLegacyDetails = true,
  legacyDetailsLoading = false,
  legacyDetailsError = false,
  onLoadLegacyDetails,
  onOpenFile,
  markdownAugments,
  activeToolApproval,
  projectId,
  sessionId,
  sessionTitle,
  branchId,
  provider,
  model,
  reasoningEffort,
  serviceTier,
  basePath = "",
  status,
  processState,
  sessionMenuProps,
  onSelectMessage,
}: SessionInspectorProps) {
  const { t, locale } = useI18n();
  const toast = useOptionalToastContext();
  const subagentDetail = useSubagentDetail();
  const [activeTab, setActiveTab] = useState<InspectorTab>("questions");
  const [copiedSessionId, setCopiedSessionId] = useState(false);
  const [copiedSessionInfo, setCopiedSessionInfo] = useState(false);
  const pageVisible = useDocumentVisibility();
  const isVisible = isOpen && pageVisible;
  const {
    gitStatus,
    loading: gitLoading,
    error: gitError,
  } = useGitStatus(isVisible && activeTab === "git" ? projectId : undefined);
  const isCodexProvider = provider === "codex" || provider === "codex-oss";

  const renderItems = useMemo(
    () =>
      isVisible
        ? preprocessMessages(messages, {
            markdown: markdownAugments,
            activeToolApproval,
          })
        : [],
    [isVisible, activeToolApproval, markdownAugments, messages],
  );

  const messageQuestions = useMemo(
    () => (isVisible ? buildQuestionItems(renderItems) : []),
    [isVisible, renderItems],
  );
  const questions = useMemo(
    () =>
      isVisible ? mergeQuestionItems(userQuestions, messageQuestions) : [],
    [isVisible, messageQuestions, userQuestions],
  );
  const checks = useMemo(
    () =>
      isVisible && activeTab === "checks" ? buildCheckItems(renderItems) : [],
    [isVisible, activeTab, renderItems],
  );
  const swarmSnapshot = useOptionalSwarmBoard()?.snapshot;
  const subagents = useMemo(
    () =>
      isVisible
        ? buildSubagentItems(renderItems, swarmSnapshot).filter(
            (agent) => agent.sessionId !== sessionId,
          )
        : [],
    [isVisible, renderItems, sessionId, swarmSnapshot],
  );
  const planProgress = useMemo(
    () => (isVisible ? buildPlanProgress(renderItems, t) : null),
    [isVisible, renderItems, t],
  );
  const currentCodexGoal = useMemo(
    () =>
      isVisible && isCodexProvider ? buildCurrentCodexGoal(renderItems) : null,
    [isVisible, isCodexProvider, renderItems],
  );
  const codexChannelSummaries = useMemo(
    () =>
      isVisible && isCodexProvider ? buildCodexChannelSummaries(messages) : [],
    [isVisible, isCodexProvider, messages],
  );
  const legacyDetailsDeferred = !hasLegacyDetails && processState === "in-turn";

  // Server-derived index covers the whole session, including files touched by
  // turns the client never paged in and writes performed via shell commands.
  const {
    index: fileIndex,
    loading: fileIndexLoading,
    error: fileIndexError,
  } = useSessionFileIndex(projectId, sessionId, {
    enabled: isVisible && activeTab === "files",
    branchId,
    revision: `${messages.length}:${status.owner}:${processState ?? ""}`,
  });
  const snapshotProvider = provider === "codex" || provider === "pi";
  const fileActivitiesFallback = useMemo(
    () =>
      isVisible && activeTab === "files" && !snapshotProvider && !fileIndex
        ? buildFileActivities(renderItems)
        : [],
    [isVisible, activeTab, snapshotProvider, fileIndex, renderItems],
  );
  const fileActivities =
    fileIndex?.files ?? (snapshotProvider ? [] : fileActivitiesFallback);
  const fileIndexPending =
    !fileIndex && fileIndexLoading && fileActivities.length === 0;

  useEffect(() => {
    if (
      !isVisible ||
      hasLegacyDetails ||
      legacyDetailsDeferred ||
      legacyDetailsLoading ||
      legacyDetailsError
    ) {
      return;
    }
    void onLoadLegacyDetails?.();
  }, [
    hasLegacyDetails,
    isVisible,
    legacyDetailsDeferred,
    legacyDetailsError,
    legacyDetailsLoading,
    onLoadLegacyDetails,
  ]);

  const handleSelect = (messageId: string) => {
    onSelectMessage(messageId);
    if (presentation === "drawer") {
      onClose?.();
    }
  };

  useEffect(() => {
    if (!copiedSessionId) return;
    const timeout = window.setTimeout(() => setCopiedSessionId(false), 1500);
    return () => window.clearTimeout(timeout);
  }, [copiedSessionId]);

  useEffect(() => {
    if (!copiedSessionInfo) return;
    const timeout = window.setTimeout(() => setCopiedSessionInfo(false), 1500);
    return () => window.clearTimeout(timeout);
  }, [copiedSessionInfo]);

  const handleCopySessionId = async () => {
    try {
      await writeClipboardText(sessionId);
      setCopiedSessionId(true);
    } catch (error) {
      console.error("Failed to copy session ID:", error);
    }
  };

  const handleCopySessionInfo = async () => {
    try {
      await copySessionInfo({
        sessionId,
        projectId,
        title: sessionTitle ?? sessionMenuProps?.title,
        provider: provider ?? sessionMenuProps?.provider,
      });
      setCopiedSessionInfo(true);
      toast?.showToast(t("sessionMenuInfoCopied"), "success");
    } catch (error) {
      console.error("Failed to copy session info:", error);
      toast?.showToast(t("sessionMenuInfoCopyFailed"), "error");
    }
  };

  const inspectorMenuProps: InspectorSessionMenuProps | undefined =
    sessionMenuProps
      ? {
          ...sessionMenuProps,
          onRename: () => {
            if (presentation === "drawer") {
              onClose?.();
            }
            sessionMenuProps.onRename();
          },
          onGoal: sessionMenuProps.onGoal
            ? () => {
                if (presentation === "drawer") {
                  onClose?.();
                }
                sessionMenuProps.onGoal?.();
              }
            : undefined,
        }
      : undefined;

  if (presentation === "drawer" && !isOpen) return null;

  const body = (
    <>
      <div className="session-inspector-header">
        <div>
          <h2 className="session-inspector-title">
            {t("sessionInspectorTitle")}
          </h2>
          <div className="session-inspector-subtitle">
            {questions.length} {t("sessionInspectorQuestions").toLowerCase()}
            {questionCoverage !== "complete"
              ? ` · ${t(
                  questionCoverage === "partial"
                    ? "sessionInspectorQuestionsPartial"
                    : "sessionInspectorQuestionsUnavailable",
                )}`
              : ""}
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            className="session-inspector-close"
            onClick={onClose}
            title={
              presentation === "sidebar"
                ? t("sessionInspectorCollapse")
                : t("sessionInspectorClose")
            }
            aria-label={
              presentation === "sidebar"
                ? t("sessionInspectorCollapse")
                : t("sessionInspectorClose")
            }
            aria-controls="session-inspector-panel"
            aria-expanded="true"
          >
            {presentation === "sidebar" ? (
              <CollapseRightPanelIcon />
            ) : (
              <CloseIcon />
            )}
          </button>
        )}
      </div>

      <div className="session-inspector-status-card">
        <div className="session-inspector-status-top">
          <span className="session-inspector-muted">
            {t("sessionInspectorStatus")}
          </span>
          <span className="session-inspector-pill">
            {getStatusLabel(t, status, processState)}
          </span>
        </div>
        {provider && (
          <div className="session-inspector-provider-row">
            <ProviderBadge
              provider={provider}
              model={model}
              reasoningEffort={reasoningEffort}
              serviceTier={serviceTier}
            />
          </div>
        )}
        {codexChannelSummaries.length > 0 && (
          <div
            className="session-inspector-channel-summary"
            aria-label={t("sessionInspectorChannels")}
          >
            {codexChannelSummaries.map((item) => (
              <span
                key={item.phase}
                className="session-inspector-channel-summary-item"
              >
                <span
                  className={`session-inspector-channel-dot phase-${item.phase}`}
                  aria-hidden="true"
                />
                <span>{getCodexChannelLabel(t, item.phase)}</span>
                <span className="session-inspector-row-meta">
                  {t("sessionInspectorChannelMessageCount", {
                    count: item.count,
                  })}
                </span>
              </span>
            ))}
          </div>
        )}
        <div className="session-inspector-session-id">
          <span className="session-inspector-session-id-label">
            {t("sessionInspectorSessionId")}
          </span>
          <code
            className="session-inspector-session-id-value"
            title={sessionId}
          >
            {sessionId}
          </code>
          <button
            type="button"
            className={`session-inspector-copy-id${copiedSessionId ? " is-copied" : ""}`}
            onClick={handleCopySessionId}
            title={
              copiedSessionId
                ? t("sessionInspectorSessionIdCopied")
                : t("sessionInspectorCopySessionId")
            }
            aria-label={
              copiedSessionId
                ? t("sessionInspectorSessionIdCopied")
                : t("sessionInspectorCopySessionId")
            }
          >
            {copiedSessionId ? <CopiedIcon /> : <CopyIcon />}
          </button>
        </div>
        <div
          className="session-inspector-actions"
          role="group"
          aria-label={t("sessionInspectorActions")}
        >
          <button
            type="button"
            className={`session-inspector-action-btn${copiedSessionInfo ? " is-copied" : ""}`}
            onClick={handleCopySessionInfo}
            title={t("sessionMenuCopyInfo")}
          >
            {copiedSessionInfo ? <CopiedIcon /> : <CopyIcon />}
            <span>
              {copiedSessionInfo
                ? t("sessionInspectorSessionIdCopied")
                : t("sessionMenuCopyInfo")}
            </span>
          </button>
          {inspectorMenuProps && (
            <SessionMenu
              {...inspectorMenuProps}
              useFixedPositioning
              useEllipsisIcon
              triggerLabel={t("sessionInspectorMoreActions")}
              className="session-inspector-menu"
            />
          )}
        </div>
        {!hasLegacyDetails &&
          !legacyDetailsDeferred &&
          legacyDetailsError &&
          onLoadLegacyDetails && (
            <button
              type="button"
              className="session-inspector-section-link"
              onClick={() => void onLoadLegacyDetails()}
              disabled={legacyDetailsLoading}
            >
              {t("sessionInspectorRetryDetails")}
            </button>
          )}
      </div>

      {currentCodexGoal && (
        <div className="session-inspector-goal-card">
          <CodexNativeGoalBlock {...currentCodexGoal} />
        </div>
      )}

      {planProgress && <InspectorPlanProgress progress={planProgress} t={t} />}

      {presentation === "sidebar" && onOpenFile && (
        <details className="session-inspector-repo" open>
          <summary>{t("inspectorRepo")}</summary>
          <RepoTree projectId={projectId} onOpenFile={onOpenFile} />
        </details>
      )}

      <div className="session-inspector-tabs" role="tablist">
        {BASE_TAB_KEYS.map((tab) => (
          <button
            key={tab}
            type="button"
            className={`session-inspector-tab ${activeTab === tab ? "active" : ""}`}
            onClick={() => setActiveTab(tab)}
            role="tab"
            aria-selected={activeTab === tab}
          >
            {getTabLabel(t, tab)}
          </button>
        ))}
      </div>

      <div className="session-inspector-content">
        {subagents.length > 0 && (
          <InspectorSection
            title={t("sessionInspectorSubagents")}
            count={subagents.length}
          >
            <ul className="session-inspector-list">
              {subagents.map((subagent) => (
                <li key={subagent.sessionId}>
                  <button
                    type="button"
                    className="session-inspector-row session-inspector-subagent"
                    disabled={!subagentDetail}
                    onClick={() => {
                      subagentDetail?.openAgent({
                        agentId: subagent.sessionId,
                        parentSessionId: sessionId,
                        name: subagent.description,
                      });
                      if (presentation === "drawer") onClose?.();
                    }}
                    title={subagent.description || subagent.sessionId}
                  >
                    <span
                      className={`session-inspector-check-dot status-${getSubagentDotStatus(subagentDetail?.statuses[subagent.sessionId] ? normalizeCodexAgentStatus(subagentDetail.statuses[subagent.sessionId]).status : subagent.status)}`}
                      aria-hidden="true"
                    />
                    <span className="session-inspector-row-main">
                      <span className="session-inspector-row-title">
                        {subagent.description || subagent.sessionId}
                      </span>
                      <span className="session-inspector-row-meta">
                        {subagent.agent ? `${subagent.agent} · ` : ""}
                        {getSubagentStatusLabel(
                          t,
                          subagentDetail?.statuses[subagent.sessionId]
                            ? normalizeCodexAgentStatus(
                                subagentDetail.statuses[subagent.sessionId],
                              ).status
                            : subagent.status,
                        )}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </InspectorSection>
        )}

        {activeTab === "questions" ? (
          <InspectorSection
            title={t("sessionInspectorQuestions")}
            count={questions.length}
          >
            {questions.length > 0 ? (
              <ol className="session-inspector-list">
                {questions.map((question, index) => (
                  <li key={question.id}>
                    <button
                      type="button"
                      className="session-inspector-row session-inspector-question"
                      onClick={() => handleSelect(question.id)}
                      title={question.text}
                    >
                      <span className="session-inspector-index">
                        {index + 1}
                      </span>
                      <span className="session-inspector-row-main">
                        <span className="session-inspector-row-title">
                          {question.text}
                        </span>
                        {question.timestamp && (
                          <span className="session-inspector-row-meta">
                            {formatSmartTime(question.timestamp, locale)}
                          </span>
                        )}
                      </span>
                    </button>
                  </li>
                ))}
              </ol>
            ) : (
              <EmptyState text={t("sessionInspectorNoQuestions")} />
            )}
          </InspectorSection>
        ) : null}

        {activeTab === "files" ? (
          <InspectorSection
            title={t("sessionInspectorFiles")}
            count={fileActivities.length}
          >
            {fileIndex?.source === "operation" ? (
              <EmptyState text={t("sessionOperationCoverage")} />
            ) : null}
            {fileIndex?.source === "snapshot" ? (
              <EmptyState text={t("sessionOperationLegacy")} />
            ) : null}
            {fileIndex?.unavailableOperations ? (
              <EmptyState
                text={t("sessionOperationUnknown", {
                  count: fileIndex.unavailableOperations,
                })}
              />
            ) : null}
            {fileIndex?.coverageIncomplete ? (
              <EmptyState
                text={[
                  t("sessionSavedPartial"),
                  ...Array.from(
                    new Set(fileIndex.coverageReasons ?? []),
                  ).flatMap((reason) =>
                    COVERAGE_REASON_KEYS[reason]
                      ? [t(COVERAGE_REASON_KEYS[reason])]
                      : [],
                  ),
                ].join(" ")}
              />
            ) : null}
            {snapshotProvider && fileIndexError ? (
              <EmptyState text={t("sessionSavedUnavailable")} />
            ) : null}
            {!snapshotProvider &&
            !fileIndex &&
            !hasLegacyDetails &&
            (legacyDetailsLoading || legacyDetailsDeferred) ? (
              <EmptyState
                text={t(
                  legacyDetailsDeferred
                    ? "sessionInspectorDetailsDeferred"
                    : "sessionInspectorLoadingDetails",
                )}
              />
            ) : fileActivities.length > 0 ? (
              <InspectorFilesTab
                key={`${sessionId}:${branchId ?? ""}`}
                branchId={branchId}
                activities={fileActivities}
                projectId={projectId}
                sessionId={sessionId}
                truncated={fileIndex?.truncated === true}
                onSelectMessage={handleSelect}
                t={t}
              />
            ) : fileIndexPending ? (
              <EmptyState text={t("sessionInspectorLoadingDetails")} />
            ) : (
              <EmptyState
                text={t(
                  fileIndex?.source === "operation"
                    ? "sessionOperationNoFiles"
                    : snapshotProvider
                      ? "sessionSavedNoFiles"
                      : "sessionInspectorNoFiles",
                )}
              />
            )}
          </InspectorSection>
        ) : null}

        {activeTab === "checks" ? (
          <InspectorSection
            title={t("sessionInspectorChecks")}
            count={checks.length}
          >
            {(legacyDetailsLoading || legacyDetailsDeferred) &&
            !hasLegacyDetails ? (
              <EmptyState
                text={t(
                  legacyDetailsDeferred
                    ? "sessionInspectorDetailsDeferred"
                    : "sessionInspectorLoadingDetails",
                )}
              />
            ) : checks.length > 0 ? (
              <ul className="session-inspector-list">
                {checks.slice(0, 8).map((check) => (
                  <li key={check.id}>
                    <button
                      type="button"
                      className="session-inspector-row"
                      onClick={() => handleSelect(check.messageId)}
                      title={check.command}
                    >
                      <span
                        className={`session-inspector-check-dot status-${check.status}`}
                      />
                      <span className="session-inspector-row-main">
                        <span className="session-inspector-row-title">
                          {check.label}
                        </span>
                        <span className="session-inspector-row-meta">
                          {getCheckStatusLabel(t, check.status)}
                          {check.timestamp
                            ? ` - ${formatSmartTime(check.timestamp, locale)}`
                            : ""}
                        </span>
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            ) : (
              <EmptyState text={t("sessionInspectorNoChecks")} />
            )}
          </InspectorSection>
        ) : null}

        {activeTab === "git" ? (
          <InspectorSection
            title={t("sessionInspectorGit")}
            count={gitStatus?.files.length}
            action={
              <Link
                className="session-inspector-section-link"
                to={`${basePath}/settings/source-control?projectId=${encodeURIComponent(projectId)}`}
              >
                {t("gitStatusTitle")}
              </Link>
            }
          >
            {gitLoading ? (
              <EmptyState text={t("sessionInspectorGitLoading")} />
            ) : gitError ? (
              <EmptyState text={t("sessionInspectorGitUnavailable")} />
            ) : gitStatus && !gitStatus.isGitRepo ? (
              <EmptyState text={t("sessionInspectorGitNotRepo")} />
            ) : gitStatus ? (
              <div className="session-inspector-git">
                <div className="session-inspector-git-branch">
                  <span className="session-inspector-git-branch-main">
                    <span className="session-inspector-git-scope">
                      {t("sessionInspectorGitCurrentProject")}
                    </span>
                    <code title={gitStatus.branch ?? "HEAD"}>
                      {gitStatus.branch ?? "HEAD"}
                    </code>
                  </span>
                  {(gitStatus.ahead > 0 || gitStatus.behind > 0) && (
                    <span className="session-inspector-row-meta">
                      {gitStatus.ahead > 0 ? `+${gitStatus.ahead}` : ""}
                      {gitStatus.behind > 0 ? ` -${gitStatus.behind}` : ""}
                    </span>
                  )}
                </div>
                {gitStatus.isClean ? (
                  <EmptyState text={t("sessionInspectorGitClean")} />
                ) : (
                  <ul className="session-inspector-list">
                    {gitStatus.files.slice(0, 8).map((file) => (
                      <li key={`${file.path}-${file.staged}`}>
                        <Link
                          className="session-inspector-row"
                          to={`${basePath}/settings/source-control?projectId=${encodeURIComponent(projectId)}`}
                          title={file.path}
                        >
                          <span className="session-inspector-git-status">
                            {file.status}
                          </span>
                          <span className="session-inspector-row-main">
                            <span className="session-inspector-row-title">
                              {shortPath(file.path)}
                            </span>
                            <span className="session-inspector-row-meta">
                              {file.staged ? "staged" : "working"}
                              {formatLineDelta(file)}
                            </span>
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : null}
          </InspectorSection>
        ) : null}
      </div>
    </>
  );

  if (presentation === "drawer") {
    return (
      <div
        className="session-inspector-overlay"
        role="presentation"
        onClick={onClose}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            onClose?.();
          }
        }}
      >
        <aside
          id="session-inspector-panel"
          className="session-inspector session-inspector--drawer"
          aria-label={t("sessionInspectorTitle")}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {body}
        </aside>
      </div>
    );
  }

  return (
    <aside
      id="session-inspector-panel"
      className="session-inspector session-inspector--sidebar"
      aria-label={t("sessionInspectorTitle")}
    >
      {body}
    </aside>
  );
}

function InspectorSection({
  title,
  count,
  action,
  children,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="session-inspector-section">
      <div className="session-inspector-section-header">
        <h3>
          {title}
          {count !== undefined && (
            <span className="session-inspector-count">{count}</span>
          )}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}

function EmptyState({ text }: { text: string }) {
  return <div className="session-inspector-empty">{text}</div>;
}

const FILE_GROUP_ORDER: FileActivityKind[] = [
  "modified",
  "read",
  "searched",
  "other",
];
const FILE_GROUP_PAGE = 25;

/**
 * Files touched by the session, grouped by what happened to them.
 *
 * Rows open the file itself (the point of the panel); the secondary action
 * jumps back to the message that touched it.
 */
function InspectorFilesTab({
  activities,
  projectId,
  sessionId,
  branchId,
  truncated,
  onSelectMessage,
  t,
}: {
  activities: SessionFileActivity[];
  projectId: string;
  sessionId: string;
  branchId?: string;
  truncated: boolean;
  onSelectMessage: (messageId: string) => void;
  t: TFunction;
}) {
  const [openFile, setOpenFile] = useState<{
    path: string;
    mode: "diff" | "file" | "saved";
  } | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});

  const groups = useMemo(() => {
    const byKind = new Map<FileActivityKind, SessionFileActivity[]>();
    for (const activity of activities) {
      const bucket = byKind.get(activity.kind);
      if (bucket) bucket.push(activity);
      else byKind.set(activity.kind, [activity]);
    }
    return FILE_GROUP_ORDER.flatMap((kind) => {
      const items = byKind.get(kind);
      return items && items.length > 0 ? [{ kind, items }] : [];
    });
  }, [activities]);

  const selectedActivity = activities.find(
    (file) => file.path === openFile?.path,
  );

  return (
    <>
      {groups.map(({ kind, items }) => {
        const isExpanded = expanded[kind] === true;
        const visible = isExpanded ? items : items.slice(0, FILE_GROUP_PAGE);
        return (
          <div className="session-inspector-file-group" key={kind}>
            <div className="session-inspector-file-group-title">
              {getFileKindLabel(t, kind)}
              <span className="session-inspector-file-group-count">
                {items.length}
              </span>
            </div>
            <ul className="session-inspector-list">
              {visible.map((activity) => (
                <li className="session-inspector-file-row" key={activity.path}>
                  <button
                    type="button"
                    className="session-inspector-row"
                    onClick={() =>
                      setOpenFile({
                        path: activity.path,
                        // Only files with a measurable delta have a diff to show.
                        mode: activity.savedVersions?.length
                          ? "saved"
                          : hasDelta(activity)
                            ? "diff"
                            : "file",
                      })
                    }
                    disabled={activity.outsideProject}
                    title={activity.path}
                  >
                    <span
                      className={`session-inspector-file-dot kind-${activity.kind}`}
                    />
                    <span className="session-inspector-row-main">
                      <span className="session-inspector-row-title">
                        {shortPath(activity.path)}
                      </span>
                      <span className="session-inspector-row-meta">
                        {activity.source === "operation"
                          ? t("sessionOperationTotals")
                          : activity.source === "snapshot"
                            ? t("sessionSavedObserved")
                            : activity.tools.slice(0, 3).join(", ")}
                        {activity.unknownOperations
                          ? ` · ${t("sessionOperationUnknown", { count: activity.unknownOperations })}`
                          : ""}
                        {activity.count > 1 ? ` - ${activity.count}` : ""}
                        {activity.confidence === "low"
                          ? ` - ${t("sessionInspectorFileMaybe")}`
                          : ""}
                      </span>
                    </span>
                    {activity.additions !== undefined ||
                    activity.deletions !== undefined ||
                    activity.unknownOperations ? (
                      <span
                        className="session-inspector-file-delta"
                        title={
                          activity.source === "operation"
                            ? t("sessionOperationTotals")
                            : activity.source === "snapshot"
                              ? t("sessionSavedLineCounts")
                              : undefined
                        }
                      >
                        {activity.additions !== undefined ? (
                          <span className="git-lines-added">
                            +{activity.additions}
                          </span>
                        ) : null}
                        {activity.deletions !== undefined ? (
                          <span className="git-lines-deleted">
                            -{activity.deletions}
                          </span>
                        ) : null}
                        {activity.unknownOperations ? (
                          <span>
                            {t(
                              activity.knownOperations
                                ? "sessionOperationPartialStats"
                                : "sessionOperationUnknownStats",
                            )}
                          </span>
                        ) : null}
                      </span>
                    ) : null}
                  </button>
                  <button
                    type="button"
                    className="session-inspector-file-jump"
                    onClick={() => onSelectMessage(activity.messageId)}
                    title={t("sessionInspectorJumpToMessage")}
                    aria-label={t("sessionInspectorJumpToMessage")}
                  >
                    <JumpToMessageIcon />
                  </button>
                </li>
              ))}
            </ul>
            {items.length > visible.length ? (
              <button
                type="button"
                className="session-inspector-file-more"
                onClick={() =>
                  setExpanded((prev) => ({ ...prev, [kind]: true }))
                }
              >
                {t("sessionInspectorShowAll")} ({items.length})
              </button>
            ) : null}
          </div>
        );
      })}
      {truncated ? (
        <div className="session-inspector-file-truncated">
          {t("sessionInspectorFilesTruncated")}
        </div>
      ) : null}
      {openFile?.mode === "saved" && selectedActivity ? (
        <SessionSavedFilePanel
          projectId={projectId}
          sessionId={sessionId}
          branchId={branchId}
          file={selectedActivity}
          onClose={() => setOpenFile(null)}
          onOpenCurrent={() =>
            setOpenFile({ path: openFile.path, mode: "file" })
          }
        />
      ) : openFile?.mode === "diff" ? (
        <SessionFileDiffPanel
          projectId={projectId}
          sessionId={sessionId}
          branchId={branchId}
          filePath={openFile.path}
          onClose={() => setOpenFile(null)}
          onOpenFile={() => setOpenFile({ path: openFile.path, mode: "file" })}
        />
      ) : openFile?.mode === "file" ? (
        <FilePreviewPanel
          fileRef={{ path: openFile.path, projectId }}
          onClose={() => setOpenFile(null)}
        />
      ) : null}
    </>
  );
}

function hasDelta(activity: SessionFileActivity): boolean {
  return (activity.additions ?? 0) > 0 || (activity.deletions ?? 0) > 0;
}

function JumpToMessageIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M14 3v4a3 3 0 0 1-3 3H3" />
      <path d="m6 7-3 3 3 3" />
    </svg>
  );
}

function InspectorPlanProgress({
  progress,
  t,
}: {
  progress: PlanProgress;
  t: TFunction;
}) {
  return (
    <section className="session-inspector-plan-card">
      <div className="session-inspector-plan-header">
        <h3>{progress.title}</h3>
        <span className="session-inspector-plan-progress">
          {t("sessionInspectorPlanProgress", {
            completed: progress.completed,
            total: progress.total,
          })}
        </span>
      </div>
      {progress.note && (
        <div className="session-inspector-plan-note">{progress.note}</div>
      )}
      <div className="session-inspector-plan-items">
        {progress.items.map((item, index) => (
          <div
            key={`${item.label}-${index}`}
            className={`session-inspector-plan-item ${getPlanStatusClassName(item.status)}`}
          >
            <span
              className="session-inspector-plan-marker"
              aria-hidden="true"
            />
            <span className="session-inspector-plan-label">{item.label}</span>
          </div>
        ))}
      </div>
    </section>
  );
}

function getPlanStatusClassName(status: ChecklistItem["status"]): string {
  return status === "in_progress" ? "in-progress" : status;
}

/**
 * Read the latest canonical thread-goal snapshot. Its objective comes from
 * `thread/goal/updated`, never from the first or latest user prompt.
 */
function buildCurrentCodexGoal(items: RenderItem[]): CodexGoalState | null {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index];
    if (!item || !isNativeGoalStateItem(item)) continue;

    const objective = readNonEmptyString(item.threadItem.objective);
    if (!objective) continue;

    const status = readNonEmptyString(item.threadItem.status);
    const tokenBudget =
      item.threadItem.tokenBudget === null
        ? null
        : readFiniteNumber(item.threadItem.tokenBudget);
    const tokensUsed = readFiniteNumber(item.threadItem.tokensUsed);
    const timeUsedSeconds = readFiniteNumber(item.threadItem.timeUsedSeconds);
    return {
      objective,
      status,
      tokenBudget,
      tokensUsed,
      timeUsedSeconds,
    };
  }

  return null;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function buildPlanProgress(
  items: RenderItem[],
  t: TFunction,
): PlanProgress | null {
  const planItems = items.filter(
    (item) => isPlanProgressItem(item) || isNativePlanProgressItem(item),
  );
  const latest = planItems[planItems.length - 1];
  if (!latest) {
    return null;
  }

  const extracted = isNativePlanProgressItem(latest)
    ? extractNativeTurnPlanProgress(latest)
    : extractPlanProgress(latest);
  if (!extracted || extracted.items.length === 0) {
    return null;
  }

  const completed = extracted.items.filter(
    (item) => item.status === "completed",
  ).length;

  return {
    title: t("sessionInspectorPlan"),
    completed,
    total: extracted.items.length,
    items: extracted.items,
    note: extracted.note,
  };
}

function extractNativeTurnPlanProgress(item: CodexNativeItem): {
  items: ChecklistItem[];
  note?: string;
} {
  const steps = Array.isArray(item.threadItem.steps)
    ? item.threadItem.steps
    : [];
  const items = steps
    .filter(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) &&
        typeof entry.step === "string" &&
        entry.step.trim() !== "",
    )
    .map((entry) => ({
      label: (entry.step as string).trim(),
      status: normalizeChecklistStatus(entry.status),
    }));
  const explanation = item.threadItem.explanation;
  const note =
    typeof explanation === "string" && explanation.trim()
      ? explanation.trim()
      : undefined;

  return { items, note };
}

function extractPlanProgress(
  item: ToolCallItem,
): { items: ChecklistItem[]; note?: string } | null {
  const normalizedToolName = item.toolName
    .trim()
    .toLowerCase()
    .replace(/[_-]/g, "");

  if (normalizedToolName === "updateplan") {
    return extractUpdatePlanProgress(item.toolInput);
  }

  if (normalizedToolName === "todowrite" || normalizedToolName === "todolist") {
    return extractTodoProgress(item);
  }

  return null;
}

function extractUpdatePlanProgress(
  input: unknown,
): { items: ChecklistItem[]; note?: string } | null {
  if (!isRecord(input) || !Array.isArray(input.plan)) {
    return null;
  }

  const items = input.plan
    .filter(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) && typeof entry.step === "string" && entry.step !== "",
    )
    .map((entry) => ({
      label: entry.step as string,
      status: normalizeChecklistStatus(entry.status),
    }));

  const note =
    typeof input.explanation === "string" && input.explanation.trim()
      ? input.explanation.trim()
      : undefined;

  return { items, note };
}

function extractTodoProgress(
  item: ToolCallItem,
): { items: ChecklistItem[] } | null {
  const structured = item.toolResult?.structured;
  const todos =
    isRecord(structured) && Array.isArray(structured.newTodos)
      ? structured.newTodos
      : isRecord(item.toolInput) && Array.isArray(item.toolInput.todos)
        ? item.toolInput.todos
        : null;

  if (!todos) {
    return null;
  }

  const items = todos
    .filter(
      (entry): entry is Record<string, unknown> =>
        isRecord(entry) &&
        ((typeof entry.content === "string" && entry.content !== "") ||
          (typeof entry.title === "string" && entry.title !== "")),
    )
    .map((entry) => ({
      label:
        typeof entry.content === "string"
          ? entry.content
          : (entry.title as string),
      status: normalizeChecklistStatus(entry.status),
    }));

  return { items };
}

function buildQuestionItems(items: RenderItem[]): QuestionItem[] {
  return items
    .filter((item): item is RenderItem & { type: "user_prompt" } => {
      return item.type === "user_prompt";
    })
    .map((item) => ({
      id: item.id,
      text: compactText(contentToText(item.content), 140) || "Untitled",
      timestamp: item.sourceMessages[0]?.timestamp,
      clientUserMessageId: readNonEmptyString(
        item.sourceMessages[0]?.clientUserMessageId,
      ),
      codexCorrelationKey: readNonEmptyString(
        item.sourceMessages[0]?.codexCorrelationKey,
      ),
    }));
}

function mergeQuestionItems(
  serverQuestions: SessionQuestion[] | undefined,
  messageQuestions: QuestionItem[],
): QuestionItem[] {
  const merged: QuestionItem[] = [];
  const seenIds = new Set<string>();
  const seenSemanticKeys = new Set<string>();
  const seenIdentityKeys = new Set<string>();

  const append = (question: QuestionItem) => {
    const text = compactText(question.text, 140) || "Untitled";
    const id = question.id || `${question.timestamp ?? ""}:${text}`;
    const semanticKey = `${question.timestamp ?? ""}\n${text}`;
    const identityKeys = [
      ...(question.clientUserMessageId
        ? [`client:${question.clientUserMessageId}`]
        : []),
      ...(question.codexCorrelationKey
        ? [`correlation:${question.codexCorrelationKey}`]
        : []),
    ];

    if (
      seenIds.has(id) ||
      seenSemanticKeys.has(semanticKey) ||
      identityKeys.some((key) => seenIdentityKeys.has(key))
    ) {
      return;
    }

    seenIds.add(id);
    seenSemanticKeys.add(semanticKey);
    for (const key of identityKeys) seenIdentityKeys.add(key);
    merged.push({
      id,
      text,
      timestamp: question.timestamp,
      ...(question.clientUserMessageId
        ? { clientUserMessageId: question.clientUserMessageId }
        : {}),
      ...(question.codexCorrelationKey
        ? { codexCorrelationKey: question.codexCorrelationKey }
        : {}),
    });
  };

  for (const question of serverQuestions ?? []) {
    append(question);
  }

  for (const question of messageQuestions) {
    append(question);
  }

  return merged;
}

function buildCodexChannelSummaries(
  messages: Message[],
): CodexChannelSummary[] {
  const summaries = new Map<CodexMessagePhase, CodexChannelSummary>();

  for (const message of messages) {
    const phase = getCodexMessagePhase(message.codexMessagePhase);
    if (!phase || message.type !== "assistant" || message.codexAsyncMessage) {
      continue;
    }

    const content =
      (message.message as { content?: string | ContentBlock[] } | undefined)
        ?.content ?? message.content;
    if (content === undefined) {
      continue;
    }

    const text = contentToText(content).replace(/\s+/g, " ").trim();
    if (!text) {
      continue;
    }

    const current = summaries.get(phase);
    summaries.set(phase, {
      phase,
      count: (current?.count ?? 0) + 1,
    });
  }

  return (["commentary", "final_answer"] as const).flatMap((phase) => {
    const summary = summaries.get(phase);
    return summary ? [summary] : [];
  });
}

function getCodexMessagePhase(value: unknown): CodexMessagePhase | null {
  return value === "commentary" || value === "final_answer" ? value : null;
}

function buildFileActivities(items: RenderItem[]): SessionFileActivity[] {
  const grouped = new Map<
    string,
    { activity: SessionFileActivity; lastIndex: number }
  >();

  items.forEach((item, index) => {
    if (item.type !== "tool_call") return;
    const paths = extractToolPaths(item);
    if (paths.length === 0) return;
    const kind = getFileActivityKind(item.toolName);
    const messageId = item.sourceMessages[0]
      ? getInspectorNavigationMessageId(item.sourceMessages[0])
      : item.id;

    for (const path of paths) {
      const existing = grouped.get(path);
      if (existing) {
        existing.activity.count += 1;
        if (!existing.activity.tools.includes(item.toolName)) {
          existing.activity.tools.push(item.toolName);
        }
        if (index >= existing.lastIndex) {
          existing.activity.kind = prioritizeFileKind(
            existing.activity.kind,
            kind,
          );
          existing.activity.messageId = messageId;
          existing.lastIndex = index;
        }
      } else {
        grouped.set(path, {
          lastIndex: index,
          activity: {
            path,
            outsideProject: false,
            kind,
            tools: [item.toolName],
            count: 1,
            source: "tool",
            confidence: "high",
            messageId,
          },
        });
      }
    }
  });

  return [...grouped.values()]
    .sort((a, b) => b.lastIndex - a.lastIndex)
    .map((entry) => entry.activity);
}

function buildCheckItems(items: RenderItem[]): CheckItem[] {
  return items
    .flatMap((item, index) => {
      if (item.type !== "tool_call") return [];
      const command = extractCommand(item.toolInput);
      if (!command || !CHECK_COMMAND_RE.test(command)) return [];
      const messageId = item.sourceMessages[0]
        ? getInspectorNavigationMessageId(item.sourceMessages[0])
        : item.id;
      return [
        {
          id: item.id,
          command,
          label: compactText(command, 80),
          status: getCheckStatus(item),
          messageId,
          timestamp: item.sourceMessages[0]?.timestamp,
          lastIndex: index,
        },
      ];
    })
    .sort((a, b) => b.lastIndex - a.lastIndex);
}

function getMessageIdLike(message: Message): string {
  return message.uuid ?? message.id ?? "";
}

function getInspectorNavigationMessageId(message: Message): string {
  return message.inspectorNavigationMessageId ?? getMessageIdLike(message);
}

/**
 * Collect subagent sessions from the render items.
 *
 * Codex native `subAgentActivity` and `collabAgentToolCall` ThreadItems
 *   (agentThreadId / receiverThreadIds), projected as `codex_native_item`
 *   render items by the canonical overlay.
 */
const AGY_INSPECTOR_AUX_ROLE_RE = /^(?:narrator|monitor)(?:-\d+)?$/i;
const AGY_INSPECTOR_CONV_ID_RE =
  /(?:conversationId|conversation_id)["']?\s*[:=]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu;

function extractAgyTaskConversationId(
  resultContent: string,
): string | undefined {
  try {
    const parsed: unknown = JSON.parse(resultContent);
    if (isRecord(parsed)) {
      const id = parsed.conversationId ?? parsed.conversation_id;
      if (typeof id === "string" && id.trim()) return id.trim();
    }
  } catch {
    // Fallback to explicit key match in plain text output
  }
  return AGY_INSPECTOR_CONV_ID_RE.exec(resultContent)?.[1];
}

function buildSubagentItems(
  items: RenderItem[],
  swarmSnapshot?: AgySwarmSnapshotResponse | null,
): SubagentItem[] {
  const result: SubagentItem[] = [];
  const resultIndexBySessionId = new Map<string, number>();
  const agySessionIdByMemberName = new Map<string, string>();

  for (const item of items) {
    // Antigravity Swarm (`swarm add` / `swarm kill`) and async `Task` (`invoke_subagent`).
    if (item.type === "tool_call") {
      const inputRec = isRecord(item.toolInput) ? item.toolInput : null;
      const resultContent =
        typeof item.toolResult?.content === "string"
          ? item.toolResult.content
          : "";

      if (item.toolName === "swarm" && inputRec) {
        const action =
          typeof inputRec.action === "string" ? inputRec.action : "";
        if (action === "add" && resultContent) {
          try {
            const parsed: unknown = JSON.parse(resultContent);
            if (!isRecord(parsed)) continue;
            const entries = [parsed];
            for (const field of ["members", "added", "workers"]) {
              const batch = parsed[field];
              if (Array.isArray(batch)) entries.push(...batch.filter(isRecord));
            }
            for (const member of entries) {
              const convId =
                typeof member.conversation_id === "string"
                  ? member.conversation_id
                  : typeof member.conversationId === "string"
                    ? member.conversationId
                    : undefined;
              const memberName =
                typeof member.name === "string"
                  ? member.name
                  : entries.length === 1 && typeof inputRec.name === "string"
                    ? inputRec.name
                    : undefined;
              if (
                convId &&
                (!memberName || !AGY_INSPECTOR_AUX_ROLE_RE.test(memberName))
              ) {
                const modelLabel =
                  typeof member.model_display_name === "string"
                    ? member.model_display_name
                    : typeof member.model === "string"
                      ? member.model
                      : undefined;
                if (memberName)
                  agySessionIdByMemberName.set(memberName, convId);
                const next: SubagentItem = {
                  sessionId: convId,
                  description: memberName ? `@${memberName}` : convId,
                  ...(modelLabel ? { agent: modelLabel } : {}),
                  status: item.status === "error" ? "errored" : "started",
                };
                const existingIdx = resultIndexBySessionId.get(convId);
                if (existingIdx === undefined) {
                  resultIndexBySessionId.set(convId, result.length);
                  result.push(next);
                } else {
                  result[existingIdx] = next;
                }
              }
            }
          } catch {
            // ignore non-JSON tool output
          }
        } else if (action === "kill" && item.status === "complete") {
          const killedName =
            typeof inputRec.name === "string" ? inputRec.name : undefined;
          const convId = killedName
            ? agySessionIdByMemberName.get(killedName)
            : undefined;
          const existingIdx = convId
            ? resultIndexBySessionId.get(convId)
            : undefined;
          if (existingIdx !== undefined && result[existingIdx]) {
            result[existingIdx] = {
              ...result[existingIdx],
              status: "completed",
            };
          }
        }
        continue;
      }

      if (item.toolName === "Task" && resultContent) {
        const convId = extractAgyTaskConversationId(resultContent);
        if (convId && !resultIndexBySessionId.has(convId)) {
          const desc =
            inputRec && typeof inputRec.description === "string"
              ? inputRec.description
              : convId;
          const subType =
            inputRec && typeof inputRec.subagent_type === "string"
              ? inputRec.subagent_type
              : undefined;
          resultIndexBySessionId.set(convId, result.length);
          result.push({
            sessionId: convId,
            description: desc,
            ...(subType ? { agent: subType } : {}),
            status: item.status === "error" ? "errored" : "started",
          });
        }
      }
      continue;
    }

    // Codex native sub-agent ThreadItems.
    if (item.type !== "codex_native_item") continue;
    const threadItem = item.threadItem;

    if (threadItem.type === "subAgentActivity") {
      const sessionId =
        typeof threadItem.agentThreadId === "string"
          ? threadItem.agentThreadId
          : undefined;
      if (!sessionId) continue;
      const agentPath =
        typeof threadItem.agentPath === "string"
          ? threadItem.agentPath
          : undefined;
      const kind =
        typeof threadItem.kind === "string" ? threadItem.kind : undefined;
      const description = agentPath ?? sessionId;
      const existingIndex = resultIndexBySessionId.get(sessionId);
      const existing =
        existingIndex === undefined ? undefined : result[existingIndex];
      // A message can be queued for an idle agent. Like Codex TUI, do not
      // interpret "interacted" as evidence of a new running turn.
      const status: SubagentItem["status"] =
        kind?.toLowerCase() === "started"
          ? "started"
          : kind?.toLowerCase() === "completed"
            ? "completed"
            : kind?.toLowerCase() === "interrupted"
              ? "interrupted"
              : (existing?.status ?? "unknown");
      if (existingIndex === undefined) {
        resultIndexBySessionId.set(sessionId, result.length);
        result.push({ sessionId, description, status });
      } else {
        if (existing) {
          result[existingIndex] = {
            ...existing,
            description: agentPath ?? existing.description,
            status,
          };
        }
      }
      continue;
    }

    if (threadItem.type === "collabAgentToolCall") {
      const agentsStates = threadItem.agentsStates;
      if (!isRecord(agentsStates)) continue;
      for (const [threadId, stateRaw] of Object.entries(agentsStates)) {
        if (!isRecord(stateRaw)) continue;
        const nickname =
          typeof stateRaw.nickname === "string" ? stateRaw.nickname : undefined;
        const role =
          typeof stateRaw.role === "string"
            ? stateRaw.role
            : typeof stateRaw.agent_type === "string"
              ? stateRaw.agent_type
              : undefined;
        const agentStatus = normalizeCodexAgentStatus(stateRaw).status;
        const existingIndex = resultIndexBySessionId.get(threadId);
        const next: SubagentItem = {
          sessionId: threadId,
          description: nickname ?? threadId,
          ...(role && role !== "default" ? { agent: role } : {}),
          status: agentStatus,
        };
        if (existingIndex === undefined) {
          resultIndexBySessionId.set(threadId, result.length);
          result.push(next);
        } else {
          const existing = result[existingIndex];
          if (existing) {
            result[existingIndex] = {
              ...existing,
              ...next,
              description: nickname ?? existing.description,
              agent: role && role !== "default" ? role : existing.agent,
            };
          }
        }
      }
    }
  }

  for (const member of swarmSnapshot?.workers ?? []) {
    const index = resultIndexBySessionId.get(member.conversationId);
    const existing = index === undefined ? undefined : result[index];
    const status =
      member.state === "killed"
        ? "completed"
        : member.errorMessage
          ? "errored"
          : member.state === "working"
            ? "running"
            : "started";
    const next: SubagentItem = {
      sessionId: member.conversationId,
      description: `@${member.name}`,
      agent: member.modelDisplayName ?? member.model ?? existing?.agent,
      status,
    };
    if (index === undefined) result.push(next);
    else result[index] = next;
  }
  return result;
}

function getSubagentStatusLabel(
  t: TFunction,
  status: SubagentItem["status"],
): string {
  return status === "started"
    ? t("subagentDetailStarted")
    : codexAgentStatusLabel(status, t);
}

function getSubagentDotStatus(status: SubagentItem["status"]): CheckStatus {
  switch (status) {
    case "running":
    case "pendingInit":
    case "queued":
      return "running";
    case "errored":
    case "interrupted":
      return "failed";
    case "completed":
      return "passed";
    default:
      return "pending";
  }
}

function contentToText(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type === "text" && typeof block.text === "string") {
        return block.text;
      }
      if (block.type === "input_image" || block.type === "image")
        return "[image]";
      if (block.type === "document") return "[document]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function compactText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1)}...`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function extractToolPaths(item: ToolCallItem): string[] {
  if (!isRecord(item.toolInput)) return [];
  const input = item.toolInput;
  const candidates = [
    input.file_path,
    input.filePath,
    input.path,
    input.notebook_path,
    input.notebookPath,
    input.old_path,
    input.oldPath,
    input.new_path,
    input.newPath,
    // Codex apply_patch can update several files in one Edit. Such inputs
    // intentionally have no top-level file_path.
    ...(Array.isArray(input.changes)
      ? input.changes.flatMap((change) =>
          isRecord(change) ? [change.path] : [],
        )
      : []),
  ];
  return uniqueStrings(candidates).filter(
    (path) => !looksLikeShellCommand(path),
  );
}

function uniqueStrings(values: unknown[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function looksLikeShellCommand(value: string): boolean {
  return /\s(&&|\|\||\||;)\s/.test(value) || /^\w+=/.test(value);
}

function getFileActivityKind(toolName: string): FileActivityKind {
  if (MUTATING_FILE_TOOLS.has(toolName)) return "modified";
  if (READ_FILE_TOOLS.has(toolName)) return "read";
  if (SEARCH_FILE_TOOLS.has(toolName)) return "searched";
  return "other";
}

function prioritizeFileKind(
  previous: FileActivityKind,
  next: FileActivityKind,
): FileActivityKind {
  if (previous === "modified" || next === "modified") return "modified";
  if (previous === "searched" || next === "searched") return "searched";
  if (previous === "read" || next === "read") return "read";
  return "other";
}

function extractCommand(input: unknown): string | null {
  if (!isRecord(input)) return null;
  for (const key of ["command", "cmd", "script"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  const args = input.args;
  if (Array.isArray(args) && args.every((arg) => typeof arg === "string")) {
    return args.join(" ");
  }
  return null;
}

function getCheckStatus(item: ToolCallItem): CheckStatus {
  if (item.status === "pending") return "pending";
  if (item.status === "error" || item.toolResult?.isError) return "failed";
  const content = item.toolResult?.content ?? "";
  if (/exit (?:code|status)\s+[1-9]\d*/i.test(content)) return "failed";
  if (/command failed|tests? failed|failed/i.test(content)) return "failed";
  if (/exit (?:code|status)\s+0/i.test(content)) return "passed";
  return item.status === "complete" ? "passed" : "running";
}

function shortPath(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length <= 2) return normalized;
  return `${parts.at(-2)}/${parts.at(-1)}`;
}

function formatLineDelta(file: {
  linesAdded: number | null;
  linesDeleted: number | null;
}): string {
  const added = file.linesAdded ?? 0;
  const deleted = file.linesDeleted ?? 0;
  if (added === 0 && deleted === 0) return "";
  return ` - +${added} -${deleted}`;
}

function getTabLabel(t: TFunction, tab: InspectorTab): string {
  switch (tab) {
    case "questions":
      return t("sessionInspectorQuestions");
    case "files":
      return t("sessionInspectorFiles");
    case "checks":
      return t("sessionInspectorChecks");
    case "git":
      return t("sessionInspectorGit");
  }
}

function getCodexChannelLabel(t: TFunction, phase: CodexMessagePhase): string {
  switch (phase) {
    case "commentary":
      return t("sessionInspectorCommentary");
    case "final_answer":
      return t("sessionInspectorFinalAnswer");
  }
}

function getFileKindLabel(t: TFunction, kind: FileActivityKind): string {
  switch (kind) {
    case "modified":
      return t("sessionInspectorModified");
    case "read":
      return t("sessionInspectorRead");
    case "searched":
      return t("sessionInspectorSearched");
    case "other":
      return t("sessionInspectorOther");
  }
}

function getCheckStatusLabel(t: TFunction, status: CheckStatus): string {
  switch (status) {
    case "passed":
      return t("sessionInspectorPassed");
    case "failed":
      return t("sessionInspectorFailed");
    case "running":
      return t("sessionInspectorRunning");
    case "pending":
      return t("sessionInspectorPending");
  }
}

function getStatusLabel(
  t: TFunction,
  status: SessionStatus,
  processState?: string,
): string {
  if (status.owner === "external") return t("sessionInspectorExternal");
  if (status.owner === "self") {
    return processState === "in-turn"
      ? t("statusProcessing")
      : t("sessionInspectorSelf");
  }
  return t("sessionInspectorIdle");
}

function CloseIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      aria-hidden="true"
    >
      <line x1="18" y1="6" x2="6" y2="18" />
      <line x1="6" y1="6" x2="18" y2="18" />
    </svg>
  );
}

function CollapseRightPanelIcon() {
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="3" y="3" width="18" height="18" rx="2" />
      <line x1="15" y1="3" x2="15" y2="21" />
      <polyline points="10 9 13 12 10 15" />
    </svg>
  );
}

function CopyIcon() {
  return (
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
      <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
      <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
    </svg>
  );
}

function CopiedIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polyline points="20 6 9 17 4 12" />
    </svg>
  );
}
