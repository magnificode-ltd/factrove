import type { StoredFormat, StoredMimeType } from "@factrove/contracts";

export const MAX_UPLOAD_BYTES = 10_485_760;
export const HTML_CONTENT_TYPE = "text/html; charset=utf-8";
export const MARKDOWN_CONTENT_TYPE = "text/markdown; charset=utf-8";

const HTML_EXTENSION = /\.(html|htm)$/i;
const MARKDOWN_EXTENSION = /\.(markdown|md)$/i;

export type UploadPolicyViolation = {
  status: 400 | 413 | 415;
  code: "INVALID_REQUEST" | "FILE_TOO_LARGE" | "UNSUPPORTED_FILE_TYPE";
  message: string;
};

export function isStoredMimeType(value: string): value is StoredMimeType {
  return value === "text/html" || value === "text/markdown";
}

export function storedFormatOf(mimeType: StoredMimeType): StoredFormat {
  return mimeType === "text/markdown" ? "markdown" : "html";
}

export function mimeTypeForFilename(filename: string): StoredMimeType | undefined {
  const base = uploadBasename(filename);
  if (HTML_EXTENSION.test(base)) {
    return "text/html";
  }
  if (MARKDOWN_EXTENSION.test(base)) {
    return "text/markdown";
  }
  return undefined;
}

export function publicFilename(id: string, mimeType: StoredMimeType): string {
  return `${id}.${mimeType === "text/markdown" ? "md" : "html"}`;
}

// Legacy object from before object_key was stored. Those rows are HTML.
export function artifactObjectKey(id: string): string {
  return `${id}.html`;
}

// One immutable object per upload. The artifact id is the prefix so a row cannot point at another artifact.
// The suffix comes from the stored MIME type. Readers do not infer the format from this key.
export function immutableContentKey(artifactId: string, contentId: string, mimeType: StoredMimeType): string {
  const extension = mimeType === "text/markdown" ? "md" : "html";
  return `${artifactId}/${contentId}.${extension}`;
}

// A blank key is the legacy object from before object_key was stored.
export function storedObjectKey(artifactId: string, objectKey: string | null | undefined): string {
  if (typeof objectKey === "string" && objectKey.trim().length > 0) {
    return objectKey;
  }
  return artifactObjectKey(artifactId);
}

// Keep these aligned with the iframe sandbox in apps/web/src/components/artifact-frame.tsx.
// The CSP sandbox directive and the iframe attribute intersect.
// allow-same-origin and allow-top-navigation stay off.
// Raw stored HTML has no popup tokens. The viewer response adds allow-popups only.
// allow-popups-to-escape-sandbox is not granted for uploaded HTML: a script could open
// a normal tab that keeps an opener. Rendered Markdown has no scripts, so its popups may leave the sandbox.
export const STORED_HTML_SANDBOX = "allow-scripts";
export const HTML_FRAME_SANDBOX = "allow-scripts allow-popups";
export const MARKDOWN_FRAME_SANDBOX = "allow-popups allow-popups-to-escape-sandbox";

export function contentSecurityPolicy(frameAncestors: readonly string[]): string {
  return htmlDocumentPolicy(STORED_HTML_SANDBOX, frameAncestors);
}

export function viewerHtmlContentSecurityPolicy(frameAncestors: readonly string[]): string {
  return htmlDocumentPolicy(HTML_FRAME_SANDBOX, frameAncestors);
}

function htmlDocumentPolicy(sandbox: string, frameAncestors: readonly string[]): string {
  return [
    `sandbox ${sandbox}`,
    "default-src 'none'",
    "script-src 'unsafe-inline'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data: blob:",
    "connect-src 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    `frame-ancestors ${frameAncestors.join(" ")}`,
  ].join("; ");
}

export function htmlContentHeaders(
  frameAncestors: readonly string[],
  sizeBytes: number,
  presentForViewer = false,
): Array<[string, string]> {
  const policy = presentForViewer
    ? viewerHtmlContentSecurityPolicy(frameAncestors)
    : contentSecurityPolicy(frameAncestors);
  return [
    ["Content-Type", HTML_CONTENT_TYPE],
    ["Content-Length", String(sizeBytes)],
    ["Cache-Control", "no-store"],
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "no-referrer"],
    ["Content-Security-Policy", policy],
  ];
}

// Rendered Markdown is HTML for the viewer, with no scripts. Frame ancestors match uploaded HTML.
export function renderedMarkdownContentSecurityPolicy(frameAncestors: readonly string[]): string {
  return [
    `sandbox ${MARKDOWN_FRAME_SANDBOX}`,
    "default-src 'none'",
    "script-src 'none'",
    "style-src 'unsafe-inline'",
    "img-src data: blob:",
    "font-src data: blob:",
    "connect-src 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "child-src 'none'",
    "worker-src 'none'",
    "base-uri 'none'",
    `frame-ancestors ${frameAncestors.join(" ")}`,
  ].join("; ");
}

export function renderedMarkdownContentHeaders(frameAncestors: readonly string[], sizeBytes: number): Array<[string, string]> {
  return [
    ["Content-Type", HTML_CONTENT_TYPE],
    ["Content-Length", String(sizeBytes)],
    ["Cache-Control", "no-store"],
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "no-referrer"],
    ["Content-Security-Policy", renderedMarkdownContentSecurityPolicy(frameAncestors)],
  ];
}

export function markdownContentSecurityPolicy(): string {
  return [
    "sandbox",
    "default-src 'none'",
    "script-src 'none'",
    "style-src 'none'",
    "img-src 'none'",
    "font-src 'none'",
    "connect-src 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "frame-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function markdownContentHeaders(sizeBytes: number): Array<[string, string]> {
  return [
    ["Content-Type", MARKDOWN_CONTENT_TYPE],
    ["Content-Length", String(sizeBytes)],
    ["Cache-Control", "no-store"],
    ["X-Content-Type-Options", "nosniff"],
    ["Referrer-Policy", "no-referrer"],
    ["Content-Security-Policy", markdownContentSecurityPolicy()],
  ];
}

export function rejectArtifactUpload(filename: string, bytes: Uint8Array): UploadPolicyViolation | undefined {
  const base = uploadBasename(filename);
  if (base.length === 0 || base === "." || base === "..") {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      message: "A file name is required.",
    };
  }
  if (!mimeTypeForFilename(base)) {
    return {
      status: 415,
      code: "UNSUPPORTED_FILE_TYPE",
      message: "Only .html, .htm, .md, and .markdown files are supported.",
    };
  }
  if (bytes.byteLength === 0) {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      message: "The file is empty.",
    };
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    return {
      status: 413,
      code: "FILE_TOO_LARGE",
      message: "The file exceeds the 10 MiB limit.",
    };
  }
  if (!isUtf8(bytes)) {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      message: "The file is not valid UTF-8.",
    };
  }
  if (containsNul(bytes)) {
    return {
      status: 400,
      code: "INVALID_REQUEST",
      message: "The file contains a NUL byte.",
    };
  }
  return undefined;
}

export function uploadBasename(filename: string): string {
  const normalized = filename.replaceAll("\\", "/");
  const slash = normalized.lastIndexOf("/");
  return slash === -1 ? normalized : normalized.slice(slash + 1);
}

function isUtf8(bytes: Uint8Array): boolean {
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

function containsNul(bytes: Uint8Array): boolean {
  return bytes.includes(0);
}
