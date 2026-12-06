import { basename, dirname, resolve } from "node:path";
import {
  type AgentMapping,
  type ContextUsage,
  type CursorSessionContent,
  type CursorTranscriptMessage,
  SESSION_TITLE_MAX_LENGTH,
  type SessionLastTurnStatus,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { canonicalizeProjectPath } from "../projects/paths.js";
import { cursorStreamError } from "../sdk/providers/cursor-errors.js";
import type { SessionSummary } from "../supervisor/types.js";
import {
  CURSOR_ACP_SESSIONS_DIR,
  CURSOR_CHATS_DIR,
  type CursorMultiSourceOptions,
  type CursorSessionLocation,
  findCursorSessionLocation,
  isPathSafeCursorSessionId,
  listCursorSessionLocations,
  resolveCursorHostDaemonDirs,
  resolveCursorHostSessionsDirs,
  resolveCursorSourceRoots,
} from "./cursor-host-store.js";
import { readCursorSessionDir } from "./cursor-store.js";
import type {
  GetSessionOptions,
  ISessionReader,
  LoadedSession,
  SessionFileEntry,
} from "./types.js";
import { createSessionQuestion } from "./user-questions.js";

export {
  CURSOR_ACP_SESSIONS_DIR,
  CURSOR_CHATS_DIR,
  resolveCursorHostDaemonDirs,
  resolveCursorHostSessionsDirs,
};

const CURSOR_SESSION_FILES = new Set([
  "store.db",
  "store.db-wal",
  "store.db-shm",
  "session.sqlite",
  "session.sqlite-wal",
  "session.sqlite-shm",
  "meta.json",
]);

const CURSOR_ROOT_DIR_NAMES = new Set([
  "acp-sessions",
  "sessions",
  "chats",
  ".",
]);

/** Session id is the parent directory of store.db, session.sqlite, its WAL, or meta.json. */
export function cursorSessionIdFromWatchPath(filePath: string): string | null {
  if (!CURSOR_SESSION_FILES.has(basename(filePath))) return null;
  const sessionId = basename(dirname(filePath));
  if (
    !sessionId ||
    CURSOR_ROOT_DIR_NAMES.has(sessionId) ||
    !isPathSafeCursorSessionId(sessionId)
  ) {
    return null;
  }
  return sessionId;
}

/**
 * Change fingerprint for the session index. Pinning in Cursor App rewrites only
 * the daemon `meta.json`, which may belong to a sibling source (a chat Yep
 * already mirrored into `acp-sessions`). Folding the pin bit into the size
 * makes those toggles invalidate cached summaries without moving `mtime`,
 * which would reorder the session as if it had new activity.
 */
function cursorLocationStats(location: CursorSessionLocation): {
  mtime: number;
  size: number;
} {
  return {
    mtime: location.mtime,
    size: location.size + (location.pinnedAtMs !== undefined ? 1 : 0),
  };
}

export interface CursorSessionReaderOptions {
  sessionsDir?: string;
  hostDaemonDirs?: string[];
  chatsDir?: string | null;
  projectPath?: string;
}

export class CursorSessionReader implements ISessionReader {
  private readonly sessionsDir: string;
  private readonly hostDaemonDirs: string[] | undefined;
  private readonly chatsDir: string | null | undefined;
  private readonly projectPath: string | undefined;

  constructor(options: CursorSessionReaderOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? CURSOR_ACP_SESSIONS_DIR;
    this.hostDaemonDirs = options.hostDaemonDirs;
    this.chatsDir = options.chatsDir;
    this.projectPath = options.projectPath
      ? canonicalizeProjectPath(options.projectPath)
      : undefined;
  }

  private sourceOptions(
    overrideSessionsDir?: string,
  ): CursorMultiSourceOptions {
    if (
      overrideSessionsDir &&
      resolve(overrideSessionsDir) !== resolve(this.sessionsDir)
    ) {
      return {
        sessionsDir: overrideSessionsDir,
        hostDaemonDirs: [],
        chatsDir: null,
        projectPath: this.projectPath,
      };
    }
    return {
      sessionsDir: this.sessionsDir,
      hostDaemonDirs: this.hostDaemonDirs,
      chatsDir: this.chatsDir,
      projectPath: this.projectPath,
    };
  }

  async listSessions(projectId: UrlProjectId): Promise<SessionSummary[]> {
    const sessions = await this.loadProjectSessions();
    return sessions.map((session) => toSummary(session, projectId));
  }

  async getSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<SessionSummary | null> {
    const session = await this.loadOne(sessionId);
    return session ? toSummary(session, projectId) : null;
  }

  async getSession(
    sessionId: string,
    projectId: UrlProjectId,
    _afterMessageId?: string,
    _options?: GetSessionOptions,
  ): Promise<LoadedSession | null> {
    const session = await this.loadOne(sessionId);
    if (!session) return null;
    const summary = toSummary(session, projectId);
    const content: CursorSessionContent = { messages: session.messages };
    return {
      summary,
      data: { provider: "cursor", session: content },
    };
  }

  async getSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<{ summary: SessionSummary; mtime: number; size: number } | null> {
    const stats = await this.getSessionFileStats(sessionId);
    if (!stats) return null;
    if (stats.mtime === cachedMtime && stats.size === cachedSize) return null;
    const summary = await this.getSessionSummary(sessionId, projectId);
    if (!summary) return null;
    return { summary, ...stats };
  }

  async getAgentMappings(_sessionId?: string): Promise<AgentMapping[]> {
    return [];
  }

  async getAgentSession(_agentId: string, _sessionId?: string): Promise<null> {
    return null;
  }

  async getSessionFilePath(sessionId: string): Promise<string | null> {
    const location = await findCursorSessionLocation(
      sessionId,
      this.sourceOptions(),
    );
    return location?.dbPath ?? null;
  }

  async getSessionFileStats(
    sessionId: string,
  ): Promise<{ mtime: number; size: number } | null> {
    const location = await findCursorSessionLocation(
      sessionId,
      this.sourceOptions(),
    );
    return location ? cursorLocationStats(location) : null;
  }

  async listSessionFiles(sessionDir: string): Promise<SessionFileEntry[]> {
    const locations = await listCursorSessionLocations(
      this.sourceOptions(sessionDir),
    );
    return locations.map((loc) => ({
      sessionId: loc.sessionId,
      filePath: loc.dbPath,
      ...cursorLocationStats(loc),
    }));
  }

  getIndexScopeKey(sessionDir: string): string {
    const roots = resolveCursorSourceRoots(this.sourceOptions(sessionDir));
    const version =
      roots.hostDaemonDirs.length > 0 || roots.chatsDir !== null
        ? "multi-source-v3"
        : "turn-status-v1";
    return `cursor::${sessionDir}::${this.projectPath ?? "*"}::${version}`;
  }

  private async loadOne(sessionId: string) {
    const location = await findCursorSessionLocation(
      sessionId,
      this.sourceOptions(),
    );
    if (!location) return null;
    const session = await readCursorSessionDir(location.sessionDir, {
      allowMissingMeta: location.kind === "chat",
      fallbackCwd: location.cwd,
    });
    if (!session || session.isArchived || !this.matchesProject(session.cwd)) {
      return null;
    }
    return { ...session, pinnedAtMs: location.pinnedAtMs };
  }

  private async loadProjectSessions() {
    const locations = await listCursorSessionLocations(this.sourceOptions());
    const sessions = [];
    for (const location of locations) {
      const session = await readCursorSessionDir(location.sessionDir, {
        allowMissingMeta: location.kind === "chat",
        fallbackCwd: location.cwd,
      });
      if (session && !session.isArchived && this.matchesProject(session.cwd)) {
        sessions.push({ ...session, pinnedAtMs: location.pinnedAtMs });
      }
    }
    return sessions.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private matchesProject(cwd: string): boolean {
    if (!this.projectPath) return true;
    return canonicalizeProjectPath(cwd) === this.projectPath;
  }
}

function toSummary(
  session: {
    sessionId: string;
    title: string | null;
    createdAt: string;
    updatedAt: string;
    messages: CursorSessionContent["messages"];
    contextUsage?: ContextUsage;
    pinnedAtMs?: number;
  },
  projectId: UrlProjectId,
): SessionSummary {
  const firstUser = session.messages.find((message) => message.role === "user");
  const titleSource = session.title ?? firstUser?.text ?? null;
  const title = truncateTitle(titleSource);
  const userQuestions = session.messages.flatMap((message, index) => {
    if (message.role !== "user") return [];
    const question = createSessionQuestion(
      { id: message.id, text: message.text },
      `cursor-q-${index}`,
    );
    return question ? [question] : [];
  });
  return {
    id: session.sessionId,
    projectId,
    title,
    fullTitle: titleSource,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    messageCount: session.messages.length,
    userQuestions,
    userQuestionCoverage: "complete",
    ownership: { owner: "none" },
    provider: "cursor",
    contextUsage: session.contextUsage,
    lastTurnStatus: deriveCursorLastTurnStatus(session.messages),
    ...(session.pinnedAtMs !== undefined ? { isProviderPinned: true } : {}),
  };
}

/**
 * How the newest turn ended, read off the transcript's shape. Compaction
 * markers and background-task notices are not part of a turn.
 */
export function deriveCursorLastTurnStatus(
  messages: readonly CursorTranscriptMessage[],
): SessionLastTurnStatus | undefined {
  const turn: CursorTranscriptMessage[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message || message.role === "compaction" || message.role === "notice")
      continue;
    turn.unshift(message);
    if (message.role === "user") break;
  }
  const last = turn.at(-1);
  if (!last) return undefined;
  // A prompt without a reply, or a tool result the agent never answered.
  if (last.role !== "assistant") return "incomplete";
  const results = new Set<string>();
  for (const message of turn)
    for (const block of message.blocks ?? [])
      if (block.type === "tool_result") results.add(block.tool_use_id);
  const openCall = turn.some((message) =>
    (message.blocks ?? []).some(
      (block) => block.type === "tool_use" && !results.has(block.id),
    ),
  );
  if (openCall) return "incomplete";
  if (cursorStreamError(last.text)) return "failed";
  return "completed";
}

function truncateTitle(text: string | null): string | null {
  if (!text) return null;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  return normalized.length <= SESSION_TITLE_MAX_LENGTH
    ? normalized
    : `${normalized.slice(0, SESSION_TITLE_MAX_LENGTH - 3)}...`;
}
