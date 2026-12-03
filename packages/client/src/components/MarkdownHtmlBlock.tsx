import { useRef } from "react";
import { useOptionalSessionMetadata } from "../contexts/SessionMetadataContext";
import { useLocalFileLinks } from "../hooks/useLocalFileLinks";
import type { SessionPathContext } from "../lib/fileRef";
import { useFilePreview } from "./FilePreviewPanel";

interface MarkdownHtmlBlockProps {
  html: string;
  className?: string;
  /** Override session path context when rendered outside a session page. */
  pathContext?: SessionPathContext | null;
}

/**
 * Renders server-generated sanitized Markdown HTML with unified local file
 * link hydration (`href` -> basePath-aware `/file`) and side-panel preview.
 */
export function MarkdownHtmlBlock({
  html,
  className,
  pathContext,
}: MarkdownHtmlBlockProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const sessionMetadata = useOptionalSessionMetadata();
  const { openFile, filePreview } = useFilePreview();
  const { handleClick, handleMouseDown } = useLocalFileLinks(hostRef, {
    context: pathContext ?? sessionMetadata,
    onOpen: openFile,
    contentKey: html,
  });

  return (
    <>
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: delegates clicks on rendered local file links */}
      <div
        ref={hostRef}
        className={className}
        onClick={handleClick}
        onMouseDown={handleMouseDown}
        // biome-ignore lint/security/noDangerouslySetInnerHtml: server-rendered sanitized markdown HTML
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {filePreview}
    </>
  );
}
