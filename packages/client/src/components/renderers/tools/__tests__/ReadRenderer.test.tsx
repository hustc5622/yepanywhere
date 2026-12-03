import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../../i18n";
import { readRenderer } from "../ReadRenderer";

const { getFilePreview } = vi.hoisted(() => ({ getFilePreview: vi.fn() }));
vi.mock("../../../../api/client", () => ({ api: { getFilePreview } }));

vi.mock("../../../../contexts/SchemaValidationContext", () => ({
  useSchemaValidationContext: () => ({
    enabled: false,
    reportValidationError: vi.fn(),
    isToolIgnored: vi.fn(() => false),
    ignoreToolErrors: vi.fn(),
    clearIgnoredTools: vi.fn(),
    ignoredTools: [],
  }),
}));

const renderContext = {
  isStreaming: false,
  theme: "dark" as const,
};

const originalCreateObjectUrl = URL.createObjectURL;
const originalRevokeObjectUrl = URL.revokeObjectURL;

if (!readRenderer.renderInteractiveSummary) {
  throw new Error("Read renderer must provide interactive summary");
}

describe("ReadRenderer", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (originalCreateObjectUrl) {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        value: originalCreateObjectUrl,
      });
    } else {
      Reflect.deleteProperty(URL, "createObjectURL");
    }
    if (originalRevokeObjectUrl) {
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        value: originalRevokeObjectUrl,
      });
    } else {
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("keeps normal text reads clickable", () => {
    render(
      <div>
        {readRenderer.renderInteractiveSummary?.(
          { file_path: "packages/client/src/hooks/useGlobalSessions.ts" },
          {
            type: "text",
            file: {
              filePath: "packages/client/src/hooks/useGlobalSessions.ts",
              content: 'import { useCallback } from "react";\n',
              numLines: 1,
              startLine: 1,
              totalLines: 1,
            },
          },
          false,
          renderContext,
        )}
      </div>,
    );

    expect(
      screen.getByRole("button", { name: /useGlobalSessions\.ts/i }),
    ).toBeDefined();
  });

  it("does not offer an empty modal for PTY handoff reads", () => {
    render(
      <div>
        {readRenderer.renderInteractiveSummary?.(
          { file_path: "packages/client/src/hooks/useGlobalSessions.ts" },
          {
            type: "text",
            file: {
              filePath: "packages/client/src/hooks/useGlobalSessions.ts",
              content: "",
              numLines: 0,
              startLine: 1,
              totalLines: 260,
            },
            session_id: 37863,
          } as never,
          false,
          renderContext,
        )}
      </div>,
    );

    expect(
      screen.queryByRole("button", { name: /useGlobalSessions\.ts/i }),
    ).toBeNull();
    expect(screen.getByText(/useGlobalSessions\.ts/)).toBeDefined();
    expect(screen.getByText(/continues in Shell/)).toBeDefined();
  });

  it("renders PTY handoff result without a clickable file button", () => {
    render(
      <div>
        {readRenderer.renderToolResult(
          {
            type: "text",
            file: {
              filePath: "packages/client/src/hooks/useGlobalSessions.ts",
              content: "",
              numLines: 0,
              startLine: 1,
              totalLines: 260,
            },
            session_id: 37863,
          } as never,
          false,
          renderContext,
        )}
      </div>,
    );

    expect(
      screen.queryByRole("button", { name: /useGlobalSessions\.ts/i }),
    ).toBeNull();
    expect(screen.getByText(/continues in Shell/)).toBeDefined();
  });

  it("renders tagged read output instead of a failed read fallback", () => {
    const rawResult =
      '<path>/repo/data/benchmark_runs/j-9oi4c3ufw4__aime_25_hf/task.json</path>\n<type>file</type>\n<content>\n1: {\n2:   "task_id": "j-9oi4c3ufw4"\n3: }\n(End of file - total 3 lines)\n</content>';

    render(
      <div>
        {readRenderer.renderToolResult(
          rawResult as never,
          false,
          renderContext,
          {
            file_path:
              "/repo/data/benchmark_runs/j-9oi4c3ufw4__aime_25_hf/task.json",
          },
        )}
      </div>,
    );

    expect(screen.getByRole("button", { name: /task\.json/i })).toBeDefined();
    expect(screen.queryByText("Failed to read file")).toBeNull();
    expect(
      readRenderer.getResultSummary?.(rawResult as never, false, {
        file_path:
          "/repo/data/benchmark_runs/j-9oi4c3ufw4__aime_25_hf/task.json",
      } as never),
    ).toBe("task.json");
  });

  it("releases temporary PDF object URLs after the viewer consumes them", () => {
    vi.useFakeTimers();
    const createObjectUrl = vi.fn(() => "blob:yep-pdf");
    const revokeObjectUrl = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectUrl,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectUrl,
    });
    vi.spyOn(window, "open").mockReturnValue(window);

    render(
      <div>
        {readRenderer.renderToolResult(
          {
            type: "pdf",
            file: {
              base64: "JVBERi0xLjQ=",
              type: "application/pdf",
            },
          },
          false,
          renderContext,
        )}
      </div>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Open PDF/i }));
    expect(createObjectUrl).toHaveBeenCalledOnce();
    expect(revokeObjectUrl).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:yep-pdf");
  });
  it("previews flattened image reads from the file path instead of placeholder text", async () => {
    const input = { path: "/tmp/pw/c-1.png", file_path: "/tmp/pw/c-1.png" };
    const result = "Read image file [image/png]\n[Image]";
    expect(readRenderer.getResultSummary?.(result, false, input)).toBe("Image");

    render(
      <I18nProvider>
        {readRenderer.renderToolResult(result, false, renderContext, input)}
      </I18nProvider>,
    );

    expect(screen.queryByText(/2 lines/)).toBeNull();
    getFilePreview.mockResolvedValue({
      kind: "image",
      metadata: {
        path: "/tmp/pw/c-1.png",
        absolutePath: "/tmp/pw/c-1.png",
        size: 4,
        mimeType: "image/png",
        isText: false,
      },
      rawUrl: "/api/fs/raw?path=%2Ftmp%2Fpw%2Fc-1.png",
    });
    fireEvent.click(screen.getByRole("button", { name: /c-1\.png/i }));
    expect(getFilePreview).toHaveBeenCalledWith(
      { path: "/tmp/pw/c-1.png" },
      true,
    );
    expect(
      (await screen.findByRole("img", { name: "c-1.png" })).getAttribute("src"),
    ).toBe("/api/fs/raw?path=%2Ftmp%2Fpw%2Fc-1.png");
  });

  it("does not render Failed to read file for empty live ACP read results", () => {
    const input = {
      file_path: "/repo/packages/server/src/supervisor/Supervisor.ts",
      offset: 1400,
      limit: 61,
    };

    render(
      <div>
        {readRenderer.renderToolResult("", false, renderContext, input)}
      </div>,
    );

    expect(screen.queryByText("Failed to read file")).toBeNull();
    expect(
      screen.getByRole("button", { name: /Supervisor\.ts/i }),
    ).toBeDefined();
    expect(screen.queryByText(/lines 1400-1399/)).toBeNull();
  });

  it("parses Antigravity numbered range headers and partial byte-truncated headers", () => {
    const agyRangeOutput = [
      "Showing lines 1400-1402 of 2520",
      "1400: const first = 1;",
      "1401: const second = 2;",
      "1402: const third = 3;",
    ].join("\n");

    render(
      <div>
        {readRenderer.renderToolResult(agyRangeOutput, false, renderContext, {
          file_path: "/repo/Supervisor.ts",
          offset: 1400,
          limit: 3,
        })}
      </div>,
    );

    expect(screen.queryByText("Failed to read file")).toBeNull();
    expect(screen.getByText(/\(lines 1400-1402\)/)).toBeDefined();
    expect(screen.getByText("3 of 2520 lines")).toBeDefined();

    cleanup();

    const agyPartialOutput = [
      "Partial read (lines 1-2 of 1135). Showing bytes 0-40 of 68808 in this line range, truncated at the 46080-byte limit.",
      "1: # Changelog",
      "2: ",
    ].join("\n");

    render(
      <div>
        {readRenderer.renderToolResult(agyPartialOutput, false, renderContext, {
          file_path: "/repo/CHANGELOG.md",
        })}
      </div>,
    );

    expect(screen.getByText("2 of 1135 lines")).toBeDefined();
  });
});
