import {
  type MouseEvent,
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
} from "react";
import {
  type FileRef,
  type SessionPathContext,
  extractFileLinkTarget,
  filePageUrl,
  fileRefFromPath,
  hydrateLocalFileLinks,
} from "../lib/fileRef";

export function isModifiedClick(e: MouseEvent): boolean {
  return e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
}

/**
 * A drag that selects text inside a link ends with a click on that link.
 * Treat it as a selection gesture so the user can copy the text instead of
 * being navigated away.
 */
export function isSelectingWithin(element: Element): boolean {
  const selection = window.getSelection?.();
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false;
  }
  if (!selection.toString().trim()) return false;
  for (let i = 0; i < selection.rangeCount; i++) {
    if (selection.getRangeAt(i).intersectsNode(element)) return true;
  }
  return false;
}

export interface UseLocalFileLinksOptions {
  context?: SessionPathContext | null;
  onOpen: (ref: FileRef) => void;
  /** Re-run hydration when content changes inside the same host element. */
  contentKey?: unknown;
}

/**
 * Hydrate server-rendered `.local-file-link` / `.local-media-link` anchors
 * inside `rootRef` so their `href` points to the basePath-aware `/file` page,
 * and return click/mousedown handlers that open left clicks in the file
 * preview while letting modified/middle/context-menu clicks open `/file`.
 */
export function useLocalFileLinks(
  rootRef: RefObject<HTMLElement | null>,
  { context, onOpen, contentKey }: UseLocalFileLinksOptions,
): {
  handleClick: (e: MouseEvent) => boolean;
  handleMouseDown: (e: MouseEvent) => void;
} {
  const contextRef = useRef(context);
  contextRef.current = context;

  // biome-ignore lint/correctness/useExhaustiveDependencies: contentKey triggers hydration after imperative/HTML updates
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    hydrateLocalFileLinks(root, contextRef.current);
    if (typeof MutationObserver === "undefined") return;

    const observer = new MutationObserver(() => {
      hydrateLocalFileLinks(root, contextRef.current);
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [rootRef, context?.projectId, context?.projectPath, contentKey]);

  // Firefox ignores `-webkit-user-drag`; mark links non-draggable on press so
  // a drag starting on link text extends a selection there too.
  const handleMouseDown = useCallback((e: MouseEvent) => {
    const anchor = (e.target as HTMLElement).closest?.("a[href]");
    if (anchor && anchor.getAttribute("draggable") !== "false") {
      anchor.setAttribute("draggable", "false");
    }
  }, []);

  const handleClick = useCallback(
    (e: MouseEvent): boolean => {
      const anchor = (e.target as HTMLElement).closest?.("a[href]");
      if (anchor && isSelectingWithin(anchor)) {
        e.preventDefault();
        e.stopPropagation();
        return true;
      }

      if (!(anchor instanceof HTMLAnchorElement)) return false;
      const linkTarget = extractFileLinkTarget(anchor);
      if (!linkTarget) return false;
      e.preventDefault();
      e.stopPropagation();

      const ref = fileRefFromPath(linkTarget.path, contextRef.current, {
        lineNumber: linkTarget.lineNumber,
        lineEnd: linkTarget.lineEnd,
      });
      if (isModifiedClick(e)) {
        window.open(filePageUrl(ref), "_blank");
        return true;
      }
      onOpen(ref);
      return true;
    },
    [onOpen],
  );

  return { handleClick, handleMouseDown };
}
