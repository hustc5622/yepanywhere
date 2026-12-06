import { basename } from "node:path";
import { listCursorSessionLocations } from "../sessions/cursor-host-store.js";
import { CURSOR_ACP_SESSIONS_DIR } from "../sessions/cursor-reader.js";
import type { Project } from "../supervisor/types.js";
import { canonicalizeProjectPath, encodeProjectId } from "./paths.js";

const SCAN_CACHE_TTL_MS = 5_000;

export interface CursorScannerOptions {
  sessionsDir?: string;
  hostDaemonDirs?: string[];
  chatsDir?: string | null;
}

export interface CursorScanRecord {
  sessionId: string;
  cwd: string;
  updatedAt: string;
}

export class CursorSessionScanner {
  private readonly sessionsDir: string;
  private readonly hostDaemonDirs: string[] | undefined;
  private readonly chatsDir: string | null | undefined;
  private cache: { records: CursorScanRecord[]; at: number } | null = null;

  constructor(options: CursorScannerOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? CURSOR_ACP_SESSIONS_DIR;
    this.hostDaemonDirs = options.hostDaemonDirs;
    this.chatsDir = options.chatsDir;
  }

  invalidateCache(): void {
    this.cache = null;
  }

  async listProjects(): Promise<Project[]> {
    const records = await this.scan();
    const grouped = new Map<
      string,
      { count: number; lastActivity: string | null }
    >();
    for (const record of records) {
      const path = canonicalizeProjectPath(record.cwd);
      const current = grouped.get(path);
      if (current) {
        current.count += 1;
        if (!current.lastActivity || record.updatedAt > current.lastActivity) {
          current.lastActivity = record.updatedAt;
        }
      } else {
        grouped.set(path, {
          count: 1,
          lastActivity: record.updatedAt,
        });
      }
    }
    return Array.from(grouped, ([path, value]) => ({
      id: encodeProjectId(path),
      path,
      name: basename(path),
      sessionCount: value.count,
      sessionDir: this.sessionsDir,
      activeOwnedCount: 0,
      activeExternalCount: 0,
      lastActivity: value.lastActivity,
      provider: "cursor" as const,
      hasCursorSessions: true,
    }));
  }

  async getSessionsForProject(
    projectPath: string,
  ): Promise<CursorScanRecord[]> {
    const target = canonicalizeProjectPath(projectPath);
    const records = await this.scan();
    return records.filter(
      (record) => canonicalizeProjectPath(record.cwd) === target,
    );
  }

  private async scan(): Promise<CursorScanRecord[]> {
    if (this.cache && Date.now() - this.cache.at < SCAN_CACHE_TTL_MS) {
      return this.cache.records;
    }
    const locations = await listCursorSessionLocations({
      sessionsDir: this.sessionsDir,
      hostDaemonDirs: this.hostDaemonDirs,
      chatsDir: this.chatsDir,
    });
    const records: CursorScanRecord[] = locations.map((loc) => ({
      sessionId: loc.sessionId,
      cwd: loc.cwd,
      updatedAt: new Date(loc.mtime).toISOString(),
    }));
    this.cache = { records, at: Date.now() };
    return records;
  }
}
