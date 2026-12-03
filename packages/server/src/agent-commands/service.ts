import type {
  AgentCommandListing,
  AgentSkill,
  SlashCommand,
} from "@yep-anywhere/shared";
import { readPiCommandCache } from "../sdk/providers/pi-command-cache.js";
import { CodexSkillsLister, parseCodexSkillsResponse } from "./codex-skills.js";
import {
  type CachedAgentCommands,
  readAgentCommandCacheEntry,
} from "./command-cache.js";
import {
  type ScannedSkill,
  type SkillScanProvider,
  scanSkills,
} from "./skill-scanner.js";

/**
 * How each provider invokes a skill typed in the composer:
 * - Codex: `$name`, sent as a structured `skill` input (needs `path`).
 * - Pi: `/skill:name`, expanded by Pi.
 * - MiniMax Code, Cursor, Antigravity: `/name`, resolved by the agent.
 */
export const SKILL_COMMAND_PREFIX: Partial<Record<string, string>> = {
  pi: "skill:",
  mcode: "",
  cursor: "",
  agy: "",
};

/** Antigravity CLI's own `/` commands (kept distinct if a skill shares a name). */
const AGY_BUILTIN_SLASH_COMMANDS = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
]);

export interface AgentCommandSources {
  /** `/` list from the session's running process, when there is one. */
  liveCommands?: () => Promise<SlashCommand[] | null>;
  /** ISO timestamp when `liveCommands` were captured (e.g. process `startedAt`). */
  liveCommandsUpdatedAt?: string;
  /** Raw `skills/list` result from the session's Codex process. */
  liveCodexSkills?: () => Promise<unknown>;
}

export interface AgentCommandServiceOptions {
  codexSkills?: Pick<CodexSkillsLister, "list">;
  scan?: (provider: SkillScanProvider, cwd: string) => Promise<ScannedSkill[]>;
  readPiCache?: (cwd: string) => Promise<SlashCommand[] | null>;
  readAcpCache?: (
    provider: string,
    cwd: string,
  ) => Promise<SlashCommand[] | null>;
  readAcpCacheEntry?: (
    provider: string,
    cwd: string,
  ) => Promise<CachedAgentCommands | null>;
  scanTtlMs?: number;
}

function none(provider: string): AgentCommandListing {
  return { provider, origin: "none", commands: [], skills: [] };
}

function toAgentSkill({ name, description, path }: ScannedSkill): AgentSkill {
  return { name, description, ...(path ? { path } : {}) };
}

/**
 * The single place that decides which commands and skills a composer can
 * offer for a provider in a project: the running process first, then the
 * provider's last report for the directory, then a scan of its skill roots.
 */
export class AgentCommandService {
  private readonly codexSkills: Pick<CodexSkillsLister, "list">;
  private readonly scanImpl: NonNullable<AgentCommandServiceOptions["scan"]>;
  private readonly readPiCache: NonNullable<
    AgentCommandServiceOptions["readPiCache"]
  >;
  private readonly readAcpCacheEntry: NonNullable<
    AgentCommandServiceOptions["readAcpCacheEntry"]
  >;
  private readonly scanTtlMs: number;
  private readonly scans = new Map<
    string,
    { at: number; skills: Promise<ScannedSkill[]> }
  >();

  constructor(options: AgentCommandServiceOptions = {}) {
    this.codexSkills = options.codexSkills ?? new CodexSkillsLister();
    this.scanImpl = options.scan ?? scanSkills;
    this.readPiCache =
      options.readPiCache ?? ((cwd) => readPiCommandCache(cwd));
    this.readAcpCacheEntry =
      options.readAcpCacheEntry ??
      (options.readAcpCache
        ? async (provider, cwd) => {
            const commands = await options.readAcpCache?.(provider, cwd);
            return commands ? { updatedAt: "", commands } : null;
          }
        : (provider, cwd) => readAgentCommandCacheEntry(provider, cwd));
    this.scanTtlMs = options.scanTtlMs ?? 30_000;
  }

  async list(
    provider: string,
    cwd: string,
    sources: AgentCommandSources = {},
  ): Promise<AgentCommandListing> {
    switch (provider) {
      case "codex":
        return this.listCodex(cwd, sources);
      case "pi":
        return this.listSlashProvider(provider, cwd, sources, async () => {
          const commands = await this.readPiCache(cwd);
          return commands ? { commands } : null;
        });
      case "mcode":
      case "cursor":
      case "agy":
        return this.listSlashProvider(provider, cwd, sources, () =>
          this.readAcpCacheEntry(provider, cwd),
        );
      default:
        return none(provider);
    }
  }

  private scan(provider: SkillScanProvider, cwd: string) {
    const key = `${provider}\u0000${cwd}`;
    const cached = this.scans.get(key);
    if (cached && Date.now() - cached.at < this.scanTtlMs) return cached.skills;
    const skills = this.scanImpl(provider, cwd).catch(() => []);
    this.scans.set(key, { at: Date.now(), skills });
    if (this.scans.size > 128) {
      const oldest = this.scans.keys().next().value;
      if (oldest !== undefined) this.scans.delete(oldest);
    }
    return skills;
  }

  private async listCodex(
    cwd: string,
    sources: AgentCommandSources,
  ): Promise<AgentCommandListing> {
    if (sources.liveCodexSkills) {
      const live = await sources.liveCodexSkills().catch(() => undefined);
      if (live !== undefined) {
        return {
          provider: "codex",
          origin: "live",
          commands: [],
          skills: parseCodexSkillsResponse(live),
        };
      }
    }
    const probed = await this.codexSkills.list(cwd).catch(() => null);
    if (probed) {
      return {
        provider: "codex",
        origin: "live",
        commands: [],
        skills: probed,
      };
    }
    const scanned = await this.scan("codex", cwd);
    return {
      provider: "codex",
      origin: scanned.length > 0 ? "scan" : "none",
      commands: [],
      skills: scanned.map(toAgentSkill),
    };
  }

  private async listSlashProvider(
    provider: "pi" | "mcode" | "cursor" | "agy",
    cwd: string,
    sources: AgentCommandSources,
    readCache: () => Promise<{
      updatedAt?: string;
      commands: SlashCommand[];
    } | null>,
  ): Promise<AgentCommandListing> {
    const live = sources.liveCommands
      ? await sources.liveCommands().catch(() => null)
      : null;
    const cached = live ? null : await readCache().catch(() => null);
    const reported = live ?? cached?.commands ?? null;
    if (reported) {
      const updatedAt = live
        ? sources.liveCommandsUpdatedAt
        : cached?.updatedAt;
      return {
        provider,
        origin: live ? "live" : "cache",
        commands: await this.reconcileReportedSkills(
          provider,
          reported,
          cwd,
          updatedAt,
        ),
        skills: [],
      };
    }
    const prefix = SKILL_COMMAND_PREFIX[provider] ?? "";
    const scanned = await this.scan(provider, cwd);
    return {
      provider,
      origin: scanned.length > 0 ? "scan" : "none",
      commands: scanned.map((skill) => ({
        name: `${prefix}${skill.name}`,
        description: skill.description,
        source: "skill" as const,
      })),
      skills: [],
    };
  }

  /**
   * Cursor and Antigravity do not mark which ACP `/` entries are skills, and
   * ACP / Pi command snapshots do not refresh when a `SKILL.md` is created
   * mid-session or while idle. Tag matching entries as `skill` and append any
   * scanned skills modified after `reportedUpdatedAt`.
   */
  private async reconcileReportedSkills(
    provider: "pi" | "mcode" | "cursor" | "agy",
    commands: SlashCommand[],
    cwd: string,
    reportedUpdatedAt?: string,
  ): Promise<SlashCommand[]> {
    const needsSkillTag = provider === "cursor" || provider === "agy";
    const cutoffMs = reportedUpdatedAt
      ? Date.parse(reportedUpdatedAt)
      : Number.NaN;
    if (!needsSkillTag && !Number.isFinite(cutoffMs)) {
      return commands;
    }

    const prefix = SKILL_COMMAND_PREFIX[provider] ?? "";
    const scanned = await this.scan(provider, cwd);
    const skillCommandNames = new Set(
      scanned.map((skill) => `${prefix}${skill.name}`),
    );
    const tagged = needsSkillTag
      ? commands.map((command) =>
          !command.source &&
          skillCommandNames.has(command.name) &&
          !(provider === "agy" && AGY_BUILTIN_SLASH_COMMANDS.has(command.name))
            ? { ...command, source: "skill" as const }
            : command,
        )
      : commands;

    if (!Number.isFinite(cutoffMs)) {
      return tagged;
    }

    const existing = new Set(tagged.map((command) => command.name));
    const added: SlashCommand[] = [];
    for (const skill of scanned) {
      const name = `${prefix}${skill.name}`;
      if (existing.has(name)) continue;
      if (typeof skill.mtimeMs === "number" && skill.mtimeMs > cutoffMs) {
        existing.add(name);
        added.push({
          name,
          description: skill.description,
          source: "skill",
        });
      }
    }
    return added.length > 0 ? [...tagged, ...added] : tagged;
  }
}
