"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

export const CONTENT_LOAD_FAILURE = "The artifact content could not be loaded. Refresh to try again.";

// Same tokens as HTML_FRAME_SANDBOX and MARKDOWN_FRAME_SANDBOX in the API CSP.
// The two lists intersect. allow-same-origin and allow-top-navigation stay off.
export const HTML_FRAME_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox";
export const MARKDOWN_FRAME_SANDBOX = "allow-popups allow-popups-to-escape-sandbox";

// Appends the viewer query without re-encoding the grant or ticket already on the URL.
export function viewerContentUrl(contentUrl: string): string {
  const hashAt = contentUrl.indexOf("#");
  const beforeHash = hashAt === -1 ? contentUrl : contentUrl.slice(0, hashAt);
  const hash = hashAt === -1 ? "" : contentUrl.slice(hashAt);
  const separator = beforeHash.includes("?") ? "&" : "?";
  return `${beforeHash}${separator}presentation=viewer${hash}`;
}

type ContentStatus = "checking" | "ready" | "failed";

export function artifactAllowsScripts(artifact: { mimeType: string; storedFormat?: string }): boolean {
  return artifact.storedFormat !== "markdown" && artifact.mimeType !== "text/markdown";
}

export function ArtifactFrame({ contentUrl, allowScripts = true }: { contentUrl: string; allowScripts?: boolean }) {
  const [status, setStatus] = useState<ContentStatus>("checking");
  const framedUrl = viewerContentUrl(contentUrl);

  useEffect(() => {
    const controller = new AbortController();
    setStatus("checking");
    void confirmHtmlContent(framedUrl, controller.signal).then(
      (ready) => {
        if (!controller.signal.aborted) {
          setStatus(ready ? "ready" : "failed");
        }
      },
      () => {
        if (!controller.signal.aborted) {
          setStatus("failed");
        }
      }
    );
    return () => controller.abort();
  }, [framedUrl]);

  if (status === "checking") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-5 px-6">
        <div className="grid w-full max-w-3xl gap-3" aria-hidden="true">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-72 w-full rounded-2xl" />
        </div>
        <p role="status" className="text-sm text-muted-foreground">
          Checking artifact content…
        </p>
      </div>
    );
  }

  if (status === "failed") {
    return (
      <div className="flex h-full flex-col items-start justify-center gap-4 px-6 sm:px-10">
        <p role="alert" className="max-w-xl text-base text-destructive">
          {CONTENT_LOAD_FAILURE}
        </p>
        <Button className="h-11" type="button" onClick={() => window.location.reload()}>
          Try again
        </Button>
      </div>
    );
  }

  return (
    <iframe
      className="block h-full w-full border-0 bg-white"
      title={allowScripts ? "Uploaded HTML" : "Rendered Markdown"}
      src={framedUrl}
      // HTML keeps allow-scripts. Rendered Markdown does not.
      // Popups escape the sandbox so the new tab is a normal page. Neither token grants same-origin or top navigation.
      sandbox={allowScripts ? HTML_FRAME_SANDBOX : MARKDOWN_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
    />
  );
}

// Iframe error events do not fire when the framed response is an HTTP error document.
async function confirmHtmlContent(contentUrl: string, signal: AbortSignal): Promise<boolean> {
  const response = await fetch(contentUrl, {
    method: "GET",
    cache: "no-store",
    credentials: "omit",
    signal
  });
  const mediaType = (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim().toLowerCase();
  try {
    await response.body?.cancel();
  } catch {
    // The body is discarded either way. HTML stays out of the parent document.
  }
  return response.ok && mediaType === "text/html";
}
