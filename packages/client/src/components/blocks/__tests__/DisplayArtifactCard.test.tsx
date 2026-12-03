import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { FilePreviewResponse } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../../../api/client";
import { I18nProvider } from "../../../i18n";
import type { DisplayArtifactItem } from "../../../types/renderItems";
import { RenderItemComponent } from "../../RenderItemComponent";
import { resetDisplayArtifactStateForTests } from "../DisplayArtifactCard";

function makeArtifactItem(
  overrides: Partial<DisplayArtifactItem["artifact"]> = {},
): DisplayArtifactItem {
  return {
    type: "display_artifact",
    id: "da2.artifact-1",
    projectId: "L1VzZXJzL2RlbW8",
    sessionId: "session-1",
    artifact: {
      type: "artifact",
      id: "da2.artifact-1",
      filePath: "/Users/demo/.gemini/antigravity-cli/brain/s1/quant_report.md",
      title: "本地大模型量化技术全景报告",
      summary: "涵盖 Q3_K 与 IQ3 底层原理及 16GB 显卡开源模型选型清单。",
      requestFeedback: false,
      ...overrides,
    },
    sourceMessages: [],
  };
}

const previewResponse: FilePreviewResponse = {
  kind: "markdown",
  rawUrl: "/api/fs/raw?path=%2FUsers%2Fdemo%2Fquant_report.md",
  metadata: {
    path: "/Users/demo/.gemini/antigravity-cli/brain/s1/quant_report.md",
    size: 1024,
    mimeType: "text/markdown",
    isText: true,
  },
  content: "# 本地大模型量化技术全景报告\n\n详细对比内容",
  renderedMarkdownHtml:
    "<h1>本地大模型量化技术全景报告</h1><p>详细对比内容</p>",
};

function renderArtifact(item: DisplayArtifactItem) {
  return render(
    <I18nProvider>
      <RenderItemComponent
        item={item}
        isStreaming={false}
        thinkingExpanded={false}
        toggleThinkingExpanded={() => {}}
        sessionProvider="agy"
      />
    </I18nProvider>,
  );
}

describe("DisplayArtifactCard", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    resetDisplayArtifactStateForTests();
  });

  it("renders title, filename chip and summary, and expands inline markdown on demand", async () => {
    const getPreview = vi
      .spyOn(api, "getFilePreview")
      .mockResolvedValue(previewResponse);

    const { unmount } = renderArtifact(makeArtifactItem());

    expect(screen.getByText("本地大模型量化技术全景报告")).toBeTruthy();
    expect(screen.getByText("quant_report.md")).toBeTruthy();
    expect(
      screen.getByText(
        "涵盖 Q3_K 与 IQ3 底层原理及 16GB 显卡开源模型选型清单。",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("详细对比内容")).toBeNull();
    expect(getPreview).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Read inline" }));
    await screen.findByText("详细对比内容");
    expect(getPreview).toHaveBeenCalledTimes(1);

    // Remounting a virtualized row preserves the user's open choice.
    unmount();
    renderArtifact(makeArtifactItem());
    await screen.findByText("详细对比内容");

    const collapseBtn = screen.getAllByRole("button", { name: "Collapse" })[0];
    expect(collapseBtn).toBeDefined();
    if (collapseBtn) fireEvent.click(collapseBtn);
    expect(screen.queryByText("详细对比内容")).toBeNull();
  });

  it("shows updated badge when an artifact is updated in a later turn", () => {
    renderArtifact(makeArtifactItem({ updated: true }));
    expect(screen.getByText("Report updated")).toBeTruthy();
  });
});
