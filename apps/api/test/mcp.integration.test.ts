import "reflect-metadata";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { DESTRUCTIVE_FACTROVE_TOOLS, FACTROVE_TOOL_NAMES } from "../src/mcp/mcp-annotations.js";
import { UNTRUSTED_CONTENT_NOTICE } from "../src/mcp/mcp-content.js";
import { MCP_JSON_BODY_MAX_BYTES } from "../src/mcp/mcp-http.js";
import { PrismaService } from "../src/database/prisma.service.js";
import { seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import { MAX_UPLOAD_BYTES } from "../src/rendering/html-policy.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, BlobNotFoundError, type BlobStore } from "../src/storage/blob-store.js";
import { createUserWithApiKey, signUp, TEST_AUTH_SECRET, type ApiKeyUser } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));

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
  apiKeyRateLimitPerMinute: 100_000,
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

describe("MCP endpoint", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let app: INestApplication;
  let baseUrl = "";
  let prisma: PrismaService;
  let owner: ApiKeyUser & { organizationId: string };
  let otherOrg: ApiKeyUser & { organizationId: string };
  let teammate: ApiKeyUser & { organizationId: string };

  beforeAll(async () => {
    process.env.BETTER_AUTH_SECRET = TEST_AUTH_SECRET;
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    const seeder = new PrismaClient();
    await seeder.$connect();
    try {
      await seedLocalIdentities(seeder);
    } finally {
      await seeder.$disconnect();
    }
    app = await createApp(config);
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    prisma = app.get(PrismaService);
    owner = await createUserWithApiKey(prisma, {
      email: "mcp-owner@example.com",
      name: "MCP Owner",
      keyName: "owner",
    });
    otherOrg = await createUserWithApiKey(prisma, {
      email: "mcp-other@example.com",
      name: "MCP Other",
      keyName: "other",
    });
    teammate = await createUserWithApiKey(prisma, {
      email: "mcp-team@example.com",
      name: "MCP Team",
      keyName: "team",
      organizationId: owner.organizationId,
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

  it("rejects a missing, invalid, or revoked key and a cookie without a key", async () => {
    const missing = await rpc(baseUrl, undefined, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual({ error: { code: "UNAUTHENTICATED", message: "Sign in to continue." } });

    const invalid = await rpc(baseUrl, "ftrv_not-a-real-key", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(invalid.status).toBe(401);
    expect(invalid.text).not.toContain("ftrv_not-a-real-key");

    const session = await signUp(baseUrl, {
      email: "mcp-cookie@example.com",
      password: "cookie-password-1",
      name: "Cookie",
    });
    const cookieOnly = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        ...mcpHeaders,
        cookie: session.cookie,
        origin: "http://localhost:3000",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(cookieOnly.status).toBe(401);
    expect(await cookieOnly.json()).toEqual({ error: { code: "UNAUTHENTICATED", message: "Sign in to continue." } });

    const withCookie = await rpc(baseUrl, owner.apiKey, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      cookie: session.cookie,
    });
    expect(withCookie.status).toBe(200);
    expect(toolNames(withCookie.body)).toEqual(FACTROVE_TOOL_NAMES);

    const revokedUser = await createUserWithApiKey(prisma, {
      email: "mcp-revoked@example.com",
      name: "Revoked",
      keyName: "revoked",
    });
    await prisma.apikey.update({ where: { id: revokedUser.keyId }, data: { enabled: false } });
    const revoked = await rpc(baseUrl, revokedUser.apiKey, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(revoked.status).toBe(401);
    expect(revoked.text).not.toContain(revokedUser.apiKey);
  });

  it("rejects a browser origin that is not this instance", async () => {
    const rejected = await rpc(baseUrl, owner.apiKey, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      origin: "https://evil.example",
    });
    expect(rejected.status).toBe(403);
    expect(rejected.body).toEqual({ error: { code: "FORBIDDEN", message: "This request origin is not allowed." } });
    expect(rejected.text).not.toContain(owner.apiKey);

    const opaque = await rpc(baseUrl, owner.apiKey, { jsonrpc: "2.0", id: 1, method: "tools/list" }, {
      origin: "null",
    });
    expect(opaque.status).toBe(403);
  });

  it("lists tools with destructive hints and strict object schemas", async () => {
    const listed = await rpc(baseUrl, owner.apiKey, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(listed.status).toBe(200);
    expect(listed.text).not.toContain(owner.apiKey);
    const tools = toolDefinitions(listed.body);
    expect(tools.map((tool) => tool.name)).toEqual(FACTROVE_TOOL_NAMES);
    for (const tool of tools) {
      expect(tool.annotations?.openWorldHint).toBe(false);
      expect(tool.inputSchema?.additionalProperties).toBe(false);
      expect(tool.outputSchema?.type).toBe("object");
    }
    const destructive = tools.filter((tool) => tool.annotations?.destructiveHint === true).map((tool) => tool.name);
    expect(destructive).toEqual(DESTRUCTIVE_FACTROVE_TOOLS);
    const replace = tools.find((tool) => tool.name === "factrove_replace_content");
    expect(replace?.description).toMatch(/Confirm with the user/);
    expect(tools.find((tool) => tool.name === "factrove_get")?.annotations?.readOnlyHint).toBe(true);
  });

  it("exposes help resources and no prompts", async () => {
    const listed = await rpc(baseUrl, owner.apiKey, { jsonrpc: "2.0", id: 2, method: "resources/list" });
    const resources = ((listed.body as { result?: { resources?: Array<{ uri: string }> } }).result?.resources ?? []);
    expect(resources.map((resource) => resource.uri).sort()).toEqual([
      "factrove://help/cli",
      "factrove://help/configuration",
    ]);
    const cliRead = await rpc(baseUrl, owner.apiKey, {
      jsonrpc: "2.0",
      id: 3,
      method: "resources/read",
      params: { uri: "factrove://help/cli" },
    });
    const cliText = JSON.stringify((cliRead.body as { result?: unknown }).result ?? {});
    expect(cliText).toContain("factrove project init");
    expect(cliText).toContain("factrove.json");
    expect(cliText).toContain("has no secrets");
    expect(cliText).toContain("open a PR");
    expect(cliText).toContain("tech_spec");
    expect(cliText).not.toContain(owner.apiKey);

    const read = await rpc(baseUrl, owner.apiKey, {
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "factrove://help/configuration" },
    });
    const text = JSON.stringify((read.body as { result?: unknown }).result ?? {});
    expect(text).toContain("FACTROVE_MCP_ENABLED");
    expect(text).not.toContain(owner.apiKey);

    const prompts = await rpc(baseUrl, owner.apiKey, { jsonrpc: "2.0", id: 5, method: "prompts/list" });
    const promptList = (prompts.body as { result?: { prompts?: unknown[] } }).result?.prompts;
    expect(promptList ?? []).toEqual([]);
  });

  it("runs each tool and keeps another organization's artifact hidden", async () => {
    const uploaded = await call(baseUrl, owner.apiKey, "factrove_upload", {
      content: "<p>Hello agent</p>",
      format: "html",
      name: "MCP notes",
      type: "tech_spec",
    });
    expect(uploaded.isError).toBeUndefined();
    const artifact = uploaded.structured as {
      id: string;
      name: string;
      type: string;
      access: string;
      format: string;
      viewer_url: string;
    };
    expect(artifact).toMatchObject({
      name: "MCP notes",
      type: "tech_spec",
      access: "private",
      format: "html",
    });
    expect(artifact.viewer_url).toBe(`http://localhost:3000/artifacts/${artifact.id}`);

    const context = await call(baseUrl, owner.apiKey, "factrove_get_current_auth_context", {});
    expect(context.structured).toEqual({
      api_origin: "http://localhost:3001",
      public_base_url: "http://localhost:3000",
      user: { id: owner.userId, name: "MCP Owner" },
      organization: { id: owner.organizationId, name: "MCP Owner" },
    });

    const mine = await call(baseUrl, owner.apiKey, "factrove_list", {});
    const mineItems = (mine.structured as { items: Array<{ id: string }> }).items;
    expect(mineItems.map((item) => item.id)).toContain(artifact.id);
    const orgList = await call(baseUrl, owner.apiKey, "factrove_list", { view: "org" });
    expect((orgList.structured as { items: Array<{ id: string }> }).items.map((item) => item.id)).not.toContain(artifact.id);

    const hidden = await call(baseUrl, otherOrg.apiKey, "factrove_get", { id: artifact.id });
    expect(hidden.isError).toBe(true);
    expect(hidden.structured).toEqual({ code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." });
    expect(hidden.text).not.toContain(otherOrg.apiKey);

    const got = await call(baseUrl, owner.apiKey, "factrove_get", { id: artifact.id });
    const content = got.structured as {
      content: string;
      total_bytes: number;
      sha256: string;
      next_offset_bytes: number | null;
      untrusted: boolean;
      format: string;
    };
    expect(content.format).toBe("html");
    expect(content.content).toBe("<p>Hello agent</p>");
    expect(content.untrusted).toBe(true);
    expect(content.next_offset_bytes).toBeNull();
    expect(content.sha256).toBe(createHash("sha256").update("<p>Hello agent</p>").digest("hex"));
    expect(content.total_bytes).toBe(Buffer.byteLength("<p>Hello agent</p>"));
    expect(got.text).toContain(UNTRUSTED_CONTENT_NOTICE);

    const markdown = await call(baseUrl, owner.apiKey, "factrove_get", { id: artifact.id, format: "markdown" });
    const converted = markdown.structured as { format: string; content: string; untrusted: boolean };
    expect(converted.format).toBe("markdown");
    expect(converted.content).toContain("Hello agent");
    expect(converted.untrusted).toBe(true);

    const paged = await call(baseUrl, owner.apiKey, "factrove_get", {
      id: artifact.id,
      max_bytes: 4,
      offset_bytes: 0,
    });
    const page = paged.structured as { content: string; next_offset_bytes: number; sha256: string };
    expect(page.content).toBe("<p>H");
    expect(page.sha256).toBe(content.sha256);
    const rest = await call(baseUrl, owner.apiKey, "factrove_get", {
      id: artifact.id,
      max_bytes: 65536,
      offset_bytes: page.next_offset_bytes,
    });
    expect((rest.structured as { content: string }).content).toBe("ello agent</p>");

    const replaced = await call(baseUrl, owner.apiKey, "factrove_replace_content", {
      id: artifact.id,
      content: "<p>Replaced</p>",
      format: "html",
      name: "MCP notes revised",
    });
    expect(replaced.structured).toMatchObject({ id: artifact.id, name: "MCP notes revised", format: "html" });
    const afterReplace = await call(baseUrl, owner.apiKey, "factrove_get", { id: artifact.id });
    expect((afterReplace.structured as { content: string }).content).toBe("<p>Replaced</p>");

    const renamed = await call(baseUrl, owner.apiKey, "factrove_rename", { id: artifact.id, name: "Final notes" });
    expect(renamed.structured).toMatchObject({ id: artifact.id, name: "Final notes" });

    const shared = await call(baseUrl, owner.apiKey, "factrove_share", { id: artifact.id });
    const share = shared.structured as { shared: boolean; share_url: string; password_protected: boolean };
    expect(share.shared).toBe(true);
    expect(share.password_protected).toBe(false);
    expect(share.share_url).toContain(`/share/${artifact.id}/`);
    const again = await call(baseUrl, owner.apiKey, "factrove_share", { id: artifact.id });
    expect(again.structured).toEqual(share);

    const protectedShare = await fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
      headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ password: "open sesame 42" }),
    });
    expect(protectedShare.status).toBe(200);
    const kept = await call(baseUrl, owner.apiKey, "factrove_share", { id: artifact.id });
    expect(kept.structured).toMatchObject({ share_url: share.share_url, password_protected: true });

    const cleared = await call(baseUrl, owner.apiKey, "factrove_remove_share_password", { id: artifact.id });
    expect(cleared.structured).toMatchObject({ share_url: share.share_url, password_protected: false, shared: true });
    const alreadyClear = await call(baseUrl, owner.apiKey, "factrove_remove_share_password", { id: artifact.id });
    expect(alreadyClear.structured).toMatchObject({ password_protected: false, shared: true });

    const revoked = await call(baseUrl, owner.apiKey, "factrove_revoke_share", { id: artifact.id });
    expect(revoked.structured).toEqual({ shared: false, share_url: null, password_protected: false });

    const sharedWithOrg = await call(baseUrl, owner.apiKey, "factrove_upload", {
      content: "<p>Org</p>",
      format: "html",
      name: "Org note",
      access: "org_shared",
    });
    const orgArtifact = sharedWithOrg.structured as { id: string; access: string };
    expect(orgArtifact.access).toBe("org_shared");
    const teammateRead = await call(baseUrl, teammate.apiKey, "factrove_get", { id: orgArtifact.id });
    expect((teammateRead.structured as { content?: string }).content).toBe("<p>Org</p>");
    const outsider = await call(baseUrl, otherOrg.apiKey, "factrove_get", { id: orgArtifact.id });
    expect(outsider.structured).toEqual({ code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." });

    const removed = await call(baseUrl, owner.apiKey, "factrove_delete", { id: artifact.id });
    expect(removed.structured).toEqual({ id: artifact.id, deleted: true });
    const gone = await call(baseUrl, owner.apiKey, "factrove_get", { id: artifact.id });
    expect(gone.structured).toEqual({ code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." });
  });

  it("rejects unknown fields, empty content, a NUL byte, and oversized content", async () => {
    const before = await call(baseUrl, owner.apiKey, "factrove_list", { view: "mine" });
    const beforeCount = (before.structured as { items: unknown[] }).items.length;
    const extra = await call(baseUrl, owner.apiKey, "factrove_upload", {
      content: "<p>nope</p>",
      format: "html",
      path: "/tmp/secret.html",
    });
    expect(extra.isError).toBe(true);
    expect(extra.text).toMatch(/Invalid arguments/);
    const listed = await call(baseUrl, owner.apiKey, "factrove_list", { view: "mine" });
    expect((listed.structured as { items: unknown[] }).items).toHaveLength(beforeCount);
    expect(JSON.stringify(listed.structured)).not.toContain("/tmp/secret.html");

    const empty = await call(baseUrl, owner.apiKey, "factrove_upload", { content: "", format: "html" });
    expect(empty.isError).toBe(true);
    expect(empty.structured).toMatchObject({ code: "INVALID_REQUEST" });

    const nul = await call(baseUrl, owner.apiKey, "factrove_upload", { content: "a\u0000b", format: "html" });
    expect(nul.isError).toBe(true);
    expect(nul.structured).toEqual({ code: "INVALID_REQUEST", message: "The file contains a NUL byte." });

    const tooBig = await call(baseUrl, owner.apiKey, "factrove_upload", {
      content: "a".repeat(MAX_UPLOAD_BYTES + 1),
      format: "html",
    });
    expect(tooBig.isError).toBe(true);
    expect(tooBig.structured).toEqual({ code: "FILE_TOO_LARGE", message: "The file exceeds the 10 MiB limit." });
  });

  it("rejects a JSON body larger than the MCP limit", async () => {
    const status = await postDeclaredLength(baseUrl, owner.apiKey, MCP_JSON_BODY_MAX_BYTES + 1);
    expect(status).toBe(413);
  });

  it("allows MCP-Protocol-Version on a preflight from the instance origin", async () => {
    const preflight = await fetch(`${baseUrl}/mcp`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:3000",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,accept,authorization,mcp-protocol-version",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(headerNames(preflight.headers.get("access-control-allow-headers"))).toContain("mcp-protocol-version");

    const product = await fetch(`${baseUrl}/api/v1/artifacts`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:3000",
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type,accept,authorization,mcp-protocol-version",
      },
    });
    expect(headerNames(product.headers.get("access-control-allow-headers"))).not.toContain("mcp-protocol-version");
  });

  it("returns 405 for GET and 404 when the endpoint is disabled", async () => {
    const get = await fetch(`${baseUrl}/mcp`, { headers: { authorization: `Bearer ${owner.apiKey}` } });
    expect(get.status).toBe(405);

    const disabled = await createApp({ ...config, mcpEnabled: false });
    await disabled.listen(0, "127.0.0.1");
    try {
      const url = await disabled.getUrl();
      const response = await fetch(`${url}/mcp`, {
        method: "POST",
        headers: { ...mcpHeaders, authorization: `Bearer ${owner.apiKey}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: { code: "INVALID_REQUEST", message: "Not found." } });
      const anonymous = await fetch(`${url}/mcp`, { method: "POST" });
      expect(anonymous.status).toBe(404);
    } finally {
      await disabled.close();
    }
  });
});

type RpcResult = {
  status: number;
  body: unknown;
  text: string;
};

async function rpc(
  baseUrl: string,
  apiKey: string | undefined,
  message: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<RpcResult> {
  const headers: Record<string, string> = { ...mcpHeaders, ...extraHeaders };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const response = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify(message),
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text) as unknown;
  } catch {
    body = text;
  }
  if (apiKey) {
    expect(text).not.toContain(apiKey);
  }
  return { status: response.status, body, text };
}

type ToolCall = {
  isError?: boolean;
  structured?: unknown;
  text: string;
  rpcError?: unknown;
};

async function call(baseUrl: string, apiKey: string, name: string, args: Record<string, unknown>): Promise<ToolCall> {
  const response = await rpc(baseUrl, apiKey, {
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name, arguments: args },
  });
  expect(response.status).toBe(200);
  const body = response.body as {
    error?: unknown;
    result?: { isError?: boolean; structuredContent?: unknown; content?: Array<{ text?: string }> };
  };
  return {
    isError: body.result?.isError,
    structured: body.result?.structuredContent,
    text: body.result?.content?.map((block) => block.text ?? "").join("\n") ?? "",
    rpcError: body.error,
  };
}

function headerNames(value: string | null): string[] {
  return (value ?? "").split(",").map((name) => name.trim().toLowerCase()).filter((name) => name.length > 0);
}

function toolNames(body: unknown): string[] {
  return toolDefinitions(body).map((tool) => tool.name);
}

function toolDefinitions(body: unknown): Array<{
  name: string;
  description?: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
  inputSchema?: { additionalProperties?: boolean };
  outputSchema?: { type?: string };
}> {
  const result = body as { result?: { tools?: unknown[] } };
  return (result.result?.tools ?? []) as Array<{
    name: string;
    description?: string;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean };
    inputSchema?: { additionalProperties?: boolean };
    outputSchema?: { type?: string };
  }>;
}

function postDeclaredLength(baseUrl: string, apiKey: string, length: number): Promise<number> {
  const url = new URL("/mcp", baseUrl);
  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname,
      method: "POST",
      headers: {
        ...mcpHeaders,
        authorization: `Bearer ${apiKey}`,
        "content-length": String(length),
      },
    }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end("{}");
  });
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
    async delete(objectKey) {
      objects.delete(objectKey);
    },
  };
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register()] })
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
