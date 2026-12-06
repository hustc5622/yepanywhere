import { createHash, randomBytes } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ArchiveError,
  SessionArchiveService,
} from "../../src/archive/SessionArchiveService.js";
import { CursorSessionScanner } from "../../src/projects/cursor-scanner.js";
import {
  cursorChatsWorkspaceHash,
  ensureCursorAcpSessionMaterialized,
  materializeCursorSessionForCliChat,
  resetCursorHostCachesForTests,
} from "../../src/sessions/cursor-host-store.js";
import {
  CursorSessionReader,
  cursorSessionIdFromWatchPath,
} from "../../src/sessions/cursor-reader.js";
import {
  protobufDigestChildren,
  readCursorSessionDir,
  resetCursorParsedCacheForTests,
} from "../../src/sessions/cursor-store.js";

function openSqlite() {
  const sqlite = process.getBuiltinModule?.("node:sqlite") as
    | {
        DatabaseSync: new (
          path: string,
        ) => {
          exec(sql: string): void;
          prepare(sql: string): {
            run(...params: unknown[]): unknown;
            get(...params: unknown[]): Record<string, unknown> | undefined;
          };
          close(): void;
        };
      }
    | undefined;
  if (!sqlite) throw new Error("node:sqlite unavailable");
  return sqlite;
}

function sha256(buf: Buffer): Buffer {
  return createHash("sha256").update(buf).digest();
}

function encodeVarint(value: bigint): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80n) {
    bytes.push(Number(remaining & 0x7fn) | 0x80);
    remaining >>= 7n;
  }
  bytes.push(Number(remaining));
  return Buffer.from(bytes);
}

function protoBytes(field: number, payload: Buffer): Buffer {
  return Buffer.concat([
    encodeVarint(BigInt((field << 3) | 2)),
    encodeVarint(BigInt(payload.length)),
    payload,
  ]);
}

function protoVarint(field: number, value: bigint): Buffer {
  return Buffer.concat([
    encodeVarint(BigInt((field << 3) | 0)),
    encodeVarint(value),
  ]);
}

interface HostSessionFixtureInput {
  daemonDir: string;
  sessionId: string;
  cwd?: string;
  title?: string;
  isArchived?: boolean;
  turns: Array<{ user: string; assistant: string }>;
  compactionSummary?: string;
  includeContextUsage?: boolean;
  createdAtMs?: number;
  updatedAtMs?: number;
  /** Cursor App sidebar pin timestamp written to meta.json. */
  pinnedAtMs?: number;
}

/** Rewrite only meta.json the way Cursor App does when (un)pinning a chat. */
async function setHostPinnedAtMs(
  sessionDir: string,
  pinnedAtMs: number | null,
): Promise<void> {
  const metaPath = join(sessionDir, "meta.json");
  const meta = JSON.parse(await readFile(metaPath, "utf8")) as Record<
    string,
    unknown
  >;
  meta.pinnedAtMs = pinnedAtMs;
  await writeFile(metaPath, JSON.stringify(meta), "utf8");
}

async function writeLinearHostSession(input: HostSessionFixtureInput): Promise<{
  sessionDir: string;
  dbPath: string;
}> {
  const sessionDir = join(input.daemonDir, "sessions", input.sessionId);
  await mkdir(sessionDir, { recursive: true });
  const dbPath = join(sessionDir, "session.sqlite");
  const sqlite = openSqlite();
  const db = new sqlite.DatabaseSync(dbPath);

  try {
    db.exec(
      "PRAGMA journal_mode = WAL;\n" +
        "PRAGMA wal_autocheckpoint = 0;\n" +
        "CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);\n" +
        "CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);",
    );

    const setItem = db.prepare(
      "INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)",
    );
    const setKv = db.prepare(
      "INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)",
    );
    const putBlob = (payload: Buffer): Buffer => {
      const id = sha256(payload);
      setKv.run(`agentKv:blob:${id.toString("hex")}`, payload);
      return id;
    };

    const preambleId = putBlob(
      Buffer.from(
        JSON.stringify({
          role: "user",
          content: `<user_info>\nWorkspace Path: ${input.cwd ?? "/tmp/default"}\n</user_info>`,
        }),
      ),
    );
    const promptPrefix = [preambleId.toString("hex")];
    const summarySlot: string[] = [];
    const archiveIds: Buffer[] = [];

    if (input.compactionSummary) {
      const preUser = putBlob(
        Buffer.from(
          JSON.stringify({
            role: "user",
            content: "<user_query>Earlier question</user_query>",
          }),
        ),
      );
      const preAssistant = putBlob(
        Buffer.from(
          JSON.stringify({
            role: "assistant",
            content: "Earlier answer",
          }),
        ),
      );
      const summaryMsg = putBlob(
        Buffer.from(
          JSON.stringify({
            role: "user",
            content: `[Previous conversation summary]: ${input.compactionSummary}`,
          }),
        ),
      );
      const archiveNode = putBlob(
        Buffer.concat([
          protoBytes(1, preUser),
          protoBytes(1, preAssistant),
          protoBytes(4, summaryMsg),
        ]),
      );
      archiveIds.push(archiveNode);
      summarySlot.push(summaryMsg.toString("hex"));
    }

    const bodyIds: Buffer[] = [];
    const turnIds: Buffer[] = [];
    for (const turn of input.turns) {
      const u = putBlob(
        Buffer.from(
          JSON.stringify({
            role: "user",
            content: `<user_query>${turn.user}</user_query>`,
          }),
        ),
      );
      const a = putBlob(
        Buffer.from(
          JSON.stringify({
            role: "assistant",
            content: [{ type: "text", text: turn.assistant }],
          }),
        ),
      );
      bodyIds.push(u, a);
      // Turn structure node referencing user + step blobs
      const turnNode = putBlob(
        Buffer.concat([protoBytes(1, u), protoBytes(2, a)]),
      );
      turnIds.push(turnNode);
    }

    for (let i = 0; i < bodyIds.length; i++) {
      setKv.run(
        `agentHost:prompt:${String(i).padStart(12, "0")}`,
        bodyIds[i] as Buffer,
      );
    }
    const persistedTurnCount = Math.max(0, turnIds.length - 1);
    for (let i = 0; i < persistedTurnCount; i++) {
      setKv.run(
        `agentHost:turns:${String(i).padStart(12, "0")}`,
        turnIds[i] as Buffer,
      );
    }
    const lastTurn =
      turnIds.length > 0 ? turnIds.at(-1)?.toString("hex") : undefined;

    for (let i = 0; i < archiveIds.length; i++) {
      const archiveRow = Buffer.alloc(42);
      (archiveIds[i] as Buffer).copy(archiveRow, 0);
      archiveRow.writeUInt16LE(0, 32);
      archiveRow.writeUInt32LE(0, 34);
      archiveRow.writeUInt32LE(2, 38);
      setKv.run(
        `agentHost:archives:${String(i).padStart(12, "0")}`,
        archiveRow,
      );
    }

    const scalarParts: Buffer[] = [];
    if (input.includeContextUsage) {
      // ConversationStateStructure.token_details (field 5): used=25000, max=200000
      const tokenDetails = Buffer.concat([
        protoVarint(1, 25_000n),
        protoVarint(2, 200_000n),
      ]);
      scalarParts.push(protoBytes(5, tokenDetails));
    }
    // Field 26: conversationStartedTimestampMs (without field 27 timezone)
    const createdAtMs = input.createdAtMs ?? 1_796_269_380_866;
    scalarParts.push(protoVarint(26, BigInt(createdAtMs)));
    const scalars = Buffer.concat(scalarParts);

    const headerJson = Buffer.from(
      JSON.stringify({
        version: 1,
        promptPrefix,
        summarySlot,
        body: [0, bodyIds.length],
        ...(lastTurn ? { lastTurn } : {}),
        turns: [0, persistedTurnCount],
        archives: [0, archiveIds.length],
      }),
      "utf8",
    );
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32LE(headerJson.length, 0);
    const linearRoot = Buffer.concat([lenBuf, headerJson, scalars]);
    const linearRootHex = putBlob(linearRoot).toString("hex");

    setItem.run(
      "agentHost:sessionManifest",
      Buffer.from(
        JSON.stringify({
          manifestVersion: 2,
          sessionId: input.sessionId,
          origin: "host-native",
          createdAtMs,
          migratedBlobCount: 0,
          latestRootBlobIdHex: linearRootHex,
          listHeads: {
            turns: persistedTurnCount,
            prompt: bodyIds.length,
            archives: archiveIds.length,
          },
        }),
      ),
    );
    const updatedAtMs =
      input.updatedAtMs ??
      (input.createdAtMs !== undefined ? input.createdAtMs + 1000 : Date.now());
    setItem.run(
      "agentHost:listingProjection",
      Buffer.from(
        JSON.stringify({
          ...(input.title ? { title: input.title } : {}),
          isArchived: Boolean(input.isArchived),
          updatedAtMs,
        }),
      ),
    );

    await writeFile(
      join(sessionDir, "meta.json"),
      JSON.stringify({
        schemaVersion: 1,
        sessionId: input.sessionId,
        origin: "host-native",
        createdAtMs,
        updatedAtMs,
        ...(input.title ? { title: input.title } : {}),
        isArchived: Boolean(input.isArchived),
        ...(input.pinnedAtMs !== undefined
          ? { pinnedAtMs: input.pinnedAtMs }
          : {}),
        ...(input.cwd ? { workspacePaths: [input.cwd] } : {}),
        latestRootBlobIdHex: linearRootHex,
      }),
      "utf8",
    );
  } finally {
    db.close();
  }

  return { sessionDir, dbPath };
}

describe("Cursor App (agent-host-daemon) and CLI chats multi-source integration", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    resetCursorParsedCacheForTests();
    resetCursorHostCachesForTests();
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("discovers and reads manifestVersion 2 linear sessions without touching SQLite mtime, while filtering subagents, archived, and blank tabs", async () => {
    const root = await mkdtemp(join(tmpdir(), "cursor-multi-"));
    tempDirs.push(root);
    const acpDir = join(root, "acp-sessions");
    const daemonDir = join(root, "agent-host-daemon");
    const chatsDir = join(root, "chats");
    await mkdir(acpDir, { recursive: true });
    await mkdir(daemonDir, { recursive: true });

    const mainId = "94a653cb-d779-4708-99aa-d803bcdd7f2b";
    const childId = "aba24245-f841-4c7f-bb3a-27f00c6c5a28";
    const archivedId = "18dca1ce-bcd6-4c9a-9c2d-d6cd3ff7026e";
    const emptyId = "00000000-0000-4000-8000-000000000000";

    const main = await writeLinearHostSession({
      daemonDir,
      sessionId: mainId,
      cwd: "/tmp/gpu-eval",
      title: "Observability plan implementation",
      compactionSummary: "Implemented baseline metrics",
      includeContextUsage: true,
      turns: [
        {
          user: "Run QA suite",
          assistant: "Suite 6 passed with 95% consistency.",
        },
      ],
    });
    await writeLinearHostSession({
      daemonDir,
      sessionId: childId,
      cwd: "/tmp/gpu-eval",
      title: "Subagent worker",
      turns: [{ user: "Subtask", assistant: "Done" }],
    });
    await writeLinearHostSession({
      daemonDir,
      sessionId: archivedId,
      cwd: "/tmp/gpu-eval",
      title: "Archived chat",
      isArchived: true,
      turns: [{ user: "Old", assistant: "Old reply" }],
    });
    await writeLinearHostSession({
      daemonDir,
      sessionId: emptyId,
      cwd: "/tmp/gpu-eval",
      title: "Blank tab",
      turns: [],
    });

    // Record childId as a subagent child in data.sqlite
    const sqlite = openSqlite();
    const globalDb = new sqlite.DatabaseSync(join(daemonDir, "data.sqlite"));
    try {
      globalDb.exec(
        "CREATE TABLE ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB);",
      );
      globalDb
        .prepare("INSERT INTO ItemTable (key, value) VALUES (?, ?)")
        .run(
          `agentHostDaemon:subagentChild:${mainId}:call_1`,
          Buffer.from(JSON.stringify(childId)),
        );
    } finally {
      globalDb.close();
    }

    // Also add a legacy ~/.cursor/chats/<md5>/<id>/store.db session WITHOUT meta.json
    const legacyChatId = "633e3f96-0bda-4e71-ba7d-7f4cc9dc7d11";
    const legacyCwd = "/tmp/gpu-eval";
    const legacyHash = cursorChatsWorkspaceHash(legacyCwd);
    const legacyDir = join(chatsDir, legacyHash, legacyChatId);
    await mkdir(legacyDir, { recursive: true });
    const chatDb = new sqlite.DatabaseSync(join(legacyDir, "store.db"));
    try {
      chatDb.exec(
        "CREATE TABLE blobs (id TEXT PRIMARY KEY, data BLOB); CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);",
      );
      const put = (obj: unknown) => {
        const buf = Buffer.from(JSON.stringify(obj));
        const id = sha256(buf);
        chatDb
          .prepare("INSERT INTO blobs (id, data) VALUES (?, ?)")
          .run(id.toString("hex"), buf);
        return id;
      };
      const info = put({
        role: "user",
        content: `<user_info>\nWorkspace Path: ${legacyCwd}\n</user_info>`,
      });
      const q = put({
        role: "user",
        content: "<user_query>Legacy TUI question</user_query>",
      });
      const r = put({ role: "assistant", content: "Legacy TUI answer" });
      const rootBuf = Buffer.concat([
        protoBytes(1, info),
        protoBytes(1, q),
        protoBytes(1, r),
      ]);
      const rootId = sha256(rootBuf);
      chatDb
        .prepare("INSERT INTO blobs (id, data) VALUES (?, ?)")
        .run(rootId.toString("hex"), rootBuf);
      chatDb.prepare("INSERT INTO meta (key, value) VALUES ('0', ?)").run(
        Buffer.from(
          JSON.stringify({
            latestRootBlobId: rootId.toString("hex"),
            name: "Legacy TUI chat",
            createdAt: 1_700_000_000_000,
          }),
        ).toString("hex"),
      );
    } finally {
      chatDb.close();
    }

    // Hold an open writer with an un-checkpointed WAL frame (simulating a live
    // Cursor App daemon) and backdate both files to detect any WAL checkpoint or mtime write.
    const liveHolder = new sqlite.DatabaseSync(main.dbPath);
    try {
      liveHolder.exec("PRAGMA wal_autocheckpoint = 0;");
      liveHolder
        .prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)")
        .run("agentHost:heartbeat", Buffer.from('"alive"'));

      const fixedDate = new Date("2026-12-01T00:00:00.000Z");
      await utimes(main.dbPath, fixedDate, fixedDate);
      await utimes(`${main.dbPath}-wal`, fixedDate, fixedDate);
      const dbBefore = await stat(main.dbPath);
      const walBefore = await stat(`${main.dbPath}-wal`);

      const scanner = new CursorSessionScanner({
        sessionsDir: acpDir,
        hostDaemonDirs: [daemonDir],
        chatsDir,
      });
      const projects = await scanner.listProjects();
      expect(projects).toHaveLength(1);
      expect(projects[0]?.sessionCount).toBe(2);

      const reader = new CursorSessionReader({
        sessionsDir: acpDir,
        hostDaemonDirs: [daemonDir],
        chatsDir,
        projectPath: "/tmp/gpu-eval",
      });
      expect(reader.getIndexScopeKey(acpDir)).toBe(
        `cursor::${acpDir}::/private/tmp/gpu-eval::multi-source-v3`.replace(
          "/private/tmp",
          projects[0]?.path.startsWith("/private/tmp")
            ? "/private/tmp"
            : "/tmp",
        ),
      );
      const summaries = await reader.listSessions("proj" as never);
      expect(summaries.map((s) => s.id).sort()).toEqual(
        [mainId, legacyChatId].sort(),
      );

      const loaded = await reader.getSession(mainId, "proj" as never);
      expect(loaded?.summary).toMatchObject({
        id: mainId,
        title: "Observability plan implementation",
        lastTurnStatus: "completed",
        contextUsage: {
          inputTokens: 25_000,
          contextWindow: 200_000,
          percentage: 12.5,
        },
      });
      expect(
        loaded?.data.provider === "cursor"
          ? loaded.data.session.messages.map((m) => [m.role, m.text])
          : [],
      ).toEqual([
        ["user", "Earlier question"],
        ["assistant", "Earlier answer"],
        ["compaction", "Implemented baseline metrics"],
        ["user", "Run QA suite"],
        ["assistant", "Suite 6 passed with 95% consistency."],
      ]);

      const dbAfter = await stat(main.dbPath);
      const walAfter = await stat(`${main.dbPath}-wal`);
      expect(dbAfter.mtimeMs).toBe(dbBefore.mtimeMs);
      expect(walAfter.mtimeMs).toBe(walBefore.mtimeMs);
    } finally {
      liveHolder.close();
    }
  });

  it("materializes Cursor App sessions for ACP and CLI resume, fast-forwards when un-diverged, and preserves diverged ACP turns", async () => {
    const root = await mkdtemp(join(tmpdir(), "cursor-materialize-"));
    tempDirs.push(root);
    const acpDir = join(root, "acp-sessions");
    const daemonDir = join(root, "agent-host-daemon");
    const chatsDir = join(root, "chats");

    const sessionId = "fa2234f9-e773-4f5f-9171-06d1c9b751c7";
    const cwd = "/tmp/research_tasks";
    await writeLinearHostSession({
      daemonDir,
      sessionId,
      cwd,
      title: "Agent product quality assurance",
      turns: [{ user: "Turn 1", assistant: "Answer 1" }],
    });

    // 1. Materialize into ACP store.db
    const first = await ensureCursorAcpSessionMaterialized(sessionId, cwd, {
      acpSessionsDir: acpDir,
      hostDaemonDirs: [daemonDir],
      chatsDir,
    });
    expect(first.status).toBe("materialized");

    const acpSession = await readCursorSessionDir(join(acpDir, sessionId));
    expect(acpSession?.title).toBe("Agent product quality assurance");
    expect(acpSession?.messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "Turn 1"],
      ["assistant", "Answer 1"],
    ]);

    // Second call with no changes is a no-op ("synced")
    const second = await ensureCursorAcpSessionMaterialized(sessionId, cwd, {
      acpSessionsDir: acpDir,
      hostDaemonDirs: [daemonDir],
      chatsDir,
    });
    expect(second.status).toBe("synced");

    // 2. Cursor App adds Turn 2 while Yep has not diverged -> reader shows Turn 2 and resume fast-forwards
    await new Promise((r) => setTimeout(r, 20));
    await writeLinearHostSession({
      daemonDir,
      sessionId,
      cwd,
      title: "Agent product quality assurance",
      turns: [
        { user: "Turn 1", assistant: "Answer 1" },
        { user: "Turn 2 in Cursor App", assistant: "Answer 2" },
      ],
    });

    const reader = new CursorSessionReader({
      sessionsDir: acpDir,
      hostDaemonDirs: [daemonDir],
      chatsDir,
      projectPath: cwd,
    });
    const beforeFastForward = await reader.getSession(
      sessionId,
      "proj" as never,
    );
    expect(
      beforeFastForward?.data.provider === "cursor"
        ? beforeFastForward.data.session.messages.map((m) => m.text)
        : [],
    ).toEqual(["Turn 1", "Answer 1", "Turn 2 in Cursor App", "Answer 2"]);

    const ff = await ensureCursorAcpSessionMaterialized(sessionId, cwd, {
      acpSessionsDir: acpDir,
      hostDaemonDirs: [daemonDir],
      chatsDir,
    });
    expect(ff.status).toBe("fast-forwarded");

    // 3. Simulate Yep adding Turn 3 in ACP store.db (diverging from grok-root)
    const sqlite = openSqlite();
    const acpDb = new sqlite.DatabaseSync(join(acpDir, sessionId, "store.db"));
    try {
      const u3 = Buffer.from(
        JSON.stringify({
          role: "user",
          content: "<user_query>Turn 3 in Yep</user_query>",
        }),
      );
      const a3 = Buffer.from(
        JSON.stringify({ role: "assistant", content: "Answer 3 in Yep" }),
      );
      const u3Id = sha256(u3);
      const a3Id = sha256(a3);
      const t3 = Buffer.concat([protoBytes(1, u3Id), protoBytes(2, a3Id)]);
      const t3Id = sha256(t3);

      const metaRow = acpDb
        .prepare("SELECT value FROM meta WHERE key = '0'")
        .get() as { value: string };
      const metaObj = JSON.parse(
        Buffer.from(metaRow.value, "hex").toString("utf8"),
      ) as { latestRootBlobId: string };
      const oldRoot = Buffer.from(
        (
          acpDb
            .prepare("SELECT data FROM blobs WHERE id = ?")
            .get(metaObj.latestRootBlobId) as { data: Uint8Array }
        ).data,
      );
      const newRoot = Buffer.concat([
        oldRoot,
        protoBytes(1, u3Id),
        protoBytes(1, a3Id),
        protoBytes(8, t3Id),
      ]);
      const newRootId = sha256(newRoot);

      const ins = acpDb.prepare(
        "INSERT OR IGNORE INTO blobs (id, data) VALUES (?, ?)",
      );
      ins.run(u3Id.toString("hex"), u3);
      ins.run(a3Id.toString("hex"), a3);
      ins.run(t3Id.toString("hex"), t3);
      ins.run(newRootId.toString("hex"), newRoot);
      acpDb
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('0', ?)")
        .run(
          Buffer.from(
            JSON.stringify({
              ...metaObj,
              latestRootBlobId: newRootId.toString("hex"),
            }),
          ).toString("hex"),
        );
    } finally {
      acpDb.close();
    }

    const diverged = await ensureCursorAcpSessionMaterialized(sessionId, cwd, {
      acpSessionsDir: acpDir,
      hostDaemonDirs: [daemonDir],
      chatsDir,
    });
    expect(diverged.status).toBe("diverged");

    const afterDiverge = await readCursorSessionDir(join(acpDir, sessionId));
    expect(afterDiverge?.messages.at(-1)?.text).toBe("Answer 3 in Yep");

    // 4. Materialize into ~/.cursor/chats/<md5(cwd)>/<id> for `agent --resume`
    const cliRes = await materializeCursorSessionForCliChat(sessionId, {
      cwd,
      chatsDir,
      hostDaemonDirs: [daemonDir],
    });
    expect(cliRes.status).toBe("materialized");
    if (!cliRes.sessionDir) throw new Error("Expected CLI chat sessionDir");
    const chatMeta = JSON.parse(
      await readFile(join(cliRes.sessionDir, "meta.json"), "utf8"),
    ) as { hasConversation?: boolean; cwd?: string };
    expect(chatMeta.hasConversation).toBe(true);
    expect(protobufDigestChildren(randomBytes(8))).toEqual([]);
  });

  it("recognizes watch paths for session.sqlite and refuses archiving daemon-owned session.sqlite", async () => {
    expect(
      cursorSessionIdFromWatchPath(
        "/Users/test/.grok/agent-host-daemon/sessions/94a653cb-d779-4708-99aa-d803bcdd7f2b/session.sqlite-wal",
      ),
    ).toBe("94a653cb-d779-4708-99aa-d803bcdd7f2b");
    expect(
      cursorSessionIdFromWatchPath(
        "/Users/test/.grok/agent-host-daemon/data.sqlite-wal",
      ),
    ).toBeNull();

    const dataDir = await mkdtemp(join(tmpdir(), "cursor-archive-guard-"));
    tempDirs.push(dataDir);
    const service = new SessionArchiveService({ dataDir });
    await service.initialize();

    await expect(
      service.archiveSession({
        sessionId: "94a653cb-d779-4708-99aa-d803bcdd7f2b",
        provider: "cursor",
        project: {
          id: "proj" as never,
          path: "/tmp/gpu-eval",
          name: "gpu-eval",
          sessionCount: 1,
          sessionDir: "/tmp",
          activeOwnedCount: 0,
          activeExternalCount: 0,
          lastActivity: null,
          provider: "cursor",
        },
        sessionFilePath:
          "/Users/test/.grok/agent-host-daemon/sessions/94a653cb-d779-4708-99aa-d803bcdd7f2b/session.sqlite",
        reason: "manual",
      }),
    ).rejects.toThrow(ArchiveError);

    // Cursor CLI native ~/.cursor/chats/<md5>/<id>/store.db must also be
    // rejected as read-only and never moved.
    const chatSessionDir = join(
      dataDir,
      "chats",
      "0123456789abcdef0123456789abcdef",
      "94a653cb-d779-4708-99aa-d803bcdd7f2b",
    );
    await mkdir(chatSessionDir, { recursive: true });
    const chatDbPath = join(chatSessionDir, "store.db");
    await writeFile(chatDbPath, "readonly-cli-db");
    await expect(
      service.archiveSession({
        sessionId: "94a653cb-d779-4708-99aa-d803bcdd7f2b",
        provider: "cursor",
        project: {
          id: "proj" as never,
          path: "/tmp/gpu-eval",
          name: "gpu-eval",
          sessionCount: 1,
          sessionDir: "/tmp",
          activeOwnedCount: 0,
          activeExternalCount: 0,
          lastActivity: null,
          provider: "cursor",
        },
        sessionFilePath: chatDbPath,
        reason: "manual",
      }),
    ).rejects.toMatchObject({ code: "unsupported_provider" });
    expect((await stat(chatDbPath)).isFile()).toBe(true);
  });

  it("ignores 0-byte SQLite WAL sidecars and preserves migrated session.sqlite updatedAtMs", async () => {
    const root = await mkdtemp(join(tmpdir(), "cursor-wal-mtime-"));
    tempDirs.push(root);
    const daemonDir = join(root, "daemon");
    const migratedId = "35d57184-d59a-44e6-8ce3-816cdfe44bb0";
    const historicalMs = Date.parse("2026-05-01T16:29:30.234Z");

    const migrated = await writeLinearHostSession({
      daemonDir,
      sessionId: migratedId,
      cwd: "/tmp/gpu-eval",
      title: "Local MySQL database configuration",
      createdAtMs: Date.parse("2026-05-01T15:35:45.843Z"),
      updatedAtMs: historicalMs,
      turns: [{ user: "Check MySQL port", assistant: "MySQL is on 3306." }],
    });

    // Simulate Cursor 3.32 migration writing files on Dec 2 plus a 0-byte -wal
    // created later when SQLite opens the closed WAL DB read-only.
    const migrationDate = new Date("2026-12-02T05:15:08.000Z");
    const readScanDate = new Date("2026-12-04T02:51:41.000Z");
    await utimes(migrated.dbPath, migrationDate, migrationDate);
    await utimes(
      join(migrated.sessionDir, "meta.json"),
      migrationDate,
      migrationDate,
    );
    const emptyWalPath = join(migrated.sessionDir, "session.sqlite-wal");
    await writeFile(emptyWalPath, Buffer.alloc(0));
    await utimes(emptyWalPath, readScanDate, readScanDate);

    const parsed = await readCursorSessionDir(migrated.sessionDir);
    expect(parsed?.updatedAt).toBe(new Date(historicalMs).toISOString());
  });
  it("surfaces Cursor App pins read-only, separately from Yep pins, across mirrored sources", async () => {
    const root = await mkdtemp(join(tmpdir(), "cursor-provider-pin-"));
    tempDirs.push(root);
    const acpDir = join(root, "acp-sessions");
    const daemonDir = join(root, "agent-host-daemon");
    await mkdir(acpDir, { recursive: true });
    const cwd = "/tmp/research_tasks";
    const pinnedId = "30d48728-fcd5-4dcc-9ad9-7b850b2e1c3a";
    const plainId = "afe8e236-03ea-4d54-8d1b-7e003fb2ec54";
    const updatedAtMs = Date.parse("2026-11-20T08:00:00.000Z");

    const pinned = await writeLinearHostSession({
      daemonDir,
      sessionId: pinnedId,
      cwd,
      title: "Pinned in Cursor",
      updatedAtMs,
      pinnedAtMs: updatedAtMs + 5_000,
      turns: [{ user: "Keep me handy", assistant: "Pinned." }],
    });
    await writeLinearHostSession({
      daemonDir,
      sessionId: plainId,
      cwd,
      title: "Not pinned",
      turns: [{ user: "Hello", assistant: "Hi" }],
    });

    const reader = new CursorSessionReader({
      sessionsDir: acpDir,
      hostDaemonDirs: [daemonDir],
      chatsDir: null,
      projectPath: cwd,
    });
    const listed = await reader.listSessions("proj" as never);
    const byId = new Map(listed.map((summary) => [summary.id, summary]));
    expect(byId.get(pinnedId)?.isProviderPinned).toBe(true);
    // Yep's own pin is never derived from the provider pin.
    expect(byId.get(pinnedId)?.isStarred).toBeUndefined();
    expect(byId.get(plainId)?.isProviderPinned).toBeUndefined();
    // Pinning is not activity: updatedAt stays at the conversation's time.
    expect(byId.get(pinnedId)?.updatedAt).toBe(
      new Date(updatedAtMs).toISOString(),
    );

    // Unpinning (Cursor writes null) only rewrites meta.json. The index
    // fingerprint must change while mtime stays put.
    const pinnedStats = await reader.getSessionFileStats(pinnedId);
    if (!pinnedStats) throw new Error("Expected stats for pinned session");
    await setHostPinnedAtMs(pinned.sessionDir, null);
    const unpinned = await reader.getSessionSummaryIfChanged(
      pinnedId,
      "proj" as never,
      pinnedStats.mtime,
      pinnedStats.size,
    );
    expect(unpinned?.summary.isProviderPinned).toBeUndefined();
    expect(unpinned?.mtime).toBe(pinnedStats.mtime);

    // Once Yep mirrors the chat into acp-sessions (which has no pin field),
    // the daemon's pin still applies and still invalidates the index.
    await setHostPinnedAtMs(pinned.sessionDir, updatedAtMs + 9_000);
    const materialized = await ensureCursorAcpSessionMaterialized(
      pinnedId,
      cwd,
      { acpSessionsDir: acpDir, hostDaemonDirs: [daemonDir], chatsDir: null },
    );
    expect(materialized.status).toBe("materialized");
    // Materialization preserves the historical updatedAtMs on disk so old
    // sessions do not jump to the top of the list.
    const materializedStat = await stat(join(acpDir, pinnedId, "store.db"));
    expect(Math.abs(materializedStat.mtimeMs - updatedAtMs)).toBeLessThan(2000);
    expect(await reader.getSessionFilePath(pinnedId)).toBe(
      join(acpDir, pinnedId, "store.db"),
    );
    const mirrored = await reader.getSessionSummary(pinnedId, "proj" as never);
    expect(mirrored?.isProviderPinned).toBe(true);

    const mirroredStats = await reader.getSessionFileStats(pinnedId);
    if (!mirroredStats) throw new Error("Expected stats for mirrored session");
    await setHostPinnedAtMs(pinned.sessionDir, null);
    const afterUnpin = await reader.getSessionSummaryIfChanged(
      pinnedId,
      "proj" as never,
      mirroredStats.mtime,
      mirroredStats.size,
    );
    expect(afterUnpin?.summary.isProviderPinned).toBeUndefined();
    expect(afterUnpin?.mtime).toBe(mirroredStats.mtime);
  });
});
