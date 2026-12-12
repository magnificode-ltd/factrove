import rehypeHighlight from "rehype-highlight";
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { unified, type Processor } from "unified";
import { HIGHLIGHT_GITHUB_CSS } from "./highlight-github.js";
import { applyMarkdownLinkPolicy, type LinkPolicyNode } from "./link-policy.js";

type MarkdownNode = {
  type: string;
  value?: string;
  children?: MarkdownNode[];
};

export const MARKDOWN_RENDER_TIMEOUT_MS = 5_000;
export const MARKDOWN_RENDER_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
export const MARKDOWN_RENDER_WORKER_MEMORY_MB = 256;

export type MarkdownRenderLimit = "input" | "time" | "memory" | "output" | "busy" | "complex";

export class MarkdownRenderError extends Error {
  readonly limit?: MarkdownRenderLimit;

  constructor(message: string, options?: { limit?: MarkdownRenderLimit; cause?: unknown }) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = "MarkdownRenderError";
    this.limit = options?.limit;
  }
}

const HIGHLIGHT_CLASS = /^(?:language-.+|hljs[\w-]*)$/;

const CLOBBER_PREFIX = "user-content-";

type HastNode = LinkPolicyNode & {
  properties?: Record<string, unknown>;
};

// remark-rehype already prefixes footnote ids. rehype-sanitize adds the same
// prefix again, so strip it once and let sanitize write the final id.
function undoClobberPrefix() {
  return (tree: HastNode) => {
    stripClobberPrefix(tree);
  };
}

function stripClobberPrefix(node: HastNode): void {
  if (node.type === "element" && node.properties) {
    stripPrefixedProperty(node.properties, "id");
    stripPrefixedProperty(node.properties, "name");
  }
  if (node.children) {
    for (const child of node.children) {
      stripClobberPrefix(child);
    }
  }
}

function stripPrefixedProperty(properties: Record<string, unknown>, key: string): void {
  const value = properties[key];
  if (typeof value === "string" && value.startsWith(CLOBBER_PREFIX)) {
    properties[key] = value.slice(CLOBBER_PREFIX.length);
  }
}

function showRawHtmlAsText() {
  return (tree: MarkdownNode) => {
    if (tree.children) {
      replaceHtml(tree.children);
    }
  };
}

function replaceHtml(nodes: MarkdownNode[]): void {
  for (let index = 0; index < nodes.length; index += 1) {
    const child = nodes[index];
    if (!child) {
      continue;
    }
    if (child.type === "html") {
      nodes[index] = { type: "text", value: child.value ?? "" };
      continue;
    }
    if (child.children) {
      replaceHtml(child.children);
    }
  }
}

function markdownSanitizeSchema(): SanitizeSchema {
  return {
    ...defaultSchema,
    attributes: {
      ...defaultSchema.attributes,
      code: [["className", HIGHLIGHT_CLASS]],
      span: [["className", /^hljs[\w-]*$/]],
      pre: [["className", HIGHLIGHT_CLASS]],
    },
    protocols: {
      ...defaultSchema.protocols,
      href: ["http", "https", "mailto"],
      src: ["http", "https", "data"],
    },
  };
}

// Inline reading view. No scripts, remote fonts, or remote images.
const READING_CSS = `
html{background:#fff;color-scheme:light}
body{box-sizing:border-box;max-width:52rem;margin:0 auto;padding:2.5rem 1.5rem 4rem;background:#fff;color:#1f2328;font:16px/1.6 ui-sans-serif,system-ui,sans-serif;overflow-wrap:break-word}
body>:first-child{margin-top:0}
h1,h2,h3,h4,h5,h6{margin:1.5rem 0 .75rem;font-weight:600;line-height:1.25}
h1{font-size:2rem}
h2{font-size:1.5rem}
h3{font-size:1.25rem}
h4{font-size:1rem}
h5{font-size:.875rem}
h6{font-size:.875rem;color:#59636e}
h1,h2{padding-bottom:.3rem;border-bottom:1px solid #d0d7de}
h2.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
p,ul,ol,blockquote,pre,table{margin:0 0 1rem}
ul,ol{padding-left:2em}
li+li{margin-top:.25em}
a{color:#0969da;text-decoration:underline;text-underline-offset:.15em}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.875em}
:not(pre)>code{padding:.2em .4em;background:#eff1f3;border-radius:6px}
pre{overflow:auto;background:#f6f8fa;border-radius:6px}
pre code{font-size:.875rem;line-height:1.45}
pre code.hljs{background:transparent}
hr{height:1px;margin:1.75rem 0;background:#d0d7de;border:0}
blockquote{margin-left:0;padding:0 1em;color:#59636e;border-left:.25em solid #d0d7de}
table{display:block;max-width:100%;overflow-x:auto;border-collapse:collapse}
td,th{border:1px solid #d0d7de;padding:.35rem .75rem;vertical-align:top}
th{background:#f6f8fa;font-weight:600}
img{max-width:100%;height:auto}
li.task-list-item{list-style:none}
li.task-list-item>input[type=checkbox]{margin:0 .45em .15em -1.35em;vertical-align:middle}
.footnotes{margin-top:2rem;padding-top:1rem;border-top:1px solid #d0d7de;font-size:.875rem;color:#59636e}
.footnotes ol{padding-left:1.25rem}
sup{font-size:.75em;line-height:0;position:relative;vertical-align:baseline;top:-.5em}
a[data-footnote-ref],a.data-footnote-backref{text-decoration:none}
@media (max-width:40rem){body{padding:1.25rem 1rem 2.5rem}}
`.trim();

function documentShell(body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>Markdown</title>
<style>
${HIGHLIGHT_GITHUB_CSS}
${READING_CSS}
</style>
</head>
<body>
${body}
</body>
</html>
`;
}

// Raw HTML in the source is kept as text. rehype-sanitize runs after highlighting.
export async function renderMarkdownToHtml(markdown: string, maxOutputBytes: number): Promise<string> {
  let body: string;
  try {
    const file = await (unified as unknown as () => Processor)()
      .use(remarkParse)
      .use(remarkGfm)
      .use(showRawHtmlAsText)
      .use(remarkRehype, { allowDangerousHtml: false })
      .use(rehypeHighlight)
      .use(undoClobberPrefix)
      .use(rehypeSanitize, markdownSanitizeSchema())
      .use(() => (tree: HastNode) => {
        applyMarkdownLinkPolicy(tree);
      })
      .use(rehypeStringify)
      .process(markdown);
    body = String(file);
  } catch (error) {
    if (error instanceof MarkdownRenderError) {
      throw error;
    }
    throw new MarkdownRenderError("Markdown is too complex to render.", { limit: "complex", cause: error });
  }
  const html = documentShell(body);
  if (Buffer.byteLength(html) > maxOutputBytes) {
    throw new MarkdownRenderError("Rendered HTML exceeds the size limit.", { limit: "output" });
  }
  return html;
}
