import { describe, expect, it } from "vitest";
import { ArtifactPdfError, renderArtifactPdf, runArtifactPdfWorker } from "../src/rendering/artifact-pdf.js";
import { typescriptWorkerLaunch } from "../src/rendering/render-markdown.js";

describe("artifact PDF rendering worker", () => {
  it("renders PDF bytes in a worker", async () => {
    const pdf = await renderArtifactPdf("Status", "# Status\n\nReady.");
    expect(pdf.subarray(0, 4).toString("ascii")).toBe("%PDF");
  });

  it("terminates a worker that exceeds the deadline", async () => {
    const target = typescriptWorkerLaunch(new URL("./workers/block-forever.worker.ts", import.meta.url));
    const started = Date.now();
    let rejected: unknown;
    try {
      await runArtifactPdfWorker({
        filename: target.filename,
        execArgv: target.execArgv,
        workerData: {},
        timeoutMs: 250,
        memoryMb: 128,
      });
    } catch (error) {
      rejected = error;
    }
    expect(rejected).toBeInstanceOf(ArtifactPdfError);
    expect(rejected).toMatchObject({ limit: "time", message: "PDF export took too long." });
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});
