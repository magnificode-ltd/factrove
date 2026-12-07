// Shared by rendered Markdown and the viewer copy of stored HTML.
// http, https, and mailto leave the frame. A fragment scrolls inside it.
// Every other URL is inert so it cannot navigate or run.

const LINK_BASE = "https://factrove.invalid/viewer.html";
const OTHER_LINK_BASE = "http://factrove-other.invalid/other";

export type ArtifactLinkKind = "external" | "fragment" | "inert";

export type LinkPolicyNode = {
  type: string;
  tagName?: string;
  properties?: Record<string, unknown>;
  children?: LinkPolicyNode[];
};

export function classifyArtifactLink(href: string): ArtifactLinkKind {
  const value = preprocessLink(href);
  if (value.length === 0) {
    return "inert";
  }
  let parsed: URL;
  try {
    parsed = new URL(value, LINK_BASE);
  } catch {
    return "inert";
  }
  if (value.startsWith("#")) {
    return "fragment";
  }
  if (parsed.protocol === "mailto:") {
    // "mailto:" with no address is scheme-only. Anything else that merely
    // parses as mailto was not an absolute mailto URL.
    if (!/^mailto:/i.test(value) || parsed.pathname.length === 0) {
      return "inert";
    }
    return "external";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return "inert";
  }
  // An absolute http(s) URL names its own host. A scheme-only value such as
  // "https:", or "https:example.com" when the document is already https, is
  // resolved against the content URL and would carry the access grant or ticket.
  if (!hasOwnHttpHost(value, parsed)) {
    return "inert";
  }
  return "external";
}

function hasOwnHttpHost(value: string, parsed: URL): boolean {
  if (parsed.host.length === 0) {
    return false;
  }
  let other: URL;
  try {
    other = new URL(value, OTHER_LINK_BASE);
  } catch {
    return false;
  }
  return other.host === parsed.host;
}

export function applyMarkdownLinkPolicy(tree: LinkPolicyNode): void {
  if (tree.type === "element" && (tree.tagName === "a" || tree.tagName === "area")) {
    rewriteMarkdownLink(tree);
  }
  if (tree.children) {
    for (const child of tree.children) {
      applyMarkdownLinkPolicy(child);
    }
  }
}

// Runs in the framed HTML document, ahead of author scripts.
// A click handler that only rewrote the initial markup could be undone before the default action.
// Keep the classification in step with classifyArtifactLink.
export const ARTIFACT_LINK_GUARD_SCRIPT = String.raw`(function () {
  var BASE = "https://factrove.invalid/viewer.html";
  function preprocess(value) {
    return String(value).replace(/[\u0009\u000A\u000D]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  }
  var OTHER = "http://factrove-other.invalid/other";
  function kind(href) {
    var value = preprocess(href);
    if (!value) return "inert";
    var parsed;
    try {
      parsed = new URL(value, BASE);
    } catch (error) {
      return "inert";
    }
    if (value.charAt(0) === "#") return "fragment";
    if (parsed.protocol === "mailto:") {
      if (!/^mailto:/i.test(value) || !parsed.pathname) return "inert";
      return "external";
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "inert";
    if (!parsed.host) return "inert";
    var other;
    try {
      other = new URL(value, OTHER);
    } catch (error) {
      return "inert";
    }
    if (other.host !== parsed.host) return "inert";
    return "external";
  }
  function findLink(event) {
    var node = event.target;
    if (!node) return null;
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || !node.closest) return null;
    return node.closest("a, area");
  }
  function linkHref(link) {
    if (!link || !link.getAttribute) return null;
    if (link.hasAttribute("href")) return link.getAttribute("href");
    if (link.hasAttribute("xlink:href")) return link.getAttribute("xlink:href");
    if (link.getAttributeNS) return link.getAttributeNS("http://www.w3.org/1999/xlink", "href");
    return null;
  }
  function dropHref(link) {
    link.removeAttribute("href");
    link.removeAttribute("xlink:href");
    if (link.removeAttributeNS) link.removeAttributeNS("http://www.w3.org/1999/xlink", "href");
  }
  function lockExternal(link) {
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener noreferrer");
    link.setAttribute("referrerpolicy", "no-referrer");
  }
  function scrollFragment(hash) {
    var id = hash.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch (error) {
      id = hash.slice(1);
    }
    location.hash = hash;
    if (!id) {
      window.scrollTo(0, 0);
      return;
    }
    var anchor = document.getElementById(id) || document.getElementsByName(id)[0];
    if (anchor && anchor.scrollIntoView) anchor.scrollIntoView();
  }
  function onClick(event) {
    var link = findLink(event);
    var href = linkHref(link);
    if (href == null) return;
    var result = kind(href);
    if (result === "fragment") {
      event.preventDefault();
      scrollFragment(href);
      return;
    }
    event.preventDefault();
    if (result === "external") {
      lockExternal(link);
      window.open(href, "_blank", "noopener,noreferrer");
      return;
    }
    dropHref(link);
  }
  function onAux(event) {
    var link = findLink(event);
    var href = linkHref(link);
    if (href == null) return;
    var result = kind(href);
    event.preventDefault();
    if (result === "external") {
      lockExternal(link);
      window.open(href, "_blank", "noopener,noreferrer");
      return;
    }
    if (result !== "fragment") dropHref(link);
  }
  function onContext(event) {
    var link = findLink(event);
    var href = linkHref(link);
    if (href == null) return;
    var result = kind(href);
    if (result === "external") {
      lockExternal(link);
      return;
    }
    event.preventDefault();
    if (result !== "fragment") dropHref(link);
  }
  window.addEventListener("click", onClick, true);
  window.addEventListener("auxclick", onAux, true);
  window.addEventListener("contextmenu", onContext, true);
  var nativeOpen = window.open;
  function safeOpen(url) {
    var value = String(url);
    if (kind(value) !== "external") return null;
    return nativeOpen.call(window, value, "_blank", "noopener,noreferrer");
  }
  try {
    Object.defineProperty(window, "open", { configurable: false, writable: false, value: safeOpen });
  } catch (error) {
    window.open = safeOpen;
  }
})();`;

function rewriteMarkdownLink(node: LinkPolicyNode): void {
  const properties = node.properties ?? {};
  const href = hrefProperty(properties.href);
  if (href === undefined) {
    return;
  }
  const kind = classifyArtifactLink(href);
  if (kind === "external") {
    node.properties = {
      ...properties,
      target: "_blank",
      rel: "noopener noreferrer",
      referrerPolicy: "no-referrer",
    };
    return;
  }
  if (kind === "fragment") {
    node.properties = { ...properties, target: "_self" };
    return;
  }
  const next = { ...properties };
  delete next.href;
  delete next.target;
  node.properties = next;
}

function hrefProperty(value: unknown): string | undefined {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const first = value.find((item) => typeof item === "string");
    return typeof first === "string" ? first : undefined;
  }
  return undefined;
}

function preprocessLink(value: string): string {
  return value.replace(/[\u0009\u000A\u000D]/g, "").replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
}
