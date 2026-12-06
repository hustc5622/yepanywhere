/**
 * Read a Cursor session directory from:
 * - `~/.cursor/acp-sessions/<id>/` (`meta.json` + `store.db`)
 * - `~/.cursor/chats/<md5>/<id>/` (`store.db` + optional `meta.json`)
 * - `~/.grok/agent-host-daemon/sessions/<id>/` (`meta.json` + `session.sqlite`)
 *
 * `store.db` is a content-addressed blob store: `meta` key `0` is hex-encoded
 * JSON naming `latestRootBlobId`, and that blob is a `ConversationStateStructure`
 * protobuf node whose 32-byte children are either JSON chat messages or further
 * protobuf nodes.
 *
 * Cursor App 3.32+ (`agent-host-daemon`) stores the same content-addressed
 * blobs in `session.sqlite` (`cursorDiskKV` under `agentKv:blob:<sha256>`),
 * while `manifestVersion: 2` splits `rootPromptMessagesJson` (field 1),
 * `turns` (field 8), and `summaryArchives` (field 13) into append-only ranges
 * (`agentHost:prompt:*`, `agentHost:turns:*`, `agentHost:archives:*`). Splicing
 * those three repeated 32-byte digest fields back into the root scalars
 * reproduces the exact `ConversationStateStructure` binary.
 */

import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type {
  ContextUsage,
  CursorTranscriptMessage,
} from "@yep-anywhere/shared";
import { type SqliteDatabase, withSqliteDatabase } from "../sqlite/query.js";
import { readCursorContextUsage } from "./cursor-context-usage.js";

export interface CursorSessionDiskMeta {
  schemaVersion?: number;
  cwd: string;
  title?: string;
  isArchived?: boolean;
  createdAtMs?: number;
  updatedAtMs?: number;
  /**
   * Cursor App (agent-host-daemon) writes `pinnedAtMs` when the user pins a
   * chat in its Agents sidebar. Absent, null or 0 means not pinned. This is
   * the provider's own pin, independent of Yep's pin (`isStarred`).
   */
  pinnedAtMs?: number;
  origin?: "host-native" | "migrated-from-renderer-cas";
  latestRootBlobIdHex?: string;
}

export interface CursorStoredSession {
  sessionId: string;
  cwd: string;
  title: string | null;
  createdAt: string;
  updatedAt: string;
  messages: CursorTranscriptMessage[];
  contextUsage?: ContextUsage;
  isArchived?: boolean;
  /** Pinned in the Cursor App sidebar (from this directory's `meta.json`). */
  pinnedAtMs?: number;
}

interface StoreMeta {
  agentId?: string;
  latestRootBlobId?: string;
  createdAt?: number;
  name?: string;
  mode?: string;
  isRunEverything?: boolean;
  blobEncryptionKey?: string;
  [key: string]: unknown;
}

export interface CursorRawStoreSnapshot {
  rootHex: string;
  rootBytes: Buffer;
  turns: string[];
  createdAtMs: number | undefined;
  name: string | null;
  workspacePath: string | null;
  isArchived: boolean;
  rawMeta: Record<string, unknown> | null;
  blobs: Map<string, Buffer>;
}

const HEX_64_RE = /^[0-9a-f]{64}$/;
const USER_QUERY_RE = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/;
const CONVERSATION_SUMMARY_RE =
  /^\s*<conversation_summary>\s*([\s\S]*?)\s*(?:<\/conversation_summary>\s*)?$/;
const PREVIOUS_CONVERSATION_SUMMARY_RE =
  /^\s*\[Previous conversation summary\]:\s*([\s\S]*)$/;
const USER_INFO_WORKSPACE_PATH_RE = /(?:^|\n)Workspace Path:\s*([^\r\n<]+)/;
/**
 * Cursor appends this instruction after a background task finishes and stores
 * it as a user query. It is not something the user typed.
 */
const CURSOR_TASK_FOLLOWUP_RE =
  /^Briefly inform the user about the task result\b/;
/** Root field holding a compacted (pre-summary) history record. */
const COMPACTION_RECORD_FIELD = 13;
const AGENT_KV_BLOB_PREFIX = "agentKv:blob:";
const AGENT_KV_BLOB_END = "agentKv:blob;";

function realpathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function pickWorkspacePath(raw: unknown): string | null {
  if (!Array.isArray(raw)) return null;
  const paths = raw.filter(
    (item): item is string => typeof item === "string" && item.length > 0,
  );
  const first = paths[0];
  if (!first) return null;
  const firstReal = realpathOrSelf(first);
  const matching = paths.filter(
    (candidate) => realpathOrSelf(candidate) === firstReal,
  );
  return (
    matching.find((candidate) => realpathOrSelf(candidate) !== candidate) ??
    first
  );
}

function finiteTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

export async function resolveCursorSessionDbPath(
  sessionDir: string,
): Promise<{ dbPath: string; kind: "store.db" | "session.sqlite" } | null> {
  const storePath = join(sessionDir, "store.db");
  try {
    const info = await stat(storePath);
    if (info.isFile()) return { dbPath: storePath, kind: "store.db" };
  } catch {
    // Check session.sqlite next.
  }
  const hostPath = join(sessionDir, "session.sqlite");
  try {
    const info = await stat(hostPath);
    if (info.isFile()) return { dbPath: hostPath, kind: "session.sqlite" };
  } catch {
    // Neither database exists.
  }
  return null;
}

/** SQLite commits usually change the WAL while the main DB file stays unchanged. */
export async function getCursorSessionFileStats(
  sessionDir: string,
): Promise<{ mtime: number; size: number } | null> {
  const resolved = await resolveCursorSessionDbPath(sessionDir);
  if (!resolved) return null;
  try {
    const db = await stat(resolved.dbPath);
    const walName = `${resolved.kind}-wal`;
    const [wal, metaStat] = await Promise.all([
      stat(join(sessionDir, walName)).catch(() => null),
      stat(join(sessionDir, "meta.json")).catch(() => null),
    ]);
    // Opening a closed WAL-mode SQLite file read-only causes SQLite to create a
    // 0-byte `-wal` sidecar on disk. An empty WAL has no header or frames and
    // must not advance the session's apparent updatedAt to the scan timestamp.
    const activeWal = wal && wal.size > 0 ? wal : null;
    const files = [
      db,
      ...(activeWal ? [activeWal] : []),
      ...(metaStat ? [metaStat] : []),
    ];
    const size = files.reduce((sum, file) => sum + file.size, 0);
    if (resolved.kind === "session.sqlite") {
      const diskMeta = await readCursorSessionMeta(sessionDir);
      if (diskMeta?.updatedAtMs !== undefined) {
        return {
          mtime: Math.max(
            diskMeta.updatedAtMs,
            activeWal ? activeWal.mtimeMs : 0,
          ),
          size,
        };
      }
    }
    return {
      mtime: Math.max(...files.map((file) => file.mtimeMs)),
      size,
    };
  } catch {
    return null;
  }
}

export function parseCursorMetaJson(raw: string): CursorSessionDiskMeta | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    const schemaVersion =
      typeof obj.schemaVersion === "number" ? obj.schemaVersion : undefined;
    const title =
      typeof obj.title === "string" && obj.title.trim().length > 0
        ? obj.title
        : undefined;
    const isArchived = obj.isArchived === true ? true : undefined;
    const createdAtMs = finiteTimestamp(obj.createdAtMs);
    const updatedAtMs = finiteTimestamp(obj.updatedAtMs);
    const pinnedAtMs = finiteTimestamp(obj.pinnedAtMs);

    if (typeof obj.cwd === "string" && obj.cwd.length > 0) {
      return {
        schemaVersion,
        cwd: obj.cwd,
        ...(title !== undefined ? { title } : {}),
        ...(isArchived ? { isArchived } : {}),
        ...(createdAtMs !== undefined ? { createdAtMs } : {}),
        ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
        ...(pinnedAtMs !== undefined ? { pinnedAtMs } : {}),
      };
    }

    const origin = obj.origin;
    const isHostOrigin =
      origin === "host-native" || origin === "migrated-from-renderer-cas";
    const latestRootBlobIdHex =
      typeof obj.latestRootBlobIdHex === "string" &&
      HEX_64_RE.test(obj.latestRootBlobIdHex)
        ? obj.latestRootBlobIdHex
        : undefined;
    if (
      isHostOrigin &&
      typeof obj.sessionId === "string" &&
      obj.sessionId.length > 0 &&
      latestRootBlobIdHex
    ) {
      const cwd = pickWorkspacePath(obj.workspacePaths) ?? homedir();
      return {
        schemaVersion,
        cwd,
        origin,
        latestRootBlobIdHex,
        ...(title !== undefined ? { title } : {}),
        ...(isArchived ? { isArchived } : {}),
        ...(createdAtMs !== undefined ? { createdAtMs } : {}),
        ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
        ...(pinnedAtMs !== undefined ? { pinnedAtMs } : {}),
      };
    }

    return null;
  } catch {
    return null;
  }
}

export async function readCursorSessionMeta(
  sessionDir: string,
): Promise<CursorSessionDiskMeta | null> {
  try {
    return parseCursorMetaJson(
      await readFile(join(sessionDir, "meta.json"), "utf8"),
    );
  } catch {
    return null;
  }
}

/**
 * Parsed sessions keyed by directory and validated by file stats. Reading a
 * store loads every blob synchronously (tens of MB for long chats), and the
 * same session is read by listing, display polling and search; the budget
 * bounds retained transcript text, not entry count.
 */
const PARSED_CACHE_MAX_CHARS = 32 * 1024 * 1024;
const parsedCache = new Map<
  string,
  { mtime: number; size: number; chars: number; session: CursorStoredSession }
>();
let parsedCacheChars = 0;

function transcriptChars(messages: CursorTranscriptMessage[]): number {
  let chars = 0;
  for (const message of messages) {
    chars += message.text.length;
    for (const block of message.blocks ?? [])
      chars += JSON.stringify(block).length;
  }
  return chars;
}

function forgetParsed(sessionDir: string): void {
  const entry = parsedCache.get(sessionDir);
  if (!entry) return;
  parsedCache.delete(sessionDir);
  parsedCacheChars -= entry.chars;
}

function rememberParsed(
  sessionDir: string,
  stats: { mtime: number; size: number },
  session: CursorStoredSession,
): void {
  forgetParsed(sessionDir);
  const chars = transcriptChars(session.messages);
  if (chars > PARSED_CACHE_MAX_CHARS / 4) return;
  parsedCache.set(sessionDir, { ...stats, chars, session });
  parsedCacheChars += chars;
  for (const key of parsedCache.keys()) {
    if (parsedCacheChars <= PARSED_CACHE_MAX_CHARS) break;
    forgetParsed(key);
  }
}

export function resetCursorParsedCacheForTests(): void {
  parsedCache.clear();
  parsedCacheChars = 0;
}

function isLegacyCliChatDir(sessionDir: string): boolean {
  const workspaceHashDir = dirname(sessionDir);
  return basename(dirname(workspaceHashDir)) === "chats";
}

export async function readCursorSessionDir(
  sessionDir: string,
  options?: { allowMissingMeta?: boolean; fallbackCwd?: string },
): Promise<CursorStoredSession | null> {
  const sessionId = basename(sessionDir);
  if (!sessionId) return null;

  const resolvedDb = await resolveCursorSessionDbPath(sessionDir);
  if (!resolvedDb) return null;

  const meta = await readCursorSessionMeta(sessionDir);
  const allowMissingMeta =
    options?.allowMissingMeta === true ||
    (resolvedDb.kind === "store.db" && isLegacyCliChatDir(sessionDir));
  if (!meta && !allowMissingMeta) return null;

  const stats = await getCursorSessionFileStats(sessionDir);
  const cached = parsedCache.get(sessionDir);
  if (cached && stats?.mtime === cached.mtime && stats.size === cached.size) {
    parsedCache.delete(sessionDir);
    parsedCache.set(sessionDir, cached);
    const cwd = meta?.cwd ?? options?.fallbackCwd ?? cached.session.cwd;
    if (!cwd) return null;
    return {
      ...cached.session,
      cwd,
      title: meta?.title ?? cached.session.title,
      ...(meta?.isArchived || cached.session.isArchived
        ? { isArchived: true }
        : {}),
      // Pinning only rewrites meta.json; read it fresh rather than from cache.
      pinnedAtMs: meta?.pinnedAtMs,
      messages: cached.session.messages.slice(),
    };
  }

  const stored = await withSqliteDatabase(resolvedDb.dbPath, null, (db) =>
    resolvedDb.kind === "session.sqlite"
      ? readHostStore(db)
      : readAcpOrChatStore(db),
  );
  if (!stored) {
    forgetParsed(sessionDir);
    return null;
  }

  const cwd = meta?.cwd ?? options?.fallbackCwd ?? stored.workspacePath ?? null;
  if (!cwd) {
    forgetParsed(sessionDir);
    return null;
  }

  const createdMs = meta?.createdAtMs ?? stored.createdAtMs ?? Date.now();
  const createdAt = new Date(createdMs).toISOString();
  const updatedMs = stats?.mtime ?? meta?.updatedAtMs;
  const session: CursorStoredSession = {
    sessionId,
    cwd,
    title: meta?.title ?? stored.name,
    createdAt,
    // Keep the store's createdAt when the files disappear mid-read.
    updatedAt:
      updatedMs !== undefined ? new Date(updatedMs).toISOString() : createdAt,
    messages: stored.messages,
    contextUsage: stored.contextUsage,
    ...(meta?.isArchived || stored.isArchived ? { isArchived: true } : {}),
    ...(meta?.pinnedAtMs !== undefined ? { pinnedAtMs: meta.pinnedAtMs } : {}),
  };
  if (stats) rememberParsed(sessionDir, stats, session);
  return { ...session, messages: session.messages.slice() };
}

interface StoreRead {
  name: string | null;
  createdAtMs: number | undefined;
  workspacePath: string | null;
  isArchived: boolean;
  messages: CursorTranscriptMessage[];
  contextUsage?: ContextUsage;
}

function toBuffer(value: unknown): Buffer | null {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === "string") return Buffer.from(value, "utf8");
  return null;
}

function extractTurnsFromRoot(rootBytes: Buffer): string[] {
  return protobufDigestFields(rootBytes)
    .filter((child) => child.field === 8)
    .map((child) => child.id);
}

function extractWorkspacePathFromBlobs(
  blobs: Map<string, Buffer>,
): string | null {
  for (const data of blobs.values()) {
    if (data[0] !== 0x7b || data.length > 64_000) continue;
    if (!data.includes("<user_info>")) continue;
    try {
      const parsed = JSON.parse(data.toString("utf8")) as {
        role?: unknown;
        content?: unknown;
      };
      if (parsed.role !== "user") continue;
      const raw = flattenText(parsed.content);
      const match = USER_INFO_WORKSPACE_PATH_RE.exec(raw);
      const ws = match?.[1]?.trim();
      if (ws) return ws;
    } catch {
      // Ignore non-JSON or unrelated blobs.
    }
  }
  return null;
}

export function readCursorAcpStoreRaw(
  db: Pick<SqliteDatabase, "prepare">,
): CursorRawStoreSnapshot | null {
  const metaRow = db.prepare("SELECT value FROM meta WHERE key = ?").get("0");
  const value = metaRow?.value;
  if (typeof value !== "string" || value.length === 0) return null;
  let storeMeta: StoreMeta;
  try {
    const json = Buffer.from(value, "hex").toString("utf8");
    storeMeta = JSON.parse(json) as StoreMeta;
  } catch {
    return null;
  }
  const root = storeMeta.latestRootBlobId;
  if (typeof root !== "string" || !HEX_64_RE.test(root)) return null;

  const blobs = new Map<string, Buffer>();
  for (const row of db.prepare("SELECT id, data FROM blobs").all()) {
    const id = row.id;
    const buf = toBuffer(row.data);
    if (typeof id === "string" && buf) blobs.set(id, buf);
  }

  const rootBytes = blobs.get(root);
  if (!rootBytes) return null;

  return {
    rootHex: root,
    rootBytes,
    turns: extractTurnsFromRoot(rootBytes),
    createdAtMs: finiteTimestamp(storeMeta.createdAt),
    name:
      typeof storeMeta.name === "string" &&
      storeMeta.name.trim().length > 0 &&
      storeMeta.name !== "New Agent"
        ? storeMeta.name
        : null,
    workspacePath: extractWorkspacePathFromBlobs(blobs),
    isArchived: false,
    rawMeta: storeMeta,
    blobs,
  };
}

function readAcpOrChatStore(
  db: Pick<SqliteDatabase, "prepare">,
): StoreRead | null {
  const raw = readCursorAcpStoreRaw(db);
  if (!raw) return null;
  const messages: CursorTranscriptMessage[] = [];
  walkBlob(raw.rootHex, raw.blobs, new Set(), messages, 0);
  return {
    name: raw.name,
    createdAtMs: raw.createdAtMs,
    workspacePath: raw.workspacePath,
    isArchived: false,
    messages,
    contextUsage: readCursorContextUsage(raw.rootBytes),
  };
}

interface HostSessionManifest {
  manifestVersion: 1 | 2;
  sessionId: string;
  latestRootBlobIdHex: string;
  origin?: string;
  createdAtMs?: number;
  listHeads?: { turns: number; prompt: number; archives: number };
  latestStructureIdHex?: string;
  conversionEpoch?: number;
}

interface LinearRootHeader {
  version: 1;
  promptPrefix: string[];
  summarySlot: string[];
  body: [number, number];
  lastTurn?: string;
  turns: [number, number];
  archives: [number, number];
  structureId?: string;
  epoch?: number;
}

function isRangeTuple(value: unknown): value is [number, number] {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    typeof value[0] === "number" &&
    typeof value[1] === "number" &&
    Number.isInteger(value[0]) &&
    Number.isInteger(value[1]) &&
    value[0] >= 0 &&
    value[1] >= value[0]
  );
}

function isHex64Array(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.every((item) => typeof item === "string" && HEX_64_RE.test(item))
  );
}

function parseLinearRootHeader(
  rootRaw: Buffer,
): { header: LinearRootHeader; scalars: Buffer } | null {
  if (rootRaw.length < 4) return null;
  const headerLen = rootRaw.readUInt32LE(0);
  const headerEnd = 4 + headerLen;
  if (headerLen > 1_000_000 || headerEnd > rootRaw.length) return null;
  try {
    const parsed = JSON.parse(
      rootRaw.subarray(4, headerEnd).toString("utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (
      obj.version !== 1 ||
      !isHex64Array(obj.promptPrefix) ||
      !isHex64Array(obj.summarySlot) ||
      !isRangeTuple(obj.body) ||
      !isRangeTuple(obj.turns) ||
      !isRangeTuple(obj.archives)
    ) {
      return null;
    }
    if (
      obj.lastTurn !== undefined &&
      (typeof obj.lastTurn !== "string" || !HEX_64_RE.test(obj.lastTurn))
    ) {
      return null;
    }
    return {
      header: {
        version: 1,
        promptPrefix: obj.promptPrefix,
        summarySlot: obj.summarySlot,
        body: obj.body,
        turns: obj.turns,
        archives: obj.archives,
        ...(typeof obj.lastTurn === "string" ? { lastTurn: obj.lastTurn } : {}),
        ...(typeof obj.structureId === "string"
          ? { structureId: obj.structureId }
          : {}),
        ...(typeof obj.epoch === "number" ? { epoch: obj.epoch } : {}),
      },
      scalars: rootRaw.subarray(headerEnd),
    };
  } catch {
    return null;
  }
}

function splitProtobufFieldChunks(
  data: Buffer,
): Array<{ field: number; chunk: Buffer }> | null {
  const chunks: Array<{ field: number; chunk: Buffer }> = [];
  let offset = 0;
  const readVarint64 = (): bigint | null => {
    let result = 0n;
    for (let shift = 0n; shift <= 63n; shift += 7n) {
      const byte = data[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) return null;
      result |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return result;
    }
    return null;
  };
  while (offset < data.length) {
    const start = offset;
    const tag = readVarint64();
    if (tag === null) return null;
    const field = Number(tag >> 3n);
    if (field < 1 || field > 0x1fff_ffff) return null;
    const wire = Number(tag & 7n);
    if (wire === 0) {
      if (readVarint64() === null) return null;
    } else if (wire === 2) {
      const lenBig = readVarint64();
      if (lenBig === null) return null;
      const len = Number(lenBig);
      if (!Number.isSafeInteger(len) || len < 0 || len > data.length - offset) {
        return null;
      }
      offset += len;
    } else if (wire === 1) {
      if (offset + 8 > data.length) return null;
      offset += 8;
    } else if (wire === 5) {
      if (offset + 4 > data.length) return null;
      offset += 4;
    } else {
      return null;
    }
    chunks.push({ field, chunk: data.subarray(start, offset) });
  }
  return chunks;
}

function encodeDigestList(tagByte: number, ids: readonly Buffer[]): Buffer[] {
  const parts: Buffer[] = [];
  const prefix = Buffer.from([tagByte, 32]);
  for (const id of ids) {
    parts.push(prefix, id);
  }
  return parts;
}

/**
 * Reassemble a `ConversationStateStructure` protobuf from Cursor's
 * `manifestVersion: 2` linear root blob and `agentHost:{prompt,turns,archives}`
 * range rows.
 */
export function reconstructLinearConversationState(
  rootRaw: Buffer,
  readRange: (
    kind: "turns" | "prompt" | "archives",
    start: number,
    end: number,
  ) => Buffer[] | null,
): { rootBytes: Buffer; turns: string[] } | null {
  const parsed = parseLinearRootHeader(rootRaw);
  if (!parsed) return null;
  const { header, scalars } = parsed;

  const bodyRows = readRange("prompt", header.body[0], header.body[1]);
  const turnRows = readRange("turns", header.turns[0], header.turns[1]);
  const archiveRows = readRange(
    "archives",
    header.archives[0],
    header.archives[1],
  );
  if (!bodyRows || !turnRows || !archiveRows) return null;
  if (
    bodyRows.some((row) => row.length !== 32) ||
    turnRows.some((row) => row.length !== 32)
  ) {
    return null;
  }

  const archiveIds: Buffer[] = [];
  for (const row of archiveRows) {
    if (row.length < 42) return null;
    const slotCount = row.readUInt16LE(32);
    if (row.length !== 42 + slotCount * 32) return null;
    archiveIds.push(row.subarray(0, 32));
  }

  const promptIds = [
    ...header.promptPrefix.map((hex) => Buffer.from(hex, "hex")),
    ...header.summarySlot.map((hex) => Buffer.from(hex, "hex")),
    ...bodyRows,
  ];
  const turnIds = header.lastTurn
    ? [...turnRows, Buffer.from(header.lastTurn, "hex")]
    : [...turnRows];

  const scalarChunks = splitProtobufFieldChunks(scalars);
  if (!scalarChunks) return null;

  // Strip fields 1, 8, 13 if present, and splice the rehydrated lists in exact
  // protobuf field-number order so the output matches @bufbuild/protobuf bytes.
  const parts: Buffer[] = [];
  let emitted1 = false;
  let emitted8 = false;
  let emitted13 = false;
  for (const { field, chunk } of scalarChunks) {
    if (field === 1 || field === 8 || field === 13) continue;
    if (!emitted1 && field > 1) {
      parts.push(...encodeDigestList(0x0a, promptIds));
      emitted1 = true;
    }
    if (!emitted8 && field > 8) {
      parts.push(...encodeDigestList(0x42, turnIds));
      emitted8 = true;
    }
    if (!emitted13 && field > 13) {
      parts.push(...encodeDigestList(0x6a, archiveIds));
      emitted13 = true;
    }
    parts.push(chunk);
  }
  if (!emitted1) parts.push(...encodeDigestList(0x0a, promptIds));
  if (!emitted8) parts.push(...encodeDigestList(0x42, turnIds));
  if (!emitted13) parts.push(...encodeDigestList(0x6a, archiveIds));

  return {
    rootBytes: Buffer.concat(parts),
    turns: turnIds.map((id) => id.toString("hex")),
  };
}

/**
 * Cursor CLI's `unified-session-mirror` sets `conversationStartedTimeZone`
 * (field 27) when `conversationStartedTimestampMs` (field 26) is set without a
 * timezone, so `agent acp` / `agent --resume` sees a complete root.
 */
export function ensureConversationStartedTimeZone(rootBytes: Buffer): Buffer {
  const chunks = splitProtobufFieldChunks(rootBytes);
  if (!chunks) return rootBytes;
  const hasTimestamp = chunks.some((c) => c.field === 26);
  const hasTimeZone = chunks.some((c) => c.field === 27);
  if (!hasTimestamp || hasTimeZone) return rootBytes;

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  const tzBytes = Buffer.from(tz, "utf8");
  if (tzBytes.length === 0 || tzBytes.length > 127) return rootBytes;
  // Field 27, wire type 2 (length-delimited): (27 << 3) | 2 = 218 = 0xda 0x01
  const tzChunk = Buffer.concat([
    Buffer.from([0xda, 0x01, tzBytes.length]),
    tzBytes,
  ]);

  const parts: Buffer[] = [];
  let inserted = false;
  for (const { field, chunk } of chunks) {
    if (!inserted && field > 27) {
      parts.push(tzChunk);
      inserted = true;
    }
    parts.push(chunk);
  }
  if (!inserted) parts.push(tzChunk);
  return Buffer.concat(parts);
}

function hostRangeKey(
  kind: "turns" | "prompt" | "archives",
  index: number,
): string {
  return `agentHost:${kind}:${String(index).padStart(12, "0")}`;
}

function readJsonItem<T>(
  db: Pick<SqliteDatabase, "prepare">,
  key: string,
): T | null {
  const row = db.prepare("SELECT value FROM ItemTable WHERE key = ?").get(key);
  const buf = toBuffer(row?.value);
  if (!buf || buf.length === 0) return null;
  try {
    return JSON.parse(buf.toString("utf8")) as T;
  } catch {
    return null;
  }
}

export function readCursorHostSqliteRaw(
  db: Pick<SqliteDatabase, "prepare">,
): CursorRawStoreSnapshot | null {
  const manifest = readJsonItem<HostSessionManifest>(
    db,
    "agentHost:sessionManifest",
  );
  if (
    !manifest ||
    (manifest.manifestVersion !== 1 && manifest.manifestVersion !== 2) ||
    typeof manifest.latestRootBlobIdHex !== "string" ||
    !HEX_64_RE.test(manifest.latestRootBlobIdHex)
  ) {
    return null;
  }

  const projection = readJsonItem<{
    title?: unknown;
    isArchived?: unknown;
  }>(db, "agentHost:listingProjection");

  const blobs = new Map<string, Buffer>();
  const blobRows = db
    .prepare(
      "SELECT key, value FROM cursorDiskKV WHERE key >= ? AND key < ? AND value IS NOT NULL",
    )
    .all(AGENT_KV_BLOB_PREFIX, AGENT_KV_BLOB_END);
  for (const row of blobRows) {
    if (typeof row.key !== "string") continue;
    const id = row.key.slice(AGENT_KV_BLOB_PREFIX.length);
    const buf = toBuffer(row.value);
    if (HEX_64_RE.test(id) && buf) blobs.set(id, buf);
  }

  const rawRoot = blobs.get(manifest.latestRootBlobIdHex);
  if (!rawRoot) return null;

  let rootBytes: Buffer;
  let turns: string[];
  if (manifest.manifestVersion === 1) {
    const hash = createHash("sha256").update(rawRoot).digest("hex");
    if (hash !== manifest.latestRootBlobIdHex) return null;
    rootBytes = rawRoot;
    turns = extractTurnsFromRoot(rootBytes);
  } else {
    const rangeStmt = db.prepare(
      "SELECT value FROM cursorDiskKV WHERE key >= ? AND key < ? AND value IS NOT NULL ORDER BY key",
    );
    const reconstructed = reconstructLinearConversationState(
      rawRoot,
      (kind, start, end) => {
        if (end === start) return [];
        const rows = rangeStmt.all(
          hostRangeKey(kind, start),
          hostRangeKey(kind, end),
        );
        if (rows.length !== end - start) return null;
        const out: Buffer[] = [];
        for (const r of rows) {
          const buf = toBuffer(r.value);
          if (!buf) return null;
          out.push(buf);
        }
        return out;
      },
    );
    if (!reconstructed) return null;
    rootBytes = ensureConversationStartedTimeZone(reconstructed.rootBytes);
    turns = reconstructed.turns;
  }

  const rootHex = createHash("sha256").update(rootBytes).digest("hex");
  blobs.set(rootHex, rootBytes);

  const title =
    typeof projection?.title === "string" && projection.title.trim().length > 0
      ? projection.title
      : null;

  return {
    rootHex,
    rootBytes,
    turns,
    createdAtMs: finiteTimestamp(manifest.createdAtMs),
    name: title,
    workspacePath: extractWorkspacePathFromBlobs(blobs),
    isArchived: projection?.isArchived === true,
    rawMeta: null,
    blobs,
  };
}

function readHostStore(db: Pick<SqliteDatabase, "prepare">): StoreRead | null {
  const raw = readCursorHostSqliteRaw(db);
  if (!raw) return null;
  const messages: CursorTranscriptMessage[] = [];
  walkBlob(raw.rootHex, raw.blobs, new Set(), messages, 0);
  return {
    name: raw.name,
    createdAtMs: raw.createdAtMs,
    workspacePath: raw.workspacePath,
    isArchived: raw.isArchived,
    messages,
    contextUsage: readCursorContextUsage(raw.rootBytes),
  };
}

function walkBlob(
  id: string,
  blobs: Map<string, Buffer>,
  seen: Set<string>,
  out: CursorTranscriptMessage[],
  depth: number,
): void {
  if (depth > 64 || seen.has(id)) return;
  seen.add(id);
  const data = blobs.get(id);
  if (!data || data.length === 0 || data.length > 4_000_000) return;

  if (data[0] === 0x7b) {
    if (data.length > 2_000_000) return;
    const message = transcriptFromJsonBlob(id, data);
    if (message) out.push(message);
    return;
  }

  const children = protobufDigestFields(data);
  const ordered = [
    ...children.filter((child) => child.field === COMPACTION_RECORD_FIELD),
    ...children.filter((child) => child.field !== COMPACTION_RECORD_FIELD),
  ];
  for (const child of ordered) {
    if (blobs.has(child.id)) walkBlob(child.id, blobs, seen, out, depth + 1);
  }
}

function transcriptFromJsonBlob(
  id: string,
  data: Buffer,
): CursorTranscriptMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const role = (parsed as { role?: unknown }).role;
  const content = (parsed as { content?: unknown }).content;
  if (role === "user") {
    const raw = flattenText(content);
    const summary =
      raw.match(CONVERSATION_SUMMARY_RE) ??
      raw.match(PREVIOUS_CONVERSATION_SUMMARY_RE);
    if (summary) {
      return {
        id: `cursor-${id.slice(0, 12)}`,
        role: "compaction",
        text: summary[1]?.trim() ?? "",
      };
    }
    const query = raw.match(USER_QUERY_RE)?.[1]?.trim() ?? "";
    const followUp = CURSOR_TASK_FOLLOWUP_RE.test(query);
    if (raw.includes("<system_notification>") && (!query || followUp)) {
      return {
        id: `cursor-${id.slice(0, 12)}`,
        role: "notice",
        text: formatCursorTaskNotice(raw),
      };
    }
    const text = extractUserText(content);
    if (!text || CURSOR_TASK_FOLLOWUP_RE.test(text)) return null;
    return { id: `cursor-${id.slice(0, 12)}`, role: "user", text };
  }
  if (role === "assistant") {
    const extracted = extractAssistant(content);
    const blocks = extractBlocks(content);
    if (!extracted && !blocks.length) return null;
    return {
      id: `cursor-${id.slice(0, 12)}`,
      role: "assistant",
      text: extracted?.text ?? "",
      ...(extracted?.reasoning ? { reasoning: extracted.reasoning } : {}),
      ...(blocks.some((block) => block.type === "tool_use") ? { blocks } : {}),
    };
  }
  if (role === "tool") {
    const blocks = extractBlocks(content, parsed as Record<string, unknown>);
    if (!blocks.length) return null;
    return { id: `cursor-${id.slice(0, 12)}`, role: "tool", text: "", blocks };
  }
  return null;
}

function extractBlocks(
  content: unknown,
  message?: Record<string, unknown>,
): NonNullable<CursorTranscriptMessage["blocks"]> {
  if (!Array.isArray(content)) return [];
  const blocks: NonNullable<CursorTranscriptMessage["blocks"]> = [];
  for (const value of content) {
    if (!value || typeof value !== "object") continue;
    const part = value as Record<string, unknown>;
    if (part.type === "text" && typeof part.text === "string")
      blocks.push({ type: "text", text: part.text });
    if (
      (part.type === "reasoning" || part.type === "thinking") &&
      typeof part.text === "string" &&
      part.text
    )
      blocks.push({ type: "thinking", thinking: part.text });
    if (
      part.type === "tool-call" &&
      typeof part.toolCallId === "string" &&
      typeof part.toolName === "string"
    ) {
      const input =
        part.args && typeof part.args === "object" && !Array.isArray(part.args)
          ? { ...(part.args as Record<string, unknown>) }
          : {};
      if (typeof input.path === "string" && input.file_path === undefined)
        input.file_path = input.path;
      if (
        part.toolName === "Write" &&
        typeof input.contents === "string" &&
        input.content === undefined
      )
        input.content = input.contents;
      blocks.push({
        type: "tool_use",
        id: part.toolCallId,
        name: part.toolName === "Shell" ? "Bash" : part.toolName,
        input,
      });
    }
    if (part.type === "tool-result" && typeof part.toolCallId === "string") {
      const native = (
        message?.providerOptions as
          | {
              cursor?: {
                highLevelToolCallResult?: {
                  isError?: boolean;
                  output?: { failure?: unknown };
                };
              };
            }
          | undefined
      )?.cursor?.highLevelToolCallResult;
      const isError =
        part.isError === true ||
        native?.isError === true ||
        native?.output?.failure !== undefined;
      blocks.push({
        type: "tool_result",
        tool_use_id: part.toolCallId,
        content:
          typeof part.result === "string"
            ? part.result
            : JSON.stringify(part.result ?? ""),
        ...(isError ? { is_error: true } : {}),
      });
    }
  }
  return blocks;
}

/** One line a system row can show: task title plus kind, status, and detail. */
function formatCursorTaskNotice(raw: string): string {
  const body = /<task>\s*([\s\S]*?)\s*<\/task>/.exec(raw)?.[1] ?? "";
  const field = (name: string) =>
    new RegExp(`(?:^|\\n)\\s*${name}:\\s*(.+)$`, "m").exec(body)?.[1]?.trim() ??
    "";
  const title = field("title");
  const meta = [field("kind"), field("status"), field("detail")]
    .filter(Boolean)
    .join(", ");
  if (title && meta) return `${title} (${meta})`;
  return title || meta || "task finished";
}

function extractUserText(content: unknown): string | null {
  const raw = flattenText(content);
  if (!raw) return null;
  const query = raw.match(USER_QUERY_RE);
  if (query?.[1]?.trim()) return query[1].trim();
  if (raw.includes("<user_info>") || raw.includes("<timestamp>")) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function extractAssistant(
  content: unknown,
): { text: string; reasoning?: string } | null {
  if (typeof content === "string") {
    const text = content.trim();
    return text ? { text } : null;
  }
  if (!Array.isArray(content)) return null;
  const texts: string[] = [];
  const reasoning: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const type = (part as { type?: unknown }).type;
    const text = (part as { text?: unknown }).text;
    if (typeof text !== "string" || text.trim().length === 0) continue;
    if (type === "reasoning" || type === "thinking")
      reasoning.push(text.trim());
    else if (type === "text" || type === undefined) texts.push(text);
  }
  if (texts.length === 0 && reasoning.length === 0) return null;
  return {
    text: texts.join(""),
    ...(reasoning.length > 0 ? { reasoning: reasoning.join("") } : {}),
  };
}

function flattenText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (!part || typeof part !== "object") return "";
      const text = (part as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .join("");
}

/** Length-delimited protobuf fields whose payload is a 32-byte blob digest. */
export function protobufDigestChildren(data: Buffer): string[] {
  return protobufDigestFields(data).map((child) => child.id);
}

function protobufDigestFields(
  data: Buffer,
): Array<{ field: number; id: string }> {
  const children: Array<{ field: number; id: string }> = [];
  let offset = 0;
  while (offset < data.length) {
    const tag = readVarint(data, offset);
    if (!tag) break;
    offset = tag.next;
    const wire = tag.value % 8;
    if (wire === 0) {
      const value = readVarint(data, offset);
      if (!value) break;
      offset = value.next;
      continue;
    }
    if (wire === 1) {
      offset += 8;
      continue;
    }
    if (wire === 5) {
      offset += 4;
      continue;
    }
    if (wire !== 2) break;
    const length = readVarint(data, offset);
    if (!length) break;
    offset = length.next;
    // Lengths are unsigned, so this keeps `end` inside the blob and ahead of
    // `offset`: every iteration moves forward.
    if (length.value > data.length - offset) break;
    const end = offset + length.value;
    const chunk = data.subarray(offset, end);
    if (chunk.length === 32)
      children.push({
        field: Math.floor(tag.value / 8),
        id: Buffer.from(chunk).toString("hex"),
      });
    offset = end;
  }
  return children;
}

/**
 * Unsigned varint as a safe integer, or null when truncated or wider than
 * 2^53. Bitwise shifts would wrap the fifth byte into a negative int32.
 */
function readVarint(
  data: Buffer,
  offset: number,
): { value: number; next: number } | null {
  let value = 0;
  let scale = 1;
  for (let index = offset; index < data.length && index < offset + 8; index++) {
    const byte = data[index] as number;
    value += (byte & 0x7f) * scale;
    if ((byte & 0x80) === 0)
      return Number.isSafeInteger(value) ? { value, next: index + 1 } : null;
    scale *= 0x80;
  }
  return null;
}
