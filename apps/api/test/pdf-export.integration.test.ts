import "reflect-metadata";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PrismaClient } from "@prisma/client";
import {
  apiErrorSchema,
  artifactEnvelopeSchema,
  type ArtifactDto,
} from "@factrove/contracts";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { PrismaService } from "../src/database/prisma.service.js";
import { localUserFixture, seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import { MAX_MARKDOWN_INPUT_BYTES } from "../src/rendering/html-to-markdown.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, BlobNotFoundError, type BlobStore } from "../src/storage/blob-store.js";
import { createUserWithApiKey, signUpWithApiKey, TEST_AUTH_SECRET, type SignedInUser } from "./auth-session.js";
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

class MemoryBlobStore implements BlobStore {
  readonly objects = new Map<string, Uint8Array>();

  async put(input: { objectKey: string; body: Uint8Array; contentType: string }): Promise<void> {
    this.objects.set(input.objectKey, Uint8Array.from(input.body));
  }

  async get(objectKey: string): Promise<{ body: AsyncIterable<Uint8Array> }> {
    const stored = this.objects.get(objectKey);
    if (!stored) {
      throw new BlobNotFoundError(objectKey);
    }
    return {
      body: (async function* stream() {
        yield stored;
      })(),
    };
  }

  async delete(objectKey: string): Promise<void> {
    this.objects.delete(objectKey);
  }
}

function largeStatusReportMarkdown(): string {
  const entries = Array.from({ length: 2800 }, (_, index) => {
    const prefix = `${index + 1}. Status entry ${index + 1}: `;
    const body = "progress noted and validated against the latest deployment check ".repeat(10);
    return prefix + body.slice(0, Math.max(0, 140 - prefix.length));
  });
  return `# Status report\n\n${entries.join("\n")}`;
}

describe("PDF export", () => {
  const store = new MemoryBlobStore();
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
    owner = await signUpWithApiKey(baseUrl, {
      email: "pdf-owner@example.invalid",
      password: "owner-password-1",
      name: "Owner",
      keyName: "pdf-tests",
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

  beforeEach(async () => {
    store.objects.clear();
    await prisma.artifact.deleteMany();
    await prisma.user.deleteMany({ where: { id: { notIn: [localUserFixture.id, owner.userId] } } });
  });

  it("exports Markdown and HTML artifacts for session and API key callers", async () => {
    const markdownBytes = new TextEncoder().encode([
      "# Quarterly plan",
      "",
      "Hello **world**.",
      "",
      "![Remote diagram](https://images.example.com/diagram.png)",
      "",
      "```js",
      "const total = 42;",
      "```",
    ].join("\n"));
    const htmlBytes = new TextEncoder().encode(
      "<h1>Launch notes</h1><p>Hello <strong>team</strong></p>" +
        "<img src=\"https://images.example.com/pic.png\" alt=\"Launch diagram\">",
    );
    const cases: Array<{ artifact: ArtifactDto; filename: string }> = [
      {
        artifact: await upload("plan.md", markdownBytes, { name: "Quarterly plan" }),
        filename: "Quarterly_plan.pdf",
      },
      {
        artifact: await upload("notes.html", htmlBytes, { name: "Launch notes" }),
        filename: "Launch_notes.pdf",
      },
    ];
    const callers: Array<Record<string, string>> = [
      { cookie: owner.cookie },
      { authorization: `Bearer ${owner.apiKey}` },
    ];

    for (const { artifact, filename } of cases) {
      for (const headers of callers) {
        const response = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/export.pdf`, {
          headers,
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("application/pdf");
        expect(response.headers.get("content-disposition")).toBe(`attachment; filename="${filename}"`);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        const body = Buffer.from(await response.arrayBuffer());
        expect(body.subarray(0, 4).toString("ascii")).toBe("%PDF");
        expect(body.byteLength).toBeGreaterThan(4);
      }
    }
  });

  it("returns the same denial as content for another organization and anonymous callers", async () => {
    const artifact = await upload("private.md", new TextEncoder().encode("# Private\n\nsecret"), {
      name: "Private",
    });
    const stranger = await createUserWithApiKey(prisma, {
      email: "pdf-stranger@example.invalid",
      name: "Stranger",
      keyName: "pdf-stranger",
    });
    const callers: Array<Record<string, string>> = [
      { authorization: `Bearer ${stranger.apiKey}` },
      {},
    ];

    for (const headers of callers) {
      const exported = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/export.pdf`, {
        headers,
      });
      const content = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/content`, {
        headers,
      });
      expect(exported.status).toBe(content.status);
      expect(exported.status).toBe(404);
      const exportedError = await errorOf(exported);
      const contentError = await errorOf(content);
      expect(exportedError).toEqual(contentError);
      expect(exportedError).toEqual({
        code: "ARTIFACT_NOT_FOUND",
        message: "Artifact was not found.",
      });
    }
  });

  it("sanitizes the Content-Disposition filename from a hostile artifact name", async () => {
    const artifact = await upload("hostile.md", new TextEncoder().encode("# Hostile\n\nBody"));
    await prisma.artifact.update({
      where: { id: artifact.id },
      data: { name: "Report \"Q1\"\n<final> café 👍" },
    });
    const response = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/export.pdf`, {
      headers: { authorization: `Bearer ${owner.apiKey}` },
    });
    expect(response.status).toBe(200);
    const disposition = response.headers.get("content-disposition");
    expect(disposition).toBe("attachment; filename=\"Report_Q1_final_caf.pdf\"");
    expect(disposition).not.toContain("\r");
    expect(disposition).not.toContain("\n");

    await prisma.artifact.update({
      where: { id: artifact.id },
      data: { name: "\"\n😀" },
    });
    const fallback = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/export.pdf`, {
      headers: { authorization: `Bearer ${owner.apiKey}` },
    });
    expect(fallback.status).toBe(200);
    expect(fallback.headers.get("content-disposition")).toBe("attachment; filename=\"artifact.pdf\"");
  });

  it("keeps the event loop responsive while rendering a large Markdown report", async () => {
    const artifact = await upload("large-report.md", new TextEncoder().encode(largeStatusReportMarkdown()), {
      name: "Large report",
    });
    let ticks = 0;
    let previousTick = Date.now();
    let maxDelay = 0;
    const timer = setInterval(() => {
      const now = Date.now();
      maxDelay = Math.max(maxDelay, now - previousTick);
      previousTick = now;
      ticks += 1;
    }, 10);

    try {
      const response = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/export.pdf`, {
        headers: { authorization: `Bearer ${owner.apiKey}` },
      });
      expect(response.status).toBe(200);
      const body = Buffer.from(await response.arrayBuffer());
      expect(body.subarray(0, 4).toString("ascii")).toBe("%PDF");
    } finally {
      clearInterval(timer);
    }

    expect(ticks).toBeGreaterThan(3);
    expect(maxDelay).toBeLessThan(200);
  });

  it("maps a PDF render deadline expiry to 422 CONTENT_TOO_COMPLEX", async () => {
    const artifact = await upload("deadline-report.md", new TextEncoder().encode(largeStatusReportMarkdown()), {
      name: "Deadline report",
    });
    const previousTimeout = process.env.PDF_RENDER_TIMEOUT_MS;
    process.env.PDF_RENDER_TIMEOUT_MS = "250";
    try {
      const response = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/export.pdf`, {
        headers: { authorization: `Bearer ${owner.apiKey}` },
      });
      expect(response.status).toBe(422);
      expect(await errorOf(response)).toEqual({
        code: "CONTENT_TOO_COMPLEX",
        message: "PDF export took too long.",
      });
    } finally {
      if (previousTimeout === undefined) {
        delete process.env.PDF_RENDER_TIMEOUT_MS;
      } else {
        process.env.PDF_RENDER_TIMEOUT_MS = previousTimeout;
      }
    }
  });

  it("returns 413 CONTENT_TOO_LARGE when stored bytes exceed the input limit", async () => {
    const artifact = await upload("oversized.md", new TextEncoder().encode("# Small\n\nBody"));
    const row = await prisma.artifact.findUniqueOrThrow({ where: { id: artifact.id } });
    store.objects.set(row.objectKey, new Uint8Array(MAX_MARKDOWN_INPUT_BYTES + 1).fill(0x61));
    const response = await globalThis.fetch(`${baseUrl}/api/v1/artifacts/${artifact.id}/export.pdf`, {
      headers: { authorization: `Bearer ${owner.apiKey}` },
    });
    expect(response.status).toBe(413);
    expect((await errorOf(response)).code).toBe("CONTENT_TOO_LARGE");
  });

  it("does not fetch remote image URLs while exporting Markdown", async () => {
    const remoteUrl = "https://images.example.com/remote.png";
    const markdownBytes = new TextEncoder().encode(
      `# Diagram\n\n![Remote diagram](${remoteUrl})\n\n[Remote link](${remoteUrl})`,
    );
    const artifact = await upload("remote.md", markdownBytes, { name: "Remote diagram" });
    const exportUrl = `${baseUrl}/api/v1/artifacts/${artifact.id}/export.pdf`;
    const requestedUrls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ): Promise<Response> => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      return originalFetch(input, init);
    };

    try {
      const response = await globalThis.fetch(exportUrl, {
        headers: { authorization: `Bearer ${owner.apiKey}` },
      });
      expect(response.status).toBe(200);
      const body = Buffer.from(await response.arrayBuffer());
      expect(body.subarray(0, 4).toString("ascii")).toBe("%PDF");
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(requestedUrls).toEqual([exportUrl]);
  });

  async function upload(
    filename: string,
    bytes: Uint8Array,
    fields: Record<string, string> = {},
  ): Promise<ArtifactDto> {
    const form = new FormData();
    form.append("file", new Blob([Uint8Array.from(bytes)]), filename);
    for (const [key, value] of Object.entries(fields)) {
      form.append(key, value);
    }
    const response = await globalThis.fetch(`${baseUrl}/api/v1/artifacts`, {
      method: "POST",
      body: form,
      headers: { authorization: `Bearer ${owner.apiKey}` },
    });
    expect(response.status).toBe(201);
    return artifactEnvelopeSchema.parse(await response.json()).artifact;
  }
});

async function errorOf(response: Response): Promise<{ code: string; message: string }> {
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  const body: unknown = await response.json();
  const parsed = apiErrorSchema.parse(body);
  expect(Object.keys(parsed.error)).toEqual(["code", "message"]);
  return parsed.error;
}

async function createApp(appConfig: ApiConfig, store: BlobStore): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register()] })
    .overrideProvider(API_CONFIG)
    .useValue(appConfig)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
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
