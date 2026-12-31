/**
 * @vitest-environment happy-dom
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({
  toast: {
    error: vi.fn()
  }
}));

import { toast } from "sonner";
import { exportArtifactPdf } from "../src/viewer/pdf-export-action";

const artifactId = "123e4567-e89b-42d3-a456-426614174000";
const pdfUrl = `http://localhost:3001/api/v1/artifacts/${artifactId}/export.pdf`;

const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;

let clickedDownload: string | null = null;
let clickedHref: string | null = null;
let capturedBlobs: Blob[] = [];
let revokeObjectURL = vi.fn();

function pdfResponse(options: { status?: number; filename?: string } = {}): Response {
  const headers: Record<string, string> = {
    "content-type": "application/pdf"
  };
  if (options.filename !== undefined) {
    headers["content-disposition"] = `attachment; filename="${options.filename}"`;
  }
  return new Response(new Blob(["pdf bytes"], { type: "application/pdf" }), {
    status: options.status ?? 200,
    headers
  });
}

async function waitForClick(): Promise<void> {
  await vi.waitFor(() => {
    expect(clickedDownload).not.toBeNull();
  });
}

beforeEach(() => {
  clickedDownload = null;
  clickedHref = null;
  capturedBlobs = [];
  revokeObjectURL = vi.fn();
  URL.createObjectURL = vi.fn((blob: Blob) => {
    capturedBlobs.push(blob);
    return "blob:pdf-export";
  }) as typeof URL.createObjectURL;
  URL.revokeObjectURL = revokeObjectURL as typeof URL.revokeObjectURL;
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    clickedDownload = this.download;
    clickedHref = this.href;
  });
});

afterEach(() => {
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("exportArtifactPdf", () => {
  it("requests the artifact PDF with credentials included and downloads a PDF", async () => {
    const fetchMock = vi.fn<typeof fetch>();
    fetchMock.mockImplementation(async () => pdfResponse({ filename: "report.pdf" }));
    vi.stubGlobal("fetch", fetchMock);

    exportArtifactPdf(artifactId, "Launch notes.html");
    await waitForClick();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const call = fetchMock.mock.calls[0];
    expect(call?.[0]).toBe(pdfUrl);
    expect(String(call?.[0]).endsWith(`/api/v1/artifacts/${artifactId}/export.pdf`)).toBe(true);
    expect(call?.[1]?.credentials).toBe("include");
    expect(call?.[1]?.cache).toBe("no-store");
    expect(call?.[1]?.method).toBe("GET");

    expect(clickedDownload).toBe("report.pdf");
    expect(clickedDownload).toMatch(/\.pdf$/);
    expect(clickedHref).toBe("blob:pdf-export");
    expect(capturedBlobs[0]?.type).toBe("application/pdf");
    await vi.waitFor(() => expect(revokeObjectURL).toHaveBeenCalledTimes(1), { timeout: 2000 });
  });

  it("shows the size/complexity error for 422 and does not download", async () => {
    const fetchMock = vi.fn(
      async () => new Response("too complex", { status: 422, headers: { "content-type": "application/json" } })
    );
    vi.stubGlobal("fetch", fetchMock);

    exportArtifactPdf(artifactId, "Launch notes.html");
    await vi.waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("This artifact is too large or complex to export as PDF.")
    );
    expect(clickedDownload).toBeNull();
    expect(capturedBlobs).toHaveLength(0);
    expect(revokeObjectURL).not.toHaveBeenCalled();
  });

  it("never puts quotes or newlines in the download attribute", async () => {
    const fetchMock = vi.fn(async () => pdfResponse({ filename: 'bad"name.pdf' }));
    vi.stubGlobal("fetch", fetchMock);

    exportArtifactPdf(artifactId, 'My "report"\r\n.html');
    await waitForClick();

    expect(clickedDownload).toBe("Myreport.pdf");
    expect(clickedDownload).not.toMatch(/["\r\n]/);
  });

  it("falls back to the artifact id when no usable filename is available", async () => {
    const fetchMock = vi.fn(async () => pdfResponse());
    vi.stubGlobal("fetch", fetchMock);

    exportArtifactPdf(artifactId, null);
    await waitForClick();

    expect(clickedDownload).toBe(`${artifactId}.pdf`);
  });
});
