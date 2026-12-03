import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import type { AgySwarmSnapshotResponse } from "@yep-anywhere/shared";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { SessionMetadataProvider } from "../../../contexts/SessionMetadataContext";
import { SubagentDetailContext } from "../../../contexts/SubagentDetailContext";
import { I18nProvider } from "../../../i18n";
import type { DisplaySwarmItem } from "../../../types/renderItems";
import { RenderItemComponent } from "../../RenderItemComponent";
import { toolRegistry } from "../../renderers/tools";
import { DetailPanel } from "../../ui/DetailPanel";
import {
  SwarmBoardProvider,
  resetDisplaySwarmStateForTests,
} from "../DisplaySwarmCard";
import { TextBlock } from "../TextBlock";

const mockSnapshot: AgySwarmSnapshotResponse = {
  sessionId: "coord-session-1",
  title: "Dual-Model Swarm Smoke Test",
  active: true,
  headSeq: 4,
  channels: ["main", "parser"],
  overview: {
    goal: { title: "Verify Carbon + Neon Swarm", line: "Run parallel tasks" },
  },
  coordinator: {
    name: "coordinator",
    conversationId: "coord-session-1",
    role: "coordinator",
    isAuxiliaryRole: false,
    model: "gemini-4-carbon-low",
    modelDisplayName: "Gemini 4 Carbon (Low)",
    state: "waiting",
    killed: false,
  },
  workers: [
    {
      name: "w-carbon",
      conversationId: "worker-carbon-uuid",
      role: "worker",
      isAuxiliaryRole: false,
      model: "gemini-4-carbon-low",
      modelDisplayName: "Gemini 4 Carbon (Low)",
      state: "working",
      killed: false,
      activity: "Edit parser.ts",
    },
    {
      name: "w-neon",
      conversationId: "worker-neon-uuid",
      role: "worker",
      isAuxiliaryRole: false,
      model: "gemini-4-neon-low",
      modelDisplayName: "Gemini 4 Neon (Low)",
      state: "killed",
      killed: true,
      activity: "Posting to the board",
    },
  ],
  auxiliaryMembers: [
    {
      name: "narrator",
      conversationId: "narrator-uuid",
      role: "narrator",
      isAuxiliaryRole: true,
      model: "gemini-4-carbon-low",
      modelDisplayName: "Gemini 4 Carbon (Low)",
      state: "waiting",
      killed: false,
    },
    {
      name: "monitor",
      conversationId: "monitor-uuid",
      role: "monitor",
      isAuxiliaryRole: true,
      model: "gemini-4-carbon-low",
      modelDisplayName: "Gemini 4 Carbon (Low)",
      state: "waiting",
      killed: false,
    },
  ],
  boardMessages: [
    {
      seq: 1,
      agent: "coordinator",
      channel: "main",
      kind: "brief",
      text: "@w-carbon Implement parser fix",
      time: "2026-12-02 12:00:01",
    },
    {
      seq: 2,
      agent: "w-neon",
      channel: "parser",
      text: "@coordinator [done] Verified 551",
      time: "2026-12-02 12:00:08",
    },
  ],
  hasEarlierMessages: false,
};

function makeSwarmItem(): DisplaySwarmItem {
  return {
    type: "display_swarm",
    id: "dsw2.swarm-1",
    projectId: "proj-1",
    sessionId: "coord-session-1",
    swarm: {
      type: "swarm",
      id: "dsw2.swarm-1",
      title: "Dual-Model Swarm Smoke Test",
      memberNames: ["w-carbon", "w-neon"],
      active: true,
      version: 2,
    },
    sourceMessages: [],
  };
}

describe("DisplaySwarmCard, SwarmBoardProvider & AgySwarmRenderer", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetDisplaySwarmStateForTests();
  });

  it("replaces the board drawer with the child drawer on the same history entry", async () => {
    vi.spyOn(api, "getSessionSwarm").mockResolvedValue(mockSnapshot);
    const priorOverflow = document.body.style.overflow;
    const originalLength = window.history.length;
    function Session() {
      const [agent, setAgent] = useState<string>();
      return (
        <SubagentDetailContext.Provider
          value={{
            openAgent: ({ agentId }) => setAgent(agentId),
            statuses: {},
          }}
        >
          <SwarmBoardProvider projectId="proj-1" sessionId="coord-session-1">
            <TextBlock text="Run /swarm board (default shortcut alt+s) to open the live board." />
          </SwarmBoardProvider>
          {agent && (
            <DetailPanel title={agent} onClose={() => setAgent(undefined)}>
              Child transcript
            </DetailPanel>
          )}
        </SubagentDetailContext.Provider>
      );
    }
    render(
      <I18nProvider>
        <Session />
      </I18nProvider>,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Open live Swarm board" }),
    );
    const worker = await screen.findByTestId("swarm-member-w-carbon");
    expect(window.history.length).toBe(originalLength + 1);
    fireEvent.click(
      within(worker).getByRole("button", { name: "Conversation →" }),
    );
    expect(screen.queryByTestId("swarm-board-panel")).toBeNull();
    const child = screen.getByRole("dialog", { name: "worker-carbon-uuid" });
    expect(window.history.length).toBe(originalLength + 1);
    expect(document.body.style.overflow).toBe("hidden");
    fireEvent.click(within(child).getByRole("button", { name: "Close" }));
    expect(document.body.style.overflow).toBe(priorOverflow);
  });

  it("highlights business workers with models, collapses narrator/monitor, switches to Board tab, and opens child conversation", async () => {
    vi.spyOn(api, "getSessionSwarm").mockResolvedValue(mockSnapshot);
    const openAgent = vi.fn();

    render(
      <I18nProvider>
        <SubagentDetailContext.Provider value={{ openAgent, statuses: {} }}>
          <SwarmBoardProvider projectId="proj-1" sessionId="coord-session-1">
            <RenderItemComponent
              item={makeSwarmItem()}
              isStreaming={false}
              thinkingExpanded={false}
              toggleThinkingExpanded={() => {}}
              sessionProvider="agy"
            />
          </SwarmBoardProvider>
        </SubagentDetailContext.Provider>
      </I18nProvider>,
    );

    await screen.findByText("@w-carbon");
    expect(screen.getByText("Gemini 4 Carbon (Low)")).toBeTruthy();
    expect(screen.getByText("@w-neon")).toBeTruthy();
    expect(screen.getByText("Gemini 4 Neon (Low)")).toBeTruthy();
    expect(screen.getByText("Edit parser.ts")).toBeTruthy();

    // Auxiliary narrator & monitor are collapsed by default
    expect(screen.queryByText("@narrator")).toBeNull();
    const auxToggle = screen.getByRole("button", {
      name: /Auxiliary roles \(narrator, monitor\)/i,
    });
    fireEvent.click(auxToggle);
    expect(screen.getByText("@narrator")).toBeTruthy();
    expect(screen.getByText("@monitor")).toBeTruthy();

    // Clicking "Conversation →" on w-carbon opens the SubagentDetail drawer
    const openButtons = screen.getAllByRole("button", {
      name: "Conversation →",
    });
    expect(openButtons.length).toBeGreaterThanOrEqual(2);
    const firstBtn = openButtons[0];
    expect(firstBtn).toBeDefined();
    if (firstBtn) fireEvent.click(firstBtn);
    expect(openAgent).toHaveBeenCalledWith({
      agentId: "worker-carbon-uuid",
      parentSessionId: "coord-session-1",
      name: "@w-carbon",
    });

    // Switch to Board tab and filter channels
    fireEvent.click(screen.getByRole("tab", { name: /Board/i }));
    expect(screen.getByText(/Implement parser fix/)).toBeTruthy();
    expect(screen.getByText(/Verified 551/)).toBeTruthy();

    fireEvent.click(screen.getByRole("tab", { name: "#parser" }));
    expect(screen.queryByText(/Implement parser fix/)).toBeNull();
    expect(screen.getByText(/Verified 551/)).toBeTruthy();
  });

  it("replaces terminal-only `/swarm board` footer prompt with an interactive button that opens the side board", async () => {
    vi.spyOn(api, "getSessionSwarm").mockResolvedValue(mockSnapshot);

    render(
      <I18nProvider>
        <SwarmBoardProvider projectId="proj-1" sessionId="coord-session-1">
          <TextBlock
            text={
              "Swarm launched.\n\nRun /swarm board (default shortcut alt+s) to open the live board."
            }
            augmentHtml={
              "<p>Swarm launched.</p>\n<p>Run /swarm board (default shortcut alt+s) to open the live board.</p>"
            }
          />
        </SwarmBoardProvider>
      </I18nProvider>,
    );

    expect(screen.getByText("Swarm launched.")).toBeTruthy();
    expect(screen.queryByText(/default shortcut alt\+s/i)).toBeNull();

    const ctaBtn = screen.getByRole("button", {
      name: "Open live Swarm board",
    });
    fireEvent.click(ctaBtn);

    await screen.findByTestId("swarm-board-panel");
    expect(screen.getByText("@w-carbon")).toBeTruthy();
  });

  it("renders structured tool views for `swarm` and `read_board`", () => {
    const openAgent = vi.fn();
    const resultJson = JSON.stringify({
      status: "added",
      name: "w-carbon",
      model: "gemini-4-carbon-low",
      model_display_name: "Gemini 4 Carbon (Low)",
      conversation_id: "worker-carbon-uuid",
    });

    expect(toolRegistry.getDisplayName("swarm", { action: "add" })).toBe(
      "Swarm (add)",
    );

    render(
      <I18nProvider>
        <SessionMetadataProvider
          projectId="proj-1"
          projectPath="/tmp/proj"
          sessionId="coord-session-1"
        >
          <SubagentDetailContext.Provider value={{ openAgent, statuses: {} }}>
            {toolRegistry.renderToolResult(
              "swarm",
              resultJson,
              false,
              { isStreaming: false, theme: "dark" },
              { action: "add", name: "w-carbon" },
            )}
          </SubagentDetailContext.Provider>
        </SessionMetadataProvider>
      </I18nProvider>,
    );

    expect(screen.getByText("Added")).toBeTruthy();
    expect(screen.getByText("@w-carbon")).toBeTruthy();
    expect(screen.getByText("Gemini 4 Carbon (Low)")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Conversation →" }));
    expect(openAgent).toHaveBeenCalledWith({
      agentId: "worker-carbon-uuid",
      parentSessionId: "coord-session-1",
      name: "@w-carbon",
    });
  });
});
