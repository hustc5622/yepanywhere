import { describe, expect, it } from "vitest";
import {
  renderSafeInlineMarkdown,
  renderSafeMarkdown,
} from "../../src/augments/safe-markdown.js";

describe("Chinese emphasis boundaries", () => {
  it.each([renderSafeMarkdown, renderSafeInlineMarkdown])(
    "renders bold ending in Chinese punctuation without changing the text",
    (render) => {
      const source = "资料。**我的判断：还不能说已经验收通过。**目前需要补充。";
      expect(render(source)).toContain(
        "资料。<strong>我的判断：还不能说已经验收通过。</strong>目前需要补充。",
      );
      expect(render("**“格式化测试”**覆盖了接口规则")).toContain(
        "<strong>“格式化测试”</strong>覆盖了接口规则",
      );
      expect(render("**结论。**目前 **还有补充**")).toContain(
        "<strong>结论。</strong>目前 <strong>还有补充</strong>",
      );
      expect(render("**结论：`a < b`。**目前")).toContain(
        "<strong>结论：<code>a &lt; b</code>。</strong>目前",
      );
    },
  );

  it("preserves literal markers in code, escaped text and link destinations", () => {
    for (const source of [
      "`**判断。**目前`",
      "```text\n**判断。**目前\n```",
      "\\*\\*判断。\\*\\*目前",
      "[报告](https://example.com/**判断。**目前)",
      "**未完成。",
      "**English.**next",
    ])
      expect(renderSafeMarkdown(source)).not.toContain("<strong>");
  });
});

describe("copyable code block content", () => {
  it.each(["", "text"])(
    "renders callback URLs without adding a trailing newline (language: %s)",
    (language) => {
      const urls = [
        "http://127.0.0.1:5181/api/auth/feishu/callback",
        "https://qa-benchmark.xaminim.com/api/auth/feishu/callback",
      ];
      const markdown = urls
        .map((url) => `\`\`\`${language}\n${url}\n\`\`\``)
        .join("\n\n");
      const html = renderSafeMarkdown(markdown);

      for (const url of urls) {
        expect(html).toContain(`>${url}</code>`);
      }
    },
  );

  it.each(["  first line  \n\tsecond line\t", "\n  indented\n\n", ""])(
    "preserves code whitespace and empty blocks: %j",
    (code) => {
      expect(renderSafeMarkdown(`\`\`\`\n${code}\n\`\`\``)).toBe(
        `<pre><code>${code}</code></pre>`,
      );
    },
  );

  it("keeps HTML and entity literals escaped inside code", () => {
    const html = renderSafeMarkdown(
      "```text\n<img src=x onerror=alert(1)>\n&amp;\n```",
    );
    expect(html).toBe(
      '<pre><code class="language-text">&lt;img src=x onerror=alert(1)&gt;\n&amp;amp;</code></pre>',
    );
  });
});

describe("markdown content preservation", () => {
  it.each([
    "docs/reports/2026-09-22_v1.0.142_launch_online_acceptance.md",
    "./docs/验收报告.md",
    "../reports/report.md",
    "README.md",
    "Dockerfile",
  ])(
    "renders %s as a local file link with a clean label and path tooltip",
    (path) => {
      const html = renderSafeMarkdown(`[完整验收记录](${path})`);
      expect(html).toContain('class="local-file-link"');
      expect(html).toContain(`data-file-path="${path}"`);
      expect(html).toContain(`title="${path}"`);
      expect(html).toContain(">完整验收记录</a>");
      expect(html).not.toContain(`[完整验收记录](${path})`);
    },
  );

  it("decodes escaped spaces and preserves file line/column targets", () => {
    const html = renderSafeMarkdown("[源文件](src/my%20file.ts:12:3)");
    expect(html).toContain('data-file-path="src/my file.ts"');
    expect(html).toContain('data-line="12"');
    expect(html).toContain('data-column="3"');
    expect(html).toContain('title="src/my file.ts:12:3"');
    expect(html).toContain(">源文件</a>");
  });

  it("keeps external link label markup, destination and title visible", () => {
    const source = '[**报告**](https://example.com/a_b?x=1&y=2 "报告标题")';
    const html = renderSafeMarkdown(source);
    expect(html).toBe(
      '<p><a href="https://example.com/a_b?x=1&amp;y=2" title="报告标题">[**报告**](https://example.com/a_b?x=1&amp;y=2 "报告标题")</a></p>',
    );
    expect(renderSafeInlineMarkdown(source)).toBe(html.slice(3, -4));
  });

  it("preserves supported reference-link source and its destination", () => {
    const html = renderSafeMarkdown(
      '[报告][ref]\n\n[ref]: https://example.com/report "原始标题"',
    );
    expect(html).toContain(
      '>[报告][ref] (https://example.com/report "原始标题")</a>',
    );
  });

  it("renders clickable media links with clean formatted labels and path metadata", () => {
    const source = "[**截图**](/tmp/screen.png)";
    const html = renderSafeMarkdown(source);
    expect(html).toContain('class="local-media-link"');
    expect(html).toContain('data-file-path="/tmp/screen.png"');
    expect(html).toContain('title="/tmp/screen.png"');
    expect(html).toContain("><strong>截图</strong><span");
    expect(html).not.toContain("(/tmp/screen.png)");
  });

  it.each([
    '[**链接**](custom:open/report.md "原始标题")',
    "[链接](javascript:alert(1))",
    "[链接](javascript:report.md)",
    "[链接](//example.com/report.md)",
    "[链接](#report)",
    "[链接](docs/report.md#summary)",
    "[链接](unknown-destination)",
    "![图片](custom:image.png)",
    "![图片](/tmp/unknown.bin)",
    "![图片](data:image/png;base64,abc)",
  ])("keeps unsupported markup visible: %s", (markdown) => {
    expect(renderSafeMarkdown(markdown)).toBe(`<p>${markdown}</p>`);
    expect(renderSafeInlineMarkdown(markdown)).toBe(markdown);
  });

  it("escapes HTML inside an unsupported link instead of executing it", () => {
    const html = renderSafeMarkdown(
      '[<img src=x onerror=alert(1)>](custom:report.md "<script>")',
    );
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<a ");
    expect(html).toContain("&lt;img");
    expect(html).toContain("custom:report.md");
  });

  it("preserves the destination of unsupported reference-style links", () => {
    const html = renderSafeMarkdown(
      '[报告][ref]\n\n[ref]: custom:report.md "原始标题"',
    );
    expect(html).toBe('<p>[报告][ref] (custom:report.md "原始标题")</p>');
    expect(html).not.toContain("href=");
  });

  it("keeps relative image destinations available through the file viewer", () => {
    const html = renderSafeMarkdown("![截图](assets/screenshot.png)");
    expect(html).toContain('data-file-path="assets/screenshot.png"');
    expect(html).toContain('title="assets/screenshot.png"');
    expect(html).toContain(">截图</a>");
  });

  it("preserves a caller's scoped image resolver", () => {
    expect(
      renderSafeMarkdown("![截图](assets/screenshot.png)", {
        resolveImageUrl: () => "/api/reports/report-1/image",
      }),
    ).toBe('<p><img src="/api/reports/report-1/image" alt="截图" /></p>');
  });

  it("keeps HTTP links with source and local links with clean labels", () => {
    const html = renderSafeMarkdown(
      "[Run](https://example.com/runs/10577) [报告](/tmp/report.md)",
    );
    expect(html).toContain('href="https://example.com/runs/10577"');
    expect(html).toContain('data-file-path="/tmp/report.md"');
    expect(html).toContain(">[Run](https://example.com/runs/10577)</a>");
    expect(html).toContain('title="/tmp/report.md">报告</a>');
  });

  it("treats local file:// URLs as absolute local file links with clean labels", () => {
    const source =
      "[下载简历.docx](<file:///Users/me/out/崔杰-简历%20v2.docx>)";
    const html = renderSafeMarkdown(source);
    expect(html).toContain('class="local-file-link"');
    expect(html).toContain('data-file-path="/Users/me/out/崔杰-简历 v2.docx"');
    expect(html).toContain('title="/Users/me/out/崔杰-简历 v2.docx"');
    expect(html).toContain(">下载简历.docx</a>");
    expect(html).not.toContain("file:///");

    const pdf = renderSafeMarkdown(
      "[崔杰-中科大-大模型评测.pdf](file:///Users/me/outputs/崔杰-中科大-大模型评测.pdf)",
    );
    expect(pdf).toContain('class="local-file-link"');
    expect(pdf).toContain(
      'data-file-path="/Users/me/outputs/崔杰-中科大-大模型评测.pdf"',
    );
    expect(pdf).toContain(">崔杰-中科大-大模型评测.pdf</a>");

    const media = renderSafeMarkdown("[图](file://localhost/tmp/a.png)");
    expect(media).toContain('class="local-media-link"');
    expect(media).toContain('data-file-path="/tmp/a.png"');
    expect(media).toContain("path=%2Ftmp%2Fa.png");
    expect(media).toContain(">图<span");

    const doc = renderSafeMarkdown("[简历](file:///tmp/cv.docx)", {
      linkStyle: "document",
    });
    expect(doc).toContain('data-file-path="/tmp/cv.docx"');
    expect(doc).toContain(">简历</a>");
  });

  it("parses #L line and line-range anchors on local file links without nesting anchors", () => {
    const fileUrl = renderSafeMarkdown(
      "[`packages/server/src/app.ts`](file:///Users/me/repo/packages/server/src/app.ts#L10-L24)",
    );
    expect(fileUrl).toContain(
      'data-file-path="/Users/me/repo/packages/server/src/app.ts"',
    );
    expect(fileUrl).toContain('data-line="10"');
    expect(fileUrl).toContain('data-line-end="24"');
    expect(fileUrl).toContain(
      'title="/Users/me/repo/packages/server/src/app.ts:10-24"',
    );
    expect(fileUrl).toContain("><code>packages/server/src/app.ts</code></a>");
    expect(fileUrl.match(/<a /g)).toHaveLength(1);

    const relative = renderSafeMarkdown("[配置](src/config.ts#L42)");
    expect(relative).toContain('data-file-path="src/config.ts"');
    expect(relative).toContain('data-line="42"');
    expect(relative).toContain(">配置</a>");

    const dockerfile = renderSafeMarkdown(
      "[Dockerfile](file:///repo/Dockerfile)",
    );
    expect(dockerfile).toContain('data-file-path="/repo/Dockerfile"');
    expect(dockerfile).toContain(">Dockerfile</a>");
  });

  it.each(["[远程](file://server/share/a.docx)", "[目录](file:///tmp/dir)"])(
    "keeps unsupported file URLs inert: %s",
    (markdown) => {
      expect(renderSafeMarkdown(markdown)).toBe(`<p>${markdown}</p>`);
    },
  );
});

describe("document link style (file previews)", () => {
  const document = { linkStyle: "document" as const };

  it("renders standard link labels instead of the original source", () => {
    const html = renderSafeMarkdown(
      '[**Run**](https://example.com/runs/1 "Run 1")',
      document,
    );
    expect(html).toBe(
      '<p><a href="https://example.com/runs/1" title="Run 1"><strong>Run</strong></a></p>',
    );
  });

  it.each(["docs/guide.md", "../README.md", "./sibling.md", "src/index.ts"])(
    "keeps the relative destination %s inert instead of a broken API link",
    (href) => {
      const html = renderSafeMarkdown(`[Guide](${href})`, document);
      expect(html).toBe("<p>Guide</p>");
      expect(html).not.toContain("/api/local-file");
    },
  );

  it("keeps absolute local file and media links clickable with their labels", () => {
    const html = renderSafeMarkdown(
      "[报告](/tmp/report.md) [截图](/tmp/shot.png)",
      document,
    );
    expect(html).toContain('data-file-path="/tmp/report.md"');
    expect(html).toContain('title="/tmp/report.md">报告</a>');
    expect(html).toContain('class="local-media-link"');
    expect(html).toContain(">截图<span");
    expect(html).not.toContain("[报告]");
  });

  it("renders unresolvable relative images as alt text", () => {
    expect(renderSafeMarkdown("![截图](assets/shot.png)", document)).toBe(
      "<p>截图</p>",
    );
  });

  it("applies the document style inside <details> summaries", () => {
    const html = renderSafeMarkdown(
      "<details><summary>[Guide](docs/guide.md)</summary>\n\nBody\n</details>",
      document,
    );
    expect(html).toContain(
      '<summary class="markdown-details__summary">Guide</summary>',
    );
  });

  it("leaves the default transcript style unchanged", () => {
    expect(renderSafeMarkdown("[Guide](docs/guide.md)")).toContain(
      'data-file-path="docs/guide.md"',
    );
  });
});

describe("file paths in prose and inline code (message style)", () => {
  it("links absolute and project-relative paths in prose", () => {
    const html = renderSafeMarkdown(
      "Logs in /tmp/run.log and code in packages/client/src/a.ts:12 near src/utils and and/or",
    );
    expect(html).toContain(
      '<a href="/api/local-file?path=%2Ftmp%2Frun.log" class="local-file-link" data-file-path="/tmp/run.log"',
    );
    expect(html).toContain(
      'data-file-path="packages/client/src/a.ts" data-line="12"',
    );
    expect(html).toContain("near src/utils and and/or");
  });

  it("links inline code that is exactly one path and keeps the code styling", () => {
    const html = renderSafeMarkdown(
      "Open `packages/server/src/app.ts` or `/tmp/pw/c-1.png`, not `README.md` or `npm run build`.",
    );
    expect(html).toContain(
      'data-file-path="packages/server/src/app.ts" title="packages/server/src/app.ts"><code>packages/server/src/app.ts</code></a>',
    );
    expect(html).toContain(
      'class="local-media-link" data-media-type="image" data-file-path="/tmp/pw/c-1.png" title="/tmp/pw/c-1.png"><code>/tmp/pw/c-1.png</code>',
    );
    expect(html).toContain("<code>README.md</code>");
    expect(html).toContain("<code>npm run build</code>");
  });

  it("escapes inline code that is not a path", () => {
    expect(renderSafeMarkdown("`a<b & c`")).toContain(
      "<code>a&lt;b &amp; c</code>",
    );
  });

  it("does not link prose or code paths in document style", () => {
    const html = renderSafeMarkdown("See /tmp/run.log and `src/a/b.ts`", {
      linkStyle: "document",
    });
    expect(html).not.toContain("local-file-link");
  });
});
