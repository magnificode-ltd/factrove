import "reflect-metadata";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "../src/storage/blob-store.js";
import { createFirstOrganization, createSessionApiKey, signUp, TEST_AUTH_SECRET } from "./auth-session.js";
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
  emailFromAddress: "support@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
  emailLogFullLinks: false,
};

const unlimited = {
  status: "active",
  limits: {},
  banner: null,
  billing: { enabled: false },
};

describe("GET /api/v1/entitlements", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let isolated: IsolatedDatabase | undefined;
  let app: INestApplication;
  let baseUrl = "";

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

  it("returns unlimited access for a member and requires an organization", async () => {
    const anonymous = await fetch(`${baseUrl}/api/v1/entitlements`);
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({
      error: { code: "UNAUTHENTICATED", message: "Sign in to continue." },
    });

    const user = await signUp(baseUrl, {
      email: "entitlements@example.com",
      password: "entitlements-password-1",
      name: "Entitlements",
    });
    const setupRequired = await fetch(`${baseUrl}/api/v1/entitlements`, {
      headers: { cookie: user.cookie },
    });
    expect(setupRequired.status).toBe(403);
    expect(await setupRequired.json()).toEqual({
      error: { code: "ORGANIZATION_SETUP_REQUIRED", message: "Create an organization to continue." },
    });

    await createFirstOrganization(baseUrl, user.cookie, "Entitlements Lab");
    const session = await fetch(`${baseUrl}/api/v1/entitlements`, {
      headers: { cookie: user.cookie },
    });
    expect(session.status).toBe(200);
    expect(await session.json()).toEqual(unlimited);

    const key = await createSessionApiKey(baseUrl, user.cookie, "entitlements");
    const keyed = await fetch(`${baseUrl}/api/v1/entitlements`, {
      headers: { authorization: `Bearer ${key.apiKey}` },
    });
    expect(keyed.status).toBe(200);
    expect(await keyed.json()).toEqual(unlimited);
  });
});

async function createApp(appConfig: ApiConfig): Promise<INestApplication> {
  const store: BlobStore = {
    async put() {},
    async get() {
      throw new Error("unused");
    },
    async delete() {},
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
