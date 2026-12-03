import {
  type FilePreviewResponse,
  getPathBasename,
} from "@yep-anywhere/shared";
import {
  type MouseEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../../api/client";
import { useOptionalSessionMetadata } from "../../contexts/SessionMetadataContext";
import { isModifiedClick } from "../../hooks/useLocalFileLinks";
import { useI18n } from "../../i18n";
import { filePageUrl, fileRefFromPath } from "../../lib/fileRef";
import type { DisplayArtifactItem } from "../../types/renderItems";
import { useFilePreview } from "../FilePreviewPanel";
import { MarkdownHtmlBlock } from "../MarkdownHtmlBlock";

// Remember explicit expand/collapse choices across virtualized row remounts.
const expandedArtifacts = new Map<string, boolean>();
function rememberExpanded(key: string, value: boolean): void {
  expandedArtifacts.delete(key);
  expandedArtifacts.set(key, value);
  while (expandedArtifacts.size > 500) {
    const first = expandedArtifacts.keys().next().value;
    if (!first) break;
    expandedArtifacts.delete(first);
  }
}

export function resetDisplayArtifactStateForTests(): void {
  expandedArtifacts.clear();
}

function DocumentIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="display-artifact-icon"
    >
      <path
        d="M4 1.75h5.19c.46 0 .9.18 1.23.51l2.32 2.32c.33.33.51.77.51 1.23v8.44c0 .69-.56 1.25-1.25 1.25H4c-.69 0-1.25-.56-1.25-1.25V3c0-.69.56-1.25 1.25-1.25Z"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinejoin="round"
      />
      <path
        d="M9.25 2v3.25H12.5M5.25 8.25h5.5M5.25 10.75h5.5M5.25 13.25h3.5"
        stroke="currentColor"
        strokeWidth="1.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * User-facing report/document card surfaced outside a turn's folded work.
 * Supports reading the full rendered Markdown inline or docking it in the
 * side FileViewer panel.
 */
export function DisplayArtifactCard({ item }: { item: DisplayArtifactItem }) {
  const { t } = useI18n();
  const sessionMetadata = useOptionalSessionMetadata();
  const { openFile, filePreview } = useFilePreview();
  const { artifact } = item;

  const stateKey = `${item.projectId}:${item.sessionId}:${item.branchId ?? "active"}:${artifact.id}`;
  const [expanded, setExpanded] = useState(
    () => expandedArtifacts.get(stateKey) ?? false,
  );
  const [preview, setPreview] = useState<FilePreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const generation = useRef(0);
  const loadedStamp = useRef<string | null>(null);
  const versionStamp = `${artifact.filePath}:${artifact.timestamp ?? ""}:${artifact.updated ? "1" : "0"}`;
  const versionStampRef = useRef(versionStamp);
  versionStampRef.current = versionStamp;

  const fileRef = useMemo(
    () =>
      fileRefFromPath(artifact.filePath, {
        projectId: item.projectId || sessionMetadata?.projectId,
        projectPath: sessionMetadata?.projectPath,
      }),
    [
      artifact.filePath,
      item.projectId,
      sessionMetadata?.projectId,
      sessionMetadata?.projectPath,
    ],
  );

  const fileName = useMemo(
    () => getPathBasename(artifact.filePath) || artifact.filePath,
    [artifact.filePath],
  );
  const headingTitle = artifact.title?.trim() || fileName;
  const showFileNameChip = Boolean(
    artifact.title?.trim() && artifact.title.trim() !== fileName,
  );

  const loadPreview = useCallback(async () => {
    const request = ++generation.current;
    const stamp = versionStampRef.current;
    setLoading(true);
    setError(false);
    try {
      const response = await api.getFilePreview(fileRef, true);
      if (request !== generation.current) return;
      loadedStamp.current = stamp;
      setPreview(response);
    } catch {
      if (request === generation.current) setError(true);
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, [fileRef]);

  useEffect(() => {
    if (!expanded) {
      setLoading(false);
      return;
    }
    if (loadedStamp.current !== versionStamp) {
      void loadPreview();
    }
    return () => {
      generation.current++;
    };
  }, [expanded, versionStamp, loadPreview]);

  const toggleExpanded = useCallback(() => {
    setExpanded((current) => {
      const next = !current;
      rememberExpanded(stateKey, next);
      if (!next) setError(false);
      return next;
    });
  }, [stateKey]);

  const handleOpenSidePanel = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      event.stopPropagation();
      if (isModifiedClick(event)) {
        window.open(filePageUrl(fileRef), "_blank");
        return;
      }
      openFile(fileRef);
    },
    [fileRef, openFile],
  );

  return (
    <>
      <div
        className={`display-artifact timeline-item ${expanded ? "expanded" : "collapsed"}`}
        data-testid="display-artifact"
      >
        <div className="display-artifact-card">
          <div className="display-artifact-top">
            <div className="display-artifact-eyebrow">
              <DocumentIcon />
              <span className="display-artifact-badge">
                {artifact.updated
                  ? t("sessionArtifactUpdatedBadge")
                  : t("sessionArtifactBadge")}
              </span>
              {showFileNameChip && (
                <span
                  className="display-artifact-filename"
                  title={artifact.filePath}
                >
                  {fileName}
                </span>
              )}
            </div>
            <div className="display-artifact-actions">
              <button
                type="button"
                className="display-artifact-btn"
                onClick={toggleExpanded}
                aria-expanded={expanded}
              >
                {expanded
                  ? t("sessionArtifactCollapse")
                  : t("sessionArtifactExpand")}
              </button>
              <button
                type="button"
                className="display-artifact-btn display-artifact-btn--primary"
                title={artifact.filePath}
                onClick={handleOpenSidePanel}
              >
                {t("sessionArtifactOpenPanel")}
              </button>
            </div>
          </div>

          <button
            type="button"
            className="display-artifact-title-btn"
            title={artifact.filePath}
            onClick={toggleExpanded}
            aria-expanded={expanded}
          >
            <span className="display-artifact-title">{headingTitle}</span>
          </button>

          {artifact.summary && (
            <p className="display-artifact-summary">{artifact.summary}</p>
          )}

          {expanded && (
            <div className="display-artifact-body">
              {loading && !preview && (
                <div className="display-artifact-status">
                  {t("sessionArtifactLoading")}
                </div>
              )}
              {error && (
                <div className="display-artifact-status is-error">
                  <span>{t("sessionArtifactLoadFailed")}</span>
                  <button
                    type="button"
                    className="display-artifact-btn"
                    onClick={() => void loadPreview()}
                  >
                    {t("sessionArtifactRetry")}
                  </button>
                </div>
              )}
              {preview &&
                (preview.renderedMarkdownHtml ? (
                  <MarkdownHtmlBlock
                    className="markdown-rendered display-artifact-markdown"
                    html={preview.renderedMarkdownHtml}
                  />
                ) : preview.highlightedHtml ? (
                  <div
                    className="shiki-container display-artifact-code"
                    // biome-ignore lint/security/noDangerouslySetInnerHtml: server-rendered highlighted HTML
                    dangerouslySetInnerHTML={{
                      __html: preview.highlightedHtml,
                    }}
                  />
                ) : preview.content !== undefined ? (
                  <pre className="display-artifact-plain">
                    {preview.content}
                  </pre>
                ) : null)}
              {preview && (
                <div className="display-artifact-footer">
                  <button
                    type="button"
                    className="display-artifact-btn"
                    onClick={toggleExpanded}
                  >
                    {t("sessionArtifactCollapse")}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      {filePreview}
    </>
  );
}
