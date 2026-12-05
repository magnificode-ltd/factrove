import { parentPort, workerData } from "node:worker_threads";
import { MarkdownRenderError, renderMarkdownToHtml, type MarkdownRenderLimit } from "./markdown-document.js";

type WorkerRequest = {
  markdown: string;
  maxOutputBytes: number;
};

type WorkerResponse =
  | { ok: true; html: string }
  | { ok: false; message: string; limit?: MarkdownRenderLimit };

const request = workerData as WorkerRequest;

try {
  const html = await renderMarkdownToHtml(request.markdown, request.maxOutputBytes);
  parentPort?.postMessage({ ok: true, html } satisfies WorkerResponse);
} catch (error) {
  if (error instanceof MarkdownRenderError) {
    parentPort?.postMessage({
      ok: false,
      message: error.message,
      limit: error.limit,
    } satisfies WorkerResponse);
  } else {
    parentPort?.postMessage({
      ok: false,
      message: "Markdown is too complex to render.",
      limit: "complex",
    } satisfies WorkerResponse);
  }
}
