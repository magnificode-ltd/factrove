import { Worker } from "node:worker_threads";
import { MAX_MARKDOWN_INPUT_BYTES } from "./html-to-markdown.js";
import { typescriptWorkerLaunch } from "./render-markdown.js";

export type ArtifactPdfLimit = "input" | "time" | "memory" | "output" | "pages" | "busy";

export class ArtifactPdfError extends Error {
  readonly limit?: ArtifactPdfLimit;

  constructor(message: string, options?: { cause?: unknown; limit?: ArtifactPdfLimit }) {
    super(message, options);
    this.name = "ArtifactPdfError";
    this.limit = options?.limit;
  }
}

export const MAX_PDF_PAGES = 100;
export const MAX_PDF_BYTES = 20 * 1024 * 1024;
export const PDF_RENDER_TIMEOUT_MS = 10_000;
export const PDF_RENDER_WORKER_MEMORY_MB = 256;

type WorkerResponse =
  | { ok: true; pdf: Uint8Array }
  | { ok: false; message: string; limit?: "pages" | "output" };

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

export async function renderArtifactPdf(title: string, markdown: string): Promise<Buffer> {
  if (Buffer.byteLength(markdown, "utf8") > MAX_MARKDOWN_INPUT_BYTES) {
    throw new ArtifactPdfError("Artifact exceeds the PDF export input limit.", { limit: "input" });
  }
  const limits = readRenderLimits();
  return withPdfRenderSlot(() => renderPdfInWorker(title, markdown, limits));
}

export function runArtifactPdfWorker(options: {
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

    const terminate = (): void => {
      void worker.terminate().catch(() => {});
    };

    const finish = (settle: () => void, shouldTerminate: boolean): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (shouldTerminate) {
        terminate();
      }
      settle();
    };

    const timer = setTimeout(() => {
      finish(() => {
        reject(new ArtifactPdfError("PDF export took too long.", { limit: "time" }));
      }, true);
    }, options.timeoutMs);

    worker.once("message", (message: unknown) => {
      finish(() => {
        resolve(message);
      }, true);
    });

    worker.once("error", (error) => {
      finish(() => {
        if (isMemoryError(error)) {
          reject(new ArtifactPdfError("PDF export used too much memory.", { limit: "memory", cause: error }));
          return;
        }
        reject(error);
      }, true);
    });

    worker.once("exit", (code) => {
      setImmediate(() => {
        finish(() => {
          if (code === 0) {
            reject(new Error("PDF rendering ended without a result."));
            return;
          }
          reject(new ArtifactPdfError("PDF export used too much memory.", { limit: "memory" }));
        }, false);
      });
    });
  });
}

function withPdfRenderSlot<T>(job: () => Promise<T>): Promise<T> {
  return acquirePdfRenderSlot().then(() =>
    Promise.resolve()
      .then(job)
      .finally(releasePdfRenderSlot),
  );
}

function acquirePdfRenderSlot(): Promise<void> {
  const limits = readRenderLimits();
  if (activeRenders < limits.concurrency) {
    activeRenders += 1;
    return Promise.resolve();
  }
  if (renderWaiters.length >= limits.queue) {
    return Promise.reject(new ArtifactPdfError("PDF rendering is busy. Try again.", { limit: "busy" }));
  }
  return new Promise((resolve) => {
    renderWaiters.push(() => {
      resolve();
    });
  });
}

function releasePdfRenderSlot(): void {
  const next = renderWaiters.shift();
  if (next) {
    next();
    return;
  }
  activeRenders -= 1;
}

function readRenderLimits(): RenderLimits {
  return {
    timeoutMs: readBoundedInt("PDF_RENDER_TIMEOUT_MS", PDF_RENDER_TIMEOUT_MS, 250, 60_000),
    maxOutputBytes: readBoundedInt("PDF_RENDER_MAX_OUTPUT_BYTES", MAX_PDF_BYTES, 1024, 32 * 1024 * 1024),
    memoryMb: readBoundedInt("PDF_RENDER_WORKER_MEMORY_MB", PDF_RENDER_WORKER_MEMORY_MB, 64, 512),
    concurrency: readBoundedInt("PDF_RENDER_CONCURRENCY", DEFAULT_CONCURRENCY, 1, 4),
    queue: readBoundedInt("PDF_RENDER_QUEUE", DEFAULT_QUEUE, 0, 8),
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

function renderPdfInWorker(title: string, markdown: string, limits: RenderLimits): Promise<Buffer> {
  const target = workerTarget();
  return runArtifactPdfWorker({
    filename: target.filename,
    execArgv: target.execArgv,
    workerData: {
      title,
      markdown,
      limits: { maxPages: MAX_PDF_PAGES, maxBytes: limits.maxOutputBytes },
    },
    timeoutMs: limits.timeoutMs,
    memoryMb: limits.memoryMb,
  }).then((message) => {
    const response = message as WorkerResponse;
    if (response && typeof response === "object" && "ok" in response && response.ok && response.pdf instanceof Uint8Array) {
      return Buffer.from(response.pdf);
    }
    if (response && typeof response === "object" && "ok" in response && response.ok === false) {
      if (response.limit) {
        throw new ArtifactPdfError(response.message, { limit: response.limit });
      }
      throw new Error(response.message);
    }
    throw new Error("PDF rendering ended without a result.");
  });
}

function workerTarget(): { filename: URL; execArgv?: string[] } {
  const filename = new URL(
    import.meta.url.endsWith(".ts") ? "./artifact-pdf.worker.ts" : "./artifact-pdf.worker.js",
    import.meta.url,
  );
  return typescriptWorkerLaunch(filename);
}

function isMemoryError(error: Error): boolean {
  const code = "code" in error ? error.code : undefined;
  return code === "ERR_WORKER_OUT_OF_MEMORY" || /out of memory/i.test(error.message);
}
