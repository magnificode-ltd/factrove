import { Worker } from "node:worker_threads";
import { HtmlViewerRewriteError, type HtmlViewerRewriteLimit } from "./frame-html.js";
import { typescriptWorkerLaunch } from "./render-markdown.js";

type WorkerResponse =
  | { ok: true; html: string }
  | { ok: false; message: string; limit?: HtmlViewerRewriteLimit };

const DEFAULT_TIMEOUT_MS = 2_000;
const DEFAULT_MEMORY_MB = 128;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_QUEUE = 2;

let activeRewrites = 0;
const rewriteWaiters: Array<() => void> = [];

// parse5 walks the document on the calling thread. The API thread only waits
// for this worker, and the worker is terminated when the deadline passes.
export function rewriteStoredHtmlForViewerOffThread(html: string): Promise<string> {
  const limits = readRewriteLimits();
  return withRewriteSlot(() => rewriteInWorker(html, limits));
}

export function runHtmlViewerWorker(options: {
  filename: URL;
  execArgv?: string[];
  workerData: unknown;
  timeoutMs: number;
  memoryMb: number;
}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const worker = new Worker(options.filename, {
      workerData: options.workerData,
      resourceLimits: {
        maxOldGenerationSizeMb: options.memoryMb,
        maxYoungGenerationSizeMb: 48,
      },
      execArgv: options.execArgv,
    });

    const finish = (settle: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      settle();
    };

    const timer = setTimeout(() => {
      finish(() => {
        void worker.terminate();
        reject(new HtmlViewerRewriteError("HTML took too long to prepare for the viewer.", { limit: "time" }));
      });
    }, options.timeoutMs);

    worker.once("message", (message: unknown) => {
      finish(() => {
        resolve(message);
      });
    });

    worker.once("error", (error) => {
      finish(() => {
        if (isMemoryError(error)) {
          reject(new HtmlViewerRewriteError("HTML used too much memory to prepare for the viewer.", {
            limit: "memory",
            cause: error,
          }));
          return;
        }
        reject(error);
      });
    });

    worker.once("exit", (code) => {
      setImmediate(() => {
        finish(() => {
          if (code === 0) {
            reject(new Error("HTML viewer rewrite ended without a result."));
            return;
          }
          reject(new HtmlViewerRewriteError("HTML used too much memory to prepare for the viewer.", { limit: "memory" }));
        });
      });
    });
  });
}

function withRewriteSlot<T>(job: () => Promise<T>): Promise<T> {
  return acquireRewriteSlot().then(() =>
    Promise.resolve()
      .then(job)
      .finally(releaseRewriteSlot),
  );
}

function acquireRewriteSlot(): Promise<void> {
  const limits = readPoolLimits();
  if (activeRewrites < limits.concurrency) {
    activeRewrites += 1;
    return Promise.resolve();
  }
  if (rewriteWaiters.length >= limits.queue) {
    return Promise.reject(new HtmlViewerRewriteError("HTML preparation is busy. Try again.", { limit: "busy" }));
  }
  return new Promise((resolve) => {
    rewriteWaiters.push(() => {
      resolve();
    });
  });
}

function releaseRewriteSlot(): void {
  const next = rewriteWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeRewrites -= 1;
}

function readRewriteLimits(): { timeoutMs: number; memoryMb: number } {
  return {
    timeoutMs: readBoundedInt("HTML_VIEWER_REWRITE_TIMEOUT_MS", DEFAULT_TIMEOUT_MS, 250, 60_000),
    memoryMb: readBoundedInt("HTML_VIEWER_REWRITE_WORKER_MEMORY_MB", DEFAULT_MEMORY_MB, 64, 512),
  };
}

function readPoolLimits(): { concurrency: number; queue: number } {
  return {
    concurrency: readBoundedInt("HTML_VIEWER_REWRITE_CONCURRENCY", DEFAULT_CONCURRENCY, 1, 4),
    queue: readBoundedInt("HTML_VIEWER_REWRITE_QUEUE", DEFAULT_QUEUE, 0, 8),
  };
}

function readBoundedInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, parsed));
}

function rewriteInWorker(html: string, limits: { timeoutMs: number; memoryMb: number }): Promise<string> {
  const target = workerTarget();
  return runHtmlViewerWorker({
    filename: target.filename,
    execArgv: target.execArgv,
    workerData: { html },
    timeoutMs: limits.timeoutMs,
    memoryMb: limits.memoryMb,
  }).then((message) => {
    const response = message as WorkerResponse;
    if (response && typeof response === "object" && "ok" in response && response.ok) {
      return response.html;
    }
    if (response && typeof response === "object" && "ok" in response && response.ok === false) {
      throw new HtmlViewerRewriteError(response.message, { limit: response.limit ?? "complex" });
    }
    throw new Error("HTML viewer rewrite ended without a result.");
  });
}

function workerTarget(): { filename: URL; execArgv?: string[] } {
  const filename = new URL(
    import.meta.url.endsWith(".ts") ? "./html-viewer.worker.ts" : "./html-viewer.worker.js",
    import.meta.url,
  );
  return typescriptWorkerLaunch(filename);
}

function isMemoryError(error: Error): boolean {
  const code = "code" in error ? error.code : undefined;
  return code === "ERR_WORKER_OUT_OF_MEMORY" || /out of memory/i.test(error.message);
}
