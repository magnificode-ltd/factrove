import type { StoredFormat } from "@factrove/contracts";

const SAFE_FILENAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

// Rewrites the content URL the viewer already holds. Existing access and ticket
// values stay byte-for-byte. presentation is never added.
export function storedContentUrl(contentUrl: string, format: StoredFormat): string {
  const hashAt = contentUrl.indexOf("#");
  const beforeHash = hashAt === -1 ? contentUrl : contentUrl.slice(0, hashAt);
  const queryAt = beforeHash.indexOf("?");
  const path = queryAt === -1 ? beforeHash : beforeHash.slice(0, queryAt);
  const query = queryAt === -1 ? "" : beforeHash.slice(queryAt + 1);
  const kept = query.split("&").filter((part) => {
    if (part.length === 0) {
      return false;
    }
    const key = part.split("=", 1)[0];
    return key !== "format" && key !== "presentation";
  });
  if (format === "markdown") {
    kept.push("format=markdown");
  }
  return kept.length === 0 ? path : `${path}?${kept.join("&")}`;
}

export function downloadFilename(filename: string | undefined, id: string, format: StoredFormat): string {
  if (filename && SAFE_FILENAME.test(filename) && !filename.includes("..")) {
    return filename;
  }
  const safeId = SAFE_FILENAME.test(id) ? id : "artifact";
  return `${safeId}.${format === "markdown" ? "md" : "html"}`;
}
