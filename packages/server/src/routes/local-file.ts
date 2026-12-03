import { isTextFilePath } from "@yep-anywhere/shared";
import { Hono } from "hono";
import {
  FilePreviewError,
  MAX_INLINE_TEXT_BYTES,
  buildFilePreview,
  openPreviewFile,
  resolvePreviewPath,
} from "../file-preview/index.js";

interface LocalFileDeps {
  maxInlineSizeBytes?: number;
  /** Optional reverse-proxy URL prefix (e.g. "/yep") for browser viewer redirects. */
  basePath?: string;
}

function isBrowserHtmlNavigation(
  acceptHeader: string | undefined,
  secFetchMode: string | undefined,
): boolean {
  if (secFetchMode === "navigate") return true;
  if (!acceptHeader) return false;
  const lower = acceptHeader.toLowerCase();
  return lower.includes("text/html") && !lower.startsWith("application/json");
}

/**
 * Serve small local text files readable by the server, regardless of project
 * or session. This route uses the application's normal API authentication.
 *
 * Kept for URLs embedded in rendered markdown (`.local-file-link`); new code
 * should use `/api/fs/preview`. Direct browser navigations redirect to the
 * standalone `/file` viewer so PDFs, Office docs, media, and text all open
 * cleanly; programmatic JSON requests keep the legacy JSON payload.
 */
export function createLocalFileRoutes(deps: LocalFileDeps = {}) {
  const routes = new Hono();
  const maxInlineSizeBytes = deps.maxInlineSizeBytes ?? MAX_INLINE_TEXT_BYTES;
  const basePath = (deps.basePath ?? "").replace(/\/$/, "");

  routes.get("/", async (c) => {
    const rawPath = c.req.query("path");
    if (!rawPath) {
      return c.json({ error: "Missing path parameter" }, 400);
    }

    if (
      isBrowserHtmlNavigation(
        c.req.header("accept"),
        c.req.header("sec-fetch-mode"),
      )
    ) {
      const params = new URLSearchParams({ path: rawPath });
      const line = c.req.query("line");
      if (line) params.set("line", line);
      const lineEnd = c.req.query("lineEnd");
      if (lineEnd) params.set("lineEnd", lineEnd);
      return c.redirect(`${basePath}/file?${params.toString()}`, 302);
    }

    try {
      if (!rawPath.trim().startsWith("/")) {
        return c.json({ error: "Path must be absolute" }, 400);
      }
      const resolved = await resolvePreviewPath(rawPath);
      const filePath = resolved.absolutePath;
      if (!isTextFilePath(filePath)) {
        return c.json({ error: "Not a supported local text file type" }, 400);
      }

      let file: Awaited<ReturnType<typeof openPreviewFile>>;
      try {
        file = await openPreviewFile(filePath);
      } catch (error) {
        if (error instanceof FilePreviewError && error.status === 400) {
          return c.json({ error: "Not a file" }, 404);
        }
        return c.json({ error: "File not found" }, 404);
      }
      if (file.stats.size > maxInlineSizeBytes) {
        return c.json({ error: "File too large" }, 413);
      }

      const preview = await buildFilePreview(file, {
        displayPath: filePath,
        rawUrl: `/api/fs/raw?path=${encodeURIComponent(filePath)}`,
        renderMarkdown: true,
      });
      if (preview.content === undefined) {
        return c.json({ error: "Failed to read file" }, 500);
      }

      return c.json({
        ...preview,
        lineNumber: resolved.line,
        columnNumber: resolved.column,
      });
    } catch (error) {
      if (error instanceof FilePreviewError) {
        return c.json(error.toJSON(), error.status);
      }
      return c.json({ error: "Internal error" }, 500);
    }
  });

  return routes;
}
