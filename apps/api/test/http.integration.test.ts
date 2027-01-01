import "reflect-metadata";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { Agent, request as httpRequest } from "node:http";
import { connect as openTcp, type Socket } from "node:net";
import { getActiveResourcesInfo } from "node:process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Prisma, PrismaClient } from "@prisma/client";
import {
  apiErrorSchema,
  artifactEnvelopeSchema,
  artifactListEnvelopeSchema,
  contextEnvelopeSchema,
  healthEnvelopeSchema,
  publicArtifactEnvelopeSchema,
  publicUnlockEnvelopeSchema,
  shareEnvelopeSchema,
  type ArtifactDto,
} from "@factrove/contracts";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CONTENT_GRANT_TTL_SECONDS, mintContentGrant } from "../src/auth/content-grant.js";
import { REJECT_DEADLINE_MS } from "../src/controllers/html-upload.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { AppModule } from "../src/app.module.js";
import { PrismaService } from "../src/database/prisma.service.js";
import { ArtifactsRepository } from "../src/database/repositories/artifacts.repository.js";
import { claimLocalArtifacts } from "../src/database/seed/claim-local-artifacts.js";
import { localOrganizationFixture, localUserFixture, seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import { API_CONFIG, readApiConfig, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, BlobNotFoundError, BlobStoreUnavailableError, type BlobStore } from "../src/storage/blob-store.js";
import { withMarkdownConversionSlot } from "../src/rendering/convert-html-to-markdown.js";
import { markdownContentSecurityPolicy, MAX_UPLOAD_BYTES, renderedMarkdownContentSecurityPolicy } from "../src/rendering/html-policy.js";
import { ARGON2_VERIFY_LIMIT } from "../src/sharing/argon2-gate.js";
import {
  PasswordAttemptLimiter,
  PASSWORD_ATTEMPT_MAX_KEYS,
  PASSWORD_ATTEMPT_WINDOW_MS,
  PASSWORD_ATTEMPTS_PER_CLIENT,
  PASSWORD_ATTEMPTS_PER_SHARE,
  SHARE_DELAY_MAX_MS,
  VERIFY_ATTEMPTS_PER_MINUTE,
} from "../src/sharing/password-attempt-limit.js";
import { browserOrigins } from "../src/sharing/public-origin.js";
import { SHARE_TICKET_MAX_USES } from "../src/sharing/share-grant.js";
import { createShareToken, hashShareToken } from "../src/sharing/share-link.js";
import { deriveShareTokenKey, encryptShareToken } from "../src/sharing/share-token-cipher.js";
import { addMembership, addOwnedOrganization, createUserWithApiKey, signUp, signUpInOrganization, signUpWithApiKey, TEST_AUTH_SECRET, type SignedInUser } from "./auth-session.js";
import { createIsolatedDatabase, dropIsolatedDatabase, type IsolatedDatabase } from "./isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("..", import.meta.url));
const fixturePath = fileURLToPath(new URL("../../../fixtures/hello.html", import.meta.url));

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
  google: null,
  mcpEnabled: false,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "library@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  emailLogFullLinks: false,
  brevoApiKey: null,
  smtp: null,
};

let ownerApiKey = "";

class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();
  failPut = false;
  putThenFail = false;
  putError: Error | undefined;
  failGet = false;
  failDelete = false;
  throwAfterDelete = false;
  holdNextDelete = false;
  deleteEntered: Promise<void> = Promise.resolve();
  private deleteHold: Promise<void> = Promise.resolve();
  private releaseDeleteHold: (() => void) | null = null;
  private markDeleteEntered: (() => void) | null = null;
  throwBeforeChunk = false;
  interruptAfterFirstChunk = false;
  pauseAfterFirstByte = false;
  bodyPaused: Promise<void> = Promise.resolve();
  private releasePausedBody: (() => void) | null = null;
  private markBodyPaused: (() => void) | null = null;

  armBodyPause(): void {
    this.pauseAfterFirstByte = true;
    this.bodyPaused = new Promise((resolve) => {
      this.markBodyPaused = resolve;
    });
  }

  continueBody(): void {
    this.releasePausedBody?.();
    this.releasePausedBody = null;
  }

  async put(input: { objectKey: string; body: Uint8Array; contentType: string }): Promise<void> {
    if (this.putError) {
      throw this.putError;
    }
    if (this.failPut) {
      throw new BlobStoreUnavailableError("Object storage is unavailable");
    }
    this.objects.set(input.objectKey, Uint8Array.from(input.body));
    if (this.putThenFail) {
      throw new BlobStoreUnavailableError("Object storage is unavailable");
    }
  }

  async get(objectKey: string): Promise<{ body: AsyncIterable<Uint8Array> }> {
    if (this.failGet) {
      throw new BlobStoreUnavailableError("Object storage is unavailable");
    }
    const stored = this.objects.get(objectKey);
    if (!stored) {
      throw new BlobNotFoundError(objectKey);
    }
    if (this.throwBeforeChunk) {
      return {
        body: (async function* failed() {
          throw new BlobStoreUnavailableError("Object storage is unavailable");
        })(),
      };
    }
    if (this.interruptAfterFirstChunk) {
      return {
        body: (async function* interrupted() {
          yield stored.subarray(0, 1);
          throw new BlobStoreUnavailableError("Object storage is unavailable");
        })(),
      };
    }
    if (this.pauseAfterFirstByte) {
      this.pauseAfterFirstByte = false;
      const snapshot = Uint8Array.from(stored);
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.releasePausedBody = release;
      const mark = this.markBodyPaused;
      return {
        body: (async function* paused() {
          yield snapshot.subarray(0, 1);
          mark?.();
          await gate;
          if (snapshot.byteLength > 1) {
            yield snapshot.subarray(1);
          }
        })(),
      };
    }
    const midpoint = Math.ceil(stored.byteLength / 2);
    const head = stored.subarray(0, midpoint);
    const tail = stored.subarray(midpoint);
    return {
      body: (async function* split() {
        yield head;
        if (tail.byteLength > 0) {
          yield tail;
        }
      })(),
    };
  }

  armDeleteHold(): void {
    this.holdNextDelete = true;
    this.deleteEntered = new Promise((resolve) => {
      this.markDeleteEntered = resolve;
    });
    this.deleteHold = new Promise((resolve) => {
      this.releaseDeleteHold = resolve;
    });
  }

  releaseDelete(): void {
    this.releaseDeleteHold?.();
    this.releaseDeleteHold = null;
  }

  async delete(objectKey: string): Promise<void> {
    if (this.holdNextDelete) {
      this.holdNextDelete = false;
      const mark = this.markDeleteEntered;
      this.markDeleteEntered = null;
      mark?.();
      await this.deleteHold;
    }
    if (this.failDelete) {
      throw new BlobStoreUnavailableError("Object storage is unavailable");
    }
    this.objects.delete(objectKey);
    if (this.throwAfterDelete) {
      this.throwAfterDelete = false;
      throw new BlobStoreUnavailableError("Object storage is unavailable");
    }
  }

  reset(): void {
    this.continueBody();
    this.markBodyPaused?.();
    this.objects.clear();
    this.failPut = false;
    this.putThenFail = false;
    this.putError = undefined;
    this.releaseDelete();
    this.markDeleteEntered?.();
    this.markDeleteEntered = null;
    this.failGet = false;
    this.failDelete = false;
    this.throwAfterDelete = false;
    this.holdNextDelete = false;
    this.deleteEntered = Promise.resolve();
    this.deleteHold = Promise.resolve();
    this.throwBeforeChunk = false;
    this.interruptAfterFirstChunk = false;
    this.pauseAfterFirstByte = false;
    this.releasePausedBody = null;
    this.markBodyPaused = null;
    this.bodyPaused = Promise.resolve();
  }
}

describe("API configuration", () => {
  it("binds to loopback and the local origins by default", () => {
    const defaults = readApiConfig({ BETTER_AUTH_SECRET: TEST_AUTH_SECRET });
    expect(defaults.host).toBe("127.0.0.1");
    expect(defaults.port).toBe(3001);
    expect(defaults.webOrigin).toBe("http://localhost:3000");
    expect(defaults.apiPublicOrigin).toBe("http://localhost:3001");
    expect(defaults.publicBaseUrl).toBe("http://localhost:3000");
    expect(defaults.authSecret).toBe(TEST_AUTH_SECRET);
    expect(defaults.authCookieDomain).toBeNull();
    expect(defaults.trustedProxies).toEqual([]);
    expect(defaults.shareTokenKey).toBeNull();
    expect(defaults.turnstileSecret).toBeNull();
    expect(defaults.mcpEnabled).toBe(false);
    expect(defaults.apiKeyRateLimitPerMinute).toBe(600);
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      FACTROVE_MCP_ENABLED: "true",
    }).mcpEnabled).toBe(true);
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      FACTROVE_MCP_ENABLED: " TRUE ",
    }).mcpEnabled).toBe(true);
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      FACTROVE_MCP_ENABLED: "false",
    }).mcpEnabled).toBe(false);
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      API_KEY_RATE_LIMIT_PER_MINUTE: "1200",
    }).apiKeyRateLimitPerMinute).toBe(1200);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      API_KEY_RATE_LIMIT_PER_MINUTE: "0",
    })).toThrow(/API_KEY_RATE_LIMIT_PER_MINUTE/);
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      TURNSTILE_SECRET_KEY: "  ",
    }).turnstileSecret).toBeNull();
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      TURNSTILE_SECRET_KEY: "  siteverify-secret  ",
    }).turnstileSecret).toBe("siteverify-secret");
    expect(defaults.emailTransport).toBe("log");
    expect(defaults.emailFromAddress).toBe("no-reply@localhost");
    expect(defaults.emailFromName).toBe("Factrove");
    expect(defaults.emailLogoUrl).toBeNull();
    expect(defaults.brevoApiKey).toBeNull();
    expect(defaults.smtp).toBeNull();
  });

  it("accepts a parent domain that covers both origins", () => {
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      AUTH_COOKIE_DOMAIN: ".Factrove.Example.com",
      WEB_ORIGIN: "https://app.factrove.example.com",
      API_PUBLIC_ORIGIN: "https://api.factrove.example.com",
    }).authCookieDomain).toBe("factrove.example.com");
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      TRUSTED_PROXIES: " 10.0.0.0/8, 192.168.1.10 ",
    }).trustedProxies).toEqual(["10.0.0.0/8", "192.168.1.10"]);
  });

  it("rejects a cookie domain or proxy list the browser or limiter would mishandle", () => {
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      AUTH_COOKIE_DOMAIN: "https://example.com",
    })).toThrow(/AUTH_COOKIE_DOMAIN/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      AUTH_COOKIE_DOMAIN: "127.0.0.1",
      WEB_ORIGIN: "http://127.0.0.1:3000",
      API_PUBLIC_ORIGIN: "http://127.0.0.1:3001",
    })).toThrow(/IP address/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      AUTH_COOKIE_DOMAIN: "co.uk",
      WEB_ORIGIN: "https://app.co.uk",
      API_PUBLIC_ORIGIN: "https://api.co.uk",
    })).toThrow(/public suffix/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      AUTH_COOKIE_DOMAIN: "example.com",
    })).toThrow(/WEB_ORIGIN/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      SHARE_TOKEN_KEY: "too-short",
    })).toThrow(/SHARE_TOKEN_KEY/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      TRUSTED_PROXIES: "10.0.0.0/99",
    })).toThrow(/TRUSTED_PROXIES/);
  });

  it("rejects a short auth secret", () => {
    expect(() => readApiConfig({ BETTER_AUTH_SECRET: "short" })).toThrow(/BETTER_AUTH_SECRET/);
  });

  it("rejects an origin that includes a path", () => {
    expect(() => readApiConfig({ WEB_ORIGIN: "http://localhost:3000/app" })).toThrow(/WEB_ORIGIN/);
  });

  it("defaults the public base URL to WEB_ORIGIN and accepts localhost or a domain", () => {
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      WEB_ORIGIN: "http://localhost:3000",
    }).publicBaseUrl).toBe("http://localhost:3000");
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      WEB_ORIGIN: "http://localhost:3000",
      PUBLIC_BASE_URL: "http://localhost:4000",
    }).publicBaseUrl).toBe("http://localhost:4000");
    const published = readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      WEB_ORIGIN: "https://app.factrove.example.com",
      API_PUBLIC_ORIGIN: "https://api.factrove.example.com",
      PUBLIC_BASE_URL: "https://factrove.example.com",
      AUTH_COOKIE_DOMAIN: "factrove.example.com",
      SHARE_TOKEN_KEY: "dedicated-share-token-key-value-here",
    });
    expect(published.publicBaseUrl).toBe("https://factrove.example.com");
    expect(published.shareTokenKey).toBe("dedicated-share-token-key-value-here");
    expect(browserOrigins(published.webOrigin, published.publicBaseUrl)).toEqual([
      "https://factrove.example.com",
      "https://app.factrove.example.com",
    ]);
    expect(readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      WEB_ORIGIN: "https://app.factrove.example.com",
      API_PUBLIC_ORIGIN: "https://api.factrove.example.com",
      PUBLIC_BASE_URL: "https://Factrove.Example.com/",
      AUTH_COOKIE_DOMAIN: "factrove.example.com",
    }).publicBaseUrl).toBe("https://factrove.example.com");
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      PUBLIC_BASE_URL: "https://library.example.com",
    })).toThrow(/same host/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      WEB_ORIGIN: "http://127.0.0.1:3000",
      API_PUBLIC_ORIGIN: "http://127.0.0.1:3001",
      PUBLIC_BASE_URL: "http://localhost:3000",
    })).toThrow(
      "Use the same host for WEB_ORIGIN and PUBLIC_BASE_URL. A cookie domain cannot cover localhost or an IP address.",
    );
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      WEB_ORIGIN: "https://app.factrove.example.com",
      API_PUBLIC_ORIGIN: "https://api.factrove.example.com",
      PUBLIC_BASE_URL: "https://share.factrove.example.com",
    })).toThrow(/Set AUTH_COOKIE_DOMAIN/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      WEB_ORIGIN: "https://app.factrove.example.com",
      API_PUBLIC_ORIGIN: "https://api.factrove.example.com",
      PUBLIC_BASE_URL: "https://other.example",
      AUTH_COOKIE_DOMAIN: "factrove.example.com",
    })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      PUBLIC_BASE_URL: "https://library.example.com/share",
    })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      PUBLIC_BASE_URL: "https://library.example.com/?share=1",
    })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      PUBLIC_BASE_URL: "https://library.example.com/#share",
    })).toThrow(/PUBLIC_BASE_URL/);
    expect(() => readApiConfig({
      BETTER_AUTH_SECRET: TEST_AUTH_SECRET,
      PUBLIC_BASE_URL: "ftp://library.example.com",
    })).toThrow(/PUBLIC_BASE_URL/);
  });
});

describe("HTTP API", () => {
  const store = new MemoryBlobStore();
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let app: INestApplication;
  let baseUrl = "";
  let prisma: PrismaService;
  let owner: SignedInUser;
  let ownerMemberId = "";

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

    app = await createApp(config, store);
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();
    prisma = app.get(PrismaService);
    owner = await signUpInOrganization(baseUrl, prisma, {
      email: "owner@example.invalid",
      password: "owner-password-1",
      name: "Owner",
      keyName: "tests",
    }, localOrganizationFixture.id);
    ownerMemberId = (await prisma.member.findFirstOrThrow({
      where: { userId: owner.userId, organizationId: localOrganizationFixture.id },
      select: { id: true },
    })).id;
    ownerApiKey = owner.apiKey;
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

  beforeEach(async () => {
    store.reset();
    await prisma.artifact.deleteMany();
    await prisma.user.deleteMany({ where: { id: { notIn: [localUserFixture.id, owner.userId] } } });
  });

  it("reports health without a session and context for the API key owner", async () => {
    const health = await ownerFetch(`${baseUrl}/api/v1/health`);
    expect(health.status).toBe(200);
    expect(healthEnvelopeSchema.parse(await health.json())).toEqual({ status: "ok" });

    const anonymous = await globalThis.fetch(`${baseUrl}/api/v1/context?userId=someone-else`);
    expect(anonymous.status).toBe(401);
    expect(await errorOf(anonymous)).toEqual({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });

    const context = await ownerFetch(`${baseUrl}/api/v1/context`, {
      headers: { authorization: `Bearer ${owner.apiKey}` },
    });
    expect(context.status).toBe(200);
    expect(contextEnvelopeSchema.parse(await context.json())).toEqual({
      user: { id: owner.userId, name: "Owner" },
      organization: { id: localOrganizationFixture.id, name: localOrganizationFixture.name },
    });
  });

  it("uploads a private artifact by default and keeps configured urls", async () => {
    const bytes = new TextEncoder().encode("<p>你好\r\n</p><script>1</script>");
    const response = await postFile(baseUrl, "notes/hello.HTML", bytes);
    expect(response.status).toBe(201);
    const body = artifactEnvelopeSchema.parse(await response.json());
    expect(body.artifact.accessType).toBe("private");
    expect(body.artifact.organizationId).toBe(localOrganizationFixture.id);
    expect(body.artifact.creatorUserId).toBe(owner.userId);
    expect(body.artifact.mimeType).toBe("text/html");
    expect(body.artifact.filename).toBe(`${body.artifact.id}.html`);
    expect(body.artifact.name).toBe("hello");
    expect(body.artifact.sizeBytes).toBe(bytes.byteLength);
    expect(body.artifact.viewerUrl).toBe(`http://localhost:3000/artifacts/${body.artifact.id}`);
    expectPlainContentUrl(body.artifact.contentUrl, body.artifact.id);
    const storedRow = await prisma.artifact.findUniqueOrThrow({ where: { id: body.artifact.id } });
    expect(storedRow.objectKey.startsWith(`${body.artifact.id}/`)).toBe(true);
    expect(storedRow.objectKey.endsWith(".html")).toBe(true);
    expect(storedRow.contentRevision).toBe(0);
    expect(Buffer.from(store.objects.get(storedRow.objectKey) ?? new Uint8Array())).toEqual(Buffer.from(bytes));

    const listed = await ownerFetch(`${baseUrl}/api/v1/artifacts`);
    expect(listed.status).toBe(200);
    expect(listed.headers.get("cache-control")).toContain("no-store");
    const list = artifactListEnvelopeSchema.parse(await listed.json());
    expect(list.items.map((item) => item.id)).toEqual([body.artifact.id]);
    expectPlainContentUrl(list.items[0]?.contentUrl ?? "", body.artifact.id);

    const detailResponse = await ownerFetch(`${baseUrl}/api/v1/artifacts/${body.artifact.id}`);
    expect(detailResponse.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await detailResponse.json()).artifact).toEqual(body.artifact);

    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${body.artifact.id}/content`);
    expect(content.status).toBe(200);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(bytes));
    expectHtmlHeaders(content.headers);
  });

  it("mints a short HTML grant only for a session detail read", async () => {
    const bytes = new TextEncoder().encode("<p>grant</p>");
    const artifact = await upload(baseUrl, "grant.html", bytes);
    expectPlainContentUrl(artifact.contentUrl, artifact.id);

    const apiDetail = artifactEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`)).json(),
    );
    expect(apiDetail.artifact.contentUrl).toBe(artifact.contentUrl);

    const sessionDetail = artifactEnvelopeSchema.parse(await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { cookie: owner.cookie },
    })).json());
    expectGrantedContentUrl(sessionDetail.artifact.contentUrl, artifact.id);

    const grantedUrl = new URL(sessionDetail.artifact.contentUrl);
    const granted = await globalThis.fetch(new URL(`${grantedUrl.pathname}${grantedUrl.search}`, baseUrl));
    expect(granted.status).toBe(200);
    expect(Buffer.from(await granted.arrayBuffer())).toEqual(Buffer.from(bytes));

    const markdownUrl = new URL(grantedUrl);
    markdownUrl.searchParams.set("format", "markdown");
    const markdown = await globalThis.fetch(new URL(`${markdownUrl.pathname}${markdownUrl.search}`, baseUrl));
    expect(markdown.status).toBe(404);
    expect(await errorOf(markdown)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });

    const expiredToken = mintContentGrant(
      {
        artifactId: artifact.id,
        userId: owner.userId,
        sessionId: "expired-session",
        contentRevision: 0,
      },
      TEST_AUTH_SECRET,
      Date.now() - (CONTENT_GRANT_TTL_SECONDS + 120) * 1000,
    );
    const expired = await globalThis.fetch(
      `${baseUrl}/api/v1/artifacts/${artifact.id}/content?access=${encodeURIComponent(expiredToken)}`,
    );
    expect(expired.status).toBe(404);

    const withHeader = await globalThis.fetch(new URL(`${grantedUrl.pathname}${grantedUrl.search}`, baseUrl), {
      headers: { "x-api-key": owner.apiKey },
    });
    expect(withHeader.status).toBe(404);
  });

  it("rejects a content grant after the member is removed", async () => {
    const bytes = new TextEncoder().encode("<p>member-grant</p>");
    const artifact = await upload(baseUrl, "member-grant.html", bytes, { accessType: "org_shared" });
    const userId = randomUUID();
    const now = new Date();
    await prisma.user.create({
      data: {
        id: userId,
        name: "Member",
        email: "member-grant@example.invalid",
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    });
    await addMembership(prisma, userId, owner.organizationId);
    const sessionId = await insertLiveSession(prisma, userId);
    const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const token = mintContentGrant({
      artifactId: artifact.id,
      userId,
      sessionId,
      contentRevision: stored.contentRevision,
    }, TEST_AUTH_SECRET);
    const contentUrl = `${baseUrl}/api/v1/artifacts/${artifact.id}/content?access=${encodeURIComponent(token)}`;
    const granted = await globalThis.fetch(contentUrl);
    expect(granted.status).toBe(200);
    expect(Buffer.from(await granted.arrayBuffer())).toEqual(Buffer.from(bytes));

    await prisma.member.deleteMany({
      where: { userId, organizationId: owner.organizationId },
    });
    const revoked = await globalThis.fetch(contentUrl);
    expect(revoked.status).toBe(404);
    expect(await errorOf(revoked)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });
  });

  it("rejects a content grant after the issuing session is deleted", async () => {
    const bytes = new TextEncoder().encode("<p>session-grant</p>");
    const artifact = await upload(baseUrl, "session-grant.html", bytes);
    const sessionId = await insertLiveSession(prisma, owner.userId);
    const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const token = mintContentGrant({
      artifactId: artifact.id,
      userId: owner.userId,
      sessionId,
      contentRevision: stored.contentRevision,
    }, TEST_AUTH_SECRET);
    const contentUrl = `${baseUrl}/api/v1/artifacts/${artifact.id}/content?access=${encodeURIComponent(token)}`;
    const granted = await globalThis.fetch(contentUrl);
    expect(granted.status).toBe(200);
    expect(Buffer.from(await granted.arrayBuffer())).toEqual(Buffer.from(bytes));

    await prisma.session.deleteMany({ where: { id: sessionId } });
    const revoked = await globalThis.fetch(contentUrl);
    expect(revoked.status).toBe(404);
    expect(await errorOf(revoked)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });
    const ownerDetail = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { cookie: owner.cookie },
    });
    expect(ownerDetail.status).toBe(200);
  });

  it("rejects a content grant after the content revision changes", async () => {
    const original = new TextEncoder().encode("<p>revision-before</p>");
    const next = new TextEncoder().encode("<p>revision-after</p>");
    const artifact = await upload(baseUrl, "revision-grant.html", original);
    const before = artifactEnvelopeSchema.parse(await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { cookie: owner.cookie },
    })).json());
    expectGrantedContentUrl(before.artifact.contentUrl, artifact.id);
    const granted = await fetchContentUrl(baseUrl, before.artifact.contentUrl);
    expect(granted.status).toBe(200);
    expect(Buffer.from(await granted.arrayBuffer())).toEqual(Buffer.from(original));

    const replaced = await putContent(baseUrl, artifact.id, "after.html", next);
    expect(replaced.status).toBe(200);
    const stale = await fetchContentUrl(baseUrl, before.artifact.contentUrl);
    expect(stale.status).toBe(404);
    expect(await errorOf(stale)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });

    const after = artifactEnvelopeSchema.parse(await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { cookie: owner.cookie },
    })).json());
    const fresh = await fetchContentUrl(baseUrl, after.artifact.contentUrl);
    expect(fresh.status).toBe(200);
    expect(Buffer.from(await fresh.arrayBuffer())).toEqual(Buffer.from(next));
  });

  it("preserves fixture bytes for an htm upload under a html object key", async () => {
    const bytes = new Uint8Array(await readFile(fixturePath));
    const response = await postFile(baseUrl, "hello.htm", bytes);
    expect(response.status).toBe(201);
    const artifact = artifactEnvelopeSchema.parse(await response.json()).artifact;
    expect(artifact.filename).toBe(`${artifact.id}.html`);
    const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(stored.objectKey.startsWith(`${artifact.id}/`)).toBe(true);
    expect(stored.objectKey.endsWith(".html")).toBe(true);
    expect([...store.objects.keys()]).toEqual([stored.objectKey]);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(bytes));
  });

  it("preserves a utf-8 bom", async () => {
    const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, ...new TextEncoder().encode("<p>bom</p>")]);
    const artifact = await upload(baseUrl, "bom.html", bytes);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(bytes));
  });

  it("does not take artifact urls from the Host header", async () => {
    const artifact = await upload(baseUrl, "host.html", new TextEncoder().encode("<p>host</p>"));
    const detail = await getWithHost(`${baseUrl}/api/v1/artifacts/${artifact.id}`, "evil.example");
    expect(detail.status).toBe(200);
    const body = artifactEnvelopeSchema.parse(detail.json);
    expect(body.artifact.viewerUrl).toBe(`http://localhost:3000/artifacts/${artifact.id}`);
    expectPlainContentUrl(body.artifact.contentUrl, artifact.id);
  });

  it("hides a private artifact and its content from anonymous callers", async () => {
    const artifact = await upload(baseUrl, "private.html", new TextEncoder().encode("<p>private</p>"));
    const detail = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, { headers: {} });
    const content = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    const unknown = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000000`);
    expect(detail.status).toBe(404);
    expect(content.status).toBe(404);
    expect(await errorOf(detail)).toEqual(await errorOf(unknown));
    expect(detail.headers.get("www-authenticate")).toBeNull();
  });

  it("assigns pre-existing local artifacts to a signed-up account without changing their ids", async () => {
    const legacyPrivateId = "123e4567-e89b-42d3-a456-426614174098";
    const legacySharedId = "123e4567-e89b-42d3-a456-426614174099";
    await prisma.artifact.create({
      data: {
        id: legacyPrivateId,
        creatorUserId: localUserFixture.id,
        organizationId: localOrganizationFixture.id,
        accessType: "private",
        mimeType: "text/html",
        sizeBytes: 5,
        objectKey: `${legacyPrivateId}.html`,
        createdAt: new Date("2026-01-02T00:00:00.000Z"),
        uploadedAt: new Date("2026-01-02T00:00:00.000Z"),
      },
    });
    await prisma.artifact.create({
      data: {
        id: legacySharedId,
        creatorUserId: localUserFixture.id,
        organizationId: localOrganizationFixture.id,
        accessType: "org_shared",
        mimeType: "text/html",
        sizeBytes: 6,
        objectKey: `${legacySharedId}.html`,
        createdAt: new Date("2026-01-03T00:00:00.000Z"),
        uploadedAt: new Date("2026-01-03T00:00:00.000Z"),
      },
    });
    const kept = await upload(baseUrl, "kept.html", new TextEncoder().encode("<p>kept</p>"));

    const heir = await signUpWithApiKey(baseUrl, {
      email: "heir@example.invalid",
      password: "heir-password-1",
      name: "Heir",
      keyName: "upgrade",
    });
    const heirHeaders = { authorization: `Bearer ${heir.apiKey}` };

    const beforeMine = artifactListEnvelopeSchema.parse(
      await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts`, { headers: heirHeaders })).json(),
    );
    const beforeOrg = artifactListEnvelopeSchema.parse(
      await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts?view=org`, { headers: heirHeaders })).json(),
    );
    const beforeDetail = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${legacyPrivateId}`, { headers: heirHeaders });
    expect(beforeMine.items).toEqual([]);
    expect(beforeOrg.items).toEqual([]);
    expect(beforeDetail.status).toBe(404);
    expect(await errorOf(beforeDetail)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });

    const localSignIn = await globalThis.fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({ email: localUserFixture.email, password: "local-password-1" }),
    });
    const localSignUp = await globalThis.fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({
        email: localUserFixture.email,
        password: "local-password-1",
        name: "Local User",
      }),
    });
    expect(localSignIn.status).toBe(401);
    expect(localSignUp.status).toBe(422);
    await expect(claimLocalArtifacts(prisma, localUserFixture.email)).rejects.toThrow(
      "The seeded local user has no password.",
    );
    await expect(claimLocalArtifacts(prisma, "missing@example.invalid")).rejects.toThrow(
      "No account exists for missing@example.invalid.",
    );
    const passwordlessId = randomUUID();
    await prisma.user.create({
      data: {
        id: passwordlessId,
        name: "No Password",
        email: "nopass@example.invalid",
        emailVerified: false,
      },
    });
    await expect(claimLocalArtifacts(prisma, "nopass@example.invalid")).rejects.toThrow(
      "That account cannot sign in.",
    );

    const claimed = await claimLocalArtifacts(prisma, heir.email);
    expect(claimed).toMatchObject({
      userId: heir.userId,
      email: heir.email,
      artifactsClaimed: 2,
      membershipsAdded: 0,
    });
    expect(await prisma.member.count({ where: { userId: heir.userId } })).toBe(1);

    const afterMine = artifactListEnvelopeSchema.parse(
      await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts`, { headers: heirHeaders })).json(),
    );
    const afterOrg = artifactListEnvelopeSchema.parse(
      await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts?view=org`, { headers: heirHeaders })).json(),
    );
    expect(afterMine.items.map((item) => item.id)).toEqual([legacySharedId, legacyPrivateId]);
    expect(afterOrg.items.map((item) => item.id)).toEqual([legacySharedId]);

    const detail = artifactEnvelopeSchema.parse(
      await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${legacyPrivateId}`, { headers: heirHeaders })).json(),
    );
    expect(detail.artifact.id).toBe(legacyPrivateId);
    expect(detail.artifact.creatorUserId).toBe(heir.userId);
    expect(detail.artifact.viewerUrl).toBe(`http://localhost:3000/artifacts/${legacyPrivateId}`);
    const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: legacyPrivateId } });
    expect(stored.creatorUserId).toBe(heir.userId);
    expect(stored.organizationId).toBe(heir.organizationId);

    const ownerList = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts`)).json());
    expect(ownerList.items.map((item) => item.id)).toEqual([kept.id]);
    const anonymous = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${legacyPrivateId}`);
    expect(anonymous.status).toBe(404);

    const again = await claimLocalArtifacts(prisma, heir.email);
    expect(again.artifactsClaimed).toBe(0);
    expect(again.membershipsAdded).toBe(0);
    const still = await prisma.artifact.findUniqueOrThrow({ where: { id: legacySharedId } });
    expect(still.creatorUserId).toBe(heir.userId);
    expect(still.organizationId).toBe(heir.organizationId);
    expect(still.id).toBe(legacySharedId);
  });

  it("lists mine and org artifacts with the shared filters", async () => {
    await prisma.user.create({
      data: {
        id: "other-user",
        name: "Other User",
        email: "other@example.invalid",
        emailVerified: false,
      },
    });
    const repository = app.get(ArtifactsRepository);
    const otherSharedId = randomUUID();
    const otherPrivateId = randomUUID();
    await repository.create({
      id: otherSharedId,
      creatorUserId: "other-user",
      organizationId: localOrganizationFixture.id,
      accessType: "org_shared",
      mimeType: "text/html",
      sizeBytes: 1,
      uploadedAt: new Date("2026-02-01T00:00:00.000Z"),
    });
    await repository.create({
      id: otherPrivateId,
      creatorUserId: "other-user",
      organizationId: localOrganizationFixture.id,
      accessType: "private",
      mimeType: "text/html",
      sizeBytes: 1,
      uploadedAt: new Date("2026-02-02T00:00:00.000Z"),
    });

    const minePrivate = await upload(baseUrl, "mine.html", new TextEncoder().encode("<p>mine</p>"));
    const mineShared = await upload(baseUrl, "shared.html", new TextEncoder().encode("<p>shared</p>"), {
      accessType: "org_shared",
    });

    const mine = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts?view=mine`)).json());
    const org = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts?view=org`)).json());
    expect(mine.items.map((item) => item.id).sort()).toEqual([minePrivate.id, mineShared.id].sort());
    expect(org.items.map((item) => item.id).sort()).toEqual([mineShared.id, otherSharedId].sort());
    expect(org.items.map((item) => item.id)).not.toContain(minePrivate.id);
    expect(org.items.map((item) => item.id)).not.toContain(otherPrivateId);
    expect(mine.items.map((item) => item.id)).not.toContain(otherSharedId);
  });

  it("orders artifacts by creation time and then id descending", async () => {
    const older = await upload(baseUrl, "older.html", new TextEncoder().encode("<p>older</p>"));
    const newer = await upload(baseUrl, "newer.html", new TextEncoder().encode("<p>newer</p>"));
    await prisma.artifact.update({
      where: { id: older.id },
      data: { createdAt: new Date("2026-03-01T00:00:00.000Z") },
    });
    await prisma.artifact.update({
      where: { id: newer.id },
      data: { createdAt: new Date("2026-03-01T00:00:00.000Z") },
    });

    const listed = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts`)).json());
    const expected = [older.id, newer.id].sort((left, right) => (left < right ? 1 : -1));
    expect(listed.items.map((item) => item.id)).toEqual(expected);
  });

  it("rejects malformed uploads without inserting a row", async () => {
    const cases: Array<{ filename?: string; bytes: Uint8Array; fields?: Record<string, string>; status: number; code: string }> = [
      { bytes: new Uint8Array(), status: 400, code: "INVALID_REQUEST" },
      { filename: "empty.html", bytes: new Uint8Array(), status: 400, code: "INVALID_REQUEST" },
      { filename: "notes.txt", bytes: new TextEncoder().encode("<p>x</p>"), status: 415, code: "UNSUPPORTED_FILE_TYPE" },
      { filename: "bad.html", bytes: Uint8Array.from([0xff, 0xfe]), status: 400, code: "INVALID_REQUEST" },
    ];

    for (const entry of cases) {
      const response = entry.filename
        ? await postFile(baseUrl, entry.filename, entry.bytes, entry.fields)
        : await ownerFetch(`${baseUrl}/api/v1/artifacts`, { method: "POST" });
      expect(response.status).toBe(entry.status);
      expect((await errorOf(response)).code).toBe(entry.code);
    }

    const jsonResponse = await ownerFetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessType: "private" }),
    });
    expect(jsonResponse.status).toBe(400);
    expect((await errorOf(jsonResponse)).code).toBe("INVALID_REQUEST");

    const oversizedJson = await ownerFetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ padding: "x".repeat(200_000) }),
    });
    expect(oversizedJson.status).toBe(413);
    expect((await errorOf(oversizedJson)).code).toBe("FILE_TOO_LARGE");
    expect(oversizedJson.headers.get("content-type")).toContain("application/json");

    const extraFile = new FormData();
    extraFile.append("file", new Blob(["<p>a</p>"]), "a.html");
    extraFile.append("file", new Blob(["<p>b</p>"]), "b.html");
    const multiple = await ownerFetch(`${baseUrl}/api/v1/artifacts`, { method: "POST", body: extraFile });
    expect(multiple.status).toBe(400);
    expect((await errorOf(multiple)).message).toBe("Send exactly one file.");

    const wrongField = new FormData();
    wrongField.append("document", new Blob(["<p>a</p>"]), "a.html");
    const unexpected = await ownerFetch(`${baseUrl}/api/v1/artifacts`, { method: "POST", body: wrongField });
    expect(unexpected.status).toBe(400);

    const identity = await postFile(baseUrl, "owned.html", new TextEncoder().encode("<p>x</p>"), {
      creatorUserId: "someone-else",
      accessType: "private",
    });
    expect(identity.status).toBe(400);
    expect((await errorOf(identity)).message).toContain("assigned by the server");

    const access = await postFile(baseUrl, "bad-access.html", new TextEncoder().encode("<p>x</p>"), {
      accessType: "public",
    });
    expect(access.status).toBe(400);
    expect((await errorOf(access)).code).toBe("INVALID_REQUEST");

    expect(await prisma.artifact.count()).toBe(0);
    expect(store.objects.size).toBe(0);
  });

  it("returns 400 for a file part with no filename and keeps serving", async () => {
    const missingId = "00000000-0000-4000-8000-000000000099";
    const bodies = [
      ["----factrove-nofile", undefined],
      ["----factrove-emptyfile", ""],
    ] as const;
    for (const [boundary, filename] of bodies) {
      const body = filePartWithoutFilename(boundary, filename);
      const created = await postMultipart(baseUrl, boundary, body);
      expect(created.status).toBe(400);
      expect((await errorOf(created)).message).toBe("Send exactly one file.");
      const replaced = await putMultipart(baseUrl, missingId, boundary, body);
      expect(replaced.status).toBe(400);
      expect((await errorOf(replaced)).message).toBe("Send exactly one file.");
    }
    expect(await prisma.artifact.count()).toBe(0);
    const alive = await upload(baseUrl, "alive.html", new TextEncoder().encode("<p>alive</p>"));
    expect(alive.name).toBe("alive");
  });

  it("answers known multipart errors while the client is still trickling", async () => {
    const boundary = "----factrove-pause";
    const wrongField =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="document"; filename="a.html"\r\n` +
      `Content-Type: text/html\r\n\r\n`;
    const malformed = `--${boundary}\r\nThis is not a header\r\n`;
    const tooManyFields = Array.from({ length: 9 }, (_, index) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="extra${index}"\r\n\r\n${index}\r\n`,
    ).join("");
    const cases = [
      ["POST", "/api/v1/artifacts", wrongField, "Send exactly one file."],
      ["PUT", "/api/v1/artifacts/00000000-0000-4000-8000-000000000099/content", wrongField, "Send exactly one file."],
      ["POST", "/api/v1/artifacts", malformed, "The request must be multipart form data with one file."],
      ["POST", "/api/v1/artifacts", tooManyFields, "The request is invalid."],
    ] as const;
    for (const [method, path, head, message] of cases) {
      const result = await tricklingMultipart(baseUrl, method, path, boundary, Buffer.from(head, "utf8"));
      expect(result.status).toBe(400);
      expect(result.message).toBe(message);
      expect(result.elapsed).toBeLessThan(1000);
    }
    expect(await prisma.artifact.count()).toBe(0);
    expect((await upload(baseUrl, "after-trickle.html", new TextEncoder().encode("<p>after</p>"))).name).toBe("after-trickle");
  });

  it("returns the JSON 400 for a large invalid upload and keeps an earlier response", async () => {
    const boundary = "----factrove-large-close";
    const prefix = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="a.html"\r\nContent-Type: text/html\r\n\r\n`,
      "utf8",
    );
    const suffix = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
    const body = Buffer.concat([prefix, Buffer.alloc(8 * 1024 * 1024, 0x78), suffix]);
    const rejected = await writeThenRead(baseUrl, "POST", "/api/v1/artifacts", {
      "content-type": `multipart/form-data; boundary=${boundary}`,
      connection: "keep-alive",
    }, body);
    expect(rejected.status).toBe(400);
    expect(rejected.headers.connection).toBe("close");
    expect(JSON.parse(rejected.body.toString("utf8")).error.message).toBe("Send exactly one file.");

    const stored = Buffer.alloc(8 * 1024 * 1024, 0x61);
    const artifact = await upload(baseUrl, "slow.html", stored);
    const pipelined = await slowPipelinedRead(baseUrl, artifact.id, boundary);
    expect(pipelined.messages[0]?.status).toBe(200);
    expect(pipelined.messages[0]?.headers.connection?.toLowerCase()).not.toBe("close");
    expect(pipelined.messages[0]?.body.equals(stored)).toBe(true);
    expect(pipelined.messages[1]?.status).toBe(400);
    expect(pipelined.messages[1]?.headers.connection).toBe("close");
    expect(JSON.parse(pipelined.messages[1]?.body.toString("utf8") ?? "{}").error.message).toBe("Send exactly one file.");
  });

  it("returns both pipelined bodies while a failing upload is still sending past 64 KiB", async () => {
    const boundary = "----factrove-backpressure";
    const stored = Buffer.alloc(8 * 1024 * 1024, 0x61);
    const artifact = await upload(baseUrl, "slow-more.html", stored);
    const postBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="a.html"\r\nContent-Type: text/html\r\n\r\n`,
        "utf8",
      ),
      Buffer.alloc(128 * 1024, 0x79),
      Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
    ]);
    expect(postBody.length).toBeGreaterThan(64 * 1024);
    const pipelined = await backpressuredPipelinedRead(baseUrl, artifact.id, boundary, postBody);
    expect(pipelined.bytesSent).toBe(postBody.length);
    expect(pipelined.bytesSentAfterRead).toBeGreaterThan(64 * 1024);
    expect(pipelined.messages).toHaveLength(2);
    expect(pipelined.messages[0]?.status).toBe(200);
    expect(pipelined.messages[0]?.body.equals(stored)).toBe(true);
    expect(pipelined.messages[1]?.status).toBe(400);
    expect(JSON.parse(pipelined.messages[1]?.body.toString("utf8") ?? "{}").error.message).toBe("Send exactly one file.");
  });

  it("releases rejected sockets on a deadline when the peer stays open or earlier output is blocked", async () => {
    const port = Number(new URL(baseUrl).port);
    const stored = Buffer.alloc(5 * 1024 * 1024, 0x62);
    const artifact = await upload(baseUrl, "blocked.html", stored);
    const boundary = "----factrove-deadline";
    const tiny = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="a.html"\r\nContent-Type: text/html\r\n\r\nhello\r\n--${boundary}--\r\n`,
      "utf8",
    );
    const baselineTcp = tcpSocketCount();
    const baselineServer = serverSocketCount(port);
    const halfOpen = await Promise.all(Array.from({ length: 8 }, () => halfOpenRejectedUpload(baseUrl, boundary, tiny)));
    for (const message of halfOpen) {
      expect(message.status).toBe(400);
      expect(JSON.parse(message.body.toString("utf8")).error.message).toBe("Send exactly one file.");
    }
    const blocked = await Promise.all(Array.from({ length: 8 }, () => blockedEarlierResponse(baseUrl, artifact.id, boundary)));
    const remotePorts = new Set([...halfOpen, ...blocked].map((client) => client.socket.localPort ?? -1));
    const openedAt = Date.now();
    await delay(1_000);
    expect(serverSocketsFor(port, remotePorts)).toBe(halfOpen.length + blocked.length);
    for (const client of blocked) {
      expect(client.socket.bytesRead).toBeLessThan(stored.length);
    }
    const remaining = REJECT_DEADLINE_MS - (Date.now() - openedAt);
    expect(remaining).toBeGreaterThan(2_000);
    await delay(remaining + 2_000);
    expect(serverSocketsFor(port, remotePorts)).toBe(0);
    expect(serverSocketCount(port)).toBeLessThanOrEqual(baselineServer);
    for (const client of [...halfOpen, ...blocked]) {
      client.socket.destroy();
    }
    await waitForTcpSockets(baselineTcp);
    expect(tcpSocketCount()).toBeLessThanOrEqual(baselineTcp);
  });

  it("rejects an empty field name before saving create or replace", async () => {
    const boundary = "----factrove-empty-name";
    const file = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ok.html"\r\nContent-Type: text/html\r\n\r\n<p>new</p>\r\n--${boundary}--\r\n`;
    for (const nameHeader of [
      `Content-Disposition: form-data; name=""`,
      `Content-Disposition: form-data`,
    ]) {
      const body = Buffer.from(`--${boundary}\r\n${nameHeader}\r\n\r\nhello\r\n${file}`, "utf8");
      const created = await postMultipart(baseUrl, boundary, body);
      expect(created.status).toBe(400);
      expect((await errorOf(created)).message).toBe("The request is invalid.");
    }
    expect(await prisma.artifact.count()).toBe(0);
    expect(store.objects.size).toBe(0);

    const artifact = await upload(baseUrl, "kept.html", new TextEncoder().encode("<p>kept</p>"));
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const replaceBody = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name=""\r\n\r\nhello\r\n${file}`,
      "utf8",
    );
    const replaced = await putMultipart(baseUrl, artifact.id, boundary, replaceBody);
    expect(replaced.status).toBe(400);
    expect((await errorOf(replaced)).message).toBe("The request is invalid.");
    const after = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(after.name).toBe(before.name);
    expect(after.contentRevision).toBe(before.contentRevision);
    expect(after.sizeBytes).toBe(before.sizeBytes);
    expect(after.objectKey).toBe(before.objectKey);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(new TextDecoder().decode(await content.arrayBuffer())).toBe("<p>kept</p>");
    const missingName = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data\r\n\r\nhello\r\n${file}`,
      "utf8",
    );
    const replacedAgain = await putMultipart(baseUrl, artifact.id, boundary, missingName);
    expect(replacedAgain.status).toBe(400);
    expect((await errorOf(replacedAgain)).message).toBe("The request is invalid.");
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).objectKey).toBe(before.objectKey);
  });

  it("keeps the non-multipart message and main's part ceiling", async () => {
    const text = await ownerFetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "hello",
    });
    expect(text.status).toBe(400);
    expect((await errorOf(text)).message).toBe("Send exactly one file.");

    const json = await ownerFetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    expect(json.status).toBe(400);
    expect((await errorOf(json)).message).toBe("Send exactly one file.");

    const bare = await rawRequest(baseUrl, "POST", "/api/v1/artifacts", { "content-length": "5" }, Buffer.from("hello"));
    expect(bare.status).toBe(400);
    expect(bare.message).toBe("Send exactly one file.");

    const boundaryMissing = await ownerFetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { "content-type": "multipart/form-data" },
      body: "hello",
    });
    expect(boundaryMissing.status).toBe(400);
    expect((await errorOf(boundaryMissing)).message).toBe("The request must be multipart form data with one file.");

    const boundary = "----factrove-parts";
    const ignored = `--${boundary}\r\nContent-Type: text/plain\r\n\r\nignore\r\n`;
    const file = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="ok.html"\r\nContent-Type: text/html\r\n\r\n<p>ok</p>\r\n--${boundary}--\r\n`;
    const rejected = await postMultipart(baseUrl, boundary, Buffer.from(`${ignored.repeat(11)}${file}`, "utf8"));
    expect(rejected.status).toBe(400);
    expect((await errorOf(rejected)).message).toBe("Send exactly one file.");
    expect(await prisma.artifact.count()).toBe(0);

    const accepted = await postMultipart(baseUrl, boundary, Buffer.from(`${ignored.repeat(10)}${file}`, "utf8"));
    expect(accepted.status).toBe(201);
    expect(artifactEnvelopeSchema.parse(await accepted.json()).artifact.name).toBe("ok");
  });

  it("rejects an oversized upload while accepting the 10 MiB boundary", async () => {
    const tooBig = new Uint8Array(MAX_UPLOAD_BYTES + 1);
    tooBig.fill("a".charCodeAt(0));
    const rejected = await postFile(baseUrl, "big.html", tooBig);
    expect(rejected.status).toBe(413);
    expect(await errorOf(rejected)).toEqual({
      code: "FILE_TOO_LARGE",
      message: "The file exceeds the 10 MiB limit.",
    });
    expect(await prisma.artifact.count()).toBe(0);
    expect(store.objects.size).toBe(0);

    const exact = new Uint8Array(MAX_UPLOAD_BYTES);
    exact.fill("b".charCodeAt(0));
    const accepted = await upload(baseUrl, "exact.html", exact);
    expect(accepted.sizeBytes).toBe(MAX_UPLOAD_BYTES);
    const exactRow = await prisma.artifact.findUniqueOrThrow({ where: { id: accepted.id } });
    expect(store.objects.get(exactRow.objectKey)?.byteLength).toBe(MAX_UPLOAD_BYTES);
  });

  it("loads content for an uppercase id using the stored object key", async () => {
    const bytes = new TextEncoder().encode("<p>case</p>");
    const artifact = await upload(baseUrl, "case.html", bytes);
    const upperId = artifact.id.toUpperCase();
    const detail = await ownerFetch(`${baseUrl}/api/v1/artifacts/${upperId}`);
    expect(detail.status).toBe(200);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${upperId}/content`);
    expect(content.status).toBe(200);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(bytes));
  });

  it("rejects invalid list and detail ids", async () => {
    const view = await ownerFetch(`${baseUrl}/api/v1/artifacts?view=all`);
    expect(view.status).toBe(400);
    expect((await errorOf(view)).code).toBe("INVALID_REQUEST");

    const blankView = await ownerFetch(`${baseUrl}/api/v1/artifacts?view=`);
    expect(blankView.status).toBe(400);

    const invalid = await ownerFetch(`${baseUrl}/api/v1/artifacts/not-a-uuid`);
    expect(invalid.status).toBe(400);
    expect((await errorOf(invalid)).code).toBe("INVALID_REQUEST");
    expect(invalid.headers.get("content-type")).toContain("application/json");

    const missing = await ownerFetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000000`);
    expect(missing.status).toBe(404);
    expect(await errorOf(missing)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });

    const missingContent = await ownerFetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000000/content`);
    expect(missingContent.status).toBe(404);
    expect(missingContent.headers.get("content-type")).toContain("application/json");
  });

  it("maps storage failures without leaving an artifact row", async () => {
    store.failPut = true;
    const unavailable = await postFile(baseUrl, "down.html", new TextEncoder().encode("<p>down</p>"));
    expect(unavailable.status).toBe(503);
    expect(await errorOf(unavailable)).toEqual({
      code: "STORAGE_UNAVAILABLE",
      message: "Object storage is unavailable.",
    });
    expect(await prisma.artifact.count()).toBe(0);

    store.failPut = false;
    store.putError = new Error("bucket factrove-secret-bucket");
    const unexpected = await postFile(baseUrl, "secret.html", new TextEncoder().encode("<p>secret</p>"));
    expect(unexpected.status).toBe(500);
    const body = await unexpected.text();
    expect(body).not.toContain("factrove-secret-bucket");
    expect(body).not.toContain("stack");
    expect(apiErrorSchema.parse(JSON.parse(body)).error.code).toBe("INTERNAL_ERROR");
    expect(await prisma.artifact.count()).toBe(0);

    store.putError = undefined;
    const artifact = await upload(baseUrl, "stored.html", new TextEncoder().encode("<p>stored</p>"));
    const storedKey = (await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).objectKey;
    store.objects.delete(storedKey);
    const missingObject = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(missingObject.status).toBe(404);
    expect((await errorOf(missingObject)).code).toBe("ARTIFACT_NOT_FOUND");
    const stillThere = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`);
    expect(stillThere.status).toBe(200);

    store.failGet = true;
    const getFailure = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(getFailure.status).toBe(503);
    expect((await errorOf(getFailure)).code).toBe("STORAGE_UNAVAILABLE");
  });

  it("replaces an artifact's content for the owner and keeps the same id", async () => {
    const original = new TextEncoder().encode("<p>original</p>");
    const next = new TextEncoder().encode("<h1>replaced</h1>");
    const artifact = await upload(baseUrl, "original.html", original, { accessType: "org_shared" });
    const response = await putContent(baseUrl, artifact.id, "next.html", next);
    expect(response.status).toBe(200);
    const replaced = artifactEnvelopeSchema.parse(await response.json()).artifact;
    expect(replaced.id).toBe(artifact.id);
    expect(replaced.accessType).toBe("org_shared");
    expect(replaced.creatorUserId).toBe(artifact.creatorUserId);
    expect(replaced.organizationId).toBe(artifact.organizationId);
    expect(replaced.createdAt).toBe(artifact.createdAt);
    expect(replaced.sizeBytes).toBe(next.byteLength);
    expect(replaced.shared).toBe(false);
    expect(replaced.filename).toBe(`${artifact.id}.html`);
    expect(artifact.name).toBe("original");
    expect(replaced.name).toBe("original");
    const replacedRow = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(replacedRow.objectKey.startsWith(`${artifact.id}/`)).toBe(true);
    expect(replacedRow.contentRevision).toBe(1);
    expect(replacedRow.sizeBytes).toBe(next.byteLength);
    expect(store.objects.size).toBe(1);
    expect(Buffer.from(store.objects.get(replacedRow.objectKey) ?? new Uint8Array())).toEqual(Buffer.from(next));
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(content.headers.get("content-length")).toBe(String(next.byteLength));
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(next));
    expect(await prisma.artifact.count()).toBe(1);
  });

  it("stores a name, keeps it when a replace omits one, and rejects an over-long name", async () => {
    const bytes = new TextEncoder().encode("<p>named</p>");
    const created = await upload(baseUrl, "calendar.html", bytes, { name: "  X launch calendar  " });
    expect(created.name).toBe("X launch calendar");
    expect(created.filename).toBe(`${created.id}.html`);

    const combined = await upload(baseUrl, "accent.html", bytes, { name: "e\u0301" });
    expect(combined.name).toBe("\u00e9");

    const kept = artifactEnvelopeSchema.parse(
      await (await putContent(baseUrl, created.id, "other-file.html", new TextEncoder().encode("<p>next</p>"))).json(),
    ).artifact;
    expect(kept.id).toBe(created.id);
    expect(kept.name).toBe("X launch calendar");

    const renamed = artifactEnvelopeSchema.parse(
      await (
        await putContent(baseUrl, created.id, "other-file.html", new TextEncoder().encode("<p>renamed</p>"), {
          name: "Renamed calendar",
        })
      ).json(),
    ).artifact;
    expect(renamed.name).toBe("Renamed calendar");

    const beforeReject = await prisma.artifact.findUniqueOrThrow({ where: { id: created.id } });
    const overLong = await putContent(baseUrl, created.id, "other-file.html", bytes, { name: "n".repeat(121) });
    expect(overLong.status).toBe(400);
    expect(await errorOf(overLong)).toEqual({
      code: "INVALID_REQUEST",
      message: "name must be one line of 1 to 120 characters.",
    });
    const blank = await postFile(baseUrl, "blank.html", bytes, { name: "   " });
    expect(blank.status).toBe(400);
    expect((await errorOf(blank)).message).toBe("name must be one line of 1 to 120 characters.");
    const brokenLine = await postFile(baseUrl, "line.html", bytes, { name: "hello\nthere" });
    expect(brokenLine.status).toBe(400);
    expect((await errorOf(brokenLine)).message).toBe("name must be one line of 1 to 120 characters.");
    const afterReject = await prisma.artifact.findUniqueOrThrow({ where: { id: created.id } });
    expect(afterReject.name).toBe("Renamed calendar");
    expect(afterReject.objectKey).toBe(beforeReject.objectKey);
    expect(afterReject.contentRevision).toBe(beforeReject.contentRevision);
    expect(await prisma.artifact.count()).toBe(2);

    const longStem = "b".repeat(121);
    const derivedNull = await upload(baseUrl, `${longStem}.html`, bytes);
    expect(derivedNull.name).toBeNull();
    const dotfile = await upload(baseUrl, ".html", bytes);
    expect(dotfile.name).toBeNull();
    const exact = await upload(baseUrl, `${"c".repeat(120)}.html`, bytes);
    expect(exact.name).toBe("c".repeat(120));

    const listed = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts?view=mine`)).json());
    expect(listed.items.find((item) => item.id === created.id)?.name).toBe("Renamed calendar");

    const shared = shareEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${created.id}/share`, { method: "POST" })).json(),
    );
    const token = shared.share.shareUrl?.split("/").at(-1) ?? "";
    const opened = publicArtifactEnvelopeSchema.parse(await (await globalThis.fetch(publicPath(baseUrl, created.id, token))).json());
    expect(opened.artifact.name).toBe("Renamed calendar");
    expect(opened.artifact.filename).toBe(`${created.id}.html`);
  });

  it("defaults type to general, rejects an unknown type, updates it, and filters the list", async () => {
    const bytes = new TextEncoder().encode("<p>typed</p>");
    const general = await upload(baseUrl, "notes.html", bytes);
    expect(general.type).toBe("general");
    const spec = await upload(baseUrl, "spec.html", bytes, { type: "tech_spec" });
    expect(spec.type).toBe("tech_spec");

    const unknown = await postFile(baseUrl, "notes.html", bytes, { type: "memo" });
    expect(unknown.status).toBe(400);
    expect(await errorOf(unknown)).toEqual({
      code: "INVALID_REQUEST",
      message: "type must be tech_spec or general.",
    });
    expect(await prisma.artifact.count()).toBe(2);

    const replaced = artifactEnvelopeSchema.parse(
      await (await putContent(baseUrl, general.id, "notes.html", bytes, { type: "tech_spec" })).json(),
    ).artifact;
    expect(replaced.id).toBe(general.id);
    expect(replaced.type).toBe("tech_spec");

    const kept = artifactEnvelopeSchema.parse(
      await (await putContent(baseUrl, spec.id, "spec.html", bytes)).json(),
    ).artifact;
    expect(kept.type).toBe("tech_spec");

    const everyType = artifactListEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts?view=mine`)).json(),
    );
    expect(everyType.items).toHaveLength(2);
    expect(everyType.items.map((item) => item.id)).toEqual(expect.arrayContaining([general.id, spec.id]));

    const onlyGeneral = artifactListEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts?view=mine&type=general`)).json(),
    );
    expect(onlyGeneral.items).toEqual([]);

    const onlySpecs = artifactListEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts?view=mine&type=tech_spec`)).json(),
    );
    expect(onlySpecs.items.map((item) => item.id).sort()).toEqual([general.id, spec.id].sort());

    const badFilter = await ownerFetch(`${baseUrl}/api/v1/artifacts?type=memo`);
    expect(badFilter.status).toBe(400);
    expect(await errorOf(badFilter)).toEqual({
      code: "INVALID_REQUEST",
      message: "type must be tech_spec or general.",
    });
  });

  it("changes type without replacing the HTML", async () => {
    const bytes = new TextEncoder().encode("<p>keep-html</p>");
    const artifact = await upload(baseUrl, "keep.html", bytes, { name: "Launch notes" });
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const updated = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/type`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "tech_spec" }),
    });
    expect(updated.status).toBe(200);
    const body = artifactEnvelopeSchema.parse(await updated.json());
    expect(body.artifact.type).toBe("tech_spec");
    expect(body.artifact.name).toBe("Launch notes");
    const after = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(after.type).toBe("tech_spec");
    expect(after.name).toBe(before.name);
    expect(after.objectKey).toBe(before.objectKey);
    expect(after.contentRevision).toBe(before.contentRevision);
    expect(after.accessType).toBe(before.accessType);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(await content.text()).toBe("<p>keep-html</p>");

    const unknown = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/type`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "memo" }),
    });
    expect(unknown.status).toBe(400);
    expect(await errorOf(unknown)).toEqual({
      code: "INVALID_REQUEST",
      message: "type must be tech_spec or general.",
    });
    const extra = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/type`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "general", name: "Nope" }),
    });
    expect(extra.status).toBe(400);
    expect(await errorOf(extra)).toEqual({
      code: "INVALID_REQUEST",
      message: 'Send { "type": "tech_spec" } or { "type": "general" }.',
    });
    const kept = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(kept.type).toBe("tech_spec");
    expect(kept.name).toBe("Launch notes");
  });

  it("returns 404 when an API key's artifact is re-homed before the type write", async () => {
    const bytes = new TextEncoder().encode("<p>keep-html</p>");
    const artifact = await upload(baseUrl, "rehome.html", bytes, { name: "Launch notes" });
    const otherOrgId = "org-type-rehome";
    await prisma.organization.create({
      data: { id: otherOrgId, name: "Other organization", slug: "org-type-rehome", createdAt: new Date() },
    });
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lock = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${artifact.id}::uuid FOR UPDATE`;
      await held;
      await tx.artifact.update({
        where: { id: artifact.id },
        data: { organizationId: otherOrgId },
      });
    }, { timeout: 20_000 });
    try {
      const pending = globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/type`, {
        method: "PATCH",
        headers: {
          authorization: `Bearer ${ownerApiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ type: "tech_spec" }),
      });
      await waitForArtifactRowLockWaiter(prisma);
      release();
      const response = await pending;
      expect(response.status).toBe(404);
      expect(await errorOf(response)).toEqual({
        code: "ARTIFACT_NOT_FOUND",
        message: "Artifact was not found.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      expect(row.type).toBe("general");
      expect(row.organizationId).toBe(otherOrgId);
    } finally {
      release();
      await lock;
      await prisma.artifact.updateMany({
        where: { organizationId: otherOrgId },
        data: { organizationId: localOrganizationFixture.id },
      });
      await prisma.organization.deleteMany({ where: { id: otherOrgId } });
    }
  });

  it("returns a 120-emoji name from create, replace, list, get, and the public artifact", async () => {
    const emoji = "👍".repeat(120);
    const bytes = new TextEncoder().encode("<p>emoji</p>");
    const created = await upload(baseUrl, "emoji.html", bytes, { name: emoji });
    expect(created.name).toBe(emoji);
    expect([...created.name ?? ""].length).toBe(120);

    const replaced = artifactEnvelopeSchema.parse(
      await (await putContent(baseUrl, created.id, "emoji.html", bytes, { name: emoji })).json(),
    ).artifact;
    expect(replaced.name).toBe(emoji);

    const detail = artifactEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${created.id}`)).json(),
    ).artifact;
    expect(detail.name).toBe(emoji);

    const listed = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts?view=mine`)).json());
    expect(listed.items.find((item) => item.id === created.id)?.name).toBe(emoji);

    const shared = shareEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${created.id}/share`, { method: "POST" })).json(),
    );
    const token = shared.share.shareUrl?.split("/").at(-1) ?? "";
    const opened = publicArtifactEnvelopeSchema.parse(await (await globalThis.fetch(publicPath(baseUrl, created.id, token))).json());
    expect(opened.artifact.name).toBe(emoji);
  });

  it("derives the library name from a UTF-8 filename", async () => {
    const bytes = new TextEncoder().encode("<p>utf8</p>");
    expect((await upload(baseUrl, "café.html", bytes)).name).toBe("café");
    expect((await upload(baseUrl, "שלום.html", bytes)).name).toBe("שלום");
    expect((await upload(baseUrl, "👍.html", bytes)).name).toBe("👍");
    expect((await upload(baseUrl, "café; filename*.html", bytes)).name).toBe("café; filename*");
    expect((await upload(baseUrl, "שלום; filename*.html", bytes)).name).toBe("שלום; filename*");
    expect((await upload(baseUrl, "👍; filename*.html", bytes)).name).toBe("👍; filename*");
  });

  it("keeps a filename* value that busboy already decoded", async () => {
    const response = await postMultipart(baseUrl, "----factrove-filename-star", filenameStarBody("----factrove-filename-star", ""));
    expect(response.status).toBe(201);
    expect(artifactEnvelopeSchema.parse(await response.json()).artifact.name).toBe("caf\u00C3\u00A9");
  });

  it("keeps filename* when a header-like line precedes the file", async () => {
    const decoy = "Content-Disposition: form-data; name=\"file\"; filename=\"decoy.html\"\r\n";
    const response = await postMultipart(baseUrl, "----factrove-decoy-header", filenameStarBody("----factrove-decoy-header", decoy));
    expect(response.status).toBe(201);
    expect(artifactEnvelopeSchema.parse(await response.json()).artifact.name).toBe("caf\u00C3\u00A9");
  });

  it("keeps literal percent sequences in filename* and a plain upload", async () => {
    const bytes = new TextEncoder().encode("<p>percent</p>");
    const cases = [
      ["----factrove-pct22", "report%2522draft.html", "report%22draft.html", "report%22draft"],
      ["----factrove-pct0a", "report%250Adraft.html", "report%0Adraft.html", "report%0Adraft"],
      ["----factrove-pct0d", "report%250Ddraft.html", "report%0Ddraft.html", "report%0Ddraft"],
    ] as const;
    for (const [boundary, encoded, plain, name] of cases) {
      const starred = await postMultipart(baseUrl, boundary, filenameStarBody(boundary, "", encoded));
      expect(starred.status).toBe(201);
      expect(artifactEnvelopeSchema.parse(await starred.json()).artifact.name).toBe(name);
      expect((await upload(baseUrl, plain, bytes)).name).toBe(name);
    }
  });

  it("bounds memory for data before the file and enforces the field limit", async () => {
    const boundary = "----factrove-preamble";
    const target = new URL(baseUrl);
    const tail = Buffer.from(
      `\r\n--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="tiny.html"\r\n` +
        `Content-Type: text/html\r\n\r\n` +
        `<p>tiny</p>\r\n--${boundary}--\r\n`,
      "utf8",
    );
    const preambleBytes = 12 * 1024 * 1024;
    const chunk = Buffer.alloc(64 * 1024, 0x78);
    const baseline = retainedBufferBytes();
    let peak = baseline;
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({
        hostname: target.hostname,
        port: target.port,
        path: "/api/v1/artifacts",
        method: "POST",
        headers: {
          authorization: `Bearer ${ownerApiKey}`,
          "content-type": `multipart/form-data; boundary=${boundary}`,
          "content-length": String(preambleBytes + tail.length),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (part: Buffer) => chunks.push(part));
        res.on("end", () => {
          const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
          expect(res.statusCode).toBe(201);
          expect(artifactEnvelopeSchema.parse(payload).artifact.name).toBe("tiny");
          resolve();
        });
      });
      req.on("error", reject);
      const writePreamble = async (): Promise<void> => {
        let sent = 0;
        while (sent < preambleBytes) {
          const ready = req.write(chunk);
          sent += chunk.length;
          if (sent % (1024 * 1024) === 0) {
            peak = Math.max(peak, retainedBufferBytes());
          }
          if (!ready) {
            await once(req, "drain");
          }
        }
        req.end(tail);
      };
      void writePreamble().catch(reject);
    });
    const after = retainedBufferBytes();
    // The client reuses one 64 KiB chunk. A parser that kept the preamble would hold about 12 MiB.
    expect(peak).toBeLessThan(baseline + 4 * 1024 * 1024);
    expect(after).toBeLessThan(baseline + 4 * 1024 * 1024);

    const fields = Array.from({ length: 9 }, (_, index) =>
      `--${boundary}\r\nContent-Disposition: form-data; name="extra${index}"\r\n\r\n${index}\r\n`,
    ).join("");
    const tooMany = Buffer.from(
      `${fields}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="tiny.html"\r\nContent-Type: text/html\r\n\r\n<p>x</p>\r\n--${boundary}--\r\n`,
      "utf8",
    );
    const rejected = await postMultipart(baseUrl, boundary, tooMany);
    expect(rejected.status).toBe(400);
    expect((await errorOf(rejected)).code).toBe("INVALID_REQUEST");
    expect(await prisma.artifact.count()).toBe(1);
  });

  it("rejects an unauthenticated upload before reading the body", async () => {
    const target = new URL(baseUrl);
    const result = await settledWithin(new Promise<{ status: number; written: number; payload: string }>((resolve, reject) => {
      let settled = false;
      let alreadyWritten = 0;
      const req = httpRequest({
        agent: new Agent({ keepAlive: false }),
        hostname: target.hostname,
        port: target.port,
        path: "/api/v1/artifacts",
        method: "POST",
        headers: {
          "content-type": "multipart/form-data; boundary=----factrove-unauth",
          "content-length": String(12 * 1024 * 1024),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            written: (req.socket?.bytesWritten ?? Number.POSITIVE_INFINITY) - alreadyWritten,
            payload: Buffer.concat(chunks).toString("utf8"),
          });
          req.destroy();
        });
      });
      if (req.socket) {
        alreadyWritten = req.socket.bytesWritten;
      }
      req.on("socket", (socket) => {
        alreadyWritten = socket.bytesWritten;
      });
      req.on("error", (error) => {
        if (!settled) {
          reject(error);
        }
      });
      req.flushHeaders();
    }), 2000);
    expect(result.status).toBe(401);
    expect(result.payload).toContain("UNAUTHENTICATED");
    expect(result.written).toBeLessThan(8 * 1024);
  });

  it("rejects a trailing break and a C1 control in a submitted name", async () => {
    const bytes = new TextEncoder().encode("<p>controls</p>");
    const trailing = await postFile(baseUrl, "break.html", bytes, { name: "hello\n" });
    expect(trailing.status).toBe(400);
    expect((await errorOf(trailing)).message).toBe("name must be one line of 1 to 120 characters.");
    const separator = await postFile(baseUrl, "sep.html", bytes, { name: "hello\u2028" });
    expect(separator.status).toBe(400);
    const c1 = await postFile(baseUrl, "c1.html", bytes, { name: "hello\u0085" });
    expect(c1.status).toBe(400);
    expect((await errorOf(c1)).message).toBe("name must be one line of 1 to 120 characters.");
  });

  it("refuses a content replace when the caller cannot write that artifact", async () => {
    const original = new TextEncoder().encode("<p>keep-private</p>");
    const artifact = await upload(baseUrl, "private.html", original);
    const stranger = await signUpWithApiKey(baseUrl, {
      email: "replace-stranger@example.invalid",
      password: "stranger-password-1",
      name: "Stranger",
      keyName: "replace-stranger",
    });
    const denied = await putContent(baseUrl, artifact.id, "next.html", new TextEncoder().encode("<p>no</p>"), {}, stranger.apiKey);
    const missing = await putContent(
      baseUrl,
      "00000000-0000-4000-8000-000000000099",
      "next.html",
      new TextEncoder().encode("<p>no</p>"),
      {},
      stranger.apiKey,
    );
    expect(denied.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await errorOf(denied)).toEqual(await errorOf(missing));

    const shared = await upload(baseUrl, "org.html", new TextEncoder().encode("<p>org</p>"), { accessType: "org_shared" });
    const member = await signUpInOrganization(baseUrl, prisma, {
      email: "replace-member@example.invalid",
      password: "member-password-1",
      name: "Member",
      keyName: "replace-member",
    }, localOrganizationFixture.id);
    const readable = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${shared.id}`, {
      headers: { authorization: `Bearer ${member.apiKey}` },
    });
    expect(readable.status).toBe(200);
    const memberDenied = await putContent(
      baseUrl,
      shared.id,
      "next.html",
      new TextEncoder().encode("<p>member</p>"),
      {},
      member.apiKey,
    );
    expect(memberDenied.status).toBe(404);
    expect(await errorOf(memberDenied)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });

    const anonymous = await putContent(baseUrl, artifact.id, "next.html", new TextEncoder().encode("<p>anon</p>"), {}, null);
    expect(anonymous.status).toBe(401);
    expect(await errorOf(anonymous)).toEqual({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(original));
    const sharedContent = await ownerFetch(`${baseUrl}/api/v1/artifacts/${shared.id}/content`);
    expect(new TextDecoder().decode(await sharedContent.arrayBuffer())).toBe("<p>org</p>");
  });

  it("renames and deletes an artifact for the owner and refuses everyone else", async () => {
    const bytes = new TextEncoder().encode("<p>keep-html</p>");
    const artifact = await upload(baseUrl, "keep.html", bytes, { name: "Original name" });
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const renamed = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/name`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "  Renamed calendar  " }),
    });
    expect(renamed.status).toBe(200);
    const renamedBody = artifactEnvelopeSchema.parse(await renamed.json());
    expect(renamedBody.artifact.name).toBe("Renamed calendar");
    expect(renamedBody.artifact.id).toBe(artifact.id);
    const afterRename = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(afterRename.name).toBe("Renamed calendar");
    expect(afterRename.objectKey).toBe(before.objectKey);
    expect(afterRename.contentRevision).toBe(before.contentRevision);
    expect(afterRename.accessType).toBe(before.accessType);
    expect(afterRename.createdAt.toISOString()).toBe(before.createdAt.toISOString());
    expect(afterRename.updatedAt.getTime()).toBeGreaterThanOrEqual(before.updatedAt.getTime());
    expect(store.objects.has(afterRename.objectKey)).toBe(true);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(await content.text()).toBe("<p>keep-html</p>");

    const invalidName = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/name`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "hello\n" }),
    });
    expect(invalidName.status).toBe(400);
    expect(await errorOf(invalidName)).toEqual({
      code: "INVALID_REQUEST",
      message: "name must be one line of 1 to 120 characters.",
    });
    const extraField = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/name`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Nope", accessType: "org_shared" }),
    });
    expect(extraField.status).toBe(400);
    expect((await errorOf(extraField)).code).toBe("INVALID_REQUEST");
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).name).toBe("Renamed calendar");

    const stranger = await createUserWithApiKey(prisma, {
      email: "rename-stranger@example.invalid",
      name: "Stranger",
      keyName: "rename-stranger",
    });
    await addOwnedOrganization(prisma, stranger.userId, "rename-stranger-org");
    const missingId = "00000000-0000-4000-8000-000000000099";
    const deniedRename = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/name`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${stranger.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Stolen" }),
    });
    const missingRename = await ownerFetch(`${baseUrl}/api/v1/artifacts/${missingId}/name`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${stranger.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "Missing" }),
    });
    expect(deniedRename.status).toBe(404);
    expect(missingRename.status).toBe(404);
    expect(await errorOf(deniedRename)).toEqual(await errorOf(missingRename));

    const shared = await upload(baseUrl, "org.html", new TextEncoder().encode("<p>org</p>"), {
      accessType: "org_shared",
      name: "Org notes",
    });
    const member = await createUserWithApiKey(prisma, {
      email: "rename-member@example.invalid",
      name: "Member",
      keyName: "rename-member",
      organizationId: localOrganizationFixture.id,
    });
    const admin = await createUserWithApiKey(prisma, {
      email: "rename-admin@example.invalid",
      name: "Admin",
      keyName: "rename-admin",
      organizationId: localOrganizationFixture.id,
      role: "admin",
    });
    const readable = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${shared.id}`, {
      headers: { authorization: `Bearer ${member.apiKey}` },
    });
    expect(readable.status).toBe(200);
    for (const apiKey of [member.apiKey, admin.apiKey]) {
      const memberRename = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${shared.id}/name`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "Not mine" }),
      });
      const memberDelete = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${shared.id}`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${apiKey}` },
      });
      expect(memberRename.status).toBe(404);
      expect(memberDelete.status).toBe(404);
      expect(await errorOf(memberRename)).toEqual({
        code: "ARTIFACT_NOT_FOUND",
        message: "Artifact was not found.",
      });
      expect(await errorOf(memberDelete)).toEqual({
        code: "ARTIFACT_NOT_FOUND",
        message: "Artifact was not found.",
      });
    }
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: shared.id } })).name).toBe("Org notes");

    const anonymous = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/name`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Anon" }),
    });
    expect(anonymous.status).toBe(401);
    expect(await errorOf(anonymous)).toEqual({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
    const anonymousDelete = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, { method: "DELETE" });
    expect(anonymousDelete.status).toBe(401);

    const share = shareEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, { method: "POST" })).json(),
    );
    const token = share.share.shareUrl?.split("/").pop();
    expect(token).toBeTruthy();
    store.failDelete = true;
    const blocked = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, { method: "DELETE" });
    expect(blocked.status).toBe(503);
    expect(await errorOf(blocked)).toEqual({
      code: "STORAGE_UNAVAILABLE",
      message: "Object storage is unavailable.",
    });
    const claimed = await prisma.artifact.findUnique({ where: { id: artifact.id } });
    expect(claimed?.deletionClaim).toBeTruthy();
    expect(claimed?.accessType).toBe("private");
    expect(claimed?.shareToken).toBeNull();
    expect(claimed?.shareTokenHash).toBeNull();
    expect(claimed?.sharePasswordHash).toBeNull();
    expect(store.objects.has(afterRename.objectKey)).toBe(true);
    const hidden = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}`);
    expect(hidden.status).toBe(404);
    store.failDelete = false;

    const deleted = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, { method: "DELETE" });
    expect(deleted.status).toBe(204);
    expect(deleted.headers.get("content-type")).toBeNull();
    expect(await deleted.text()).toBe("");
    expect(await prisma.artifact.findUnique({ where: { id: artifact.id } })).toBeNull();
    expect(store.objects.has(afterRename.objectKey)).toBe(false);
    const publicRead = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}`);
    expect(publicRead.status).toBe(404);
    expect(await errorOf(publicRead)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });

    const padded = await ownerFetch(`${baseUrl}/api/v1/artifacts/${shared.id}/name`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: ` ${"a".repeat(120)} ` }),
    });
    expect(padded.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await padded.json()).artifact.name).toBe("a".repeat(120));
    const decomposed = `${"b".repeat(119)}e\u0301`;
    const accented = await ownerFetch(`${baseUrl}/api/v1/artifacts/${shared.id}/name`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: decomposed }),
    });
    expect(accented.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await accented.json()).artifact.name).toBe(`${"b".repeat(119)}\u00e9`);

    const orphaned = await upload(baseUrl, "orphan.html", new TextEncoder().encode("<p>orphan</p>"));
    const orphanRow = await prisma.artifact.findUniqueOrThrow({ where: { id: orphaned.id } });
    store.objects.delete(orphanRow.objectKey);
    const removed = await ownerFetch(`${baseUrl}/api/v1/artifacts/${orphaned.id}`, { method: "DELETE" });
    expect(removed.status).toBe(204);
    expect(await prisma.artifact.findUnique({ where: { id: orphaned.id } })).toBeNull();
  });

  it("does not replace an artifact a delete has already claimed", async () => {
    const artifact = await upload(baseUrl, "race.html", new TextEncoder().encode("<p>before</p>"), { name: "Before" });
    const previous = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    store.armDeleteHold();
    const pending = ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, { method: "DELETE" });
    await store.deleteEntered;
    const replaced = await putContent(baseUrl, artifact.id, "after.html", new TextEncoder().encode("<p>after</p>"));
    expect(replaced.status).toBe(404);
    const during = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(during.objectKey).toBe(previous.objectKey);
    expect(during.contentRevision).toBe(previous.contentRevision);
    expect(store.objects.has(previous.objectKey)).toBe(true);
    store.releaseDelete();
    const deleted = await pending;
    expect(deleted.status).toBe(204);
    expect(await prisma.artifact.findUnique({ where: { id: artifact.id } })).toBeNull();
    expect(store.objects.has(previous.objectKey)).toBe(false);
    expect([...store.objects.keys()].some((key) => key.startsWith(artifact.id))).toBe(false);
  });

  it("keeps the claim when storage deletes the object and then loses the acknowledgement", async () => {
    const artifact = await upload(baseUrl, "ack.html", new TextEncoder().encode("<p>ack</p>"));
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    store.throwAfterDelete = true;
    const failed = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, { method: "DELETE" });
    expect(failed.status).toBe(503);
    const claimed = await prisma.artifact.findUnique({ where: { id: artifact.id } });
    expect(claimed?.deletionClaim).toBeTruthy();
    expect(store.objects.has(row.objectKey)).toBe(false);
    const retried = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, { method: "DELETE" });
    expect(retried.status).toBe(204);
    expect(await prisma.artifact.findUnique({ where: { id: artifact.id } })).toBeNull();
  });

  it("returns the same not-found response when replacing a missing artifact", async () => {
    const missing = await putContent(
      baseUrl,
      "00000000-0000-4000-8000-000000000000",
      "next.html",
      new TextEncoder().encode("<p>missing</p>"),
    );
    expect(missing.status).toBe(404);
    expect(await errorOf(missing)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });
    expect(await prisma.artifact.count()).toBe(0);
    expect(store.objects.size).toBe(0);
  });

  it("rejects an invalid replacement file and leaves the stored bytes in place", async () => {
    const original = new TextEncoder().encode("<p>still-here</p>");
    const artifact = await upload(baseUrl, "keep.html", original);
    const textFile = await putContent(baseUrl, artifact.id, "notes.txt", new TextEncoder().encode("plain"));
    expect(textFile.status).toBe(415);
    expect(await errorOf(textFile)).toEqual({
      code: "UNSUPPORTED_FILE_TYPE",
      message: "Only .html, .htm, .md, and .markdown files are supported.",
    });

    const empty = await putContent(baseUrl, artifact.id, "empty.html", new Uint8Array());
    expect(empty.status).toBe(400);
    expect((await errorOf(empty)).message).toBe("The file is empty.");

    const binary = await putContent(baseUrl, artifact.id, "binary.html", Uint8Array.from([0xff, 0xfe]));
    expect(binary.status).toBe(400);
    expect((await errorOf(binary)).message).toBe("The file is not valid UTF-8.");

    const access = await putContent(baseUrl, artifact.id, "next.html", new TextEncoder().encode("<p>next</p>"), {
      accessType: "private",
    });
    expect(access.status).toBe(400);
    expect((await errorOf(access)).message).toBe("accessType cannot be changed when replacing content.");

    store.failPut = true;
    const unavailable = await putContent(baseUrl, artifact.id, "next.html", new TextEncoder().encode("<p>next</p>"));
    expect(unavailable.status).toBe(503);
    expect(await errorOf(unavailable)).toEqual({
      code: "STORAGE_UNAVAILABLE",
      message: "Object storage is unavailable.",
    });
    store.failPut = false;

    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(original));
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(row.sizeBytes).toBe(original.byteLength);
    expect(row.accessType).toBe("private");
  });

  it("serves the new bytes from an existing share link", async () => {
    const original = new TextEncoder().encode("<p>before</p>");
    const next = new TextEncoder().encode("<p>after</p>");
    const artifact = await upload(baseUrl, "shared.html", original);
    const created = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const token = created.share.shareUrl?.split("/").at(-1) ?? "";
    expect(token.length).toBeGreaterThan(10);
    const before = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
    expect(before.status).toBe(200);
    expect(Buffer.from(await before.arrayBuffer())).toEqual(Buffer.from(original));

    const replaced = await putContent(baseUrl, artifact.id, "after.html", next);
    expect(replaced.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await replaced.json()).artifact.shared).toBe(true);

    const again = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
    expect(again.share.shareUrl).toBe(created.share.shareUrl);
    expect(again.share.passwordProtected).toBe(false);
    const after = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
    expect(after.status).toBe(200);
    expect(after.headers.get("content-length")).toBe(String(next.byteLength));
    expect(Buffer.from(await after.arrayBuffer())).toEqual(Buffer.from(next));
  });

  it("accepts an owner browser session and rejects a cross-site cookie write", async () => {
    const original = new TextEncoder().encode("<p>session-original</p>");
    const next = new TextEncoder().encode("<p>session-next</p>");
    const artifact = await upload(baseUrl, "session-replace.html", original);
    const denied = await putCookieContent(baseUrl, owner.cookie, artifact.id, "evil.html", next, {
      origin: "https://evil.example",
    });
    expect(denied.status).toBe(403);
    expect((await errorOf(denied)).code).toBe("FORBIDDEN");
    const missingOrigin = await putCookieContent(baseUrl, owner.cookie, artifact.id, "missing.html", next);
    expect(missingOrigin.status).toBe(403);

    const replaced = await putCookieContent(baseUrl, owner.cookie, artifact.id, "next.html", next, {
      origin: "http://localhost:3000",
    });
    expect(replaced.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await replaced.json()).artifact.id).toBe(artifact.id);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(content.headers.get("content-length")).toBe(String(next.byteLength));
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(next));
    const unchangedUntilAllowed = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(unchangedUntilAllowed.sizeBytes).toBe(next.byteLength);
    expect(store.objects.get(unchangedUntilAllowed.objectKey)?.byteLength).toBe(next.byteLength);
  });

  it("rejects a content grant and leaves the stored bytes in place", async () => {
    const original = new TextEncoder().encode("<p>grant</p>");
    const artifact = await upload(baseUrl, "grant.html", original);
    const grant = mintContentGrant({
      artifactId: artifact.id,
      userId: owner.userId,
      sessionId: "unused-session",
      contentRevision: 0,
    }, TEST_AUTH_SECRET);
    const form = new FormData();
    form.append("file", new Blob(["<p>stolen</p>"]), "stolen.html");
    const denied = await globalThis.fetch(
      `${baseUrl}/api/v1/artifacts/${artifact.id}/content?access=${encodeURIComponent(grant)}`,
      { method: "PUT", body: form },
    );
    expect(denied.status).toBe(401);
    expect(await errorOf(denied)).toEqual({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(original));
  });

  it("lands the new object and name together when a content commit drops its connection", async () => {
    const original = new TextEncoder().encode("<p>before-drop</p>");
    const next = new TextEncoder().encode("<p>after-drop</p>");
    const artifact = await upload(baseUrl, "drop.html", original, { name: "Before drop" });
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const repository = app.get(ArtifactsRepository);
    const originalCommit = repository.commitContent.bind(repository);
    let releaseCommit = (): void => undefined;
    const hold = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    let commitDone = Promise.resolve();

    repository.commitContent = async (input) => {
      let markUpdateStarted = (): void => undefined;
      const updateStarted = new Promise<void>((resolve) => {
        markUpdateStarted = resolve;
      });
      commitDone = prisma.$transaction(async (tx) => {
        await tx.artifact.updateMany({
          where: { id: input.id, contentRevision: input.expectedRevision },
          data: {
            objectKey: input.objectKey,
            sizeBytes: input.sizeBytes,
            uploadedAt: input.uploadedAt,
            contentRevision: { increment: 1 },
            ...(input.name === undefined ? {} : { name: input.name }),
          },
        });
        markUpdateStarted();
        await hold;
      }, { maxWait: 5_000, timeout: 20_000 });
      commitDone.catch(() => undefined);
      await updateStarted;
      throw new Error("Connection dropped before commit acknowledgement");
    };

    try {
      const failed = await putContent(baseUrl, artifact.id, "dropped.html", next, { name: "After drop" });
      expect(failed.status).toBe(500);
      expect(await errorOf(failed)).toEqual({
        code: "INTERNAL_ERROR",
        message: "An unexpected error occurred.",
      });
      const during = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      expect(during.objectKey).toBe(before.objectKey);
      expect(during.sizeBytes).toBe(original.byteLength);
      expect(during.contentRevision).toBe(before.contentRevision);
      expect(during.name).toBe("Before drop");
      const newKeys = [...store.objects.keys()].filter((key) => key !== before.objectKey);
      expect(newKeys).toHaveLength(1);
      const newKey = newKeys[0] ?? "";
      expect(Buffer.from(store.objects.get(newKey) ?? new Uint8Array())).toEqual(Buffer.from(next));

      releaseCommit();
      await commitDone;

      const after = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      expect(after.objectKey).toBe(newKey);
      expect(after.sizeBytes).toBe(next.byteLength);
      expect(after.contentRevision).toBe(before.contentRevision + 1);
      expect(after.name).toBe("After drop");
      expect(Buffer.from(store.objects.get(after.objectKey) ?? new Uint8Array())).toEqual(Buffer.from(next));
      const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
      expect(content.status).toBe(200);
      expect(content.headers.get("content-length")).toBe(String(next.byteLength));
      expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(next));
    } finally {
      releaseCommit();
      await commitDone.catch(() => undefined);
      repository.commitContent = originalCommit;
    }
  });

  it("returns 200 with its name when a nameless replace lands after this write", async () => {
    const bytes = new TextEncoder().encode("<p>named-race</p>");
    const laterBytes = new TextEncoder().encode("<p>later-nameless</p>");
    const artifact = await upload(baseUrl, "named-race.html", bytes, { name: "Original" });
    const repository = app.get(ArtifactsRepository);
    const originalCommit = repository.commitContent.bind(repository);
    let laterKey = "";
    repository.commitContent = async (input) => {
      const committed = await originalCommit(input);
      laterKey = `${artifact.id}/${randomUUID()}.html`;
      store.objects.set(laterKey, laterBytes);
      await originalCommit({
        ...input,
        expectedRevision: input.expectedRevision + 1,
        objectKey: laterKey,
        sizeBytes: laterBytes.byteLength,
        name: undefined,
      });
      return committed;
    };
    try {
      const response = await putContent(baseUrl, artifact.id, "lost.html", bytes, { name: "Lost the race" });
      expect(response.status).toBe(200);
      expect(artifactEnvelopeSchema.parse(await response.json()).artifact.name).toBe("Lost the race");
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      expect(row.objectKey).toBe(laterKey);
      expect(row.name).toBe("Lost the race");
      expect(row.sizeBytes).toBe(laterBytes.byteLength);
      expect(Buffer.from(store.objects.get(row.objectKey) ?? new Uint8Array())).toEqual(Buffer.from(laterBytes));
    } finally {
      repository.commitContent = originalCommit;
    }
  });

  it("returns the explicit name when a lost acknowledgement already shows this object", async () => {
    const original = new TextEncoder().encode("<p>before-ack</p>");
    const next = new TextEncoder().encode("<p>after-ack</p>");
    const artifact = await upload(baseUrl, "ack.html", original, { name: "Before ack" });
    const repository = app.get(ArtifactsRepository);
    const originalCommit = repository.commitContent.bind(repository);
    repository.commitContent = async (input) => {
      await originalCommit(input);
      throw new Error("acknowledgement lost");
    };
    try {
      const response = await putContent(baseUrl, artifact.id, "acked.html", next, { name: "Landed name" });
      expect(response.status).toBe(200);
      expect(artifactEnvelopeSchema.parse(await response.json()).artifact.name).toBe("Landed name");
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      expect(row.name).toBe("Landed name");
      expect(row.sizeBytes).toBe(next.byteLength);
      expect(Buffer.from(store.objects.get(row.objectKey) ?? new Uint8Array())).toEqual(Buffer.from(next));
    } finally {
      repository.commitContent = originalCommit;
    }
  });

  it("leaves the live object unchanged when storage loses the put acknowledgement", async () => {
    const original = new TextEncoder().encode("<p>acked</p>");
    const artifact = await upload(baseUrl, "acked.html", original);
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    store.putThenFail = true;
    const failed = await putContent(baseUrl, artifact.id, "lost.html", new TextEncoder().encode("<p>lost-ack</p>"));
    expect(failed.status).toBe(503);
    expect((await errorOf(failed)).code).toBe("STORAGE_UNAVAILABLE");
    store.putThenFail = false;
    const after = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(after.objectKey).toBe(before.objectKey);
    expect(after.sizeBytes).toBe(original.byteLength);
    expect(after.contentRevision).toBe(before.contentRevision);
    expect(store.objects.size).toBe(1);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(content.headers.get("content-length")).toBe(String(original.byteLength));
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(original));
  });

  it("keeps an in-flight read aligned with the object it opened", async () => {
    const original = new TextEncoder().encode(`<p>${"a".repeat(4000)}</p>`);
    const next = new TextEncoder().encode(`<p>${"b".repeat(1800)}</p>`);
    const artifact = await upload(baseUrl, "inflight.html", original);
    const created = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const token = created.share.shareUrl?.split("/").at(-1) ?? "";

    store.armBodyPause();
    const privateRead = readPausedContent(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    await settledWithin(store.bodyPaused, 2000);
    const replaced = await putContent(baseUrl, artifact.id, "during.html", next);
    expect(replaced.status).toBe(200);
    store.continueBody();
    const privateBody = await privateRead;
    expect(privateBody.status).toBe(200);
    expect(privateBody.bytes.byteLength).toBe(Number(privateBody.contentLength));
    expect(Buffer.from(privateBody.bytes)).toEqual(Buffer.from(original));

    store.armBodyPause();
    const publicRead = readPausedContent(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`, false);
    await settledWithin(store.bodyPaused, 2000);
    const second = new TextEncoder().encode("<p>second-pass</p>");
    const replacedAgain = await putContent(baseUrl, artifact.id, "during-public.html", second);
    expect(replacedAgain.status).toBe(200);
    store.continueBody();
    const publicBody = await publicRead;
    expect(publicBody.status).toBe(200);
    expect(publicBody.bytes.byteLength).toBe(Number(publicBody.contentLength));
    expect(Buffer.from(publicBody.bytes)).toEqual(Buffer.from(next));

    const settled = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(settled.headers.get("content-length")).toBe(String(second.byteLength));
    expect(Buffer.from(await settled.arrayBuffer())).toEqual(Buffer.from(second));
    const publicSettled = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
    expect(publicSettled.headers.get("content-length")).toBe(String(second.byteLength));
    expect(Buffer.from(await publicSettled.arrayBuffer())).toEqual(Buffer.from(second));
  });

  it("ends parallel replaces with one object whose size matches the row", async () => {
    const artifact = await upload(baseUrl, "race.html", new TextEncoder().encode("<p>seed</p>"));
    const bodies = Array.from({ length: 20 }, (_, index) => {
      const marker = String(index).padStart(2, "0");
      return new TextEncoder().encode(`<p>${marker}${"x".repeat(80 + index)}</p>`);
    });
    const responses = await Promise.all(
      bodies.map((bytes, index) => putContent(baseUrl, artifact.id, `race-${index}.html`, bytes)),
    );
    const statuses = responses.map((response) => response.status);
    expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);
    expect(statuses).toContain(200);
    for (const response of responses) {
      if (response.status === 409) {
        expect((await errorOf(response)).code).toBe("CONTENT_CONFLICT");
      } else {
        await response.arrayBuffer();
      }
    }
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const stored = store.objects.get(row.objectKey);
    expect(stored?.byteLength).toBe(row.sizeBytes);
    const winner = bodies.find((bytes) => stored && Buffer.from(stored).equals(Buffer.from(bytes)));
    expect(winner).toBeDefined();
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(content.headers.get("content-length")).toBe(String(row.sizeBytes));
    const received = Buffer.from(await content.arrayBuffer());
    expect(received.byteLength).toBe(row.sizeBytes);
    expect(received.equals(Buffer.from(stored ?? new Uint8Array()))).toBe(true);
  });

  it("ends parallel named replaces with content and name from the same request", async () => {
    const artifact = await upload(baseUrl, "named-parallel.html", new TextEncoder().encode("<p>seed</p>"), {
      name: "seed",
    });
    const bodies = Array.from({ length: 20 }, (_, index) => {
      const marker = String(index).padStart(2, "0");
      return {
        name: `race-${marker}`,
        bytes: new TextEncoder().encode(`<p>${marker}${"y".repeat(80 + index)}</p>`),
      };
    });
    const responses = await Promise.all(
      bodies.map((body, index) => putContent(baseUrl, artifact.id, `named-race-${index}.html`, body.bytes, { name: body.name })),
    );
    const statuses = responses.map((response) => response.status);
    expect(statuses.every((status) => status === 200 || status === 409)).toBe(true);
    expect(statuses).toContain(200);
    for (const response of responses) {
      if (response.status === 409) {
        expect((await errorOf(response)).code).toBe("CONTENT_CONFLICT");
      } else {
        await response.arrayBuffer();
      }
    }
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const stored = store.objects.get(row.objectKey);
    const winner = bodies.find((body) => stored && Buffer.from(stored).equals(Buffer.from(body.bytes)));
    expect(winner).toBeDefined();
    expect(row.name).toBe(winner?.name);
    expect(row.sizeBytes).toBe(winner?.bytes.byteLength);
  });

  it("reads a legacy object from the key stored on its row", async () => {
    const id = "123e4567-e89b-42d3-a456-426614174111";
    const bytes = new TextEncoder().encode("<p>legacy-object</p>");
    const objectKey = `${id}.html`;
    store.objects.set(objectKey, bytes);
    await prisma.artifact.create({
      data: {
        id,
        creatorUserId: owner.userId,
        organizationId: localOrganizationFixture.id,
        accessType: "private",
        mimeType: "text/html",
        sizeBytes: bytes.byteLength,
        objectKey,
        uploadedAt: new Date(),
      },
    });
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${id}/content`);
    expect(content.status).toBe(200);
    expect(content.headers.get("content-length")).toBe(String(bytes.byteLength));
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(bytes));
  });

  it("returns json when content streaming fails before any bytes are sent", async () => {
    const artifact = await upload(baseUrl, "early.html", new TextEncoder().encode("<p>early</p>"));
    store.throwBeforeChunk = true;
    const response = await settledWithin(
      ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`).then(async (pending) => ({
        status: pending.status,
        error: await errorOf(pending),
      })),
      2000,
    );
    expect(response.status).toBe(503);
    expect(response.error).toEqual({
      code: "STORAGE_UNAVAILABLE",
      message: "Object storage is unavailable.",
    });
  });

  it("aborts a content response when storage fails after the first chunk", async () => {
    const bytes = new TextEncoder().encode(`<p>${"x".repeat(4096)}</p>`);
    const artifact = await upload(baseUrl, "partial.html", bytes);
    store.interruptAfterFirstChunk = true;
    const started = Date.now();
    let failure: unknown;
    try {
      await settledWithin(readContent(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`), 2000);
      failure = new Error("content response completed");
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).not.toMatch(/timed out/);
    expect((failure as Error).message).not.toBe("content response completed");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("returns original HTML unless format=markdown is requested", async () => {
    const bytes = new TextEncoder().encode(
      "<h1>Notes</h1><p>See <a href=\"https://example.com/docs\">docs</a>.</p><script>SECRETTOKEN</script>",
    );
    const artifact = await upload(baseUrl, "notes.html", bytes);

    const omitted = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`, {
      headers: { Accept: "text/markdown" },
    });
    expect(omitted.status).toBe(200);
    expect(Buffer.from(await omitted.arrayBuffer())).toEqual(Buffer.from(bytes));
    expectHtmlHeaders(omitted.headers);

    const explicit = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=html`);
    expect(explicit.status).toBe(200);
    expect(Buffer.from(await explicit.arrayBuffer())).toEqual(Buffer.from(bytes));
    expectHtmlHeaders(explicit.headers);

    const markdown = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=markdown`);
    expect(markdown.status).toBe(200);
    const markdownBytes = new Uint8Array(await markdown.arrayBuffer());
    const markdownText = new TextDecoder().decode(markdownBytes);
    expect(markdownText).toContain("# Notes");
    expect(markdownText).toContain("[docs](<https://example.com/docs>)");
    expect(markdownText).not.toContain("SECRETTOKEN");
    expect(markdownText).not.toContain("<script");
    expectMarkdownHeaders(markdown.headers, markdownBytes.byteLength);

    const stored = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await stored.arrayBuffer())).toEqual(Buffer.from(bytes));
    const notesKey = (await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).objectKey;
    expect(store.objects.get(notesKey)).toEqual(bytes);
    expect(await prisma.artifact.count()).toBe(1);

    const upper = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id.toUpperCase()}/content?format=markdown`);
    expect(upper.status).toBe(200);
    expect(await upper.text()).toBe(markdownText);
  });

  it("returns stored HTML bytes, including a leading BOM, for format=html", async () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("<p>Hi</p>", "utf8")]);
    const artifact = await upload(baseUrl, "bom.html", bytes);
    const response = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=html`);
    expect(response.status).toBe(200);
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
    expectHtmlHeaders(response.headers);
  });

  it("rewrites links for presentation=viewer and leaves stored HTML bytes unchanged", async () => {
    const bytes = Buffer.from(
      "<p><a href=\"https://example.com/docs\" target=\"_self\">Docs</a> <a href=\"javascript:alert(1)\">Bad</a> <a href=\"#section\">Section</a></p>",
      "utf8",
    );
    const artifact = await upload(baseUrl, "links.html", bytes);
    const stored = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await stored.arrayBuffer())).toEqual(bytes);
    const framed = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?presentation=viewer`);
    expect(framed.status).toBe(200);
    expectViewerHtmlHeaders(framed.headers);
    const storedPolicy = stored.headers.get("content-security-policy") ?? "";
    expect(storedPolicy).toContain("sandbox allow-scripts;");
    expect(storedPolicy).not.toContain("allow-popups");
    const html = await framed.text();
    expect(html).toContain('<meta name="referrer" content="no-referrer">');
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('href="#section"');
    expect(html).toContain('target="_self"');
    expect(html).not.toContain("javascript:");
    const created = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const token = created.share.shareUrl?.split("/").at(-1) ?? "";
    const publicRaw = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
    expect(Buffer.from(await publicRaw.arrayBuffer())).toEqual(bytes);
    const publicFramed = await globalThis.fetch(
      `${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content?presentation=viewer`,
    );
    expect(publicFramed.status).toBe(200);
    expectViewerHtmlHeaders(publicFramed.headers);
    const publicHtml = await publicFramed.text();
    expect(publicHtml).toContain('rel="noopener noreferrer"');
    expect(publicHtml).toContain('<meta name="referrer" content="no-referrer">');
    const publicRawPolicy = publicRaw.headers.get("content-security-policy") ?? "";
    expect(publicRawPolicy).not.toContain("allow-popups");
  });

  it("returns CONTENT_TOO_COMPLEX when Markdown output exceeds the conversion limit", async () => {
    const html = `<p>${"<".repeat(4_500_000)}</p>`;
    const artifact = await upload(baseUrl, "wide.html", Buffer.from(html, "utf8"));
    const started = Date.now();
    const response = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=markdown`);
    expect(response.status).toBe(422);
    expect(await errorOf(response)).toEqual({
      code: "CONTENT_TOO_COMPLEX",
      message: "Markdown output exceeds the conversion limit.",
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    const health = await ownerFetch(`${baseUrl}/api/v1/health`);
    expect(health.status).toBe(200);
  });

  it("returns CONVERSION_UNAVAILABLE when the Markdown worker pool is full", async () => {
    const previous = {
      concurrency: process.env.MARKDOWN_CONVERSION_CONCURRENCY,
      queue: process.env.MARKDOWN_CONVERSION_QUEUE,
    };
    process.env.MARKDOWN_CONVERSION_CONCURRENCY = "1";
    process.env.MARKDOWN_CONVERSION_QUEUE = "0";
    let releaseHeld = (): void => {};
    const gate = new Promise<void>((resolve) => {
      releaseHeld = resolve;
    });
    const held = withMarkdownConversionSlot(() => gate.then(() => "held"));
    try {
      const artifact = await upload(baseUrl, "busy.html", new TextEncoder().encode("<p>Busy</p>"));
      const started = Date.now();
      const response = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=markdown`);
      expect(response.status).toBe(503);
      expect(await errorOf(response)).toEqual({
        code: "CONVERSION_UNAVAILABLE",
        message: "Markdown conversion is busy. Try again.",
      });
      expect(Date.now() - started).toBeLessThan(1_000);
    } finally {
      releaseHeld();
      await held;
      if (previous.concurrency === undefined) {
        delete process.env.MARKDOWN_CONVERSION_CONCURRENCY;
      } else {
        process.env.MARKDOWN_CONVERSION_CONCURRENCY = previous.concurrency;
      }
      if (previous.queue === undefined) {
        delete process.env.MARKDOWN_CONVERSION_QUEUE;
      } else {
        process.env.MARKDOWN_CONVERSION_QUEUE = previous.queue;
      }
    }
  });

  it("stores markdown, renders it for the viewer, and keeps HTML conversion on HTML artifacts", async () => {
    const source = [
      "# Hello",
      "",
      "<script>alert(1)</script>",
      "",
      "[bad](javascript:alert(1))",
      "",
      "![x](https://evil.example/a.png)",
      "",
      "<img src=x onerror=alert(1)>",
      "",
      "[ok](https://example.com)",
      "",
      "[mail](mailto:person@example.com)",
      "",
      "- [x] done",
      "",
      "| a | b |",
      "| - | - |",
      "| 1 | 2 |",
    ].join("\n");
    const bytes = new TextEncoder().encode(source);
    const artifact = await upload(baseUrl, "launch notes.md", bytes);
    expect(artifact.mimeType).toBe("text/markdown");
    expect(artifact.storedFormat).toBe("markdown");
    expect(artifact.filename).toBe(`${artifact.id}.md`);
    expect(artifact.name).toBe("launch notes");
    expect(artifact.contentUrl).toBe(
      `http://localhost:3001/api/v1/artifacts/${artifact.id}/content?format=html`,
    );
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(row.mimeType).toBe("text/markdown");
    expect(row.objectKey.startsWith(`${artifact.id}/`)).toBe(true);
    expect(row.objectKey.endsWith(".md")).toBe(true);
    expect(store.objects.has(row.objectKey)).toBe(true);

    const long = await upload(baseUrl, "spec.markdown", new TextEncoder().encode("# Spec\n"));
    expect(long.mimeType).toBe("text/markdown");
    expect(long.name).toBe("spec");
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: long.id } })).objectKey.endsWith(".md")).toBe(true);

    const listed = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts`)).json());
    expect(listed.items.find((item) => item.id === artifact.id)?.storedFormat).toBe("markdown");
    const detail = artifactEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`)).json());
    expect(detail.artifact).toEqual(artifact);

    const omitted = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(omitted.status).toBe(200);
    expectMarkdownHeaders(omitted.headers, bytes.byteLength);
    expect(Buffer.from(await omitted.arrayBuffer())).toEqual(Buffer.from(bytes));

    const raw = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=markdown`);
    expect(raw.status).toBe(200);
    expectMarkdownHeaders(raw.headers, bytes.byteLength);
    expect(Buffer.from(await raw.arrayBuffer())).toEqual(Buffer.from(bytes));

    const rendered = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=html`);
    expect(rendered.status).toBe(200);
    expect(rendered.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const renderedPolicy = rendered.headers.get("content-security-policy") ?? "";
    expect(renderedPolicy).toBe(renderedMarkdownContentSecurityPolicy(["http://localhost:3000"]));
    expect(renderedPolicy.startsWith("sandbox allow-popups allow-popups-to-escape-sandbox;")).toBe(true);
    expect(renderedPolicy).not.toContain("allow-scripts");
    expect(renderedPolicy).not.toContain("allow-same-origin");
    expect(renderedPolicy).not.toContain("allow-top-navigation");
    expect(renderedPolicy).toContain("script-src 'none'");
    expect(renderedPolicy).toContain("style-src 'unsafe-inline'");
    const html = Buffer.from(await rendered.arrayBuffer()).toString("utf8");
    expect(html).not.toMatch(/<script/i);
    expect(html).toContain("&#x3C;script");
    expect(html).not.toContain("javascript:");
    expect(html).not.toMatch(/<img[^>]*onerror/i);
    expect(html).toContain('href="https://example.com"');
    expect(html).toContain('target="_blank"');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain("mailto:person@example.com");
    expect(html).toContain("https://evil.example/a.png");
    expect(html).toContain("<table");
    expect(html).toContain("checked");

    const empty = await postFile(baseUrl, "empty.md", new Uint8Array());
    expect(empty.status).toBe(400);
    expect((await errorOf(empty)).message).toBe("The file is empty.");
    const binary = await postFile(baseUrl, "binary.md", Uint8Array.from([0xff, 0xfe]));
    expect(binary.status).toBe(400);
    expect((await errorOf(binary)).message).toBe("The file is not valid UTF-8.");
    const nul = await postFile(baseUrl, "nul.html", Uint8Array.from([0x61, 0x00, 0x62]));
    expect(nul.status).toBe(400);
    expect((await errorOf(nul)).message).toBe("The file contains a NUL byte.");
    const bom = await upload(baseUrl, "bom.md", Uint8Array.from([0xef, 0xbb, 0xbf, 0x23, 0x20, 0x48, 0x69]));
    expect(bom.mimeType).toBe("text/markdown");
    const oversize = await postFile(baseUrl, "big.md", new Uint8Array(MAX_UPLOAD_BYTES + 1));
    expect(oversize.status).toBe(413);
    expect((await errorOf(oversize)).code).toBe("FILE_TOO_LARGE");
    const textFile = await postFile(baseUrl, "notes.txt", new TextEncoder().encode("plain"));
    expect(textFile.status).toBe(415);
    expect((await errorOf(textFile)).message).toBe("Only .html, .htm, .md, and .markdown files are supported.");

    const htmlArtifact = await upload(baseUrl, "page.html", new TextEncoder().encode("<h1>Page</h1><p>Body</p>"));
    const converted = await ownerFetch(`${baseUrl}/api/v1/artifacts/${htmlArtifact.id}/content?format=markdown`);
    expect(converted.status).toBe(200);
    expect(Buffer.from(await converted.arrayBuffer()).toString("utf8")).toContain("# Page");
    const sessionDetail = artifactEnvelopeSchema.parse(await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${htmlArtifact.id}`, {
      headers: { cookie: owner.cookie },
    })).json());
    const grantedHtml = new URL(sessionDetail.artifact.contentUrl);
    expect(grantedHtml.searchParams.has("format")).toBe(false);
    grantedHtml.searchParams.set("format", "markdown");
    const ignoredGrant = await globalThis.fetch(new URL(`${grantedHtml.pathname}${grantedHtml.search}`, baseUrl));
    expect(ignoredGrant.status).toBe(404);

    const markdownSession = artifactEnvelopeSchema.parse(await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { cookie: owner.cookie },
    })).json());
    const grantedMarkdown = new URL(markdownSession.artifact.contentUrl);
    expect(grantedMarkdown.searchParams.get("format")).toBe("html");
    expect(grantedMarkdown.searchParams.get("access")).toBeTruthy();
    const grantedRendered = await globalThis.fetch(new URL(`${grantedMarkdown.pathname}${grantedMarkdown.search}`, baseUrl));
    expect(grantedRendered.status).toBe(200);
    expect(grantedRendered.headers.get("content-type")).toContain("text/html");
    expect(grantedRendered.headers.get("content-security-policy") ?? "").not.toContain("allow-scripts");
    await grantedRendered.arrayBuffer();
    grantedMarkdown.searchParams.set("format", "markdown");
    const grantedSource = await globalThis.fetch(new URL(`${grantedMarkdown.pathname}${grantedMarkdown.search}`, baseUrl));
    expect(grantedSource.status).toBe(200);
    expectMarkdownHeaders(grantedSource.headers, bytes.byteLength);
    expect(Buffer.from(await grantedSource.arrayBuffer())).toEqual(Buffer.from(bytes));

    const shared = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const token = shared.share.shareUrl?.split("/").at(-1) ?? "";
    const visitor = "203.0.113.46";
    const publicDetail = publicArtifactEnvelopeSchema.parse(await (await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}`, {
      headers: { "x-forwarded-for": visitor },
    })).json());
    expect(publicDetail.artifact.mimeType).toBe("text/markdown");
    expect(publicDetail.artifact.storedFormat).toBe("markdown");
    expect(publicDetail.artifact.filename).toBe(`${artifact.id}.md`);
    const publicContent = new URL(publicDetail.artifact.contentUrl);
    expect(publicContent.searchParams.get("format")).toBe("html");
    const publicRendered = await globalThis.fetch(new URL(`${publicContent.pathname}${publicContent.search}`, baseUrl), {
      headers: { "x-forwarded-for": visitor },
    });
    expect(publicRendered.status).toBe(200);
    expect(publicRendered.headers.get("content-type")).toContain("text/html");
    expect(publicRendered.headers.get("content-security-policy") ?? "").not.toContain("allow-scripts");
    expect(Buffer.from(await publicRendered.arrayBuffer()).toString("utf8")).toContain("Hello");
    const publicSource = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content?format=markdown`, {
      headers: { "x-forwarded-for": visitor },
    });
    expect(publicSource.status).toBe(200);
    expectMarkdownHeaders(publicSource.headers, bytes.byteLength);
    expect(Buffer.from(await publicSource.arrayBuffer())).toEqual(Buffer.from(bytes));
    const publicHtml = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${htmlArtifact.id}/${"unused"}/content?format=markdown`);
    expect(publicHtml.status).toBe(404);
    const htmlShare = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${htmlArtifact.id}/share`, {
      method: "POST",
    })).json());
    const htmlToken = htmlShare.share.shareUrl?.split("/").at(-1) ?? "";
    const publicConverted = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${htmlArtifact.id}/${htmlToken}/content?format=markdown`, {
      headers: { "x-forwarded-for": "203.0.113.47" },
    });
    expect(publicConverted.status).toBe(400);
    expect(await errorOf(publicConverted)).toEqual({
      code: "INVALID_REQUEST",
      message: "Public links do not convert HTML to Markdown.",
    });

    const password = "correct horse battery";
    const locked = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${long.id}/share`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
    })).json());
    const lockedToken = locked.share.shareUrl?.split("/").at(-1) ?? "";
    const lockedIp = "203.0.113.48";
    const unlocked = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${long.id}/${lockedToken}/unlock`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": lockedIp },
      body: JSON.stringify({ password }),
    });
    expect(unlocked.status).toBe(200);
    const grant = publicUnlockEnvelopeSchema.parse(await unlocked.json()).grant?.token ?? "";
    const opened = publicArtifactEnvelopeSchema.parse(await (await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${long.id}/${lockedToken}`, {
      headers: { "x-forwarded-for": lockedIp, "x-factrove-share-grant": grant },
    })).json());
    expect(opened.artifact.contentUrl).toContain("ticket=");
    expect(opened.artifact.contentUrl).toContain("format=html");
    const ticketedUrl = new URL(opened.artifact.contentUrl);
    const ticketed = await globalThis.fetch(`${baseUrl}${ticketedUrl.pathname}${ticketedUrl.search}`);
    expect(ticketed.status).toBe(200);
    expect(ticketed.headers.get("content-type")).toContain("text/html");
    expect(Buffer.from(await ticketed.arrayBuffer()).toString("utf8")).toContain("Spec");

    const replaced = await putContent(baseUrl, htmlArtifact.id, "switched.md", new TextEncoder().encode("# Switched\n"));
    expect(replaced.status).toBe(200);
    const switched = artifactEnvelopeSchema.parse(await replaced.json()).artifact;
    expect(switched.id).toBe(htmlArtifact.id);
    expect(switched.mimeType).toBe("text/markdown");
    expect(switched.storedFormat).toBe("markdown");
    expect(switched.filename).toBe(`${htmlArtifact.id}.md`);
    const switchedRow = await prisma.artifact.findUniqueOrThrow({ where: { id: htmlArtifact.id } });
    expect(switchedRow.mimeType).toBe("text/markdown");
    expect(switchedRow.objectKey.endsWith(".md")).toBe(true);
    expect(switchedRow.contentRevision).toBe(1);
    const back = await putContent(baseUrl, htmlArtifact.id, "switched.html", new TextEncoder().encode("<p>Back</p>"));
    expect(back.status).toBe(200);
    const htmlAgain = artifactEnvelopeSchema.parse(await back.json()).artifact;
    expect(htmlAgain.mimeType).toBe("text/html");
    expect(htmlAgain.storedFormat).toBe("html");
    expect(htmlAgain.contentUrl).not.toContain("format=");
    const htmlRow = await prisma.artifact.findUniqueOrThrow({ where: { id: htmlArtifact.id } });
    expect(htmlRow.mimeType).toBe("text/html");
    expect(htmlRow.objectKey.endsWith(".html")).toBe(true);
    expect(htmlRow.contentRevision).toBe(2);

    const previousOutput = process.env.MARKDOWN_RENDER_MAX_OUTPUT_BYTES;
    process.env.MARKDOWN_RENDER_MAX_OUTPUT_BYTES = "1024";
    try {
      const limited = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=html`);
      expect(limited.status).toBe(422);
      expect(await errorOf(limited)).toEqual({
        code: "CONTENT_TOO_COMPLEX",
        message: "Rendered HTML exceeds the size limit.",
      });
    } finally {
      if (previousOutput === undefined) {
        delete process.env.MARKDOWN_RENDER_MAX_OUTPUT_BYTES;
      } else {
        process.env.MARKDOWN_RENDER_MAX_OUTPUT_BYTES = previousOutput;
      }
    }
  });

  it("rejects an unknown content format and keeps markdown failures as JSON", async () => {
    const artifact = await upload(baseUrl, "notes.html", new TextEncoder().encode("<p>Notes</p>"));
    const invalid = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=md`);
    expect(invalid.status).toBe(400);
    expect(await errorOf(invalid)).toEqual({
      code: "INVALID_REQUEST",
      message: "format must be html or markdown.",
    });

    const blank = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=`);
    expect(blank.status).toBe(400);
    expect((await errorOf(blank)).code).toBe("INVALID_REQUEST");

    const repeated = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=html&format=markdown`);
    expect(repeated.status).toBe(400);
    expect((await errorOf(repeated)).code).toBe("INVALID_REQUEST");

    const missing = await ownerFetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000000/content?format=markdown`);
    expect(missing.status).toBe(404);
    expect(await errorOf(missing)).toEqual({
      code: "ARTIFACT_NOT_FOUND",
      message: "Artifact was not found.",
    });

    store.failGet = true;
    const unavailable = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content?format=markdown`);
    expect(unavailable.status).toBe(503);
    expect(await errorOf(unavailable)).toEqual({
      code: "STORAGE_UNAVAILABLE",
      message: "Object storage is unavailable.",
    });
  });

  it("rejects a cookie upload whose origin is not the web app", async () => {
    const bytes = new TextEncoder().encode("<p>csrf</p>");
    const foreign = await postCookieFile(baseUrl, owner.cookie, "csrf.html", bytes, {
      origin: "http://evil.localhost:4000",
    });
    expect(foreign.status).toBe(403);
    expect(await errorOf(foreign)).toEqual({
      code: "FORBIDDEN",
      message: "This request origin is not allowed.",
    });
    expect(await prisma.artifact.count()).toBe(0);

    const foreignReferer = await postCookieFile(baseUrl, owner.cookie, "csrf.html", bytes, {
      referer: "http://evil.localhost:4000/form",
    });
    expect(foreignReferer.status).toBe(403);

    const missingOrigin = await postCookieFile(baseUrl, owner.cookie, "csrf.html", bytes);
    expect(missingOrigin.status).toBe(403);

    const headerBypass = await postCookieFile(baseUrl, owner.cookie, "csrf.html", bytes, {
      origin: "http://evil.localhost:4000",
      "x-api-key": owner.apiKey,
    });
    expect(headerBypass.status).toBe(403);

    const fromWeb = await postCookieFile(baseUrl, owner.cookie, "ok.html", bytes, {
      origin: "http://localhost:3000",
    });
    expect(fromWeb.status).toBe(201);

    const fromReferer = await postCookieFile(baseUrl, owner.cookie, "ref.html", bytes, {
      referer: "http://localhost:3000/library",
    });
    expect(fromReferer.status).toBe(201);

    const keyed = await postFile(baseUrl, "key.html", bytes, {}, owner.apiKey);
    expect(keyed.status).toBe(201);

    const form = new FormData();
    form.append("file", new Blob([Uint8Array.from(bytes)]), "keyed.html");
    const keyedForeign = await globalThis.fetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      body: form,
      headers: {
        authorization: `Bearer ${owner.apiKey}`,
        origin: "http://evil.localhost:4000",
      },
    });
    expect(keyedForeign.status).toBe(201);

    const anonymous = await globalThis.fetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      headers: { origin: "http://evil.localhost:4000" },
    });
    expect(anonymous.status).toBe(401);
  });

  it("allows only the configured web origin through CORS", async () => {
    const allowed = await ownerFetch(`${baseUrl}/api/v1/health`, {
      headers: { Origin: "http://localhost:3000" },
    });
    expect(allowed.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");

    const missing = await ownerFetch(`${baseUrl}/api/v1/health`);
    expect(missing.headers.get("access-control-allow-origin")).toBeNull();

    for (const origin of ["null", "http://evil.example"]) {
      const denied = await ownerFetch(`${baseUrl}/api/v1/health`, { headers: { Origin: origin } });
      expect(denied.headers.get("access-control-allow-origin")).toBeNull();
    }

    const preflight = await ownerFetch(`${baseUrl}/api/v1/artifacts`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "POST",
      },
    });
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(preflight.headers.get("access-control-allow-origin")).not.toBe("*");

    const authPreflight = await globalThis.fetch(`${baseUrl}/api/auth/sign-up/email`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    expect(authPreflight.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(authPreflight.headers.get("access-control-allow-credentials")).toBe("true");

    const nullPreflight = await ownerFetch(`${baseUrl}/api/v1/artifacts`, {
      method: "OPTIONS",
      headers: {
        Origin: "null",
        "Access-Control-Request-Method": "GET",
      },
    });
    expect(nullPreflight.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("starts without impersonating the seeded local user", async () => {
    const started = await createApp(config, new MemoryBlobStore());
    try {
      await started.listen(0, "127.0.0.1");
      const health = await globalThis.fetch(`${await started.getUrl()}/api/v1/health`);
      expect(health.status).toBe(200);
    } finally {
      await started.close();
    }
  });

  it("rejects product routes for a signed-in user with no organization", async () => {
    const isolated = new MemoryBlobStore();
    const noOrg = await createApp(config, isolated);
    try {
      await noOrg.listen(0, "127.0.0.1");
      const url = await noOrg.getUrl();
      const stranger = await signUp(url, {
        email: "stranger@example.invalid",
        password: "stranger-password-1",
        name: "Stranger",
      });
      const context = await globalThis.fetch(`${url}/api/v1/context`, { headers: { cookie: stranger.cookie } });
      expect(context.status).toBe(403);
      expect(await errorOf(context)).toEqual({
        code: "ORGANIZATION_SETUP_REQUIRED",
        message: "Create an organization to continue.",
      });
      const rejected = await postCookieFile(
        url,
        stranger.cookie,
        "shared.html",
        new TextEncoder().encode("<p>shared</p>"),
        { origin: "http://localhost:3000" },
      );
      expect(rejected.status).toBe(403);
      expect(await errorOf(rejected)).toEqual({
        code: "ORGANIZATION_SETUP_REQUIRED",
        message: "Create an organization to continue.",
      });
      expect(await prisma.artifact.count()).toBe(0);
    } finally {
      await noOrg.close();
    }
  });

  it("shares a private artifact with the current organization and hides it from everyone else", async () => {
    const bytes = new TextEncoder().encode("<p>share-org</p>");
    const artifact = await upload(baseUrl, "share-org.html", bytes, { name: "Share org" });
    expect(artifact.accessType).toBe("private");
    expect(artifact.organizationId).toBe(localOrganizationFixture.id);
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });

    const created = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "example-link-password" }),
    })).json());
    const shareUrl = created.share.shareUrl;
    expect(shareUrl).toBeTruthy();
    const protectedRow = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(protectedRow.shareTokenHash).not.toBeNull();
    expect(protectedRow.sharePasswordHash).not.toBeNull();

    const stranger = await createUserWithApiKey(prisma, {
      email: "org-share-stranger@example.invalid",
      name: "Stranger",
      keyName: "org-share-stranger",
    });
    await addOwnedOrganization(prisma, stranger.userId, "org-share-stranger-org");
    const reader = await createUserWithApiKey(prisma, {
      email: "org-share-reader@example.invalid",
      name: "Reader",
      keyName: "org-share-reader",
      organizationId: localOrganizationFixture.id,
    });
    const missingId = "00000000-0000-4000-8000-000000000077";
    const missing = await patchAccess(baseUrl, missingId, { accessType: "org_shared" }, { apiKey: owner.apiKey });
    const strangerDenied = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: stranger.apiKey });
    const readerDenied = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: reader.apiKey });
    expect(missing.status).toBe(404);
    expect(strangerDenied.status).toBe(404);
    expect(readerDenied.status).toBe(404);
    const missingError = await errorOf(missing);
    expect(await errorOf(strangerDenied)).toEqual(missingError);
    expect(await errorOf(readerDenied)).toEqual(missingError);
    const readerDetail = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { authorization: `Bearer ${reader.apiKey}` },
    });
    expect(readerDetail.status).toBe(404);
    expect(await errorOf(readerDetail)).toEqual(missingError);

    const anonymous = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" });
    expect(anonymous.status).toBe(401);
    expect(await errorOf(anonymous)).toEqual({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });

    const privateBody = await patchAccess(
      baseUrl,
      artifact.id,
      { accessType: "private", organizationId: localOrganizationFixture.id },
      { apiKey: owner.apiKey },
    );
    expect(privateBody.status).toBe(400);
    expect(await errorOf(privateBody)).toEqual({
      code: "INVALID_REQUEST",
      message: 'Send { "accessType": "org_shared", "organizationId": "<current organization id>" } to share a private artifact with that organization, or { "accessType": "private" } to make it private.',
    });
    const extra = await patchAccess(
      baseUrl,
      artifact.id,
      { accessType: "org_shared", organizationId: localOrganizationFixture.id, note: 1 },
      { apiKey: owner.apiKey },
    );
    expect(extra.status).toBe(400);
    expect((await errorOf(extra)).code).toBe("INVALID_REQUEST");
    const staleAudience = await patchAccess(
      baseUrl,
      artifact.id,
      { accessType: "org_shared", organizationId: "org-share-other" },
      { apiKey: owner.apiKey },
    );
    expect(staleAudience.status).toBe(409);
    expect(await errorOf(staleAudience)).toEqual({
      code: "ORGANIZATION_CHANGED",
      message: "The current organization changed. Confirm the organization and try again.",
    });
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).accessType).toBe("private");
    const primitive = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" },
      body: "true",
    });
    expect(primitive.status).toBe(400);
    expect(await errorOf(primitive)).toEqual({ code: "INVALID_REQUEST", message: "The request is invalid." });
    const nullJson = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" },
      body: "null",
    });
    expect(nullJson.status).toBe(400);
    expect(await errorOf(nullJson)).toEqual({ code: "INVALID_REQUEST", message: "The request is invalid." });
    const schemaMessage =
      'Send { "accessType": "org_shared", "organizationId": "<current organization id>" } to share a private artifact with that organization, or { "accessType": "private" } to make it private.';
    for (const body of ["[]", "[1]"]) {
      const arrayJson = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" },
        body,
      });
      expect(arrayJson.status).toBe(400);
      expect(await errorOf(arrayJson)).toEqual({ code: "INVALID_REQUEST", message: schemaMessage });
    }
    const tooLarge = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "application/json" },
      body: "x".repeat(102_401),
    });
    expect(tooLarge.status).toBe(413);
    expect(await errorOf(tooLarge)).toEqual({ code: "FILE_TOO_LARGE", message: "The request is too large." });
    const textBody = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      method: "PATCH",
      headers: { authorization: `Bearer ${owner.apiKey}`, "content-type": "text/plain" },
      body: "org_shared",
    });
    expect(textBody.status).toBe(400);

    const unchanged = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(unchanged.accessType).toBe("private");
    expect(unchanged.organizationId).toBe(localOrganizationFixture.id);
    expect(unchanged.shareTokenHash).toBe(protectedRow.shareTokenHash);
    expect(unchanged.sharePasswordHash).toBe(protectedRow.sharePasswordHash);
    expect(unchanged.objectKey).toBe(before.objectKey);
    expect(unchanged.contentRevision).toBe(before.contentRevision);

    const otherOrgId = "org-share-other";
    await prisma.organization.create({
      data: { id: otherOrgId, name: "Other Organization", slug: "org-share-other", createdAt: new Date() },
    });
    try {
    const shared = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: owner.apiKey });
    expect(shared.status).toBe(200);
    const body = artifactEnvelopeSchema.parse(await shared.json());
    expect(body.artifact.id).toBe(artifact.id);
    expect(body.artifact.accessType).toBe("org_shared");
    expect(body.artifact.organizationId).toBe(localOrganizationFixture.id);
    expect(body.artifact.shared).toBe(true);
    expect(body.artifact.passwordProtected).toBe(true);
    expect(body.artifact.name).toBe("Share org");
    expectPlainContentUrl(body.artifact.contentUrl, artifact.id);

    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(row.accessType).toBe("org_shared");
    expect(row.organizationId).toBe(localOrganizationFixture.id);
    expect(row.objectKey).toBe(before.objectKey);
    expect(row.contentRevision).toBe(before.contentRevision);
    expect(row.sizeBytes).toBe(before.sizeBytes);
    expect(row.shareToken).toBeTruthy();
    expect(row.shareTokenHash).not.toBeNull();
    expect(row.sharePasswordHash).not.toBeNull();
    const share = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
    expect(share.share.shareUrl).toBe(shareUrl);
    expect(share.share.passwordProtected).toBe(true);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(bytes));

    const again = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: owner.apiKey });
    expect(again.status).toBe(200);
    const repeated = artifactEnvelopeSchema.parse(await again.json());
    expect(repeated.artifact.accessType).toBe("org_shared");
    expect(repeated.artifact.organizationId).toBe(localOrganizationFixture.id);
    expect(repeated.artifact.updatedAt).toBe(body.artifact.updatedAt);
    const afterRepeat = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(afterRepeat.updatedAt.toISOString()).toBe(row.updatedAt.toISOString());
    expect(afterRepeat.shareTokenHash).toBe(row.shareTokenHash);
    expect(afterRepeat.sharePasswordHash).toBe(row.sharePasswordHash);
    const mismatchRepeat = await patchAccess(
      baseUrl,
      artifact.id,
      { accessType: "org_shared", organizationId: "org-share-other" },
      { apiKey: owner.apiKey },
    );
    expect(mismatchRepeat.status).toBe(200);
    const mismatched = artifactEnvelopeSchema.parse(await mismatchRepeat.json());
    expect(mismatched.artifact.accessType).toBe("org_shared");
    expect(mismatched.artifact.organizationId).toBe(localOrganizationFixture.id);
    expect(mismatched.artifact.updatedAt).toBe(body.artifact.updatedAt);
    const afterMismatch = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(afterMismatch.updatedAt.toISOString()).toBe(row.updatedAt.toISOString());
    expect(afterMismatch.organizationId).toBe(localOrganizationFixture.id);
    expect(afterMismatch.shareTokenHash).toBe(row.shareTokenHash);

    const readable = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { authorization: `Bearer ${reader.apiKey}` },
    });
    expect(readable.status).toBe(200);
    const readerWrite = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: reader.apiKey });
    expect(readerWrite.status).toBe(404);
    expect(await errorOf(readerWrite)).toEqual(missingError);
    const orgList = artifactListEnvelopeSchema.parse(
      await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts?view=org`, {
        headers: { authorization: `Bearer ${reader.apiKey}` },
      })).json(),
    );
    expect(orgList.items.map((item) => item.id)).toContain(artifact.id);

    const readerBack = await patchAccess(baseUrl, artifact.id, { accessType: "private" }, { apiKey: reader.apiKey });
    expect(readerBack.status).toBe(404);
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).accessType).toBe("org_shared");

    await prisma.artifact.update({ where: { id: artifact.id }, data: { organizationId: otherOrgId } });
    const parked = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const hiddenFromKey = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: owner.apiKey });
    expect(hiddenFromKey.status).toBe(404);
    const sessionShare = { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } };
    const stay = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, sessionShare);
    expect(stay.status).toBe(200);
    const stayed = artifactEnvelopeSchema.parse(await stay.json());
    expect(stayed.artifact.accessType).toBe("org_shared");
    expect(stayed.artifact.organizationId).toBe(otherOrgId);
    const parkedAfter = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(parkedAfter.updatedAt.toISOString()).toBe(parked.updatedAt.toISOString());
    expect(parkedAfter.shareTokenHash).toBe(row.shareTokenHash);
    expect(parkedAfter.sharePasswordHash).toBe(row.sharePasswordHash);
    const confirmStored = await patchAccess(
      baseUrl,
      artifact.id,
      { accessType: "org_shared", organizationId: otherOrgId },
      sessionShare,
    );
    expect(confirmStored.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await confirmStored.json()).artifact.organizationId).toBe(otherOrgId);
    const confirmNeither = await patchAccess(
      baseUrl,
      artifact.id,
      { accessType: "org_shared", organizationId: "org-share-neither" },
      sessionShare,
    );
    expect(confirmNeither.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await confirmNeither.json()).artifact.organizationId).toBe(otherOrgId);
    const parkedStill = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(parkedStill.updatedAt.toISOString()).toBe(parked.updatedAt.toISOString());
    expect(parkedStill.organizationId).toBe(otherOrgId);
    expect(parkedStill.shareTokenHash).toBe(row.shareTokenHash);
    } finally {
      await prisma.artifact.updateMany({
        where: { organizationId: otherOrgId },
        data: { organizationId: localOrganizationFixture.id },
      });
      await prisma.organization.deleteMany({ where: { id: otherOrgId } });
    }
  });

  it("rejects an API key whose creating user is not a member of the key organization", async () => {
    const solo = await createUserWithApiKey(prisma, {
      email: "no-org-share@example.invalid",
      name: "Solo",
      keyName: "solo",
      member: false,
    });
    const rejected = await patchAccess(
      baseUrl,
      "00000000-0000-4000-8000-000000000066",
      { accessType: "org_shared", organizationId: localOrganizationFixture.id },
      { apiKey: solo.apiKey },
    );
    expect(rejected.status).toBe(401);
    expect(await errorOf(rejected)).toEqual({
      code: "UNAUTHENTICATED",
      message: "Sign in to continue.",
    });
    expect(await prisma.artifact.count()).toBe(0);
  });

  it("accepts an owner cookie share and rejects a cross-site cookie write", async () => {
    const artifact = await upload(baseUrl, "cookie-share.html", new TextEncoder().encode("<p>cookie</p>"));
    const denied = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, {
      cookie: owner.cookie,
      headers: { origin: "https://evil.example" },
    });
    expect(denied.status).toBe(403);
    expect((await errorOf(denied)).code).toBe("FORBIDDEN");
    const missingOrigin = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { cookie: owner.cookie });
    expect(missingOrigin.status).toBe(403);
    const referer = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, {
      cookie: owner.cookie,
      headers: { referer: "http://localhost:3000/artifacts" },
    });
    expect(referer.status).toBe(200);
    expect(artifactEnvelopeSchema.parse(await referer.json()).artifact.accessType).toBe("org_shared");

    const second = await upload(baseUrl, "cookie-origin.html", new TextEncoder().encode("<p>origin</p>"));
    const allowed = await patchAccess(baseUrl, second.id, { accessType: "org_shared" }, {
      cookie: owner.cookie,
      headers: { origin: "http://localhost:3000" },
    });
    expect(allowed.status).toBe(200);
    const keyWithoutOrigin = await upload(baseUrl, "key-share.html", new TextEncoder().encode("<p>key</p>"));
    const keyed = await patchAccess(baseUrl, keyWithoutOrigin.id, { accessType: "org_shared" }, { apiKey: owner.apiKey });
    expect(keyed.status).toBe(200);

    const preflight = await ownerFetch(`${baseUrl}/api/v1/artifacts/${second.id}`, {
      method: "OPTIONS",
      headers: {
        Origin: "http://localhost:3000",
        "Access-Control-Request-Method": "PATCH",
        "Access-Control-Request-Headers": "content-type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toContain("PATCH");
    expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");
  });

  it("keeps one organization-shared row when two shares run together", async () => {
    const artifact = await upload(baseUrl, "race.html", new TextEncoder().encode("<p>race</p>"));
    await installArtifactUpdateAudit(prisma);
    try {
      const [first, second] = await Promise.all([
        patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: owner.apiKey }),
        patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: owner.apiKey }),
      ]);
      expect(first.status).toBe(200);
      expect(second.status).toBe(200);
      const left = artifactEnvelopeSchema.parse(await first.json()).artifact;
      const right = artifactEnvelopeSchema.parse(await second.json()).artifact;
      expect(left.accessType).toBe("org_shared");
      expect(right.accessType).toBe("org_shared");
      expect(left.organizationId).toBe(localOrganizationFixture.id);
      expect(right.organizationId).toBe(localOrganizationFixture.id);
      const rows = await prisma.artifact.findMany({ where: { id: artifact.id } });
      expect(rows).toHaveLength(1);
      expect(rows[0]?.accessType).toBe("org_shared");
      expect(rows[0]?.organizationId).toBe(localOrganizationFixture.id);
      expect(rows[0]?.shareTokenHash).toBeNull();
      expect(await artifactUpdateCount(prisma, artifact.id)).toBe(1);
    } finally {
      await removeArtifactUpdateAudit(prisma);
    }
  });

  it("keeps content and a public password when they race with organization sharing", async () => {
    const original = new TextEncoder().encode("<p>before</p>");
    const artifact = await upload(baseUrl, "race-content.html", original);
    const next = new TextEncoder().encode("<p>during-share</p>");
    const [patched, replaced] = await Promise.all([
      patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: owner.apiKey }),
      putContent(baseUrl, artifact.id, "during-share.html", next),
    ]);
    expect(patched.status).toBe(200);
    expect(replaced.status).toBe(200);
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(row.accessType).toBe("org_shared");
    expect(row.organizationId).toBe(localOrganizationFixture.id);
    expect(row.shareTokenHash).toBeNull();
    expect(row.sizeBytes).toBe(next.byteLength);
    const content = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(next));

    const protectedArtifact = await upload(baseUrl, "race-password.html", new TextEncoder().encode("<p>secret</p>"));
    const [sharedAccess, password] = await Promise.all([
      patchAccess(baseUrl, protectedArtifact.id, { accessType: "org_shared" }, { apiKey: owner.apiKey }),
      ownerFetch(`${baseUrl}/api/v1/artifacts/${protectedArtifact.id}/share`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: "example-link-password" }),
      }),
    ]);
    expect(sharedAccess.status).toBe(200);
    expect(password.status).toBe(200);
    const protectedRow = await prisma.artifact.findUniqueOrThrow({ where: { id: protectedArtifact.id } });
    expect(protectedRow.accessType).toBe("org_shared");
    expect(protectedRow.organizationId).toBe(localOrganizationFixture.id);
    expect(protectedRow.shareTokenHash).not.toBeNull();
    expect(protectedRow.sharePasswordHash).not.toBeNull();
    const share = shareEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${protectedArtifact.id}/share`)).json(),
    );
    expect(share.share.passwordProtected).toBe(true);
    expect(share.share.shared).toBe(true);
  });

  it("uses the session active organization when the caller belongs to more than one", async () => {
    const orgA = "org-active-a";
    const orgB = "org-active-b";
    await prisma.organization.createMany({
      data: [
        { id: orgA, name: "Organization A", slug: "org-active-a", createdAt: new Date() },
        { id: orgB, name: "Organization B", slug: "org-active-b", createdAt: new Date() },
      ],
    });
    try {
      await addMembership(prisma, owner.userId, orgA);
      await addMembership(prisma, owner.userId, orgB);
      const sessions = await prisma.session.updateMany({
        where: { userId: owner.userId },
        data: { activeOrganizationId: orgB },
      });
      expect(sessions.count).toBeGreaterThan(0);

      const context = contextEnvelopeSchema.parse(await (await globalThis.fetch(`${baseUrl}/api/v1/context`, {
        headers: { cookie: owner.cookie },
      })).json());
      expect(context.organization).toEqual({ id: orgB, name: "Organization B" });
      const keyed = await globalThis.fetch(`${baseUrl}/api/v1/context`, {
        headers: { authorization: `Bearer ${owner.apiKey}` },
      });
      expect(keyed.status).toBe(200);
      expect(contextEnvelopeSchema.parse(await keyed.json())).toEqual({
        user: { id: owner.userId, name: "Owner" },
        organization: { id: localOrganizationFixture.id, name: localOrganizationFixture.name },
      });

      const artifact = await uploadWithCookie(baseUrl, "active-org.html", new TextEncoder().encode("<p>active</p>"), owner.cookie);
      expect(artifact.organizationId).toBe(orgB);
      const stale = await patchAccess(
        baseUrl,
        artifact.id,
        { accessType: "org_shared", organizationId: orgA },
        { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } },
      );
      expect(stale.status).toBe(409);
      expect((await errorOf(stale)).code).toBe("ORGANIZATION_CHANGED");
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).accessType).toBe("private");
      const shared = await patchAccess(
        baseUrl,
        artifact.id,
        { accessType: "org_shared", organizationId: orgB },
        { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } },
      );
      expect(shared.status).toBe(200);
      expect(artifactEnvelopeSchema.parse(await shared.json()).artifact.organizationId).toBe(orgB);
    } finally {
      await prisma.session.updateMany({
        where: { userId: owner.userId },
        data: { activeOrganizationId: null },
      });
      await restoreOwnerMembership();
      await prisma.artifact.updateMany({
        where: { organizationId: { in: [orgA, orgB] } },
        data: { organizationId: localOrganizationFixture.id },
      });
      await prisma.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
    }
  });

  it("returns the same 404 envelope when organizationId is current, mismatched, or invalid", async () => {
    const artifact = await upload(baseUrl, "hidden-share.html", new TextEncoder().encode("<p>hidden</p>"));
    const shared = await patchAccess(baseUrl, artifact.id, { accessType: "org_shared" }, { apiKey: owner.apiKey });
    expect(shared.status).toBe(200);
    const stranger = await createUserWithApiKey(prisma, {
      email: "org-share-envelope-stranger@example.invalid",
      name: "Envelope Stranger",
      keyName: "envelope-stranger",
    });
    await addOwnedOrganization(prisma, stranger.userId, "org-share-envelope-stranger-org");
    const reader = await createUserWithApiKey(prisma, {
      email: "org-share-envelope-reader@example.invalid",
      name: "Envelope Reader",
      keyName: "envelope-reader",
      organizationId: localOrganizationFixture.id,
    });
    const readable = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { authorization: `Bearer ${reader.apiKey}` },
    });
    expect(readable.status).toBe(200);

    const missingId = "00000000-0000-4000-8000-000000000088";
    const bodies = [
      { accessType: "org_shared", organizationId: localOrganizationFixture.id },
      { accessType: "org_shared", organizationId: "org-share-other" },
      { accessType: "org_shared", organizationId: "" },
    ];
    const callers = [
      { id: artifact.id, apiKey: stranger.apiKey },
      { id: artifact.id, apiKey: reader.apiKey },
      { id: missingId, apiKey: owner.apiKey },
      { id: missingId, apiKey: reader.apiKey },
    ];
    const envelopes = [];
    for (const body of bodies) {
      for (const caller of callers) {
        const response = await patchAccess(baseUrl, caller.id, body, { apiKey: caller.apiKey });
        envelopes.push(await errorEnvelope(response));
      }
    }
    expect(envelopes).toHaveLength(12);
    for (const envelope of envelopes) {
      expect(envelope).toEqual(envelopes[0]);
    }
    expect(envelopes[0]).toEqual({
      status: 404,
      contentType: "application/json; charset=utf-8",
      cacheControl: "no-store",
      nosniff: "nosniff",
      retryAfter: null,
      body: { error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." } },
    });
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(row.accessType).toBe("org_shared");
    expect(row.organizationId).toBe(localOrganizationFixture.id);
  });

  it("lets only the creator make an organization artifact private, with the same 404 for everyone else", async () => {
    const artifact = await upload(baseUrl, "private-rules.html", new TextEncoder().encode("<p>rules</p>"), {
      accessType: "org_shared",
    });
    const stranger = await createUserWithApiKey(prisma, {
      email: "private-stranger@example.invalid",
      name: "Stranger",
      keyName: "private-stranger",
    });
    await addOwnedOrganization(prisma, stranger.userId, "private-stranger-org");
    const reader = await createUserWithApiKey(prisma, {
      email: "private-reader@example.invalid",
      name: "Reader",
      keyName: "private-reader",
      organizationId: localOrganizationFixture.id,
    });
    const body = { accessType: "private" };
    const missingId = "00000000-0000-4000-8000-000000000089";
    const envelopes = [];
    for (const [id, apiKey] of [
      [artifact.id, reader.apiKey],
      [artifact.id, stranger.apiKey],
      [missingId, owner.apiKey],
    ] as const) {
      envelopes.push(await errorEnvelope(await patchAccess(baseUrl, id, body, { apiKey })));
    }
    expect(envelopes[0]?.status).toBe(404);
    expect(envelopes[1]).toEqual(envelopes[0]);
    expect(envelopes[2]).toEqual(envelopes[0]);
    expect((await patchAccess(baseUrl, artifact.id, body)).status).toBe(401);
    const noOrigin = await patchAccess(baseUrl, artifact.id, body, { cookie: owner.cookie });
    expect(noOrigin.status).toBe(403);

    await prisma.artifact.update({ where: { id: artifact.id }, data: { deletionClaim: "claimed" } });
    expect((await patchAccess(baseUrl, artifact.id, body, { apiKey: owner.apiKey })).status).toBe(404);
    await prisma.artifact.update({ where: { id: artifact.id }, data: { deletionClaim: null } });
    expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).accessType).toBe("org_shared");

    const otherOrgId = "org-private-other";
    await prisma.organization.create({
      data: { id: otherOrgId, name: "Other Organization", slug: otherOrgId, createdAt: new Date() },
    });
    try {
      await prisma.artifact.update({ where: { id: artifact.id }, data: { organizationId: otherOrgId } });
      const otherKey = await patchAccess(baseUrl, artifact.id, body, { apiKey: owner.apiKey });
      expect(otherKey.status).toBe(404);
      const session = { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } };
      // A creator who is no longer a member of the artifact's organization cannot change it.
      const notMember = await patchAccess(baseUrl, artifact.id, body, session);
      expect(notMember.status).toBe(404);
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).accessType).toBe("org_shared");
      await addMembership(prisma, owner.userId, otherOrgId);
      await prisma.session.updateMany({
        where: { userId: owner.userId },
        data: { activeOrganizationId: localOrganizationFixture.id },
      });
      const changed = await patchAccess(baseUrl, artifact.id, body, session);
      expect(changed.status).toBe(200);
      const dto = artifactEnvelopeSchema.parse(await changed.json()).artifact;
      expect(dto.accessType).toBe("private");
      expect(dto.organizationId).toBe(otherOrgId);
    } finally {
      await prisma.session.updateMany({ where: { userId: owner.userId }, data: { activeOrganizationId: null } });
      await restoreOwnerMembership();
      await prisma.artifact.deleteMany({ where: { organizationId: otherOrgId } });
      await prisma.organization.deleteMany({ where: { id: otherOrgId } });
    }
  });

  it("does not write when the artifact is already private", async () => {
    const artifact = await upload(baseUrl, "already-private.html", new TextEncoder().encode("<p>kept</p>"));
    const created = shareEnvelopeSchema.parse(
      await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, { method: "POST" })).json(),
    );
    const before = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    const response = await patchAccess(baseUrl, artifact.id, { accessType: "private" }, { apiKey: owner.apiKey });
    expect(response.status).toBe(200);
    const dto = artifactEnvelopeSchema.parse(await response.json()).artifact;
    expect(dto.shared).toBe(true);
    const after = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(after).toEqual(before);
    const token = (created.share.shareUrl ?? "").split("/").pop() ?? "";
    expect((await globalThis.fetch(publicPath(baseUrl, artifact.id, token))).status).toBe(200);
  });

  it("keeps a link written while the request waits for the artifact", async () => {
    const artifact = await upload(baseUrl, "private-wait.html", new TextEncoder().encode("<p>wait</p>"), {
      accessType: "org_shared",
    });
    const response = await whileArtifactRowHeld(
      artifact.id,
      () => patchAccess(baseUrl, artifact.id, { accessType: "private" }, { apiKey: owner.apiKey }),
      async (tx) => {
        await tx.artifact.update({
          where: { id: artifact.id },
          data: { shareToken: "written-while-waiting", shareTokenHash: "a".repeat(64) },
        });
      },
    );
    expect(response.status).toBe(200);
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    expect(row.accessType).toBe("private");
    expect(row.shareToken).toBe("written-while-waiting");
    expect(row.shareTokenHash).toBe("a".repeat(64));
  });

  it("leaves a consistent row when making private races with link creation", async () => {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const artifact = await upload(baseUrl, `private-race-${attempt}.html`, new TextEncoder().encode("<p>race</p>"), {
        accessType: "org_shared",
      });
      const [changed, shared] = await Promise.all([
        patchAccess(baseUrl, artifact.id, { accessType: "private" }, { apiKey: owner.apiKey }),
        ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, { method: "POST" }),
      ]);
      expect(changed.status).toBe(200);
      expect(shared.status).toBe(200);
      const link = shareEnvelopeSchema.parse(await shared.json()).share.shareUrl;
      const now = shareEnvelopeSchema.parse(
        await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json(),
      ).share;
      const reported = artifactEnvelopeSchema.parse(await changed.json()).artifact;
      expect(reported.accessType).toBe("private");
      // Either order keeps the one link that the share request returned.
      expect(link).toBeTruthy();
      expect(now.shareUrl).toBe(link);
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).accessType).toBe("private");
    }
  });

  it("does not make private with a session revoked, or a membership removed, while it waits", async () => {
    for (const change of ["session", "member"] as const) {
      const artifact = await upload(baseUrl, `private-${change}.html`, new TextEncoder().encode("<p>held</p>"), {
        accessType: "org_shared",
      });
      const sessions = await prisma.session.findMany({ where: { userId: owner.userId } });
      try {
        const response = await whileArtifactRowHeld(
          artifact.id,
          () => patchAccess(baseUrl, artifact.id, { accessType: "private" }, {
            cookie: owner.cookie,
            headers: { origin: "http://localhost:3000" },
          }),
          async () => {
            if (change === "session") {
              await prisma.session.deleteMany({ where: { userId: owner.userId } });
            } else {
              await prisma.member.deleteMany({ where: { userId: owner.userId } });
            }
          },
        );
        expect(response.status).toBe(change === "session" ? 401 : 404);
        expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } })).accessType).toBe("org_shared");
      } finally {
        if (change === "session") {
          await prisma.session.createMany({ data: sessions });
        } else {
          await restoreOwnerMembership();
        }
      }
    }
  });

  it("does not share when membership is removed while the update is blocked", async () => {
    const { orgB, artifactId } = await prepareLockedShare("lock-member");
    await installArtifactUpdateAudit(prisma);
    try {
      const response = await shareWhileArtifactLocked(artifactId, orgB, async () => {
        await prisma.member.deleteMany({ where: { userId: owner.userId, organizationId: orgB } });
      });
      expect(response.status).toBe(409);
      expect(await errorOf(response)).toEqual({
        code: "ORGANIZATION_CHANGED",
        message: "The current organization changed. Confirm the organization and try again.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
    } finally {
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  });

  it("does not share when the active organization changes while the update is blocked", async () => {
    const { orgA, orgB, artifactId } = await prepareLockedShare("lock-active");
    await installArtifactUpdateAudit(prisma);
    try {
      const response = await shareWhileArtifactLocked(artifactId, orgB, async () => {
        await prisma.session.updateMany({
          where: { userId: owner.userId },
          data: { activeOrganizationId: orgA },
        });
      });
      expect(response.status).toBe(409);
      expect(await errorOf(response)).toEqual({
        code: "ORGANIZATION_CHANGED",
        message: "The current organization changed. Confirm the organization and try again.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
    } finally {
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  });

  it("does not share when the organization is deleted while the update is blocked", async () => {
    const { orgB, artifactId } = await prepareLockedShare("lock-org");
    await installArtifactUpdateAudit(prisma);
    try {
      const response = await shareWhileArtifactLocked(artifactId, orgB, async () => {
        await prisma.organization.delete({ where: { id: orgB } });
      });
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(409);
      expect(await errorOf(response)).toEqual({
        code: "ORGANIZATION_CHANGED",
        message: "The current organization changed. Confirm the organization and try again.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
      expect(await prisma.organization.findUnique({ where: { id: orgB } })).toBeNull();
    } finally {
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  });

  it("does not share an orphaned owner row when the creator foreign key is dropped", async () => {
    const { orgB, artifactId } = await prepareLockedShare("lock-user");
    const snapshot = await snapshotOwnerIdentity();
    await installArtifactUpdateAudit(prisma);
    // Defensive coverage only. Dropping the restrict constraint lets the owner row disappear
    // while this artifact still points at it. With the constraint present, that delete waits
    // on the artifact row instead of removing the user.
    await prisma.$executeRawUnsafe(`ALTER TABLE "artifact" DROP CONSTRAINT "artifact_creator_user_id_fkey"`);
    let constraintDropped = true;
    try {
      const response = await shareWhileArtifactLocked(artifactId, orgB, async () => {
        await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('lock_timeout', '2000', true)`;
          await tx.user.delete({ where: { id: owner.userId } });
        });
      });
      expect(await prisma.user.findUnique({ where: { id: owner.userId } })).toBeNull();
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(401);
      expect(await errorOf(response)).toEqual({
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(row.creatorUserId).toBe(owner.userId);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
    } finally {
      await restoreOwnerIdentity(snapshot);
      if (constraintDropped) {
        await prisma.$executeRawUnsafe(
          `ALTER TABLE "artifact" ADD CONSTRAINT "artifact_creator_user_id_fkey" FOREIGN KEY ("creator_user_id") REFERENCES "user"("id") ON DELETE RESTRICT ON UPDATE CASCADE`,
        );
        constraintDropped = false;
      }
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  });

  it("returns 409 without writing when the share lock timeout runs out while owner deletion waits", async () => {
    const { orgB, artifactId } = await prepareLockedShare("lock-user-fk");
    const snapshot = await snapshotOwnerIdentity();
    await installArtifactUpdateAudit(prisma);
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => {};
    const acquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    // Longer than the share's two attempts. Releasing early lets the delete and the share deadlock.
    const lock = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${artifactId}::uuid FOR UPDATE`;
      locked();
      await held;
    }, { timeout: 45_000 });
    let deleting: Promise<OwnerDeleteResult> = Promise.resolve({
      deleted: false,
      error: new Error("owner delete did not start"),
    });
    try {
      await acquired;
      const pending = patchAccess(
        baseUrl,
        artifactId,
        { accessType: "org_shared", organizationId: orgB },
        { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } },
      );
      await waitForArtifactRowLockWaiter(prisma);
      deleting = prisma.$transaction(async (tx) => {
        // Outlives the share's two attempts, then fails the restrict check once this test releases the artifact.
        await tx.$executeRaw`SELECT set_config('lock_timeout', '30000', true)`;
        await tx.$executeRaw`DELETE FROM "user" WHERE id = ${owner.userId}`;
      }, { timeout: 40_000 }).then(
        () => ({ deleted: true as const }),
        (error: unknown) => ({ deleted: false as const, error }),
      );
      await waitForOwnerDeleteWaitingOnArtifact(prisma);
      const response = await promiseWithDeadline(
        pending,
        20_000,
        "share did not finish within the lock-timeout budget",
      );
      // The delete is still waiting on artifact_creator_user_id_fkey and has not committed.
      // 409 is the share exhausting its lock timeout (one retry, then ORGANIZATION_CHANGED) with no write.
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(409);
      expect(await errorOf(response)).toEqual({
        code: "ORGANIZATION_CHANGED",
        message: "The current organization changed. Confirm the organization and try again.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(row.creatorUserId).toBe(owner.userId);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
      release();
      const deleteResult = await promiseWithDeadline(
        deleting,
        10_000,
        "owner delete did not finish after the artifact lock was released",
      );
      expect(deleteResult.deleted).toBe(false);
      if (!deleteResult.deleted) {
        expect(errorText(deleteResult.error)).toContain("artifact_creator_user_id_fkey");
      }
      expect(await prisma.user.findUnique({ where: { id: owner.userId } })).not.toBeNull();
    } finally {
      release();
      await lock.catch(() => undefined);
      const deleteResult = await deleting;
      if (deleteResult.deleted || (await prisma.user.findUnique({ where: { id: owner.userId } })) === null) {
        await restoreOwnerIdentity(snapshot);
      }
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  }, 50_000);

  it("does not share when the session is revoked while the update is blocked", async () => {
    const { orgB, artifactId } = await prepareLockedShare("lock-session");
    const sessions = await prisma.session.findMany({ where: { userId: owner.userId } });
    await installArtifactUpdateAudit(prisma);
    try {
      const response = await shareWhileArtifactLocked(artifactId, orgB, async () => {
        await prisma.session.deleteMany({ where: { userId: owner.userId } });
      });
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(401);
      expect(await errorOf(response)).toEqual({
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
    } finally {
      if ((await prisma.session.count({ where: { userId: owner.userId } })) === 0) {
        await prisma.session.createMany({ data: sessions });
      }
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  });

  it("does not share when the session expires while the update is blocked", async () => {
    const { orgB, artifactId } = await prepareLockedShare("lock-session-expiry");
    const sessions = await prisma.session.findMany({ where: { userId: owner.userId } });
    await installArtifactUpdateAudit(prisma);
    try {
      const response = await shareWhileArtifactLocked(artifactId, orgB, async () => {
        await prisma.session.updateMany({
          where: { userId: owner.userId },
          data: { expiresAt: new Date(Date.now() - 60_000) },
        });
      });
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(401);
      expect(await errorOf(response)).toEqual({
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
    } finally {
      for (const session of sessions) {
        await prisma.session.updateMany({
          where: { id: session.id },
          data: { expiresAt: session.expiresAt },
        });
      }
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  });

  it("does not share when the session expires after the transaction starts and before the write", async () => {
    const { orgB, artifactId } = await prepareLockedShare("lock-session-clock");
    const sessions = await prisma.session.findMany({ where: { userId: owner.userId } });
    await installArtifactUpdateAudit(prisma);
    try {
      const response = await shareWhileArtifactLocked(artifactId, orgB, async () => {
        // The share transaction has already started. This expiry is after that start and
        // before the UPDATE, which is the window CURRENT_TIMESTAMP would still treat as valid.
        await prisma.$executeRaw`
          UPDATE "session"
          SET "expiresAt" = date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC') + interval '250 milliseconds'
          WHERE "userId" = ${owner.userId}
        `;
        await new Promise((resolve) => setTimeout(resolve, 800));
      });
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(401);
      expect(await errorOf(response)).toEqual({
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
    } finally {
      for (const session of sessions) {
        await prisma.session.updateMany({
          where: { id: session.id },
          data: { expiresAt: session.expiresAt },
        });
      }
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  });

  it("does not change the project link when the session is revoked while the update waits", async () => {
    const projectId = randomUUID();
    const artifactId = randomUUID();
    await prisma.project.create({
      data: { id: projectId, organizationId: localOrganizationFixture.id, createdByUserId: owner.userId, name: "Session responsibility" },
    });
    await prisma.artifact.create({
      data: {
        id: artifactId,
        creatorUserId: owner.userId,
        organizationId: localOrganizationFixture.id,
        projectId,
        accessType: "private",
        type: "general",
        name: "Session test artifact",
        mimeType: "text/html",
        sizeBytes: 5,
        objectKey: `${artifactId}.html`,
        uploadedAt: new Date(),
      },
    });
    const sessions = await prisma.session.findMany({ where: { userId: owner.userId } });
    try {
      const response = await whileArtifactRowHeld(
        artifactId,
        () => patchProjectLink(
          baseUrl,
          artifactId,
          { projectId: null },
          { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } },
        ),
        async (tx) => {
          await tx.session.deleteMany({ where: { userId: owner.userId } });
        },
      );
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(404);
      expect(await errorOf(response)).toEqual({
        code: "ARTIFACT_NOT_FOUND",
        message: "Artifact was not found.",
      });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).projectId).toBe(projectId);
    } finally {
      if ((await prisma.session.count({ where: { userId: owner.userId } })) === 0 && sessions.length > 0) {
        await prisma.session.createMany({ data: sessions });
      }
      await prisma.artifact.delete({ where: { id: artifactId } });
      await prisma.project.delete({ where: { id: projectId } });
    }
  });

  it("does not change the project link when the API key is revoked while the update waits", async () => {
    const projectId = randomUUID();
    const artifactId = randomUUID();
    await prisma.project.create({
      data: { id: projectId, organizationId: localOrganizationFixture.id, createdByUserId: owner.userId, name: "API key responsibility" },
    });
    await prisma.artifact.create({
      data: {
        id: artifactId,
        creatorUserId: owner.userId,
        organizationId: localOrganizationFixture.id,
        projectId,
        accessType: "private",
        type: "general",
        name: "API key test artifact",
        mimeType: "text/html",
        sizeBytes: 5,
        objectKey: `${artifactId}.html`,
        uploadedAt: new Date(),
      },
    });
    const key = await prisma.apikey.findUniqueOrThrow({ where: { id: owner.keyId } });
    try {
      const response = await whileArtifactRowHeld(
        artifactId,
        () => patchProjectLink(baseUrl, artifactId, { projectId: null }, { apiKey: owner.apiKey }),
        async (tx) => {
          await tx.apikey.update({
            where: { id: owner.keyId },
            data: { key: `invalidated:${owner.keyId}`, enabled: false, updatedAt: new Date() },
          });
        },
      );
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(404);
      expect(await errorOf(response)).toEqual({
        code: "ARTIFACT_NOT_FOUND",
        message: "Artifact was not found.",
      });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).projectId).toBe(projectId);
    } finally {
      await prisma.apikey.update({
        where: { id: owner.keyId },
        data: { key: key.key, enabled: key.enabled, updatedAt: key.updatedAt },
      });
      await prisma.artifact.delete({ where: { id: artifactId } });
      await prisma.project.delete({ where: { id: projectId } });
    }
  });

  it("does not change the project link when the session expires while the update waits", async () => {
    const projectId = randomUUID();
    const artifactId = randomUUID();
    await prisma.project.create({
      data: { id: projectId, organizationId: localOrganizationFixture.id, createdByUserId: owner.userId, name: "Session expiry responsibility" },
    });
    await prisma.artifact.create({
      data: {
        id: artifactId,
        creatorUserId: owner.userId,
        organizationId: localOrganizationFixture.id,
        projectId,
        accessType: "private",
        type: "general",
        name: "Session expiry test artifact",
        mimeType: "text/html",
        sizeBytes: 5,
        objectKey: `${artifactId}.html`,
        uploadedAt: new Date(),
      },
    });
    const sessions = await prisma.session.findMany({ where: { userId: owner.userId } });
    try {
      const response = await whileArtifactRowHeld(
        artifactId,
        () => patchProjectLink(
          baseUrl,
          artifactId,
          { projectId: null },
          { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } },
        ),
        async (tx) => {
          await tx.session.updateMany({
            where: { userId: owner.userId },
            data: { expiresAt: new Date(Date.now() - 60_000) },
          });
        },
      );
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(404);
      expect(await errorOf(response)).toEqual({
        code: "ARTIFACT_NOT_FOUND",
        message: "Artifact was not found.",
      });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).projectId).toBe(projectId);
    } finally {
      for (const session of sessions) {
        await prisma.session.update({
          where: { id: session.id },
          data: { expiresAt: session.expiresAt },
        });
      }
      await prisma.artifact.delete({ where: { id: artifactId } });
      await prisma.project.delete({ where: { id: projectId } });
    }
  });

  it("does not change the project link when the API key expires while the update waits", async () => {
    const projectId = randomUUID();
    const artifactId = randomUUID();
    await prisma.project.create({
      data: { id: projectId, organizationId: localOrganizationFixture.id, createdByUserId: owner.userId, name: "API key expiry responsibility" },
    });
    await prisma.artifact.create({
      data: {
        id: artifactId,
        creatorUserId: owner.userId,
        organizationId: localOrganizationFixture.id,
        projectId,
        accessType: "private",
        type: "general",
        name: "API key expiry test artifact",
        mimeType: "text/html",
        sizeBytes: 5,
        objectKey: `${artifactId}.html`,
        uploadedAt: new Date(),
      },
    });
    const key = await prisma.apikey.findUniqueOrThrow({ where: { id: owner.keyId } });
    try {
      const response = await whileArtifactRowHeld(
        artifactId,
        () => patchProjectLink(baseUrl, artifactId, { projectId: null }, { apiKey: owner.apiKey }),
        async (tx) => {
          await tx.apikey.update({
            where: { id: owner.keyId },
            data: { expiresAt: new Date(Date.now() - 60_000) },
          });
        },
      );
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(404);
      expect(await errorOf(response)).toEqual({
        code: "ARTIFACT_NOT_FOUND",
        message: "Artifact was not found.",
      });
      expect((await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } })).projectId).toBe(projectId);
    } finally {
      await prisma.apikey.update({
        where: { id: owner.keyId },
        data: { expiresAt: key.expiresAt },
      });
      await prisma.artifact.delete({ where: { id: artifactId } });
      await prisma.project.delete({ where: { id: projectId } });
    }
  });

  it("returns 409 when the confirmed organization disappears before the foreign-key check", async () => {
    const { orgB, artifactId } = await prepareLockedShare("lock-org-fk");
    await installArtifactUpdateAudit(prisma);
    // The trigger deletes the organization after the UPDATE's membership check and before the
    // foreign-key check. Deleting it earlier makes actor lookup fail, so this is the deterministic
    // way to hit artifact_organization_id_fkey.
    await prisma.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION factrove_delete_org_on_share() RETURNS trigger
      LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.organization_id = 'org-lock-b' THEN
          DELETE FROM organization WHERE id = NEW.organization_id;
        END IF;
        RETURN NEW;
      END;
      $$
    `);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER factrove_delete_org_on_share
      BEFORE UPDATE ON artifact
      FOR EACH ROW EXECUTE FUNCTION factrove_delete_org_on_share()
    `);
    try {
      const response = await patchAccess(
        baseUrl,
        artifactId,
        { accessType: "org_shared", organizationId: orgB },
        { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } },
      );
      expect(response.status).not.toBe(500);
      expect(response.status).toBe(409);
      expect(await errorOf(response)).toEqual({
        code: "ORGANIZATION_CHANGED",
        message: "The current organization changed. Confirm the organization and try again.",
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
      expect(row.accessType).toBe("private");
      expect(row.organizationId).toBe(localOrganizationFixture.id);
      expect(await artifactUpdateCount(prisma, artifactId)).toBe(0);
      expect(await prisma.organization.findUnique({ where: { id: orgB } })).not.toBeNull();
    } finally {
      await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS factrove_delete_org_on_share ON artifact`);
      await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS factrove_delete_org_on_share()`);
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }
  });

  it("does not deadlock when a membership delete and a share race in either lock order", async () => {
    const first = await prepareLockedShare("lock-order-artifact");
    await installArtifactUpdateAudit(prisma);
    try {
      const artifactFirst = await shareWhileArtifactLocked(first.artifactId, first.orgB, async () => {
        await prisma.member.deleteMany({ where: { userId: owner.userId, organizationId: first.orgB } });
      });
      expect(artifactFirst.status).not.toBe(500);
      expect(artifactFirst.status).toBe(409);
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: first.artifactId } });
      expect(row.accessType).toBe("private");
      expect(await artifactUpdateCount(prisma, first.artifactId)).toBe(0);
    } finally {
      await removeArtifactUpdateAudit(prisma);
      await restoreLockedShare();
    }

    const second = await prepareLockedShare("lock-order-member");
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holding = (): void => {};
    const memberHeld = new Promise<void>((resolve) => {
      holding = resolve;
    });
    const memberLock = prisma.$transaction(async (tx) => {
      await tx.$executeRaw`
        DELETE FROM "member"
        WHERE "userId" = ${owner.userId} AND "organizationId" = ${second.orgB}
      `;
      holding();
      await held;
    }, { timeout: 15_000 });
    await Promise.race([
      memberHeld,
      memberLock.then(() => {
        throw new Error("membership lock ended before the share started");
      }),
    ]);
    let memberFirst: Response | null = null;
    const pending = patchAccess(
      baseUrl,
      second.artifactId,
      { accessType: "org_shared", organizationId: second.orgB },
      { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } },
    );
    try {
      const started = Date.now();
      memberFirst = await Promise.race([
        pending,
        new Promise<Response>((_, reject) => {
          setTimeout(() => reject(new Error("share deadlocked with the membership delete")), 2_500);
        }),
      ]);
      expect(Date.now() - started).toBeLessThan(2_500);
      expect(memberFirst.status).not.toBe(500);
      expect(memberFirst.status).toBe(200);
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: second.artifactId } });
      expect(row.accessType).toBe("org_shared");
      expect(row.organizationId).toBe(second.orgB);
    } finally {
      release();
      await memberLock.catch(() => undefined);
      if (!memberFirst) {
        await pending.catch(() => undefined);
      }
      await restoreLockedShare();
    }
  });

  it("keeps API keys hashed, revocable, and session-only to manage", async () => {
    const listed = await globalThis.fetch(`${baseUrl}/api/auth/api-key/list`, { headers: { cookie: owner.cookie } });
    expect(listed.status).toBe(200);
    const items = (await listed.json()) as { apiKeys: Array<{ id: string; start: string | null; key?: string }> };
    expect(items.apiKeys.some((item) => item.id === owner.keyId && item.start === owner.prefix)).toBe(true);
    expect(JSON.stringify(items)).not.toContain(owner.apiKey);

    const stored = await prisma.apikey.findUnique({ where: { id: owner.keyId } });
    expect(stored?.key).toBe(createHash("sha256").update(owner.apiKey).digest("base64url"));
    expect(stored?.key).not.toBe(owner.apiKey);

    const withKey = await globalThis.fetch(`${baseUrl}/api/auth/api-key/create`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${owner.apiKey}`,
        cookie: owner.cookie,
        "content-type": "application/json",
        origin: "http://localhost:3000",
      },
      body: JSON.stringify({ name: "from-key" }),
    });
    expect(withKey.status).toBe(401);
    expect(await withKey.text()).toContain("API key management requires a browser session.");

    const other = await signUpWithApiKey(baseUrl, {
      email: "other-key@example.invalid",
      password: "other-key-password",
      name: "Other Key",
      keyName: "other",
    });
    const hidden = await globalThis.fetch(`${baseUrl}/api/v1/artifacts`, {
      headers: { authorization: `Bearer ${other.apiKey}` },
    });
    expect(hidden.status).toBe(200);
    const privateArtifact = await upload(baseUrl, "secret.html", new TextEncoder().encode("<p>secret</p>"));
    const denied = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${privateArtifact.id}`, {
      headers: { authorization: `Bearer ${other.apiKey}` },
    });
    const missing = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000000`, {
      headers: { authorization: `Bearer ${other.apiKey}` },
    });
    expect(denied.status).toBe(404);
    expect(await errorOf(denied)).toEqual(await errorOf(missing));

    const foreign = await globalThis.fetch(`${baseUrl}/api/auth/api-key/delete`, {
      method: "POST",
      headers: { cookie: owner.cookie, "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({ keyId: other.keyId }),
    });
    expect(foreign.status).toBe(404);
    const stillThere = await globalThis.fetch(`${baseUrl}/api/v1/artifacts`, {
      headers: { authorization: `Bearer ${other.apiKey}` },
    });
    expect(stillThere.status).toBe(200);

    const revoked = await globalThis.fetch(`${baseUrl}/api/auth/api-key/delete`, {
      method: "POST",
      headers: { cookie: other.cookie, "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({ keyId: other.keyId }),
    });
    expect(revoked.status).toBe(200);
    const afterRevoke = await globalThis.fetch(`${baseUrl}/api/v1/artifacts`, {
      headers: { authorization: `Bearer ${other.apiKey}` },
    });
    expect(afterRevoke.status).toBe(401);

    const headerKey = await globalThis.fetch(`${baseUrl}/api/v1/context`, {
      headers: { "x-api-key": owner.apiKey },
    });
    expect(headerKey.status).toBe(401);

    const fallback = await globalThis.fetch(`${baseUrl}/api/v1/context`, {
      headers: { authorization: "Bearer not-a-real-key", cookie: owner.cookie },
    });
    expect(fallback.status).toBe(401);
  });

  it("creates an unguessable public link, opens it logged out, and revokes it", async () => {
    const bytes = new TextEncoder().encode("<p>shared secret</p>");
    const artifact = await upload(baseUrl, "secret.html", bytes);
    expect(artifact.shared).toBe(false);
    expect(artifact.viewerUrl).toBe(`http://localhost:3000/artifacts/${artifact.id}`);

    const hidden = await globalThis.fetch(publicPath(baseUrl, artifact.id, "a".repeat(43)));
    const unknown = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000000`);
    expect(hidden.status).toBe(404);
    const hiddenError = await errorOf(hidden);
    expect(hiddenError).toEqual(await errorOf(unknown));
    expect(JSON.stringify(hiddenError)).not.toContain("a".repeat(43));

    const anonymousShare = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, { method: "POST" });
    expect(anonymousShare.status).toBe(401);

    const created = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const shareUrl = created.share.shareUrl ?? "";
    const token = shareUrl.slice(shareUrl.lastIndexOf("/") + 1);
    expect(created.share.shared).toBe(true);
    expect(shareUrl).toBe(`http://localhost:3000/share/${artifact.id}/${token}`);
    expect(token).not.toBe(artifact.id);
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const storedShare = await prisma.artifact.findUnique({
      where: { id: artifact.id },
      select: { shareToken: true, shareTokenHash: true },
    });
    expect(storedShare?.shareToken).toBeTruthy();
    expect(storedShare?.shareToken).not.toBe(token);
    expect(storedShare?.shareToken ?? "").not.toContain(token);
    expect(storedShare?.shareTokenHash).toBe(createHash("sha256").update(token).digest("hex"));

    const shortPath = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}`);
    expect(shortPath.status).toBe(404);
    expect(shortPath.headers.get("referrer-policy")).toBe("no-referrer");
    expect(shortPath.headers.get("x-robots-tag")).toBe("noindex");
    expect(await errorOf(shortPath)).toEqual({ code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." });
    const extraPath = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/extra`);
    expect(extraPath.status).toBe(404);
    expect(await errorOf(extraPath)).toEqual({ code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." });

    const again = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    expect(again).toEqual(created);

    const listed = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts`)).json());
    expect(listed.items[0]?.shared).toBe(true);
    expect(JSON.stringify(listed)).not.toContain(token);

    const detail = artifactEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`)).json());
    expect(JSON.stringify(detail)).not.toContain(token);

    const opened = publicArtifactEnvelopeSchema.parse(await (await globalThis.fetch(publicPath(baseUrl, artifact.id, token))).json());
    expect(opened.artifact).not.toHaveProperty("creatorUserId");
    expect(opened.artifact).not.toHaveProperty("shareUrl");
    expect(opened.artifact.filename).toBe(`${artifact.id}.html`);
    const contentResponse = await globalThis.fetch(`${baseUrl}${new URL(opened.artifact.contentUrl).pathname}`);
    expect(contentResponse.status).toBe(200);
    expect(Buffer.from(await contentResponse.arrayBuffer())).toEqual(Buffer.from(bytes));
    expectHtmlHeaders(contentResponse.headers);
    expect(contentResponse.headers.get("x-robots-tag")).toBe("noindex");

    await prisma.artifact.update({ where: { id: artifact.id }, data: { uploadedAt: null } });
    const unpublished = await globalThis.fetch(publicPath(baseUrl, artifact.id, token));
    const unpublishedContent = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
    expect(unpublished.status).toBe(404);
    expect(unpublishedContent.status).toBe(404);
    expect(unpublished.headers.get("referrer-policy")).toBe("no-referrer");
    expect(unpublished.headers.get("x-robots-tag")).toBe("noindex");
    expect(await errorOf(unpublished)).toEqual(hiddenError);
    expect(await errorOf(unpublishedContent)).toEqual(hiddenError);
    await prisma.artifact.update({ where: { id: artifact.id }, data: { uploadedAt: new Date(artifact.uploadedAt) } });

    const privateContent = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
    expect(privateContent.status).toBe(404);

    const session = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "DELETE",
      headers: { cookie: owner.cookie, origin: "http://localhost:3000" },
    });
    expect(session.status).toBe(200);
    expect(shareEnvelopeSchema.parse(await session.json())).toEqual({ share: { shared: false, shareUrl: null, passwordProtected: false } });

    const revoked = await globalThis.fetch(publicPath(baseUrl, artifact.id, token));
    const missingArtifact = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000099`);
    expect(revoked.status).toBe(404);
    expect(revoked.headers.get("referrer-policy")).toBe("no-referrer");
    expect(revoked.headers.get("x-robots-tag")).toBe("noindex");
    const revokedError = await errorOf(revoked);
    expect(revokedError).toEqual(await errorOf(missingArtifact));
    expect(JSON.stringify(revokedError)).not.toContain(token);
    const revokedContent = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
    expect(revokedContent.status).toBe(404);
    expect(await errorOf(revokedContent)).toEqual(revokedError);

    const rotated = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const nextToken = rotated.share.shareUrl?.slice(rotated.share.shareUrl.lastIndexOf("/") + 1);
    expect(nextToken).not.toBe(token);
    const oldStillDead = await globalThis.fetch(publicPath(baseUrl, artifact.id, token));
    expect(oldStillDead.status).toBe(404);
    const fresh = await globalThis.fetch(publicPath(baseUrl, artifact.id, nextToken ?? ""));
    expect(fresh.status).toBe(200);

    const mixedCase = await globalThis.fetch(`${baseUrl}/API/V1/PUBLIC/artifacts/${artifact.id}`, {
      headers: { origin: "http://localhost:3000" },
    });
    expect(mixedCase.status).toBe(404);
    expect(mixedCase.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(mixedCase.headers.get("access-control-allow-credentials")).toBeNull();
    expect(mixedCase.headers.get("referrer-policy")).toBe("no-referrer");
    expect(mixedCase.headers.get("x-robots-tag")).toBe("noindex");
    expect(await errorOf(mixedCase)).toEqual({ code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." });
    const mixedPreflight = await globalThis.fetch(`${baseUrl}/Api/v1/public/artifacts/${artifact.id}/${"b".repeat(43)}`, {
      method: "OPTIONS",
      headers: { origin: "http://localhost:3000", "access-control-request-method": "POST" },
    });
    expect(mixedPreflight.status).toBe(204);
    expect(mixedPreflight.headers.get("access-control-allow-credentials")).toBeNull();
    expect(mixedPreflight.headers.get("access-control-allow-methods")).toBe("GET,HEAD,OPTIONS");
    expect(mixedPreflight.headers.get("referrer-policy")).toBe("no-referrer");
  });

  it("treats an unreadable share token as no link and lets the owner share again", async () => {
    const artifact = await upload(baseUrl, "rotated.html", new TextEncoder().encode("<p>rotated</p>"));
    const created = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const token = created.share.shareUrl?.split("/").at(-1) ?? "";
    const otherId = "123e4567-e89b-42d3-a456-426614174099";
    const key = deriveShareTokenKey(TEST_AUTH_SECRET);
    await prisma.artifact.update({
      where: { id: artifact.id },
      data: { shareToken: encryptShareToken(token, key, otherId) },
    });
    const unreadable = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
    expect(unreadable).toEqual({ share: { shared: false, shareUrl: null, passwordProtected: false } });
    const unreadableDetail = artifactEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`)).json());
    expect(unreadableDetail.artifact.shared).toBe(false);
    const hiddenDetail = await globalThis.fetch(publicPath(baseUrl, artifact.id, token));
    const hiddenContent = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
    expect(hiddenDetail.status).toBe(404);
    expect(hiddenContent.status).toBe(404);

    const swapped = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const swappedToken = swapped.share.shareUrl?.split("/").at(-1) ?? "";
    expect(swapped.share.shared).toBe(true);
    expect(swappedToken).not.toBe(token);
    await prisma.artifact.update({
      where: { id: artifact.id },
      data: { shareToken: encryptShareToken(createShareToken(), key, artifact.id) },
    });
    const mismatched = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
    expect(mismatched).toEqual({ share: { shared: false, shareUrl: null, passwordProtected: false } });

    const renewed = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const renewedToken = renewed.share.shareUrl?.split("/").at(-1) ?? "";
    expect(renewed.share.shared).toBe(true);
    const opened = await globalThis.fetch(publicPath(baseUrl, artifact.id, renewedToken));
    expect(opened.status).toBe(200);
  });

  it("revokes the old public link when the share token key rotates", async () => {
    const artifact = await upload(baseUrl, "key-rotation.html", new TextEncoder().encode("<p>rotated key</p>"));
    const created = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
    })).json());
    const token = created.share.shareUrl?.split("/").at(-1) ?? "";
    expect((await globalThis.fetch(publicPath(baseUrl, artifact.id, token))).status).toBe(200);

    config.shareTokenKey = "rotated-share-token-key-value-here";
    try {
      const ownerShare = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(ownerShare).toEqual({ share: { shared: false, shareUrl: null, passwordProtected: false } });
      const detail = artifactEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`)).json());
      expect(detail.artifact.shared).toBe(false);
      const listed = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts`)).json());
      expect(listed.items.find((item) => item.id === artifact.id)?.shared).toBe(false);

      const oldDetail = await globalThis.fetch(publicPath(baseUrl, artifact.id, token));
      const oldContent = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
      expect(oldDetail.status).toBe(404);
      expect(oldContent.status).toBe(404);
      const oldError = await errorOf(oldDetail);
      expect(oldError).toEqual({ code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." });
      expect(await errorOf(oldContent)).toEqual(oldError);
      expect(JSON.stringify(oldError)).not.toContain(token);

      const renewed = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
        method: "POST",
      })).json());
      const renewedToken = renewed.share.shareUrl?.split("/").at(-1) ?? "";
      expect(renewed.share.shared).toBe(true);
      expect(renewedToken).not.toBe(token);
      expect((await globalThis.fetch(publicPath(baseUrl, artifact.id, renewedToken))).status).toBe(200);
      expect((await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${renewedToken}/content`)).status).toBe(200);
      expect((await globalThis.fetch(publicPath(baseUrl, artifact.id, token))).status).toBe(404);
      const after = artifactEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`)).json());
      expect(after.artifact.shared).toBe(true);
    } finally {
      config.shareTokenKey = null;
    }
  });

  it("lets only the owner share, including an organization member who can already read", async () => {
    const artifact = await upload(baseUrl, "org.html", new TextEncoder().encode("<p>org</p>"), { accessType: "org_shared" });
    const member = await signUpInOrganization(baseUrl, prisma, {
      email: "member-share@example.invalid",
      password: "member-password-1",
      name: "Member",
      keyName: "member",
    }, localOrganizationFixture.id);
    const readable = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`, {
      headers: { authorization: `Bearer ${member.apiKey}` },
    });
    expect(readable.status).toBe(200);
    const denied = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
      method: "POST",
      headers: { authorization: `Bearer ${member.apiKey}` },
    });
    const missing = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000000/share`, {
      method: "POST",
      headers: { authorization: `Bearer ${member.apiKey}` },
    });
    expect(denied.status).toBe(404);
    expect(await errorOf(denied)).toEqual(await errorOf(missing));
  });

  it("accepts a session share from both the web origin and a different public base URL", async () => {
    const artifact = await upload(baseUrl, "session.html", new TextEncoder().encode("<p>session</p>"));
    const previousWeb = config.webOrigin;
    const previousBase = config.publicBaseUrl;
    config.webOrigin = "https://app.factrove.test";
    config.publicBaseUrl = "https://factrove.test";
    try {
      const denied = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
        method: "POST",
        headers: { cookie: owner.cookie, origin: "https://evil.example" },
      });
      expect(denied.status).toBe(403);

      const created = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
        method: "POST",
        headers: { cookie: owner.cookie, origin: "https://factrove.test" },
      });
      expect(created.status).toBe(200);
      const share = shareEnvelopeSchema.parse(await created.json());
      expect(share.share.shareUrl?.startsWith(`https://factrove.test/share/${artifact.id}/`)).toBe(true);

      const stopped = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
        method: "DELETE",
        headers: { cookie: owner.cookie, origin: "https://app.factrove.test" },
      });
      expect(stopped.status).toBe(200);
      expect(shareEnvelopeSchema.parse(await stopped.json())).toEqual({ share: { shared: false, shareUrl: null, passwordProtected: false } });
    } finally {
      config.webOrigin = previousWeb;
      config.publicBaseUrl = previousBase;
    }
  });

  it("builds share links and framing from a localhost base URL or a public domain", async () => {
    const bytes = new TextEncoder().encode("<p>domain</p>");
    const artifact = await upload(baseUrl, "domain.html", bytes);
    config.publicBaseUrl = "https://library.example.com";
    try {
      const created = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
        method: "POST",
      })).json());
      const token = created.share.shareUrl?.split("/").at(-1) ?? "";
      expect(created.share.shareUrl).toBe(`https://library.example.com/share/${artifact.id}/${token}`);
      const detail = artifactEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}`)).json());
      expect(detail.artifact.viewerUrl).toBe(`https://library.example.com/artifacts/${artifact.id}`);

      const content = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
      expect(content.status).toBe(200);
      const policy = content.headers.get("content-security-policy") ?? "";
      expect(policy).toContain("frame-ancestors https://library.example.com http://localhost:3000");
      expect(policy).toContain("sandbox allow-scripts;");
      expect(policy).not.toContain("allow-popups");
      expect(policy).not.toContain("allow-same-origin");

      const allowed = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`, {
        headers: { origin: "https://library.example.com" },
      });
      expect(allowed.headers.get("access-control-allow-origin")).toBe("https://library.example.com");
      expect(allowed.headers.get("access-control-allow-credentials")).toBeNull();
      const preflight = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`, {
        method: "OPTIONS",
        headers: {
          origin: "https://library.example.com",
          "access-control-request-method": "GET",
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get("access-control-allow-origin")).toBe("https://library.example.com");
      expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
      expect(preflight.headers.get("access-control-allow-methods")).toBe("GET,HEAD,OPTIONS");
      const local = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}`, {
        headers: { origin: "http://localhost:3000" },
      });
      expect(local.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
      const evil = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}`, {
        headers: { origin: "https://evil.example" },
      });
      expect(evil.headers.get("access-control-allow-origin")).toBeNull();
      const opaque = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}`, {
        headers: { origin: "null" },
      });
      expect(opaque.headers.get("access-control-allow-origin")).toBeNull();

      config.publicBaseUrl = "http://localhost:4000";
      const localShare = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(localShare.share.shareUrl).toBe(`http://localhost:4000/share/${artifact.id}/${token}`);
      const localContent = await globalThis.fetch(`${baseUrl}/api/v1/public/artifacts/${artifact.id}/${token}/content`);
      expect(localContent.headers.get("content-security-policy")).toContain(
        "frame-ancestors http://localhost:4000 http://localhost:3000",
      );
    } finally {
      config.publicBaseUrl = "http://localhost:3000";
    }
  });

  async function prepareLockedShare(label: string): Promise<{ orgA: string; orgB: string; artifactId: string }> {
    const orgA = "org-lock-a";
    const orgB = "org-lock-b";
    await prisma.organization.createMany({
      data: [
        { id: orgA, name: "Organization A", slug: "org-lock-a", createdAt: new Date() },
        { id: orgB, name: "Organization B", slug: "org-lock-b", createdAt: new Date() },
      ],
    });
    await prisma.member.deleteMany({ where: { userId: owner.userId } });
    await addMembership(prisma, owner.userId, orgA);
    await addMembership(prisma, owner.userId, orgB);
    const sessions = await prisma.session.updateMany({
      where: { userId: owner.userId },
      data: { activeOrganizationId: orgB },
    });
    expect(sessions.count).toBeGreaterThan(0);
    const artifactId = randomUUID();
    await prisma.artifact.create({
      data: {
        id: artifactId,
        creatorUserId: owner.userId,
        organizationId: localOrganizationFixture.id,
        accessType: "private",
        mimeType: "text/html",
        sizeBytes: label.length,
        objectKey: `${artifactId}.html`,
        uploadedAt: new Date(),
      },
    });
    const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: artifactId } });
    expect(stored.accessType).toBe("private");
    expect(stored.organizationId).toBe(localOrganizationFixture.id);
    return { orgA, orgB, artifactId };
  }

  // The owner's API key is bound to the membership id from sign-up. Restoring
  // that same row keeps the key usable after a test adds or removes memberships.
  async function restoreOwnerMembership(): Promise<void> {
    await prisma.member.deleteMany({ where: { userId: owner.userId } });
    await prisma.member.create({
      data: {
        id: ownerMemberId,
        organizationId: localOrganizationFixture.id,
        userId: owner.userId,
        role: "member",
        createdAt: new Date(),
      },
    });
  }

  async function restoreLockedShare(): Promise<void> {
    await prisma.session.updateMany({
      where: { userId: owner.userId },
      data: { activeOrganizationId: null },
    });
    await restoreOwnerMembership();
    await prisma.artifact.updateMany({
      where: { organizationId: { in: ["org-lock-a", "org-lock-b"] } },
      data: { organizationId: localOrganizationFixture.id, accessType: "private" },
    });
    await prisma.organization.deleteMany({ where: { id: { in: ["org-lock-a", "org-lock-b"] } } });
  }

  async function shareWhileArtifactLocked(
    artifactId: string,
    organizationId: string,
    mutate: () => Promise<void>,
  ): Promise<Response> {
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lock = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${artifactId}::uuid FOR UPDATE`;
      await held;
    }, { timeout: 20_000 });
    try {
      const pending = patchAccess(
        baseUrl,
        artifactId,
        { accessType: "org_shared", organizationId },
        { cookie: owner.cookie, headers: { origin: "http://localhost:3000" } },
      );
      await waitForArtifactRowLockWaiter(prisma);
      await mutate();
      release();
      return await pending;
    } finally {
      release();
      await lock;
    }
  }

  // Holds the artifact row lock until the request is waiting on it, then runs mutate and commits.
  async function whileArtifactRowHeld(
    artifactId: string,
    request: () => Promise<Response>,
    mutate: (tx: Prisma.TransactionClient) => Promise<void>,
  ): Promise<Response> {
    let locked = (): void => {};
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const lock = prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM artifact WHERE id = ${artifactId}::uuid FOR UPDATE`;
      locked();
      await held;
      await mutate(tx);
    }, { timeout: 20_000 });
    try {
      await isLocked;
      const pending = request();
      await waitForArtifactRowLockWaiter(prisma);
      release();
      await lock;
      return await pending;
    } finally {
      release();
      await lock;
    }
  }

  async function snapshotOwnerIdentity(): Promise<{
    user: Awaited<ReturnType<typeof prisma.user.findUniqueOrThrow>>;
    sessions: Awaited<ReturnType<typeof prisma.session.findMany>>;
    accounts: Awaited<ReturnType<typeof prisma.account.findMany>>;
    members: Awaited<ReturnType<typeof prisma.member.findMany>>;
    invitations: Awaited<ReturnType<typeof prisma.invitation.findMany>>;
  }> {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: owner.userId } });
    const [sessions, accounts, members, invitations] = await Promise.all([
      prisma.session.findMany({ where: { userId: owner.userId } }),
      prisma.account.findMany({ where: { userId: owner.userId } }),
      prisma.member.findMany({ where: { userId: owner.userId } }),
      prisma.invitation.findMany({ where: { inviterId: owner.userId } }),
    ]);
    return { user, sessions, accounts, members, invitations };
  }

  async function restoreOwnerIdentity(snapshot: {
    user: Awaited<ReturnType<typeof prisma.user.findUniqueOrThrow>>;
    sessions: Awaited<ReturnType<typeof prisma.session.findMany>>;
    accounts: Awaited<ReturnType<typeof prisma.account.findMany>>;
    members: Awaited<ReturnType<typeof prisma.member.findMany>>;
    invitations: Awaited<ReturnType<typeof prisma.invitation.findMany>>;
  }): Promise<void> {
    const existing = await prisma.user.findUnique({ where: { id: snapshot.user.id } });
    if (existing) {
      return;
    }
    await prisma.user.create({ data: snapshot.user });
    if (snapshot.accounts.length > 0) {
      await prisma.account.createMany({ data: snapshot.accounts });
    }
    if (snapshot.sessions.length > 0) {
      await prisma.session.createMany({ data: snapshot.sessions });
    }
    if (snapshot.members.length > 0) {
      await prisma.member.createMany({ data: snapshot.members });
    }
    if (snapshot.invitations.length > 0) {
      await prisma.invitation.createMany({ data: snapshot.invitations });
    }
  }

  describe("password-protected links", () => {
    const previousProxies = config.trustedProxies;
    let nextVisitor = 0;

    beforeAll(() => {
      config.trustedProxies = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
    });

    afterAll(() => {
      config.trustedProxies = previousProxies;
    });

    function visitorIp(): string {
      nextVisitor += 1;
      return `198.18.${Math.floor(nextVisitor / 250)}.${(nextVisitor % 250) + 1}`;
    }

    function asVisitor(ip: string, input: string, init: RequestInit = {}): Promise<Response> {
      const headers = new Headers(init.headers);
      headers.set("x-forwarded-for", ip);
      return globalThis.fetch(input, { ...init, headers });
    }

    function unlock(ip: string, id: string, token: string, password: unknown): Promise<Response> {
      return asVisitor(ip, `${publicPath(baseUrl, id, token)}/unlock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
    }

    async function unlockUntilReady(ip: string, id: string, token: string, password: string): Promise<Response> {
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const response = await unlock(ip, id, token, password);
        if (response.status === 503) {
          expect(expectRetryAfter(response)).toBe(1);
          expect((await errorOf(response)).code).toBe("UNLOCK_UNAVAILABLE");
          await new Promise((resolve) => setTimeout(resolve, 1_000));
          continue;
        }
        expect(response.status).not.toBe(429);
        return response;
      }
      throw new Error("unlock stayed busy");
    }

    async function grantFor(ip: string, id: string, token: string, password: string): Promise<string> {
      const response = await unlock(ip, id, token, password);
      expect(response.status).toBe(200);
      const envelope = publicUnlockEnvelopeSchema.parse(await response.json());
      if (!envelope.grant) {
        throw new Error("expected a grant");
      }
      return envelope.grant.token;
    }

    function openWithGrant(ip: string, id: string, token: string, grant?: string): Promise<Response> {
      return asVisitor(ip, publicPath(baseUrl, id, token), grant ? { headers: { "x-factrove-share-grant": grant } } : {});
    }

    async function shareWithPassword(id: string, password: string): Promise<{ token: string; shareUrl: string }> {
      const response = await ownerFetch(`${baseUrl}/api/v1/artifacts/${id}/share`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      expect(response.status).toBe(200);
      const envelope = shareEnvelopeSchema.parse(await response.json());
      expect(envelope.share.passwordProtected).toBe(true);
      const shareUrl = envelope.share.shareUrl ?? "";
      return { token: shareUrl.slice(shareUrl.lastIndexOf("/") + 1), shareUrl };
    }

    function contentPath(contentUrl: string): string {
      const url = new URL(contentUrl);
      return `${baseUrl}${url.pathname}${url.search}`;
    }

    it("takes access away from members and keeps the public link when made private", async () => {
      const bytes = new TextEncoder().encode("<p>was shared</p>");
      const artifact = await upload(baseUrl, "was-shared.html", bytes, { accessType: "org_shared" });
      const member = await createUserWithApiKey(prisma, {
        email: "private-member@example.invalid",
        name: "Member",
        keyName: "private-member",
        organizationId: localOrganizationFixture.id,
      });
      const detailUrl = `${baseUrl}/api/v1/artifacts/${artifact.id}`;
      const asMember = { headers: { authorization: `Bearer ${member.apiKey}` } };
      expect((await globalThis.fetch(detailUrl, asMember)).status).toBe(200);
      // The grant a member's browser session would hold in its content URL.
      const sessionId = await insertLiveSession(prisma, member.userId);
      const stored = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      const access = mintContentGrant({
        artifactId: artifact.id,
        userId: member.userId,
        sessionId,
        contentRevision: stored.contentRevision,
      }, TEST_AUTH_SECRET);
      const granted = `${detailUrl}/content?access=${encodeURIComponent(access)}`;
      expect((await globalThis.fetch(granted)).status).toBe(200);

      const { token } = await shareWithPassword(artifact.id, "correct horse 42");
      const ip = visitorIp();
      const grant = await grantFor(ip, artifact.id, token, "correct horse 42");
      const opened = publicArtifactEnvelopeSchema.parse(await (await openWithGrant(ip, artifact.id, token, grant)).json());
      const ticketed = contentPath(opened.artifact.contentUrl);

      const before = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      expect(before.shareTokenHash).not.toBeNull();

      const response = await patchAccess(baseUrl, artifact.id, { accessType: "private" }, {
        cookie: owner.cookie,
        headers: { origin: "http://localhost:3000" },
      });
      expect(response.status).toBe(200);
      const dto = artifactEnvelopeSchema.parse(await response.json()).artifact;
      expect(dto).toMatchObject({
        accessType: "private",
        organizationId: localOrganizationFixture.id,
        shared: true,
        passwordProtected: true,
      });
      const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
      expect(row.shareToken).toBe(before.shareToken);
      expect(row.shareTokenHash).toBe(before.shareTokenHash);
      expect(row.sharePasswordHash).toBe(before.sharePasswordHash);

      expect((await globalThis.fetch(detailUrl, asMember)).status).toBe(404);
      for (const query of ["", "?format=markdown", "?format=html"]) {
        expect((await globalThis.fetch(`${detailUrl}/content${query}`, asMember)).status).toBe(404);
      }
      const list = artifactListEnvelopeSchema.parse(
        await (await globalThis.fetch(`${baseUrl}/api/v1/artifacts?view=org`, asMember)).json(),
      );
      expect(list.items.map((item) => item.id)).not.toContain(artifact.id);
      expect((await globalThis.fetch(granted)).status).toBe(404);
      // The public link and its password are a separate setting. They work until the creator revokes them.
      expect((await openWithGrant(ip, artifact.id, token)).status).toBe(401);
      expect((await openWithGrant(ip, artifact.id, token, grant)).status).toBe(200);
      expect((await asVisitor(ip, ticketed)).status).toBe(200);
      const share = shareEnvelopeSchema.parse(await (await ownerFetch(`${detailUrl}/share`)).json());
      expect(share.share).toMatchObject({ shared: true, passwordProtected: true });
      expect(share.share.shareUrl?.endsWith(`/${token}`)).toBe(true);
      expect((await ownerFetch(`${detailUrl}/share`, { method: "DELETE" })).status).toBe(200);
      expect((await openWithGrant(ip, artifact.id, token, grant)).status).toBe(404);
      expect((await ownerFetch(`${detailUrl}/content`)).status).toBe(200);
    });

    it("hashes the password with Argon2id and shows a password page instead of content until it checks out", async () => {
      const bytes = new TextEncoder().encode("<p>locked secret</p>");
      const artifact = await upload(baseUrl, "locked.html", bytes);
      const password = "correct horse battery";
      const { token, shareUrl } = await shareWithPassword(artifact.id, password);
      expect(shareUrl).toBe(`http://localhost:3000/share/${artifact.id}/${token}`);
      expect(shareUrl).not.toContain(password);

      const stored = await prisma.artifact.findUnique({ where: { id: artifact.id }, select: { sharePasswordHash: true } });
      expect(stored?.sharePasswordHash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
      expect(stored?.sharePasswordHash).not.toContain(password);
      const ownerShare = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(ownerShare.share).toEqual({ shared: true, shareUrl, passwordProtected: true });
      const listed = artifactListEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts`)).json());
      expect(listed.items.find((item) => item.id === artifact.id)).toMatchObject({ shared: true, passwordProtected: true });
      expect(JSON.stringify(listed)).not.toContain(stored?.sharePasswordHash ?? "missing");
      const repeat = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
        method: "POST",
      })).json());
      expect(repeat.share).toEqual({ shared: true, shareUrl, passwordProtected: true });

      const ip = visitorIp();
      const locked = await openWithGrant(ip, artifact.id, token);
      expect(locked.status).toBe(401);
      expect(locked.headers.get("referrer-policy")).toBe("no-referrer");
      expect(locked.headers.get("x-robots-tag")).toBe("noindex");
      expect(await errorOf(locked)).toEqual({ code: "PASSWORD_REQUIRED", message: "This link needs a password." });

      const wrongToken = await openWithGrant(ip, artifact.id, "z".repeat(43));
      const missing = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/00000000-0000-4000-8000-000000000000`);
      expect(wrongToken.status).toBe(404);
      const notFound = await errorOf(wrongToken);
      expect(notFound).toEqual(await errorOf(missing));
      const wrongTokenUnlock = await unlock(ip, artifact.id, "z".repeat(43), password);
      expect(wrongTokenUnlock.status).toBe(404);
      expect(await errorOf(wrongTokenUnlock)).toEqual(notFound);
      const malformedUnlock = await unlock(ip, artifact.id, "short", password);
      expect(malformedUnlock.status).toBe(404);
      expect(await errorOf(malformedUnlock)).toEqual(notFound);

      const bareContent = await asVisitor(ip, `${publicPath(baseUrl, artifact.id, token)}/content`);
      expect(bareContent.status).toBe(401);
      expect(await errorOf(bareContent)).toEqual({ code: "PASSWORD_REQUIRED", message: "This link needs a password." });
      const junkTicket = await asVisitor(ip, `${publicPath(baseUrl, artifact.id, token)}/content?ticket=t1.abc.def`);
      expect(junkTicket.status).toBe(401);

      const wrong = await unlock(ip, artifact.id, token, "correct horse batter");
      expect(wrong.status).toBe(401);
      expect(await errorOf(wrong)).toEqual({ code: "PASSWORD_INCORRECT", message: "That password is not right." });
      const empty = await unlock(ip, artifact.id, token, "");
      expect(empty.status).toBe(400);
      const notJson = await asVisitor(ip, `${publicPath(baseUrl, artifact.id, token)}/unlock`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `password=${encodeURIComponent(password)}`,
      });
      expect(notJson.status).toBe(400);
      expect((await errorOf(notJson)).code).toBe("INVALID_REQUEST");

      const unlocked = await unlock(ip, artifact.id, token, password);
      expect(unlocked.status).toBe(200);
      expect(unlocked.headers.get("cache-control")).toContain("no-store");
      expect(unlocked.headers.get("set-cookie")).toBeNull();
      const unlockText = await unlocked.text();
      expect(unlockText).not.toContain(password);
      const grant = publicUnlockEnvelopeSchema.parse(JSON.parse(unlockText)).grant;
      expect(grant?.token).toMatch(/^g1\./);
      const expiresIn = new Date(grant?.expiresAt ?? 0).getTime() - Date.now();
      expect(expiresIn).toBeGreaterThan(14 * 60_000);
      expect(expiresIn).toBeLessThanOrEqual(15 * 60_000);

      const opened = await openWithGrant(ip, artifact.id, token, grant?.token);
      expect(opened.status).toBe(200);
      const detail = publicArtifactEnvelopeSchema.parse(await opened.json()).artifact;
      expect(detail.passwordProtected).toBe(true);
      const contentUrl = new URL(detail.contentUrl);
      expect(`${contentUrl.origin}${contentUrl.pathname}`).toBe(
        `http://localhost:3001/api/v1/public/artifacts/${artifact.id}/${token}/content`,
      );
      expect(contentUrl.searchParams.get("ticket")).toMatch(/^t1\./);
      expect(detail.contentUrl).not.toContain(grant?.token ?? "missing");
      expect(detail.contentUrl).not.toContain(grant?.token.split(".")[2] ?? "missing");

      for (let use = 0; use < SHARE_TICKET_MAX_USES; use += 1) {
        const content = await asVisitor(ip, contentPath(detail.contentUrl));
        expect(content.status).toBe(200);
        expectHtmlHeaders(content.headers);
        expect(Buffer.from(await content.arrayBuffer())).toEqual(Buffer.from(bytes));
      }
      const spent = await asVisitor(ip, contentPath(detail.contentUrl));
      expect(spent.status).toBe(401);
      expect((await errorOf(spent)).code).toBe("PASSWORD_REQUIRED");

      const grantAsTicket = await asVisitor(
        ip,
        `${publicPath(baseUrl, artifact.id, token)}/content?ticket=${encodeURIComponent(grant?.token ?? "")}`,
      );
      expect(grantAsTicket.status).toBe(401);
      const ticketAsGrant = await openWithGrant(ip, artifact.id, token, contentUrl.searchParams.get("ticket") ?? "");
      expect(ticketAsGrant.status).toBe(401);

      const other = await upload(baseUrl, "other.html", new TextEncoder().encode("<p>other</p>"));
      const otherShare = await shareWithPassword(other.id, password);
      const crossed = await openWithGrant(ip, other.id, otherShare.token, grant?.token);
      expect(crossed.status).toBe(401);
      expect((await errorOf(crossed)).code).toBe("PASSWORD_REQUIRED");
    });

    it("serves replaced HTML from a password-protected link and rejects the unlock grant", async () => {
      const original = new TextEncoder().encode("<p>locked-before</p>");
      const next = new TextEncoder().encode("<p>locked-after</p>");
      const artifact = await upload(baseUrl, "locked-replace.html", original);
      const password = "correct horse battery";
      const shared = await shareWithPassword(artifact.id, password);
      const ip = visitorIp();
      const grant = await grantFor(ip, artifact.id, shared.token, password);
      const opened = publicArtifactEnvelopeSchema.parse(
        await (await openWithGrant(ip, artifact.id, shared.token, grant)).json(),
      ).artifact;
      const before = await asVisitor(ip, contentPath(opened.contentUrl));
      expect(before.status).toBe(200);
      expect(Buffer.from(await before.arrayBuffer())).toEqual(Buffer.from(original));

      const form = new FormData();
      form.append("file", new Blob(["<p>from-grant</p>"]), "grant.html");
      const denied = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`, {
        method: "PUT",
        headers: { "x-factrove-share-grant": grant },
        body: form,
      });
      expect(denied.status).toBe(401);
      expect(await errorOf(denied)).toEqual({
        code: "UNAUTHENTICATED",
        message: "Sign in to continue.",
      });
      const unchanged = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`);
      expect(Buffer.from(await unchanged.arrayBuffer())).toEqual(Buffer.from(original));

      const replaced = await putContent(baseUrl, artifact.id, "locked-after.html", next);
      expect(replaced.status).toBe(200);
      const again = shareEnvelopeSchema.parse(
        await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json(),
      );
      expect(again.share).toEqual({ shared: true, shareUrl: shared.shareUrl, passwordProtected: true });

      const reader = visitorIp();
      const nextGrant = await grantFor(reader, artifact.id, shared.token, password);
      const reopened = publicArtifactEnvelopeSchema.parse(
        await (await openWithGrant(reader, artifact.id, shared.token, nextGrant)).json(),
      ).artifact;
      const after = await asVisitor(reader, contentPath(reopened.contentUrl));
      expect(after.status).toBe(200);
      expect(after.headers.get("content-length")).toBe(String(next.byteLength));
      expect(Buffer.from(await after.arrayBuffer())).toEqual(Buffer.from(next));
    });

    it("invalidates grants when the password changes, is removed, the share is revoked, or the key rotates", async () => {
      const artifact = await upload(baseUrl, "rotating.html", new TextEncoder().encode("<p>rotating</p>"));
      const ip = visitorIp();
      const first = "first password value";
      const second = "second password value";
      const { token } = await shareWithPassword(artifact.id, first);
      const firstGrant = await grantFor(ip, artifact.id, token, first);
      expect((await openWithGrant(ip, artifact.id, token, firstGrant)).status).toBe(200);

      const changed = await shareWithPassword(artifact.id, second);
      expect(changed.token).toBe(token);
      expect((await openWithGrant(ip, artifact.id, token, firstGrant)).status).toBe(401);
      expect((await unlock(ip, artifact.id, token, first)).status).toBe(401);
      const secondGrant = await grantFor(ip, artifact.id, token, second);
      expect((await openWithGrant(ip, artifact.id, token, secondGrant)).status).toBe(200);

      await shareWithPassword(artifact.id, second);
      expect((await openWithGrant(ip, artifact.id, token, secondGrant)).status).toBe(401);
      const sameAgain = await grantFor(ip, artifact.id, token, second);
      const lockedDetail = publicArtifactEnvelopeSchema.parse(await (await openWithGrant(ip, artifact.id, token, sameAgain)).json()).artifact;

      const removed = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share/password`, {
        method: "DELETE",
        headers: { cookie: owner.cookie, origin: "http://localhost:3000" },
      });
      expect(removed.status).toBe(200);
      const removedShare = shareEnvelopeSchema.parse(await removed.json()).share;
      expect(removedShare.passwordProtected).toBe(false);
      expect(removedShare.shareUrl).toBe(`http://localhost:3000/share/${artifact.id}/${token}`);
      expect((await prisma.artifact.findUnique({ where: { id: artifact.id } }))?.sharePasswordHash).toBeNull();
      const lockedTicket = await asVisitor(ip, contentPath(lockedDetail.contentUrl));
      expect(lockedTicket.status).toBe(200);
      const openNow = await openWithGrant(ip, artifact.id, token);
      expect(openNow.status).toBe(200);
      const openDetail = publicArtifactEnvelopeSchema.parse(await openNow.json()).artifact;
      expect(openDetail.passwordProtected).toBe(false);
      expectPublicContentUrl(openDetail.contentUrl, artifact.id, token);
      expect((await unlock(ip, artifact.id, token, "anything at all")).status).toBe(200);
      const removedAgain = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share/password`, { method: "DELETE" });
      expect(shareEnvelopeSchema.parse(await removedAgain.json()).share.passwordProtected).toBe(false);

      await shareWithPassword(artifact.id, second);
      expect((await openWithGrant(ip, artifact.id, token, sameAgain)).status).toBe(401);
      const beforeRevoke = await grantFor(ip, artifact.id, token, second);
      const ticketed = publicArtifactEnvelopeSchema.parse(await (await openWithGrant(ip, artifact.id, token, beforeRevoke)).json()).artifact;

      const revoked = await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, { method: "DELETE" });
      expect(shareEnvelopeSchema.parse(await revoked.json())).toEqual({ share: { shared: false, shareUrl: null, passwordProtected: false } });
      const afterRevoke = await openWithGrant(ip, artifact.id, token, beforeRevoke);
      expect(afterRevoke.status).toBe(404);
      const revokedError = await errorOf(afterRevoke);
      expect(revokedError).toEqual({ code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." });
      const revokedContent = await asVisitor(ip, contentPath(ticketed.contentUrl));
      expect(revokedContent.status).toBe(404);
      expect(await errorOf(revokedContent)).toEqual(revokedError);
      const revokedUnlock = await unlock(ip, artifact.id, token, second);
      expect(revokedUnlock.status).toBe(404);
      expect(await errorOf(revokedUnlock)).toEqual(revokedError);
      expect((await prisma.artifact.findUnique({ where: { id: artifact.id } }))?.sharePasswordHash).toBeNull();

      const reshared = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
        method: "POST",
      })).json());
      expect(reshared.share.passwordProtected).toBe(false);
      const nextToken = reshared.share.shareUrl?.split("/").at(-1) ?? "";
      expect(nextToken).not.toBe(token);
      const relocked = await shareWithPassword(artifact.id, second);
      expect(relocked.token).toBe(nextToken);
      expect((await openWithGrant(ip, artifact.id, nextToken, beforeRevoke)).status).toBe(401);

      const keyedGrant = await grantFor(ip, artifact.id, nextToken, second);
      expect((await openWithGrant(ip, artifact.id, nextToken, keyedGrant)).status).toBe(200);
      config.shareTokenKey = "rotated-share-token-key-for-password-grants";
      try {
        const rotated = await openWithGrant(ip, artifact.id, nextToken, keyedGrant);
        expect(rotated.status).toBe(404);
        expect(await errorOf(rotated)).toEqual(revokedError);
        const state = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
        expect(state.share).toEqual({ shared: false, shareUrl: null, passwordProtected: false });
        const renewed = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`, {
          method: "POST",
        })).json());
        expect(renewed.share.passwordProtected).toBe(false);
      } finally {
        config.shareTokenKey = null;
      }
    });

    it("throttles failed password attempts per client and per share, apart from the view limit", async () => {
      const artifact = await upload(baseUrl, "throttled.html", new TextEncoder().encode("<p>throttled</p>"));
      const password = "throttle password";
      const { token } = await shareWithPassword(artifact.id, password);

      const noisy = visitorIp();
      for (let attempt = 0; attempt < PASSWORD_ATTEMPTS_PER_CLIENT; attempt += 1) {
        expect((await unlock(noisy, artifact.id, token, `wrong guess ${attempt}`)).status).toBe(401);
      }
      const blocked = await unlock(noisy, artifact.id, token, password);
      expect(blocked.status).toBe(429);
      expectRetryAfter(blocked);
      expect(await errorOf(blocked)).toEqual({ code: "RATE_LIMITED", message: "Too many password attempts. Try again later." });
      const blockedElsewhere = await unlock(noisy, artifact.id, "y".repeat(43), password);
      expect(blockedElsewhere.status).toBe(429);
      const stillViewable = await openWithGrant(noisy, artifact.id, token);
      expect(stillViewable.status).toBe(401);
      expect((await errorOf(stillViewable)).code).toBe("PASSWORD_REQUIRED");
      expect((await unlock(visitorIp(), artifact.id, token, password)).status).toBe(200);

      const prober = visitorIp();
      for (let attempt = 0; attempt < PASSWORD_ATTEMPTS_PER_CLIENT; attempt += 1) {
        expect((await unlock(prober, artifact.id, createShareToken(), password)).status).toBe(404);
      }
      expect((await unlock(prober, artifact.id, token, password)).status).toBe(429);

      const target = await upload(baseUrl, "per-share.html", new TextEncoder().encode("<p>per share</p>"));
      const targetShare = await shareWithPassword(target.id, password);
      const bystander = await upload(baseUrl, "bystander.html", new TextEncoder().encode("<p>bystander</p>"));
      const bystanderShare = await shareWithPassword(bystander.id, password);
      for (let attempt = 0; attempt < PASSWORD_ATTEMPTS_PER_SHARE; attempt += 1) {
        expect((await unlock(visitorIp(), target.id, targetShare.token, `distributed guess ${attempt}`)).status).toBe(401);
      }
      const fresh = visitorIp();
      const shareStillClosed = await unlock(fresh, target.id, targetShare.token, password);
      expect(shareStillClosed.status).toBe(429);
      expectRetryAfter(shareStillClosed);
      expect((await errorOf(shareStillClosed)).code).toBe("RATE_LIMITED");
      const shareWrong = await unlock(visitorIp(), target.id, targetShare.token, "still the wrong guess");
      expect(shareWrong.status).toBe(429);
      expectRetryAfter(shareWrong);
      expect((await errorOf(shareWrong)).code).toBe("RATE_LIMITED");
      expect((await unlock(fresh, bystander.id, bystanderShare.token, password)).status).toBe(200);

      const lockedState = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${target.id}/share`)).json());
      expect(lockedState.share.passwordProtected).toBe(true);
      expect(lockedState.share.guessesLockedOut).toBe(true);
    });

    it("does not charge a bucket for a non-JSON unlock body", async () => {
      const artifact = await upload(baseUrl, "cors-lock.html", new TextEncoder().encode("<p>cors lock</p>"));
      const password = "cors lock password";
      const { token } = await shareWithPassword(artifact.id, password);
      const ip = visitorIp();
      const unlockUrl = `${publicPath(baseUrl, artifact.id, token)}/unlock`;
      for (let attempt = 0; attempt < PASSWORD_ATTEMPTS_PER_CLIENT; attempt += 1) {
        const plain = await asVisitor(ip, unlockUrl, {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: password,
        });
        expect(plain.status).toBe(400);
        expect((await errorOf(plain)).code).toBe("INVALID_REQUEST");
      }
      const form = await asVisitor(ip, unlockUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: `password=${encodeURIComponent(password)}`,
      });
      expect(form.status).toBe(400);
      const empty = await asVisitor(ip, unlockUrl, { method: "POST" });
      expect(empty.status).toBe(400);
      expect((await unlock(ip, artifact.id, token, password)).status).toBe(200);
    });

    it("lets thirty-one correct visitors through and locks only after failed guesses", async () => {
      const artifact = await upload(baseUrl, "meeting.html", new TextEncoder().encode("<p>meeting</p>"));
      const password = "meeting password";
      const first = await shareWithPassword(artifact.id, password);
      for (let visitor = 0; visitor < PASSWORD_ATTEMPTS_PER_SHARE; visitor += 1) {
        expect((await unlock(visitorIp(), artifact.id, first.token, password)).status).toBe(200);
      }
      expect((await unlock(visitorIp(), artifact.id, first.token, password)).status).toBe(200);
      const openState = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(openState.share.guessesLockedOut).toBeUndefined();

      const exhausted = await upload(baseUrl, "reshare.html", new TextEncoder().encode("<p>reshare</p>"));
      const oldShare = await shareWithPassword(exhausted.id, password);
      for (let attempt = 0; attempt < PASSWORD_ATTEMPTS_PER_SHARE; attempt += 1) {
        expect((await unlock(visitorIp(), exhausted.id, oldShare.token, `old wrong ${attempt}`)).status).toBe(401);
      }
      const locked = await unlock(visitorIp(), exhausted.id, oldShare.token, password);
      expect(locked.status).toBe(429);
      expectRetryAfter(locked);
      expect((await errorOf(locked)).code).toBe("RATE_LIMITED");
      const lockedState = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${exhausted.id}/share`)).json());
      expect(lockedState.share.guessesLockedOut).toBe(true);

      const revoked = await ownerFetch(`${baseUrl}/api/v1/artifacts/${exhausted.id}/share`, { method: "DELETE" });
      expect(revoked.status).toBe(200);
      const next = await shareWithPassword(exhausted.id, "brand new password");
      expect(next.token).not.toBe(oldShare.token);
      expect((await unlock(visitorIp(), exhausted.id, next.token, "first wrong on the new link")).status).toBe(401);
      expect((await unlock(visitorIp(), exhausted.id, next.token, "brand new password")).status).toBe(200);
      const resetState = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${exhausted.id}/share`)).json());
      expect(resetState.share.guessesLockedOut).toBeUndefined();
    });

    it("does not let one IP's correct unlocks starve another IP", async () => {
      const password = "starve password";
      const shares: Array<{ id: string; token: string }> = [];
      for (let index = 0; index < 6; index += 1) {
        const artifact = await upload(baseUrl, `starve-${index}.html`, new TextEncoder().encode(`<p>starve ${index}</p>`));
        const shared = await shareWithPassword(artifact.id, password);
        shares.push({ id: artifact.id, token: shared.token });
      }
      // A minute rolling over mid-count would discount earlier attempts and admit the next one.
      frozenLimiterTime = performance.now();
      try {
        const attacker = visitorIp();
        const victim = visitorIp();
        for (let index = 0; index < 5; index += 1) {
          const share = shares[index];
          if (!share) {
            throw new Error("missing starve share");
          }
          for (let attempt = 0; attempt < 4; attempt += 1) {
            expect((await unlock(attacker, share.id, share.token, password)).status).toBe(200);
          }
        }
        expect(5 * 4).toBe(VERIFY_ATTEMPTS_PER_MINUTE);
        const last = shares[5];
        if (!last) {
          throw new Error("missing victim share");
        }
        const blocked = await unlock(attacker, last.id, last.token, password);
        expect(blocked.status).toBe(429);
        expectRetryAfter(blocked);
        expect((await errorOf(blocked)).code).toBe("RATE_LIMITED");
        expect((await unlock(victim, last.id, last.token, password)).status).toBe(200);
      } finally {
        frozenLimiterTime = undefined;
      }
    });

    it("does not let concurrent wrong guesses overshoot the share cap", async () => {
      const artifact = await upload(baseUrl, "overshoot.html", new TextEncoder().encode("<p>overshoot</p>"));
      const password = "overshoot password";
      const { token } = await shareWithPassword(artifact.id, password);
      for (let attempt = 0; attempt < PASSWORD_ATTEMPTS_PER_SHARE - 1; attempt += 1) {
        expect((await unlock(visitorIp(), artifact.id, token, `old miss ${attempt}`)).status).toBe(401);
      }
      const responses = await Promise.all(
        Array.from({ length: 16 }, (_, attempt) => unlock(visitorIp(), artifact.id, token, `parallel miss ${attempt}`)),
      );
      const statuses = responses.map((response) => response.status);
      expect(statuses.filter((status) => status === 401)).toHaveLength(1);
      expect(statuses.filter((status) => status === 200)).toHaveLength(0);
      expect(statuses.filter((status) => status === 429 || status === 503)).toHaveLength(15);
      await Promise.all(responses.map((response) => response.arrayBuffer()));
      const locked = await unlock(visitorIp(), artifact.id, token, password);
      expect(locked.status).toBe(429);
      expectRetryAfter(locked);
      const lockedState = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(lockedState.share.guessesLockedOut).toBe(true);
    });

    it("lets forty concurrent correct visitors through without locking the share", async () => {
      const artifact = await upload(baseUrl, "crowd.html", new TextEncoder().encode("<p>crowd</p>"));
      const password = "crowd password";
      const { token } = await shareWithPassword(artifact.id, password);
      const pending = Array.from({ length: 40 }, () => unlockUntilReady(visitorIp(), artifact.id, token, password));
      const during = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(during.share.guessesLockedOut).toBeUndefined();
      const responses = await Promise.all(pending);
      expect(responses.map((response) => response.status)).toEqual(Array.from({ length: 40 }, () => 200));
      const after = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(after.share.guessesLockedOut).toBeUndefined();
    });

    it("does not lock out concurrent correct visitors after twenty-nine failures", async () => {
      const artifact = await upload(baseUrl, "almost.html", new TextEncoder().encode("<p>almost</p>"));
      const password = "almost password";
      const { token } = await shareWithPassword(artifact.id, password);
      for (let attempt = 0; attempt < PASSWORD_ATTEMPTS_PER_SHARE - 1; attempt += 1) {
        expect((await unlock(visitorIp(), artifact.id, token, `seed miss ${attempt}`)).status).toBe(401);
      }
      const openState = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(openState.share.guessesLockedOut).toBeUndefined();
      const responses = await Promise.all(
        Array.from({ length: 4 }, () => unlockUntilReady(visitorIp(), artifact.id, token, password)),
      );
      expect(responses.map((response) => response.status)).toEqual([200, 200, 200, 200]);
      const after = shareEnvelopeSchema.parse(await (await ownerFetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/share`)).json());
      expect(after.share.guessesLockedOut).toBeUndefined();
    });

    it("does not hold the Argon2 gate while a share is in backoff", async () => {
      const limiter = app.get(PasswordAttemptLimiter);
      const sleeping = await upload(baseUrl, "backoff-sleep.html", new TextEncoder().encode("<p>sleep</p>"));
      const victim = await upload(baseUrl, "backoff-victim.html", new TextEncoder().encode("<p>victim</p>"));
      const password = "backoff delay password";
      const sleepingShare = await shareWithPassword(sleeping.id, password);
      const victimShare = await shareWithPassword(victim.id, password);
      for (let attempt = 0; attempt < 15; attempt += 1) {
        expect((await unlock(visitorIp(), sleeping.id, sleepingShare.token, `seed miss ${attempt}`)).status).toBe(401);
      }
      expect(limiter.shareDelayMs(hashShareToken(sleepingShare.token))).toBe(0);
      limiter.setDelayMaxMs(SHARE_DELAY_MAX_MS);
      expect(limiter.shareDelayMs(hashShareToken(sleepingShare.token))).toBeGreaterThan(0);
      try {
        const delayed = Array.from({ length: ARGON2_VERIFY_LIMIT }, (_, attempt) =>
          unlock(visitorIp(), sleeping.id, sleepingShare.token, `delayed miss ${attempt}`),
        );
        const started = Date.now();
        const other = await unlock(visitorIp(), victim.id, victimShare.token, password);
        expect(Date.now() - started).toBeLessThan(SHARE_DELAY_MAX_MS);
        expect(other.status).toBe(200);
        const delayedStatuses = (await Promise.all(delayed)).map((response) => response.status);
        expect(delayedStatuses.every((status) => status === 401 || status === 429)).toBe(true);
        expect(delayedStatuses).not.toContain(503);
      } finally {
        limiter.setDelayMaxMs(0);
      }
    });

    it("caps 65 parallel unlocks from one address before Argon2", async () => {
      const artifact = await upload(baseUrl, "parallel-ip.html", new TextEncoder().encode("<p>parallel ip</p>"));
      const password = "parallel ip password";
      const { token } = await shareWithPassword(artifact.id, password);
      const ip = visitorIp();
      const responses = await Promise.all(
        Array.from({ length: 65 }, (_, attempt) => unlock(ip, artifact.id, token, `wrong parallel ${attempt}`)),
      );
      const statuses = responses.map((response) => response.status);
      expect(statuses.filter((status) => status === 200)).toHaveLength(0);
      expect(statuses.filter((status) => status === 401).length).toBeLessThanOrEqual(PASSWORD_ATTEMPTS_PER_CLIENT);
      expect(statuses.filter((status) => status === 429 || status === 503).length).toBeGreaterThanOrEqual(55);
      expect(statuses).toHaveLength(65);
      for (const response of responses) {
        if (response.status === 429 || response.status === 503) {
          expectRetryAfter(response);
        }
      }
      await Promise.all(responses.map((response) => response.arrayBuffer()));
    });

    it("caps rotated addresses against one share before Argon2", async () => {
      const artifact = await upload(baseUrl, "rotated-ip.html", new TextEncoder().encode("<p>rotated ip</p>"));
      const password = "rotated ip password";
      const { token } = await shareWithPassword(artifact.id, password);
      const responses = await Promise.all(
        Array.from({ length: 65 }, (_, attempt) => unlock(visitorIp(), artifact.id, token, `rotated guess ${attempt}`)),
      );
      const statuses = responses.map((response) => response.status);
      expect(statuses.filter((status) => status === 200)).toHaveLength(0);
      expect(statuses.filter((status) => status === 401).length).toBeLessThanOrEqual(PASSWORD_ATTEMPTS_PER_SHARE);
      expect(statuses.filter((status) => status === 429 || status === 503).length).toBeGreaterThanOrEqual(35);
      expect(statuses).toHaveLength(65);
      await Promise.all(responses.map((response) => response.arrayBuffer()));
    });

    it("validates owner password changes and keeps the unlock route credential-free", async () => {
      const artifact = await upload(baseUrl, "controls.html", new TextEncoder().encode("<p>controls</p>"));
      const shareRoute = `${baseUrl}/api/v1/artifacts/${artifact.id}/share`;
      const json = { "content-type": "application/json" };

      const anonymous = await globalThis.fetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: "x" }) });
      expect(anonymous.status).toBe(401);
      const anonymousRemove = await globalThis.fetch(`${shareRoute}/password`, { method: "DELETE" });
      expect(anonymousRemove.status).toBe(401);

      const short = await ownerFetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: "short" }) });
      expect(short.status).toBe(400);
      expect(await errorOf(short)).toEqual({ code: "INVALID_REQUEST", message: "The password is invalid. Use at least 10 characters." });
      const nfcShort = await ownerFetch(shareRoute, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ password: "é".normalize("NFD").repeat(9) }),
      });
      expect(nfcShort.status).toBe(400);
      expect(await errorOf(nfcShort)).toEqual({ code: "INVALID_REQUEST", message: "The password is invalid. Use at least 10 characters." });
      const whitespace = await ownerFetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: "          " }) });
      expect(whitespace.status).toBe(400);
      expect(await errorOf(whitespace)).toEqual({
        code: "INVALID_REQUEST",
        message: "The password is invalid. Choose a password with letters or numbers.",
      });
      const repeated = await ownerFetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: "ababababab" }) });
      expect(repeated.status).toBe(400);
      expect(await errorOf(repeated)).toEqual({
        code: "INVALID_REQUEST",
        message: "The password is invalid. Use at least 4 different characters.",
      });
      const common = await ownerFetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: "password123" }) });
      expect(common.status).toBe(400);
      expect(await errorOf(common)).toEqual({ code: "INVALID_REQUEST", message: "The password is invalid. Choose a less common password." });
      const long = await ownerFetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: "p".repeat(129) }) });
      expect(long.status).toBe(400);
      const extra = await ownerFetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: "long enough", note: 1 }) });
      expect(extra.status).toBe(400);
      const typed = await ownerFetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: 12345678 }) });
      expect(typed.status).toBe(400);
      const form = await ownerFetch(shareRoute, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: JSON.stringify({ password: "long enough" }),
      });
      expect(form.status).toBe(400);
      const huge = await ownerFetch(shareRoute, { method: "POST", headers: json, body: JSON.stringify({ password: "p".repeat(5000) }) });
      expect(huge.status).toBe(400);
      expect((await prisma.artifact.findUnique({ where: { id: artifact.id } }))?.shareTokenHash).toBeNull();

      const unshared = await ownerFetch(`${shareRoute}/password`, { method: "DELETE" });
      expect(shareEnvelopeSchema.parse(await unshared.json())).toEqual({ share: { shared: false, shareUrl: null, passwordProtected: false } });

      const crossSite = await globalThis.fetch(shareRoute, {
        method: "POST",
        headers: { ...json, cookie: owner.cookie, origin: "https://evil.example" },
        body: JSON.stringify({ password: "long enough" }),
      });
      expect(crossSite.status).toBe(403);
      const session = await globalThis.fetch(shareRoute, {
        method: "POST",
        headers: { ...json, cookie: owner.cookie, origin: "http://localhost:3000" },
        body: JSON.stringify({ password: "long enough" }),
      });
      expect(session.status).toBe(200);
      expect(shareEnvelopeSchema.parse(await session.json()).share.passwordProtected).toBe(true);

      const member = await signUpWithApiKey(baseUrl, {
        email: "member-password@example.invalid",
        password: "member-password-1",
        name: "Member",
        keyName: "member",
      });
      const memberSet = await globalThis.fetch(shareRoute, {
        method: "POST",
        headers: { ...json, authorization: `Bearer ${member.apiKey}` },
        body: JSON.stringify({ password: "member override" }),
      });
      const memberRemove = await globalThis.fetch(`${shareRoute}/password`, {
        method: "DELETE",
        headers: { authorization: `Bearer ${member.apiKey}` },
      });
      expect(memberSet.status).toBe(404);
      expect(memberRemove.status).toBe(404);
      expect(shareEnvelopeSchema.parse(await (await ownerFetch(shareRoute)).json()).share.passwordProtected).toBe(true);

      const token = shareEnvelopeSchema.parse(await (await ownerFetch(shareRoute)).json()).share.shareUrl?.split("/").at(-1) ?? "";
      const unlockPreflight = await globalThis.fetch(`${publicPath(baseUrl, artifact.id, token)}/unlock`, {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      });
      expect(unlockPreflight.status).toBe(204);
      expect(unlockPreflight.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
      expect(unlockPreflight.headers.get("access-control-allow-methods")).toBe("POST,OPTIONS");
      expect(unlockPreflight.headers.get("access-control-allow-credentials")).toBeNull();
      expect(unlockPreflight.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("retry-after");
      const detailPreflight = await globalThis.fetch(publicPath(baseUrl, artifact.id, token), {
        method: "OPTIONS",
        headers: {
          origin: "http://localhost:3000",
          "access-control-request-method": "GET",
          "access-control-request-headers": "x-factrove-share-grant",
        },
      });
      expect(detailPreflight.headers.get("access-control-allow-methods")).toBe("GET,HEAD,OPTIONS");
      expect(detailPreflight.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("x-factrove-share-grant");
      expect(detailPreflight.headers.get("access-control-allow-credentials")).toBeNull();
      const postDetail = await globalThis.fetch(publicPath(baseUrl, artifact.id, token), { method: "POST" });
      expect(postDetail.status).toBe(404);
      expect((await errorOf(postDetail)).code).toBe("ARTIFACT_NOT_FOUND");

      const cookieUnlock = await globalThis.fetch(`${publicPath(baseUrl, artifact.id, token)}/unlock`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: owner.cookie,
          origin: "https://evil.example",
        },
        body: JSON.stringify({ password: "long enough" }),
      });
      expect(cookieUnlock.status).toBe(200);
    });

    it("returns the public 404 for a malformed percent-encoded share path", async () => {
      const artifact = await upload(baseUrl, "percent.html", new TextEncoder().encode("<p>percent</p>"));
      const { token } = await shareWithPassword(artifact.id, "percent path password");
      const broken = await rawPublicGet(baseUrl, `/api/v1/public/artifacts/${artifact.id}/%ZZ${token.slice(2)}`);
      expect(broken.status).toBe(404);
      expect(broken.json).toEqual({ error: { code: "ARTIFACT_NOT_FOUND", message: "Artifact was not found." } });
    });
  });
});

// Holds the password limiter's clock still, for a test that counts attempts exactly.
let frozenLimiterTime: number | undefined;

async function createApp(appConfig: ApiConfig, store: BlobStore): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [AppModule.register()],
  })
    .overrideProvider(API_CONFIG)
    .useValue(appConfig)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
    .overrideProvider(PasswordAttemptLimiter)
    .useValue(
      new PasswordAttemptLimiter(
        PASSWORD_ATTEMPTS_PER_CLIENT,
        PASSWORD_ATTEMPTS_PER_SHARE,
        PASSWORD_ATTEMPT_WINDOW_MS,
        () => frozenLimiterTime ?? performance.now(),
        PASSWORD_ATTEMPT_MAX_KEYS,
        0,
      ),
    )
    .compile();
  const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  configureHttpApp(application);
  try {
    await application.init();
  } catch (error) {
    await application.close();
    throw error;
  }
  return application;
}

function retainedBufferBytes(): number {
  const gc = (globalThis as { gc?: (options?: { type?: string; execution?: string }) => void }).gc;
  expect(typeof gc).toBe("function");
  gc?.({ type: "major", execution: "sync" });
  gc?.({ type: "major", execution: "sync" });
  return process.memoryUsage().arrayBuffers;
}

function filenameStarBody(boundary: string, preamble: string, encodedName = "caf%C3%83%C2%A9.html"): Buffer {
  return Buffer.concat([
    Buffer.from(
      `${preamble}\r\n--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename*=UTF-8''${encodedName}\r\n` +
        `Content-Type: text/html\r\n\r\n`,
      "utf8",
    ),
    Buffer.from("<p>star</p>"),
    Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"),
  ]);
}

function postMultipart(url: string, boundary: string, body: Buffer, apiKey = ownerApiKey): Promise<Response> {
  return globalThis.fetch(`${url}/api/v1/artifacts`, {
    method: "POST",
    headers: {
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
    body,
  });
}

function putMultipart(url: string, id: string, boundary: string, body: Buffer, apiKey = ownerApiKey): Promise<Response> {
  return globalThis.fetch(`${url}/api/v1/artifacts/${id}/content`, {
    method: "PUT",
    headers: {
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
      "content-type": `multipart/form-data; boundary=${boundary}`,
    },
    body,
  });
}

function filePartWithoutFilename(boundary: string, filename: string | undefined): Buffer {
  const disposition = filename === undefined
    ? `Content-Disposition: form-data; name="file"`
    : `Content-Disposition: form-data; name="file"; filename="${filename}"`;
  return Buffer.from(
    `--${boundary}\r\n${disposition}\r\nContent-Type: application/octet-stream\r\n\r\n<html></html>\r\n--${boundary}--\r\n`,
    "utf8",
  );
}

function rawRequest(
  url: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: Buffer,
): Promise<{ status: number; message: string }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: target.hostname,
      port: target.port,
      path,
      method,
      headers: {
        authorization: `Bearer ${ownerApiKey}`,
        ...headers,
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { message?: string } };
        resolve({ status: res.statusCode ?? 0, message: payload.error?.message ?? "" });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

type RawHttpMessage = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
};

function writeThenRead(
  url: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: Buffer,
): Promise<RawHttpMessage> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = openTcp(Number(target.port), target.hostname, () => {
      const headerLines = Object.entries({
        host: `${target.hostname}:${target.port}`,
        authorization: `Bearer ${ownerApiKey}`,
        "content-length": String(body.length),
        ...headers,
      }).map(([name, value]) => `${name}: ${value}`).join("\r\n");
      socket.write(`${method} ${path} HTTP/1.1\r\n${headerLines}\r\n\r\n`);
      writeSocket(socket, body).then(() => {
        readSocket(socket).then((received) => {
          socket.destroy();
          const parsed = readHttpMessages(received);
          const message = parsed[0];
          if (!message) {
            reject(new Error(`no response after ${received.length} bytes`));
            return;
          }
          resolve(message);
        }).catch(reject);
      }).catch(reject);
    });
    socket.on("error", reject);
  });
}

function slowPipelinedRead(
  url: string,
  artifactId: string,
  boundary: string,
): Promise<{ messages: RawHttpMessage[] }> {
  const target = new URL(url);
  const postBody = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="a.html"\r\nContent-Type: text/html\r\n\r\nhello\r\n--${boundary}--\r\n`,
    "utf8",
  );
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    const socket = openTcp(Number(target.port), target.hostname, () => {
      const common = `Host: ${target.hostname}:${target.port}\r\nAuthorization: Bearer ${ownerApiKey}\r\n`;
      socket.write(
        `GET /api/v1/artifacts/${artifactId}/content HTTP/1.1\r\n${common}Connection: keep-alive\r\n\r\n` +
        `POST /api/v1/artifacts HTTP/1.1\r\n${common}Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${postBody.length}\r\nConnection: keep-alive\r\n\r\n`,
      );
      writeSocket(socket, postBody).catch((error: unknown) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      });
    });
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      const received = Buffer.concat(chunks).length;
      socket.destroy();
      reject(new Error(`slow read stalled after ${received} bytes`));
    }, 20000);
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      socket.pause();
      setTimeout(() => {
        if (!socket.destroyed) {
          socket.resume();
        }
      }, 10);
    });
    socket.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ messages: readHttpMessages(Buffer.concat(chunks)) });
    });
    socket.on("error", (error) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(error);
      }
    });
  });
}

function backpressuredPipelinedRead(
  url: string,
  artifactId: string,
  boundary: string,
  postBody: Buffer,
): Promise<{ messages: RawHttpMessage[]; bytesSent: number; bytesSentAfterRead: number }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let settled = false;
    let bytesSent = 0;
    let bytesSentAfterRead = 0;
    let reading = false;
    const socket = openTcp(Number(target.port), target.hostname, () => {
      const common = `Host: ${target.hostname}:${target.port}\r\nAuthorization: Bearer ${ownerApiKey}\r\n`;
      socket.write(
        `GET /api/v1/artifacts/${artifactId}/content HTTP/1.1\r\n${common}Connection: keep-alive\r\n\r\n` +
        `POST /api/v1/artifacts HTTP/1.1\r\n${common}Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${postBody.length}\r\nConnection: keep-alive\r\n\r\n`,
      );
      const first = Math.min(32 * 1024, postBody.length);
      writeSocket(socket, postBody.subarray(0, first)).then(() => {
        bytesSent = first;
        sendRemainder();
      }).catch(fail);
    });
    const timer = setTimeout(() => {
      fail(new Error(`backpressured read stalled after ${Buffer.concat(chunks).length} bytes, sent ${bytesSent}`));
    }, 20000);
    const sendRemainder = (): void => {
      if (settled || bytesSent >= postBody.length) {
        return;
      }
      const end = Math.min(bytesSent + 16 * 1024, postBody.length);
      const ok = socket.write(postBody.subarray(bytesSent, end));
      bytesSent = end;
      if (reading) {
        bytesSentAfterRead = bytesSent;
      }
      if (bytesSent >= postBody.length) {
        return;
      }
      if (!ok) {
        socket.once("drain", sendRemainder);
        return;
      }
      setTimeout(sendRemainder, 15);
    };
    const fail = (error: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    socket.on("data", (chunk: Buffer) => {
      reading = true;
      chunks.push(chunk);
      socket.pause();
      setTimeout(() => {
        if (!socket.destroyed) {
          socket.resume();
        }
      }, 10);
    });
    socket.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve({ messages: readHttpMessages(Buffer.concat(chunks)), bytesSent, bytesSentAfterRead });
    });
    socket.on("error", fail);
  });
}

function halfOpenRejectedUpload(
  url: string,
  boundary: string,
  body: Buffer,
): Promise<{ socket: Socket; status: number; body: Buffer }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const socket = openTcp({ port: Number(target.port), host: target.hostname, allowHalfOpen: true }, () => {
      socket.write(
        `POST /api/v1/artifacts HTTP/1.1\r\nHost: ${target.hostname}:${target.port}\r\nAuthorization: Bearer ${ownerApiKey}\r\nContent-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${body.length}\r\nConnection: keep-alive\r\n\r\n`,
      );
      writeSocket(socket, body).then(() => readOneHttpMessage(socket)).then((message) => {
        resolve({ socket, status: message.status, body: message.body });
      }).catch(reject);
    });
    socket.on("error", reject);
  });
}

function blockedEarlierResponse(url: string, artifactId: string, boundary: string): Promise<{ socket: Socket }> {
  const target = new URL(url);
  const postBody = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="document"; filename="a.html"\r\nContent-Type: text/html\r\n\r\nhello\r\n--${boundary}--\r\n`,
    "utf8",
  );
  return new Promise((resolve, reject) => {
    const socket = openTcp({ port: Number(target.port), host: target.hostname, allowHalfOpen: true }, () => {
      const common = `Host: ${target.hostname}:${target.port}\r\nAuthorization: Bearer ${ownerApiKey}\r\n`;
      socket.write(
        `GET /api/v1/artifacts/${artifactId}/content HTTP/1.1\r\n${common}Connection: keep-alive\r\n\r\n` +
        `POST /api/v1/artifacts HTTP/1.1\r\n${common}Content-Type: multipart/form-data; boundary=${boundary}\r\nContent-Length: ${postBody.length}\r\nConnection: keep-alive\r\n\r\n`,
      );
      writeSocket(socket, postBody).then(() => {
        socket.pause();
        resolve({ socket });
      }).catch(reject);
    });
    socket.on("error", () => {});
  });
}

function readOneHttpMessage(socket: Socket): Promise<RawHttpMessage> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`timed out waiting for one response after ${Buffer.concat(chunks).length} bytes`));
    }, 5_000);
    const onData = (chunk: Buffer): void => {
      chunks.push(chunk);
      const message = readHttpMessages(Buffer.concat(chunks))[0];
      if (!message) {
        return;
      }
      cleanup();
      resolve(message);
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeListener("data", onData);
      socket.removeListener("error", onError);
    };
    socket.on("data", onData);
    socket.on("error", onError);
  });
}

type CountedSocket = {
  localPort?: number;
  remotePort?: number;
  remoteAddress?: string;
  destroyed?: boolean;
};

function activeSockets(): CountedSocket[] {
  const handles = (process as NodeJS.Process & { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
  return handles.filter((handle): handle is CountedSocket => {
    return typeof handle === "object" && handle !== null && "localPort" in handle;
  });
}

function serverSocketCount(port: number): number {
  return activeSockets().filter((socket) => socket.localPort === port && socket.remoteAddress && socket.destroyed !== true).length;
}

function serverSocketsFor(port: number, remotePorts: Set<number>): number {
  return activeSockets().filter((socket) =>
    socket.localPort === port
    && socket.remoteAddress
    && remotePorts.has(socket.remotePort ?? -1)
    && socket.destroyed !== true
  ).length;
}

function tcpSocketCount(): number {
  return getActiveResourcesInfo().filter((name) => name === "TCPSocketWrap").length;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitForTcpSockets(baseline: number): Promise<void> {
  const started = Date.now();
  while (tcpSocketCount() > baseline && Date.now() - started < 2_000) {
    await delay(50);
  }
}

function writeSocket(socket: Socket, body: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let offset = 0;
    const write = (): void => {
      while (offset < body.length) {
        const end = Math.min(offset + 64 * 1024, body.length);
        const ok = socket.write(body.subarray(offset, end));
        offset = end;
        if (!ok) {
          socket.once("drain", write);
          return;
        }
      }
      resolve();
    };
    socket.on("error", reject);
    write();
  });
}

function readSocket(socket: Socket): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    socket.on("data", (chunk: Buffer) => chunks.push(chunk));
    socket.on("end", () => resolve(Buffer.concat(chunks)));
    socket.on("error", reject);
  });
}

function readHttpMessages(buffer: Buffer): RawHttpMessage[] {
  const messages: RawHttpMessage[] = [];
  let offset = 0;
  while (offset + 4 < buffer.length) {
    const headerEnd = buffer.indexOf("\r\n\r\n", offset);
    if (headerEnd === -1) {
      break;
    }
    const head = buffer.toString("latin1", offset, headerEnd);
    const status = Number(/^HTTP\/1\.1 (\d+)/.exec(head)?.[1] ?? 0);
    const headers: Record<string, string> = {};
    for (const line of head.split("\r\n").slice(1)) {
      const split = line.indexOf(":");
      if (split > 0) {
        headers[line.slice(0, split).trim().toLowerCase()] = line.slice(split + 1).trim();
      }
    }
    const length = Number(headers["content-length"] ?? Number.NaN);
    if (!Number.isFinite(length)) {
      break;
    }
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) {
      break;
    }
    messages.push({ status, headers, body: buffer.subarray(bodyStart, bodyStart + length) });
    offset = bodyStart + length;
  }
  return messages;
}

function tricklingMultipart(
  url: string,
  method: string,
  path: string,
  boundary: string,
  head: Buffer,
): Promise<{ status: number; message: string; elapsed: number }> {
  const target = new URL(url);
  const started = performance.now();
  const agent = new Agent({ keepAlive: false });
  let req: ReturnType<typeof httpRequest> | undefined;
  let trickle: ReturnType<typeof setInterval> | undefined;
  const work = new Promise<{ status: number; message: string }>((resolve, reject) => {
    let finished = false;
    req = httpRequest({
      agent,
      hostname: target.hostname,
      port: target.port,
      path,
      method,
      headers: {
        authorization: `Bearer ${ownerApiKey}`,
        "content-type": `multipart/form-data; boundary=${boundary}`,
        "content-length": String(2_000_000),
      },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        finished = true;
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { error?: { message?: string } };
        resolve({ status: res.statusCode ?? 0, message: payload.error?.message ?? "" });
      });
    });
    req.on("error", (error) => {
      if (!finished) {
        reject(error);
      }
    });
    req.write(head);
    trickle = setInterval(() => {
      if (!req?.destroyed) {
        req?.write(Buffer.from("x"));
      }
    }, 50);
  });
  return settledWithin(work, 1000).then((result) => ({ ...result, elapsed: performance.now() - started })).finally(() => {
    if (trickle) {
      clearInterval(trickle);
    }
    req?.destroy();
    agent.destroy();
  });
}

async function uploadWithCookie(
  url: string,
  filename: string,
  bytes: Uint8Array,
  cookie: string,
): Promise<ArtifactDto> {
  const response = await postCookieFile(url, cookie, filename, bytes, { origin: "http://localhost:3000" });
  expect(response.status).toBe(201);
  return artifactEnvelopeSchema.parse(await response.json()).artifact;
}

function postFile(
  url: string,
  filename: string,
  bytes: Uint8Array,
  fields: Record<string, string> = {},
  apiKey = ownerApiKey,
): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([Uint8Array.from(bytes)]), filename);
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  return globalThis.fetch(`${url}/api/v1/artifacts`, {
    method: "POST",
    body: form,
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  });
}

function putCookieContent(
  url: string,
  cookie: string,
  id: string,
  filename: string,
  bytes: Uint8Array,
  headers: Record<string, string> = {},
): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([Uint8Array.from(bytes)]), filename);
  return globalThis.fetch(`${url}/api/v1/artifacts/${id}/content`, {
    method: "PUT",
    body: form,
    headers: { cookie, ...headers },
  });
}

function readPausedContent(
  url: string,
  auth = true,
): Promise<{ status: number; contentLength: string | null; bytes: Uint8Array }> {
  const target = new URL(url);
  const headers: Record<string, string> = {};
  if (auth && ownerApiKey) {
    headers.authorization = `Bearer ${ownerApiKey}`;
  }
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          const lengthHeader = res.headers["content-length"];
          resolve({
            status: res.statusCode ?? 0,
            contentLength: typeof lengthHeader === "string" ? lengthHeader : null,
            bytes: new Uint8Array(Buffer.concat(chunks)),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function putContent(
  url: string,
  id: string,
  filename: string,
  bytes: Uint8Array,
  fields: Record<string, string> = {},
  apiKey: string | null = ownerApiKey,
): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([Uint8Array.from(bytes)]), filename);
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, value);
  }
  return globalThis.fetch(`${url}/api/v1/artifacts/${id}/content`, {
    method: "PUT",
    body: form,
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
  });
}

async function upload(
  url: string,
  filename: string,
  bytes: Uint8Array,
  fields: Record<string, string> = {},
  apiKey = ownerApiKey,
): Promise<ArtifactDto> {
  const response = await postFile(url, filename, bytes, fields, apiKey);
  expect(response.status).toBe(201);
  return artifactEnvelopeSchema.parse(await response.json()).artifact;
}

function expectRetryAfter(response: Response): number {
  const value = Number.parseInt(response.headers.get("retry-after") ?? "", 10);
  expect(value).toBeGreaterThanOrEqual(1);
  return value;
}

type OwnerDeleteResult = { deleted: true } | { deleted: false; error: unknown };

function promiseWithDeadline<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, deadline]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function errorText(error: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    if ("message" in current && typeof current.message === "string") {
      parts.push(current.message);
    }
    if ("code" in current && typeof current.code === "string") {
      parts.push(current.code);
    }
    if ("meta" in current && typeof current.meta === "object" && current.meta !== null) {
      parts.push(JSON.stringify(current.meta));
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return parts.join("\n");
}

async function waitForArtifactRowLockWaiter(client: PrismaService): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    const rows = await client.$queryRaw<Array<{ waiting: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS waiting
      FROM pg_stat_activity
      WHERE pid <> pg_backend_pid()
        AND state = 'active'
        AND wait_event_type = 'Lock'
        AND query ILIKE '%FOR UPDATE%'
        AND query ILIKE '%artifact%'
    `);
    if (Number(rows[0]?.waiting ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("organization share did not block on the artifact row");
}

async function waitForOwnerDeleteWaitingOnArtifact(client: PrismaService): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    const rows = await client.$queryRaw<Array<{ waiting: number }>>(Prisma.sql`
      SELECT COUNT(*)::int AS waiting
      FROM pg_stat_activity AS waiter
      JOIN pg_locks AS wanted ON wanted.pid = waiter.pid AND NOT wanted.granted
      WHERE waiter.pid <> pg_backend_pid()
        AND waiter.state = 'active'
        AND waiter.wait_event_type = 'Lock'
        AND waiter.query ILIKE '%DELETE%'
        AND waiter.query ILIKE '%"user"%'
        AND (
          (
            wanted.locktype = 'tuple'
            AND wanted.relation = 'artifact'::regclass
          )
          OR (
            wanted.locktype = 'transactionid'
            AND EXISTS (
              SELECT 1
              FROM pg_locks AS holder_txn
              JOIN pg_locks AS artifact_lock
                ON artifact_lock.pid = holder_txn.pid
               AND artifact_lock.granted
               AND artifact_lock.relation = 'artifact'::regclass
              WHERE holder_txn.granted
                AND holder_txn.locktype = 'transactionid'
                AND holder_txn.transactionid = wanted.transactionid
                AND holder_txn.pid <> waiter.pid
            )
          )
        )
    `);
    if (Number(rows[0]?.waiting ?? 0) > 0) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("owner delete did not wait on the artifact row");
}

async function errorEnvelope(response: Response): Promise<{
  status: number;
  contentType: string | null;
  cacheControl: string | null;
  nosniff: string | null;
  retryAfter: string | null;
  body: unknown;
}> {
  return {
    status: response.status,
    contentType: response.headers.get("content-type"),
    cacheControl: response.headers.get("cache-control"),
    nosniff: response.headers.get("x-content-type-options"),
    retryAfter: response.headers.get("retry-after"),
    body: await response.json(),
  };
}

async function errorOf(response: Response): Promise<{ code: string; message: string }> {
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const body: unknown = await response.json();
  const parsed = apiErrorSchema.parse(body);
  expect(Object.keys(parsed.error)).toEqual(["code", "message"]);
  return parsed.error;
}

function expectMarkdownHeaders(headers: Headers, sizeBytes: number): void {
  expect(headers.get("content-type")).toBe("text/markdown; charset=utf-8");
  expect(headers.get("content-length")).toBe(String(sizeBytes));
  expect(headers.get("cache-control")).toContain("no-store");
  expect(headers.get("x-content-type-options")).toBe("nosniff");
  expect(headers.get("referrer-policy")).toBe("no-referrer");
  const policy = headers.get("content-security-policy") ?? "";
  expect(policy).toBe(markdownContentSecurityPolicy());
  expect(policy).not.toContain("unsafe-inline");
  expect(policy).not.toContain("allow-scripts");
}

function expectViewerHtmlHeaders(headers: Headers): void {
  expectHtmlHeaders(headers, true);
}

function expectHtmlHeaders(headers: Headers, presentForViewer = false): void {
  expect(headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(headers.get("cache-control")).toContain("no-store");
  expect(headers.get("x-content-type-options")).toBe("nosniff");
  expect(headers.get("referrer-policy")).toBe("no-referrer");
  const policy = headers.get("content-security-policy") ?? "";
  if (presentForViewer) {
    expect(policy).toContain("sandbox allow-scripts allow-popups;");
    expect(policy).not.toContain("allow-popups-to-escape-sandbox");
  } else {
    expect(policy).toContain("sandbox allow-scripts;");
    expect(policy).not.toContain("allow-popups");
  }
  expect(policy).not.toContain("allow-same-origin");
  expect(policy).not.toContain("allow-top-navigation");
  expect(policy).not.toContain("allow-forms");
  expect(policy).toContain("default-src 'none'");
  expect(policy).toContain("script-src 'unsafe-inline'");
  expect(policy).toContain("style-src 'unsafe-inline'");
  expect(policy).toContain("img-src data: blob:");
  expect(policy).toContain("font-src data: blob:");
  expect(policy).toContain("connect-src 'none'");
  expect(policy).toContain("form-action 'none'");
  expect(policy).toContain("object-src 'none'");
  expect(policy).toContain("frame-src 'none'");
  expect(policy).toContain("base-uri 'none'");
  expect(policy).toContain("frame-ancestors http://localhost:3000");
  expect(policy).not.toContain("*");
}

function rawPublicGet(root: string, path: string): Promise<{ status: number; json: unknown }> {
  const target = new URL(root);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path,
        method: "GET",
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as unknown });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function getWithHost(url: string, host: string): Promise<{ status: number; json: unknown }> {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: "GET",
        headers: { Host: host, Accept: "application/json", Authorization: `Bearer ${ownerApiKey}` },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode ?? 0, json: JSON.parse(text) as unknown });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function settledWithin<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${milliseconds}ms`)), milliseconds);
  });
  work.catch(() => undefined);
  return Promise.race([work, timeout]).finally(() => {
    clearTimeout(timer);
  });
}

async function readContent(url: string): Promise<Uint8Array> {
  const response = await ownerFetch(url);
  return new Uint8Array(await response.arrayBuffer());
}

async function installArtifactUpdateAudit(client: PrismaService): Promise<void> {
  await client.$executeRawUnsafe(`
    CREATE TABLE IF NOT EXISTS factrove_artifact_update_audit (
      artifact_id text PRIMARY KEY,
      updates integer NOT NULL
    )
  `);
  await client.$executeRawUnsafe(`
    CREATE OR REPLACE FUNCTION factrove_count_artifact_update() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO factrove_artifact_update_audit (artifact_id, updates)
      VALUES (NEW.id::text, 1)
      ON CONFLICT (artifact_id) DO UPDATE
        SET updates = factrove_artifact_update_audit.updates + 1;
      RETURN NEW;
    END;
    $$
  `);
  await client.$executeRawUnsafe("DROP TRIGGER IF EXISTS factrove_count_artifact_update ON artifact");
  await client.$executeRawUnsafe(`
    CREATE TRIGGER factrove_count_artifact_update
    AFTER UPDATE ON artifact
    FOR EACH ROW EXECUTE FUNCTION factrove_count_artifact_update()
  `);
}

async function artifactUpdateCount(client: PrismaService, id: string): Promise<number> {
  const rows = await client.$queryRaw<Array<{ updates: number }>>(
    Prisma.sql`SELECT updates FROM factrove_artifact_update_audit WHERE artifact_id = ${id}`,
  );
  return Number(rows[0]?.updates ?? 0);
}

async function removeArtifactUpdateAudit(client: PrismaService): Promise<void> {
  await client.$executeRawUnsafe("DROP TRIGGER IF EXISTS factrove_count_artifact_update ON artifact");
  await client.$executeRawUnsafe("DROP FUNCTION IF EXISTS factrove_count_artifact_update()");
  await client.$executeRawUnsafe("DROP TABLE IF EXISTS factrove_artifact_update_audit");
}

function patchAccess(
  url: string,
  id: string,
  body: unknown,
  init: { apiKey?: string | null; cookie?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.apiKey) {
    headers.set("authorization", `Bearer ${init.apiKey}`);
  }
  if (init.cookie) {
    headers.set("cookie", init.cookie);
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  const payload = confirmedOrganizationBody(body);
  return globalThis.fetch(`${url}/api/v1/artifacts/${id}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(payload),
  });
}

function patchProjectLink(
  url: string,
  id: string,
  body: unknown,
  init: { apiKey?: string | null; cookie?: string; headers?: Record<string, string> } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (init.apiKey) {
    headers.set("authorization", `Bearer ${init.apiKey}`);
  }
  if (init.cookie) {
    headers.set("cookie", init.cookie);
  }
  if (!headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  return globalThis.fetch(`${url}/api/v1/artifacts/${id}/project`, {
    method: "PATCH",
    headers,
    body: JSON.stringify(body),
  });
}

function confirmedOrganizationBody(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return body;
  }
  const record = body as { accessType?: unknown; organizationId?: unknown };
  if (record.accessType !== "org_shared" || "organizationId" in record) {
    return body;
  }
  return { ...record, organizationId: localOrganizationFixture.id };
}

function postCookieFile(
  url: string,
  cookie: string,
  filename: string,
  bytes: Uint8Array,
  headers: Record<string, string> = {},
): Promise<Response> {
  const form = new FormData();
  form.append("file", new Blob([Uint8Array.from(bytes)]), filename);
  return globalThis.fetch(`${url}/api/v1/artifacts`, {
    method: "POST",
    body: form,
    headers: { cookie, ...headers },
  });
}

function ownerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (ownerApiKey && !headers.has("authorization")) {
    headers.set("authorization", `Bearer ${ownerApiKey}`);
  }
  return globalThis.fetch(input, { ...init, headers });
}

function publicPath(root: string, id: string, token: string): string {
  return `${root}/api/v1/public/artifacts/${id}/${token}`;
}

function expectPlainContentUrl(value: string, id: string): void {
  const url = new URL(value);
  expect(`${url.origin}${url.pathname}`).toBe(`http://localhost:3001/api/v1/artifacts/${id}/content`);
  expect(url.search).toBe("");
}

async function insertLiveSession(client: PrismaClient, userId: string): Promise<string> {
  const id = randomUUID();
  const now = new Date();
  await client.session.create({
    data: {
      id,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      token: randomUUID(),
      createdAt: now,
      updatedAt: now,
      userId,
    },
  });
  return id;
}

function fetchContentUrl(root: string, contentUrl: string): Promise<Response> {
  const grantedUrl = new URL(contentUrl);
  return globalThis.fetch(new URL(`${grantedUrl.pathname}${grantedUrl.search}`, root));
}

function expectGrantedContentUrl(value: string, id: string): void {
  const url = new URL(value);
  expect(`${url.origin}${url.pathname}`).toBe(`http://localhost:3001/api/v1/artifacts/${id}/content`);
  expect(url.searchParams.get("access")?.length).toBeGreaterThan(10);
  expect(url.searchParams.has("format")).toBe(false);
}

function expectPublicContentUrl(value: string, id: string, token: string): void {
  expect(value).toBe(`http://localhost:3001/api/v1/public/artifacts/${id}/${token}/content`);
}
