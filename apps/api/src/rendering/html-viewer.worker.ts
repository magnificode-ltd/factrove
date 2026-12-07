import { parentPort, workerData } from "node:worker_threads";
import { HtmlViewerRewriteError, rewriteStoredHtmlForViewer, type HtmlViewerRewriteLimit } from "./frame-html.js";

type WorkerRequest = {
  html: string;
};

type WorkerResponse =
  | { ok: true; html: string }
  | { ok: false; message: string; limit: HtmlViewerRewriteLimit };

const request = workerData as WorkerRequest;

try {
  const html = rewriteStoredHtmlForViewer(request.html);
  parentPort?.postMessage({ ok: true, html } satisfies WorkerResponse);
} catch (error) {
  const limit = error instanceof HtmlViewerRewriteError ? error.limit : "complex";
  const message = error instanceof HtmlViewerRewriteError
    ? error.message
    : "HTML is too complex to prepare for the viewer.";
  parentPort?.postMessage({ ok: false, message, limit } satisfies WorkerResponse);
}
