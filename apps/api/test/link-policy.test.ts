import { parse, type DefaultTreeAdapterMap } from "parse5";
import { describe, expect, it } from "vitest";
import { rewriteStoredHtmlForViewer } from "../src/rendering/frame-html.js";
import { ARTIFACT_LINK_GUARD_SCRIPT, classifyArtifactLink } from "../src/rendering/link-policy.js";
import { renderMarkdownToHtml } from "../src/rendering/markdown-document.js";

type ParentNode = DefaultTreeAdapterMap["parentNode"];
type ElementNode = DefaultTreeAdapterMap["element"];

describe("classifyArtifactLink", () => {
  it("allows http, https, mailto, and protocol-relative URLs", () => {
    expect(classifyArtifactLink("https://example.com/docs")).toBe("external");
    expect(classifyArtifactLink("HTTP://example.com")).toBe("external");
    expect(classifyArtifactLink("mailto:person@example.com")).toBe("external");
    expect(classifyArtifactLink("//github.com/factrove/factrove")).toBe("external");
    expect(classifyArtifactLink("  https://example.com")).toBe("external");
    expect(classifyArtifactLink("https:")).toBe("inert");
    expect(classifyArtifactLink("http:")).toBe("inert");
    expect(classifyArtifactLink("https:example.com")).toBe("inert");
    expect(classifyArtifactLink("https:/example.com")).toBe("inert");
    expect(classifyArtifactLink("mailto:")).toBe("inert");
  });

  it("keeps fragment URLs and rejects every other scheme", () => {
    expect(classifyArtifactLink("#heading")).toBe("fragment");
    expect(classifyArtifactLink("#")).toBe("fragment");
    expect(classifyArtifactLink("  #heading")).toBe("fragment");
    expect(classifyArtifactLink("javascript:alert(1)")).toBe("inert");
    expect(classifyArtifactLink("JAVASCRIPT:alert(1)")).toBe("inert");
    expect(classifyArtifactLink("java\nscript:alert(1)")).toBe("inert");
    expect(classifyArtifactLink(" java\tscript:alert(1)")).toBe("inert");
    expect(classifyArtifactLink("data:text/html,hi")).toBe("inert");
    expect(classifyArtifactLink("vbscript:msg")).toBe("inert");
    expect(classifyArtifactLink("file:///tmp/x")).toBe("inert");
    expect(classifyArtifactLink("blob:https://example.com/uuid")).toBe("inert");
    expect(classifyArtifactLink("/local")).toBe("inert");
    expect(classifyArtifactLink("./other.md")).toBe("inert");
    expect(classifyArtifactLink("?q=1")).toBe("inert");
    expect(classifyArtifactLink("")).toBe("inert");
  });
});

describe("rendered markdown links", () => {
  it("opens external links in a new tab, drops unsafe URLs, and keeps fragments", async () => {
    const html = await renderMarkdownToHtml(
      [
        "[Docs](https://example.com/docs)",
        "",
        "[Mail](mailto:person@example.com)",
        "",
        "[Bad](javascript:alert(1))",
        "",
        "[File](file:///tmp/x)",
        "",
        "[Data](data:text/html,hi)",
        "",
        "[Local](./other.md)",
        "",
        "[Jump](#heading)",
        "",
        "See the note.[^1]",
        "",
        "[^1]: The footnote.",
      ].join("\n"),
      1024 * 1024,
    );
    const links = linkRecords(html);
    expect(links.find((link) => link.href === "https://example.com/docs")).toMatchObject({
      target: "_blank",
      rel: "noopener noreferrer",
      referrerpolicy: "no-referrer",
    });
    expect(links.find((link) => link.href === "mailto:person@example.com")).toMatchObject({
      target: "_blank",
      rel: "noopener noreferrer",
    });
    expect(links.find((link) => link.href === "#heading")).toMatchObject({ target: "_self" });
    expect(links.find((link) => link.href === "#user-content-fn-1")).toMatchObject({ target: "_self" });
    expect(links.some((link) => link.href?.startsWith("javascript:"))).toBe(false);
    expect(links.some((link) => link.href?.startsWith("file:"))).toBe(false);
    expect(links.some((link) => link.href?.startsWith("data:"))).toBe(false);
    expect(links.some((link) => link.href === "./other.md")).toBe(false);
    expect(html).not.toContain("javascript:");
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).not.toContain("<script");
    expect(html).toContain("Bad");
    expect(html).toContain("Local");
  });
});

describe("stored HTML viewer rewrite", () => {
  it("opens external links in a new tab and leaves fragments in the document", () => {
    const html = rewriteStoredHtmlForViewer([
      "<!DOCTYPE html><html><head><title>Notes</title></head><body>",
      "<base target=\"_blank\">",
      "<a href=\"https://example.com/docs\" target=\"_self\" rel=\"opener\">Docs</a>",
      "<a href=\"mailto:person@example.com\">Mail</a>",
      "<a href=\"javascript:alert(1)\">Bad</a>",
      "<a href=\"JAVASCRIPT:alert(1)\">Bad</a>",
      "<a href=\"java&#10;script:alert(1)\">Bad</a>",
      "<a href=\"data:text/html,hi\">Data</a>",
      "<a href=\"vbscript:msg\">Vb</a>",
      "<a href=\"file:///tmp/x\">File</a>",
      "<a href=\"/local\">Local</a>",
      "<a href=\"#heading\" target=\"_blank\">Jump</a>",
      "<a href=\"https:\">Scheme</a>",
      "<a href=\"https:example.com\">Scheme path</a>",
      "<meta name=\"referrer\" content=\"unsafe-url\">",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" xmlns:xlink=\"http://www.w3.org/1999/xlink\"><a xlink:href=\"https://example.com/svg\">SVG</a></svg>",
      "<h2 id=\"heading\">Heading</h2>",
      "<template><a href=\"javascript:alert(2)\">Hidden</a></template>",
      "<script>window.__marker = \"a < b && c\";</script>",
      "</body></html>",
    ].join(""));
    const links = linkRecords(html);
    expect(links.find((link) => link.href === "https://example.com/docs")).toMatchObject({
      target: "_blank",
      rel: "noopener noreferrer",
      referrerpolicy: "no-referrer",
    });
    expect(links.find((link) => link.href === "mailto:person@example.com")).toMatchObject({
      target: "_blank",
      rel: "noopener noreferrer",
      referrerpolicy: "no-referrer",
    });
    expect(links.find((link) => link.href === "#heading")).toMatchObject({ target: "_self" });
    expect(links.some((link) => /^(javascript:|data:|vbscript:|file:)/i.test(link.href ?? ""))).toBe(false);
    expect(links.some((link) => link.href === "/local")).toBe(false);
    expect(links.find((link) => link["xlink:href"] === "https://example.com/svg")).toMatchObject({
      target: "_blank",
      rel: "noopener noreferrer",
      referrerpolicy: "no-referrer",
    });
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain('href="https:"');
    expect(html).not.toContain("https:example.com");
    expect(html).not.toContain("unsafe-url");
    expect(html.match(/<meta name="referrer"/g)).toEqual(['<meta name="referrer"']);
    expect(html).not.toContain('rel="opener"');
    expect(html).not.toMatch(/<base[^>]*\starget=/i);
    expect(html).toContain("window.__marker = \"a < b && c\";");
    const scripts = scriptTexts(html);
    expect(scripts[0]).toBe(ARTIFACT_LINK_GUARD_SCRIPT);
    expect(scripts).toContain("window.__marker = \"a < b && c\";");
  });
});

function linkRecords(html: string): Array<Record<string, string>> {
  const found: Array<Record<string, string>> = [];
  const visit = (parent: ParentNode): void => {
    for (const child of parent.childNodes) {
      if (!isElement(child)) {
        continue;
      }
      if ((child.tagName === "a" || child.tagName === "area") && child.attrs.length > 0) {
        const record: Record<string, string> = {};
        for (const attribute of child.attrs) {
          const key = attribute.prefix ? `${attribute.prefix}:${attribute.name}` : attribute.name;
          record[key] = attribute.value;
        }
        if (record.href || record.target) {
          found.push(record);
        }
      }
      if (child.tagName === "template" && "content" in child) {
        visit(child.content as ParentNode);
      }
      visit(child);
    }
  };
  visit(parse(html));
  return found;
}

function scriptTexts(html: string): string[] {
  const found: string[] = [];
  const visit = (parent: ParentNode): void => {
    for (const child of parent.childNodes) {
      if (!isElement(child)) {
        continue;
      }
      if (child.tagName === "script") {
        found.push(child.childNodes.map((node) => (node.nodeName === "#text" ? node.value : "")).join(""));
      }
      visit(child);
    }
  };
  visit(parse(html));
  return found;
}

function isElement(node: { nodeName: string }): node is ElementNode {
  return node.nodeName !== "#text"
    && node.nodeName !== "#comment"
    && node.nodeName !== "#documentType"
    && node.nodeName !== "#document"
    && node.nodeName !== "#document-fragment";
}
