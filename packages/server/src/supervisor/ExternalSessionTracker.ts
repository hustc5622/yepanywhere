import { readFile, stat } from "node:fs/promises";
import * as path from "node:path";
import {
  type AgentActivity,
  type ContextCompactEvent,
  type ContextCumulativeUsage,
  type DirProjectId,
  type UrlProjectId,
  asDirProjectId,
  parsePiSessionHeader,
} from "@yep-anywhere/shared";
import { getCodexSubagentMetadata } from "../codex/subagent.js";
import { decodeProjectId, encodeProjectId } from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import {
  agySessionIdFromWatchPath,
  findAgySessionRecord,
} from "../sessions/agy-store.js";
import { readCursorHostHiddenSessionIds } from "../sessions/cursor-host-store.js";
import { cursorSessionIdFromWatchPath } from "../sessions/cursor-reader.js";
import {
  readCursorSessionMeta,
  resolveCursorSessionDbPath,
} from "../sessions/cursor-store.js";
import {
  readDshLogActivity,
  readDshSessionRecord,
} from "../sessions/dsh-store.js";
import {
  findMcodeSessionRecord,
  mcodeSessionIdFromWatchPath,
} from "../sessions/mcode-store.js";
import { presentLastTurnStatus } from "../sessions/session-runtime.js";
import { readFirstLine } from "../utils/jsonl.js";
import { BatchProcessor } from "../watcher/BatchProcessor.js";
import type {
  BusEvent,
  EventBus,
  FileChangeEvent,
  SessionAbortedEvent,
  SessionCreatedEvent,
  SessionStatusEvent,
  SessionUpdatedEvent,
} from "../watcher/EventBus.js";
import type { Supervisor } from "./Supervisor.js";
import {
  type ExternalProcessProbe,
  hasActiveExternalProviderProcess,
} from "./externalProcessProbe.js";
import {
  type SessionTailActivity,
  probeSessionTailActivity,
} from "./session-tail-probe.js";
import type {
  ContextUsage,
  ProcessTurnOutcome,
  Project,
  SessionOwnership,
  SessionSummary,
} from "./types.js";

interface ExternalSessionInfo {
  detectedAt: Date;
  lastActivity: Date;
  /** Directory-format projectId (from file path, NOT base64url) */
  dirProjectId?: DirProjectId;
  /** URL-format projectId (base64url) */
  projectId?: UrlProjectId;
  /** Session provider */
  provider: FileChangeEvent["provider"];
  /** Activity proven for this exact session, not inferred from project ownership. */
  activity?: AgentActivity;
  /**
   * Session log path, kept for providers whose liveness can be read back out
   * of the log when the process table has nothing to show (see
   * {@link ExternalSessionTracker.getTailActivity}).
   */
  sessionFilePath?: string;
  timeoutId: ReturnType<typeof setTimeout>;
  validationTimeoutId: ReturnType<typeof setTimeout> | null;
}

/** Everything needed to decide whether one unowned session is externally active. */
interface ExternalSessionCandidate {
  provider: FileChangeEvent["provider"];
  /** Activity proven for this exact session, not inferred from project ownership. */
  activity?: AgentActivity;
  dirProjectId?: DirProjectId;
  projectId?: UrlProjectId;
  sessionFilePath?: string;
}

interface CodexFileSessionMeta {
  cwd: string;
  timestamp: string;
  model?: string;
  isSubagent: boolean;
}

/** Default grace period after abort before external detection resumes (30 seconds) */
const DEFAULT_ABORT_GRACE_MS = 30000;
const MISSING_PROJECT_WARNING_INTERVAL_MS = 60_000;
/** Match the managed-process stale-turn ceiling for log-only Pi hosts. */
const DEFAULT_PI_IN_FLIGHT_STALE_MS = 5 * 60 * 1000;

export interface ExternalSessionTrackerOptions {
  eventBus: EventBus;
  supervisor: Supervisor;
  scanner: ProjectScanner;
  /** Time in ms before external status decays to idle (default: 30000) */
  decayMs?: number;
  /** Grace period in ms after abort before external detection resumes (default: 30000) */
  abortGraceMs?: number;
  /** How often to re-check that an external provider process is still alive (default: 3000) */
  processValidationMs?: number;
  /**
   * Maximum time an unfinished Pi log tail can prove liveness without another
   * file change (default: 5 minutes). Bounds stale ownership after a host dies.
   */
  piInFlightStaleMs?: number;
  /** Optional process probe override for tests/platform-specific integrations */
  externalProcessProbe?: ExternalProcessProbe;
  /** Optional callback to get session summary for new external sessions */
  getSessionSummary?: (
    sessionId: string,
    projectId: UrlProjectId,
  ) => Promise<SessionSummary | null>;
  /** Resolve ownership held by a standalone agent runtime. */
  getRuntimeProcess?: (sessionId: string) => Promise<{
    projectId: UrlProjectId;
    state?: AgentActivity;
    hasPendingBackgroundWork?: boolean;
    lastTurnOutcome?: ProcessTurnOutcome;
    pid?: number;
  } | null>;
  /** List active standalone runtime processes so their PIDs are excluded from external probing. */
  listRuntimeProcesses?: () => Promise<Array<{ pid?: number }>>;
}

/**
 * Tracks sessions that are actively controlled by external programs (not owned by this app).
 *
 * Uses file change events to detect when a session file is modified, then checks
 * if we own that session via Supervisor. If not owned, best-effort process
 * probing decides whether an external provider process is still alive for the
 * project. If probing is unavailable, it falls back to the historical
 * recent-file-activity window.
 */
export class ExternalSessionTracker {
  private externalSessions: Map<string, ExternalSessionInfo> = new Map();
  /** Sessions recently aborted by this server - grace period before external detection */
  private recentlyAborted: Map<string, number> = new Map(); // sessionId -> timestamp
  private eventBus: EventBus;
  private supervisor: Supervisor;
  private scanner: ProjectScanner;
  private decayMs: number;
  private abortGraceMs: number;
  private processValidationMs: number;
  private piInFlightStaleMs: number;
  private externalProcessProbe: ExternalProcessProbe;
  private unsubscribe: (() => void) | null = null;
  private getSessionSummary?: (
    sessionId: string,
    projectId: UrlProjectId,
  ) => Promise<SessionSummary | null>;
  private getRuntimeProcess?: ExternalSessionTrackerOptions["getRuntimeProcess"];
  private listRuntimeProcesses?: ExternalSessionTrackerOptions["listRuntimeProcesses"];
  private runtimeOwnedSessions = new Set<string>();
  private runtimeOwnedDetails = new Map<
    string,
    {
      state?: AgentActivity;
      hasPendingBackgroundWork?: boolean;
      lastTurnOutcome?: ProcessTurnOutcome;
    }
  >();
  /** Batches session parsing to prevent OOM from concurrent file reads */
  private sessionParser: BatchProcessor<SessionSummary | null>;
  /** Tracks sessions that have already emitted session-created */
  private createdSessions: Set<string> = new Set();
  /** Cache of last known session state for change detection */
  private sessionStateCache: Map<
    string,
    {
      title: string | null;
      messageCount: number;
      projectId: UrlProjectId;
      contextUsage?: ContextUsage;
      cumulativeUsage?: ContextCumulativeUsage;
      compactCount?: number;
      compactEvents?: ContextCompactEvent[];
      model?: string;
      reasoningEffort?: string;
      serviceTier?: string;
      lastTurnStatus?: SessionSummary["lastTurnStatus"];
      lastErrorMessage?: string;
    }
  > = new Map();
  private missingProjectWarningTimestamps: Map<string, number> = new Map();

  constructor(options: ExternalSessionTrackerOptions) {
    this.eventBus = options.eventBus;
    this.supervisor = options.supervisor;
    this.scanner = options.scanner;
    this.decayMs = options.decayMs ?? 30000;
    this.abortGraceMs = options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS;
    this.processValidationMs = options.processValidationMs ?? 3000;
    this.piInFlightStaleMs =
      options.piInFlightStaleMs ?? DEFAULT_PI_IN_FLIGHT_STALE_MS;
    this.externalProcessProbe =
      options.externalProcessProbe ?? hasActiveExternalProviderProcess;
    this.getSessionSummary = options.getSessionSummary;
    this.getRuntimeProcess = options.getRuntimeProcess;
    this.listRuntimeProcesses = options.listRuntimeProcesses;

    // Initialize batch processor for session parsing
    // Limits concurrent JSONL parsing to prevent OOM during bulk file operations
    this.sessionParser = new BatchProcessor<SessionSummary | null>({
      concurrency: 5,
      batchMs: 300,
      onResult: (sessionId, summary) => {
        if (!summary) return;

        const projectId = summary.projectId as UrlProjectId;
        const now = new Date().toISOString();

        // Check if supervisor owns this session
        const ownedProcess = this.supervisor.getProcessForSession(sessionId);
        const isOwned =
          !!ownedProcess || this.runtimeOwnedSessions.has(sessionId);
        const isExternal = this.externalSessions.has(sessionId);

        // Clean up external tracking if owned
        if (isOwned) {
          this.removeExternal(sessionId);
        }
        // A transcript read while its owner is still writing it stops
        // mid-turn; that is not an outcome to publish. An owned process
        // that is idle has finished, so its history speaks for itself.
        const runtimeDetail = this.runtimeOwnedDetails.get(sessionId);
        summary.lastTurnStatus = presentLastTurnStatus(summary.lastTurnStatus, {
          owner: isOwned ? "self" : isExternal ? "external" : "none",
          ...(ownedProcess && typeof ownedProcess.getInfo === "function"
            ? {
                activity: ownedProcess.getInfo().state,
                hasPendingBackgroundWork: ownedProcess.hasPendingBackgroundWork,
                lastTurnOutcome: ownedProcess.lastTurnOutcome,
              }
            : runtimeDetail?.state
              ? {
                  activity: runtimeDetail.state,
                  hasPendingBackgroundWork:
                    runtimeDetail.hasPendingBackgroundWork,
                  lastTurnOutcome: runtimeDetail.lastTurnOutcome,
                }
              : {}),
        });

        // For owned sessions, we only emit session-updated (supervisor handles session-created).
        // For unowned sessions discovered from files, emit session-created the first time,
        // but only mark ownership external when the active external tracker still has it.
        if (!this.createdSessions.has(sessionId)) {
          if (isOwned) {
            // Owned session - supervisor already emitted session-created with title: null
            // Cache state and emit session-updated if title is now available
            this.sessionStateCache.set(sessionId, {
              title: summary.title,
              messageCount: summary.messageCount,
              projectId,
              contextUsage: summary.contextUsage,
              cumulativeUsage: summary.cumulativeUsage,
              compactCount: summary.compactCount,
              compactEvents: summary.compactEvents,
              model: summary.model,
              reasoningEffort: summary.reasoningEffort,
              serviceTier: summary.serviceTier,
              lastTurnStatus: summary.lastTurnStatus,
              lastErrorMessage: summary.lastErrorMessage,
            });
            this.createdSessions.add(sessionId);

            // Emit session-updated if title, messageCount, contextUsage, or model has real values
            // (supervisor emits session-created with title: null, messageCount: 0)
            if (
              summary.title ||
              summary.messageCount > 0 ||
              summary.contextUsage ||
              summary.model
            ) {
              const event: SessionUpdatedEvent = {
                type: "session-updated",
                sessionId,
                projectId,
                title: summary.title,
                messageCount: summary.messageCount,
                updatedAt: summary.updatedAt,
                contextUsage: summary.contextUsage,
                cumulativeUsage: summary.cumulativeUsage,
                compactCount: summary.compactCount,
                compactEvents: summary.compactEvents,
                model: summary.model,
                reasoningEffort: summary.reasoningEffort,
                serviceTier: summary.serviceTier,
                lastTurnStatus: summary.lastTurnStatus ?? null,
                lastErrorMessage: summary.lastErrorMessage ?? null,
                timestamp: now,
              };
              this.eventBus.emit(event);
            }
          } else {
            // New unowned session - emit session-created. This may be a still-active
            // external terminal session, or just a session file created by a process
            // that has already exited.
            summary.ownership = isExternal
              ? { owner: "external" }
              : { owner: "none" };

            const event: SessionCreatedEvent = {
              type: "session-created",
              session: summary,
              timestamp: now,
            };
            this.eventBus.emit(event);
            this.createdSessions.add(sessionId);

            // Cache initial state for future change detection
            this.sessionStateCache.set(sessionId, {
              title: summary.title,
              messageCount: summary.messageCount,
              projectId,
              contextUsage: summary.contextUsage,
              cumulativeUsage: summary.cumulativeUsage,
              compactCount: summary.compactCount,
              compactEvents: summary.compactEvents,
              model: summary.model,
              reasoningEffort: summary.reasoningEffort,
              serviceTier: summary.serviceTier,
              lastTurnStatus: summary.lastTurnStatus,
              lastErrorMessage: summary.lastErrorMessage,
            });
          }
        } else {
          // Existing session - check for changes and emit session-updated
          const cached = this.sessionStateCache.get(sessionId);
          const titleChanged = cached?.title !== summary.title;
          const messageCountChanged =
            cached?.messageCount !== summary.messageCount;
          // Compare context usage by input tokens (percentage can be derived)
          const contextUsageChanged =
            cached?.contextUsage?.inputTokens !==
            summary.contextUsage?.inputTokens;
          const cumulativeUsageChanged =
            cached?.cumulativeUsage?.totalTokens !==
              summary.cumulativeUsage?.totalTokens ||
            cached?.cumulativeUsage?.inputTokens !==
              summary.cumulativeUsage?.inputTokens ||
            cached?.cumulativeUsage?.outputTokens !==
              summary.cumulativeUsage?.outputTokens ||
            cached?.cumulativeUsage?.cacheReadTokens !==
              summary.cumulativeUsage?.cacheReadTokens ||
            cached?.cumulativeUsage?.cacheCreationTokens !==
              summary.cumulativeUsage?.cacheCreationTokens;
          const compactCountChanged =
            cached?.compactCount !== summary.compactCount;
          const compactEventsChanged =
            JSON.stringify(cached?.compactEvents ?? []) !==
            JSON.stringify(summary.compactEvents ?? []);
          const modelChanged = cached?.model !== summary.model;
          const reasoningEffortChanged =
            cached?.reasoningEffort !== summary.reasoningEffort;
          const serviceTierChanged =
            cached?.serviceTier !== summary.serviceTier;
          const lastTurnStatusChanged =
            cached?.lastTurnStatus !== summary.lastTurnStatus;
          const lastErrorMessageChanged =
            cached?.lastErrorMessage !== summary.lastErrorMessage;

          if (
            titleChanged ||
            messageCountChanged ||
            contextUsageChanged ||
            cumulativeUsageChanged ||
            compactCountChanged ||
            compactEventsChanged ||
            modelChanged ||
            reasoningEffortChanged ||
            serviceTierChanged ||
            lastTurnStatusChanged ||
            lastErrorMessageChanged
          ) {
            const event: SessionUpdatedEvent = {
              type: "session-updated",
              sessionId,
              projectId,
              title: summary.title,
              messageCount: summary.messageCount,
              updatedAt: summary.updatedAt,
              contextUsage: summary.contextUsage,
              cumulativeUsage: summary.cumulativeUsage,
              compactCount: summary.compactCount,
              compactEvents: summary.compactEvents,
              model: summary.model,
              reasoningEffort: summary.reasoningEffort,
              serviceTier: summary.serviceTier,
              lastTurnStatus: summary.lastTurnStatus ?? null,
              lastErrorMessage: summary.lastErrorMessage ?? null,
              timestamp: now,
            };
            this.eventBus.emit(event);

            // Update cache
            this.sessionStateCache.set(sessionId, {
              title: summary.title,
              messageCount: summary.messageCount,
              projectId,
              contextUsage: summary.contextUsage,
              cumulativeUsage: summary.cumulativeUsage,
              compactCount: summary.compactCount,
              compactEvents: summary.compactEvents,
              model: summary.model,
              reasoningEffort: summary.reasoningEffort,
              serviceTier: summary.serviceTier,
              lastTurnStatus: summary.lastTurnStatus,
              lastErrorMessage: summary.lastErrorMessage,
            });
          }
        }
      },
      onError: (sessionId, error) => {
        // Log but don't fail - session may not be readable yet
        console.warn(
          `[ExternalSessionTracker] Failed to read session ${sessionId}:`,
          error.message,
        );
      },
    });

    // Subscribe to bus events
    this.unsubscribe = options.eventBus.subscribe((event: BusEvent) => {
      if (event.type === "file-change") {
        void this.handleFileChange(event);
      } else if (event.type === "session-aborted") {
        this.handleSessionAborted(event);
      }
    });
  }

  private handleSessionAborted(event: SessionAbortedEvent): void {
    this.markAborted(event.sessionId);
  }

  /**
   * Check if a session is currently marked as external.
   */
  isExternal(sessionId: string): boolean {
    return this.externalSessions.has(sessionId);
  }

  /** Activity that is proven for this exact external session. */
  getExternalActivity(sessionId: string): AgentActivity | undefined {
    return this.externalSessions.get(sessionId)?.activity;
  }

  /**
   * Get info about an external session, or null if not external.
   * Returns the directory-format projectId (for internal use only).
   */
  getExternalSessionInfo(
    sessionId: string,
  ): { lastActivity: Date; dirProjectId: DirProjectId } | null {
    const info = this.externalSessions.get(sessionId);
    if (!info) return null;
    if (!info.dirProjectId) return null;
    return { lastActivity: info.lastActivity, dirProjectId: info.dirProjectId };
  }

  /**
   * Get info about an external session with URL-format projectId.
   * Use this for API responses and events.
   */
  async getExternalSessionInfoWithUrlId(
    sessionId: string,
  ): Promise<{ lastActivity: Date; projectId: UrlProjectId } | null> {
    const info = this.externalSessions.get(sessionId);
    if (!info) return null;

    if (info.projectId) {
      return {
        lastActivity: info.lastActivity,
        projectId: info.projectId,
      };
    }

    if (!info.dirProjectId) return null;

    const project = await this.scanner.getProjectBySessionDirSuffix(
      info.dirProjectId,
    );
    if (!project) return null;

    return {
      lastActivity: info.lastActivity,
      projectId: project.id as UrlProjectId,
    };
  }

  /**
   * Mark a session as recently aborted. During the grace period, file changes
   * won't trigger external session detection (they're from our own cleanup).
   * Called by Supervisor when a process is aborted.
   */
  markAborted(sessionId: string): void {
    this.recentlyAborted.set(sessionId, Date.now());
    // Also remove from external tracking if present (abort takes precedence)
    this.removeExternal(sessionId);
  }

  /**
   * Check if a session is within the abort grace period.
   */
  private isInAbortGracePeriod(sessionId: string): boolean {
    const abortedAt = this.recentlyAborted.get(sessionId);
    if (!abortedAt) return false;

    const elapsed = Date.now() - abortedAt;
    if (elapsed >= this.abortGraceMs) {
      // Grace period expired - clean up
      this.recentlyAborted.delete(sessionId);
      return false;
    }
    return true;
  }

  /**
   * Get all currently external session IDs.
   */
  getExternalSessions(): string[] {
    return Array.from(this.externalSessions.keys());
  }

  /**
   * Clean up resources.
   */
  dispose(): void {
    if (this.unsubscribe) {
      this.unsubscribe();
      this.unsubscribe = null;
    }

    // Clear batch processor
    this.sessionParser.dispose();

    // Clear all timeouts
    for (const info of this.externalSessions.values()) {
      clearTimeout(info.timeoutId);
      if (info.validationTimeoutId) {
        clearTimeout(info.validationTimeoutId);
      }
    }
    this.externalSessions.clear();
    this.recentlyAborted.clear();
    this.runtimeOwnedSessions.clear();
    this.runtimeOwnedDetails.clear();
    this.missingProjectWarningTimestamps.clear();
  }

  private async handleFileChange(event: FileChangeEvent): Promise<void> {
    // Only care about session files
    if (event.fileType !== "session" && event.fileType !== "agent-session") {
      return;
    }

    if (event.provider === "codex") {
      await this.handleCodexFileChange(event);
      return;
    }

    if (event.provider === "pi") {
      await this.handlePiFileChange(event);
      return;
    }

    if (event.provider === "cursor") {
      await this.handleCursorFileChange(event);
      return;
    }

    if (event.provider === "mcode") {
      await this.handleMcodeFileChange(event);
      return;
    }

    if (event.provider === "agy") {
      await this.handleAgyFileChange(event);
      return;
    }

    if (event.provider === "dsh") {
      await this.handleDshFileChange(event);
      return;
    }

    // Parse sessionId and projectId from path
    // Format: projects/<projectId>/<sessionId>.jsonl
    const parsed = this.parseSessionPath(event.relativePath);
    if (!parsed) return;

    const { sessionId, dirProjectId } = parsed;

    // Check if we own this session
    const process = this.supervisor.getProcessForSession(sessionId);
    const runtimeProcess = process
      ? null
      : await this.getRuntimeProcess?.(sessionId);
    this.recordRuntimeOwnership(sessionId, runtimeProcess);
    if (process || runtimeProcess) {
      // We own it - remove from external tracking if present
      this.removeExternal(sessionId);
      // Still parse to detect title/messageCount changes for owned sessions
      if (this.getSessionSummary) {
        const getSessionSummary = this.getSessionSummary;
        const projectId = process?.projectId ?? runtimeProcess?.projectId;
        if (!projectId) return;
        this.sessionParser.enqueue(sessionId, async () => {
          return getSessionSummary(sessionId, projectId);
        });
      }
      return;
    }

    // Check if this session was recently aborted by us - ignore file changes
    // during grace period (they're from our own process cleanup, not external)
    if (this.isInAbortGracePeriod(sessionId)) {
      return;
    }

    // We don't own it and it's not in grace period - decide whether it is
    // still actively controlled by an external provider process.
    await this.handleUnownedSessionActivity(sessionId, {
      provider: event.provider,
      dirProjectId,
    });
  }

  private parseSessionPath(
    relativePath: string,
  ): { sessionId: string; dirProjectId: DirProjectId } | null {
    // Expected formats:
    // - projects/<projectId>/<sessionId>.jsonl
    // - projects/<hostname>/<projectId>/<sessionId>.jsonl
    // - <projectId>/<sessionId>.jsonl (when watchDir is already ~/.claude/projects)
    // - <hostname>/<projectId>/<sessionId>.jsonl (same case with hostname)
    const parts = relativePath.split(/[\\/]+/).filter(Boolean);
    if (parts.length < 2) return null;

    const startIdx = parts[0] === "projects" ? 1 : 0;
    if (parts.length - startIdx < 2) return null;

    // Find the .jsonl file
    const filename = parts[parts.length - 1];
    if (!filename || !filename.endsWith(".jsonl")) return null;

    // Extract sessionId (filename without .jsonl)
    const sessionId = filename.slice(0, -6); // Remove '.jsonl'

    // Skip agent sessions (they start with 'agent-')
    if (sessionId.startsWith("agent-")) return null;

    const projectAndNestedParts = parts.slice(startIdx, -1);
    if (projectAndNestedParts.length === 0) return null;

    const projectPartCount =
      projectAndNestedParts.length >= 2 &&
      this.isClaudeProjectDirName(projectAndNestedParts[1])
        ? 2
        : 1;
    const nestedParts = projectAndNestedParts.slice(projectPartCount);

    // Ignore nested files such as subagents/workflows/*.jsonl. They are not
    // top-level user-visible sessions and should not trigger external
    // ownership state.
    if (nestedParts.length > 0) return null;

    const dirProjectId = asDirProjectId(
      projectAndNestedParts.slice(0, projectPartCount).join("/"),
    );

    return { sessionId, dirProjectId };
  }

  private isClaudeProjectDirName(value: string | undefined): boolean {
    return Boolean(
      value && (value.startsWith("-") || /^[a-zA-Z]--/.test(value)),
    );
  }

  /**
   * MiniMax Code transcripts change when the desktop App or a terminal mcode
   * runs a turn. The catalog row supplies the cwd (project).
   */
  private async handleMcodeFileChange(event: FileChangeEvent): Promise<void> {
    const sessionId = mcodeSessionIdFromWatchPath(path.dirname(event.path));
    if (!sessionId) return;

    const process = this.supervisor.getProcessForSession(sessionId);
    const runtimeProcess = process
      ? null
      : await this.getRuntimeProcess?.(sessionId);
    this.recordRuntimeOwnership(sessionId, runtimeProcess);

    if (process || runtimeProcess) {
      this.removeExternal(sessionId);
      if (this.getSessionSummary) {
        const getSessionSummary = this.getSessionSummary;
        const projectId = process?.projectId ?? runtimeProcess?.projectId;
        if (!projectId) return;
        this.sessionParser.enqueue(sessionId, () =>
          getSessionSummary(sessionId, projectId),
        );
      }
      return;
    }

    if (this.isInAbortGracePeriod(sessionId)) return;

    const record = await findMcodeSessionRecord(sessionId);
    if (!record) return;

    await this.handleUnownedSessionActivity(sessionId, {
      provider: "mcode",
      projectId: encodeProjectId(record.cwd),
      sessionFilePath: record.messagesPath,
    });
  }

  /**
   * Antigravity transcripts change when a terminal `agy` (or another ACP
   * client) runs a turn. The catalog row supplies the cwd (project).
   */
  private async handleAgyFileChange(event: FileChangeEvent): Promise<void> {
    const sessionId = agySessionIdFromWatchPath(event.path);
    if (!sessionId) return;

    const process = this.supervisor.getProcessForSession(sessionId);
    const runtimeProcess = process
      ? null
      : await this.getRuntimeProcess?.(sessionId);
    this.recordRuntimeOwnership(sessionId, runtimeProcess);

    if (process || runtimeProcess) {
      this.removeExternal(sessionId);
      if (this.getSessionSummary) {
        const getSessionSummary = this.getSessionSummary;
        const projectId = process?.projectId ?? runtimeProcess?.projectId;
        if (!projectId) return;
        this.sessionParser.enqueue(sessionId, () =>
          getSessionSummary(sessionId, projectId),
        );
      }
      return;
    }

    if (this.isInAbortGracePeriod(sessionId)) return;

    const record = await findAgySessionRecord(sessionId);
    if (!record) return;

    await this.handleUnownedSessionActivity(sessionId, {
      provider: "agy",
      projectId: encodeProjectId(record.cwd),
      sessionFilePath: record.transcriptPath,
    });
  }

  /**
   * DeepSeek Harness logs change when dsh Web or a dsh CLI runs a turn. Yep
   * never owns these sessions; the log tail (open turn, pending approval or
   * question) is the activity evidence, since dsh Web hosts every agent
   * in-process and the process probe cannot attribute them to a project.
   */
  private async handleDshFileChange(event: FileChangeEvent): Promise<void> {
    // relativePath: <encoded-cwd>/<session-id>/<log file>
    if (event.relativePath.split(/[\\/]+/).filter(Boolean).length !== 3) {
      return;
    }
    const sessionDir = path.dirname(event.path);
    const record = await readDshSessionRecord(sessionDir);
    if (!record) return;
    const sessionId = record.sessionId;
    if (this.isInAbortGracePeriod(sessionId)) return;

    const activity = await readDshLogActivity(record.logPath);
    await this.handleUnownedSessionActivity(sessionId, {
      provider: "dsh",
      projectId: encodeProjectId(record.cwd),
      sessionFilePath: record.logPath,
      ...(activity.waitingInput ? { activity: "waiting-input" as const } : {}),
    });
  }

  private async handleCursorFileChange(event: FileChangeEvent): Promise<void> {
    const sessionId = cursorSessionIdFromWatchPath(event.path);
    if (!sessionId) return;

    const process = this.supervisor.getProcessForSession(sessionId);
    const runtimeProcess = process
      ? null
      : await this.getRuntimeProcess?.(sessionId);
    this.recordRuntimeOwnership(sessionId, runtimeProcess);

    if (process || runtimeProcess) {
      this.removeExternal(sessionId);
      if (this.getSessionSummary) {
        const getSessionSummary = this.getSessionSummary;
        const projectId = process?.projectId ?? runtimeProcess?.projectId;
        if (!projectId) return;
        this.sessionParser.enqueue(sessionId, () =>
          getSessionSummary(sessionId, projectId),
        );
      }
      return;
    }

    if (this.isInAbortGracePeriod(sessionId)) return;

    const dir = path.dirname(event.path);
    const resolvedDb = await resolveCursorSessionDbPath(dir);
    if (!resolvedDb) return;

    if (resolvedDb.kind === "session.sqlite") {
      const daemonDir = path.dirname(path.dirname(dir));
      const hiddenIds = await readCursorHostHiddenSessionIds(daemonDir);
      if (hiddenIds.has(sessionId)) return;
    }

    const meta = await readCursorSessionMeta(dir);
    if (!meta || meta.isArchived || !meta.cwd) return;

    await this.handleUnownedSessionActivity(sessionId, {
      provider: "cursor",
      projectId: encodeProjectId(meta.cwd),
      sessionFilePath: resolvedDb.dbPath,
    });
  }

  private async handlePiFileChange(event: FileChangeEvent): Promise<void> {
    const firstLine = await readFirstLine(event.path).catch(() => null);
    if (!firstLine) return;

    let header: ReturnType<typeof parsePiSessionHeader>;
    try {
      header = parsePiSessionHeader(JSON.parse(firstLine));
    } catch {
      return;
    }
    if (!header) return;

    const sessionId = header.id;
    const projectId = encodeProjectId(header.cwd);
    const process = this.supervisor.getProcessForSession(sessionId);
    const runtimeProcess = process
      ? null
      : await this.getRuntimeProcess?.(sessionId);
    this.recordRuntimeOwnership(sessionId, runtimeProcess);

    if (process || runtimeProcess) {
      this.removeExternal(sessionId);
      if (this.getSessionSummary) {
        const getSessionSummary = this.getSessionSummary;
        const ownedProjectId = process?.projectId ?? runtimeProcess?.projectId;
        if (!ownedProjectId) return;
        this.sessionParser.enqueue(sessionId, () =>
          getSessionSummary(sessionId, ownedProjectId),
        );
      }
      return;
    }

    if (this.isInAbortGracePeriod(sessionId)) return;

    await this.handleUnownedSessionActivity(sessionId, {
      provider: "pi",
      projectId,
      sessionFilePath: event.path,
    });
  }

  private async handleCodexFileChange(event: FileChangeEvent): Promise<void> {
    const sessionId = this.extractCodexSessionId(event.relativePath);
    if (!sessionId) return;

    const meta = await this.readCodexSessionMeta(event.path);
    if (!meta) return;

    // Codex persists every collaboration worker as its own rollout file. Those
    // files are child threads of the visible CLI session, not new sessions.
    if (meta.isSubagent) {
      this.removeExternal(sessionId);
      this.runtimeOwnedSessions.delete(sessionId);
      this.runtimeOwnedDetails.delete(sessionId);
      this.createdSessions.delete(sessionId);
      this.sessionStateCache.delete(sessionId);
      return;
    }

    const process = this.supervisor.getProcessForSession(sessionId);
    const runtimeProcess = process
      ? null
      : await this.getRuntimeProcess?.(sessionId);
    this.recordRuntimeOwnership(sessionId, runtimeProcess);
    if (process || runtimeProcess) {
      this.removeExternal(sessionId);
      // Still parse to detect title/messageCount changes for owned sessions
      if (this.getSessionSummary) {
        const getSessionSummary = this.getSessionSummary;
        const projectId = process?.projectId ?? runtimeProcess?.projectId;
        if (!projectId) return;
        this.sessionParser.enqueue(sessionId, async () => {
          return getSessionSummary(sessionId, projectId);
        });
      }
      return;
    }

    if (this.isInAbortGracePeriod(sessionId)) {
      return;
    }

    const projectId = encodeProjectId(meta.cwd);

    await this.handleUnownedSessionActivity(sessionId, {
      provider: event.provider,
      projectId,
      sessionFilePath: event.path,
    });
    await this.ensureCodexSessionCreated(
      sessionId,
      event.path,
      projectId,
      meta,
    );
  }

  private extractCodexSessionId(relativePath: string): string | null {
    const filename = relativePath.split(path.sep).pop();
    if (!filename || !filename.endsWith(".jsonl")) return null;
    const base = filename.slice(0, -6);
    const match = base.match(/([0-9a-fA-F-]{36})$/);
    return match?.[1] ?? null;
  }

  private async readCodexSessionMeta(
    filePath: string,
  ): Promise<CodexFileSessionMeta | null> {
    try {
      const firstLine = await readFirstLine(filePath);
      if (!firstLine) return null;

      const parsed = JSON.parse(firstLine) as {
        type?: string;
        payload?: Record<string, unknown>;
      };
      if (
        parsed.type !== "session_meta" ||
        typeof parsed.payload?.cwd !== "string" ||
        typeof parsed.payload.timestamp !== "string"
      ) {
        return null;
      }

      const model = parsed.payload.model;

      return {
        cwd: parsed.payload.cwd,
        timestamp: parsed.payload.timestamp,
        model: typeof model === "string" ? model : undefined,
        isSubagent: getCodexSubagentMetadata(parsed.payload).isSubagent,
      };
    } catch {
      return null;
    }
  }

  private async ensureCodexSessionCreated(
    sessionId: string,
    filePath: string,
    projectId: UrlProjectId,
    meta: CodexFileSessionMeta,
  ): Promise<void> {
    if (this.createdSessions.has(sessionId)) return;

    try {
      const stats = await stat(filePath);
      const summary: SessionSummary = {
        id: sessionId,
        projectId,
        title: null,
        fullTitle: null,
        createdAt: meta.timestamp,
        updatedAt: stats.mtime.toISOString(),
        messageCount: 0,
        ownership: this.externalSessions.has(sessionId)
          ? { owner: "external" }
          : { owner: "none" },
        provider: "codex",
        model: meta.model,
      };

      const event: SessionCreatedEvent = {
        type: "session-created",
        session: summary,
        timestamp: new Date().toISOString(),
      };
      this.eventBus.emit(event);
      this.createdSessions.add(sessionId);
    } catch {
      // Ignore failures until next file change
    }
  }

  private async handleUnownedSessionActivity(
    sessionId: string,
    info: ExternalSessionCandidate,
  ): Promise<void> {
    const [activeExternalProcess, tailActivity] = await Promise.all([
      this.checkExternalProcessForInfo(info),
      this.getTailActivity(info),
    ]);

    // A Pi process can sit idle in the same cwd indefinitely, and the process
    // probe cannot identify which native session it has open. A terminal Pi
    // log tail is therefore the authoritative turn verdict for this session.
    if (tailActivity === "settled") {
      this.removeExternal(sessionId);
      this.enqueueSessionParse(sessionId, info);
      return;
    }

    if (activeExternalProcess === false && tailActivity !== "in-flight") {
      this.removeExternal(sessionId);
      this.enqueueSessionParse(sessionId, info);
      return;
    }

    // If probing is unavailable (null), keep the previous behavior and treat
    // recent external file activity as active until the decay timeout expires.
    this.markExternal(
      sessionId,
      tailActivity === "in-flight"
        ? { ...info, activity: info.activity ?? "in-turn" }
        : info,
    );
  }

  /**
   * Whether the session log itself shows a turn still in flight.
   *
   * The process probe answers "is a provider CLI running in this project", and
   * a definitive `false` normally retires an external session. That premise
   * does not hold for a provider hosted in-process by an SDK embedder: Pi Web
   * runs `AgentSession` inside its own Next.js server, so there is no `pi`
   * process to find and the host's cwd is its install directory, not the
   * project. Every session driven that way was therefore reported as inactive
   * while it was streaming.
   *
   * The append-only log is the stronger evidence in that case, and it is
   * evidence the probe cannot contradict: a log that just grew, ending in an
   * unfinished turn, means something is driving this session right now.
   * Periodic validation bounds how long that evidence remains authoritative
   * without another file change, so a host that dies mid-turn is retired.
   */
  private async getTailActivity(
    info: ExternalSessionCandidate,
  ): Promise<SessionTailActivity> {
    // Each harness reads its own log (see session-tail-probe). Pi and dsh
    // host agents in-process, so their open turn is the liveness evidence;
    // agy, Codex and MiniMax Code settle a session whose CLI idles nearby.
    return (await probeSessionTailActivity(info.provider, info.sessionFilePath))
      .turn;
  }

  /**
   * Log-only liveness is provisional: a crashed host leaves the same unfinished
   * tail behind forever. File changes refresh `lastActivity`; once they stop for
   * the stale window, the tail can no longer keep ownership alive by itself.
   */
  private recordRuntimeOwnership(
    sessionId: string,
    runtimeProcess:
      | {
          projectId: UrlProjectId;
          state?: AgentActivity;
          hasPendingBackgroundWork?: boolean;
          lastTurnOutcome?: ProcessTurnOutcome;
        }
      | null
      | undefined,
  ): void {
    if (runtimeProcess) {
      this.runtimeOwnedSessions.add(sessionId);
      this.runtimeOwnedDetails.set(sessionId, {
        state: runtimeProcess.state,
        hasPendingBackgroundWork: runtimeProcess.hasPendingBackgroundWork,
        lastTurnOutcome: runtimeProcess.lastTurnOutcome,
      });
    } else {
      this.runtimeOwnedSessions.delete(sessionId);
      this.runtimeOwnedDetails.delete(sessionId);
    }
  }

  private async hasRecentLiveTurnEvidence(
    info: ExternalSessionInfo,
    activity?: SessionTailActivity,
  ): Promise<boolean> {
    if (Date.now() - info.lastActivity.getTime() >= this.piInFlightStaleMs) {
      if (info.provider === "agy" && info.sessionFilePath) {
        const brainMatch =
          /^(.*)[\\/]brain[\\/]([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[\\/]|$)/iu.exec(
            info.sessionFilePath,
          );
        if (brainMatch?.[1] && brainMatch[2]) {
          const record = await findAgySessionRecord(brainMatch[2], {
            dataDir: brainMatch[1],
          });
          if (
            record?.status === "CASCADE_RUN_STATUS_RUNNING" &&
            Date.now() - record.updatedAtMs < 30 * 60_000
          ) {
            return (
              (activity ?? (await this.getTailActivity(info))) === "in-flight"
            );
          }
        }
      }
      return false;
    }
    return (activity ?? (await this.getTailActivity(info))) === "in-flight";
  }

  private enqueueSessionParse(
    sessionId: string,
    info: ExternalSessionCandidate,
  ): void {
    if (!this.getSessionSummary) return;

    const getSessionSummary = this.getSessionSummary;
    this.sessionParser.enqueue(sessionId, async () => {
      const project = await this.resolveProjectForSession(info);
      if (!project) return null;
      return getSessionSummary(sessionId, project.id as UrlProjectId);
    });
  }

  private markExternal(
    sessionId: string,
    info: ExternalSessionCandidate,
  ): void {
    const now = new Date();
    const existing = this.externalSessions.get(sessionId);

    if (existing) {
      // Update last activity and reset timer
      clearTimeout(existing.timeoutId);
      if (existing.validationTimeoutId) {
        clearTimeout(existing.validationTimeoutId);
      }
      existing.lastActivity = now;
      existing.sessionFilePath =
        info.sessionFilePath ?? existing.sessionFilePath;
      const previousActivity = existing.activity;
      existing.activity =
        info.provider === "dsh"
          ? (info.activity ?? "in-turn")
          : (info.activity ?? existing.activity);
      if (existing.activity !== previousActivity) {
        // A dsh approval or question opening/closing changes what the
        // session list should show without changing ownership.
        void this.emitOwnershipChangeByInfo(sessionId, existing, {
          owner: "external",
        });
      }
      existing.timeoutId = this.createDecayTimeout(sessionId);
      existing.validationTimeoutId =
        this.createProcessValidationTimeout(sessionId);
      // Always parse to detect changes (title, messageCount)
      this.enqueueSessionParse(sessionId, info);
    } else {
      // New external session
      const externalInfo: ExternalSessionInfo = {
        detectedAt: now,
        lastActivity: now,
        dirProjectId: info.dirProjectId,
        projectId: info.projectId,
        provider: info.provider,
        activity: info.activity,
        sessionFilePath: info.sessionFilePath,
        timeoutId: this.createDecayTimeout(sessionId),
        validationTimeoutId: null,
      };
      externalInfo.validationTimeoutId =
        this.createProcessValidationTimeout(sessionId);
      this.externalSessions.set(sessionId, externalInfo);

      // Queue session parsing - batched to prevent OOM from bulk file operations
      this.enqueueSessionParse(sessionId, externalInfo);

      // Emit ownership change event
      void this.emitOwnershipChangeByInfo(sessionId, externalInfo, {
        owner: "external",
      });
    }
  }

  private removeExternal(sessionId: string): void {
    const existing = this.externalSessions.get(sessionId);
    if (existing) {
      clearTimeout(existing.timeoutId);
      if (existing.validationTimeoutId) {
        clearTimeout(existing.validationTimeoutId);
      }
      this.externalSessions.delete(sessionId);

      // Emit ownership change event
      void this.emitOwnershipChangeByInfo(sessionId, existing, {
        owner: "none",
      });
    }
  }

  private createDecayTimeout(sessionId: string): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      void this.handleDecayTimeout(sessionId);
    }, this.decayMs);
  }

  private async handleDecayTimeout(sessionId: string): Promise<void> {
    const info = this.externalSessions.get(sessionId);
    if (!info) return;

    const [activeExternalProcess, tailActivity] = await Promise.all([
      this.checkExternalProcessForInfo(info),
      this.getTailActivity(info),
    ]);
    if (tailActivity === "settled") {
      this.removeExternal(sessionId);
      return;
    }
    // A long thinking phase writes nothing to the log, so decay must also ask
    // whether the last recorded turn ever finished before retiring a session.
    if (
      activeExternalProcess === true ||
      (await this.hasRecentLiveTurnEvidence(info, tailActivity))
    ) {
      info.timeoutId = this.createDecayTimeout(sessionId);
      return;
    }

    this.removeExternal(sessionId);
  }

  private createProcessValidationTimeout(
    sessionId: string,
  ): ReturnType<typeof setTimeout> | null {
    if (this.processValidationMs <= 0) return null;

    return setTimeout(() => {
      void this.validateExternalProcess(sessionId);
    }, this.processValidationMs);
  }

  private async validateExternalProcess(sessionId: string): Promise<void> {
    const info = this.externalSessions.get(sessionId);
    if (!info) return;

    const [activeExternalProcess, tailActivity] = await Promise.all([
      this.checkExternalProcessForInfo(info),
      this.getTailActivity(info),
    ]);
    if (tailActivity === "settled") {
      this.removeExternal(sessionId);
      return;
    }
    if (
      activeExternalProcess === false &&
      !(await this.hasRecentLiveTurnEvidence(info, tailActivity))
    ) {
      this.removeExternal(sessionId);
      return;
    }

    // Re-arm while the session still looks active. A log-evidenced session must
    // keep validating too, otherwise it would only ever be retired by decay.
    if (this.externalSessions.has(sessionId)) {
      info.validationTimeoutId = this.createProcessValidationTimeout(sessionId);
    }
  }

  private async checkExternalProcessForInfo(
    info: ExternalSessionCandidate,
  ): Promise<boolean | null> {
    const project = await this.resolveProjectForSession(info);
    if (!project?.path) return null;

    const localPids = this.supervisor
      .getAllProcesses()
      .map((process) => process.pid)
      .filter((pid): pid is number => typeof pid === "number");
    const runtimeProcesses = await this.listRuntimeProcesses?.().catch(
      () => undefined,
    );
    const runtimePids = (runtimeProcesses ?? [])
      .map((process) => process.pid)
      .filter((pid): pid is number => typeof pid === "number");
    const excludePids = [...new Set([...localPids, ...runtimePids])];

    return this.externalProcessProbe({
      provider: info.provider,
      projectPath: project.path,
      excludePids,
    });
  }

  private async emitOwnershipChangeByInfo(
    sessionId: string,
    info: ExternalSessionInfo,
    ownership: SessionOwnership,
  ): Promise<void> {
    if (info.projectId) {
      const event: SessionStatusEvent = {
        type: "session-status-changed",
        sessionId,
        projectId: info.projectId,
        ownership,
        ...(ownership.owner === "external" && info.activity
          ? { activity: info.activity }
          : {}),
        timestamp: new Date().toISOString(),
      };
      this.eventBus.emit(event);
      return;
    }

    if (!info.dirProjectId) return;

    // Convert directory format to URL format for events
    const project = await this.scanner.getProjectBySessionDirSuffix(
      info.dirProjectId,
    );
    if (!project) {
      this.warnMissingProject(
        "Cannot emit ownership change",
        info.dirProjectId,
      );
      return;
    }

    const event: SessionStatusEvent = {
      type: "session-status-changed",
      sessionId,
      projectId: project.id,
      ownership,
      ...(ownership.owner === "external" && info.activity
        ? { activity: info.activity }
        : {}),
      timestamp: new Date().toISOString(),
    };

    // Emit through EventBus so it gets broadcast via SSE
    this.eventBus.emit(event);
  }

  private async resolveProjectForSession(info: {
    provider: FileChangeEvent["provider"];
    dirProjectId?: DirProjectId;
    projectId?: UrlProjectId;
  }): Promise<Pick<Project, "id" | "path"> | null> {
    if (info.projectId) {
      const project = await this.scanner.getProject(info.projectId);
      if (project) {
        return { id: project.id as UrlProjectId, path: project.path };
      }
      try {
        return {
          id: info.projectId,
          path: decodeProjectId(info.projectId),
        };
      } catch {
        return null;
      }
    }
    if (!info.dirProjectId) return null;
    const project = await this.scanner.getProjectBySessionDirSuffix(
      info.dirProjectId,
    );
    if (!project) {
      this.warnMissingProject("Cannot emit session-created", info.dirProjectId);
      return null;
    }
    return { id: project.id as UrlProjectId, path: project.path };
  }

  private warnMissingProject(reason: string, dirProjectId: DirProjectId): void {
    const key = `${reason}:${dirProjectId}`;
    const now = Date.now();
    const lastWarnedAt = this.missingProjectWarningTimestamps.get(key) ?? 0;
    if (now - lastWarnedAt < MISSING_PROJECT_WARNING_INTERVAL_MS) return;

    this.missingProjectWarningTimestamps.set(key, now);
    console.warn(
      `[ExternalSessionTracker] ${reason} - project not found: ${dirProjectId}`,
    );
  }
}
