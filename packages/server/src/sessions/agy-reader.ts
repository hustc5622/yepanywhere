import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  type AgentMapping,
  type AgySwarmSnapshotResponse,
  type PiMessageEntry,
  type PiSessionContent,
  type PiSessionEntry,
  type ProviderName,
  SESSION_TITLE_MAX_LENGTH,
  type SessionBranchState,
  type SubagentDescriptor,
  type SubagentMetrics,
  type SubagentStatus,
  type UrlProjectId,
  formatAgyModelLabel,
  getAgyContextWindow,
  isSafeManagedUploadFileName,
  isSafeUploadSessionId,
  isUrlProjectId,
  managedUploadRef,
  managedUploadRefFromLegacyPath,
  parseManagedUploadRef,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import { canonicalizeProjectPath, encodeProjectId } from "../projects/paths.js";
import { splitPersistedAgyModel } from "../sdk/providers/agy-models.js";
import { withSqliteDatabase } from "../sqlite/query.js";
import type { Message, SessionSummary } from "../supervisor/types.js";
import { UPLOADS_DIR } from "../uploads/index.js";
import {
  AGY_DATA_DIR,
  type AgySessionRecord,
  type AgyTranscriptOptions,
  agyTranscriptPath,
  annotateAgyReplyPhases,
  getAgyTranscriptMeta,
  getAgyTranscriptStats,
  listAgySessionRecords,
  parseAgyStepEntryId,
  readAgyTranscript,
} from "./agy-store.js";
import {
  type ReadAgySwarmSnapshotOptions,
  buildAgyAgentMappings,
  readAgySwarmSnapshotSync,
  resolveAgyDescendantInTree,
  swarmSubagentStatusToAgentStatus,
} from "./agy-swarm.js";
import {
  type CopiedPrefixFamilySession,
  type CopiedPrefixMessage,
  buildCopiedPrefixForkBranchView,
} from "./copied-prefix-branch.js";
import { convertPiSession, derivePiSession } from "./normalization.js";
import { sanitizePublicUserPrompt } from "./public-user-prompt.js";
import type { AgentSession as AgentSessionResult } from "./reader.js";
import type {
  GetSessionOptions,
  ISessionReader,
  LoadedSession,
  SessionFileEntry,
} from "./types.js";

const CATALOG_CACHE_TTL_MS = 3_000;

/** Yep-recorded edit-fork edge; agy itself keeps no fork lineage. */
export interface AgyForkLineage {
  sessionId: string;
  forkParentSessionId: string;
  /** Source prompt the fork replaced (its persisted message id). */
  forkTargetMessageId?: string;
}

export interface AgySessionReaderOptions {
  dataDir?: string;
  /** Override for managed uploads root (defaults to UPLOADS_DIR). */
  uploadsDir?: string;
  projectPath?: string;
  getContextWindow?: (
    model: string | undefined,
    provider?: ProviderName,
    sessionId?: string,
  ) => number | undefined;
  /** Edit-fork edges recorded by Yep (session metadata). */
  getForkLineage?: () => readonly AgyForkLineage[];
}

function truncateTitle(text: string | null): string | null {
  if (!text) return null;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return null;
  return normalized.length <= SESSION_TITLE_MAX_LENGTH
    ? normalized
    : `${normalized.slice(0, SESSION_TITLE_MAX_LENGTH - 3)}...`;
}

/**
 * Read Antigravity CLI (`agy`) conversations.
 *
 * `conversation_summaries.db` provides cwd/title/timestamps; the transcript
 * (`brain/<id>/.system_generated/logs/transcript_full.jsonl`) is adapted into
 * a linear Pi session and projected through Pi's converter.
 */
export class AgySessionReader implements ISessionReader {
  private readonly dataDir: string;
  private readonly uploadsDir: string;
  private readonly projectPath: string | undefined;
  private readonly getContextWindow?: AgySessionReaderOptions["getContextWindow"];
  private readonly getForkLineage?: AgySessionReaderOptions["getForkLineage"];
  private catalog: { records: AgySessionRecord[]; at: number } | null = null;

  constructor(options: AgySessionReaderOptions = {}) {
    this.dataDir = options.dataDir ?? AGY_DATA_DIR;
    this.uploadsDir = options.uploadsDir ?? UPLOADS_DIR;
    this.projectPath = options.projectPath
      ? canonicalizeProjectPath(options.projectPath)
      : undefined;
    // The transcript is projected through Pi's converter, which asks for the
    // window as provider "pi" (gateway limits: Gemini = 1M). agy compacts at
    // its own per-model limit, so resolve as "agy" and fall back to that.
    const cached = options.getContextWindow;
    this.getContextWindow = (model, _provider, sessionId) =>
      cached?.(model, "agy", sessionId) ?? getAgyContextWindow(model);
    this.getForkLineage = options.getForkLineage;
  }

  invalidateCache(): void {
    this.catalog = null;
  }

  async listSessions(projectId: UrlProjectId): Promise<SessionSummary[]> {
    const records = await this.scopedRecords();
    const summaries = await Promise.all(
      records.map((record) => this.summaryFor(record, projectId)),
    );
    return summaries
      .filter((summary): summary is SessionSummary => summary !== null)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async getSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<SessionSummary | null> {
    const record = await this.findRecord(sessionId);
    return record ? this.summaryFor(record, projectId) : null;
  }

  async getSession(
    sessionId: string,
    projectId: UrlProjectId,
    _afterMessageId?: string,
    options?: GetSessionOptions,
  ): Promise<LoadedSession | null> {
    const record = await this.findRecord(sessionId);
    if (!record) return null;
    const deferMedia = options?.deferMedia === true;
    const deferThinking = options?.deferThinking === true;
    const session = await this.readSessionTranscript(record, {
      deferMedia,
      deferThinking,
    });
    if (!session) return null;
    const conversion = convertPiSession(session, {
      deferMedia,
      deferThinking,
      getContextWindow: this.getContextWindow,
    });
    const summary = this.buildSummary(
      record,
      projectId,
      session,
      conversion.derived,
    );
    const branchState = await this.loadBranchState(
      sessionId,
      options?.branchId,
      session,
    );
    const messages = applySettledAgyFinalTimestamp(
      annotateAgyReplyPhases(conversion.messages),
      summary.updatedAt,
      summary.lastTurnStatus,
    );
    return {
      summary,
      data: { provider: "agy", session },
      precomputedPiMessages: {
        messages,
        deferMedia,
        deferThinking,
      },
      ...(branchState ? { branchState } : {}),
    };
  }

  async getBranchState(
    sessionId: string,
    branchId?: string,
  ): Promise<SessionBranchState | undefined> {
    return this.loadBranchState(sessionId, branchId);
  }

  async getSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<{ summary: SessionSummary; mtime: number; size: number } | null> {
    const record = await this.findRecord(sessionId, true);
    if (!record) return null;
    const stats = await getAgyTranscriptStats(record.transcriptPath);
    if (!stats) return null;
    if (stats.mtime === cachedMtime && stats.size === cachedSize) return null;
    const summary = await this.summaryFor(record, projectId);
    return summary ? { summary, ...stats } : null;
  }

  async getAgentMappings(sessionId?: string): Promise<AgentMapping[]> {
    if (!sessionId) return [];
    const rootRecord = await this.resolveScopedRootRecord(sessionId);
    if (this.projectPath && !rootRecord) return [];
    return buildAgyAgentMappings(sessionId, this.dataDir);
  }

  async getAgentSession(
    agentId: string,
    sessionId?: string,
  ): Promise<AgentSessionResult | null> {
    if (!sessionId) return null;
    return this.readChildSessionInTree(agentId, sessionId);
  }

  async getAgentSessionInTree(
    agentId: string,
    rootSessionId: string,
  ): Promise<AgentSessionResult | null> {
    return this.readChildSessionInTree(agentId, rootSessionId);
  }

  async getSwarmSnapshot(
    sessionId: string,
    options?: Omit<ReadAgySwarmSnapshotOptions, "dataDir">,
  ): Promise<AgySwarmSnapshotResponse | null> {
    const rootRecord = await this.resolveScopedRootRecord(sessionId);
    if (this.projectPath && !rootRecord) return null;
    return readAgySwarmSnapshotSync(sessionId, {
      dataDir: this.dataDir,
      ...options,
    });
  }

  async getSessionFilePath(sessionId: string): Promise<string | null> {
    return (await this.findRecord(sessionId))?.transcriptPath ?? null;
  }

  async getSessionFileStats(
    sessionId: string,
  ): Promise<{ mtime: number; size: number } | null> {
    const record = await this.findRecord(sessionId, true);
    return record ? getAgyTranscriptStats(record.transcriptPath) : null;
  }

  async listSessionFiles(_sessionDir: string): Promise<SessionFileEntry[]> {
    const records = await this.scopedRecords(true);
    const files: SessionFileEntry[] = [];
    for (const record of records) {
      const stats = await getAgyTranscriptStats(record.transcriptPath);
      if (!stats) continue;
      files.push({
        sessionId: record.sessionId,
        filePath: record.transcriptPath,
        mtime: stats.mtime,
        size: stats.size,
      });
    }
    return files;
  }

  getIndexScopeKey(): string {
    return `agy::${this.dataDir}::${this.projectPath ?? "*"}::v2`;
  }

  /**
   * Branch tree of the edit-fork family `sessionId` belongs to. A fork keeps
   * its source's step indexes and timestamps for the copied history, which
   * is how copied rows are told apart from the edited prompt.
   */
  private async loadBranchState(
    sessionId: string,
    selectedBranchId?: string,
    currentSession?: PiSessionContent,
  ): Promise<SessionBranchState | undefined> {
    const lineage = this.getForkLineage?.() ?? [];
    if (lineage.length === 0) return undefined;
    const records = await this.scopedRecords();
    const byId = new Map(records.map((record) => [record.sessionId, record]));
    const parentOf = new Map<string, AgyForkLineage>();
    for (const edge of lineage) {
      if (
        edge.sessionId !== edge.forkParentSessionId &&
        byId.has(edge.sessionId) &&
        byId.has(edge.forkParentSessionId)
      ) {
        parentOf.set(edge.sessionId, edge);
      }
    }
    if (parentOf.size === 0 || !byId.has(sessionId)) return undefined;

    let rootId = sessionId;
    const ancestors = new Set([rootId]);
    for (;;) {
      const parentId = parentOf.get(rootId)?.forkParentSessionId;
      if (!parentId || ancestors.has(parentId)) break;
      rootId = parentId;
      ancestors.add(parentId);
    }
    const childrenOf = new Map<string, string[]>();
    for (const edge of parentOf.values()) {
      const children = childrenOf.get(edge.forkParentSessionId) ?? [];
      children.push(edge.sessionId);
      childrenOf.set(edge.forkParentSessionId, children);
    }
    const familyIds: string[] = [];
    const queue = [rootId];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      familyIds.push(id);
      queue.push(...(childrenOf.get(id) ?? []));
    }
    if (familyIds.length <= 1 || !seen.has(sessionId)) return undefined;

    const familySessions = (
      await Promise.all(
        familyIds.map(async (id): Promise<CopiedPrefixFamilySession | null> => {
          const record = byId.get(id);
          if (!record) return null;
          const session =
            id === sessionId && currentSession
              ? currentSession
              : await this.readSessionTranscript(record, {
                  deferMedia: true,
                  deferThinking: true,
                  resolveCallIds: false,
                });
          if (!session) return null;
          const edge = parentOf.get(id);
          return {
            id,
            parentId: edge?.forkParentSessionId ?? null,
            forkBoundaryMessageId: edge?.forkTargetMessageId,
            createdAt: session.header.timestamp,
            messages: copiedPrefixMessages(id, session),
          };
        }),
      )
    ).filter((session): session is CopiedPrefixFamilySession =>
      Boolean(session),
    );

    const view = buildCopiedPrefixForkBranchView(
      familySessions,
      sessionId,
      selectedBranchId,
      {
        provider: "agy",
        sessionRootPrefix: "agy-session-root",
        isCopiedMessage: isCopiedAgyMessage,
      },
    );
    for (const diagnostic of view.diagnostics) {
      getLogger().debug(
        { event: "agy_branch_view_diagnostic", ...diagnostic },
        "Antigravity branch relation was ignored",
      );
    }
    return view.branchState;
  }

  private async summaryFor(
    record: AgySessionRecord,
    projectId: UrlProjectId,
  ): Promise<SessionSummary | null> {
    const session = await readAgyTranscript(record, {
      deferMedia: true,
      deferThinking: true,
      resolveCallIds: false,
    });
    if (!session) return null;
    const derived = derivePiSession(session, {
      getContextWindow: this.getContextWindow,
    });
    if (derived.messageCount === 0) return null;
    return this.buildSummary(record, projectId, session, derived);
  }

  private buildSummary(
    record: AgySessionRecord,
    projectId: UrlProjectId,
    session: PiSessionContent,
    derived: ReturnType<typeof derivePiSession>,
  ): SessionSummary {
    // agy generates a concise title server-side; fall back to the first
    // genuine user prompt for sessions whose title is not ready yet.
    const promptTitle = sanitizePublicUserPrompt(derived.titleText).trim();
    const fullTitle = record.title?.trim() || promptTitle || null;
    const lastTimestamp = session.activeEntries.at(-1)?.timestamp;
    const updatedAt = new Date(
      Math.max(
        record.updatedAtMs,
        lastTimestamp ? Date.parse(lastTimestamp) || 0 : 0,
      ),
    ).toISOString();
    const { model, reasoningEffort } = splitPersistedAgyModel(
      derived.model,
      derived.reasoningEffort,
    );
    const lastTurnStatus = resolveAgyLastTurnStatus(
      record.status,
      session,
      derived.lastTurnStatus,
    );
    return {
      id: record.sessionId,
      projectId,
      title: truncateTitle(fullTitle),
      fullTitle,
      // The catalog has no creation time; the first transcript step does.
      createdAt: session.header.timestamp,
      updatedAt,
      messageCount: derived.messageCount,
      userQuestions: derived.userQuestions,
      ownership: { owner: "none" },
      provider: "agy",
      source: "cli",
      model,
      reasoningEffort,
      contextUsage: derived.contextUsage,
      cumulativeUsage: derived.cumulativeUsage,
      compactCount: derived.compactEvents?.length ?? 0,
      compactEvents: derived.compactEvents,
      lastTurnStatus,
      lastErrorMessage: derived.lastErrorMessage,
    };
  }

  private async records(force = false): Promise<AgySessionRecord[]> {
    if (
      !force &&
      this.catalog &&
      Date.now() - this.catalog.at < CATALOG_CACHE_TTL_MS
    ) {
      return this.catalog.records;
    }
    const records = await listAgySessionRecords({
      dataDir: this.dataDir,
    });
    this.catalog = { records, at: Date.now() };
    return records;
  }

  private async scopedRecords(force = false): Promise<AgySessionRecord[]> {
    const records = await this.records(force);
    if (!this.projectPath) return records;
    return records.filter(
      (record) => canonicalizeProjectPath(record.cwd) === this.projectPath,
    );
  }

  private async findRecord(
    sessionId: string,
    force = false,
  ): Promise<AgySessionRecord | null> {
    const match = (records: AgySessionRecord[]) =>
      records.find((record) => record.sessionId === sessionId) ?? null;
    const scoped = await this.scopedRecords(force);
    const found = match(scoped);
    if (found || force) return found;
    // A session created through ACP a moment ago may postdate the cached
    // catalog; retry once with a fresh read before reporting a miss.
    return match(await this.scopedRecords(true));
  }

  private async readSessionTranscript(
    record: AgySessionRecord,
    options: AgyTranscriptOptions,
  ): Promise<PiSessionContent | null> {
    const session = await readAgyTranscript(record, options);
    if (!session) return null;
    await repairForkedUploadPaths(
      session,
      record.sessionId,
      encodeProjectId(canonicalizeProjectPath(record.cwd)),
      this.forkAncestorsOf(record.sessionId),
      this.uploadsDir,
    );
    return session;
  }

  private forkAncestorsOf(sessionId: string): string[] {
    const lineage = this.getForkLineage?.();
    if (!lineage || lineage.length === 0) return [];
    const parentOf = new Map<string, string>();
    for (const edge of lineage) {
      if (edge.sessionId !== edge.forkParentSessionId) {
        parentOf.set(edge.sessionId, edge.forkParentSessionId);
      }
    }
    const ancestors: string[] = [];
    const seen = new Set<string>([sessionId]);
    let current = sessionId;
    for (;;) {
      const parent = parentOf.get(current);
      if (!parent || seen.has(parent)) break;
      seen.add(parent);
      ancestors.push(parent);
      current = parent;
    }
    return ancestors;
  }

  /**
   * Resolve the root session record in this project scope for `sessionId`
   * (either `sessionId` itself when it is a top-level conversation, or its
   * top-level ancestor when `sessionId` is a Swarm worker / subagent).
   */
  private async resolveScopedRootRecord(
    sessionId: string,
  ): Promise<AgySessionRecord | null> {
    const direct = await this.findRecord(sessionId);
    if (direct) return direct;

    const summariesDb = join(this.dataDir, "conversation_summaries.db");
    const rootId = await withSqliteDatabase<string | null>(
      summariesDb,
      null,
      (db) => {
        const stmt = db.prepare(
          "SELECT parent_conversation_id FROM conversation_summaries WHERE conversation_id = ?",
        );
        const visited = new Set<string>([sessionId]);
        let current = sessionId;
        for (let depth = 0; depth < 8; depth++) {
          const row = stmt.get(current) as
            | { parent_conversation_id?: unknown }
            | undefined;
          const parentId =
            typeof row?.parent_conversation_id === "string"
              ? row.parent_conversation_id.trim()
              : "";
          if (!parentId) return current === sessionId ? null : current;
          if (visited.has(parentId)) return null;
          visited.add(parentId);
          current = parentId;
        }
        return null;
      },
    );
    return rootId ? this.findRecord(rootId) : null;
  }

  private async readChildSessionInTree(
    agentId: string,
    anchorSessionId: string,
  ): Promise<AgentSessionResult | null> {
    const rootRecord = await this.resolveScopedRootRecord(anchorSessionId);
    if (this.projectPath && !rootRecord) return null;

    const child = await resolveAgyDescendantInTree(
      agentId,
      anchorSessionId,
      this.dataDir,
    );
    if (!child) return null;

    const childSession = await readAgyTranscript(
      {
        sessionId: agentId,
        cwd: rootRecord?.cwd ?? this.projectPath ?? "",
        createdAtMs: 0,
        transcriptPath: agyTranscriptPath(agentId, this.dataDir),
        conversationDbPath: join(
          this.dataDir,
          "conversations",
          `${agentId}.db`,
        ),
      },
      {
        deferMedia: false,
        deferThinking: false,
        includeSystemAssignments: true,
      },
    );

    const baseStatus: SubagentStatus = child.status ?? "starting";
    if (!childSession) {
      const status = swarmSubagentStatusToAgentStatus(baseStatus);
      const descriptor: SubagentDescriptor = {
        agentId,
        parentAgentId: child.parentSessionId,
        ...(child.toolUseId ? { parentToolUseId: child.toolUseId } : {}),
        ...(child.role || child.subagentType
          ? { type: child.role ?? child.subagentType }
          : {}),
        description: child.memberName
          ? `@${child.memberName}`
          : (child.title ?? agentId),
        ...(child.swarmIndex !== undefined
          ? { swarmIndex: child.swarmIndex }
          : {}),
        status: baseStatus,
      };
      return {
        messages: [],
        status,
        ...(child.subagentType ? { agentType: child.subagentType } : {}),
        descriptor,
      };
    }

    const conversion = convertPiSession(childSession, {
      getContextWindow: this.getContextWindow,
    });
    const messages = annotateAgyReplyPhases(conversion.messages);
    const metrics = computeAgySubagentMetrics(childSession);

    let subagentStatus: SubagentStatus = child.status ?? "running";
    if (!child.status) {
      if (conversion.derived.lastTurnStatus === "failed") {
        subagentStatus = "failed";
      } else if (conversion.derived.lastTurnStatus === "completed") {
        subagentStatus = "completed";
      } else if (messages.length === 0) {
        subagentStatus = "starting";
      } else {
        subagentStatus = "running";
      }
    } else if (conversion.derived.lastTurnStatus === "failed") {
      subagentStatus = "failed";
    }

    const startedAt = childSession.activeEntries[0]?.timestamp;
    const completedAt =
      subagentStatus === "completed" || subagentStatus === "failed"
        ? childSession.activeEntries.at(-1)?.timestamp
        : undefined;

    const resolvedAgentType =
      child.subagentType ??
      formatAgyModelLabel(child.model ?? conversion.derived.model);

    const descriptor: SubagentDescriptor = {
      agentId,
      parentAgentId: child.parentSessionId,
      ...(child.toolUseId ? { parentToolUseId: child.toolUseId } : {}),
      ...(child.role || resolvedAgentType
        ? { type: child.role ?? resolvedAgentType }
        : {}),
      description: child.memberName
        ? `@${child.memberName}`
        : (child.title ?? agentId),
      ...(child.swarmIndex !== undefined
        ? { swarmIndex: child.swarmIndex }
        : {}),
      status: subagentStatus,
      ...(startedAt ? { startedAt } : {}),
      ...(completedAt ? { completedAt } : {}),
    };

    return {
      messages,
      status: swarmSubagentStatusToAgentStatus(subagentStatus),
      ...(resolvedAgentType ? { agentType: resolvedAgentType } : {}),
      ...(metrics ? { metrics } : {}),
      descriptor,
    };
  }
}

function computeAgySubagentMetrics(
  session: PiSessionContent,
): SubagentMetrics | undefined {
  let stepCount = 0;
  let toolUseCount = 0;
  let inputOther = 0;
  let inputCacheRead = 0;
  let output = 0;
  let totalTokens = 0;
  let contextTokens: number | undefined;
  let hasUsage = false;

  for (const entry of session.activeEntries) {
    if (!isAgyMessageEntry(entry) || entry.message.role !== "assistant") {
      continue;
    }
    stepCount += 1;
    if (Array.isArray(entry.message.content)) {
      for (const block of entry.message.content) {
        if (block?.type === "toolCall") toolUseCount += 1;
      }
    }
    const usage = entry.message.usage;
    if (usage) {
      hasUsage = true;
      inputOther += usage.input ?? 0;
      inputCacheRead += usage.cacheRead ?? 0;
      output += usage.output ?? 0;
      totalTokens += usage.totalTokens ?? 0;
      const stepContext = (usage.input ?? 0) + (usage.cacheRead ?? 0);
      if (stepContext > 0) contextTokens = stepContext;
    }
  }

  const firstTs = session.activeEntries[0]?.timestamp;
  const lastTs = session.activeEntries.at(-1)?.timestamp;
  const startMs = firstTs ? Date.parse(firstTs) : Number.NaN;
  const endMs = lastTs ? Date.parse(lastTs) : Number.NaN;
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? endMs - startMs
      : undefined;

  if (stepCount === 0 && toolUseCount === 0 && !hasUsage && !durationMs) {
    return undefined;
  }

  return {
    ...(hasUsage
      ? {
          usage: {
            ...(contextTokens !== undefined ? { contextTokens } : {}),
            inputOther,
            inputCacheRead,
            output,
            totalTokens,
          },
        }
      : {}),
    ...(toolUseCount > 0 ? { toolUseCount } : {}),
    ...(stepCount > 0 ? { stepCount } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
}

const UPLOAD_MARKER_LINE = "User uploaded files:";
const UPLOAD_LINE_PATTERN = /^(- .+? \([^,]+, [^)]+\): )(.+)$/;

/**
 * agy's `ForkConversation` string-replaces the source conversation UUID with
 * the new conversation UUID across the copied transcript (to migrate its own
 * `brain/<id>/...` paths). That also rewrites Yep's `User uploaded files:`
 * paths to point at the forked session's upload folder even though the files
 * remain in the originating session's folder.
 *
 * Restore any missing current-session upload manifest path back to the session
 * directory where the file actually lives (preferring recorded fork ancestors,
 * then falling back to sibling session folders in the same project for forks
 * created outside Yep).
 */
async function repairForkedUploadPaths(
  session: PiSessionContent,
  sessionId: string,
  projectId: UrlProjectId,
  ancestors: readonly string[],
  uploadsDir: string,
): Promise<void> {
  const fileExistsCache = new Map<string, boolean>();
  const projectSessionsCache = new Map<string, string[]>();
  const entries = new Set<PiSessionEntry>([
    ...session.entries,
    ...session.activeEntries,
  ]);

  for (const entry of entries) {
    if (!isAgyMessageEntry(entry) || entry.message.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string") {
      if (!content.includes(UPLOAD_MARKER_LINE)) continue;
      entry.message.content = await repairForkedUploadManifestText(
        content,
        sessionId,
        projectId,
        ancestors,
        uploadsDir,
        fileExistsCache,
        projectSessionsCache,
      );
      continue;
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (
        block?.type !== "text" ||
        typeof block.text !== "string" ||
        !block.text.includes(UPLOAD_MARKER_LINE)
      ) {
        continue;
      }
      block.text = await repairForkedUploadManifestText(
        block.text,
        sessionId,
        projectId,
        ancestors,
        uploadsDir,
        fileExistsCache,
        projectSessionsCache,
      );
    }
  }
}

async function repairForkedUploadManifestText(
  text: string,
  sessionId: string,
  projectId: UrlProjectId,
  ancestors: readonly string[],
  uploadsDir: string,
  fileExistsCache: Map<string, boolean>,
  projectSessionsCache: Map<string, string[]>,
): Promise<string> {
  const lines = text.split("\n");
  let changed = false;

  for (let index = 0; index < lines.length; index += 1) {
    const isMarker =
      lines[index] === UPLOAD_MARKER_LINE &&
      (index === 0 || lines[index - 1] === "");
    if (!isMarker) continue;

    let next = index + 1;
    while (next < lines.length) {
      const line = lines[next];
      const match = line?.match(UPLOAD_LINE_PATTERN);
      if (!match) break;

      const prefix = match[1] ?? "";
      const rawPath = match[2] ?? "";
      const directLocation = parseManagedUploadRef(rawPath);
      const legacyRef = directLocation
        ? null
        : managedUploadRefFromLegacyPath(rawPath);
      const location =
        directLocation ?? (legacyRef ? parseManagedUploadRef(legacyRef) : null);

      if (
        location?.projectId === projectId &&
        location.sessionId === sessionId
      ) {
        const ownerSessionId = await resolveUploadOwnerSession(
          uploadsDir,
          location.projectId,
          sessionId,
          location.fileName,
          ancestors,
          fileExistsCache,
          projectSessionsCache,
        );
        if (ownerSessionId) {
          const repairedPath = directLocation
            ? managedUploadRef({
                projectId: location.projectId,
                sessionId: ownerSessionId,
                fileName: location.fileName,
              })
            : replaceLegacyUploadSessionId(
                rawPath,
                sessionId,
                ownerSessionId,
                location.fileName,
              );
          if (repairedPath !== rawPath) {
            lines[next] = `${prefix}${repairedPath}`;
            changed = true;
          }
        }
      }

      next += 1;
    }
    index = next - 1;
  }

  return changed ? lines.join("\n") : text;
}

async function resolveUploadOwnerSession(
  uploadsDir: string,
  projectId: string,
  sessionId: string,
  fileName: string,
  ancestors: readonly string[],
  fileExistsCache: Map<string, boolean>,
  projectSessionsCache: Map<string, string[]>,
): Promise<string | null> {
  if (
    await isManagedUploadFile(
      uploadsDir,
      projectId,
      sessionId,
      fileName,
      fileExistsCache,
    )
  ) {
    return null;
  }

  for (const ancestorId of ancestors) {
    if (
      await isManagedUploadFile(
        uploadsDir,
        projectId,
        ancestorId,
        fileName,
        fileExistsCache,
      )
    ) {
      return ancestorId;
    }
  }

  if (!isUrlProjectId(projectId)) return null;
  let siblingSessions = projectSessionsCache.get(projectId);
  if (!siblingSessions) {
    siblingSessions = await readdir(join(uploadsDir, projectId), {
      withFileTypes: true,
    })
      .then((entries) =>
        entries
          .filter(
            (entry) => entry.isDirectory() && isSafeUploadSessionId(entry.name),
          )
          .map((entry) => entry.name),
      )
      .catch(() => []);
    projectSessionsCache.set(projectId, siblingSessions);
  }

  const checked = new Set<string>([sessionId, ...ancestors]);
  for (const candidateId of siblingSessions) {
    if (checked.has(candidateId)) continue;
    if (
      await isManagedUploadFile(
        uploadsDir,
        projectId,
        candidateId,
        fileName,
        fileExistsCache,
      )
    ) {
      return candidateId;
    }
  }
  return null;
}

async function isManagedUploadFile(
  uploadsDir: string,
  projectId: string,
  sessionId: string,
  fileName: string,
  cache: Map<string, boolean>,
): Promise<boolean> {
  if (
    !isUrlProjectId(projectId) ||
    !isSafeUploadSessionId(sessionId) ||
    !isSafeManagedUploadFileName(fileName)
  ) {
    return false;
  }
  const key = `${projectId}/${sessionId}/${fileName}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;
  const stats = await lstat(
    join(uploadsDir, projectId, sessionId, fileName),
  ).catch(() => null);
  const exists = Boolean(stats?.isFile() && !stats.isSymbolicLink());
  cache.set(key, exists);
  return exists;
}

function replaceLegacyUploadSessionId(
  rawPath: string,
  expectedSessionId: string,
  ownerSessionId: string,
  fileName: string,
): string {
  const slashSuffix = `/${expectedSessionId}/${fileName}`;
  if (rawPath.endsWith(slashSuffix)) {
    return `${rawPath.slice(0, -slashSuffix.length)}/${ownerSessionId}/${fileName}`;
  }
  const backslashSuffix = `\\${expectedSessionId}\\${fileName}`;
  if (rawPath.endsWith(backslashSuffix)) {
    return `${rawPath.slice(0, -backslashSuffix.length)}\\${ownerSessionId}\\${fileName}`;
  }
  return rawPath;
}

function isAgyMessageEntry(entry: PiSessionEntry): entry is PiMessageEntry {
  return (
    entry.type === "message" &&
    "message" in entry &&
    typeof entry.message === "object" &&
    entry.message !== null
  );
}

/** User/assistant rows of one family member, in transcript order. */
function copiedPrefixMessages(
  sessionId: string,
  session: PiSessionContent,
): CopiedPrefixMessage[] {
  const messages: CopiedPrefixMessage[] = [];
  for (const entry of session.activeEntries) {
    if (!isAgyMessageEntry(entry)) continue;
    const role = entry.message.role;
    if (role !== "user" && role !== "assistant") continue;
    const content = entry.message.content;
    // Same join as the display's user-text normalization, so copied prompts
    // resolve to their canonical branch by timestamp and text.
    const text = Array.isArray(content)
      ? content
          .map((block) =>
            block?.type === "text" && typeof block.text === "string"
              ? block.text
              : "",
          )
          .join("")
      : typeof content === "string"
        ? content
        : "";
    messages.push({
      id: entry.id,
      role,
      createdAt: Date.parse(entry.timestamp),
      parts: [
        {
          id: `${entry.id}:text`,
          messageID: entry.id,
          sessionID: sessionId,
          type: "text",
          text,
        },
      ],
    });
  }
  return messages;
}

/**
 * A fork keeps the copied steps' indexes and timestamps. Requiring both (on
 * top of role and text) keeps a resubmitted identical prompt, or an edited
 * first prompt that started a fresh conversation, from passing as a copy.
 */
function isCopiedAgyMessage(
  child: CopiedPrefixMessage,
  parent: CopiedPrefixMessage,
): boolean {
  const childStep = parseAgyStepEntryId(child.id)?.stepIndex;
  if (childStep === undefined) return false;
  return (
    childStep === parseAgyStepEntryId(parent.id)?.stepIndex &&
    child.role === parent.role &&
    child.createdAt === parent.createdAt &&
    prefixText(child) === prefixText(parent)
  );
}

function prefixText(message: CopiedPrefixMessage): string {
  return message.parts.map((part) => String(part.text ?? "")).join("");
}

const MAX_SETTLED_STEP_GENERATION_MS = 30 * 60_000;

function resolveAgyLastTurnStatus(
  recordStatus: string | null,
  session: PiSessionContent,
  derivedStatus: SessionSummary["lastTurnStatus"],
): SessionSummary["lastTurnStatus"] {
  if (derivedStatus !== "incomplete") return derivedStatus;
  const meta = getAgyTranscriptMeta(session);
  if (meta?.yieldedBySwarmWait) return "completed";
  if (
    meta?.cancelledTail ||
    recordStatus === "CASCADE_RUN_STATUS_CANCELED" ||
    recordStatus === "CASCADE_RUN_STATUS_CANCELLED"
  ) {
    return "interrupted";
  }
  return derivedStatus;
}

/**
 * `transcript_full.jsonl` records `PLANNER_RESPONSE.created_at` when the LLM
 * call started rather than when streaming finished. On a settled turn whose
 * final message is a tool-less assistant reply, advance that reply's display
 * timestamp to the catalog's `last_modified_time` (`updatedAt`) while leaving
 * `PiSessionContent.activeEntries` untouched for edit-fork prefix matching.
 */
function applySettledAgyFinalTimestamp(
  messages: Message[],
  updatedAt: string,
  lastTurnStatus: SessionSummary["lastTurnStatus"],
): Message[] {
  if (lastTurnStatus !== "completed") return messages;
  const last = messages.at(-1);
  if (!last || last.type !== "assistant") return messages;
  const content = last.message?.content;
  if (
    Array.isArray(content) &&
    content.some((block) => block?.type === "tool_use")
  ) {
    return messages;
  }
  const startMs = last.timestamp ? Date.parse(last.timestamp) : Number.NaN;
  const endMs = Date.parse(updatedAt);
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    endMs <= startMs ||
    endMs - startMs > MAX_SETTLED_STEP_GENERATION_MS
  ) {
    return messages;
  }
  last.timestamp = updatedAt;
  return messages;
}
