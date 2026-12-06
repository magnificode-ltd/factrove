// Shared by rendered Markdown and the viewer copy of stored HTML.
// http, https, and mailto leave the frame. A fragment scrolls inside it.
// Every other URL is inert so it cannot navigate or run.

const LINK_BASE = "https://factrove.invalid/viewer.html";
const EXTERNAL_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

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
  if (!EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return "inert";
  }
  // Protocol-relative URLs resolve to http(s). A path, query, or bare word does not,
  // even though the URL parser joins it to the base.
  if (value.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(value)) {
    return "external";
  }
  return "inert";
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
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "mailto:") return "inert";
    if (value.slice(0, 2) === "//" || /^[a-z][a-z0-9+.-]*:/i.test(value)) return "external";
    return "inert";
  }
  function findLink(event) {
    var node = event.target;
    if (!node) return null;
    if (node.nodeType === 3) node = node.parentElement;
    if (!node || !node.closest) return null;
    return node.closest("a, area");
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
    if (!link || !link.hasAttribute("href")) return;
    var href = link.getAttribute("href");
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
    link.removeAttribute("href");
  }
  function onAux(event) {
    var link = findLink(event);
    if (!link || !link.hasAttribute("href")) return;
    var result = kind(link.getAttribute("href"));
    if (result === "external") {
      lockExternal(link);
      return;
    }
    event.preventDefault();
  }
  window.addEventListener("click", onClick, true);
  window.addEventListener("auxclick", onAux, true);
  var nativeOpen = window.open;
  function safeOpen(url) {
    if (kind(url) !== "external") return null;
    return nativeOpen.call(window, String(url), "_blank", "noopener,noreferrer");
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
