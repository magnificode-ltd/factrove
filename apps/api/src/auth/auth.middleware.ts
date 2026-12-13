import type { IncomingMessage, ServerResponse } from "node:http";
import { Inject, Injectable, type NestMiddleware } from "@nestjs/common";
import { json, raw, urlencoded } from "express";
import parseurl from "parseurl";

type NextFunction = (error?: unknown) => void;

export const RAW_BODY_PATHS = Symbol("RAW_BODY_PATHS");
export const JSON_BODY_MAX_BYTES = 102_400;
export const RAW_BODY_MAX_BYTES = 1_048_576;

@Injectable()
export class BetterAuthMiddleware implements NestMiddleware {
  private readonly rawBodyPaths: ReadonlySet<string>;

  constructor(@Inject(RAW_BODY_PATHS) rawBodyPaths: readonly string[] = []) {
    this.rawBodyPaths = new Set(rawBodyPaths.map(normalizeRawBodyPath));
  }

  use(request: IncomingMessage, response: ServerResponse, next: NextFunction): void {
    const url = "originalUrl" in request && typeof request.originalUrl === "string" ? request.originalUrl : request.url ?? "";
    // Better Auth is mounted once in configureHttpApp. /mcp parses its own JSON
    // so an inline upload can reach the same 10 MiB content limit.
    if (isAuthPath(url) || isMcpPath(url)) {
      next();
      return;
    }
    if (this.rawBodyPaths.has(rawBodyRequestPath(request))) {
      if (!isIdentityEncoding(request)) {
        writeUnsupportedEncoding(response);
        return;
      }
      // inflate is off so a Content-Encoding cannot change the bytes that were checked above.
      raw({ type: () => true, limit: RAW_BODY_MAX_BYTES, inflate: false })(request, response, (error?: unknown) => {
        if (error) {
          writeParseError(response, error);
          return;
        }
        next();
      });
      return;
    }
    json({ limit: JSON_BODY_MAX_BYTES })(request, response, (error?: unknown) => {
      if (error) {
        writeParseError(response, error);
        return;
      }
      urlencoded({ extended: false })(request, response, (parseError?: unknown) => {
        if (parseError) {
          writeParseError(response, parseError);
          return;
        }
        next();
      });
    });
  }
}

function writeParseError(response: ServerResponse, error: unknown): void {
  if (response.headersSent) {
    return;
  }
  const status = clientStatus(error);
  const tooLarge = status === 413;
  response.statusCode = tooLarge ? 413 : 400;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify({
    error: tooLarge
      ? { code: "FILE_TOO_LARGE", message: "The request is too large." }
      : { code: "INVALID_REQUEST", message: "The request is invalid." },
  }));
}

function clientStatus(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as { status?: unknown; statusCode?: unknown };
  const status = typeof record.status === "number" ? record.status : record.statusCode;
  return typeof status === "number" ? status : undefined;
}

function requestPathname(url: string): string {
  return url.split("?", 1)[0] ?? "";
}

// Case and a trailing slash do not make a different path. An absolute-form target uses only its path.
export function normalizeRawBodyPath(path: string): string {
  let value = path;
  if (value.length > 1 && value.endsWith("/")) {
    value = value.slice(0, -1);
  }
  return value.toLowerCase();
}

function rawBodyRequestPath(request: IncomingMessage): string {
  // Express matches parseurl(req).pathname, then may trim that prefix off req.url
  // before a route middleware runs. originalUrl still has the path it matched.
  const pathname = parseurl.original(request)?.pathname ?? "";
  return normalizeRawBodyPath(pathname);
}

function isIdentityEncoding(request: IncomingMessage): boolean {
  const header = request.headers["content-encoding"];
  const values = Array.isArray(header) ? header : header === undefined ? [] : [header];
  const codings = values.flatMap((value) => value.split(",")).map((value) => value.trim().toLowerCase()).filter((value) => value.length > 0);
  return codings.every((coding) => coding === "identity");
}

function writeUnsupportedEncoding(response: ServerResponse): void {
  if (response.headersSent) {
    return;
  }
  response.statusCode = 415;
  response.setHeader("Content-Type", "application/json; charset=utf-8");
  response.setHeader("X-Content-Type-Options", "nosniff");
  response.setHeader("Cache-Control", "no-store");
  response.end(JSON.stringify({
    error: { code: "UNSUPPORTED_FILE_TYPE", message: "The content encoding is not supported." },
  }));
}

function isAuthPath(url: string): boolean {
  const path = requestPathname(url);
  return path === "/api/auth" || path.startsWith("/api/auth/");
}

function isMcpPath(url: string): boolean {
  const path = requestPathname(url).toLowerCase();
  return path === "/mcp";
}
