/**
 * Multi-source discovery and on-demand ACP/CLI materialization for Cursor:
 * - `~/.cursor/acp-sessions/<id>/{meta.json,store.db}` (`agent acp`)
 * - `~/.grok/agent-host-daemon/sessions/<id>/{meta.json,session.sqlite}`
 *   (Cursor App 3.32+ Agents UI / Molten daemon)
 * - `~/.cursor/chats/<md5(cwd)>/<id>/{store.db,meta.json?}` (`agent` TUI)
 *
 * Provider-owned databases (`session.sqlite`, `data.sqlite`, `chats/.../store.db`)
 * are strictly opened read-only via `withSqliteDatabase`. Materialization only
 * writes to the target `acp-sessions/<id>/` (or `chats/<md5>/<id>/` when
 * explicitly requested via the CLI import helper).
 */

import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { canonicalizeProjectPath } from "../projects/paths.js";
import { type SqliteDatabase, withSqliteDatabase } from "../sqlite/query.js";
import {
  type CursorRawStoreSnapshot,
  getCursorSessionFileStats,
  readCursorAcpStoreRaw,
  readCursorHostSqliteRaw,
  readCursorSessionMeta,
} from "./cursor-store.js";

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const WORKSPACE_HASH_RE = /^[0-9a-f]{32}$/;

const SUBAGENT_CHILD_PREFIX = "agentHostDaemon:subagentChild:";
const SUBAGENT_CHILD_END = "agentHostDaemon:subagentChild;";
const EXEC_CONFIG_PREFIX = "agentHostDaemon:execConfig:";
const EXEC_CONFIG_END = "agentHostDaemon:execConfig;";
const DELETE_PENDING_PREFIX = "agentHostDaemon:sessionDeletePending:";
const DELETE_PENDING_END = "agentHostDaemon:sessionDeletePending;";

export function resolveCursorConfigDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return env.CURSOR_CONFIG_DIR?.trim() || join(homedir(), ".cursor");
}

export const CURSOR_ACP_SESSIONS_DIR = join(
  resolveCursorConfigDir(),
  "acp-sessions",
);

export const CURSOR_CHATS_DIR = join(resolveCursorConfigDir(), "chats");

/**
 * Candidate daemon directories where Cursor App (Molten / Agent Host) stores
 * `sessions/<id>/session.sqlite` and `data.sqlite`.
 */
export function resolveCursorHostDaemonDirs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const explicit = env.CURSOR_HOST_DAEMON_DIR?.trim();
  if (explicit) return [resolve(explicit)];

  const home = homedir();
  const grokHome = env.GROK_HOME?.trim() || join(home, ".grok");
  const candidates = [
    env.MOLTEN_GLASS_DAEMON_DIR?.trim(),
    join(grokHome, "agent-host-daemon"),
    join(grokHome, "agent-host"),
    join(home, ".cursor-agents"),
    join(home, ".molten-glass"),
  ];
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    dirs.push(resolved);
  }
  return dirs;
}

export function resolveCursorHostSessionsDirs(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  return resolveCursorHostDaemonDirs(env).map((dir) => join(dir, "sessions"));
}

export function cursorChatsWorkspaceHash(cwd: string): string {
  return createHash("md5").update(resolve(cwd)).digest("hex");
}

export function isPathSafeCursorSessionId(sessionId: string): boolean {
  return SAFE_SESSION_ID_RE.test(sessionId) && !sessionId.includes("..");
}

export interface CursorMultiSourceOptions {
  sessionsDir?: string;
  hostDaemonDirs?: string[];
  chatsDir?: string | null;
  projectPath?: string;
}

export interface ResolvedCursorSourceRoots {
  acpSessionsDir: string;
  hostDaemonDirs: string[];
  chatsDir: string | null;
}

/**
 * Default production readers/scanners (no `sessionsDir` or using
 * `CURSOR_ACP_SESSIONS_DIR`) include Cursor App host daemon dirs and
 * `~/.cursor/chats`. Tests passing a custom `sessionsDir` stay isolated unless
 * they explicitly supply `hostDaemonDirs` or `chatsDir`.
 */
export function resolveCursorSourceRoots(
  options: CursorMultiSourceOptions = {},
): ResolvedCursorSourceRoots {
  const acpSessionsDir = options.sessionsDir ?? CURSOR_ACP_SESSIONS_DIR;
  const usesDefaultAcpDir =
    options.sessionsDir === undefined ||
    resolve(options.sessionsDir) === resolve(CURSOR_ACP_SESSIONS_DIR);
  const hostDaemonDirs =
    options.hostDaemonDirs ??
    (usesDefaultAcpDir ? resolveCursorHostDaemonDirs() : []);
  const chatsDir =
    options.chatsDir !== undefined
      ? options.chatsDir
      : usesDefaultAcpDir
        ? CURSOR_CHATS_DIR
        : null;
  return { acpSessionsDir, hostDaemonDirs, chatsDir };
}

export interface CursorSessionLocation {
  sessionId: string;
  kind: "acp" | "host" | "chat";
  sessionDir: string;
  dbPath: string;
  cwd: string;
  title?: string;
  mtime: number;
  size: number;
  /**
   * Cursor App pin timestamp, merged across every source of this session id:
   * a Cursor App chat that Yep mirrored into `acp-sessions` keeps the pin that
   * only the daemon `meta.json` records.
   */
  pinnedAtMs?: number;
}

const hiddenIdsCache = new Map<
  string,
  { mtime: number; size: number; ids: Set<string> }
>();
const hostHasTurnsCache = new Map<
  string,
  { mtime: number; size: number; hasTurns: boolean }
>();
const legacyChatCwdCache = new Map<
  string,
  { mtime: number; size: number; cwd: string | null; title?: string }
>();

export function resetCursorHostCachesForTests(): void {
  hiddenIdsCache.clear();
  hostHasTurnsCache.clear();
  legacyChatCwdCache.clear();
}

function toUtf8String(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (Buffer.isBuffer(value)) return value.toString("utf8");
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  return null;
}

async function getDbAndWalStats(
  dbPath: string,
): Promise<{ mtime: number; size: number } | null> {
  try {
    const db = await stat(dbPath);
    const wal = await stat(`${dbPath}-wal`).catch(() => null);
    const files = wal ? [db, wal] : [db];
    return {
      mtime: Math.max(...files.map((f) => f.mtimeMs)),
      size: files.reduce((sum, f) => sum + f.size, 0),
    };
  } catch {
    return null;
  }
}

/**
 * Read subagent child session IDs, side-chat IDs, and pending-delete IDs from
 * `<daemonDir>/data.sqlite` so internal child runs do not clutter project lists.
 */
export async function readCursorHostHiddenSessionIds(
  daemonDir: string,
): Promise<Set<string>> {
  const dbPath = join(daemonDir, "data.sqlite");
  const stats = await getDbAndWalStats(dbPath);
  if (!stats) return new Set();

  const cached = hiddenIdsCache.get(dbPath);
  if (cached && cached.mtime === stats.mtime && cached.size === stats.size) {
    return cached.ids;
  }

  const ids = await withSqliteDatabase(dbPath, new Set<string>(), (db) => {
    const hidden = new Set<string>();
    const childRows = db
      .prepare(
        "SELECT value FROM ItemTable WHERE key >= ? AND key < ? AND value IS NOT NULL",
      )
      .all(SUBAGENT_CHILD_PREFIX, SUBAGENT_CHILD_END);
    for (const row of childRows) {
      const raw = toUtf8String(row.value);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed === "string" && parsed.length > 0) {
          hidden.add(parsed);
        }
      } catch {
        // Ignore malformed lineage entries.
      }
    }

    const configRows = db
      .prepare(
        "SELECT key, value FROM ItemTable WHERE key >= ? AND key < ? AND value IS NOT NULL",
      )
      .all(EXEC_CONFIG_PREFIX, EXEC_CONFIG_END);
    for (const row of configRows) {
      if (typeof row.key !== "string") continue;
      const raw = toUtf8String(row.value);
      if (!raw) continue;
      try {
        const parsed = JSON.parse(raw) as {
          parent?: unknown;
          sideChat?: unknown;
        };
        if (
          parsed &&
          (parsed.parent !== undefined || parsed.sideChat !== undefined)
        ) {
          hidden.add(row.key.slice(EXEC_CONFIG_PREFIX.length));
        }
      } catch {
        // Ignore malformed config entries.
      }
    }

    const deleteRows = db
      .prepare(
        "SELECT key FROM ItemTable WHERE key >= ? AND key < ? AND value IS NOT NULL",
      )
      .all(DELETE_PENDING_PREFIX, DELETE_PENDING_END);
    for (const row of deleteRows) {
      if (typeof row.key === "string") {
        hidden.add(row.key.slice(DELETE_PENDING_PREFIX.length));
      }
    }
    return hidden;
  });

  hiddenIdsCache.set(dbPath, { ...stats, ids });
  return ids;
}

/**
 * Fast check whether a Cursor App `session.sqlite` has at least one turn,
 * avoiding full blob loads for blank "New Chat" tabs.
 */
async function hostSessionHasTurns(
  sessionDir: string,
  stats: { mtime: number; size: number },
): Promise<boolean> {
  const cached = hostHasTurnsCache.get(sessionDir);
  if (cached) {
    if (cached.hasTurns) return true;
    if (cached.mtime === stats.mtime && cached.size === stats.size) {
      return cached.hasTurns;
    }
  }

  const dbPath = join(sessionDir, "session.sqlite");
  const hasTurns = await withSqliteDatabase(dbPath, false, (db) => {
    const row = db
      .prepare("SELECT value FROM ItemTable WHERE key = ?")
      .get("agentHost:sessionManifest");
    const raw = toUtf8String(row?.value);
    if (!raw) return false;
    try {
      const manifest = JSON.parse(raw) as {
        manifestVersion?: unknown;
        latestRootBlobIdHex?: unknown;
        listHeads?: { turns?: unknown };
      };
      if (manifest.manifestVersion === 2) {
        if (
          typeof manifest.listHeads?.turns === "number" &&
          manifest.listHeads.turns > 0
        ) {
          return true;
        }
        if (typeof manifest.latestRootBlobIdHex !== "string") return false;
        const rootRow = db
          .prepare("SELECT value FROM cursorDiskKV WHERE key = ?")
          .get(`agentKv:blob:${manifest.latestRootBlobIdHex}`);
        const buf = Buffer.isBuffer(rootRow?.value)
          ? rootRow.value
          : rootRow?.value instanceof Uint8Array
            ? Buffer.from(rootRow.value)
            : null;
        if (!buf || buf.length < 4) return false;
        const headerLen = buf.readUInt32LE(0);
        if (4 + headerLen > buf.length) return false;
        const header = JSON.parse(
          buf.subarray(4, 4 + headerLen).toString("utf8"),
        ) as { lastTurn?: unknown; turns?: [number, number] };
        return (
          typeof header.lastTurn === "string" ||
          (Array.isArray(header.turns) && header.turns[1] > header.turns[0])
        );
      }
      if (manifest.manifestVersion === 1) {
        if (typeof manifest.latestRootBlobIdHex !== "string") return false;
        const rootRow = db
          .prepare("SELECT value FROM cursorDiskKV WHERE key = ?")
          .get(`agentKv:blob:${manifest.latestRootBlobIdHex}`);
        const buf = Buffer.isBuffer(rootRow?.value)
          ? rootRow.value
          : rootRow?.value instanceof Uint8Array
            ? Buffer.from(rootRow.value)
            : null;
        return Boolean(buf && buf.length > 0);
      }
      return false;
    } catch {
      return false;
    }
  });

  hostHasTurnsCache.set(sessionDir, { ...stats, hasTurns });
  return hasTurns;
}

async function resolveLegacyChatMeta(
  sessionDir: string,
  stats: { mtime: number; size: number },
  fallbackCwd?: string,
): Promise<{ cwd: string; title?: string } | null> {
  const diskMeta = await readCursorSessionMeta(sessionDir);
  if (diskMeta) {
    if (diskMeta.isArchived) return null;
    return {
      cwd: diskMeta.cwd,
      ...(diskMeta.title ? { title: diskMeta.title } : {}),
    };
  }

  const cached = legacyChatCwdCache.get(sessionDir);
  if (cached && cached.mtime === stats.mtime && cached.size === stats.size) {
    const cwd = cached.cwd ?? fallbackCwd ?? null;
    return cwd
      ? { cwd, ...(cached.title ? { title: cached.title } : {}) }
      : null;
  }

  const dbPath = join(sessionDir, "store.db");
  const inspected = await withSqliteDatabase(dbPath, null, (db) =>
    readCursorAcpStoreRaw(db),
  );
  const cwd = inspected?.workspacePath ?? null;
  const title = inspected?.name ?? undefined;
  legacyChatCwdCache.set(sessionDir, { ...stats, cwd, title });
  const effectiveCwd = cwd ?? fallbackCwd ?? null;
  if (!effectiveCwd || !inspected) return null;
  return {
    cwd: effectiveCwd,
    ...(title ? { title } : {}),
  };
}

async function readSubdirNames(dir: string): Promise<string[]> {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
}

function matchesProjectPath(cwd: string, targetCanonical?: string): boolean {
  if (!targetCanonical) return true;
  return canonicalizeProjectPath(cwd) === targetCanonical;
}

async function readGrokRootSet(
  acpSessionDir: string,
): Promise<Set<string> | null> {
  try {
    const raw = await readFile(join(acpSessionDir, "grok-root"), "utf8");
    const lines = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => HEX_64_RE.test(line));
    return new Set(lines);
  } catch {
    return null;
  }
}

async function readAcpLatestRootHex(acpDbPath: string): Promise<string | null> {
  return withSqliteDatabase(acpDbPath, null, (db) => {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get("0");
    if (typeof row?.value !== "string" || row.value.length === 0) return null;
    try {
      const parsed = JSON.parse(
        Buffer.from(row.value, "hex").toString("utf8"),
      ) as { latestRootBlobId?: unknown };
      return typeof parsed.latestRootBlobId === "string" &&
        HEX_64_RE.test(parsed.latestRootBlobId)
        ? parsed.latestRootBlobId
        : null;
    } catch {
      return null;
    }
  });
}

const KIND_PRIORITY: Record<CursorSessionLocation["kind"], number> = {
  acp: 3,
  host: 2,
  chat: 1,
};

async function pickPreferredLocation(
  candidates: CursorSessionLocation[],
): Promise<CursorSessionLocation> {
  const chosen = await pickPreferredSource(candidates);
  let pinnedAtMs: number | undefined;
  for (const candidate of candidates) {
    if (
      candidate.pinnedAtMs !== undefined &&
      (pinnedAtMs === undefined || candidate.pinnedAtMs > pinnedAtMs)
    ) {
      pinnedAtMs = candidate.pinnedAtMs;
    }
  }
  return pinnedAtMs === chosen.pinnedAtMs ? chosen : { ...chosen, pinnedAtMs };
}

async function pickPreferredSource(
  candidates: CursorSessionLocation[],
): Promise<CursorSessionLocation> {
  if (candidates.length === 1) {
    return candidates[0] as CursorSessionLocation;
  }

  const acp = candidates.find((c) => c.kind === "acp");
  const others = candidates
    .filter((c) => c.kind !== "acp")
    .sort((a, b) =>
      b.mtime !== a.mtime
        ? b.mtime - a.mtime
        : KIND_PRIORITY[b.kind] - KIND_PRIORITY[a.kind],
    );
  const bestOther = others[0];

  if (!acp) {
    return bestOther as CursorSessionLocation;
  }
  if (!bestOther) {
    return acp;
  }

  const grokRoots = await readGrokRootSet(acp.sessionDir);
  // Native ACP sessions (never mirrored from Cursor App / chats) stay authoritative.
  if (!grokRoots) {
    return acp;
  }
  if (acp.mtime >= bestOther.mtime) {
    return acp;
  }
  // `bestOther` was modified after Yep mirrored `acp`. Show `bestOther` unless
  // Yep already diverged in `acp` with its own unsynced turns.
  const acpRoot = await readAcpLatestRootHex(acp.dbPath);
  if (acpRoot && grokRoots.has(acpRoot)) {
    return bestOther;
  }
  return acp;
}

async function inspectAcpCandidate(
  acpSessionsDir: string,
  sessionId: string,
  targetCanonical?: string,
): Promise<CursorSessionLocation | null> {
  if (!isPathSafeCursorSessionId(sessionId)) return null;
  const sessionDir = join(acpSessionsDir, sessionId);
  const meta = await readCursorSessionMeta(sessionDir);
  if (
    !meta ||
    meta.isArchived ||
    !matchesProjectPath(meta.cwd, targetCanonical)
  ) {
    return null;
  }
  const dbPath = join(sessionDir, "store.db");
  try {
    const dbInfo = await stat(dbPath);
    if (!dbInfo.isFile()) return null;
  } catch {
    return null;
  }
  const stats = await getCursorSessionFileStats(sessionDir);
  if (!stats) return null;
  return {
    sessionId,
    kind: "acp",
    sessionDir,
    dbPath,
    cwd: meta.cwd,
    ...(meta.title ? { title: meta.title } : {}),
    mtime: stats.mtime,
    size: stats.size,
    ...(meta.pinnedAtMs !== undefined ? { pinnedAtMs: meta.pinnedAtMs } : {}),
  };
}

async function inspectHostCandidate(
  daemonDir: string,
  sessionId: string,
  hiddenIds: Set<string>,
  targetCanonical?: string,
): Promise<CursorSessionLocation | null> {
  if (!isPathSafeCursorSessionId(sessionId) || hiddenIds.has(sessionId)) {
    return null;
  }
  const sessionDir = join(daemonDir, "sessions", sessionId);
  const meta = await readCursorSessionMeta(sessionDir);
  if (
    !meta ||
    meta.isArchived ||
    !matchesProjectPath(meta.cwd, targetCanonical)
  ) {
    return null;
  }
  const dbPath = join(sessionDir, "session.sqlite");
  try {
    const dbInfo = await stat(dbPath);
    if (!dbInfo.isFile()) return null;
  } catch {
    return null;
  }
  const stats = await getCursorSessionFileStats(sessionDir);
  if (!stats) return null;
  if (!(await hostSessionHasTurns(sessionDir, stats))) return null;
  return {
    sessionId,
    kind: "host",
    sessionDir,
    dbPath,
    cwd: meta.cwd,
    ...(meta.title ? { title: meta.title } : {}),
    mtime: stats.mtime,
    size: stats.size,
    ...(meta.pinnedAtMs !== undefined ? { pinnedAtMs: meta.pinnedAtMs } : {}),
  };
}

async function inspectChatCandidate(
  chatsDir: string,
  workspaceHash: string,
  sessionId: string,
  targetCanonical?: string,
  knownProjectPath?: string,
): Promise<CursorSessionLocation | null> {
  if (
    !WORKSPACE_HASH_RE.test(workspaceHash) ||
    !isPathSafeCursorSessionId(sessionId)
  ) {
    return null;
  }
  const sessionDir = join(chatsDir, workspaceHash, sessionId);
  const dbPath = join(sessionDir, "store.db");
  try {
    const dbInfo = await stat(dbPath);
    if (!dbInfo.isFile()) return null;
  } catch {
    return null;
  }
  const stats = await getCursorSessionFileStats(sessionDir);
  if (!stats) return null;
  const meta = await resolveLegacyChatMeta(sessionDir, stats, knownProjectPath);
  if (!meta || !matchesProjectPath(meta.cwd, targetCanonical)) return null;
  return {
    sessionId,
    kind: "chat",
    sessionDir,
    dbPath,
    cwd: meta.cwd,
    ...(meta.title ? { title: meta.title } : {}),
    mtime: stats.mtime,
    size: stats.size,
  };
}

/**
 * List deduplicated Cursor sessions across `acp-sessions`, Cursor App
 * `agent-host-daemon/sessions`, and `~/.cursor/chats`.
 */
export async function listCursorSessionLocations(
  options: CursorMultiSourceOptions = {},
): Promise<CursorSessionLocation[]> {
  const { acpSessionsDir, hostDaemonDirs, chatsDir } =
    resolveCursorSourceRoots(options);
  const targetCanonical = options.projectPath
    ? canonicalizeProjectPath(options.projectPath)
    : undefined;

  const grouped = new Map<string, CursorSessionLocation[]>();
  const addCandidate = (loc: CursorSessionLocation | null) => {
    if (!loc) return;
    const list = grouped.get(loc.sessionId);
    if (list) list.push(loc);
    else grouped.set(loc.sessionId, [loc]);
  };

  // 1. ACP sessions
  const acpIds = await readSubdirNames(acpSessionsDir);
  for (const sessionId of acpIds) {
    addCandidate(
      await inspectAcpCandidate(acpSessionsDir, sessionId, targetCanonical),
    );
  }

  // 2. Cursor App (Agent Host Daemon) sessions
  for (const daemonDir of hostDaemonDirs) {
    const sessionsRoot = join(daemonDir, "sessions");
    const hostIds = await readSubdirNames(sessionsRoot);
    if (hostIds.length === 0) continue;
    const hiddenIds = await readCursorHostHiddenSessionIds(daemonDir);
    for (const sessionId of hostIds) {
      addCandidate(
        await inspectHostCandidate(
          daemonDir,
          sessionId,
          hiddenIds,
          targetCanonical,
        ),
      );
    }
  }

  // 3. Cursor CLI interactive chats (~/.cursor/chats/<md5>/<id>)
  if (chatsDir) {
    if (options.projectPath && targetCanonical) {
      const hashes = new Set([
        cursorChatsWorkspaceHash(options.projectPath),
        cursorChatsWorkspaceHash(targetCanonical),
      ]);
      for (const hash of hashes) {
        const ids = await readSubdirNames(join(chatsDir, hash));
        for (const sessionId of ids) {
          addCandidate(
            await inspectChatCandidate(
              chatsDir,
              hash,
              sessionId,
              targetCanonical,
              options.projectPath,
            ),
          );
        }
      }
    } else {
      const hashes = (await readSubdirNames(chatsDir)).filter((name) =>
        WORKSPACE_HASH_RE.test(name),
      );
      for (const hash of hashes) {
        const ids = await readSubdirNames(join(chatsDir, hash));
        for (const sessionId of ids) {
          addCandidate(await inspectChatCandidate(chatsDir, hash, sessionId));
        }
      }
    }
  }

  const chosen: CursorSessionLocation[] = [];
  for (const candidates of grouped.values()) {
    chosen.push(await pickPreferredLocation(candidates));
  }
  return chosen.sort((a, b) => b.mtime - a.mtime);
}

/**
 * Direct O(1) lookup of a single Cursor session across configured roots.
 */
export async function findCursorSessionLocation(
  sessionId: string,
  options: CursorMultiSourceOptions = {},
): Promise<CursorSessionLocation | null> {
  if (!isPathSafeCursorSessionId(sessionId)) return null;
  const { acpSessionsDir, hostDaemonDirs, chatsDir } =
    resolveCursorSourceRoots(options);
  const targetCanonical = options.projectPath
    ? canonicalizeProjectPath(options.projectPath)
    : undefined;

  const candidates: CursorSessionLocation[] = [];
  const acp = await inspectAcpCandidate(
    acpSessionsDir,
    sessionId,
    targetCanonical,
  );
  if (acp) candidates.push(acp);

  for (const daemonDir of hostDaemonDirs) {
    const dbExists = await stat(
      join(daemonDir, "sessions", sessionId, "session.sqlite"),
    )
      .then((s) => s.isFile())
      .catch(() => false);
    if (!dbExists) continue;
    const hiddenIds = await readCursorHostHiddenSessionIds(daemonDir);
    const host = await inspectHostCandidate(
      daemonDir,
      sessionId,
      hiddenIds,
      targetCanonical,
    );
    if (host) candidates.push(host);
  }

  if (chatsDir) {
    const checkedHashes = new Set<string>();
    if (options.projectPath && targetCanonical) {
      for (const hash of new Set([
        cursorChatsWorkspaceHash(options.projectPath),
        cursorChatsWorkspaceHash(targetCanonical),
      ])) {
        checkedHashes.add(hash);
        const chat = await inspectChatCandidate(
          chatsDir,
          hash,
          sessionId,
          targetCanonical,
          options.projectPath,
        );
        if (chat) candidates.push(chat);
      }
    }
    if (candidates.length === 0) {
      const hashes = (await readSubdirNames(chatsDir)).filter(
        (name) => WORKSPACE_HASH_RE.test(name) && !checkedHashes.has(name),
      );
      for (const hash of hashes) {
        const chat = await inspectChatCandidate(
          chatsDir,
          hash,
          sessionId,
          targetCanonical,
        );
        if (chat) candidates.push(chat);
      }
    }
  }

  if (candidates.length === 0) return null;
  return pickPreferredLocation(candidates);
}

interface WritableSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
  };
  close(): void;
}

async function openWritableSqlite(dbPath: string): Promise<WritableSqliteDb> {
  const specifier = "node:sqlite";
  const getBuiltinModule = (
    process as unknown as { getBuiltinModule?: (name: string) => unknown }
  ).getBuiltinModule;
  const mod = (getBuiltinModule?.call(process, specifier) ??
    (await import(specifier))) as {
    DatabaseSync?: new (
      path: string,
      options?: { readOnly?: boolean },
    ) => WritableSqliteDb;
  };
  if (!mod?.DatabaseSync) {
    throw new Error(
      "node:sqlite is unavailable for Cursor session materialization",
    );
  }
  return new mod.DatabaseSync(dbPath, { readOnly: false });
}

async function writeFileAtomic(
  filePath: string,
  content: string,
): Promise<void> {
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, filePath);
  } catch (error) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

function isTurnPrefix(
  prefix: readonly string[],
  full: readonly string[],
): boolean {
  if (prefix.length > full.length) return false;
  return prefix.every((id, index) => full[index] === id);
}

export type CursorMaterializeStatus =
  | "already-native"
  | "synced"
  | "materialized"
  | "fast-forwarded"
  | "diverged"
  | "empty"
  | "not-found";

export interface CursorMaterializeResult {
  status: CursorMaterializeStatus;
  sessionDir?: string;
  cwd?: string;
}

async function writeSnapshotToStoreDir(params: {
  sessionId: string;
  source: CursorRawStoreSnapshot;
  targetDir: string;
  cwd: string;
  title?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  targetKind: "acp" | "chat";
}): Promise<CursorMaterializeResult> {
  const { sessionId, source, targetDir, cwd, targetKind } = params;
  if (source.turns.length === 0 && source.blobs.size <= 1) {
    return { status: "empty" };
  }

  const targetDbPath = join(targetDir, "store.db");
  const existing = await withSqliteDatabase(targetDbPath, null, (db) =>
    readCursorAcpStoreRaw(db),
  );
  const existingGrokRoots = await readGrokRootSet(targetDir);

  if (existing) {
    if (existing.rootHex === source.rootHex) {
      await writeFileAtomic(
        join(targetDir, "grok-root"),
        `${source.rootHex}\n`,
      );
      await ensureTargetMetaJson(targetDir, targetKind, {
        cwd,
        title: params.title ?? source.name ?? undefined,
        createdAtMs: params.createdAtMs ?? source.createdAtMs,
        updatedAtMs: params.updatedAtMs,
      });
      return { status: "synced", sessionDir: targetDir, cwd };
    }

    const trackedByGrokRoot = existingGrokRoots?.has(existing.rootHex) === true;
    if (!trackedByGrokRoot && !isTurnPrefix(existing.turns, source.turns)) {
      return { status: "diverged", sessionDir: targetDir, cwd };
    }
    if (
      !trackedByGrokRoot &&
      existing.turns.length >= source.turns.length &&
      isTurnPrefix(source.turns, existing.turns)
    ) {
      return { status: "diverged", sessionDir: targetDir, cwd };
    }
  }

  await mkdir(targetDir, { recursive: true });

  const grokRootRecord = existing
    ? `${existing.rootHex}\n${source.rootHex}\n`
    : `${source.rootHex}\n`;
  await writeFileAtomic(join(targetDir, "grok-root"), grokRootRecord);

  const effectiveTitle = params.title ?? source.name ?? undefined;
  const effectiveCreatedAt =
    params.createdAtMs ?? source.createdAtMs ?? Date.now();

  const db = await openWritableSqlite(targetDbPath);
  try {
    db.exec(
      "PRAGMA journal_mode = WAL;\n" +
        "PRAGMA synchronous = NORMAL;\n" +
        "PRAGMA busy_timeout = 5000;\n" +
        "PRAGMA user_version = 1;\n" +
        "CREATE TABLE IF NOT EXISTS blobs (id TEXT PRIMARY KEY, data BLOB);\n" +
        "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);",
    );

    const insertBlob = db.prepare(
      "INSERT OR IGNORE INTO blobs (id, data) VALUES (?, ?)",
    );
    const writeMeta = db.prepare(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('0', ?)",
    );

    db.exec("BEGIN IMMEDIATE");
    try {
      insertBlob.run(source.rootHex, source.rootBytes);
      for (const [blobId, blobBytes] of source.blobs) {
        insertBlob.run(blobId, blobBytes);
      }

      const baseMeta = existing?.rawMeta ?? {
        agentId: sessionId,
        mode: "default",
        isRunEverything: false,
        createdAt: effectiveCreatedAt,
        blobEncryptionKey: randomBytes(32).toString("hex"),
      };
      const updatedMeta = {
        ...baseMeta,
        agentId:
          typeof baseMeta.agentId === "string" && baseMeta.agentId.length > 0
            ? baseMeta.agentId
            : sessionId,
        latestRootBlobId: source.rootHex,
        name:
          effectiveTitle ??
          (typeof baseMeta.name === "string" && baseMeta.name.length > 0
            ? baseMeta.name
            : "New Agent"),
        createdAt:
          typeof baseMeta.createdAt === "number"
            ? baseMeta.createdAt
            : effectiveCreatedAt,
      };
      const hexMeta = Buffer.from(JSON.stringify(updatedMeta), "utf8").toString(
        "hex",
      );
      writeMeta.run(hexMeta);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when no transaction is active.
      }
      throw error;
    }
  } finally {
    db.close();
  }

  await writeFileAtomic(join(targetDir, "grok-root"), `${source.rootHex}\n`);
  await ensureTargetMetaJson(targetDir, targetKind, {
    cwd,
    title: effectiveTitle,
    createdAtMs: effectiveCreatedAt,
    updatedAtMs: params.updatedAtMs ?? Date.now(),
  });

  if (
    typeof params.updatedAtMs === "number" &&
    Number.isFinite(params.updatedAtMs) &&
    params.updatedAtMs > 0
  ) {
    const timestamp = new Date(params.updatedAtMs);
    await Promise.all(
      ["store.db", "store.db-wal", "grok-root", "meta.json"].map((file) =>
        utimes(join(targetDir, file), timestamp, timestamp).catch(
          () => undefined,
        ),
      ),
    );
  }

  return {
    status: existing ? "fast-forwarded" : "materialized",
    sessionDir: targetDir,
    cwd,
  };
}

async function ensureTargetMetaJson(
  targetDir: string,
  targetKind: "acp" | "chat",
  info: {
    cwd: string;
    title?: string;
    createdAtMs?: number;
    updatedAtMs?: number;
  },
): Promise<void> {
  const metaPath = join(targetDir, "meta.json");
  const resolvedCwd = resolve(info.cwd);
  if (targetKind === "acp") {
    const payload = {
      schemaVersion: 1,
      cwd: resolvedCwd,
      ...(info.title ? { title: info.title } : {}),
    };
    await writeFileAtomic(metaPath, JSON.stringify(payload));
    return;
  }

  const now = Date.now();
  const payload = {
    schemaVersion: 1,
    createdAtMs: info.createdAtMs ?? now,
    updatedAtMs: info.updatedAtMs ?? now,
    hasConversation: true,
    cwd: resolvedCwd,
    ...(info.title ? { title: info.title } : {}),
  };
  await writeFileAtomic(metaPath, JSON.stringify(payload));
}

async function loadBestExternalSource(
  sessionId: string,
  cwd: string | undefined,
  hostDaemonDirs: readonly string[],
  chatsDir: string | null,
): Promise<{
  snapshot: CursorRawStoreSnapshot;
  cwd: string;
  title?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  mtime: number;
} | null> {
  const sources: Array<{
    kind: "host" | "chat";
    sessionDir: string;
    dbPath: string;
    mtime: number;
    cwd: string;
    title?: string;
    createdAtMs?: number;
    updatedAtMs?: number;
  }> = [];

  for (const daemonDir of hostDaemonDirs) {
    const sessionDir = join(daemonDir, "sessions", sessionId);
    const dbPath = join(sessionDir, "session.sqlite");
    const stats = await getCursorSessionFileStats(sessionDir);
    if (!stats) continue;
    const meta = await readCursorSessionMeta(sessionDir);
    if (!meta) continue;
    sources.push({
      kind: "host",
      sessionDir,
      dbPath,
      mtime: stats.mtime,
      cwd: meta.cwd,
      title: meta.title,
      createdAtMs: meta.createdAtMs,
      updatedAtMs: meta.updatedAtMs,
    });
  }

  if (chatsDir) {
    const checkedHashes = new Set<string>();
    const inspectHash = async (hash: string, fallback?: string) => {
      checkedHashes.add(hash);
      const sessionDir = join(chatsDir, hash, sessionId);
      const dbPath = join(sessionDir, "store.db");
      const dbExists = await stat(dbPath)
        .then((s) => s.isFile())
        .catch(() => false);
      if (!dbExists) return;
      const stats = await getCursorSessionFileStats(sessionDir);
      if (!stats) return;
      const meta = await resolveLegacyChatMeta(sessionDir, stats, fallback);
      if (!meta) return;
      sources.push({
        kind: "chat",
        sessionDir,
        dbPath,
        mtime: stats.mtime,
        cwd: meta.cwd,
        title: meta.title,
      });
    };
    if (cwd) {
      for (const hash of new Set([
        cursorChatsWorkspaceHash(cwd),
        cursorChatsWorkspaceHash(canonicalizeProjectPath(cwd)),
      ])) {
        await inspectHash(hash, cwd);
      }
    }
    if (sources.length === 0) {
      const rest = (await readSubdirNames(chatsDir)).filter(
        (h) => WORKSPACE_HASH_RE.test(h) && !checkedHashes.has(h),
      );
      for (const hash of rest) {
        await inspectHash(hash);
      }
    }
  }

  sources.sort((a, b) => b.mtime - a.mtime);
  const chosen = sources[0];
  if (!chosen) return null;

  const snapshot = await withSqliteDatabase(
    chosen.dbPath,
    null,
    (db: SqliteDatabase) =>
      chosen.kind === "host"
        ? readCursorHostSqliteRaw(db)
        : readCursorAcpStoreRaw(db),
  );
  if (!snapshot) return null;

  return {
    snapshot,
    cwd: cwd ?? chosen.cwd,
    title: chosen.title ?? snapshot.name ?? undefined,
    createdAtMs: chosen.createdAtMs ?? snapshot.createdAtMs,
    updatedAtMs: chosen.updatedAtMs ?? Math.floor(chosen.mtime),
    mtime: chosen.mtime,
  };
}

/**
 * Ensure a Cursor session from Cursor App (`session.sqlite`) or Cursor CLI TUI
 * (`~/.cursor/chats/.../store.db`) is materialized into
 * `~/.cursor/acp-sessions/<id>/{meta.json,store.db}` before `agent acp` calls
 * `session/load`.
 */
export async function ensureCursorAcpSessionMaterialized(
  sessionId: string,
  cwd: string,
  options: {
    acpSessionsDir?: string;
    hostDaemonDirs?: string[];
    chatsDir?: string | null;
  } = {},
): Promise<CursorMaterializeResult> {
  if (!isPathSafeCursorSessionId(sessionId)) {
    return { status: "not-found" };
  }
  const acpSessionsDir = options.acpSessionsDir ?? CURSOR_ACP_SESSIONS_DIR;
  const usesDefaultAcpDir =
    options.acpSessionsDir === undefined ||
    resolve(options.acpSessionsDir) === resolve(CURSOR_ACP_SESSIONS_DIR);
  const hostDaemonDirs =
    options.hostDaemonDirs ??
    (usesDefaultAcpDir ? resolveCursorHostDaemonDirs() : []);
  const chatsDir =
    options.chatsDir !== undefined
      ? options.chatsDir
      : usesDefaultAcpDir
        ? CURSOR_CHATS_DIR
        : null;

  const targetDir = join(acpSessionsDir, sessionId);
  const acpDbExists = await stat(join(targetDir, "store.db"))
    .then((s) => s.isFile())
    .catch(() => false);
  const grokRoots = acpDbExists ? await readGrokRootSet(targetDir) : null;

  // Native ACP sessions (with no `grok-root` mirror marker) need no work.
  if (acpDbExists && !grokRoots) {
    return { status: "already-native", sessionDir: targetDir, cwd };
  }

  const external = await loadBestExternalSource(
    sessionId,
    cwd,
    hostDaemonDirs,
    chatsDir,
  );
  if (!external) {
    return acpDbExists
      ? { status: "already-native", sessionDir: targetDir, cwd }
      : { status: "not-found" };
  }

  return writeSnapshotToStoreDir({
    sessionId,
    source: external.snapshot,
    targetDir,
    cwd: external.cwd,
    title: external.title,
    createdAtMs: external.createdAtMs,
    updatedAtMs: external.updatedAtMs,
    targetKind: "acp",
  });
}

/**
 * Materialize a Cursor App (`session.sqlite`) session into
 * `~/.cursor/chats/<md5(cwd)>/<sessionId>/{meta.json,store.db}` so interactive
 * `agent --resume <sessionId>` in a terminal can take over the session.
 */
export async function materializeCursorSessionForCliChat(
  sessionId: string,
  options: {
    cwd?: string;
    chatsDir?: string;
    hostDaemonDirs?: string[];
  } = {},
): Promise<CursorMaterializeResult> {
  if (!isPathSafeCursorSessionId(sessionId)) {
    return { status: "not-found" };
  }
  const chatsDir = options.chatsDir ?? CURSOR_CHATS_DIR;
  const hostDaemonDirs =
    options.hostDaemonDirs ?? resolveCursorHostDaemonDirs();

  const external = await loadBestExternalSource(
    sessionId,
    options.cwd,
    hostDaemonDirs,
    null,
  );
  if (!external) return { status: "not-found" };

  const effectiveCwd = resolve(options.cwd ?? external.cwd);
  const hash = cursorChatsWorkspaceHash(effectiveCwd);
  const targetDir = join(dirname(join(chatsDir, "x")), hash, sessionId);

  return writeSnapshotToStoreDir({
    sessionId,
    source: external.snapshot,
    targetDir,
    cwd: effectiveCwd,
    title: external.title,
    createdAtMs: external.createdAtMs,
    updatedAtMs: external.updatedAtMs,
    targetKind: "chat",
  });
}
