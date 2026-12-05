import { readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { Injectable } from "@nestjs/common";
import { CliError } from "./cli-error.js";

// 10 MiB. Matches the shared contract; the API remains authoritative.
export const MAX_UPLOAD_BYTES = 10_485_760;

const HTML_EXTENSION = /\.(html|htm)$/i;
const MARKDOWN_EXTENSION = /\.(markdown|md)$/i;
const HTML_DOCUMENT_START = /^(?:<!doctype\s+html(?![\w-])|<html(?![\w-]))/i;
const HTML_TAG = /<!--|<!doctype\b|<\/?[a-z][a-z0-9]*(?:\s|\/?>)/i;

export type UploadFile = {
  filename: string;
  bytes: Uint8Array;
};

@Injectable()
export class UploadFileService {
  read(filePath: string): Promise<UploadFile> {
    return readUploadFile(filePath);
  }
}

export function resolveUploadPath(filePath: string, cwd: string = process.cwd()): string {
  return resolve(cwd, filePath);
}

export async function readUploadFile(filePath: string, cwd: string = process.cwd()): Promise<UploadFile> {
  const resolvedPath = resolveUploadPath(filePath, cwd);
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(resolvedPath);
  } catch (error) {
    throw mapFsError(error, resolvedPath);
  }

  if (info.isDirectory()) {
    throw new CliError("INVALID_INPUT", `Path is a directory: ${resolvedPath}`);
  }
  if (!info.isFile()) {
    throw new CliError("INVALID_INPUT", `Path is not a regular file: ${resolvedPath}`);
  }

  const filename = basename(resolvedPath);
  if (!HTML_EXTENSION.test(filename) && !MARKDOWN_EXTENSION.test(filename)) {
    throw new CliError("INVALID_INPUT", "Only .html, .htm, .md, and .markdown files are supported.");
  }
  if (info.size === 0) {
    throw new CliError("INVALID_INPUT", "The file is empty.");
  }
  if (info.size > MAX_UPLOAD_BYTES) {
    throw new CliError("INVALID_INPUT", "The file exceeds the 10 MiB limit.");
  }

  let buffer: Buffer;
  try {
    buffer = await readFile(resolvedPath);
  } catch (error) {
    throw mapFsError(error, resolvedPath);
  }

  const copy = new ArrayBuffer(buffer.byteLength);
  new Uint8Array(copy).set(buffer);
  const bytes = new Uint8Array(copy);
  if (bytes.byteLength === 0) {
    throw new CliError("INVALID_INPUT", "The file is empty.");
  }
  if (bytes.byteLength > MAX_UPLOAD_BYTES) {
    throw new CliError("INVALID_INPUT", "The file exceeds the 10 MiB limit.");
  }
  return { filename, bytes };
}

export function uploadPartType(filename: string): "text/html" | "text/markdown" {
  return MARKDOWN_EXTENSION.test(filename) ? "text/markdown" : "text/html";
}

// CLI-only. The API still accepts an HTML document stored as Markdown and a tagless HTML file.
export function assertContentMatchesExtension(file: UploadFile): void {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(file.bytes);
  } catch {
    return;
  }
  const extension = file.filename.slice(file.filename.lastIndexOf(".")).toLowerCase();
  if (MARKDOWN_EXTENSION.test(file.filename) && looksLikeHtmlDocument(text)) {
    throw new CliError(
      "INVALID_INPUT",
      `The content of ${file.filename} looks like an HTML document, which does not match the ${extension} extension. Rename the file to .html, or pass --force to upload it anyway.`,
    );
  }
  if (HTML_EXTENSION.test(file.filename) && !HTML_TAG.test(text)) {
    throw new CliError(
      "INVALID_INPUT",
      `The content of ${file.filename} does not contain any HTML tags, which does not match the ${extension} extension. Rename the file to .md, or pass --force to upload it anyway.`,
    );
  }
}

function looksLikeHtmlDocument(text: string): boolean {
  const start = text.replace(/^\uFEFF/, "").trimStart();
  return HTML_DOCUMENT_START.test(start);
}

function mapFsError(error: unknown, filePath: string): CliError {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  if (code === "ENOENT" || code === "ENOTDIR") {
    return new CliError("FILE_NOT_FOUND", `No such file: ${filePath}`);
  }
  return new CliError("INVALID_INPUT", `Cannot read file: ${filePath}`);
}
