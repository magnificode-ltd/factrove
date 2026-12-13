import "reflect-metadata";
import { execFile } from "node:child_process";
import { Agent, request as httpRequest } from "node:http";
import { Logger, type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { API_KEY_EXPIRES_IN_30_DAYS } from "@factrove/contracts";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { MCP_JSON_BODY_MAX_BYTES, mcpBatchTooLargeMessage } from "../src/mcp/mcp-http.js";
import { PrismaService } from "../src/database/prisma.service.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, BlobNotFoundError, type BlobStore } from "../src/storage/blob-store.js";
import { createSessionApiKey, createUserWithApiKey, signUpWithApiKey, TEST_AUTH_SECRET, type SignedInUser } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));
const LIMIT = 2;

const config: ApiConfig = {
  host: "127.0.0.1",
  port: 3001,
  webOrigin: "http://localhost:3000",
  apiPublicOrigin: "http://localhost:3001",
  publicBaseUrl: "http://localhost:3000",
  authSecret: TEST_AUTH_SECRET,
  authCookieDomain: null,
  trustedProxies: [],
  shareTokenKey: null,
  turnstileSecret: null,
  mcpEnabled: true,
  apiKeyRateLimitPerMinute: LIMIT,
  emailTransport: "log",
  emailFromAddress: "library@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  emailLogFullLinks: false,
  brevoApiKey: null,
  smtp: null,
};

const mcpHeaders = {
  accept: "application/json, text/event-stream",
  "content-type": "application/json",
};

describe("API key request limits", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let app: INestApplication;
  let baseUrl = "";
  let prisma: PrismaService;
  let owner: SignedInUser;

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = TEST_AUTH_SECRET;
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    app = await createApp(config);
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    prisma = app.get(PrismaService);
    owner = await signUpWithApiKey(baseUrl, {
      email: "limits-owner@example.com",
      password: "limits-password-1",
      name: "Limits Owner",
      keyName: "owner",
    });
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
    if (isolated) {
      await dropIsolatedDatabase(isolated);
    }
    if (previousDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  it("logs one API-key request and leaves the secret out of the log", async () => {
    const lines = await captureLogs(async () => {
      const response = await callTool(baseUrl, owner.apiKey, "factrove_get_current_auth_context");
      expect(response.status).toBe(200);
      expect(response.text).not.toContain(owner.apiKey);
    });
    const logged = lines.join("\n");
    expect(logged).not.toContain(owner.apiKey);
    expect(logged.toLowerCase()).not.toContain("authorization");
    expect(logged).not.toContain("Bearer");
    const line = lines.find((entry) => entry.includes("api_key_request") && entry.includes(owner.keyId));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line ?? "") as {
      keyId: string;
      keyStart: string;
      organizationId: string;
      route: string;
      statusCode: number;
      durationMs: number;
    };
    expect(parsed).toMatchObject({
      keyId: owner.keyId,
      keyStart: owner.prefix,
      organizationId: owner.organizationId,
      route: "factrove_get_current_auth_context",
      statusCode: 200,
    });
    expect(parsed.durationMs).toBeGreaterThanOrEqual(0);
    expect(parsed.keyStart).not.toBe(owner.apiKey);
  });

  it("returns 429 with Retry-After after the per-key limit and does not limit a session", async () => {
    const limited = await createSessionApiKey(baseUrl, owner.cookie, "limited");
    const statuses: number[] = [];
    let last: Response | undefined;
    for (let attempt = 0; attempt < LIMIT + 1; attempt += 1) {
      last = await callTool(baseUrl, limited.apiKey, "factrove_get_current_auth_context");
      statuses.push(last.status);
      expect(last.text).not.toContain(limited.apiKey);
    }
    expect(statuses.slice(0, LIMIT).every((status) => status === 200)).toBe(true);
    expect(last?.status).toBe(429);
    expect(last?.headers.get("retry-after")).toMatch(/^[1-9][0-9]*$/);
    expect(JSON.parse(last?.text ?? "")).toEqual({
      error: { code: "RATE_LIMITED", message: "Too many requests for this API key." },
    });

    const rest = await fetch(`${baseUrl}/api/v1/context`, {
      headers: { authorization: `Bearer ${limited.apiKey}` },
    });
    expect(rest.status).toBe(429);
    expect(rest.headers.get("retry-after")).toMatch(/^[1-9][0-9]*$/);
    expect(await rest.text()).not.toContain(limited.apiKey);

    for (let attempt = 0; attempt < LIMIT + 1; attempt += 1) {
      const session = await fetch(`${baseUrl}/api/v1/context`, { headers: { cookie: owner.cookie } });
      expect(session.status).toBe(200);
    }

    const fresh = await createSessionApiKey(baseUrl, owner.cookie, "fresh");
    const other = await callTool(baseUrl, fresh.apiKey, "factrove_get_current_auth_context");
    expect(other.status).toBe(200);
  });

  it("refuses a JSON-RPC batch larger than the per-minute limit", async () => {
    const key = await createSessionApiKey(baseUrl, owner.cookie, "oversize-batch");
    const batch = [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "factrove_list", arguments: {} } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "factrove_get_current_auth_context", arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "factrove_list", arguments: {} } },
    ];
    const response = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { ...mcpHeaders, authorization: `Bearer ${key.apiKey}` },
      body: JSON.stringify(batch),
    });
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(response.headers.get("retry-after")).toBeNull();
    expect(JSON.parse(text)).toEqual({
      error: { code: "INVALID_REQUEST", message: mcpBatchTooLargeMessage(LIMIT) },
    });
    expect(text).not.toContain(key.apiKey);

    const single = await callTool(baseUrl, key.apiKey, "factrove_get_current_auth_context");
    expect(single.status).toBe(200);
  });

  it("throttles a JSON-RPC batch that fits the limit but not the remaining allowance", async () => {
    const key = await createSessionApiKey(baseUrl, owner.cookie, "remainder-batch");
    const first = await callTool(baseUrl, key.apiKey, "factrove_list");
    expect(first.status).toBe(200);
    const batch = [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "factrove_list", arguments: {} } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "factrove_get_current_auth_context", arguments: {} } },
    ];
    const lines = await captureLogs(async () => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${key.apiKey}` },
        body: JSON.stringify(batch),
      });
      const text = await response.text();
      expect(response.status).toBe(429);
      expect(response.headers.get("retry-after")).toMatch(/^[1-9][0-9]*$/);
      expect(JSON.parse(text)).toEqual({
        error: { code: "RATE_LIMITED", message: "Too many requests for this API key." },
      });
      expect(text).not.toContain(key.apiKey);
    });
    const logged = lines.join("\n");
    expect(logged).not.toContain(key.apiKey);
    const line = lines.find((entry) => entry.includes("api_key_request") && entry.includes(key.keyId));
    const parsed = JSON.parse(line ?? "") as { route: string; statusCode: number };
    expect(parsed.statusCode).toBe(429);
    expect(parsed.route).toBe("factrove_list,factrove_get_current_auth_context");

    const rest = await fetch(`${baseUrl}/api/v1/context`, {
      headers: { authorization: `Bearer ${key.apiKey}` },
    });
    expect(rest.status).toBe(429);
  });

  it("counts rejected MCP requests and then limits REST for the same key", async () => {
    const cases: Array<{ name: string; send: (apiKey: string) => Promise<number> }> = [
      {
        name: "method",
        send: (apiKey) => mcpStatus(baseUrl, apiKey, { method: "GET" }),
      },
      {
        name: "type",
        send: (apiKey) => mcpStatus(baseUrl, apiKey, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "{}",
        }),
      },
      {
        name: "json",
        send: (apiKey) => mcpStatus(baseUrl, apiKey, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{",
        }),
      },
      {
        name: "length",
        send: (apiKey) => declaredLengthStatus(baseUrl, apiKey, MCP_JSON_BODY_MAX_BYTES + 1),
      },
    ];
    const expected = [405, 415, 400, 413];
    for (const [index, entry] of cases.entries()) {
      const key = await createSessionApiKey(baseUrl, owner.cookie, `reject-${entry.name}`);
      for (let attempt = 0; attempt < LIMIT + 1; attempt += 1) {
        let status = 0;
        try {
          status = await entry.send(key.apiKey);
        } catch (error) {
          throw new Error(`${entry.name} attempt ${attempt} failed: ${error instanceof Error ? error.message : "request failed"}`, { cause: error });
        }
        expect(status, `${entry.name} ${attempt}`).toBe(attempt < LIMIT ? expected[index] : 429);
      }
      const rest = await fetch(`${baseUrl}/api/v1/context`, {
        headers: { authorization: `Bearer ${key.apiKey}` },
      });
      expect(rest.status).toBe(429);
      expect(await rest.text()).not.toContain(key.apiKey);
    }
  });

  it("logs the route pattern when an artifact id is not a UUID", async () => {
    const key = await createSessionApiKey(baseUrl, owner.cookie, "route-pattern");
    const planted = "sk_test_secretvalue.ada@example.com";
    const lines = await captureLogs(async () => {
      const response = await fetch(`${baseUrl}/api/v1/artifacts/${encodeURIComponent(planted)}/content`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${key.apiKey}`,
          "content-type": "application/json",
        },
        body: "{}",
      });
      expect(response.status).toBe(400);
      const text = await response.text();
      expect(text).not.toContain(planted);
      expect(text).not.toContain("ada@example.com");
    });
    const logged = lines.join("\n");
    expect(logged).not.toContain(planted);
    expect(logged).not.toContain("sk_test_secretvalue");
    expect(logged).not.toContain("ada@example.com");
    expect(logged).not.toContain("ada%40example.com");
    expect(logged).not.toContain(key.apiKey);
    const line = lines.find((entry) => entry.includes("api_key_request") && entry.includes(key.keyId));
    const parsed = JSON.parse(line ?? "") as { route: string; statusCode: number };
    expect(parsed.statusCode).toBe(400);
    expect(parsed.route).toBe("PUT /api/v1/artifacts/:id/content");
  });

  it("logs a fixed category when the protocol version header is rejected", async () => {
    const key = await createSessionApiKey(baseUrl, owner.cookie, "protocol-version");
    const planted = "sk_test_secretvalue.ada@example.com";
    const lines = await captureLogs(async () => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: {
          ...mcpHeaders,
          authorization: `Bearer ${key.apiKey}`,
          "mcp-protocol-version": planted,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(400);
    });
    const logged = lines.join("\n");
    expect(logged).toContain("mcp_unsupported_protocol_version");
    expect(logged).not.toContain(planted);
    expect(logged).not.toContain("sk_test_secretvalue");
    expect(logged).not.toContain("ada@example.com");
    expect(logged).not.toContain(key.apiKey);
  });

  it("logs an unknown JSON-RPC method as other", async () => {
    const key = await createSessionApiKey(baseUrl, owner.cookie, "unknown-method");
    const planted = "planted-method-value-not-a-tool";
    const lines = await captureLogs(async () => {
      const response = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${key.apiKey}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: planted }),
      });
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain(key.apiKey);
    });
    const logged = lines.join("\n");
    expect(logged).not.toContain(planted);
    expect(logged).not.toContain(key.apiKey);
    const line = lines.find((entry) => entry.includes("api_key_request") && entry.includes(key.keyId));
    const parsed = JSON.parse(line ?? "") as { route: string };
    expect(parsed.route).toBe("other");
  });

  it("rejects an expired key and keeps a key with no stored expiry", async () => {
    const existing = await createUserWithApiKey(prisma, {
      email: "limits-existing@example.com",
      name: "Existing",
      keyName: "existing",
    });
    const open = await fetch(`${baseUrl}/api/v1/context`, {
      headers: { authorization: `Bearer ${existing.apiKey}` },
    });
    expect(open.status).toBe(200);

    await prisma.apikey.update({
      where: { id: existing.keyId },
      data: { expiresAt: new Date(Date.now() - 60_000) },
    });
    const expired = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        ...mcpHeaders,
        authorization: `Bearer ${existing.apiKey}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const text = await expired.text();
    expect(expired.status).toBe(401);
    expect(text).toContain("UNAUTHENTICATED");
    expect(text).not.toContain(existing.apiKey);
  });

  it("defaults a new key to 90 days and accepts 30 days or no expiry", async () => {
    const omitted = await createKey(baseUrl, owner.cookie, { name: "ninety" });
    expect(omitted.status).toBe(200);
    expect(lifetimeMs(omitted.body.expiresAt)).toBeGreaterThan(89 * 24 * 60 * 60 * 1000);
    expect(lifetimeMs(omitted.body.expiresAt)).toBeLessThanOrEqual(90 * 24 * 60 * 60 * 1000 + 60_000);

    const month = await createKey(baseUrl, owner.cookie, { name: "thirty", expiresIn: API_KEY_EXPIRES_IN_30_DAYS });
    expect(month.status).toBe(200);
    expect(lifetimeMs(month.body.expiresAt)).toBeGreaterThan(29 * 24 * 60 * 60 * 1000);
    expect(lifetimeMs(month.body.expiresAt)).toBeLessThanOrEqual(30 * 24 * 60 * 60 * 1000 + 60_000);

    const forever = await createKey(baseUrl, owner.cookie, { name: "forever", expiresIn: null });
    expect(forever.status).toBe(200);
    expect(forever.body.expiresAt).toBeNull();

    const rejected = await createKey(baseUrl, owner.cookie, { name: "week", expiresIn: 7 * 24 * 60 * 60 });
    expect(rejected.status).toBe(400);
    expect(rejected.text).toContain("expiresIn must be");

    const listed = await fetch(`${baseUrl}/api/auth/api-key/list`, { headers: { cookie: owner.cookie } });
    expect(listed.status).toBe(200);
    const body = await listed.json() as { apiKeys: Array<{ id: string; expiresAt: string | null }> };
    expect(body.apiKeys.find((item) => item.id === omitted.body.id)?.expiresAt).toBe(omitted.body.expiresAt);
    expect(body.apiKeys.find((item) => item.id === forever.body.id)?.expiresAt).toBeNull();
    expect(JSON.stringify(body)).not.toContain(omitted.body.key ?? "");
  });
});

async function mcpStatus(
  baseUrl: string,
  apiKey: string,
  input: { method: string; headers?: Record<string, string>; body?: string },
): Promise<number> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: input.method,
    headers: {
      authorization: `Bearer ${apiKey}`,
      accept: "application/json, text/event-stream",
      ...input.headers,
    },
    body: input.body,
  });
  await response.arrayBuffer();
  return response.status;
}

function declaredLengthStatus(baseUrl: string, apiKey: string, length: number): Promise<number> {
  const url = new URL("/mcp", baseUrl);
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      agent: new Agent({ keepAlive: false }),
      headers: {
        ...mcpHeaders,
        connection: "close",
        authorization: `Bearer ${apiKey}`,
        "content-length": String(length),
      },
    }, (response) => {
      settled = true;
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", (error) => {
      if (!settled) {
        reject(error);
      }
    });
    request.end("{}");
  });
}

async function callTool(baseUrl: string, apiKey: string, name: string): Promise<Response & { text: string }> {
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: {
      ...mcpHeaders,
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: {} },
    }),
  });
  const text = await response.text();
  return Object.assign(response, { text });
}

async function createKey(
  baseUrl: string,
  cookie: string,
  body: { name: string; expiresIn?: number | null },
): Promise<{ status: number; text: string; body: { id?: string; key?: string; expiresAt?: string | null } }> {
  const response = await fetch(`${baseUrl}/api/auth/api-key/create`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie,
      origin: "http://localhost:3000",
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  let parsed: { id?: string; key?: string; expiresAt?: string | null } = {};
  try {
    parsed = JSON.parse(text) as { id?: string; key?: string; expiresAt?: string | null };
  } catch {
    parsed = {};
  }
  return { status: response.status, text, body: parsed };
}

function lifetimeMs(value: string | null | undefined): number {
  return new Date(value ?? 0).getTime() - Date.now();
}

async function captureLogs(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const methods = ["log", "error", "warn", "debug", "verbose", "fatal"] as const;
  const originals = new Map<(typeof methods)[number], (...args: unknown[]) => unknown>();
  for (const method of methods) {
    const original = Logger.prototype[method] as (...args: unknown[]) => unknown;
    originals.set(method, original);
    Logger.prototype[method] = function (message: unknown, ...rest: unknown[]) {
      lines.push(String(message));
      for (const extra of rest) {
        if (typeof extra === "string" || typeof extra === "number") {
          lines.push(String(extra));
        }
      }
      return original.apply(this, [message, ...rest]);
    } as typeof Logger.prototype.log;
  }
  const stdout = process.stdout.write.bind(process.stdout);
  const stderr = process.stderr.write.bind(process.stderr);
  const record = (chunk: unknown) => {
    lines.push(typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8"));
  };
  process.stdout.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
    record(chunk);
    return stdout(chunk as never, ...(args as never[]));
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array, ...args: unknown[]) => {
    record(chunk);
    return stderr(chunk as never, ...(args as never[]));
  }) as typeof process.stderr.write;
  try {
    await run();
  } finally {
    for (const method of methods) {
      const original = originals.get(method);
      if (original) {
        Logger.prototype[method] = original as typeof Logger.prototype.log;
      }
    }
    process.stdout.write = stdout as typeof process.stdout.write;
    process.stderr.write = stderr as typeof process.stderr.write;
  }
  return lines;
}

async function createApp(appConfig: ApiConfig): Promise<INestApplication> {
  const objects = new Map<string, Uint8Array>();
  const store: BlobStore = {
    async put(input) {
      objects.set(input.objectKey, Uint8Array.from(input.body));
    },
    async get(objectKey) {
      const body = objects.get(objectKey);
      if (!body) {
        throw new BlobNotFoundError(objectKey);
      }
      return { body: (async function* stream() { yield body; })() };
    },
    async exists(objectKey) {
      return objects.has(objectKey);
    },
    async delete(objectKey) {
      objects.delete(objectKey);
    },
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(API_CONFIG)
    .useValue(appConfig)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
    .compile();
  const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  configureHttpApp(application);
  await application.init();
  return application;
}
