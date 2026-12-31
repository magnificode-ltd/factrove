"use client";

import { toast } from "sonner";
import { browserApiUrl } from "@/public-config";

const SAFE_PDF_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}\.pdf$/;

export function exportArtifactPdf(artifactId: string, filename: string | null | undefined): void {
  const url = `${browserApiUrl()}/api/v1/artifacts/${encodeURIComponent(artifactId)}/export.pdf`;
  void savePdf(url, filename, artifactId);
}

async function savePdf(url: string, filename: string | null | undefined, artifactId: string): Promise<void> {
  try {
    const response = await fetch(url, { method: "GET", cache: "no-store", credentials: "include" });
    const mediaType = mediaTypeOf(response);
    if (!response.ok || mediaType !== "application/pdf") {
      toast.error(pdfErrorFor(response.status));
      return;
    }
    const bytes = await response.arrayBuffer();
    const blob = new Blob([bytes], { type: "application/pdf" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = pdfDownloadName(response.headers.get("content-disposition"), filename, artifactId);
    link.rel = "noopener noreferrer";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  } catch {
    toast.error("The PDF could not be created. Refresh to try again.");
  }
}

function pdfErrorFor(status: number): string {
  if (status === 413 || status === 422) {
    return "This artifact is too large or complex to export as PDF.";
  }
  if (status === 503) {
    return "PDF export is busy. Try again in a moment.";
  }
  return "The PDF could not be created. Refresh to try again.";
}

function pdfDownloadName(header: string | null | undefined, filename: string | null | undefined, artifactId: string): string {
  const fromHeader = safeHeaderFilename(header);
  if (fromHeader) {
    return fromHeader;
  }
  const base = (filename ?? "")
    .replace(/\.(?:html|htm|md|markdown)$/i, "")
    .replace(/[^A-Za-z0-9._-]/g, "")
    .trim();
  const fallback = base || artifactId.replace(/[^A-Za-z0-9._-]/g, "").trim() || "artifact";
  return `${fallback}.pdf`;
}

function safeHeaderFilename(header: string | null | undefined): string | null {
  if (!header) {
    return null;
  }
  const candidate = /(?:^|;)\s*filename="([^"]*)"/i.exec(header)?.[1];
  return candidate && SAFE_PDF_FILENAME.test(candidate) ? candidate : null;
}

function mediaTypeOf(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}
