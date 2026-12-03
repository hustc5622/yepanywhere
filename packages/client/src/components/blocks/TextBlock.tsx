import {
  type CodexAsyncMessage,
  getMediaPreviewKind,
  isPreviewLinkablePath,
} from "@yep-anywhere/shared";
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useOptionalSessionMetadata } from "../../contexts/SessionMetadataContext";
import { useStreamingMarkdownContext } from "../../contexts/StreamingMarkdownContext";
import { useOptionalSwarmBoard } from "../../contexts/SwarmBoardContext";
import { useLocalFileLinks } from "../../hooks/useLocalFileLinks";
import { useMarkdownCodeCopy } from "../../hooks/useMarkdownCodeCopy";
import { useStreamingMarkdown } from "../../hooks/useStreamingMarkdown";
import { useOptionalI18n } from "../../i18n";
import { splitTextWithFilePaths } from "../../lib/filePathDetection";
import {
  type SessionPathContext,
  filePageUrl,
  fileRefFromPath,
  hydrateLocalFileLinks,
} from "../../lib/fileRef";
import { useFilePreview } from "../FilePreviewPanel";
import {
  BenchmarkEvalResult,
  parseBenchmarkEvalResultBlock,
} from "./BenchmarkEvalResult";

interface Props {
  text: string;
  isStreaming?: boolean;
  streamingMessageId?: string;
  phase?: "commentary" | "final_answer";
  asyncMessage?: CodexAsyncMessage;
  /** Pre-rendered HTML from server (for completed messages) */
  augmentHtml?: string;
}

/**
 * Plain-text fallback (no server augment): link the same paths the server
 * markdown renderer links, using the same classes so one click handler
 * serves both.
 */
function renderPlainTextWithFileLinks(
  text: string,
  sessionMetadata: SessionPathContext | null,
): React.ReactNode {
  return splitTextWithFilePaths(text).map((segment) => {
    if (segment.type === "text") {
      return segment.content;
    }

    const { filePath: path, match, startIndex, lineNumber } = segment.detected;
    if (!isPreviewLinkablePath(path)) return match;
    const ref = fileRefFromPath(path, sessionMetadata, { lineNumber });
    const href = filePageUrl(ref);
    const mediaType = path.startsWith("/") ? getMediaPreviewKind(path) : null;
    if (mediaType) {
      return (
        <a
          key={`${path}-${startIndex}`}
          href={href}
          className="local-media-link"
          data-media-type={mediaType}
          data-file-path={path}
          title={match}
        >
          {match}
          <span className="local-media-type">({mediaType})</span>
        </a>
      );
    }
    return (
      <a
        key={`${path}-${startIndex}`}
        href={href}
        className="local-file-link"
        data-file-path={path}
        data-line={lineNumber}
        title={match}
      >
        {match}
      </a>
    );
  });
}

const AGY_OPEN_BOARD_PROMPT =
  "Run /swarm board (default shortcut alt+s) to open the live board.";
const AGY_OPEN_BOARD_TEXT_RE =
  /(?:^|\r?\n)[ \t]*Run \/swarm board \(default shortcut alt\+s\) to open the live board\.[ \t]*(?=\r?\n|$)/gu;
const AGY_OPEN_BOARD_HTML_RE =
  /<p>\s*Run \/swarm board \(default shortcut alt\+s\) to open the live board\.\s*<\/p>/giu;

export const TextBlock = memo(function TextBlock({
  text,
  isStreaming = false,
  streamingMessageId,
  phase,
  asyncMessage,
  augmentHtml,
}: Props) {
  const i18n = useOptionalI18n();
  const swarmBoard = useOptionalSwarmBoard();
  const { openFile, filePreview } = useFilePreview();
  const blockRef = useRef<HTMLDivElement | null>(null);
  const handleCodeBlockCopyClick = useMarkdownCodeCopy(blockRef);
  const sessionMetadata = useOptionalSessionMetadata();

  const hasSwarmOpenBoardLine = Boolean(
    swarmBoard && text.includes(AGY_OPEN_BOARD_PROMPT),
  );
  const effectiveText = useMemo(
    () =>
      hasSwarmOpenBoardLine
        ? text.replace(AGY_OPEN_BOARD_TEXT_RE, "").trimEnd()
        : text,
    [hasSwarmOpenBoardLine, text],
  );
  const effectiveAugmentHtml = useMemo(
    () =>
      hasSwarmOpenBoardLine && augmentHtml
        ? augmentHtml.replace(AGY_OPEN_BOARD_HTML_RE, "").trim()
        : augmentHtml,
    [hasSwarmOpenBoardLine, augmentHtml],
  );

  const benchmarkEval = useMemo(
    () => parseBenchmarkEvalResultBlock(effectiveText),
    [effectiveText],
  );

  // Streaming markdown hook for server-rendered content
  const streamingMarkdown = useStreamingMarkdown();
  const streamingContext = useStreamingMarkdownContext();

  // Track whether we're actively using streaming markdown (received at least one augment)
  const [useStreamingContent, setUseStreamingContent] = useState(false);

  // Register with context when streaming and context is available
  useEffect(() => {
    if (!isStreaming || !streamingContext) {
      // Reset streaming state when not streaming
      // (HTML is captured to markdownAugments before component remounts)
      if (!isStreaming) {
        setUseStreamingContent(false);
        streamingMarkdown.reset();
      }
      return;
    }

    // Register handlers with the context
    const unregister = streamingContext.registerStreamingHandler(
      {
        onAugment: (augment) => {
          // Mark that we're using streaming content on first augment
          setUseStreamingContent(true);
          streamingMarkdown.onAugment(augment);
        },
        onPending: streamingMarkdown.onPending,
        onStreamEnd: streamingMarkdown.onStreamEnd,
        captureHtml: streamingMarkdown.captureHtml,
      },
      streamingMessageId,
    );

    return unregister;
  }, [isStreaming, streamingContext, streamingMarkdown, streamingMessageId]);

  const { handleClick: handleLocalFileClick, handleMouseDown } =
    useLocalFileLinks(blockRef, {
      context: sessionMetadata,
      onOpen: openFile,
      contentKey: effectiveAugmentHtml,
    });

  const handleClick = useCallback(
    (e: React.MouseEvent) => {
      if (handleCodeBlockCopyClick(e)) return;
      handleLocalFileClick(e);
    },
    [handleCodeBlockCopyClick, handleLocalFileClick],
  );

  const showStreamingContent = isStreaming && useStreamingContent;

  // Server-rendered markdown is applied imperatively instead of through
  // `dangerouslySetInnerHTML` so identical HTML is never re-applied. React
  // re-runs that prop on some commits (a load-older prepend applies the exact
  // same string twice), and every re-application recreates every node inside —
  // which silently destroys a text selection the user is making inside it.
  const augmentHostRef = useRef<HTMLDivElement | null>(null);
  const appliedAugmentRef = useRef<{ host: HTMLElement; html: string } | null>(
    null,
  );
  const showAugmentHost =
    !showStreamingContent && !benchmarkEval && Boolean(effectiveAugmentHtml);
  // biome-ignore lint/correctness/useExhaustiveDependencies: showAugmentHost re-runs this when the branch (and therefore the host node) changes
  useLayoutEffect(() => {
    const host = augmentHostRef.current;
    if (!host || !effectiveAugmentHtml) return;
    const applied = appliedAugmentRef.current;
    if (
      applied &&
      applied.host === host &&
      applied.html === effectiveAugmentHtml
    )
      return;
    host.innerHTML = effectiveAugmentHtml;
    hydrateLocalFileLinks(host, sessionMetadata);
    appliedAugmentRef.current = { host, html: effectiveAugmentHtml };
  }, [effectiveAugmentHtml, showAugmentHost, sessionMetadata]);

  // Anchor to the actual prose tail, including nested lists/code, rather than
  // the outer HTML host (whose ::after creates a separate empty line).
  useLayoutEffect(() => {
    if (!isStreaming || benchmarkEval) return;
    const host = blockRef.current?.querySelector(
      showStreamingContent
        ? ".text-block-live"
        : showAugmentHost
          ? ".text-block-markdown"
          : ".text-block-plain",
    );
    if (!host) return;
    let tail: Element | null = null;
    const update = () => {
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      let next: Element | null = null;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (
          node.textContent?.trim() &&
          !node.parentElement?.closest("button, [aria-hidden='true']")
        )
          next = node.parentElement;
      }
      if (next === tail) return;
      tail?.classList.remove("text-streaming-tail");
      tail = next;
      tail?.classList.add("text-streaming-tail");
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(host, {
      childList: true,
      characterData: true,
      subtree: true,
    });
    return () => {
      observer.disconnect();
      tail?.classList.remove("text-streaming-tail");
    };
  }, [isStreaming, showStreamingContent, showAugmentHost, benchmarkEval]);

  // Always render streaming container when isStreaming so refs are attached
  // before first augment arrives. Hidden until useStreamingContent becomes true.
  const renderStreamingContainer = isStreaming;

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: click handler intercepts local media links only
    <div
      ref={blockRef}
      className={`text-block timeline-item${isStreaming ? " streaming" : ""}${asyncMessage ? " text-block-async" : phase === "commentary" ? " text-block-commentary" : ""}`}
      onClick={handleClick}
      onMouseDown={handleMouseDown}
    >
      {asyncMessage && (
        <div className="text-block-async-header">
          <div className="text-block-phase">
            {asyncMessage.questions?.length
              ? (i18n?.t("messageAsyncQuestion") ?? "Question for you")
              : (i18n?.t("messageAsyncUpdate") ?? "Async update")}
          </div>
          <div className="text-block-async-hint">
            {i18n?.t("messageAsyncHint") ??
              "The task keeps running. Type your answer in the message box and choose Reply & continue."}
          </div>
        </div>
      )}
      {!asyncMessage && phase === "commentary" && (
        <div className="text-block-phase">
          {i18n?.t("messagePhaseProgress") ?? "Progress"}
        </div>
      )}
      {/* Always render streaming elements when streaming so refs are ready for augments */}
      {renderStreamingContainer && (
        <div
          className="text-block-live"
          style={showStreamingContent ? undefined : { display: "none" }}
        >
          <div
            ref={streamingMarkdown.containerRef}
            className="streaming-blocks"
          />
          <span
            ref={streamingMarkdown.pendingRef}
            className="streaming-pending"
          />
        </div>
      )}

      {/* Show fallback content when not actively streaming */}
      {!showStreamingContent &&
        (benchmarkEval ? (
          <BenchmarkEvalResult block={benchmarkEval} />
        ) : effectiveAugmentHtml ? (
          // Content is written by the layout effect above (see why there).
          <div ref={augmentHostRef} className="text-block-markdown" />
        ) : effectiveText ? (
          // Plain text fallback (no server augment available)
          <p className="text-block-plain">
            {renderPlainTextWithFileLinks(effectiveText, sessionMetadata)}
          </p>
        ) : null)}
      {hasSwarmOpenBoardLine && swarmBoard && (
        <div className="swarm-open-board-cta">
          <button
            type="button"
            className="display-swarm-btn display-swarm-btn--primary swarm-open-board-inline-btn"
            onClick={(e) => {
              e.stopPropagation();
              swarmBoard.openBoard();
            }}
          >
            {i18n?.t("swarmOpenLiveBoard") ?? "Open live Swarm board"}
          </button>
        </div>
      )}
      {filePreview}
    </div>
  );
});
