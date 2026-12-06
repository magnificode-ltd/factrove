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

// Each anchor is rewritten. <base target="_blank"> is not enough: an author target
// overrides it, a javascript: URL would still run, and a fragment would open a new
// tab whose URL is the content address. base-uri 'none' already blocks a base href.
// The guard script applies the same rules on click, because an author script can
// change attributes after this rewrite. It cannot run in rendered Markdown.
export function rewriteStoredHtmlForViewer(html: string): string {
  const document = parse(html);
  walk(document);
  stripReferrerMetas(document);
  insertViewerHead(document);
  return serialize(document);
}

function walk(parent: ParentNode): void {
  for (const child of parent.childNodes) {
    if (!isElement(child)) {
      continue;
    }
    if (child.tagName === "base") {
      child.attrs = child.attrs.filter((attribute) => attribute.name !== "target");
    } else if (LINK_TAGS.has(child.tagName)) {
      rewriteLink(child);
    }
    if (isTemplate(child)) {
      walk(child.content);
    }
    walk(child);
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

function stripReferrerMetas(parent: ParentNode): void {
  for (let index = parent.childNodes.length - 1; index >= 0; index -= 1) {
    const child = parent.childNodes[index];
    if (!child || !isElement(child)) {
      continue;
    }
    if (isReferrerMeta(child)) {
      parent.childNodes.splice(index, 1);
      continue;
    }
    if (isTemplate(child)) {
      stripReferrerMetas(child.content);
    }
    stripReferrerMetas(child);
  }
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
