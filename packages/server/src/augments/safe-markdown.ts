import {
  detectFilePaths,
  getFileTypeInfo,
  getMediaPreviewKind,
  getPathBasename,
  isLikelyFilePath,
  isPreviewLinkablePath,
  parseLineColumn,
  splitTextWithFilePaths,
} from "@yep-anywhere/shared";
import {
  Marked,
  Renderer,
  type RendererObject,
  type RendererThis,
  Tokenizer,
  type Tokens,
} from "marked";
import sanitizeHtml from "sanitize-html";

const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const ALLOWED_IMAGE_PROTOCOLS = new Set(["http:", "https:"]);

export interface SafeMarkdownOptions {
  /** Resolve a non-HTTP image reference in a trusted, caller-specific scope. */
  resolveImageUrl?: (href: string) => string | null;
  /**
   * How links are rendered.
   * - `message` (default): chat transcripts keep the original link source
   *   visible and turn relative file paths into links that the transcript
   *   click handler resolves against the session project.
   * - `document`: file previews render standard Markdown link labels. Relative
   *   destinations stay inert text because they belong to the previewed
   *   document's directory and no preview click handler resolves them.
   */
  linkStyle?: "message" | "document";
}

interface ParsedLocalTarget {
  path: string;
  line?: number;
  lineEnd?: number;
  column?: number;
  /** Human-readable path (with optional line suffix) for tooltips. */
  displayPath: string;
}

/**
 * Check if a string looks like an absolute local file path.
 * Must start with / (but not //) and name a file (extension or known filename).
 */
function isLocalFilePath(href: string): boolean {
  const trimmed = href.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false;
  const { path } = parseLineColumn(trimmed);
  if (!path || path.startsWith("//") || /\p{C}/u.test(path)) return false;
  const basename = path.split("/").pop() ?? "";
  return basename.includes(".") || getFileTypeInfo(path) !== undefined;
}

/**
 * Strip an optional trailing `#L10` or `#L10-L20` line anchor from a file
 * destination. Other hash fragments (e.g. `#summary`) are left untouched so
 * callers can reject or keep them inert as before.
 */
function extractLineAnchor(href: string): {
  base: string;
  line?: number;
  lineEnd?: number;
} {
  const match = /^(.*?)#L(\d+)(?:-L?(\d+))?$/i.exec(href.trim());
  if (!match?.[1] || !match[2]) return { base: href.trim() };
  const line = Number.parseInt(match[2], 10);
  const rawEnd = match[3] ? Number.parseInt(match[3], 10) : undefined;
  const lineEnd =
    rawEnd !== undefined && Number.isFinite(rawEnd) && rawEnd >= line
      ? rawEnd
      : undefined;
  return {
    base: match[1],
    line: Number.isFinite(line) ? line : undefined,
    lineEnd,
  };
}

function formatTargetDisplayPath(target: {
  path: string;
  line?: number;
  lineEnd?: number;
  column?: number;
}): string {
  if (target.line === undefined) return target.path;
  if (target.lineEnd !== undefined) {
    return `${target.path}:${target.line}-${target.lineEnd}`;
  }
  if (target.column !== undefined) {
    return `${target.path}:${target.line}:${target.column}`;
  }
  return `${target.path}:${target.line}`;
}

/**
 * Convert a `file://` URL (as emitted by Codex, Antigravity, and other agents)
 * into the absolute local path (plus optional line range) it names.
 * Only local hosts (`file:///...`, `file://localhost/...`) are accepted.
 */
function parseFileUrlTarget(href: string): ParsedLocalTarget | null {
  const { base, line: hashLine, lineEnd } = extractLineAnchor(href);
  const match = /^file:\/\/(?:localhost)?(\/[^?#]*)$/i.exec(base);
  if (!match?.[1]) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (decoded.startsWith("//") || /\p{C}/u.test(decoded)) return null;
  if (!isLocalFilePath(decoded)) return null;
  const parsed = parseLineColumn(decoded);
  const line = hashLine ?? parsed.line;
  const column = hashLine === undefined ? parsed.column : undefined;
  return {
    path: parsed.path,
    line,
    lineEnd,
    column,
    displayPath: formatTargetDisplayPath({
      path: parsed.path,
      line,
      lineEnd,
      column,
    }),
  };
}

/**
 * Parse an absolute local path or `file://` URL (with optional `:line[:col]`
 * or `#L<n>[-L<m>]`) into a normalized local target.
 */
function parseAbsoluteLocalTarget(href: string): ParsedLocalTarget | null {
  const fromFileUrl = parseFileUrlTarget(href);
  if (fromFileUrl) return fromFileUrl;

  const { base, line: hashLine, lineEnd } = extractLineAnchor(href);
  if (!base.startsWith("/") || base.startsWith("//")) return null;
  let decoded = base;
  try {
    decoded = decodeURIComponent(base);
  } catch {
    // Keep raw path when a filename contains a literal `%`.
  }
  if (/[?#\p{C}]/u.test(decoded) || !isLocalFilePath(decoded)) return null;
  const parsed = parseLineColumn(decoded);
  const line = hashLine ?? parsed.line;
  const column = hashLine === undefined ? parsed.column : undefined;
  return {
    path: parsed.path,
    line,
    lineEnd,
    column,
    displayPath: formatTargetDisplayPath({
      path: parsed.path,
      line,
      lineEnd,
      column,
    }),
  };
}

/** Relative file links are resolved against the session project by the client. */
function parseRelativeFileTarget(href: string): ParsedLocalTarget | null {
  const { base, line: hashLine, lineEnd } = extractLineAnchor(href);
  let decoded: string;
  try {
    decoded = decodeURIComponent(base);
  } catch {
    return null;
  }
  const parsed = parseLineColumn(decoded);
  if (
    !parsed.path ||
    /^[a-z][a-z\d+.-]*:/i.test(parsed.path) ||
    /^[\/~]/.test(parsed.path) ||
    /[?#\\\p{C}]/u.test(parsed.path)
  ) {
    return null;
  }
  if (!isLikelyFilePath(parsed.path)) return null;
  const line = hashLine ?? parsed.line;
  const column = hashLine === undefined ? parsed.column : undefined;
  return {
    path: parsed.path,
    line,
    lineEnd,
    column,
    displayPath: formatTargetDisplayPath({
      path: parsed.path,
      line,
      lineEnd,
      column,
    }),
  };
}

/**
 * Rewrite a local media path to the local-image API endpoint.
 */
function localMediaApiUrl(path: string): string {
  return `/api/local-image?path=${encodeURIComponent(path.trim())}`;
}

function localTextFileApiUrl(
  path: string,
  line?: number,
  column?: number,
  lineEnd?: number,
): string {
  const params = new URLSearchParams({ path: path.trim() });
  if (line !== undefined) params.set("line", String(line));
  if (lineEnd !== undefined) params.set("lineEnd", String(lineEnd));
  if (column !== undefined) params.set("column", String(column));
  return `/api/local-file?${params.toString()}`;
}

/**
 * Render a local media file as a clickable placeholder link.
 * The client intercepts clicks on .local-media-link to open a preview.
 */
function renderLocalMediaLink(
  path: string,
  label: string,
  mediaType: "image" | "video",
  labelIsHtml = false,
  title?: string | null,
): string {
  const trimmedPath = path.trim();
  const apiUrl = escapeHtml(localMediaApiUrl(trimmedPath));
  const escapedLabel = labelIsHtml
    ? label
    : escapeHtml(label || getPathBasename(trimmedPath));
  const titleAttr = ` title="${escapeHtml(title || trimmedPath)}"`;
  return `<a href="${apiUrl}" class="local-media-link" data-media-type="${mediaType}" data-file-path="${escapeHtml(trimmedPath)}"${titleAttr}>${escapedLabel}<span class="local-media-type">(${mediaType})</span></a>`;
}

/**
 * Render a local file link without routing it through the media endpoint.
 * The client rewrites `.local-file-link` hrefs to the standalone FilePage
 * (respecting basePath) and intercepts left clicks to open the side FileViewer.
 */
function renderLocalTextFileLink(
  rawPath: string,
  renderedText: string,
  title?: string | null,
  location?: { line?: number; lineEnd?: number; column?: number },
): string {
  const parsed = parseLineColumn(rawPath.trim());
  const line = location?.line ?? parsed.line;
  const lineEnd = location?.lineEnd;
  const column = location?.column ?? parsed.column;
  const apiUrl = escapeHtml(
    localTextFileApiUrl(parsed.path, line, column, lineEnd),
  );
  const dataAttrs = [
    `data-file-path="${escapeHtml(parsed.path)}"`,
    line !== undefined ? `data-line="${line}"` : "",
    lineEnd !== undefined ? `data-line-end="${lineEnd}"` : "",
    column !== undefined ? `data-column="${column}"` : "",
  ]
    .filter(Boolean)
    .join(" ");
  const fallbackTitle = formatTargetDisplayPath({
    path: parsed.path,
    line,
    lineEnd,
    column,
  });
  const titleAttr = ` title="${escapeHtml(title || fallbackTitle)}"`;
  return `<a href="${apiUrl}" class="local-file-link" ${dataAttrs}${titleAttr}>${renderedText}</a>`;
}

function renderDetectedPathLink(
  match: string,
  path: string,
  labelHtml: string,
): string {
  const mediaType = isLocalFilePath(path) ? getMediaPreviewKind(path) : null;
  if (mediaType) return renderLocalMediaLink(path, labelHtml, mediaType, true);
  return renderLocalTextFileLink(match, labelHtml);
}

/**
 * Prose text with file paths turned into preview links. In `document` style
 * (file previews) only absolute media paths are linked: text tokens there can
 * sit inside link labels, and relative paths belong to the document folder.
 */
function renderTextWithFileLinks(
  text: string,
  linkStyle: SafeMarkdownOptions["linkStyle"],
): string {
  return splitTextWithFilePaths(text)
    .map((segment) => {
      if (segment.type === "text") {
        return escapeHtml(segment.content);
      }

      const { match, filePath } = segment.detected;
      if (linkStyle === "document") {
        const mediaType = isLocalFilePath(filePath)
          ? getMediaPreviewKind(filePath)
          : null;
        return mediaType
          ? renderLocalMediaLink(filePath, match, mediaType)
          : escapeHtml(match);
      }
      if (!isPreviewLinkablePath(filePath)) return escapeHtml(match);
      return renderDetectedPathLink(match, filePath, escapeHtml(match));
    })
    .join("");
}

/** Inline code that is exactly one file path becomes a preview link. */
function renderCodespan(
  text: string,
  linkStyle: SafeMarkdownOptions["linkStyle"],
): string {
  const code = `<code>${escapeHtml(text)}</code>`;
  if (linkStyle === "document") return code;
  const trimmed = text.trim();
  const detected = detectFilePaths(trimmed);
  const only = detected.length === 1 ? detected[0] : undefined;
  if (
    !only ||
    only.startIndex !== 0 ||
    only.endIndex !== trimmed.length ||
    !isPreviewLinkablePath(only.filePath)
  ) {
    return code;
  }
  return renderDetectedPathLink(only.match, only.filePath, code);
}

const MARKDOWN_SANITIZE_OPTIONS = {
  allowedTags: [
    "a",
    "blockquote",
    "br",
    "code",
    "del",
    "details",
    "div",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "img",
    "input",
    "li",
    "ol",
    "p",
    "pre",
    "span",
    "strong",
    "summary",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "ul",
  ],
  allowedAttributes: {
    a: [
      "href",
      "title",
      "class",
      "data-media-type",
      "data-file-path",
      "data-line",
      "data-line-end",
      "data-column",
    ],
    code: ["class"],
    details: ["class", "open"],
    div: ["class", "tabindex"],
    img: ["src", "alt", "title"],
    input: ["type", "checked", "disabled"],
    ol: ["start"],
    span: ["class"],
    summary: ["class"],
    td: ["align"],
    th: ["align"],
  },
  allowedSchemes: ["http", "https", "mailto"],
  allowedSchemesByTag: {
    a: ["http", "https", "mailto"],
    img: ["http", "https"],
  },
  allowedSchemesAppliedToAttributes: ["href", "src"],
  allowProtocolRelative: false,
  disallowedTagsMode: "escape" as const,
};

const DETAILS_PLACEHOLDER_PREFIX = "YEP_MARKDOWN_DETAILS_BLOCK_";
const MAX_DETAILS_DEPTH = 8;

function sanitizeResolvedImageUrl(url: string): string | null {
  const trimmed = url.trim();
  if (
    !trimmed ||
    /\p{C}/u.test(trimmed) ||
    !trimmed.startsWith("/") ||
    trimmed.startsWith("//")
  ) {
    return null;
  }
  return trimmed;
}

function createRenderer(
  options: SafeMarkdownOptions = {},
): RendererObject<string, string> {
  // Prevent nested <a> tags when link labels themselves look like file paths
  // (e.g. `[src/app.ts](file:///repo/src/app.ts)` or ``[`src/app.ts`](...)``).
  let insideLink = 0;

  const renderInlineLabel = (
    parser: RendererThis<string, string>["parser"],
    tokens: Tokens.Link["tokens"],
    fallbackText: string,
  ): string => {
    insideLink += 1;
    try {
      const html = parser.parseInline(tokens);
      return html || escapeHtml(fallbackText);
    } finally {
      insideLink -= 1;
    }
  };

  return {
    code({ text, lang, escaped }: Tokens.Code) {
      // Marked's default renderer appends a newline that copy controls include.
      // Preserve the parsed code verbatim, including intentional whitespace.
      const language = lang?.match(/^\S*/)?.[0];
      const langClass = language
        ? ` class="language-${escapeHtml(language)}"`
        : "";
      const code = escaped ? text : escapeHtml(text);
      return `<pre><code${langClass}>${code}</code></pre>\n`;
    },
    table(this: RendererThis<string, string>, token: Tokens.Table) {
      // Preserve GFM cells/alignment and isolate wide tables from page scrolling.
      const renderer = new Renderer();
      renderer.parser = this.parser;
      return `<div class="markdown-table-wrapper" tabindex="0">${renderer.table(token)}</div>\n`;
    },
    html({ text }) {
      // Disable raw HTML passthrough from markdown by escaping it.
      return escapeHtml(text);
    },
    text(
      this: RendererThis<string, string>,
      token: Tokens.Text | Tokens.Escape,
    ) {
      // Tight list items contain a text token with already-parsed inline
      // children. Preserve those links/emphasis instead of escaping raw syntax.
      if ("tokens" in token && token.tokens) {
        return this.parser.parseInline(token.tokens);
      }
      if (insideLink > 0) {
        return escapeHtml(token.text);
      }
      return renderTextWithFileLinks(token.text, options.linkStyle);
    },
    codespan({ text }: Tokens.Codespan) {
      if (insideLink > 0) {
        return `<code>${escapeHtml(text)}</code>`;
      }
      return renderCodespan(text, options.linkStyle);
    },
    link(this: RendererThis<string, string>, token: Tokens.Link) {
      const { title } = token;
      const absoluteTarget = parseAbsoluteLocalTarget(token.href);
      if (options.linkStyle === "document") {
        const renderedLabel = renderInlineLabel(
          this.parser,
          token.tokens,
          token.text,
        );
        return renderDocumentLink(renderedLabel, token, absoluteTarget);
      }

      // Local file links (absolute paths, `file://` URLs, and project-relative
      // paths) render with a clean readable label; the full destination stays
      // on `title` and `data-file-path` so chat output stays uncluttered.
      if (absoluteTarget) {
        const renderedLabel = renderInlineLabel(
          this.parser,
          token.tokens,
          getPathBasename(absoluteTarget.path),
        );
        const mediaType = getMediaPreviewKind(absoluteTarget.path);
        if (mediaType) {
          return renderLocalMediaLink(
            absoluteTarget.path,
            renderedLabel,
            mediaType,
            true,
            title ?? absoluteTarget.displayPath,
          );
        }
        return renderLocalTextFileLink(
          absoluteTarget.path,
          renderedLabel,
          title ?? absoluteTarget.displayPath,
          absoluteTarget,
        );
      }

      const relativeTarget = parseRelativeFileTarget(token.href);
      if (relativeTarget) {
        const renderedLabel = renderInlineLabel(
          this.parser,
          token.tokens,
          getPathBasename(relativeTarget.path),
        );
        return renderLocalTextFileLink(
          relativeTarget.path,
          renderedLabel,
          title ?? relativeTarget.displayPath,
          relativeTarget,
        );
      }

      // External and unsupported links keep the original source visible so
      // destinations, titles, and unparsed syntax are never silently hidden.
      const source = getLinkSource(token);
      const renderedText = escapeHtml(source);
      const safeHref = sanitizeUrl(token.href);
      if (!safeHref) {
        return renderedText;
      }

      const escapedHref = escapeHtml(safeHref);
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<a href="${escapedHref}"${titleAttr}>${renderedText}</a>`;
    },
    image(token: Tokens.Image) {
      const { title, text } = token;
      const documentStyle = options.linkStyle === "document";
      const absoluteTarget = parseAbsoluteLocalTarget(token.href);
      if (absoluteTarget) {
        const mediaType = getMediaPreviewKind(absoluteTarget.path);
        if (mediaType) {
          if (insideLink > 0)
            return escapeHtml(text || getPathBasename(absoluteTarget.path));
          return renderLocalMediaLink(
            absoluteTarget.path,
            text || getPathBasename(absoluteTarget.path),
            mediaType,
            false,
            title ?? absoluteTarget.displayPath,
          );
        }
        return escapeHtml(
          documentStyle
            ? text || getPathBasename(absoluteTarget.path)
            : getLinkSource(token),
        );
      }

      const safeSrc =
        sanitizeUrl(token.href, ALLOWED_IMAGE_PROTOCOLS) ??
        (options.resolveImageUrl
          ? sanitizeResolvedImageUrl(options.resolveImageUrl(token.href) ?? "")
          : null);
      if (!safeSrc) {
        if (documentStyle) return escapeHtml(text);
        const relativeTarget = parseRelativeFileTarget(token.href);
        if (relativeTarget) {
          if (insideLink > 0)
            return escapeHtml(text || getPathBasename(relativeTarget.path));
          return renderLocalTextFileLink(
            relativeTarget.path,
            escapeHtml(text || getPathBasename(relativeTarget.path)),
            title ?? relativeTarget.displayPath,
            relativeTarget,
          );
        }
        return escapeHtml(getLinkSource(token));
      }

      const escapedSrc = escapeHtml(safeSrc);
      const altAttr = text ? ` alt="${escapeHtml(text)}"` : ' alt=""';
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      return `<img src="${escapedSrc}"${altAttr}${titleAttr}>`;
    },
  };
}

/** Standard Markdown link rendering for previewed documents. */
function renderDocumentLink(
  renderedLabel: string,
  token: Tokens.Link,
  absoluteTarget: ParsedLocalTarget | null,
): string {
  const { title } = token;
  if (absoluteTarget) {
    const mediaType = getMediaPreviewKind(absoluteTarget.path);
    if (mediaType) {
      return renderLocalMediaLink(
        absoluteTarget.path,
        renderedLabel || escapeHtml(getPathBasename(absoluteTarget.path)),
        mediaType,
        true,
        title ?? absoluteTarget.displayPath,
      );
    }
    return renderLocalTextFileLink(
      absoluteTarget.path,
      renderedLabel || escapeHtml(getPathBasename(absoluteTarget.path)),
      title ?? absoluteTarget.displayPath,
      absoluteTarget,
    );
  }
  const safeHref = sanitizeUrl(token.href);
  if (!safeHref) return renderedLabel;
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  return `<a href="${escapeHtml(safeHref)}"${titleAttr}>${renderedLabel}</a>`;
}

function createMarkdownRenderer(options: SafeMarkdownOptions = {}): Marked {
  const instance = new Marked({
    async: false,
    gfm: true,
  });
  instance.use({
    renderer: createRenderer(options),
    tokenizer: {
      emStrong(src, maskedSrc, prevChar) {
        // CommonMark treats the 。 in **结论。**后文 as punctuation, so
        // the closing delimiter is rejected without a following space. Let
        // marked match CJK punctuation at ** boundaries as word characters,
        // using its existing code/link/escape masks and delimiter balancing.
        // Only the matching view changes; tokens retain the exact source.
        if (!src.startsWith("**") || src.startsWith("***")) return false;
        const relax = (value: string) =>
          value.replace(
            /(?<=\*\*)[，。！？；：“”‘’、（）【】《》〈〉「」『』〔〕]|[，。！？；：“”‘’、（）【】《》〈〉「」『』〔〕](?=\*\*)/g,
            "中",
          );
        const matchingSource = relax(src);
        if (matchingSource === src) return false;
        const token = Tokenizer.prototype.emStrong.call(
          this,
          matchingSource,
          relax(maskedSrc),
          prevChar,
        );
        if (token?.type !== "strong") return false;
        const raw = src.slice(0, token.raw.length);
        const text = raw.slice(2, -2);
        return {
          type: "strong",
          raw,
          text,
          tokens: this.lexer.inlineTokens(text),
        };
      },
    },
  });
  return instance;
}

const messageMarkdownRenderer = createMarkdownRenderer();
const documentMarkdownRenderer = createMarkdownRenderer({
  linkStyle: "document",
});

function rendererFor(options: SafeMarkdownOptions): Marked {
  if (options.resolveImageUrl) return createMarkdownRenderer(options);
  return options.linkStyle === "document"
    ? documentMarkdownRenderer
    : messageMarkdownRenderer;
}

/**
 * Return a safe absolute URL for markdown links, or null for unsupported schemes.
 */
export function sanitizeUrl(
  url: string,
  allowedProtocols: ReadonlySet<string> = ALLOWED_LINK_PROTOCOLS,
): string | null {
  const trimmed = url.trim();
  if (!trimmed || /\p{C}/u.test(trimmed)) {
    return null;
  }

  const normalized = trimmed.replace(/\s+/g, "");
  if (!normalized) {
    return null;
  }

  try {
    const parsed = new URL(normalized);
    if (!allowedProtocols.has(parsed.protocol.toLowerCase())) {
      return null;
    }
  } catch {
    return null;
  }

  return normalized;
}

/**
 * Render markdown to sanitized HTML with raw HTML disabled.
 */
export function renderSafeMarkdown(
  markdown: string,
  options: SafeMarkdownOptions = {},
): string {
  const renderer = rendererFor(options);
  const { markdown: markdownWithPlaceholders, replacements } =
    extractDetailsBlocks(markdown, 0, options);
  const rendered = renderer.parse(markdownWithPlaceholders, {
    async: false,
  });
  const html = typeof rendered === "string" ? rendered : "";
  const sanitized = sanitizeHtml(html, MARKDOWN_SANITIZE_OPTIONS);
  return restoreDetailsBlocks(sanitized, replacements).trim();
}

function renderSafeMarkdownNested(
  markdown: string,
  depth: number,
  options: SafeMarkdownOptions,
): string {
  if (depth > MAX_DETAILS_DEPTH) {
    return renderSafeMarkdownWithoutDetails(markdown, options);
  }

  const renderer = rendererFor(options);
  const { markdown: markdownWithPlaceholders, replacements } =
    extractDetailsBlocks(markdown, depth, options);
  const rendered = renderer.parse(markdownWithPlaceholders, {
    async: false,
  });
  const html = typeof rendered === "string" ? rendered : "";
  const sanitized = sanitizeHtml(html, MARKDOWN_SANITIZE_OPTIONS);
  return restoreDetailsBlocks(sanitized, replacements).trim();
}

function renderSafeMarkdownWithoutDetails(
  markdown: string,
  options: SafeMarkdownOptions,
): string {
  const renderer = rendererFor(options);
  const rendered = renderer.parse(markdown, { async: false });
  const html = typeof rendered === "string" ? rendered : "";
  return sanitizeHtml(html, MARKDOWN_SANITIZE_OPTIONS).trim();
}

export function renderSafeInlineMarkdown(
  markdown: string,
  options: SafeMarkdownOptions = {},
): string {
  const rendered = rendererFor(options).parseInline(markdown, {
    async: false,
  });
  const html = typeof rendered === "string" ? rendered : "";
  return sanitizeHtml(html, MARKDOWN_SANITIZE_OPTIONS);
}

function extractDetailsBlocks(
  markdown: string,
  depth = 0,
  options: SafeMarkdownOptions = {},
): {
  markdown: string;
  replacements: Map<string, string>;
} {
  if (!/<details[\s>]/i.test(markdown)) {
    return { markdown, replacements: new Map() };
  }

  const replacements = new Map<string, string>();
  let result = "";
  let lastIndex = 0;
  let pos = 0;
  let fence: { char: "`" | "~"; length: number } | null = null;

  while (pos < markdown.length) {
    const lineStart = pos;
    const newlineIdx = markdown.indexOf("\n", pos);
    const lineEnd = newlineIdx === -1 ? markdown.length : newlineIdx + 1;
    const line = markdown.slice(lineStart, lineEnd);
    const lineWithoutNewline = line.replace(/\n$/, "");

    if (fence) {
      if (isClosingFenceLine(lineWithoutNewline, fence)) {
        fence = null;
      }
      pos = lineEnd;
      continue;
    }

    const openingFence = getOpeningFence(lineWithoutNewline);
    if (openingFence) {
      fence = openingFence;
      pos = lineEnd;
      continue;
    }

    if (/^\s*<details(?:\s[^>]*)?>/i.test(lineWithoutNewline)) {
      const rest = markdown.slice(lineStart);
      const closeMatch = /<\/details\s*>/i.exec(rest);
      if (closeMatch) {
        const blockStart = lineStart;
        const blockEnd = lineStart + closeMatch.index + closeMatch[0].length;
        const block = markdown.slice(blockStart, blockEnd);
        const renderedDetails = renderDetailsBlock(block, depth, options);
        if (renderedDetails) {
          const placeholder = `${DETAILS_PLACEHOLDER_PREFIX}${replacements.size}__`;
          result += markdown.slice(lastIndex, blockStart);
          result += `\n\n${placeholder}\n\n`;
          replacements.set(placeholder, renderedDetails);
          lastIndex = blockEnd;
          pos = blockEnd;
          continue;
        }
      }
    }

    pos = lineEnd;
  }

  if (replacements.size === 0) {
    return { markdown, replacements };
  }

  result += markdown.slice(lastIndex);
  return { markdown: result, replacements };
}

function renderDetailsBlock(
  block: string,
  depth: number,
  options: SafeMarkdownOptions,
): string | null {
  const match = /^\s*<details([^>]*)>([\s\S]*?)<\/details\s*>\s*$/i.exec(block);
  if (!match) return null;

  const attrs = match[1] ?? "";
  const inner = match[2] ?? "";
  const summaryMatch =
    /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>/i.exec(inner);

  const summaryMarkdown = summaryMatch?.[1]?.trim() || "Details";
  const bodyMarkdown = summaryMatch
    ? inner.slice(summaryMatch[0].length).trim()
    : inner.trim();
  const summaryHtml = renderSafeInlineMarkdown(summaryMarkdown, options);
  const bodyHtml = bodyMarkdown
    ? renderSafeMarkdownNested(bodyMarkdown, depth + 1, options)
    : "";
  const openAttr = /\sopen(?:\s*=\s*(?:"open"|'open'|open))?(?=\s|$)/i.test(
    attrs,
  )
    ? " open"
    : "";

  return `<details class="markdown-details"${openAttr}><summary class="markdown-details__summary">${summaryHtml}</summary><div class="markdown-details__content">${bodyHtml}</div></details>`;
}

function restoreDetailsBlocks(
  html: string,
  replacements: ReadonlyMap<string, string>,
): string {
  let restored = html;
  for (const [placeholder, detailsHtml] of replacements) {
    const escaped = escapeRegExp(placeholder);
    restored = restored.replace(
      new RegExp(`<p>\\s*${escaped}\\s*</p>`, "g"),
      detailsHtml,
    );
    restored = restored.replace(new RegExp(escaped, "g"), detailsHtml);
  }
  return restored;
}

function getOpeningFence(
  line: string,
): { char: "`" | "~"; length: number } | null {
  const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
  if (!match?.[1]) return null;
  return {
    char: match[1][0] as "`" | "~",
    length: match[1].length,
  };
}

function isClosingFenceLine(
  line: string,
  fence: { char: "`" | "~"; length: number },
): boolean {
  const trimmed = line.trim();
  const pattern =
    fence.char === "`"
      ? new RegExp(`^\`{${fence.length},}$`)
      : new RegExp(`^~{${fence.length},}$`);
  return pattern.test(trimmed);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getLinkSource(token: Tokens.Link | Tokens.Image): string {
  // Reference-style links keep their destination in a separate definition,
  // which Markdown otherwise omits from the rendered output.
  const referenceDestination = token.raw.endsWith("]")
    ? ` (${token.href}${token.title ? ` "${token.title}"` : ""})`
    : "";
  return token.raw + referenceDestination;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export { isLocalFilePath, localMediaApiUrl, localTextFileApiUrl };
