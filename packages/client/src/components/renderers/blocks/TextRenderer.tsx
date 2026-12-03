import { useCallback, useRef } from "react";
import { useOptionalSessionMetadata } from "../../../contexts/SessionMetadataContext";
import { useLocalFileLinks } from "../../../hooks/useLocalFileLinks";
import { useMarkdownCodeCopy } from "../../../hooks/useMarkdownCodeCopy";
import { useFilePreview } from "../../FilePreviewPanel";
import {
  BenchmarkEvalResult,
  parseBenchmarkEvalResultBlock,
} from "../../blocks/BenchmarkEvalResult";
import type { ContentBlock, ContentRenderer, RenderContext } from "../types";

interface TextBlock extends ContentBlock {
  type: "text";
  text: string;
  /** Server-rendered HTML (if available) */
  _renderedHtml?: string;
}

/**
 * Text renderer - displays text content with markdown rendering
 */
function TextRendererComponent({ block }: { block: TextBlock }) {
  const blockRef = useRef<HTMLDivElement | null>(null);
  const sessionMetadata = useOptionalSessionMetadata();
  const { openFile, filePreview } = useFilePreview();
  const handleCodeBlockCopyClick = useMarkdownCodeCopy(blockRef);
  const { handleClick: handleLocalFileClick, handleMouseDown } =
    useLocalFileLinks(blockRef, {
      context: sessionMetadata,
      onOpen: openFile,
      contentKey: block._renderedHtml,
    });
  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      if (handleCodeBlockCopyClick(e)) return;
      handleLocalFileClick(e);
    },
    [handleCodeBlockCopyClick, handleLocalFileClick],
  );
  const benchmarkEval = parseBenchmarkEvalResultBlock(block.text);
  if (benchmarkEval) {
    return (
      // biome-ignore lint/a11y/useKeyWithClickEvents: click handler delegates to real copy buttons only
      <div
        ref={blockRef}
        className="text-block"
        onClick={handleCodeBlockCopyClick}
      >
        <BenchmarkEvalResult block={benchmarkEval} />
      </div>
    );
  }

  // Prefer server-rendered HTML if available
  if (block._renderedHtml) {
    return (
      <>
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: click handler delegates to copy buttons and local file links */}
        <div
          ref={blockRef}
          className="text-block"
          onClick={handleClick}
          onMouseDown={handleMouseDown}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: server-rendered markdown
          dangerouslySetInnerHTML={{ __html: block._renderedHtml }}
        />
        {filePreview}
      </>
    );
  }

  // Fallback to plain text when server-rendered HTML is not available
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: click handler delegates to real copy buttons only
    <div
      ref={blockRef}
      className="text-block"
      onClick={handleCodeBlockCopyClick}
    >
      <pre style={{ whiteSpace: "pre-wrap", fontFamily: "inherit" }}>
        {block.text}
      </pre>
    </div>
  );
}

export const textRenderer: ContentRenderer<TextBlock> = {
  type: "text",
  render(block, _context) {
    return <TextRendererComponent block={block as TextBlock} />;
  },
  getSummary(block) {
    const text = (block as TextBlock).text;
    return text.length > 100 ? `${text.slice(0, 97)}...` : text;
  },
};
