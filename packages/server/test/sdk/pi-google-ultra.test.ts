import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiProvider } from "../../src/sdk/providers/pi.js";
import {
  googleAiUltraModelInfo,
  normalizePiGoogleUltraCallback,
  parseGoogleAiUltraAuthCheck,
  parseGoogleAiUltraModelIds,
  parsePiGoogleUltraLoginUrl,
} from "../../src/sdk/providers/pi-google-ultra.js";

const FAKE_PI = String.raw`#!/usr/bin/env node
const fs = require("node:fs");
const logPath = process.env.PI_FAKE_LOG_PATH;
fs.appendFileSync(logPath, JSON.stringify({ args: process.argv.slice(2), httpsProxy: process.env.HTTPS_PROXY || "" }) + "\n");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (!line.trim()) continue;
    const command = JSON.parse(line);
    const output = (value) => process.stdout.write(JSON.stringify(value) + "\n");
    if (command.type === "set_model" || command.type === "set_thinking_level") {
      output({ type: "response", id: command.id, command: command.type, success: true });
    } else if (command.type === "get_state") {
      output({
        type: "response",
        id: command.id,
        command: "get_state",
        success: true,
        data: { sessionId: "pi-ultra-session", thinkingLevel: "off", messageCount: 0 },
      });
    } else if (command.type === "get_commands") {
      output({ type: "response", id: command.id, command: "get_commands", success: true, data: { commands: [] } });
    }
  }
});
`;

describe("Pi Google AI Ultra", () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("parses the auth check, model table, and sign-in URL", () => {
    expect(
      parseGoogleAiUltraAuthCheck(
        'noise\n{"status":"ready","provider":"google-ai-ultra","authType":"oauth"}\n',
      ),
    ).toBe(true);
    expect(parseGoogleAiUltraAuthCheck('{"status":"not_ready"}')).toBe(false);
    expect(
      parseGoogleAiUltraModelIds(
        [
          "provider         model",
          "google-ai-ultra  gemini-4-carbon        1.0M",
          "google-ai-ultra  gemini-4-hydrogen      1.0M",
        ].join("\n"),
      ),
    ).toEqual(["gemini-4-carbon", "gemini-4-hydrogen"]);
    expect(
      parsePiGoogleUltraLoginUrl(
        "Open this URL to sign in:\r\n  https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=1\r\n",
      ),
    ).toBe("https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&state=1");
    expect(normalizePiGoogleUltraCallback("  http://127.0.0.1:1/oauth2callback?code=a  ")).toBe(
      "http://127.0.0.1:1/oauth2callback?code=a",
    );
    expect(normalizePiGoogleUltraCallback("one\ntwo")).toBeNull();
    expect(googleAiUltraModelInfo("gemini-4-hydrogen").id).toBe(
      "google-ai-ultra/gemini-4-hydrogen",
    );
  });

  it("starts an official Pi session on Google AI Ultra without a gateway key", async () => {
    const root = join(tmpdir(), `pi-ultra-${randomUUID()}`);
    const fakePiPath = join(root, "fake-pi.cjs");
    const logPath = join(root, "rpc-log.jsonl");
    tempDirs.push(root);
    await mkdir(root, { recursive: true });
    await writeFile(fakePiPath, FAKE_PI);
    await chmod(fakePiPath, 0o755);
    vi.stubEnv("PI_FAKE_LOG_PATH", logPath);
    vi.stubEnv("YEP_ANYWHERE_DATA_DIR", join(root, "data"));

    const provider = new PiProvider({
      piPath: fakePiPath,
      sessionsDir: join(root, "sessions"),
      agentDir: join(root, "agent"),
      userAgentDir: join(root, "user-agent"),
      extensionPath: resolve(
        import.meta.dirname,
        "../../resources/pi-yep-extension.mjs",
      ),
      timeout: 5_000,
      googleAiUltraCatalog: async () => ({
        authenticated: true,
        models: [googleAiUltraModelInfo("gemini-4-hydrogen")],
      }),
    });

    await expect(provider.getAuthStatus()).resolves.toMatchObject({
      installed: true,
      authenticated: true,
      enabled: true,
    });
    await expect(provider.getAvailableModels()).resolves.toEqual([
      expect.objectContaining({
        id: "google-ai-ultra/gemini-4-hydrogen",
        name: "Gemini 4 Hydrogen",
      }),
    ]);

    const session = await provider.startSession({
      cwd: root,
      model: "google-ai-ultra/gemini-4-hydrogen",
    });
    const first = await session.iterator.next();
    expect(first.value).toMatchObject({
      type: "system",
      subtype: "init",
      model: "google-ai-ultra/gemini-4-hydrogen",
    });
    session.abort();
    await session.iterator.return?.();

    const startup = (await readFile(logPath, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[] });
    expect(startup[0]?.args).toEqual(
      expect.arrayContaining([
        "--mode",
        "rpc",
        "--provider",
        "google-ai-ultra",
        "--model",
        "gemini-4-hydrogen",
      ]),
    );
  });

  it("sends Pi's Google traffic through the Antigravity split proxy", async () => {
    const root = join(tmpdir(), `pi-ultra-proxy-${randomUUID()}`);
    const fakePiPath = join(root, "fake-pi.cjs");
    const logPath = join(root, "rpc-log.jsonl");
    tempDirs.push(root);
    await mkdir(root, { recursive: true });
    await writeFile(fakePiPath, FAKE_PI);
    await chmod(fakePiPath, 0o755);
    vi.stubEnv("PI_FAKE_LOG_PATH", logPath);
    vi.stubEnv("YEP_ANYWHERE_DATA_DIR", join(root, "data"));
    vi.stubEnv("YEP_AGY_PROXY", "http://127.0.0.1:9");
    vi.stubEnv("ALL_PROXY", "http://127.0.0.1:1");

    const provider = new PiProvider({
      piPath: fakePiPath,
      sessionsDir: join(root, "sessions"),
      agentDir: join(root, "agent"),
      userAgentDir: join(root, "user-agent"),
      extensionPath: resolve(
        import.meta.dirname,
        "../../resources/pi-yep-extension.mjs",
      ),
      timeout: 5_000,
      googleAiUltraCatalog: async () => ({
        authenticated: true,
        models: [googleAiUltraModelInfo("gemini-4-hydrogen")],
      }),
    });
    const session = await provider.startSession({
      cwd: root,
      model: "google-ai-ultra/gemini-4-hydrogen",
    });
    await session.iterator.next();
    session.abort();
    await session.iterator.return?.();

    const startup = JSON.parse(
      (await readFile(logPath, "utf8")).split("\n")[0] ?? "{}",
    ) as { httpsProxy?: string };
    expect(startup.httpsProxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(startup.httpsProxy).not.toContain(":9");
    expect(startup.httpsProxy).not.toContain(":1");
  });
});
