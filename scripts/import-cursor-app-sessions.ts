#!/usr/bin/env node
/**
 * List or materialize Cursor App (`~/.grok/agent-host-daemon/sessions/<id>/session.sqlite`)
 * sessions into `~/.cursor/chats/<md5(cwd)>/<id>/store.db` (for terminal
 * `agent --resume <id>`) and/or `~/.cursor/acp-sessions/<id>/store.db` (for
 * `agent acp` / Yep Anywhere).
 *
 * Usage:
 *   npx tsx scripts/import-cursor-app-sessions.ts                  # list only (read-only)
 *   npx tsx scripts/import-cursor-app-sessions.ts --session <id>   # materialize one session
 *   npx tsx scripts/import-cursor-app-sessions.ts --all            # materialize all non-archived sessions
 *   npx tsx scripts/import-cursor-app-sessions.ts --all --target cli
 *   npx tsx scripts/import-cursor-app-sessions.ts --all --dry-run
 */

import {
  ensureCursorAcpSessionMaterialized,
  listCursorSessionLocations,
  materializeCursorSessionForCliChat,
  resolveCursorHostDaemonDirs,
} from "../packages/server/src/sessions/cursor-host-store.js";

type ImportTarget = "both" | "cli" | "acp";

interface ParsedArgs {
  mode: "list" | "import";
  sessionId?: string;
  all: boolean;
  target: ImportTarget;
  dryRun: boolean;
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  let sessionId: string | undefined;
  let all = false;
  let target: ImportTarget = "both";
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      printUsage();
      process.exit(0);
    } else if (arg === "--list") {
      // Explicit list mode
    } else if (arg === "--all") {
      all = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--session" || arg === "-s") {
      sessionId = argv[++i];
    } else if (arg === "--target" || arg === "-t") {
      const value = argv[++i];
      if (value !== "both" && value !== "cli" && value !== "acp") {
        throw new Error(
          `Invalid --target "${String(value)}": expected both, cli, or acp`,
        );
      }
      target = value;
    } else {
      throw new Error(`Unknown option: ${String(arg)}`);
    }
  }

  return {
    mode: sessionId || all ? "import" : "list",
    sessionId,
    all,
    target,
    dryRun,
  };
}

function printUsage(): void {
  console.log(
    [
      "Usage: npx tsx scripts/import-cursor-app-sessions.ts [options]",
      "",
      "Options:",
      "  --list                 List Cursor App daemon sessions (default, read-only)",
      "  -s, --session <id>     Materialize a single session ID",
      "  --all                  Materialize all active Cursor App sessions",
      "  -t, --target <kind>    Destination: both (default) | cli | acp",
      "  --dry-run              Preview without writing files",
      "  -h, --help             Show this help message",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const hostSessions = await listCursorSessionLocations({
    sessionsDir: "/__yep_unused_acp__",
    hostDaemonDirs: resolveCursorHostDaemonDirs(),
    chatsDir: null,
  });

  if (args.mode === "list") {
    if (hostSessions.length === 0) {
      console.log("No un-mirrored Cursor App sessions found.");
      return;
    }
    console.log(`Found ${hostSessions.length} Cursor App session(s):\n`);
    for (const session of hostSessions) {
      const updated = new Date(session.mtime).toISOString();
      console.log(
        `${session.sessionId}  ${updated}  ${session.cwd}\n  Title: ${session.title ?? "(untitled)"}\n  Source: ${session.dbPath}`,
      );
    }
    console.log(
      "\nTo materialize for terminal `agent --resume <id>` and Yep ACP:\n  npx tsx scripts/import-cursor-app-sessions.ts --session <id>",
    );
    return;
  }

  const targets = args.sessionId
    ? hostSessions.filter((loc) => loc.sessionId === args.sessionId)
    : hostSessions;

  if (targets.length === 0) {
    if (args.sessionId) {
      console.error(
        `Session "${args.sessionId}" was not found in Cursor App storage.`,
      );
      process.exitCode = 1;
    } else {
      console.log("Nothing to materialize.");
    }
    return;
  }

  for (const item of targets) {
    if (args.dryRun) {
      console.log(
        `[dry-run] Would materialize ${item.sessionId} (${item.title ?? "untitled"}) [cwd=${item.cwd}] -> target=${args.target}`,
      );
      continue;
    }

    const statuses: string[] = [];
    if (args.target === "both" || args.target === "cli") {
      const res = await materializeCursorSessionForCliChat(item.sessionId, {
        cwd: item.cwd,
      });
      statuses.push(`cli=${res.status}`);
    }
    if (args.target === "both" || args.target === "acp") {
      const res = await ensureCursorAcpSessionMaterialized(
        item.sessionId,
        item.cwd,
      );
      statuses.push(`acp=${res.status}`);
    }
    console.log(
      `${item.sessionId} (${item.title ?? "untitled"}): ${statuses.join(", ")}\n  Resume in CLI: cd ${JSON.stringify(item.cwd)} && agent --resume ${item.sessionId}`,
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
