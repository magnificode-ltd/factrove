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
  insertGuard(document);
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

function rewriteLink(element: ElementNode): void {
  const href = element.attrs.find((attribute) => attribute.name === "href" || attribute.name.endsWith(":href"));
  if (!href) {
    return;
  }
  const kind = classifyArtifactLink(href.value);
  if (kind === "external") {
    setAttribute(element, "target", "_blank");
    setAttribute(element, "rel", "noopener noreferrer");
    setAttribute(element, "referrerpolicy", "no-referrer");
    return;
  }
  if (kind === "fragment") {
    setAttribute(element, "target", "_self");
    return;
  }
  element.attrs = element.attrs.filter((attribute) => attribute !== href && attribute.name !== "target");
}

function setAttribute(element: ElementNode, name: string, value: string): void {
  const existing = element.attrs.find((attribute) => attribute.name === name);
  if (existing) {
    existing.value = value;
    return;
  }
  element.attrs.push({ name, value });
}

function insertGuard(document: DocumentNode): void {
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
  head.childNodes.unshift(script);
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
