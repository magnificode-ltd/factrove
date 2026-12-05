import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { MAX_UPLOAD_BYTES } from "./html-policy.js";
import {
  MARKDOWN_RENDER_MAX_OUTPUT_BYTES,
  MARKDOWN_RENDER_TIMEOUT_MS,
  MARKDOWN_RENDER_WORKER_MEMORY_MB,
  MarkdownRenderError,
  type MarkdownRenderLimit,
} from "./markdown-document.js";

type WorkerResponse =
  | { ok: true; html: string }
  | { ok: false; message: string; limit?: MarkdownRenderLimit };

type RenderLimits = {
  timeoutMs: number;
  maxOutputBytes: number;
  memoryMb: number;
  concurrency: number;
  queue: number;
};

const DEFAULT_CONCURRENCY = 2;
const DEFAULT_QUEUE = 2;

let activeRenders = 0;
const renderWaiters: Array<() => void> = [];

export function renderMarkdown(markdown: string): Promise<string> {
  if (Buffer.byteLength(markdown) > MAX_UPLOAD_BYTES) {
    return Promise.reject(new MarkdownRenderError("Markdown exceeds the render limit.", { limit: "input" }));
  }
  const limits = readRenderLimits();
  return withMarkdownRenderSlot(() => renderMarkdownInWorker(markdown, limits));
}

export function withMarkdownRenderSlot<T>(job: () => Promise<T>): Promise<T> {
  return acquireMarkdownRenderSlot().then(() =>
    Promise.resolve()
      .then(job)
      .finally(releaseMarkdownRenderSlot),
  );
}

export function typescriptWorkerLaunch(filename: URL): { filename: URL; execArgv?: string[] } {
  if (filename.pathname.endsWith(".ts")) {
    return {
      filename,
      execArgv: ["--import", fileURLToPath(new URL("./register-worker-typescript.mjs", import.meta.url))],
    };
  }
  return { filename };
}

export function runWorkerWithDeadline(options: {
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
        reject(new MarkdownRenderError("Markdown took too long to render.", { limit: "time" }));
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
          reject(new MarkdownRenderError("Markdown used too much memory to render.", { limit: "memory", cause: error }));
          return;
        }
        reject(error);
      });
    });

    worker.once("exit", (code) => {
      setImmediate(() => {
        finish(() => {
          if (code === 0) {
            reject(new Error("Markdown rendering ended without a result."));
            return;
          }
          reject(new MarkdownRenderError("Markdown used too much memory to render.", { limit: "memory" }));
        });
      });
    });
  });
}

function acquireMarkdownRenderSlot(): Promise<void> {
  const limits = readRenderLimits();
  if (activeRenders < limits.concurrency) {
    activeRenders += 1;
    return Promise.resolve();
  }
  if (renderWaiters.length >= limits.queue) {
    return Promise.reject(new MarkdownRenderError("Markdown rendering is busy. Try again.", { limit: "busy" }));
  }
  return new Promise((resolve) => {
    renderWaiters.push(() => {
      resolve();
    });
  });
}

function releaseMarkdownRenderSlot(): void {
  const next = renderWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeRenders -= 1;
}

function readRenderLimits(): RenderLimits {
  return {
    timeoutMs: readBoundedInt("MARKDOWN_RENDER_TIMEOUT_MS", MARKDOWN_RENDER_TIMEOUT_MS, 250, 60_000),
    maxOutputBytes: readBoundedInt("MARKDOWN_RENDER_MAX_OUTPUT_BYTES", MARKDOWN_RENDER_MAX_OUTPUT_BYTES, 1024, 32 * 1024 * 1024),
    memoryMb: readBoundedInt("MARKDOWN_RENDER_WORKER_MEMORY_MB", MARKDOWN_RENDER_WORKER_MEMORY_MB, 64, 512),
    concurrency: readBoundedInt("MARKDOWN_RENDER_CONCURRENCY", DEFAULT_CONCURRENCY, 1, 4),
    queue: readBoundedInt("MARKDOWN_RENDER_QUEUE", DEFAULT_QUEUE, 0, 8),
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

function renderMarkdownInWorker(markdown: string, limits: RenderLimits): Promise<string> {
  const target = workerTarget();
  return runWorkerWithDeadline({
    filename: target.filename,
    execArgv: target.execArgv,
    workerData: { markdown, maxOutputBytes: limits.maxOutputBytes },
    timeoutMs: limits.timeoutMs,
    memoryMb: limits.memoryMb,
  }).then((message) => {
    const response = message as WorkerResponse;
    if (response && typeof response === "object" && "ok" in response && response.ok) {
      return response.html;
    }
    if (response && typeof response === "object" && "ok" in response && response.ok === false) {
      if (response.limit) {
        throw new MarkdownRenderError(response.message, { limit: response.limit });
      }
      throw new Error(response.message);
    }
    throw new Error("Markdown rendering ended without a result.");
  });
}

function workerTarget(): { filename: URL; execArgv?: string[] } {
  if (import.meta.url.endsWith(".ts")) {
    return typescriptWorkerLaunch(new URL("./markdown-document.worker.ts", import.meta.url));
  }
  return {
    filename: new URL("./markdown-document.worker.js", import.meta.url),
  };
}

function isMemoryError(error: Error): boolean {
  const code = "code" in error ? error.code : undefined;
  return code === "ERR_WORKER_OUT_OF_MEMORY" || /out of memory/i.test(error.message);
}
