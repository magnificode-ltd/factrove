import { Readable } from "node:stream";
import { StreamableFile } from "@nestjs/common";
import { HtmlViewerRewriteError } from "../rendering/frame-html.js";
import { rewriteStoredHtmlForViewerOffThread } from "../rendering/html-viewer-rewrite.js";
import {
  htmlContentHeaders,
  markdownContentHeaders,
  MAX_UPLOAD_BYTES,
  renderedMarkdownContentHeaders,
} from "../rendering/html-policy.js";
import { ApiErrorException, type ApiErrorCode } from "../services/api-error.js";
import type { OpenedArtifactContent } from "../services/artifacts.service.js";
import { BlobNotFoundError, BlobStoreUnavailableError } from "../storage/index.js";

export async function sendOpenedContent(
  response: { setHeader(name: string, value: string): void },
  opened: OpenedArtifactContent,
  frameAncestors: readonly string[],
  presentForViewer = false,
): Promise<StreamableFile> {
  // Downloads stay the stored bytes. The viewer asks for presentation=viewer.
  // The rewrite runs in a worker. A failure is an error response, never the
  // stored HTML with the viewer popup tokens.
  if (presentForViewer && opened.delivery === "stored-html") {
    const bytes = await readContentBytes(opened.body, MAX_UPLOAD_BYTES);
    const html = await rewriteForViewer(decodeViewerHtml(bytes));
    const body = Buffer.from(html, "utf8");
    for (const [name, value] of htmlContentHeaders(frameAncestors, body.byteLength, true)) {
      response.setHeader(name, value);
    }
    return new StreamableFile(body);
  }
  if (opened.delivery === "stored-markdown") {
    for (const [name, value] of markdownContentHeaders(opened.sizeBytes)) {
      response.setHeader(name, value);
    }
    return streamHtml(opened.body);
  }
  if (opened.delivery === "converted-markdown") {
    for (const [name, value] of markdownContentHeaders(opened.body.byteLength)) {
      response.setHeader(name, value);
    }
    return new StreamableFile(opened.body);
  }
  if (opened.delivery === "rendered-html") {
    for (const [name, value] of renderedMarkdownContentHeaders(frameAncestors, opened.body.byteLength)) {
      response.setHeader(name, value);
    }
    return new StreamableFile(opened.body);
  }
  for (const [name, value] of htmlContentHeaders(frameAncestors, opened.sizeBytes)) {
    response.setHeader(name, value);
  }
  return streamHtml(opened.body);
}

export function streamHtml(body: AsyncIterable<Uint8Array>): StreamableFile {
  const file = new StreamableFile(Readable.from(body));
  file.setErrorHandler((error, response) => {
    if (response.headersSent) {
      if (!response.destroyed && "destroy" in response && typeof response.destroy === "function") {
        response.destroy();
      }
      return;
    }
    if (response.destroyed) {
      return;
    }
    const mapped = contentFailure(error);
    response.statusCode = mapped.status;
    if ("setHeader" in response && typeof response.setHeader === "function") {
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.setHeader("X-Content-Type-Options", "nosniff");
    }
    response.send(JSON.stringify({ error: { code: mapped.code, message: mapped.message } }));
  });
  return file;
}

async function readContentBytes(body: AsyncIterable<Uint8Array>, maxBytes: number): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.byteLength;
    if (total > maxBytes) {
      throw new ApiErrorException(413, "CONTENT_TOO_LARGE", "The file exceeds the 10 MiB limit.");
    }
    chunks.push(chunk);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function rewriteForViewer(html: string): Promise<string> {
  try {
    return await rewriteStoredHtmlForViewerOffThread(html);
  } catch (error) {
    if (error instanceof HtmlViewerRewriteError) {
      if (error.limit === "busy") {
        throw new ApiErrorException(503, "RENDER_UNAVAILABLE", error.message);
      }
      throw new ApiErrorException(422, "CONTENT_TOO_COMPLEX", error.message);
    }
    throw error;
  }
}

function decodeViewerHtml(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ApiErrorException(400, "INVALID_REQUEST", "Artifact HTML is not valid UTF-8.");
  }
}

function contentFailure(error: unknown): { status: number; code: ApiErrorCode; message: string } {
  if (error instanceof ApiErrorException) {
    return { status: error.status, code: error.code, message: error.message };
  }
  if (error instanceof BlobNotFoundError) {
    return { status: 404, code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." };
  }
  if (error instanceof BlobStoreUnavailableError) {
    return { status: 503, code: "STORAGE_UNAVAILABLE", message: "Object storage is unavailable." };
  }
  return { status: 500, code: "INTERNAL_ERROR", message: "An unexpected error occurred." };
}
