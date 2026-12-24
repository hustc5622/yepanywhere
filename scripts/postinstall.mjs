#!/usr/bin/env node
// Cross-platform replacement for the old bash-only postinstall:
//   chmod +x node_modules/.pnpm/node-pty@*/node_modules/node-pty/prebuilds/*/spawn-helper 2>/dev/null; exit 0
//
// node-pty's spawn-helper needs the executable bit on POSIX systems. On Windows
// node-pty ships a prebuilt .exe and the chmod is unnecessary (and `chmod` does
// not exist). We walk the prebuild directories directly and always exit 0.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

function fixSpawnHelpers(prebuildsDir) {
  if (!fs.existsSync(prebuildsDir)) return;
  for (const entry of fs.readdirSync(prebuildsDir)) {
    const helper = path.join(prebuildsDir, entry, "spawn-helper");
    if (fs.existsSync(helper)) {
      fs.chmodSync(helper, 0o755);
    }
  }
}

if (process.platform !== "win32") {
  try {
    fixSpawnHelpers(path.join(repoRoot, "node_modules/node-pty/prebuilds"));
    const pnpmDir = path.join(repoRoot, "node_modules/.pnpm");
    if (fs.existsSync(pnpmDir)) {
      for (const entry of fs.readdirSync(pnpmDir)) {
        if (entry.startsWith("node-pty@")) {
          fixSpawnHelpers(
            path.join(pnpmDir, entry, "node_modules/node-pty/prebuilds"),
          );
        }
      }
    }
  } catch {
    // Best-effort only; never fail install.
  }
}

process.exit(0);
