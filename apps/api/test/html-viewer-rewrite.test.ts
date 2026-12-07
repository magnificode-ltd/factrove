import { describe, expect, it } from "vitest";
import { sendOpenedContent } from "../src/controllers/stream-html.js";
import {
  HTML_VIEWER_MAX_DEPTH,
  HTML_VIEWER_MAX_ELEMENTS,
  HtmlViewerRewriteError,
  rewriteStoredHtmlForViewer,
} from "../src/rendering/frame-html.js";
import { rewriteStoredHtmlForViewerOffThread, runHtmlViewerWorker } from "../src/rendering/html-viewer-rewrite.js";
import { typescriptWorkerLaunch } from "../src/rendering/render-markdown.js";
import { ApiErrorException } from "../src/services/api-error.js";

const DEEP_DOCUMENT = `<div>`.repeat(20_000);

describe("stored HTML viewer rewrite bounds", () => {
  it("rejects deep nesting before parse5 can block", () => {
    const started = Date.now();
    expect(() => rewriteStoredHtmlForViewer(DEEP_DOCUMENT)).toThrow(HtmlViewerRewriteError);
    try {
      rewriteStoredHtmlForViewer(DEEP_DOCUMENT);
    } catch (error) {
      expect(error).toMatchObject({ limit: "depth" });
      expect(error).not.toBeInstanceOf(RangeError);
    }
    expect(Date.now() - started).toBeLessThan(300);
    expect(() => rewriteStoredHtmlForViewer(`<div/>`.repeat(HTML_VIEWER_MAX_DEPTH + 1))).toThrow(HtmlViewerRewriteError);
  });

  it("rejects a document with more elements than the cap", () => {
    const html = "<br>".repeat(HTML_VIEWER_MAX_ELEMENTS + 1);
    const started = Date.now();
    expect(() => rewriteStoredHtmlForViewer(html)).toThrow(HtmlViewerRewriteError);
    try {
      rewriteStoredHtmlForViewer(html);
    } catch (error) {
      expect(error).toMatchObject({ limit: "elements" });
    }
    expect(Date.now() - started).toBeLessThan(500);
  });

  it("does not count tags inside comments, scripts, or self-closing SVG", () => {
    const comment = `<!-- ${"<div>".repeat(HTML_VIEWER_MAX_DEPTH + 5)} -->`;
    const script = `<script>${"<div>".repeat(HTML_VIEWER_MAX_DEPTH + 5)}</script>`;
    const svg = `<svg>${`<path d="M0 0"/>`.repeat(HTML_VIEWER_MAX_DEPTH + 5)}</svg>`;
    const html = `<!DOCTYPE html><html><body><a href="https://example.com/docs">Docs</a>${comment}${script}${svg}</body></html>`;
    const rewritten = rewriteStoredHtmlForViewer(html);
    expect(rewritten).toContain('href="https://example.com/docs"');
    expect(rewritten).toContain('target="_blank"');
    expect(rewritten).toContain('rel="noopener noreferrer"');
  });

  it("rejects deep nesting off the API thread without blocking it", async () => {
    const gaps: number[] = [];
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      gaps.push(now - last);
      last = now;
    }, 10);
    const started = Date.now();
    await expect(rewriteStoredHtmlForViewerOffThread(DEEP_DOCUMENT)).rejects.toMatchObject({ limit: "depth" });
    clearInterval(timer);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(Math.max(...gaps, 0)).toBeLessThan(250);
  });

  it("rejects an oversized document off the API thread without blocking it", async () => {
    const html = "<br>".repeat(HTML_VIEWER_MAX_ELEMENTS + 1);
    const gaps: number[] = [];
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      gaps.push(now - last);
      last = now;
    }, 10);
    const started = Date.now();
    await expect(rewriteStoredHtmlForViewerOffThread(html)).rejects.toMatchObject({ limit: "elements" });
    clearInterval(timer);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(Math.max(...gaps, 0)).toBeLessThan(250);
  });

  it("stops a viewer worker that never finishes without blocking the event loop", async () => {
    const target = typescriptWorkerLaunch(new URL("./workers/block-forever.worker.ts", import.meta.url));
    const gaps: number[] = [];
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      gaps.push(now - last);
      last = now;
    }, 10);
    const started = Date.now();
    await expect(runHtmlViewerWorker({
      filename: target.filename,
      execArgv: target.execArgv,
      workerData: {},
      timeoutMs: 200,
      memoryMb: 128,
    })).rejects.toMatchObject({ limit: "time" });
    clearInterval(timer);
    expect(Date.now() - started).toBeLessThan(1_500);
    expect(Math.max(...gaps, 0)).toBeLessThan(250);
  });

  it("does not send stored HTML with popup tokens when the rewrite cannot finish", async () => {
    const headers: Array<[string, string]> = [];
    const bytes = Buffer.from(DEEP_DOCUMENT);
    await expect(sendOpenedContent(
      { setHeader: (name, value) => { headers.push([name, value]); } },
      { delivery: "stored-html", sizeBytes: bytes.byteLength, body: oneChunk(bytes) },
      ["http://localhost:3000"],
      true,
    )).rejects.toMatchObject({
      status: 422,
      code: "CONTENT_TOO_COMPLEX",
    });
    expect(headers.some(([, value]) => value.includes("allow-popups"))).toBe(false);
    await expect(sendOpenedContent(
      { setHeader: (name, value) => { headers.push([name, value]); } },
      { delivery: "stored-html", sizeBytes: bytes.byteLength, body: oneChunk(bytes) },
      ["http://localhost:3000"],
      true,
    )).rejects.toBeInstanceOf(ApiErrorException);
  });
});

function oneChunk(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      yield bytes;
    },
  };
}
