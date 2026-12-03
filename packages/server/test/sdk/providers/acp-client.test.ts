import type { ChildProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { ACPClient } from "../../../src/sdk/providers/acp/client.js";

type ACPConnectionStub = {
  newSession?: (params: unknown) => Promise<unknown>;
  loadSession: (params: unknown) => Promise<unknown>;
  resumeSession: (params: unknown) => Promise<unknown>;
  setSessionConfigOption?: (params: unknown) => Promise<unknown>;
};

type ACPClientInternals = {
  process: ChildProcess | null;
  connection: ACPConnectionStub | null;
  createClientHandlers: () => {
    sessionUpdate: (params: unknown) => Promise<void>;
  };
};

function setChildState(
  client: ACPClient,
  state: {
    pid?: number;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
    killed: boolean;
  } | null,
): void {
  (client as unknown as ACPClientInternals).process = state as ChildProcess;
}

function setConnection(client: ACPClient, connection: ACPConnectionStub): void {
  (client as unknown as ACPClientInternals).connection = connection;
}

describe("ACPClient process liveness", () => {
  it("reports a running child as alive", () => {
    const client = new ACPClient();
    setChildState(client, {
      pid: 123,
      exitCode: null,
      signalCode: null,
      killed: false,
    });

    expect(client.isAlive()).toBe(true);
  });

  it.each([
    {
      name: "exited normally",
      state: {
        pid: 123,
        exitCode: 0,
        signalCode: null,
        killed: false,
      },
    },
    {
      name: "terminated by an external signal",
      state: {
        pid: 123,
        exitCode: null,
        signalCode: "SIGTERM" as const,
        killed: false,
      },
    },
    {
      name: "was killed by this client",
      state: {
        pid: 123,
        exitCode: null,
        signalCode: null,
        killed: true,
      },
    },
    {
      name: "never spawned",
      state: null,
    },
  ])("reports a child that $name as dead", ({ state }) => {
    const client = new ACPClient();
    setChildState(client, state);

    expect(client.isAlive()).toBe(false);
  });
});

describe("ACPClient session lifecycle", () => {
  it("includes the required MCP server list when loading a session", async () => {
    const loadSession = vi.fn().mockResolvedValue({});
    const client = new ACPClient();
    setConnection(client, {
      loadSession,
      resumeSession: vi.fn(),
    });

    await client.loadSession("session-1", "/tmp/project");

    expect(loadSession).toHaveBeenCalledWith({
      sessionId: "session-1",
      cwd: "/tmp/project",
      mcpServers: [],
    });
  });

  it("uses the stable session/resume method", async () => {
    const resumeSession = vi.fn().mockResolvedValue({});
    const client = new ACPClient();
    setConnection(client, {
      loadSession: vi.fn(),
      resumeSession,
    });

    await expect(
      client.resumeSession("session-1", "/tmp/project"),
    ).resolves.toBe("session-1");
    expect(resumeSession).toHaveBeenCalledWith({
      sessionId: "session-1",
      cwd: "/tmp/project",
      mcpServers: [],
    });
  });

  it("sets a select-valued session config option", async () => {
    const setSessionConfigOption = vi.fn().mockResolvedValue({
      configOptions: [],
    });
    const client = new ACPClient();
    setConnection(client, {
      loadSession: vi.fn(),
      resumeSession: vi.fn(),
      setSessionConfigOption,
    });

    await expect(
      client.setSessionConfigOption("session-1", "thinking", "max"),
    ).resolves.toEqual({ configOptions: [] });
    expect(setSessionConfigOption).toHaveBeenCalledWith({
      sessionId: "session-1",
      configId: "thinking",
      value: "max",
    });
  });

  it("syncs cached sessionModes on current_mode_update while keeping availableModes", async () => {
    const newSession = vi.fn().mockResolvedValue({
      sessionId: "session-1",
      modes: {
        currentModeId: "plan",
        availableModes: [
          { id: "default", name: "Default" },
          { id: "auto", name: "Auto" },
          { id: "plan", name: "Plan" },
        ],
      },
    });
    const client = new ACPClient();
    setConnection(client, {
      newSession,
      loadSession: vi.fn(),
      resumeSession: vi.fn(),
    });

    await client.newSession("/tmp/project");
    const handlers = (
      client as unknown as ACPClientInternals
    ).createClientHandlers();
    await handlers.sessionUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: "default",
      },
    });

    expect(client.getSessionModes("session-1")).toEqual({
      currentModeId: "default",
      availableModes: [
        { id: "default", name: "Default" },
        { id: "auto", name: "Auto" },
        { id: "plan", name: "Plan" },
      ],
    });
  });

  it("records current_mode_update even before modes are advertised", async () => {
    const client = new ACPClient();
    const handlers = (
      client as unknown as ACPClientInternals
    ).createClientHandlers();
    await handlers.sessionUpdate({
      sessionId: "session-2",
      update: {
        sessionUpdate: "current_mode_update",
        currentModeId: "accept-edits",
      },
    });

    expect(client.getSessionModes("session-2")).toEqual({
      currentModeId: "accept-edits",
      availableModes: [],
    });
  });
});
