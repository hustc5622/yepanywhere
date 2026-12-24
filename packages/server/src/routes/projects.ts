import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  type BackgroundWorkItem,
  type PermissionMode,
  type ProjectGitFetchResponse,
  type ProjectGitFetchResult,
  type ProjectGitStatusSummary,
  type UrlProjectId,
  isUrlProjectId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { listActiveBridgeSessionViews } from "../bridge-common/multi.js";
import type { BridgeSessionView as CommonBridgeSessionView } from "../bridge-common/types.js";
import type { CodexBridgeController } from "../codex-bridge/types.js";
import type { CodexSessionCatalog } from "../codex-history/CodexSessionCatalog.js";
import { GitRemoteFetcher } from "../git-remote-fetch.js";
import { GitStatusSummaryCache } from "../git-status-summary.js";
import type { SessionIndexService } from "../indexes/index.js";
import type {
  ProjectMetadataService,
  SessionMetadataService,
} from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import type { AgySessionScanner } from "../projects/agy-scanner.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import type { CursorSessionScanner } from "../projects/cursor-scanner.js";
import type { DshSessionScanner } from "../projects/dsh-scanner.js";
import type { GeminiSessionScanner } from "../projects/gemini-scanner.js";
import type { McodeSessionScanner } from "../projects/mcode-scanner.js";
import { canonicalizeProjectPath, isAbsolutePath } from "../projects/paths.js";
import type { PiSessionScanner } from "../projects/pi-scanner.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { RuntimeController } from "../runtime/types.js";
import type { AgySessionReader } from "../sessions/agy-reader.js";
import type { CodexSessionReader } from "../sessions/codex-reader.js";
import type { DshSessionReader } from "../sessions/dsh-reader.js";
import type { GeminiSessionReader } from "../sessions/gemini-reader.js";
import type { McodeSessionReader } from "../sessions/mcode-reader.js";
import type { PiSessionReader } from "../sessions/pi-reader.js";
import {
  hydrateCodexSessionUsage,
  listSessionsAcrossProviders,
} from "../sessions/provider-resolution.js";
import { resolveSessionLifecycle } from "../sessions/session-lifecycle.js";
import {
  isBusyActivity,
  pendingInputTypeFromRequest,
} from "../sessions/session-runtime.js";
import type { ISessionReader } from "../sessions/types.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type {
  AgentActivity,
  PendingInputType,
  ProcessTurnOutcome,
  Project,
  SessionSummary,
} from "../supervisor/types.js";
import { buildProviderProjectCatalog } from "./provider-catalog.js";
import { ServerTimingRecorder } from "./server-timing.js";

const PROJECT_LIST_TIMING_NAMES = [
  "projectLookup",
  "bridgeView",
  "catalog",
  "sessionScan",
  "usage",
  "total",
] as const;

export interface ProjectsDeps {
  scanner: ProjectScanner;
  readerFactory: (project: Project) => ISessionReader;
  supervisor?: Supervisor;
  runtimeController?: RuntimeController;
  externalTracker?: ExternalSessionTracker;
  notificationService?: NotificationService;
  sessionMetadataService?: SessionMetadataService;
  /** ProjectMetadataService for persisting added projects */
  projectMetadataService?: ProjectMetadataService;
  sessionIndexService?: SessionIndexService;
  /** Optional override for project-list git summaries (primarily for tests). */
  gitStatusProvider?: (
    project: Project,
  ) => Promise<ProjectGitStatusSummary | null>;
  /** Optional override for user-triggered `git fetch` (primarily for tests). */
  gitRemoteFetcher?: GitRemoteFetcher;
  /** Codex scanner for checking if a project has Codex sessions */
  codexScanner?: CodexSessionScanner;
  /** Codex sessions directory (defaults to ~/.codex/sessions) */
  codexSessionsDir?: string;
  /** Optional shared Codex reader factory for cross-provider session lookups */
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
  codexSessionCatalog?: CodexSessionCatalog;
  /** Gemini scanner for checking if a project has Gemini sessions */
  geminiScanner?: GeminiSessionScanner;
  /** Gemini sessions directory (defaults to ~/.gemini/tmp) */
  geminiSessionsDir?: string;
  /** Optional shared Gemini reader factory for cross-provider session lookups */
  geminiReaderFactory?: (projectPath: string) => GeminiSessionReader;
  /** Pi scanner for checking if a project has Pi sessions */
  piScanner?: PiSessionScanner;
  piSessionsDir?: string;
  piReaderFactory?: (projectPath: string) => PiSessionReader;
  cursorScanner?: CursorSessionScanner;
  mcodeScanner?: McodeSessionScanner;
  agyScanner?: AgySessionScanner;
  dshScanner?: DshSessionScanner;
  mcodeReaderFactory?: (projectPath: string) => McodeSessionReader;
  agyReaderFactory?: (projectPath: string) => AgySessionReader;
  dshReaderFactory?: (projectPath: string) => DshSessionReader;
  /** Codex bridge for externally launched `codex --remote` sessions. */
  codexBridgeService?: CodexBridgeController;
}

interface ProjectActivityCounts {
  activeOwnedCount: number;
  activeExternalCount: number;
}

const MAX_DIRECTORY_BROWSE_RESULTS = 200;

interface DirectoryBrowseEntry {
  name: string;
  path: string;
  hidden: boolean;
}

/**
 * Expand the two home-relative forms accepted by the project form.
 *
 * Deliberately do not treat "~someone" as the current user's home. The
 * previous broad string replacement silently turned it into a different path.
 */
function expandHomePath(value: string): string {
  if (value === "~") return homedir();
  if (/^~[/\\]/.test(value)) {
    return join(homedir(), value.slice(2));
  }
  return value;
}

async function isBrowsableDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

interface OwnedProcessView {
  id: string;
  sessionId: string;
  projectId: UrlProjectId;
  startedAt: string;
  permissionMode?: PermissionMode;
  modeVersion?: number;
  provider: SessionSummary["provider"];
  state: AgentActivity;
  pendingInputType?: PendingInputType;
  hasPendingBackgroundWork?: boolean;
  backgroundWork?: BackgroundWorkItem[];
  lastTurnOutcome?: ProcessTurnOutcome;
}

async function loadOwnedProcessViews(
  deps: Pick<ProjectsDeps, "runtimeController" | "supervisor">,
): Promise<OwnedProcessView[]> {
  if (deps.runtimeController) {
    const processes = await deps.runtimeController.listProcessSnapshots();
    return processes.map((process) => {
      const pendingRequest = process.pendingInputRequest;
      return {
        id: process.id,
        sessionId: process.sessionId,
        projectId: process.projectId,
        startedAt: process.startedAt,
        permissionMode: process.permissionMode,
        modeVersion: process.modeVersion,
        provider: process.provider,
        state: process.state,
        pendingInputType: pendingInputTypeFromRequest(pendingRequest),
        hasPendingBackgroundWork: process.hasPendingBackgroundWork,
        ...(process.backgroundWork && process.backgroundWork.length > 0
          ? { backgroundWork: process.backgroundWork }
          : {}),
        lastTurnOutcome: process.lastTurnOutcome,
      };
    });
  }

  return (deps.supervisor?.getAllProcesses() ?? []).map((process) => {
    const pendingRequest = process.getPendingInputRequest();
    const backgroundWork =
      process.state.type === "idle" ? process.backgroundWork : undefined;
    return {
      id: process.id,
      sessionId: process.sessionId,
      projectId: process.projectId,
      startedAt: process.startedAt.toISOString(),
      permissionMode: process.permissionMode,
      modeVersion: process.modeVersion,
      provider: process.provider,
      state: process.state.type,
      pendingInputType: pendingInputTypeFromRequest(pendingRequest),
      hasPendingBackgroundWork: process.hasPendingBackgroundWork,
      ...(backgroundWork?.length ? { backgroundWork } : {}),
      lastTurnOutcome: process.lastTurnOutcome,
    };
  });
}

const PROJECT_GIT_STATUS_CONCURRENCY = 6;
const MAX_GIT_FETCH_PROJECTS = 30;

type BridgeSessionView = CommonBridgeSessionView;

/**
 * Live bridge sessions for the project list / project session list.
 *
 * Both routes only need "is this bridge session live right now", which the
 * bulk `/session-views` snapshot already answers per entry. This deliberately
 * stays a single bulk request per bridge: probing `/sessions/:id/active` per
 * session made `GET /api/projects` cost `1 + sessions x 2` sidecar requests,
 * and every one of those fanned out into upstream work.
 */
async function getActiveBridgeSessionViews(
  deps: Pick<ProjectsDeps, "codexBridgeService">,
): Promise<BridgeSessionView[]> {
  return listActiveBridgeSessionViews([deps.codexBridgeService]);
}

function mergeBridgeSessions(
  sessions: SessionSummary[],
  bridgeViews: BridgeSessionView[],
): SessionSummary[] {
  if (bridgeViews.length === 0) return sessions;

  const byId = new Map(sessions.map((session) => [session.id, session]));
  const existingIds = new Set(sessions.map((session) => session.id));
  for (const view of bridgeViews) {
    const existing = byId.get(view.session.id);
    byId.set(
      view.session.id,
      existing
        ? {
            ...view.session,
            ...existing,
            messageCount: view.session.messageCount,
            ownership: view.session.ownership,
            pendingInputType:
              view.session.pendingInputType ??
              view.pendingInputType ??
              existing.pendingInputType,
            activity:
              view.session.activity ?? view.activity ?? existing.activity,
            provider: view.session.provider,
            model: view.session.model ?? existing.model,
            source: view.session.source ?? existing.source,
          }
        : view.session,
    );
  }

  const bridgeOnly = bridgeViews
    .filter((view) => !existingIds.has(view.session.id))
    .map((view) => byId.get(view.session.id))
    .filter((session): session is SessionSummary => Boolean(session));
  const mergedExisting = sessions.map(
    (session) => byId.get(session.id) ?? session,
  );
  return [
    ...bridgeOnly.sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    ),
    ...mergedExisting,
  ];
}

/**
 * Get activity counts for all projects.
 * All counts are keyed by UrlProjectId (base64url format).
 */
async function getProjectActivityCounts(
  ownedProcesses: OwnedProcessView[],
  externalTracker: ExternalSessionTracker | undefined,
): Promise<Map<string, ProjectActivityCounts>> {
  const counts = new Map<string, ProjectActivityCounts>();

  for (const process of ownedProcesses) {
    const existing = counts.get(process.projectId) || {
      activeOwnedCount: 0,
      activeExternalCount: 0,
    };
    existing.activeOwnedCount++;
    counts.set(process.projectId, existing);
  }

  // Count external sessions - convert to UrlProjectId for consistent keys
  if (externalTracker) {
    const ownedSessionIds = new Set(
      ownedProcesses.map((process) => process.sessionId),
    );
    for (const sessionId of externalTracker.getExternalSessions()) {
      if (ownedSessionIds.has(sessionId)) continue;
      const info =
        await externalTracker.getExternalSessionInfoWithUrlId(sessionId);
      if (info) {
        const existing = counts.get(info.projectId) || {
          activeOwnedCount: 0,
          activeExternalCount: 0,
        };
        existing.activeExternalCount++;
        counts.set(info.projectId, existing);
      }
    }
  }

  return counts;
}

function withFetchError(
  summary: ProjectGitStatusSummary | null,
  fetchError: string | null,
): ProjectGitStatusSummary | null {
  if (!summary?.isGitRepo) return summary;
  return { ...summary, fetchError };
}

async function getProjectGitStatusSummaries(
  projects: Project[],
  provider: (project: Project) => Promise<ProjectGitStatusSummary | null>,
): Promise<Map<string, ProjectGitStatusSummary | null>> {
  const summaries = new Map<string, ProjectGitStatusSummary | null>();
  let nextIndex = 0;

  async function worker() {
    while (nextIndex < projects.length) {
      const index = nextIndex;
      nextIndex++;
      const project = projects[index];
      if (!project) continue;

      try {
        summaries.set(project.id, await provider(project));
      } catch {
        summaries.set(project.id, null);
      }
    }
  }

  const workerCount = Math.min(PROJECT_GIT_STATUS_CONCURRENCY, projects.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  return summaries;
}

export function createProjectsRoutes(deps: ProjectsDeps): Hono {
  const routes = new Hono();

  // Shared across all requests to this route instance so the short TTL +
  // single-flight cache actually collapses repeated `GET /api/projects` polls
  // into one git invocation per project. Tests can bypass it via
  // `deps.gitStatusProvider`.
  const gitStatusCache = new GitStatusSummaryCache();
  const gitRemoteFetcher = deps.gitRemoteFetcher ?? new GitRemoteFetcher();

  /**
   * Get owned sessions for a project that might not be in the file list yet.
   * New sessions may not have user/assistant messages written to disk yet.
   */
  function getOwnedSessionsForProject(
    projectId: string,
    ownedProcesses: OwnedProcessView[],
  ): Map<string, SessionSummary> {
    const ownedSessions = new Map<string, SessionSummary>();

    for (const process of ownedProcesses) {
      if (process.projectId === projectId) {
        const now = new Date().toISOString();
        ownedSessions.set(process.sessionId, {
          id: process.sessionId,
          projectId: process.projectId,
          title: null, // Title will be populated once file has content
          fullTitle: null,
          createdAt: process.startedAt,
          updatedAt: now,
          messageCount: 0,
          ownership: {
            owner: "self",
            processId: process.id,
            permissionMode: process.permissionMode,
            modeVersion: process.modeVersion,
          },
          provider: process.provider,
        });
      }
    }

    return ownedSessions;
  }

  /**
   * Add missing owned sessions to the session list.
   * Newly created sessions may not have user/assistant messages written yet,
   * but we should still show them in the list if we own the process.
   */
  function addMissingOwnedSessions(
    sessions: SessionSummary[],
    projectId: string,
    ownedProcesses: OwnedProcessView[],
  ): SessionSummary[] {
    const ownedSessions = getOwnedSessionsForProject(projectId, ownedProcesses);
    if (ownedSessions.size === 0) return sessions;

    // Check which owned sessions are already in the list. A collapsed
    // edit-fork family lists one member; its other members are present too.
    const existingIds = new Set(
      sessions.flatMap((s) => [s.id, ...(s.forkFamilySessionIds ?? [])]),
    );

    // Add missing owned sessions at the beginning (they're new)
    const missingSessions: SessionSummary[] = [];
    for (const [sessionId, summary] of ownedSessions) {
      if (!existingIds.has(sessionId)) {
        missingSessions.push(summary);
      }
    }

    return [...missingSessions, ...sessions];
  }

  // Helper to enrich sessions with real status, notification state, and metadata
  function enrichSessions(
    sessions: SessionSummary[],
    ownedProcesses: OwnedProcessView[],
  ): SessionSummary[] {
    const processBySessionId = new Map(
      ownedProcesses.map((process) => [process.sessionId, process]),
    );
    return sessions.map((session) => {
      const process = processBySessionId.get(session.id);
      const isExternal = deps.externalTracker?.isExternal(session.id) ?? false;

      // Same arbitration as the global list and the session detail.
      const lifecycle = resolveSessionLifecycle({
        process: process
          ? {
              ...process,
              pendingInputRequest: process.pendingInputType
                ? { type: process.pendingInputType }
                : null,
            }
          : null,
        externalActive: isExternal,
        externalActivity: isExternal
          ? deps.externalTracker?.getExternalActivity?.(session.id)
          : undefined,
        fallbackOwnership: session.ownership,
        persistedLastTurnStatus: session.lastTurnStatus,
        persistedInterrupted: session.interrupted,
      });
      const ownership = lifecycle.runtime.ownership;
      const pendingInputType = process
        ? process.pendingInputType
        : session.pendingInputType;
      const activity = process
        ? isBusyActivity(lifecycle.runtime.activity)
          ? lifecycle.runtime.activity
          : undefined
        : isExternal
          ? lifecycle.runtime.activity
          : session.activity;

      // Get last seen and unread status
      const lastSeenEntry = deps.notificationService?.getLastSeen(session.id);
      const lastSeenAt = lastSeenEntry?.timestamp;
      const hasUnread = deps.notificationService
        ? deps.notificationService.hasUnread(session.id, session.updatedAt)
        : undefined;

      // Get session metadata (custom title, AI title, archived, starred)
      const metadata = deps.sessionMetadataService?.getMetadata(session.id);
      const customTitle = metadata?.customTitle ?? session.customTitle;
      const aiTitle = metadata?.aiTitle ?? session.aiTitle;
      const isArchived = metadata?.isArchived ?? session.isArchived;
      const isStarred = metadata?.isStarred ?? session.isStarred;

      return {
        ...session,
        ownership,
        pendingInputType,
        activity,
        runtime: lifecycle.runtime,
        lastTurnStatus: lifecycle.visibleLastTurnStatus,
        interrupted:
          ownership.owner === "none" ? session.interrupted : undefined,
        lastSeenAt,
        hasUnread,
        customTitle,
        aiTitle,
        isArchived,
        isStarred,
      };
    });
  }

  // GET /api/projects - List all projects
  routes.get("/", async (c) => {
    const requestStartedAt = performance.now();
    const serverTiming = new ServerTimingRecorder(PROJECT_LIST_TIMING_NAMES);
    const rawProjects = await serverTiming.measure("projectLookup", () =>
      deps.scanner.listProjects(),
    );
    const gitStatusProvider =
      deps.gitStatusProvider ??
      ((project: Project) => gitStatusCache.get(project.path));
    const [ownedProcesses, gitStatusSummaries, activeBridgeViews] =
      await Promise.all([
        loadOwnedProcessViews(deps),
        getProjectGitStatusSummaries(rawProjects, gitStatusProvider),
        serverTiming.measure("bridgeView", () =>
          getActiveBridgeSessionViews(deps),
        ),
      ]);
    const activityCounts = await getProjectActivityCounts(
      ownedProcesses,
      deps.externalTracker,
    );
    for (const view of activeBridgeViews) {
      const existing = activityCounts.get(view.session.projectId) || {
        activeOwnedCount: 0,
        activeExternalCount: 0,
      };
      existing.activeExternalCount++;
      activityCounts.set(view.session.projectId, existing);
    }

    // Enrich projects with active counts (all keyed by UrlProjectId now)
    const projects = rawProjects.map((project) => {
      const counts = activityCounts.get(project.id);
      return {
        ...project,
        activeOwnedCount: counts?.activeOwnedCount ?? 0,
        activeExternalCount: counts?.activeExternalCount ?? 0,
        gitStatus: withFetchError(
          gitStatusSummaries.get(project.id) ?? null,
          gitRemoteFetcher.getError(project.path),
        ),
      };
    });

    // Sort by lastActivity descending (most recent first), nulls last
    projects.sort((a, b) => {
      if (!a.lastActivity && !b.lastActivity) return 0;
      if (!a.lastActivity) return 1;
      if (!b.lastActivity) return -1;
      return (
        new Date(b.lastActivity).getTime() - new Date(a.lastActivity).getTime()
      );
    });

    serverTiming.set("total", performance.now() - requestStartedAt);
    c.header("Server-Timing", serverTiming.headerValue());
    return c.json({ projects });
  });

  // GET /api/projects/directories - Browse directories for path completion.
  // This static route must stay before /:projectId so "directories" is not
  // interpreted as a project ID.
  routes.get("/directories", async (c) => {
    const rawPath = c.req.query("path")?.trim() ?? "";
    const includeHidden = c.req.query("includeHidden") === "true";
    const requestedPath = expandHomePath(rawPath || "~");

    if (!isAbsolutePath(requestedPath)) {
      return c.json({ error: "Path must be absolute" }, 400);
    }

    const resolvedPath = resolve(requestedPath);
    const requestedIsDirectory = await isBrowsableDirectory(resolvedPath);
    const browsePath = requestedIsDirectory
      ? resolvedPath
      : dirname(resolvedPath);
    const namePrefix = requestedIsDirectory ? "" : basename(resolvedPath);

    if (!(await isBrowsableDirectory(browsePath))) {
      return c.json({ error: "Directory not found" }, 404);
    }

    let entries: Dirent[];
    try {
      entries = await readdir(browsePath, { withFileTypes: true });
    } catch {
      return c.json({ error: "Directory cannot be read" }, 403);
    }

    const normalizedPrefix = namePrefix.toLocaleLowerCase();
    const candidates = entries.filter((entry) => {
      if (
        !includeHidden &&
        !namePrefix.startsWith(".") &&
        entry.name.startsWith(".")
      ) {
        return false;
      }
      return entry.name.toLocaleLowerCase().startsWith(normalizedPrefix);
    });

    const directoryEntries = (
      await Promise.all(
        candidates.map(async (entry): Promise<DirectoryBrowseEntry | null> => {
          const entryPath = join(browsePath, entry.name);
          const isDirectory =
            entry.isDirectory() ||
            (entry.isSymbolicLink() && (await isBrowsableDirectory(entryPath)));
          if (!isDirectory) return null;
          return {
            name: entry.name,
            path: canonicalizeProjectPath(entryPath),
            hidden: entry.name.startsWith("."),
          };
        }),
      )
    )
      .filter((entry): entry is DirectoryBrowseEntry => entry !== null)
      .sort((a, b) =>
        a.name.localeCompare(b.name, undefined, {
          numeric: true,
          sensitivity: "base",
        }),
      );

    const canonicalPath = canonicalizeProjectPath(browsePath);
    const canonicalParent = canonicalizeProjectPath(dirname(browsePath));
    const directories = directoryEntries.slice(0, MAX_DIRECTORY_BROWSE_RESULTS);

    return c.json({
      path: canonicalPath,
      parent: canonicalParent === canonicalPath ? null : canonicalParent,
      home: canonicalizeProjectPath(homedir()),
      directories,
      exact: requestedIsDirectory,
      truncated: directoryEntries.length > directories.length,
    });
  });

  // POST /api/projects/git/fetch - Fetch remotes for the given projects so
  // ahead/behind counts reflect commits pushed by others. Only runs on an
  // explicit user refresh; project list polls never touch the network.
  routes.post("/git/fetch", async (c) => {
    let body: { projectIds?: unknown };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const rawIds = body.projectIds;
    if (
      !Array.isArray(rawIds) ||
      !rawIds.every((id): id is string => typeof id === "string")
    ) {
      return c.json({ error: "projectIds must be an array of strings" }, 400);
    }
    const projectIds = [...new Set(rawIds)];
    if (projectIds.length > MAX_GIT_FETCH_PROJECTS) {
      return c.json(
        { error: `At most ${MAX_GIT_FETCH_PROJECTS} projects per request` },
        400,
      );
    }
    if (!projectIds.every((id) => isUrlProjectId(id))) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const projects = await Promise.all(
      projectIds.map(async (projectId) => ({
        projectId,
        project: await deps.scanner.getProject(projectId),
      })),
    );
    const paths = projects.flatMap(({ project }) =>
      project ? [project.path] : [],
    );
    const outcomes = await gitRemoteFetcher.fetchPaths(paths);
    for (const path of paths) {
      gitStatusCache.invalidate(path);
    }

    const results: ProjectGitFetchResult[] = projects.map(
      ({ projectId, project }) => {
        const outcome = project ? outcomes.get(project.path) : undefined;
        if (!outcome) return { projectId, status: "not-git" };
        return {
          projectId,
          status: outcome.status,
          ...(outcome.error ? { error: outcome.error } : {}),
        };
      },
    );
    return c.json({ results } satisfies ProjectGitFetchResponse);
  });

  // GET /api/projects/:projectId - Get project info
  routes.get("/:projectId", async (c) => {
    const projectId = c.req.param("projectId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    // Use getOrCreateProject to support new projects without sessions yet
    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }

    return c.json({ project });
  });

  // POST /api/projects - Add a project by path
  // Validates the path exists on disk and returns project info
  routes.post("/", async (c) => {
    let body: { path: string };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (!body.path || typeof body.path !== "string") {
      return c.json({ error: "path is required" }, 400);
    }

    // Normalize path (remove trailing slashes, expand ~)
    let normalizedPath = expandHomePath(body.path.trim());
    // Remove trailing slash/backslash
    if (normalizedPath.length > 1 && /[/\\]$/.test(normalizedPath)) {
      normalizedPath = normalizedPath.slice(0, -1);
    }
    normalizedPath = canonicalizeProjectPath(normalizedPath);

    // Validate path is absolute
    if (!isAbsolutePath(normalizedPath)) {
      return c.json({ error: "Path must be absolute" }, 400);
    }

    // Create projectId and try to get/create the project
    const projectId = toUrlProjectId(normalizedPath);
    const project = await deps.scanner.getOrCreateProject(projectId);

    if (!project) {
      return c.json(
        { error: "Path does not exist or is not a directory" },
        404,
      );
    }

    // Persist the project so it appears in future listings
    if (deps.projectMetadataService) {
      await deps.projectMetadataService.addProject(projectId, normalizedPath);
      deps.scanner.invalidateCache();
    }

    return c.json({ project });
  });

  // GET /api/projects/:projectId/sessions - List sessions
  routes.get("/:projectId/sessions", async (c) => {
    const requestStartedAt = performance.now();
    const serverTiming = new ServerTimingRecorder(PROJECT_LIST_TIMING_NAMES);
    const projectId = c.req.param("projectId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(projectId)) {
      c.header("Server-Timing", serverTiming.headerValue());
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    // Use getOrCreateProject to support new projects without sessions yet
    const project = await serverTiming.measure("projectLookup", () =>
      deps.scanner.getOrCreateProject(projectId),
    );
    if (!project) {
      serverTiming.set("total", performance.now() - requestStartedAt);
      c.header("Server-Timing", serverTiming.headerValue());
      return c.json({ error: "Project not found" }, 404);
    }

    const providerCatalog = await serverTiming.measure("catalog", () =>
      buildProviderProjectCatalog({
        projects: [project],
        codexScanner: deps.codexScanner,
        geminiScanner: deps.geminiScanner,
        piScanner: deps.piScanner,
        cursorScanner: deps.cursorScanner,
        mcodeScanner: deps.mcodeScanner,
        agyScanner: deps.agyScanner,
        dshScanner: deps.dshScanner,
        codexSessionCatalog: deps.codexSessionCatalog,
      }),
    );
    let sessions = await serverTiming.measure("sessionScan", () =>
      listSessionsAcrossProviders(
        project,
        {
          readerFactory: deps.readerFactory,
          sessionMetadataService: deps.sessionMetadataService,
          sessionIndexService: deps.sessionIndexService,
          codexSessionsDir: deps.codexSessionsDir,
          codexReaderFactory: deps.codexReaderFactory,
          geminiSessionsDir: deps.geminiSessionsDir,
          geminiReaderFactory: deps.geminiReaderFactory,
          geminiHashToCwd: providerCatalog.geminiHashToCwd,
          piSessionsDir: deps.piSessionsDir,
          piReaderFactory: deps.piReaderFactory,
          mcodeReaderFactory: deps.mcodeReaderFactory,
          agyReaderFactory: deps.agyReaderFactory,
          dshReaderFactory: deps.dshReaderFactory,
        },
        providerCatalog,
      ),
    );

    const activeBridgeViews = (
      await serverTiming.measure("bridgeView", () =>
        getActiveBridgeSessionViews(deps),
      )
    ).filter((view) => view.session.projectId === projectId);
    sessions = mergeBridgeSessions(sessions, activeBridgeViews);

    // Add missing owned sessions (new sessions that don't have user/assistant messages yet)
    const ownedProcesses = await loadOwnedProcessViews(deps);
    sessions = addMissingOwnedSessions(sessions, projectId, ownedProcesses);
    const bridgedIds = new Set(
      activeBridgeViews.map((view) => view.session.id),
    );
    const publicSessions = enrichSessions(sessions, ownedProcesses).map(
      (session) => {
        if (
          bridgedIds.has(session.id) ||
          !providerCatalog.codexUnknownMessageCountIds?.has(session.id)
        ) {
          return session;
        }
        const { messageCount: _unknownCount, ...withoutUnknownCount } = session;
        return withoutUnknownCount;
      },
    );

    await serverTiming.measure("usage", () =>
      hydrateCodexSessionUsage(
        publicSessions,
        [project],
        deps,
        providerCatalog.codexUnknownMessageCountIds,
      ),
    );
    serverTiming.set("total", performance.now() - requestStartedAt);
    c.header("Server-Timing", serverTiming.headerValue());
    return c.json({ sessions: publicSessions });
  });

  return routes;
}
