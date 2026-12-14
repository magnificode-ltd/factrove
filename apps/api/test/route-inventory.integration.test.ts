import "reflect-metadata";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { INestApplication } from "@nestjs/common";
import { Injectable, RequestMethod } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "../src/app.module.js";
import { configureHttpApp } from "../src/configure-http-app.js";
import { ApiModule } from "../src/controllers/api.module.js";
import { seedLocalIdentities } from "../src/database/seed/seed-local-identities.js";
import type { Entitlements } from "../src/entitlements/entitlements.js";
import { API_CONFIG, type ApiConfig } from "../src/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "../src/storage/blob-store.js";
import type { EntitlementsResponse } from "@factrove/contracts";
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
  mcpEnabled: true,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "support@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
  emailLogFullLinks: false,
};

@Injectable()
class SwitchableEntitlements implements Entitlements {
  static mode: "active" | "suspended" | "error" = "active";

  async get(): Promise<EntitlementsResponse> {
    const mode = SwitchableEntitlements.mode;
    if (mode === "error") {
      throw new Error("lookup failed");
    }
    if (mode === "suspended") {
      return {
        status: "suspended",
        limits: {},
        banner: null,
        suspension: {
          redirectTo: "/account",
          shareNotice: "This link isn't available right now.",
        },
      };
    }
    return { status: "active", limits: {}, banner: null };
  }

  async assert(): Promise<void> {}
}

function listRoutes(): string[] {
  const routes: string[] = [];
  const controllers = Reflect.getMetadata("controllers", ApiModule) as Array<new (...args: never[]) => object>;
  for (const controller of controllers) {
    const base = String(Reflect.getMetadata("path", controller) ?? "");
    for (const name of Object.getOwnPropertyNames(controller.prototype)) {
      if (name === "constructor") {
        continue;
      }
      const handler = (controller.prototype as Record<string, unknown>)[name];
      if (typeof handler !== "function") {
        continue;
      }
      const path = Reflect.getMetadata("path", handler);
      const method = Reflect.getMetadata("method", handler) as number;
      if (path === undefined) {
        continue;
      }
      const key = RequestMethod[method] + " " + ("/api/v1/" + base + "/" + path).replace(/\/+/g, "/").replace(/\/$/, "");
      routes.push(key);
    }
  }
  routes.push("POST /mcp");
  routes.push("POST /api/auth/api-key/create");
  return Array.from(new Set(routes)).sort();
}

// plus /api/auth/* other than api-key/create, not enumerated here.
const EXEMPT = new Set([
  "GET /api/v1/health",
  "GET /api/v1/entitlements",
  "POST /api/v1/onboarding/organization",
  "POST /api/v1/invitations/preview",
]);

// not gated yet; the next change gates these and deletes this list.
const PENDING_PART_2 = new Set([
  "GET /api/v1/artifacts/:id",
  "GET /api/v1/artifacts/:id/content",
  "GET /api/v1/public/artifacts/:id/:token",
  "GET /api/v1/public/artifacts/:id/:token/content",
  "POST /api/v1/public/artifacts/:id/:token/unlock",
  "POST /api/v1/invitations/accept",
  "POST /api/auth/api-key/create",
]);

describe("route inventory", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  const routes = listRoutes();
  let isolated: IsolatedDatabase | undefined;
  let app: INestApplication;
  let baseUrl = "";
  let cookie = "";
  let apiKey = "";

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

    const user = await signUp(baseUrl, {
      email: "inventory@example.com",
      password: "inventory-password-1",
      name: "Inventory",
    });
    cookie = user.cookie;
    await createFirstOrganization(baseUrl, cookie, "Inventory Lab");
    const key = await createSessionApiKey(baseUrl, cookie, "inventory");
    apiKey = key.apiKey;
  });

  afterEach(() => {
    SwitchableEntitlements.mode = "active";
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

  it("lists every route as gated or explicitly exempt", () => {
    expect(routes.length).toBeGreaterThan(15);
    for (const route of EXEMPT) {
      expect(routes).toContain(route);
    }
    for (const route of PENDING_PART_2) {
      expect(routes).toContain(route);
    }
  });

  it("refuses every gated route while access is suspended", async () => {
    SwitchableEntitlements.mode = "suspended";
    const failures: string[] = [];
    for (const route of routes) {
      if (EXEMPT.has(route) || PENDING_PART_2.has(route)) {
        continue;
      }
      const [method, path] = route.split(" ");
      const urlPath = path.replace(/:[A-Za-z]+/g, () => randomUUID());
      let response: Response;
      if (path === "/mcp") {
        response = await fetch(`${baseUrl}${urlPath}`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "inventory", version: "1" },
            },
          }),
        });
      } else {
        const headers: Record<string, string> = {
          cookie,
          origin: "http://localhost:3000",
        };
        if (method !== "GET" && method !== "HEAD") {
          headers["content-type"] = "application/json";
        }
        response = await fetch(`${baseUrl}${urlPath}`, {
          method,
          headers,
          body: method !== "GET" && method !== "HEAD" ? "{}" : undefined,
        });
      }
      const text = await response.text();
      let code = "";
      try {
        const json = JSON.parse(text) as { error?: { code?: string } };
        code = json.error?.code ?? "";
      } catch {
        // response body was not JSON
      }
      if (response.status !== 403 || code !== "ACCESS_SUSPENDED") {
        failures.push(`${route} -> ${response.status} ${code}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("refuses an API key while access is suspended", async () => {
    SwitchableEntitlements.mode = "suspended";
    const response = await fetch(`${baseUrl}/api/v1/artifacts`, {
      headers: { authorization: `Bearer ${apiKey}` },
    });
    expect(response.status).toBe(403);
    const json = (await response.json()) as { error: { code: string } };
    expect(json.error.code).toBe("ACCESS_SUSPENDED");
  });

  it("keeps GET /entitlements reachable while suspended", async () => {
    SwitchableEntitlements.mode = "suspended";
    const response = await fetch(`${baseUrl}/api/v1/entitlements`, {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
    const json = (await response.json()) as {
      status: string;
      suspension: { redirectTo: string };
    };
    expect(json.status).toBe("suspended");
    expect(json.suspension.redirectTo).toBe("/account");
  });

  it("answers 503 when the access lookup fails", async () => {
    SwitchableEntitlements.mode = "error";
    const response = await fetch(`${baseUrl}/api/v1/artifacts`, {
      headers: { cookie },
    });
    expect(response.status).toBe(503);
    const json = (await response.json()) as { error: { code: string } };
    expect(json.error.code).toBe("ACCESS_CHECK_UNAVAILABLE");
  });

  it("keeps default behaviour when access is active", async () => {
    const response = await fetch(`${baseUrl}/api/v1/artifacts`, {
      headers: { cookie },
    });
    expect(response.status).toBe(200);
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
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register({ entitlements: SwitchableEntitlements })] })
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
