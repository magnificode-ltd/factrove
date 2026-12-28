import "reflect-metadata";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type INestApplication, RequestMethod } from "@nestjs/common";
import { ModulesContainer } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppModule } from "@factrove/api/dist/app.module.js";
import { configureHttpApp } from "@factrove/api/dist/configure-http-app.js";
import { API_CONFIG, type ApiConfig } from "@factrove/api/dist/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "@factrove/api/dist/storage/blob-store.js";
import { billingApiOptions } from "../src/billing/billing.module.js";
import { CLOCK } from "../src/billing/clock.js";
import {
  BILLING_PROVIDER,
  WebhookRejected,
  type BillingProvider,
  type CustomerBindingResult,
  type OfferedPrice,
  type PlanChangePreview,
  type SubscriptionSnapshot,
  type TransactionItem,
  type WebhookResult,
} from "../src/billing/provider/billing-provider.js";
import {
  addMembership,
  createFirstOrganization,
  signUp,
  TEST_AUTH_SECRET,
} from "../../../apps/api/test/auth-session.js";
import {
  createIsolatedDatabase,
  dropIsolatedDatabase,
  type IsolatedDatabase,
} from "../../../apps/api/test/isolated-database.js";

const execFileAsync = promisify(execFile);
const apiRoot = fileURLToPath(new URL("../../../apps/api/", import.meta.url));

const config: ApiConfig = {
  host: "127.0.0.1",
  port: 3001,
  webOrigin: "http://localhost:3000",
  apiPublicOrigin: "http://localhost:3001",
  publicBaseUrl: "http://localhost:3000",
  authSecret: TEST_AUTH_SECRET,
  authCookieDomain: null,
  trustedProxies: ["127.0.0.1"],
  shareTokenKey: null,
  turnstileSecret: null,
  mcpEnabled: false,
  apiKeyRateLimitPerMinute: 100_000,
  emailTransport: "log",
  emailFromAddress: "library@example.com",
  emailFromName: "Factrove",
  emailLogoUrl: null,
  brevoApiKey: null,
  smtp: null,
  emailLogFullLinks: true,
};

class FixedClock {
  constructor(public current: Date) {}

  now(): Date {
    return this.current;
  }
}

const clock = new FixedClock(new Date("2027-06-01T00:00:00Z"));

const store: BlobStore = {
  async put() {},
  async get() {
    throw new Error("unused");
  },
  async delete() {},
};

class FakeProvider implements BillingProvider {
  readonly name = "paddle";

  async createCheckoutSession(): Promise<{
    url: string;
    providerTransactionId: string;
    providerCustomerId: string | null;
    items: TransactionItem[];
  }> {
    return {
      url: "https://example.com/checkout",
      providerTransactionId: "txn_1",
      providerCustomerId: "ctm_1",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    };
  }

  async previewPlanChange(): Promise<PlanChangePreview> {
    return { amountDueNow: 0, creditToBalance: 0, currency: "USD", nextBilledAt: null };
  }

  async changePlan(): Promise<void> {}

  async createPortalSession(): Promise<{ url: string }> {
    return { url: "https://example.com/portal" };
  }

  async checkCustomerBound(input: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult> {
    return {
      status: input.attributableCustomerIds.includes(input.providerCustomerId) ? "bound" : "ambiguous",
      providerCustomerId: input.providerCustomerId,
      taggedOrganizationId: null,
    };
  }

  async ensureCustomerBound(input: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult> {
    return {
      status: input.attributableCustomerIds.includes(input.providerCustomerId) ? "bound" : "ambiguous",
      providerCustomerId: input.providerCustomerId,
      taggedOrganizationId: input.organizationId,
    };
  }

  async verifyWebhookEnvelope(): Promise<{ eventId: string; type: string }> {
    throw new WebhookRejected();
  }

  async parseWebhook(): Promise<WebhookResult> {
    throw new WebhookRejected();
  }

  async parseStoredEvent(): Promise<WebhookResult> {
    throw new WebhookRejected();
  }

  async getSubscription(): Promise<SubscriptionSnapshot | null> {
    return null;
  }

  async getCheckoutTransaction(): Promise<null> {
    return null;
  }

  async getTransactionDetails(): Promise<null> {
    return null;
  }

  async expectedCheckoutItems(): Promise<null> {
    return null;
  }

  async listSubscriptionTransactionIds(): Promise<string[]> {
    return [];
  }

  async listSubscriptions(): Promise<SubscriptionSnapshot[]> {
    return [];
  }

  async listOfferedPrices(): Promise<OfferedPrice[]> {
    return [];
  }

  clientConfig(): { environment: "sandbox" | "production"; clientToken: string } {
    return { environment: "sandbox", clientToken: "test-client-token" };
  }
}

const provider = new FakeProvider();

const MEMBER_ROUTES = [
  "GET /api/v1/billing/subscription",
  "GET /api/v1/billing/plans",
  "GET /api/v1/billing/checkout-config",
];

const OWNER_ONLY_ROUTES = [
  "GET /api/v1/billing/pay-transactions/:transactionId",
  "POST /api/v1/billing/pay-transactions/:transactionId",
  "GET /api/v1/billing/checkout-confirmations/:transactionId",
  "POST /api/v1/billing/checkout-sessions",
  "DELETE /api/v1/billing/checkout-sessions",
  "POST /api/v1/billing/portal-sessions",
  "POST /api/v1/billing/plan-change-previews",
  "PUT /api/v1/billing/subscription",
];

const WEBHOOK_ROUTE = "POST /api/v1/billing/webhooks/paddle";
const AVAILABILITY_ROUTE = "GET /api/v1/billing/availability";
const CLOUD_ROUTES = [
  ...MEMBER_ROUTES,
  AVAILABILITY_ROUTE,
  ...OWNER_ONLY_ROUTES,
  WEBHOOK_ROUTE,
];
// Authenticated by its signature or intentionally public with instance-level enablement only.
const CLOUD_EXEMPT = new Set([AVAILABILITY_ROUTE, WEBHOOK_ROUTE]);

function listRoutes(app: INestApplication): string[] {
  const routes: string[] = [];
  const modules = app.get(ModulesContainer) as Map<
    string,
    { controllers: Map<unknown, { metatype?: new (...args: never[]) => object }> }
  >;
  for (const module of modules.values()) {
    for (const wrapper of module.controllers.values()) {
      const controller = wrapper.metatype;
      if (!controller) {
        continue;
      }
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
  }
  routes.push("POST /mcp");
  routes.push("POST /api/auth/api-key/create");
  return Array.from(new Set(routes)).sort();
}

function billingRoute(path: string): boolean {
  const [, requestPath] = path.split(" ");
  return requestPath?.startsWith("/api/v1/billing/") ?? false;
}

async function request(
  baseUrl: string,
  route: string,
  cookie?: string,
  extraHeaders?: Record<string, string>,
  body = "{}",
): Promise<Response> {
  const [method, path] = route.split(" ");
  const headers: Record<string, string> = { origin: "http://localhost:3000", ...extraHeaders };
  if (cookie) {
    headers.cookie = cookie;
  }
  if (method !== "GET" && method !== "HEAD") {
    headers["content-type"] = "application/json";
  }
  return fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: method !== "GET" && method !== "HEAD" ? body : undefined,
  });
}

describe("cloud route inventory", () => {
  const previousDatabaseUrl = process.env.DATABASE_URL;
  let routes: string[] = [];
  let isolated: IsolatedDatabase | undefined;
  let app: INestApplication;
  let baseUrl = "";
  let memberCookie = "";
  let prisma: PrismaClient;

  beforeAll(async () => {
    isolated = await createIsolatedDatabase();
    process.env.DATABASE_URL = isolated.databaseUrl;
    await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      cwd: apiRoot,
      env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
    });
    prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
    await prisma.$connect();
    const moduleRef = await Test.createTestingModule({ imports: [AppModule.register(billingApiOptions)] })
      .overrideProvider(API_CONFIG)
      .useValue(config)
      .overrideProvider(BLOB_STORE)
      .useValue(store)
      .overrideProvider(CLOCK)
      .useValue(clock)
      .overrideProvider(BILLING_PROVIDER)
      .useValue(provider)
      .compile();
    app = moduleRef.createNestApplication({ logger: false, bodyParser: false });
    configureHttpApp(app);
    await app.init();
    routes = listRoutes(app);
    await app.listen(0, "127.0.0.1");
    baseUrl = await app.getUrl();

    const owner = await signUp(baseUrl, {
      email: "billing-inventory-owner@example.com",
      password: "billing-inventory-owner-password-1",
      name: "Billing Owner",
    });
    const organization = await createFirstOrganization(baseUrl, owner.cookie, "Billing Inventory");
    const member = await signUp(baseUrl, {
      email: "billing-inventory-member@example.com",
      password: "billing-inventory-member-password-1",
      name: "Billing Member",
    });
    await addMembership(prisma, member.userId, organization.id);
    memberCookie = member.cookie;
  });

  afterAll(async () => {
    await app?.close();
    await prisma?.$disconnect();
    if (isolated !== undefined) await dropIsolatedDatabase(isolated);
    if (previousDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL;
    } else {
      process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  it("mounts every Cloud billing route", () => {
    expect(routes.filter(billingRoute)).toEqual([...CLOUD_ROUTES].sort());
    expect([...CLOUD_EXEMPT].sort()).toEqual([AVAILABILITY_ROUTE, WEBHOOK_ROUTE].sort());
  });

  it("answers availability without a session and exposes only instance enablement", async () => {
    const response = await request(baseUrl, AVAILABILITY_ROUTE);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: true });
  });

  it("requires a session for every billing route except the webhook and availability", async () => {
    const failures: string[] = [];
    for (const route of routes.filter(billingRoute)) {
      if (CLOUD_EXEMPT.has(route)) {
        continue;
      }
      const response = await request(baseUrl, route);
      if (response.status !== 401) {
        failures.push(`${route} -> ${response.status}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it("rejects the webhook by signature rather than session authentication", async () => {
    const response = await request(baseUrl, WEBHOOK_ROUTE, undefined, { "paddle-signature": "invalid" });
    expect(response.status).toBe(401);
    const body = await response.json() as { error?: { code?: string; message?: string } };
    expect(body.error).toEqual({ code: "UNAUTHENTICATED", message: "Webhook rejected." });
  });

  it("requires an owner for owner-only billing routes", async () => {
    const failures: string[] = [];
    for (const route of OWNER_ONLY_ROUTES) {
      const response = await request(baseUrl, route, memberCookie);
      const body = await response.json() as { error?: { code?: string; message?: string } };
      if (response.status !== 403 || body.error?.code !== "FORBIDDEN" || body.error?.message !== "Only an owner can manage billing.") {
        failures.push(`${route} -> ${response.status} ${body.error?.code ?? ""}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
