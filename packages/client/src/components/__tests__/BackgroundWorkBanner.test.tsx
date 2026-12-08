import { cleanup, fireEvent, render } from "@testing-library/react";
import type { BackgroundWorkItem } from "@yep-anywhere/shared";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  SubagentDetailContext,
  type SubagentDetailContextValue,
} from "../../contexts/SubagentDetailContext";
import {
  SwarmBoardContext,
  type SwarmBoardContextValue,
} from "../../contexts/SwarmBoardContext";
import { I18nProvider } from "../../i18n";
import { BackgroundWorkBanner } from "../BackgroundWorkBanner";

function renderWithProviders(
  ui: ReactElement,
  options: {
    openAgent?: SubagentDetailContextValue["openAgent"];
    openBoard?: SwarmBoardContextValue["openBoard"];
  } = {},
) {
  const subagentValue: SubagentDetailContextValue | null = options.openAgent
    ? { openAgent: options.openAgent, statuses: {} }
    : null;
  const swarmValue: SwarmBoardContextValue | null = options.openBoard
    ? {
        projectId: "p1",
        sessionId: "s1",
        isOpen: false,
        activeTab: "workers",
        selectedChannel: "all",
        snapshot: null,
        loading: false,
        error: false,
        openBoard: options.openBoard,
        closeBoard: vi.fn(),
        setActiveTab: vi.fn(),
        setSelectedChannel: vi.fn(),
        refreshSnapshot: vi.fn(),
        publishSnapshot: vi.fn(),
        resolveMemberConversationId: vi.fn(),
      }
    : null;

  return render(
    <I18nProvider>
      <SubagentDetailContext.Provider value={subagentValue}>
        <SwarmBoardContext.Provider value={swarmValue}>
          {ui}
        </SwarmBoardContext.Provider>
      </SubagentDetailContext.Provider>
    </I18nProvider>,
  );
}

describe("BackgroundWorkBanner", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("falls back to generic message when no structured items are provided", () => {
    const { container } = renderWithProviders(<BackgroundWorkBanner />);
    expect(container.textContent).toContain(
      "Background task running; will resume automatically",
    );
  });

  it("shows dedicated side conversation keepalive banner with open and close actions", () => {
    const onOpenSide = vi.fn();
    const onCloseSide = vi.fn();
    const items: BackgroundWorkItem[] = [
      {
        id: "side:1",
        kind: "side_conversation",
        label: "Why did CI fail?",
        status: "idle",
        wakesSession: false,
        target: { type: "side_conversation" },
      },
    ];

    const { container, getByRole } = renderWithProviders(
      <BackgroundWorkBanner
        items={items}
        onOpenSideConversation={onOpenSide}
        onCloseSideConversation={onCloseSide}
      />,
    );

    expect(
      container.querySelector(".background-work-banner--side"),
    ).not.toBeNull();
    expect(container.textContent).toContain("Side conversation is open");
    expect(container.textContent).toContain("Why did CI fail?");
    expect(container.textContent).not.toContain("will resume automatically");

    fireEvent.click(getByRole("button", { name: "Open side chat" }));
    expect(onOpenSide).toHaveBeenCalledTimes(1);

    fireEvent.click(getByRole("button", { name: "Close" }));
    expect(onCloseSide).toHaveBeenCalledTimes(1);
  });

  it("lists concrete background tasks with expandable detail and quick navigation actions", () => {
    const openAgent = vi.fn();
    const openBoard = vi.fn();
    const items: BackgroundWorkItem[] = [
      {
        id: "task-1",
        kind: "command",
        label: "Run unit tests",
        detail: "pnpm test --run",
        status: "running",
        wakesSession: true,
      },
      {
        id: "swarm:worker-1",
        kind: "swarm",
        label: "worker-1 (researcher)",
        detail: "Reading packages/server/src/sdk/providers/agy.ts",
        lastActivityAt: "2026-12-01T10:00:00Z",
        status: "running",
        wakesSession: true,
        target: { type: "swarm", tab: "workers", agentId: "agent-uuid-1" },
      },
    ];

    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-12-01T10:02:00Z"));
    const { container, getAllByRole, getByRole } = renderWithProviders(
      <BackgroundWorkBanner items={items} />,
      { openAgent, openBoard },
    );

    expect(container.textContent).toContain("2 background tasks running");
    expect(container.textContent).toContain("Run unit tests");
    expect(container.textContent).toContain("worker-1 (researcher)");
    expect(container.textContent).toContain("Last active 2m ago");
    expect(container.querySelector(".background-work-detail")).toBeNull();

    // Expand detail for the first item
    const detailButton = getAllByRole("button", { name: "Details" })[0];
    expect(detailButton).toBeDefined();
    if (detailButton) fireEvent.click(detailButton);
    expect(
      container.querySelector(".background-work-detail")?.textContent,
    ).toBe("pnpm test --run");

    // Quick actions for Swarm worker
    fireEvent.click(getByRole("button", { name: "View sub-agent" }));
    expect(openAgent).toHaveBeenCalledWith({
      agentId: "agent-uuid-1",
      name: "worker-1 (researcher)",
      status: "running",
    });

    fireEvent.click(getByRole("button", { name: "Open Swarm" }));
    expect(openBoard).toHaveBeenCalledWith({ tab: "workers" });
  });

  it("collapses items past the default limit and lets the user expand them", () => {
    const items: BackgroundWorkItem[] = [1, 2, 3, 4].map((n) => ({
      id: `task-${n}`,
      kind: "command",
      label: `Task ${n}`,
      status: "running",
      wakesSession: true,
    }));

    const { container, getByRole } = renderWithProviders(
      <BackgroundWorkBanner items={items} />,
    );

    expect(container.querySelectorAll(".background-work-item")).toHaveLength(3);
    fireEvent.click(getByRole("button", { name: "Show all (4)" }));
    expect(container.querySelectorAll(".background-work-item")).toHaveLength(4);
    expect(container.textContent).toContain("Task 4");
  });
});
