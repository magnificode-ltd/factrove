import { parse, serialize, type DefaultTreeAdapterMap } from "parse5";
import { ARTIFACT_LINK_GUARD_SCRIPT, classifyArtifactLink } from "./link-policy.js";

type DocumentNode = DefaultTreeAdapterMap["document"];
type ParentNode = DefaultTreeAdapterMap["parentNode"];
type ElementNode = DefaultTreeAdapterMap["element"];
type TemplateNode = DefaultTreeAdapterMap["template"];
type ChildNode = DefaultTreeAdapterMap["childNode"];
type TextNode = DefaultTreeAdapterMap["textNode"];

const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
const LINK_TAGS = new Set(["a", "area"]);
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);
const RAW_TEXT_ELEMENTS = new Set([
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
]);

// The scanner stops at this nesting depth, before parse5 builds a tree.
// The tree walk allows a few levels more for the html, head, and body parse5 inserts.
export const HTML_VIEWER_MAX_DEPTH = 100;
export const HTML_VIEWER_MAX_ELEMENTS = 100_000;
const HTML_VIEWER_TREE_DEPTH = HTML_VIEWER_MAX_DEPTH + 32;

export type HtmlViewerRewriteLimit = "depth" | "elements" | "time" | "memory" | "busy" | "complex";

export class HtmlViewerRewriteError extends Error {
  readonly limit: HtmlViewerRewriteLimit;

  constructor(message: string, options: { limit: HtmlViewerRewriteLimit; cause?: unknown }) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "HtmlViewerRewriteError";
    this.limit = options.limit;
  }
}

// Each anchor is rewritten. <base target="_blank"> is not enough: an author target
// overrides it, a javascript: URL would still run, and a fragment would open a new
// tab whose URL is the content address. base-uri 'none' already blocks a base href.
// The guard script applies the same rules on click, because an author script can
// change attributes after this rewrite. It cannot run in rendered Markdown.
// Callers on the API thread use rewriteStoredHtmlForViewerOffThread. This function
// rejects deep or huge documents before parse5, which otherwise walks them recursively.
export function rewriteStoredHtmlForViewer(html: string): string {
  assertViewerHtmlBounds(html);
  let document: DocumentNode;
  try {
    document = parse(html);
  } catch (error) {
    throw viewerParseError(error);
  }
  try {
    walk(document);
  } catch (error) {
    if (error instanceof HtmlViewerRewriteError) {
      throw error;
    }
    throw viewerParseError(error);
  }
  insertViewerHead(document);
  return serialize(document);
}

function viewerParseError(error: unknown): unknown {
  if (error instanceof RangeError) {
    return new HtmlViewerRewriteError("HTML is too complex to prepare for the viewer.", {
      limit: "complex",
      cause: error,
    });
  }
  return error;
}

// One forward pass. It does not build a tree and it stops at the first limit,
// so a deeply nested document never reaches parse5.
function assertViewerHtmlBounds(html: string): void {
  let depth = 0;
  let elements = 0;
  let foreign = 0;
  let index = 0;
  while (index < html.length) {
    const start = html.indexOf("<", index);
    if (start < 0) {
      return;
    }
    const tag = readTag(html, start);
    if (!tag) {
      index = start + 1;
      continue;
    }
    index = tag.end;
    if (tag.kind === "skip") {
      continue;
    }
    if (tag.endTag) {
      if (foreign > 0 && (tag.name === "svg" || tag.name === "math")) {
        foreign -= 1;
      }
      depth = Math.max(0, depth - 1);
      continue;
    }
    elements += 1;
    if (elements > HTML_VIEWER_MAX_ELEMENTS) {
      throw new HtmlViewerRewriteError("HTML has too many elements to prepare for the viewer.", { limit: "elements" });
    }
    const inForeign = foreign > 0;
    const closesItself = tag.selfClosing && (inForeign || tag.name === "svg" || tag.name === "math");
    if (VOID_ELEMENTS.has(tag.name) || closesItself) {
      continue;
    }
    depth += 1;
    if (depth > HTML_VIEWER_MAX_DEPTH) {
      throw new HtmlViewerRewriteError("HTML is nested too deeply to prepare for the viewer.", { limit: "depth" });
    }
    if (!inForeign && (tag.name === "svg" || tag.name === "math")) {
      foreign += 1;
    }
    if (!inForeign && RAW_TEXT_ELEMENTS.has(tag.name)) {
      const endTagAt = findEndTag(html, tag.name, index);
      index = endTagAt < 0 ? html.length : endTagAt;
    }
  }
}

type ReadTag =
  | { kind: "skip"; end: number }
  | { kind: "tag"; end: number; name: string; endTag: boolean; selfClosing: boolean };

function readTag(html: string, start: number): ReadTag | null {
  let index = start + 1;
  if (index >= html.length) {
    return null;
  }
  if (html.startsWith("!--", index)) {
    const end = html.indexOf("-->", index + 3);
    return { kind: "skip", end: end < 0 ? html.length : end + 3 };
  }
  const first = html.charCodeAt(index);
  if (first === 33 || first === 63) {
    const end = html.indexOf(">", index);
    return { kind: "skip", end: end < 0 ? html.length : end + 1 };
  }
  let endTag = false;
  if (first === 47) {
    endTag = true;
    index += 1;
  }
  const nameStart = index;
  while (index < html.length && isNameChar(html.charCodeAt(index))) {
    index += 1;
  }
  if (index === nameStart) {
    return null;
  }
  const name = html.slice(nameStart, index).toLowerCase();
  let quote = 0;
  let selfClosing = false;
  while (index < html.length) {
    const code = html.charCodeAt(index);
    if (quote !== 0) {
      if (code === quote) {
        quote = 0;
      }
      index += 1;
      continue;
    }
    if (code === 34 || code === 39) {
      quote = code;
      index += 1;
      continue;
    }
    if (code === 47) {
      selfClosing = true;
      index += 1;
      continue;
    }
    if (isWhitespace(code)) {
      index += 1;
      continue;
    }
    if (code === 62) {
      return { kind: "tag", end: index + 1, name, endTag, selfClosing };
    }
    selfClosing = false;
    index += 1;
  }
  return { kind: "skip", end: html.length };
}

function findEndTag(html: string, name: string, from: number): number {
  const target = `</${name}`;
  for (let index = from; index < html.length; index += 1) {
    if (html.charCodeAt(index) !== 60) {
      continue;
    }
    if (html.slice(index, index + target.length).toLowerCase() !== target) {
      continue;
    }
    const after = html.charCodeAt(index + target.length);
    if (Number.isNaN(after) || isWhitespace(after) || after === 62 || after === 47) {
      return index;
    }
  }
  return -1;
}

function isNameChar(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45 || code === 58;
}

function isWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

type WalkFrame = { parent: ParentNode; index: number; depth: number };

function walk(root: ParentNode): void {
  const stack: WalkFrame[] = [{ parent: root, index: 0, depth: 0 }];
  const referrerMetas: Array<{ parent: ParentNode; node: ChildNode }> = [];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1];
    if (!frame) {
      return;
    }
    const child = frame.parent.childNodes[frame.index];
    if (!child) {
      stack.pop();
      continue;
    }
    frame.index += 1;
    if (!isElement(child)) {
      continue;
    }
    const depth = frame.depth + 1;
    if (depth > HTML_VIEWER_TREE_DEPTH) {
      throw new HtmlViewerRewriteError("HTML is nested too deeply to prepare for the viewer.", { limit: "depth" });
    }
    if (child.tagName === "base") {
      child.attrs = child.attrs.filter((attribute) => attribute.name !== "target");
    } else if (LINK_TAGS.has(child.tagName)) {
      rewriteLink(child);
    }
    if (isReferrerMeta(child)) {
      referrerMetas.push({ parent: frame.parent, node: child });
    }
    if (isTemplate(child)) {
      stack.push({ parent: child.content, index: 0, depth });
    }
    stack.push({ parent: child, index: 0, depth });
  }
  for (let index = referrerMetas.length - 1; index >= 0; index -= 1) {
    const meta = referrerMetas[index];
    if (!meta) {
      continue;
    }
    const at = meta.parent.childNodes.indexOf(meta.node);
    if (at >= 0) {
      meta.parent.childNodes.splice(at, 1);
    }
  }
}

function isHrefAttribute(attribute: ElementNode["attrs"][number]): boolean {
  return attribute.name === "href" || attribute.name.endsWith(":href");
}

function rewriteLink(element: ElementNode): void {
  const hrefs = element.attrs.filter(isHrefAttribute);
  if (hrefs.length === 0) {
    return;
  }
  const dropped = new Set<ElementNode["attrs"][number]>();
  for (const href of hrefs) {
    if (classifyArtifactLink(href.value) === "inert") {
      dropped.add(href);
    }
  }
  if (dropped.size > 0) {
    element.attrs = element.attrs.filter((attribute) => !dropped.has(attribute));
  }
  const remaining = element.attrs.filter(isHrefAttribute);
  // The un-namespaced href is the one the browser follows. xlink:href is the fallback.
  const primary = remaining.find((attribute) => !attribute.prefix && !attribute.namespace) ?? remaining[0];
  if (!primary) {
    element.attrs = element.attrs.filter((attribute) => attribute.name !== "target");
    return;
  }
  const kind = classifyArtifactLink(primary.value);
  if (kind === "external") {
    setAttribute(element, "target", "_blank");
    setAttribute(element, "rel", "noopener noreferrer");
    setAttribute(element, "referrerpolicy", "no-referrer");
    return;
  }
  if (kind === "fragment") {
    setAttribute(element, "target", "_self");
  }
}

function setAttribute(element: ElementNode, name: string, value: string): void {
  const existing = element.attrs.find((attribute) => attribute.name === name);
  if (existing) {
    existing.value = value;
    return;
  }
  element.attrs.push({ name, value });
}

function isReferrerMeta(element: ElementNode): boolean {
  if (element.tagName !== "meta") {
    return false;
  }
  return element.attrs.some((attribute) => attribute.name === "name" && attribute.value.toLowerCase() === "referrer");
}

// The referrer meta is first so it applies before the guard and before author scripts.
// The viewer response also sends Referrer-Policy: no-referrer.
function insertViewerHead(document: DocumentNode): void {
  const html = findChild(document, "html") ?? document;
  const head = findChild(html, "head");
  if (!head || !isElement(head)) {
    return;
  }
  const text: TextNode = {
    nodeName: "#text",
    value: ARTIFACT_LINK_GUARD_SCRIPT,
    parentNode: null,
  };
  const script: ElementNode = {
    nodeName: "script",
    tagName: "script",
    attrs: [],
    namespaceURI: head.namespaceURI,
    childNodes: [text],
    parentNode: head,
  };
  text.parentNode = script;
  const meta: ElementNode = {
    nodeName: "meta",
    tagName: "meta",
    attrs: [
      { name: "name", value: "referrer" },
      { name: "content", value: "no-referrer" },
    ],
    namespaceURI: head.namespaceURI,
    childNodes: [],
    parentNode: head,
  };
  head.childNodes.unshift(script);
  head.childNodes.unshift(meta);
}

function findChild(parent: ParentNode, tagName: string): ElementNode | undefined {
  for (const child of parent.childNodes) {
    if (isElement(child) && child.tagName === tagName && child.namespaceURI === HTML_NAMESPACE) {
      return child;
    }
  }
  return undefined;
}

function isElement(node: ChildNode | ParentNode): node is ElementNode {
  return node.nodeName !== "#text"
    && node.nodeName !== "#comment"
    && node.nodeName !== "#documentType"
    && node.nodeName !== "#document"
    && node.nodeName !== "#document-fragment";
}

function isTemplate(node: ElementNode): node is TemplateNode {
  return node.tagName === "template" && "content" in node;
}
