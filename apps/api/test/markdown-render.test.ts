import { describe, expect, it } from "vitest";
import { MarkdownRenderError, renderMarkdownToHtml } from "../src/rendering/markdown-document.js";
import { runWorkerWithDeadline, typescriptWorkerLaunch } from "../src/rendering/render-markdown.js";

const hostile = [
  "# Hello",
  "",
  "<script>alert(1)</script>",
  "",
  "[bad](javascript:alert(1))",
  "",
  "![x](https://evil.example/a.png)",
  "",
  "<img src=x onerror=alert(1)>",
  "",
  "[ok](https://example.com)",
  "",
  "```mermaid",
  "graph TD; A-->B;",
  "```",
  "",
  "- [x] done",
  "",
  "~~gone~~",
].join("\n");

describe("stored markdown rendering", () => {
  it("drops raw HTML, unsafe links, and event handlers, and keeps GFM as text or markup", async () => {
    const html = await renderMarkdownToHtml(hostile, 1024 * 1024);
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("&#x3C;script");
    expect(html).not.toContain("javascript:");
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("https://evil.example/a.png");
    expect(html).toContain("graph TD");
    expect(html).toContain("<pre");
    expect(html).toContain("checked");
    expect(html).toContain("<del>gone</del>");
    expect(html).toContain("hljs");
    expect(html).toContain("contains-task-list");
    expect(html).toContain("task-list-item");
    const style = html.slice(html.indexOf("<style>"), html.indexOf("</style>"));
    expect(style).toContain("max-width:52rem");
    expect(style).toContain("li.task-list-item");
    expect(style).toContain(".footnotes");
    expect(style).not.toMatch(/url\s*\(/);
    expect(style).not.toContain("@import");
    expect(html).not.toMatch(/<script/i);
  });

  it("keeps footnote links on the ids sanitize emits", async () => {
    const html = await renderMarkdownToHtml("See the note.[^1]\n\n[^1]: The footnote.\n", 1024 * 1024);
    expect(html).toContain('href="#user-content-fn-1"');
    expect(html).toContain('id="user-content-fn-1"');
    expect(html).toContain('href="#user-content-fnref-1"');
    expect(html).toContain('id="user-content-fnref-1"');
    expect(html).not.toContain("user-content-user-content-");
    expect(html).toContain('class="footnotes"');
    expect(html).toContain("sr-only");
  });

  it("rejects rendered HTML over the output cap", async () => {
    await expect(renderMarkdownToHtml("# Hi", 1024)).rejects.toMatchObject({
      limit: "output",
      message: "Rendered HTML exceeds the size limit.",
    });
  });

  it("stops a worker that never finishes", async () => {
    const target = typescriptWorkerLaunch(new URL("./workers/block-forever.worker.ts", import.meta.url));
    const started = Date.now();
    await expect(runWorkerWithDeadline({
      filename: target.filename,
      execArgv: target.execArgv,
      workerData: {},
      timeoutMs: 250,
      memoryMb: 128,
    })).rejects.toBeInstanceOf(MarkdownRenderError);
    await expect(runWorkerWithDeadline({
      filename: target.filename,
      execArgv: target.execArgv,
      workerData: {},
      timeoutMs: 250,
      memoryMb: 128,
    })).rejects.toMatchObject({ limit: "time" });
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
