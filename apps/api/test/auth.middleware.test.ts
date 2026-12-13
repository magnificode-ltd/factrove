import "reflect-metadata";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Controller, Module, Post, Req, type MiddlewareConsumer, type NestModule } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import express from "express";
import { describe, expect, it } from "vitest";
import {
  BetterAuthMiddleware,
  JSON_BODY_MAX_BYTES,
  RAW_BODY_MAX_BYTES,
} from "../src/auth/auth.middleware.js";

type BodyReport =
  | { kind: "buffer"; base64: string }
  | { kind: "parsed"; body: unknown }
  | { kind: "unread"; base64: string };

async function withMiddleware(paths: readonly string[], run: (baseUrl: string) => Promise<void>): Promise<void> {
  const middleware = new BetterAuthMiddleware(paths);
  const app = express();
  app.use((request, response, next) => {
    middleware.use(request, response, next);
  });
  app.use((request, response) => {
    const body = request.body as unknown;
    if (Buffer.isBuffer(body)) {
      response.status(200).json({ kind: "buffer", base64: body.toString("base64") } satisfies BodyReport);
      return;
    }
    if (body !== undefined) {
      response.status(200).json({ kind: "parsed", body } satisfies BodyReport);
      return;
    }
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(Buffer.from(chunk));
    });
    request.on("end", () => {
      response.status(200).json({ kind: "unread", base64: Buffer.concat(chunks).toString("base64") } satisfies BodyReport);
    });
  });
  const server = createServer(app);
  await listen(server);
  const address = server.address() as AddressInfo;
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await closeServer(server);
  }
}

function listen(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

describe("request body parsing", () => {
  const rawBytes = Buffer.from([0x00, 0xff, 0x7b, 0x22, 0x61, 0x22, 0x3a, 0x31, 0x7d, 0x0a]);

  it("keeps the exact bytes on a raw path, including the size limit", async () => {
    await withMiddleware(["/hooks/raw"], async (baseUrl) => {
      const kept = await fetch(`${baseUrl}/hooks/raw?x=1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBytes,
      });
      expect(kept.status).toBe(200);
      expect(await kept.json()).toEqual({ kind: "buffer", base64: rawBytes.toString("base64") });

      const atLimit = Buffer.alloc(RAW_BODY_MAX_BYTES, 0x61);
      const limited = await fetch(`${baseUrl}/hooks/raw`, { method: "POST", body: atLimit });
      expect(limited.status).toBe(200);
      const limitedBody = await limited.json() as BodyReport;
      expect(limitedBody).toMatchObject({ kind: "buffer" });
      if (limitedBody.kind === "buffer") {
        expect(Buffer.from(limitedBody.base64, "base64")).toEqual(atLimit);
      }

      const tooLarge = await fetch(`${baseUrl}/hooks/raw`, {
        method: "POST",
        body: Buffer.alloc(RAW_BODY_MAX_BYTES + 1, 0x62),
      });
      expect(tooLarge.status).toBe(413);
      expect(await tooLarge.json()).toEqual({
        error: { code: "FILE_TOO_LARGE", message: "The request is too large." },
      });
    });
  });

  it("parses other paths as JSON and leaves auth and mcp bodies unread", async () => {
    await withMiddleware(["/hooks/raw"], async (baseUrl) => {
      const parsed = await fetch(`${baseUrl}/api/v1/artifacts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ a: 1 }),
      });
      expect(parsed.status).toBe(200);
      expect(await parsed.json()).toEqual({ kind: "parsed", body: { a: 1 } });

      const form = await fetch(`${baseUrl}/api/v1/artifacts`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "a=1&b=2",
      });
      expect(form.status).toBe(200);
      expect(await form.json()).toEqual({ kind: "parsed", body: { a: "1", b: "2" } });

      const nested = await fetch(`${baseUrl}/hooks/raw/extra`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nested: true }),
      });
      expect(nested.status).toBe(200);
      expect(await nested.json()).toEqual({ kind: "parsed", body: { nested: true } });

      const invalid = await fetch(`${baseUrl}/api/v1/artifacts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{",
      });
      expect(invalid.status).toBe(400);
      expect(await invalid.json()).toEqual({
        error: { code: "INVALID_REQUEST", message: "The request is invalid." },
      });

      const oversized = Buffer.from(`{"a":"${"x".repeat(JSON_BODY_MAX_BYTES)}"}`);
      const tooLarge = await fetch(`${baseUrl}/api/v1/artifacts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: oversized,
      });
      expect(tooLarge.status).toBe(413);
      expect(await tooLarge.json()).toEqual({
        error: { code: "FILE_TOO_LARGE", message: "The request is too large." },
      });

      const authBody = Buffer.from('{"email":"a@example.com"}');
      const auth = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: authBody,
      });
      expect(auth.status).toBe(200);
      expect(await auth.json()).toEqual({ kind: "unread", base64: authBody.toString("base64") });

      const mcpBody = Buffer.from('{"jsonrpc":"2.0"}');
      const mcp = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: mcpBody,
      });
      expect(mcp.status).toBe(200);
      expect(await mcp.json()).toEqual({ kind: "unread", base64: mcpBody.toString("base64") });
    });
  });

  it("matches a raw path case-insensitively, with a trailing slash, and from an absolute-form URL", async () => {
    await withMiddleware(["/hooks/raw"], async (baseUrl) => {
      const upper = await fetch(`${baseUrl}/Hooks/Raw`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: rawBytes,
      });
      expect(upper.status).toBe(200);
      expect(await upper.json()).toEqual({ kind: "buffer", base64: rawBytes.toString("base64") });

      const slash = await fetch(`${baseUrl}/hooks/raw/`, {
        method: "POST",
        body: rawBytes,
      });
      expect(slash.status).toBe(200);
      expect(await slash.json()).toEqual({ kind: "buffer", base64: rawBytes.toString("base64") });

      const absolute = await sendRaw(baseUrl, "http://example.com/Hooks/Raw/?x=1", rawBytes, {
        "content-type": "application/json",
      });
      expect(absolute.status).toBe(200);
      expect(absolute.json).toEqual({ kind: "buffer", base64: rawBytes.toString("base64") });

      const nested = await fetch(`${baseUrl}/hooks/raw/extra`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ nested: true }),
      });
      expect(nested.status).toBe(200);
      expect(await nested.json()).toEqual({ kind: "parsed", body: { nested: true } });
    });
  });

  it("rejects a content encoding other than identity and does not decompress it", async () => {
    await withMiddleware(["/hooks/raw"], async (baseUrl) => {
      const gzipBody = Buffer.from([0x1f, 0x8b, 0x08, 0x00]);
      for (const encoding of ["gzip", "GZIP", "deflate", "identity, gzip"]) {
        const rejected = await fetch(`${baseUrl}/hooks/raw`, {
          method: "POST",
          headers: { "content-encoding": encoding },
          body: gzipBody,
        });
        expect(rejected.status, encoding).toBe(415);
        expect(await rejected.json()).toEqual({
          error: { code: "UNSUPPORTED_FILE_TYPE", message: "The content encoding is not supported." },
        });
      }

      const identity = await fetch(`${baseUrl}/hooks/raw`, {
        method: "POST",
        headers: { "content-encoding": "identity" },
        body: gzipBody,
      });
      expect(identity.status).toBe(200);
      expect(await identity.json()).toEqual({ kind: "buffer", base64: gzipBody.toString("base64") });
    });
  });

  it("keeps the raw body on the Nest route Express selects for an absolute-form URL", async () => {
    const moduleRef = await Test.createTestingModule({ imports: [RawHookModule] }).compile();
    const app = moduleRef.createNestApplication({ bodyParser: false, logger: false });
    await app.listen(0, "127.0.0.1");
    const baseUrl = await app.getUrl();
    try {
      const matched = await sendRaw(baseUrl, "http://example.com/hooks/raw?x=1", rawBytes, {
        "content-type": "application/json",
      });
      expect(matched.status).toBe(201);
      expect(matched.json).toEqual({ kind: "buffer", base64: rawBytes.toString("base64") });

      const dotSegment = await sendRaw(baseUrl, "http://example.com/hooks/foo/../raw", Buffer.from('{"a":1}'), {
        "content-type": "application/json",
      });
      expect(dotSegment.status).toBe(404);
    } finally {
      await app.close();
    }
  });
});

@Controller()
class RawHookController {
  @Post("hooks/raw")
  take(@Req() request: { body?: unknown }): { kind: string; base64?: string } {
    const body = request.body;
    if (!Buffer.isBuffer(body)) {
      return { kind: "other" };
    }
    return { kind: "buffer", base64: body.toString("base64") };
  }
}

@Module({ controllers: [RawHookController] })
class RawHookModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply((request: IncomingMessage, response: ServerResponse, next: (error?: unknown) => void) => {
      rawHookMiddleware.use(request, response, next);
    }).forRoutes("{*path}");
  }
}

const rawHookMiddleware = new BetterAuthMiddleware(["/hooks/raw"]);

function sendRaw(
  baseUrl: string,
  path: string,
  body: Buffer,
  headers: Record<string, string>,
): Promise<{ status: number; json: unknown }> {
  const url = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: url.hostname,
      port: url.port,
      method: "POST",
      path,
      headers: { ...headers, "content-length": body.length },
    }, (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: response.statusCode ?? 0, json: JSON.parse(text) as unknown });
      });
    });
    request.on("error", reject);
    request.end(body);
  });
}
