"use client";

import type { StoredFormat } from "@factrove/contracts";
import { toast } from "sonner";
import { downloadFilename, storedContentUrl } from "@/viewer/stored-content";

const request: RequestInit = {
  method: "GET",
  cache: "no-store",
  credentials: "omit",
  referrerPolicy: "no-referrer"
};

export function viewStoredSource(contentUrl: string, format: StoredFormat): void {
  if (format === "markdown") {
    openInNewTab(storedContentUrl(contentUrl, "markdown"));
    return;
  }
  const preview = window.open("about:blank", "_blank");
  if (!preview) {
    toast.error("Allow pop-ups to view the source.");
    return;
  }
  preview.opener = null;
  void showHtmlSource(preview, storedContentUrl(contentUrl, "html"));
}

export function downloadStoredFile(contentUrl: string, format: StoredFormat, filename: string, id: string): void {
  void saveStoredFile(storedContentUrl(contentUrl, format), downloadFilename(filename, id, format), format);
}

function openInNewTab(url: string): void {
  const link = document.createElement("a");
  link.href = url;
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.referrerPolicy = "no-referrer";
  document.body.append(link);
  link.click();
  link.remove();
}

async function showHtmlSource(preview: Window, url: string): Promise<void> {
  try {
    const response = await fetch(url, request);
    const mediaType = mediaTypeOf(response);
    if (!response.ok || mediaType !== "text/html") {
      preview.close();
      toast.error("The source could not be opened. Refresh to try again.");
      return;
    }
    const bytes = await response.arrayBuffer();
    const blob = new Blob([bytes], { type: "text/plain;charset=utf-8" });
    preview.location.replace(URL.createObjectURL(blob));
  } catch {
    preview.close();
    toast.error("The source could not be opened. Refresh to try again.");
  }
}

async function saveStoredFile(url: string, filename: string, format: StoredFormat): Promise<void> {
  try {
    const response = await fetch(url, request);
    const mediaType = mediaTypeOf(response);
    const expected = format === "markdown" ? "text/markdown" : "text/html";
    if (!response.ok || mediaType !== expected) {
      toast.error("The file could not be downloaded. Refresh to try again.");
      return;
    }
    const bytes = await response.arrayBuffer();
    const blob = new Blob([bytes], { type: "application/octet-stream" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.rel = "noopener noreferrer";
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
  } catch {
    toast.error("The file could not be downloaded. Refresh to try again.");
  }
}

function mediaTypeOf(response: Response): string {
  return (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
}
