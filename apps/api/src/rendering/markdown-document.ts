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

function documentShell(body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>Markdown</title>
<style>
${HIGHLIGHT_GITHUB_CSS}
body{margin:1.25rem;font:16px/1.5 ui-sans-serif,system-ui,sans-serif;color:#1f2328}
pre{overflow:auto}
table{border-collapse:collapse}
td,th{border:1px solid #d0d7de;padding:.3rem .6rem;vertical-align:top}
blockquote{margin-left:0;padding-left:.8rem;border-left:3px solid #d0d7de}
img{max-width:100%}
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
