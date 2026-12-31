import "reflect-metadata";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppModule } from "@factrove/api/dist/app.module.js";
import { configureHttpApp } from "@factrove/api/dist/configure-http-app.js";
import { API_CONFIG, type ApiConfig } from "@factrove/api/dist/services/api-config.js";
import { BLOB_STORE, type BlobStore } from "@factrove/api/dist/storage/blob-store.js";
import { BILLING_MAX_IN_FLIGHT, BILLING_RATE_LIMITS, BillingRateLimiter } from "../src/billing/billing-rate-limit.js";
import { BillingAlerts } from "../src/billing/alerts.js";
import { BillingController } from "../src/billing/billing.controller.js";
import { billingApiOptions } from "../src/billing/billing.module.js";
import { BillingService } from "../src/billing/billing.service.js";
import { BillingReconciliation } from "../src/billing/reconciliation.js";
import { CLOCK } from "../src/billing/clock.js";
import { seatCount } from "../src/billing/plans.js";
import {
  BILLING_PROVIDER,
  WebhookRejected,
  type BillingProvider,
  type CheckoutSessionResult,
  type CustomerBindingResult,
  type OfferedPrice,
  type PlanChangePreview,
  type SubscriptionSnapshot,
  type TransactionItem,
  type WebhookResult,
} from "../src/billing/provider/billing-provider.js";
import { verifyPaddleSignature } from "../src/billing/provider/paddle/paddle-signature.js";
import { recordVerifiedBillingHistory } from "../src/scripts/backfill-ownership.js";
import {
  createFirstOrganization,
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

const WEBHOOK_SECRET = "test-webhook-secret";
const SUBSCRIPTION_ROUTE = "GET /api/v1/billing/subscription";
const CHANGE_SUBSCRIPTION_ROUTE = "PUT /api/v1/billing/subscription";
const CHECKOUT_ROUTE = "POST /api/v1/billing/checkout-sessions";
const PORTAL_ROUTE = "POST /api/v1/billing/portal-sessions";
const CANCEL_CHECKOUT_ROUTE = "DELETE /api/v1/billing/checkout-sessions";
const PREVIEW_ROUTE = "POST /api/v1/billing/plan-change-previews";
const WEBHOOK_ROUTE = "POST /api/v1/billing/webhooks/paddle";
const MEMBER_ROUTES = [
  SUBSCRIPTION_ROUTE,
  "GET /api/v1/billing/plans",
  "GET /api/v1/billing/checkout-config",
];
const OWNER_ROUTES = [
  CHECKOUT_ROUTE,
  PORTAL_ROUTE,
  PREVIEW_ROUTE,
  CHANGE_SUBSCRIPTION_ROUTE,
];

type CheckoutSessionInput = Parameters<BillingProvider["createCheckoutSession"]>[0];
type PreviewPlanChangeInput = Parameters<BillingProvider["previewPlanChange"]>[0];
type ChangePlanInput = Parameters<BillingProvider["changePlan"]>[0];
type PortalSessionInput = Parameters<BillingProvider["createPortalSession"]>[0];

type PaddleSubscriptionEvent = {
  event_id: string;
  event_type: string;
  occurred_at: string;
  data: {
    id: string;
    transaction_id?: string | null;
    status: "trialing" | "active" | "past_due" | "paused" | "canceled";
    customer_id: string;
    billing_cycle: { interval: "month" | "year"; frequency: number };
    current_billing_period?: { ends_at?: string };
    scheduled_change?: { action?: string } | null;
    custom_data?: { organizationId?: unknown } | null;
    items: Array<{ quantity: number; price: { custom_data?: { plan?: unknown; item?: unknown } } }>;
  };
};

type SubscriptionSeed = {
  plan: "standard" | "team";
  interval: "month" | "year";
  status?: "trialing" | "active" | "past_due" | "paused" | "canceled";
  extraSeats?: number;
  provider?: string;
  providerSubscriptionId?: string | null;
  providerCustomerId?: string | null;
  currentPeriodEnd?: Date | null;
  cancelAtPeriodEnd?: boolean;
  providerUpdatedAt?: Date;
};

type SubscriptionView = {
  subscription: {
    plan: string;
    interval: string;
    status: string;
    extraSeats: number;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
    source: "provider" | "grant";
  } | null;
  canManage: boolean;
};

function headerValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) {
      return Array.isArray(value) ? value[0] : value;
    }
  }
  return undefined;
}

class FakeProvider implements BillingProvider {
  readonly name = "paddle";
  readonly checkoutRequests: CheckoutSessionInput[] = [];
  readonly previewRequests: PreviewPlanChangeInput[] = [];
  readonly changePlanRequests: ChangePlanInput[] = [];
  readonly portalRequests: PortalSessionInput[] = [];
  customerHistoryBound = true;
  paidPeriodEnd: Date | null = null;
  legacyCustomerUnbound = false;
  foreignCustomerBinding = false;
  readonly customerBindingChecks: Parameters<BillingProvider["checkCustomerBound"]>[0][] = [];
  readonly customerBindingWrites: Parameters<BillingProvider["ensureCustomerBound"]>[0][] = [];
  readonly transactionIdsBySubscription = new Map<string, string[]>();
  offeredPrices: OfferedPrice[] = [];
  previewResult: PlanChangePreview = { amountDueNow: 0, creditToBalance: 0, currency: "USD", nextBilledAt: null };

  reset(): void {
    this.checkoutRequests.length = 0;
    this.previewRequests.length = 0;
    this.changePlanRequests.length = 0;
    this.portalRequests.length = 0;
    this.customerBindingChecks.length = 0;
    this.customerBindingWrites.length = 0;
    this.transactionIdsBySubscription.clear();
    this.offeredPrices = [];
    this.previewResult = { amountDueNow: 0, creditToBalance: 0, currency: "USD", nextBilledAt: null };
    this.paidPeriodEnd = null;
    this.foreignCustomerBinding = false;
  }

  async createCheckoutSession(input: CheckoutSessionInput): Promise<{
    url: string;
    providerTransactionId: string;
    providerCustomerId: string | null;
    items: TransactionItem[];
  }> {
    this.checkoutRequests.push(input);
    const items: TransactionItem[] = [
      { priceId: `pri_01hv${input.plan}_${input.interval}_base`, quantity: 1 },
    ];
    if (input.plan === "team" && input.extraSeats > 0) {
      items.push({ priceId: `pri_01hv${input.plan}_${input.interval}_seat`, quantity: input.extraSeats });
    }
    const providerCustomerId = `ctm_${randomUUID()}`;
    await input.onCustomerResolved?.(providerCustomerId, true);
    await input.onBeforeTransactionCreate?.();
    return {
      url: "https://example.com/checkout",
      providerTransactionId: `txn_${randomUUID()}`,
      providerCustomerId,
      items,
    };
  }

  async checkCustomerBound(input: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult> {
    this.customerBindingChecks.push(input);
    if (this.foreignCustomerBinding) {
      return { status: "foreign", providerCustomerId: input.providerCustomerId, taggedOrganizationId: "org_foreign" };
    }
    return input.attributableCustomerIds.includes(input.providerCustomerId)
      ? {
          status: "bound",
          providerCustomerId: input.providerCustomerId,
          taggedOrganizationId: this.legacyCustomerUnbound ? null : input.organizationId,
          ...(this.customerHistoryBound
            ? { historyOrganizationId: input.organizationId }
            : {}),
        }
      : {
          status: "ambiguous",
          providerCustomerId: input.providerCustomerId,
          taggedOrganizationId: null,
        };
  }

  async ensureCustomerBound(input: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult> {
    this.customerBindingWrites.push(input);
    return input.attributableCustomerIds.includes(input.providerCustomerId)
      ? {
          status: "bound",
          providerCustomerId: input.providerCustomerId,
          taggedOrganizationId: input.organizationId,
        }
      : {
          status: "ambiguous",
          providerCustomerId: input.providerCustomerId,
          taggedOrganizationId: null,
        };
  }


  async getLastPaidPeriodEnd(): Promise<Date | null> {
    return this.paidPeriodEnd;
  }

  async previewPlanChange(input: PreviewPlanChangeInput): Promise<PlanChangePreview> {
    this.previewRequests.push(input);
    return this.previewResult;
  }

  async changePlan(
    input: ChangePlanInput,
    options?: { onDispatch?: () => Promise<void> },
  ): Promise<void> {
    await options?.onDispatch?.();
    this.changePlanRequests.push(input);
  }

  async createPortalSession(input: PortalSessionInput): Promise<{ url: string }> {
    this.portalRequests.push(input);
    return { url: "https://example.com/portal" };
  }

  async verifyWebhookEnvelope(
    rawBody: Uint8Array,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<{ eventId: string; type: string }> {
    const signature = headerValue(headers, "paddle-signature");
    if (!await verifyPaddleSignature(rawBody, signature, WEBHOOK_SECRET, clock.now().getTime())) {
      throw new WebhookRejected();
    }
    let event: PaddleSubscriptionEvent;
    try {
      event = JSON.parse(new TextDecoder().decode(rawBody)) as PaddleSubscriptionEvent;
    } catch {
      throw new WebhookRejected();
    }
    if (event.event_type !== "subscription.updated" && event.event_type !== "subscription.created") {
      throw new WebhookRejected();
    }
    return { eventId: event.event_id, type: event.event_type };
  }

  async parseWebhook(
    rawBody: Uint8Array,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<WebhookResult> {
    await this.verifyWebhookEnvelope(rawBody, headers);
    return this.parseStoredEvent(JSON.parse(new TextDecoder().decode(rawBody)));
  }

  async parseStoredEvent(payload: unknown): Promise<WebhookResult> {
    const event = payload as PaddleSubscriptionEvent;
    const baseItem = event.data.items.find((item) => item.price.custom_data?.item === "base");
    const plan = baseItem?.price.custom_data?.plan;
    if (baseItem === undefined || (plan !== "team" && plan !== "standard")) {
      throw new WebhookRejected();
    }
    const interval = event.data.billing_cycle.interval;
    if (event.data.billing_cycle.frequency !== 1 || (interval !== "month" && interval !== "year")) {
      throw new WebhookRejected();
    }
    const endsAt = event.data.current_billing_period?.ends_at;
    const extraSeats = event.data.items.reduce((total, item) => {
      return item.price.custom_data?.item === "seat" ? total + item.quantity : total;
    }, 0);
    return {
      kind: "subscription",
      eventId: event.event_id,
      type: event.event_type,
      snapshot: {
        providerSubscriptionId: event.data.id,
        providerCustomerId: event.data.customer_id,
        organizationId: null,
        originTransactionId:
          event.event_type === "subscription.created" && typeof event.data.transaction_id === "string"
            ? event.data.transaction_id
            : null,
        plan,
        interval,
        status: event.data.status,
        currentPeriodEnd: endsAt === undefined ? null : new Date(endsAt),
        cancelAtPeriodEnd: event.data.scheduled_change?.action === "cancel",
        extraSeats,
        occurredAt: new Date(event.occurred_at),
      },
    };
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

  async expectedCheckoutItems(
    plan: string,
    interval: string,
    extraSeats: number,
  ): Promise<TransactionItem[]> {
    const items: TransactionItem[] = [
      { priceId: `pri_01hv${plan}_${interval}_base`, quantity: 1 },
    ];
    if (plan === "team" && extraSeats > 0) {
      items.push({ priceId: `pri_01hv${plan}_${interval}_seat`, quantity: extraSeats });
    }
    return items;
  }

  async listSubscriptionTransactionIds(providerSubscriptionId: string): Promise<string[]> {
    return this.transactionIdsBySubscription.get(providerSubscriptionId) ?? [];
  }

  async listSubscriptions(): Promise<SubscriptionSnapshot[]> {
    return [];
  }

  async listOfferedPrices(): Promise<OfferedPrice[]> {
    return this.offeredPrices;
  }

  clientConfig(): { environment: "sandbox" | "production"; clientToken: string } {
    return { environment: "sandbox", clientToken: "test-client-token" };
  }
}

const provider = new FakeProvider();
const previousDatabaseUrl = process.env.DATABASE_URL;
let isolated: IsolatedDatabase | undefined;
let prisma: PrismaClient;
let app: INestApplication;
let baseUrl = "";
let providerlessApp: INestApplication;
let providerlessBaseUrl = "";
let sharedOwner: { organizationId: string; cookie: string; email: string };

async function bootCloudApp(
  billingProvider: BillingProvider | null,
): Promise<{ app: INestApplication; baseUrl: string }> {
  const moduleRef = await Test.createTestingModule({ imports: [AppModule.register(billingApiOptions)] })
    .overrideProvider(API_CONFIG)
    .useValue(config)
    .overrideProvider(BLOB_STORE)
    .useValue(store)
    .overrideProvider(CLOCK)
    .useValue(clock)
    .overrideProvider(BILLING_PROVIDER)
    .useValue(billingProvider)
    .compile();
  const application = moduleRef.createNestApplication({ logger: false, bodyParser: false });
  configureHttpApp(application);
  await application.init();
  await application.listen(0, "127.0.0.1");
  return { app: application, baseUrl: await application.getUrl() };
}

async function request(
  requestBaseUrl: string,
  route: string,
  cookie?: string,
  extraHeaders?: Record<string, string>,
  body: string | Uint8Array = "{}",
): Promise<Response> {
  const [method, path] = route.split(" ");
  const headers: Record<string, string> = { origin: config.webOrigin, ...extraHeaders };
  if (cookie) {
    headers.cookie = cookie;
  }
  if (method !== "GET" && method !== "HEAD") {
    headers["content-type"] = "application/json";
  }
  return fetch(`${requestBaseUrl}${path}`, {
    method,
    headers,
    body: method !== "GET" && method !== "HEAD" ? (typeof body === "string" ? body : Uint8Array.from(body)) : undefined,
  });
}

async function expectApiError(
  response: Response,
  status: number,
  code: string,
  message: string,
): Promise<void> {
  expect(response.status).toBe(status);
  const body = await response.json() as { error?: { code?: string; message?: string } };
  expect(body.error).toEqual({ code, message });
}

async function createOwnerOrganization(
  authBaseUrl: string,
  label: string,
): Promise<{ organizationId: string; cookie: string; email: string }> {
  const email = `${label}-${randomUUID()}@example.com`;
  const owner = await signUpFromNewAddress(authBaseUrl, {
    email,
    password: "billing-http-test-password-1",
    name: `${label} owner`,
  });
  await prisma.user.update({ where: { id: owner.userId }, data: { emailVerified: true } });
  const organization = await createFirstOrganization(
    authBaseUrl,
    owner.cookie,
    `${label} organization`,
  );
  return { organizationId: organization.id, cookie: owner.cookie, email };
}

let signupAddress = 0;

async function signUpFromNewAddress(
  authBaseUrl: string,
  input: { email: string; password: string; name: string },
): Promise<{ userId: string; email: string; name: string; cookie: string }> {
  signupAddress += 1;
  const address = `198.18.${Math.floor((signupAddress - 1) / 254)}.${((signupAddress - 1) % 254) + 1}`;
  const response = await request(
    authBaseUrl,
    "POST /api/auth/sign-up/email",
    undefined,
    { "x-forwarded-for": address },
    JSON.stringify(input),
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`sign-up failed ${response.status}: ${text}`);
  const body = JSON.parse(text) as { user?: { id?: string } };
  if (!body.user?.id) throw new Error(`sign-up did not return a user: ${text}`);
  return {
    userId: body.user.id,
    email: input.email,
    name: input.name,
    cookie: response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; "),
  };
}

async function addMember(organizationId: string, role: "owner" | "member" = "member"): Promise<void> {
  const userId = randomUUID();
  await prisma.user.create({
    data: {
      id: userId,
      name: "Billing Test User",
      email: `member-${userId}@example.com`,
    },
  });
  await prisma.member.create({
    data: {
      id: randomUUID(),
      organizationId,
      userId,
      role,
      createdAt: clock.current,
    },
  });
}

async function suspendOrganization(organizationId: string): Promise<void> {
  await prisma.organization.update({
    where: { id: organizationId },
    data: {
      createdAt: new Date(clock.current.getTime() - 20 * 24 * 60 * 60 * 1000),
    },
  });
}

async function seedSubscription(organizationId: string, input: SubscriptionSeed): Promise<void> {
  const providerSubscriptionId = input.providerSubscriptionId === undefined
    ? `sub_${randomUUID()}`
    : input.providerSubscriptionId;
  const providerCustomerId = input.providerCustomerId === undefined
    ? `customer_${randomUUID()}`
    : input.providerCustomerId;
  await prisma.subscription.create({
    data: {
      id: randomUUID(),
      organizationId,
      plan: input.plan,
      interval: input.interval,
      status: input.status ?? "active",
      extraSeats: input.extraSeats ?? 0,
      currentPeriodEnd: input.currentPeriodEnd ?? null,
      cancelAtPeriodEnd: input.cancelAtPeriodEnd ?? false,
      provider: input.provider ?? "paddle",
      providerCustomerId,
      providerSubscriptionId,
      providerUpdatedAt: input.providerUpdatedAt ?? clock.current,
    },
  });
}

async function seedCustomerOwnership(
  organizationId: string,
  input: {
    providerCustomerId: string;
    provider?: string;
    source?: "server_checkout" | "operator_review";
  },
): Promise<void> {
  await prisma.billingCustomerOwnership.create({
    data: {
      organizationId,
      provider: input.provider ?? "paddle",
      providerCustomerId: input.providerCustomerId,
      source: input.source ?? "server_checkout",
    },
  });
}

async function seedVerifiedHistory(
  organizationId: string,
  input: {
    providerCustomerId: string;
    providerTransactionId: string;
    providerSubscriptionId?: string | null;
    provider?: string;
  },
): Promise<void> {
  await prisma.billingVerifiedHistory.create({
    data: {
      organizationId,
      provider: input.provider ?? "paddle",
      providerTransactionId: input.providerTransactionId,
      providerCustomerId: input.providerCustomerId,
      providerSubscriptionId: input.providerSubscriptionId ?? null,
    },
  });
}

type IntentSeed = {
  organizationId: string;
  providerSubscriptionId?: string | null;
  providerTransactionId?: string;
  providerCustomerId?: string | null;
  plan: "standard" | "team";
  interval: "month" | "year";
  extraSeats?: number;
  status?: string;
  transactionDispatched?: boolean;
};

// The provider answers with the stored terms, one second older than the row so nothing is rewritten.
function mirrorStoredSubscription() {
  return vi.spyOn(provider, "getSubscription").mockImplementation((async (id: string) => {
    const row = await prisma.subscription.findFirstOrThrow({ where: { providerSubscriptionId: id } });
    return {
      providerSubscriptionId: id,
      providerCustomerId: row.providerCustomerId,
      organizationId: row.organizationId,
      plan: row.plan,
      interval: row.interval,
      status: "active",
      currentPeriodEnd: row.currentPeriodEnd,
      cancelAtPeriodEnd: false,
      extraSeats: row.extraSeats,
      occurredAt: new Date(row.providerUpdatedAt.getTime() - 1000),
    };
  }) as never);
}

async function seedIntent(input: IntentSeed): Promise<void> {
  await prisma.billingCheckoutIntent.create({
    data: {
      id: randomUUID(),
      organizationId: input.organizationId,
      provider: "paddle",
      providerTransactionId: input.providerTransactionId ?? `txn_${randomUUID()}`,
      providerCustomerId: input.providerCustomerId ?? null,
      providerSubscriptionId: input.providerSubscriptionId ?? null,
      plan: input.plan,
      interval: input.interval,
      extraSeats: input.extraSeats ?? 0,
      status: input.status ?? "completed",
      transactionDispatched: input.transactionDispatched ?? false,
    },
  });
}

async function seedFixtureOrganization(): Promise<void> {
  await prisma.organization.create({
    data: {
      id: "org_123",
      name: "Fixture Organization",
      slug: "fixture-organization",
      createdAt: clock.current,
    },
  });
  await addMember("org_123", "owner");
}

async function getSubscriptionView(apiBaseUrl: string, cookie: string): Promise<SubscriptionView> {
  const response = await request(apiBaseUrl, SUBSCRIPTION_ROUTE, cookie);
  expect(response.status).toBe(200);
  return await response.json() as SubscriptionView;
}

async function signWebhook(secret: string, ts: string, body: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const tsBytes = new TextEncoder().encode(ts);
  const payload = new Uint8Array(tsBytes.length + 1 + body.length);
  payload.set(tsBytes, 0);
  payload.set([0x3a], tsBytes.length);
  payload.set(body, tsBytes.length + 1);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, payload));
  return Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function waitForProcessedEvent(providerEventId: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const event = await prisma.billingEvent.findUnique({
      where: { provider_providerEventId: { provider: "paddle", providerEventId } },
    });
    if (event?.processedAt != null) return event;
    if (Date.now() > deadline) {
      throw new Error(`event ${providerEventId} not processed in ${timeoutMs}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

beforeAll(async () => {
  isolated = await createIsolatedDatabase();
  process.env.DATABASE_URL = isolated.databaseUrl;
  await execFileAsync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
    cwd: apiRoot,
    env: { ...process.env, DATABASE_URL: isolated.databaseUrl },
  });
  prisma = new PrismaClient({ datasources: { db: { url: isolated.databaseUrl } } });
  await prisma.$connect();
  const primary = await bootCloudApp(provider);
  app = primary.app;
  baseUrl = primary.baseUrl;
  const providerless = await bootCloudApp(null);
  providerlessApp = providerless.app;
  providerlessBaseUrl = providerless.baseUrl;
  sharedOwner = await createOwnerOrganization(baseUrl, "origin");
});

afterAll(async () => {
  await app?.close();
  await providerlessApp?.close();
  await prisma?.$disconnect();
  if (isolated !== undefined) await dropIsolatedDatabase(isolated);
  if (previousDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = previousDatabaseUrl;
  }
});

describe("billing HTTP", () => {
  beforeEach(() => {
    provider.reset();
  });

  it("refuses cookie-authenticated POST and PUT writes from a foreign Origin and accepts the web origin", async () => {
    const mirrored = mirrorStoredSubscription();
    const owner = sharedOwner;
    const checkoutBody = JSON.stringify({ plan: "team", interval: "month", extraSeats: 1 });
    const recoveryTransactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;

    const foreignRecovery = await request(
      baseUrl,
      `POST /api/v1/billing/pay-transactions/${recoveryTransactionId}`,
      owner.cookie,
      { origin: "https://evil.example" },
    );
    await expectApiError(foreignRecovery, 403, "FORBIDDEN", "This request origin is not allowed.");

    const foreignPost = await request(
      baseUrl,
      CHECKOUT_ROUTE,
      owner.cookie,
      { origin: "https://evil.example" },
      checkoutBody,
    );
    await expectApiError(foreignPost, 403, "FORBIDDEN", "This request origin is not allowed.");

    const allowedPost = await request(
      baseUrl,
      CHECKOUT_ROUTE,
      owner.cookie,
      { origin: config.webOrigin },
      checkoutBody,
    );
    expect(allowedPost.status).toBe(201);
    expect(await allowedPost.json()).toEqual({ url: "https://example.com/checkout" });
    expect(provider.checkoutRequests).toEqual([
      expect.objectContaining({
        organizationId: owner.organizationId,
        email: owner.email,
        plan: "team",
        interval: "month",
        extraSeats: 1,
      }),
    ]);

    await seedSubscription(owner.organizationId, {
      plan: "standard",
      interval: "month",
      providerSubscriptionId: "sub_origin",
      providerCustomerId: "customer_origin",
    });
    const changeBody = JSON.stringify({ plan: "team", interval: "year", extraSeats: 0 });
    const foreignPut = await request(
      baseUrl,
      CHANGE_SUBSCRIPTION_ROUTE,
      owner.cookie,
      { origin: "https://evil.example" },
      changeBody,
    );
    await expectApiError(foreignPut, 403, "FORBIDDEN", "This request origin is not allowed.");
    expect(provider.changePlanRequests).toEqual([]);

    const allowedPut = await request(
      baseUrl,
      CHANGE_SUBSCRIPTION_ROUTE,
      owner.cookie,
      { origin: config.webOrigin },
      changeBody,
    );
    expect(allowedPut.status).toBe(202);
    expect(await allowedPut.json()).toEqual({ status: "pending" });
    expect(provider.changePlanRequests).toEqual([
      { providerSubscriptionId: "sub_origin", plan: "team", interval: "year", extraSeats: 0 },
    ]);
    mirrored.mockRestore();
  });

  it("scopes subscription reads and changes to the caller's organization", async () => {
    const mirrored = mirrorStoredSubscription();
    const ownerA = await createOwnerOrganization(baseUrl, "tenant-a");
    const ownerB = await createOwnerOrganization(baseUrl, "tenant-b");
    await seedSubscription(ownerA.organizationId, {
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      providerSubscriptionId: "sub_a",
      providerCustomerId: "customer_a",
    });
    await seedSubscription(ownerB.organizationId, {
      plan: "team",
      interval: "year",
      extraSeats: 2,
      providerSubscriptionId: "sub_b",
      providerCustomerId: "customer_b",
    });

    const subscriptionA = await getSubscriptionView(baseUrl, ownerA.cookie);
    expect(subscriptionA.subscription).toMatchObject({
      plan: "standard",
      interval: "month",
      status: "active",
      extraSeats: 0,
      cancelAtPeriodEnd: false,
      source: "provider",
    });
    const subscriptionB = await getSubscriptionView(baseUrl, ownerB.cookie);
    expect(subscriptionB.subscription).toMatchObject({
      plan: "team",
      interval: "year",
      status: "active",
      extraSeats: 2,
      cancelAtPeriodEnd: false,
      source: "provider",
    });

    const rowABefore = await prisma.subscription.findUnique({ where: { organizationId: ownerA.organizationId } });
    const rowBBefore = await prisma.subscription.findUnique({ where: { organizationId: ownerB.organizationId } });
    expect(rowABefore?.providerSubscriptionId).toBe("sub_a");
    expect(rowBBefore?.providerSubscriptionId).toBe("sub_b");

    const change = await request(
      baseUrl,
      CHANGE_SUBSCRIPTION_ROUTE,
      ownerA.cookie,
      undefined,
      JSON.stringify({ plan: "team", interval: "year", extraSeats: 0 }),
    );
    expect(change.status).toBe(202);
    expect(await change.json()).toEqual({ status: "pending" });
    expect(provider.changePlanRequests).toEqual([
      { providerSubscriptionId: "sub_a", plan: "team", interval: "year", extraSeats: 0 },
    ]);
    const rowAAfter = await prisma.subscription.findUnique({ where: { organizationId: ownerA.organizationId } });
    const rowBAfter = await prisma.subscription.findUnique({ where: { organizationId: ownerB.organizationId } });
    expect(rowAAfter).toMatchObject({
      id: rowABefore?.id,
      organizationId: ownerA.organizationId,
      plan: "standard",
      interval: "month",
      status: "active",
      extraSeats: 0,
      currentPeriodEnd: rowABefore?.currentPeriodEnd,
      cancelAtPeriodEnd: false,
      provider: "paddle",
      providerCustomerId: "customer_a",
      providerSubscriptionId: "sub_a",
    });
    expect(rowAAfter?.pendingSeatLimit).toBe(
      Math.min(seatCount("standard", 0), seatCount("team", 0)),
    );
    expect(rowAAfter?.pendingSeatLimitAt).toEqual(clock.current);
    expect(rowAAfter?.pendingPlan).toBe("team");
    expect(rowAAfter?.pendingInterval).toBe("year");
    expect(rowAAfter?.pendingExtraSeats).toBe(0);
    expect(rowAAfter?.pendingOperationId).toEqual(expect.any(String));
    expect(rowAAfter?.pendingDispatchDeadlineAt).toEqual(
      new Date(clock.current.getTime() + 15 * 60_000),
    );
    expect(rowAAfter?.pendingDispatchMayHaveSent).toBe(true);
    expect(rowAAfter?.pendingSettledAt).toEqual(clock.current);
    const rowABeforeRecord = rowABefore as unknown as Record<string, unknown>;
    const rowAAfterRecord = rowAAfter as unknown as Record<string, unknown>;
    const changedFields = Object.keys(rowAAfterRecord).filter(
      (field) => JSON.stringify(rowAAfterRecord[field]) !== JSON.stringify(rowABeforeRecord[field]),
    );
    const allowedChangedFields = new Set([
      "pendingOperationId",
      "pendingDispatchDeadlineAt",
      "pendingDispatchMayHaveSent",
      "pendingSettledAt",
      "pendingSeatLimit",
      "pendingSeatLimitAt",
      "pendingPlan",
      "pendingInterval",
      "pendingExtraSeats",
      "updatedAt",
    ]);
    expect(changedFields.filter((field) => !allowedChangedFields.has(field))).toEqual([]);
    expect(rowBAfter).toEqual(rowBBefore);
    mirrored.mockRestore();
  });

  it("returns plan display text only when display=1", async () => {
    provider.offeredPrices = [
      {
        plan: "standard",
        interval: "month",
        price: { amount: 1200, currency: "USD" },
        extraSeatPrice: null,
      },
      {
        plan: "team",
        interval: "year",
        price: { amount: 12000, currency: "USD" },
        extraSeatPrice: { amount: 600, currency: "USD" },
      },
    ];
    const owner = sharedOwner;

    const defaultResponse = await request(baseUrl, "GET /api/v1/billing/plans", owner.cookie);
    expect(defaultResponse.status).toBe(200);
    const defaultBody = await defaultResponse.json() as { plans: Array<Record<string, unknown>> };
    expect(defaultBody.plans).toEqual([
      {
        key: "standard",
        interval: "month",
        includedSeats: 1,
        allowsExtraSeats: false,
        price: { amount: 1200, currency: "USD" },
        extraSeatPrice: null,
      },
      {
        key: "team",
        interval: "year",
        includedSeats: 10,
        allowsExtraSeats: true,
        price: { amount: 12000, currency: "USD" },
        extraSeatPrice: { amount: 600, currency: "USD" },
      },
    ]);
    for (const plan of defaultBody.plans) {
      expect(plan.description).toBeUndefined();
      expect(plan.features).toBeUndefined();
    }

    const displayResponse = await request(baseUrl, "GET /api/v1/billing/plans?display=1", owner.cookie);
    expect(displayResponse.status).toBe(200);
    const displayBody = await displayResponse.json() as {
      plans: Array<{ description?: string; features?: string[] }>;
    };
    expect(displayBody.plans).toMatchObject([
      {
        description: "For solo builders",
        features: [
          "1 seat included",
          "Unlimited artifacts",
          "2 GB storage",
          "Public share link for each artifact",
          "Share artifacts with your organization",
          "CLI, REST API, and MCP server access",
          "Unlimited API keys",
        ],
      },
      {
        description: "For teams sharing and collaborating",
        features: [
          "10 seats included, plus optional extra seats",
          "Everything in Standard",
          "10 GB storage (+ 2 GB per extra seat)",
          "Password-protected share links",
          "Invite teammates up to your seat count",
          "Manage team members and invitations",
        ],
      },
    ]);
  });

  it("answers BILLING_NOT_CONFIGURED across billing routes and the webhook without a provider", async () => {
    const owner = await createOwnerOrganization(providerlessBaseUrl, "providerless");
    const writeBody = JSON.stringify({ plan: "team", interval: "year", extraSeats: 0 });
    for (const route of [...MEMBER_ROUTES, ...OWNER_ROUTES]) {
      const response = await request(
        providerlessBaseUrl,
        route,
        owner.cookie,
        undefined,
        writeBody,
      );
      await expectApiError(response, 404, "BILLING_NOT_CONFIGURED", "Billing is not configured.");
    }

    const webhook = await request(
      providerlessBaseUrl,
      WEBHOOK_ROUTE,
      undefined,
      { "paddle-signature": "invalid" },
      "{}",
    );
    await expectApiError(webhook, 404, "BILLING_NOT_CONFIGURED", "Billing is not configured.");
  });

  it("refuses checkout and subscription changes whose plan and extra seats fall below seats in use", async () => {
    const mirrored = mirrorStoredSubscription();
    const checkoutOwner = await createOwnerOrganization(baseUrl, "seat-checkout");
    await addMember(checkoutOwner.organizationId);
    const checkout = await request(
      baseUrl,
      CHECKOUT_ROUTE,
      checkoutOwner.cookie,
      undefined,
      JSON.stringify({ plan: "standard", interval: "month", extraSeats: 0 }),
    );
    await expectApiError(
      checkout,
      409,
      "LIMIT_REACHED",
      "This change does not include enough seats for the organization.",
    );
    expect(provider.checkoutRequests).toEqual([]);

    const changeOwner = await createOwnerOrganization(baseUrl, "seat-change");
    await seedSubscription(changeOwner.organizationId, {
      plan: "team",
      interval: "year",
      extraSeats: 0,
      providerSubscriptionId: "sub_seat",
      providerCustomerId: "customer_seat",
    });
    await addMember(changeOwner.organizationId);
    const change = await request(
      baseUrl,
      CHANGE_SUBSCRIPTION_ROUTE,
      changeOwner.cookie,
      undefined,
      JSON.stringify({ plan: "standard", interval: "month", extraSeats: 0 }),
    );
    await expectApiError(
      change,
      409,
      "LIMIT_REACHED",
      "This change does not include enough seats for the organization.",
    );
    expect(provider.changePlanRequests).toEqual([]);
    mirrored.mockRestore();
  });

  it("applies grant subscription rules to reads and provider-only routes", async () => {
    const owner = await createOwnerOrganization(baseUrl, "grant");
    await seedSubscription(owner.organizationId, {
      plan: "team",
      interval: "year",
      status: "active",
      extraSeats: 4,
      provider: "grant",
      providerSubscriptionId: null,
      providerCustomerId: null,
      currentPeriodEnd: new Date("2027-12-13T00:00:00Z"),
      cancelAtPeriodEnd: true,
    });

    const subscription = await getSubscriptionView(baseUrl, owner.cookie);
    expect(subscription.subscription).toMatchObject({
      plan: "team",
      interval: "year",
      status: "active",
      extraSeats: 4,
      currentPeriodEnd: "2027-12-13T00:00:00.000Z",
      cancelAtPeriodEnd: true,
      source: "grant",
    });

    const changeBody = JSON.stringify({ plan: "team", interval: "year", extraSeats: 0 });
    const change = await request(
      baseUrl,
      CHANGE_SUBSCRIPTION_ROUTE,
      owner.cookie,
      undefined,
      changeBody,
    );
    await expectApiError(change, 404, "SUBSCRIPTION_NOT_FOUND", "No active subscription was found.");

    const portal = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
    await expectApiError(portal, 404, "SUBSCRIPTION_NOT_FOUND", "No active subscription was found.");

    const preview = await request(baseUrl, PREVIEW_ROUTE, owner.cookie, undefined, changeBody);
    await expectApiError(preview, 404, "SUBSCRIPTION_NOT_FOUND", "No active subscription was found.");

    expect(provider.changePlanRequests).toEqual([]);
    expect(provider.portalRequests).toEqual([]);
    expect(provider.previewRequests).toEqual([]);
  });

  it("keeps nextRecurringTotal behind the v3 preview opt-in", async () => {
    const owner = await createOwnerOrganization(baseUrl, "preview-credit");
    await seedSubscription(owner.organizationId, {
      plan: "team",
      interval: "year",
      status: "active",
      extraSeats: 4,
      provider: "paddle",
      providerSubscriptionId: "sub_preview_credit",
      providerCustomerId: "ctm_preview_credit",
      currentPeriodEnd: new Date("2027-12-13T00:00:00Z"),
      cancelAtPeriodEnd: false,
    });
    provider.previewResult = {
      amountDueNow: 0,
      nextRecurringTotal: 2178,
      creditToBalance: 0,
      creditKind: "proration",
      prorationCredit: 22537,
      currency: "USD",
      nextBilledAt: new Date("2027-01-01T00:00:00Z"),
    };

    const legacyResponse = await request(
      baseUrl,
      PREVIEW_ROUTE,
      owner.cookie,
      undefined,
      JSON.stringify({ plan: "team", interval: "month", extraSeats: 1 }),
    );
    expect(legacyResponse.status).toBe(200);
    await expect(legacyResponse.json()).resolves.toEqual({
      amountDueNow: 0,
      currency: "USD",
      nextBilledAt: "2027-01-01T00:00:00.000Z",
    });

    const response = await request(
      baseUrl,
      `${PREVIEW_ROUTE}?extensions=v2`,
      owner.cookie,
      undefined,
      JSON.stringify({ plan: "team", interval: "month", extraSeats: 1 }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      amountDueNow: 0,
      creditToBalance: 0,
      creditKind: "proration",
      prorationCredit: 22537,
      currency: "USD",
      nextBilledAt: "2027-01-01T00:00:00.000Z",
    });

    const optedInResponse = await request(
      baseUrl,
      `${PREVIEW_ROUTE}?extensions=v3`,
      owner.cookie,
      undefined,
      JSON.stringify({ plan: "team", interval: "month", extraSeats: 1 }),
    );

    expect(optedInResponse.status).toBe(200);
    await expect(optedInResponse.json()).resolves.toEqual({
      amountDueNow: 0,
      nextRecurringTotal: 2178,
      creditToBalance: 0,
      creditKind: "proration",
      prorationCredit: 22537,
      currency: "USD",
      nextBilledAt: "2027-01-01T00:00:00.000Z",
    });
  });

  it("returns an authenticated portal session for the stored customer and subscription", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-session");
    await seedSubscription(owner.organizationId, {
      plan: "team",
      interval: "year",
      status: "active",
      extraSeats: 1,
      provider: "paddle",
      providerSubscriptionId: "sub_portal_session",
      providerCustomerId: "ctm_portal_session",
      currentPeriodEnd: new Date("2027-12-13T00:00:00Z"),
      cancelAtPeriodEnd: false,
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: "ctm_portal_session" });

    const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ url: "https://example.com/portal" });
    expect(provider.portalRequests).toContainEqual({
      providerCustomerId: "ctm_portal_session",
      providerSubscriptionIds: ["sub_portal_session"],
    });
  });

  it("submits the locally owned subscription IDs for the authenticated customer portal", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-progress");

    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "year", status: "active", extraSeats: 1,
      provider: "paddle", providerSubscriptionId: "sub_portal_progress",
      providerCustomerId: "ctm_portal_progress", currentPeriodEnd: new Date("2027-12-13T00:00:00Z"),
      cancelAtPeriodEnd: false,
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: "ctm_portal_progress" });
    try {
      const completed = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      expect(completed.status).toBe(201);
      expect(provider.portalRequests.at(-1)?.providerSubscriptionIds).toContain("sub_portal_progress");
    } finally {

    }
  });

  it("backfills an exclusively owned untagged legacy customer before opening its portal", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-legacy-unbound");
    provider.legacyCustomerUnbound = true;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "past_due",
      provider: "paddle", providerSubscriptionId: "sub_legacy_portal",
      providerCustomerId: "ctm_legacy_portal",
    });
    await seedCustomerOwnership(owner.organizationId, {
      providerCustomerId: "ctm_legacy_portal",
      source: "operator_review",
    });
    try {
      const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      expect(response.status).toBe(201);
      expect(provider.portalRequests).toContainEqual({
        providerCustomerId: "ctm_legacy_portal", providerSubscriptionIds: ["sub_legacy_portal"],
      });
      expect(provider.customerBindingWrites).toContainEqual(expect.objectContaining({
        organizationId: owner.organizationId, providerCustomerId: "ctm_legacy_portal",
      }));
    } finally {
      provider.legacyCustomerUnbound = false;
    }
  });

  it("does not create a portal session when the Paddle customer is shared", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-shared-owner");
    const other = await createOwnerOrganization(baseUrl, "portal-shared-other");
    const customerId = `ctm_shared_portal_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active",
      provider: "paddle", providerSubscriptionId: "sub_shared_portal_owner",
      providerCustomerId: customerId,
    });
    await seedSubscription(other.organizationId, {
      plan: "team", interval: "month", status: "canceled",
      provider: "paddle", providerSubscriptionId: "sub_shared_portal_other",
      providerCustomerId: customerId,
    });

    const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
    await expectApiError(response, 409, "BILLING_CUSTOMER_SHARED", "Billing portal is unavailable for this customer.");
    expect(provider.portalRequests).toEqual([]);
  });

  it("rejects a foreign Paddle customer binding even when a local subscription is present", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-foreign-tag");
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active", provider: "paddle",
      providerSubscriptionId: `sub_foreign_tag_${randomUUID()}`,
      providerCustomerId: `ctm_foreign_tag_${randomUUID()}`,
    });
    provider.foreignCustomerBinding = true;

    try {
      const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      await expectApiError(response, 409, "BILLING_CUSTOMER_SHARED", "Billing portal is unavailable for this customer.");
      expect(provider.portalRequests).toEqual([]);
    } finally {
      provider.foreignCustomerBinding = false;
    }
  });

  it("rejects an unbound foreign checkout intent that reuses the current transaction and subscription IDs", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-id-conflict-owner");
    const other = await createOwnerOrganization(baseUrl, "portal-id-conflict-other");
    const customerId = `ctm_id_conflict_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active", provider: "paddle",
      providerSubscriptionId: `sub_id_conflict_${randomUUID()}`, providerCustomerId: customerId,
    });
    const current = await prisma.subscription.findFirstOrThrow({ where: { organizationId: owner.organizationId } });
    await seedIntent({
      organizationId: other.organizationId,
      providerTransactionId: `txn_id_conflict_${randomUUID()}`,
      providerSubscriptionId: current.providerSubscriptionId,
      providerCustomerId: null,
      plan: "team", interval: "month",
    });

    const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
    await expectApiError(response, 409, "BILLING_CUSTOMER_SHARED", "Billing portal is unavailable for this customer.");
    expect(provider.customerBindingWrites).toEqual([]);
    expect(provider.portalRequests).toEqual([]);
  });

  it("does not treat provider-only transaction IDs as local subscription ownership", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-audited-transaction-conflict-owner");
    const other = await createOwnerOrganization(baseUrl, "portal-audited-transaction-conflict-other");
    const customerId = `ctm_audited_conflict_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active", provider: "paddle",
      providerSubscriptionId: `sub_audited_conflict_${randomUUID()}`, providerCustomerId: customerId,
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: customerId });
    const foreignTransactionId = `txn_audited_conflict_${randomUUID()}`;
    await seedIntent({ organizationId: other.organizationId, providerTransactionId: foreignTransactionId,
      providerSubscriptionId: null, providerCustomerId: null, plan: "team", interval: "month" });

    try {
      const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      expect(response.status).toBe(201);
      expect(provider.portalRequests.at(-1)?.providerSubscriptionIds).toEqual(expect.arrayContaining([expect.stringMatching(/^sub_audited_conflict_/)]));
      expect(provider.portalRequests.at(-1)?.providerSubscriptionIds).not.toContain(foreignTransactionId);
    } finally {

    }
  });

  it("includes a completed same-organization historical subscription in scoped portal links", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-resubscription-history");
    const customerId = `ctm_resubscribe_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "year", status: "active", provider: "paddle",
      providerSubscriptionId: `sub_resubscribed_${randomUUID()}`, providerCustomerId: customerId,
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: customerId });
    const current = await prisma.subscription.findFirstOrThrow({ where: { organizationId: owner.organizationId } });
    const oldSubscriptionId = `sub_canceled_old_${randomUUID()}`;
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: `txn_old_${randomUUID()}`,
      providerSubscriptionId: oldSubscriptionId,
      providerCustomerId: customerId,
      plan: "team", interval: "month", status: "completed",
    });

    const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
    expect(response.status).toBe(201);
    expect(provider.portalRequests.at(-1)).toEqual({
      providerCustomerId: customerId,
      providerSubscriptionIds: [current.providerSubscriptionId, oldSubscriptionId],
    });
  });

  it("does not turn provider-only legacy history into local ownership during portal creation", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-legacy-resubscribed");
    const customerId = `ctm_legacy_resub_${randomUUID()}`;
    const oldSubscriptionId = `sub_legacy_old_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "year", status: "active", provider: "paddle",
      providerSubscriptionId: `sub_legacy_current_${randomUUID()}`, providerCustomerId: customerId,
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: customerId });

    try {
      const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      expect(response.status).toBe(201);
      expect(provider.portalRequests.at(-1)?.providerSubscriptionIds).not.toContain(oldSubscriptionId);
      await expect(prisma.billingCheckoutIntent.findUnique({
        where: { provider_providerSubscriptionId: { provider: "paddle", providerSubscriptionId: oldSubscriptionId } },
      })).resolves.toBeNull();
    } finally {

    }
  });

  it("does not link a legacy subscription mapped to another organization", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-legacy-conflict-owner");
    const other = await createOwnerOrganization(baseUrl, "portal-legacy-conflict-other");
    const customerId = `ctm_legacy_conflict_${randomUUID()}`;
    const oldSubscriptionId = `sub_legacy_conflict_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "year", status: "active", provider: "paddle",
      providerSubscriptionId: `sub_legacy_current_${randomUUID()}`, providerCustomerId: customerId,
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: customerId });
    await seedIntent({
      organizationId: other.organizationId, providerTransactionId: `txn_conflict_${randomUUID()}`,
      providerSubscriptionId: oldSubscriptionId, providerCustomerId: null,
      plan: "team", interval: "month", status: "completed",
    });

    try {
      const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      expect(response.status).toBe(201);
      expect(provider.portalRequests.at(-1)?.providerSubscriptionIds).not.toContain(oldSubscriptionId);
    } finally {

    }
  });

  it("links operator-verified legacy cancel-and-resubscribe history in the authenticated portal", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-verified-resubscription");
    const customerId = `ctm_verified_resub_${randomUUID()}`;
    const currentSubscriptionId = `sub_verified_resub_current_${randomUUID()}`;
    const oldSubscriptionId = `sub_verified_resub_old_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "year", status: "active", provider: "paddle",
      providerSubscriptionId: currentSubscriptionId, providerCustomerId: customerId,
    });
    await seedCustomerOwnership(owner.organizationId, {
      providerCustomerId: customerId,
      source: "operator_review",
    });
    await seedVerifiedHistory(owner.organizationId, {
      providerCustomerId: customerId,
      providerTransactionId: `legacy-subscription:${oldSubscriptionId}`,
      providerSubscriptionId: oldSubscriptionId,
    });
    await seedVerifiedHistory(owner.organizationId, {
      providerCustomerId: customerId,
      providerTransactionId: `txn_verified_resub_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    });

    const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
    expect(response.status).toBe(201);
    await expect(response.json()).resolves.toEqual({ url: "https://example.com/portal" });
    expect(provider.portalRequests.at(-1)).toEqual({
      providerCustomerId: customerId,
      providerSubscriptionIds: [currentSubscriptionId, oldSubscriptionId],
    });
  });

  it("refuses portal creation when verified history claims the customer in another organization", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-history-conflict-owner");
    const other = await createOwnerOrganization(baseUrl, "portal-history-conflict-other");
    const customerId = `ctm_history_conflict_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active", provider: "paddle",
      providerSubscriptionId: `sub_history_conflict_${randomUUID()}`, providerCustomerId: customerId,
    });
    await seedCustomerOwnership(owner.organizationId, {
      providerCustomerId: customerId,
      source: "operator_review",
    });
    await seedVerifiedHistory(other.organizationId, {
      providerCustomerId: customerId,
      providerTransactionId: `txn_history_conflict_${randomUUID().replace(/-/g, "").slice(0, 20)}`,
    });

    const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
    await expectApiError(response, 409, "BILLING_CUSTOMER_SHARED", "Billing portal is unavailable for this customer.");
    expect(provider.portalRequests).toEqual([]);
  });

  it("runs portal ownership checks under the limiter", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-limit-ownership");
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active", provider: "paddle",
      providerSubscriptionId: "sub_portal_limit", providerCustomerId: "ctm_portal_limit",
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: "ctm_portal_limit" });
    provider.customerHistoryBound = false;
    let ownershipChecks = 0;
    const check = provider.checkCustomerBound;
    provider.checkCustomerBound = async (input) => {
      ownershipChecks += 1;
      return check.call(provider, input);
    };
    try {
      for (let count = 0; count < BILLING_RATE_LIMITS.portal.max; count += 1) {
        const response = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
        expect(response.status).toBe(201);
      }
      const limited = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      await expectApiError(limited, 429, "RATE_LIMITED", "Too many billing requests. Try again later.");
      expect(ownershipChecks).toBe(BILLING_RATE_LIMITS.portal.max);
      expect(provider.portalRequests).toHaveLength(BILLING_RATE_LIMITS.portal.max);
    } finally {
      provider.checkCustomerBound = check;
      provider.customerHistoryBound = true;
    }
  });

  it("refuses an unverified customer, then opens the authenticated overview after operator verification", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-history-unverified");
    provider.customerHistoryBound = false;
    const customerId = `ctm_history_unverified_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active",
      provider: "paddle", providerSubscriptionId: "sub_history_unverified",
      providerCustomerId: customerId,
    });

    try {
      const refused = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      await expectApiError(
        refused,
        409,
        "BILLING_CUSTOMER_HISTORY_UNVERIFIED",
        "Billing history could not be verified. Contact support to restore subscription management.",
      );
      expect(provider.portalRequests).toEqual([]);

      await seedCustomerOwnership(owner.organizationId, {
        providerCustomerId: customerId,
        source: "operator_review",
      });
      const verified = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      expect(verified.status).toBe(201);
      expect(provider.portalRequests.at(-1)?.providerSubscriptionIds).toContain("sub_history_unverified");
    } finally {
      provider.customerHistoryBound = true;
    }
  });

  it("upgrades an existing paid owner with operator ownership backfill before opening the authenticated overview", async () => {
    const owner = await createOwnerOrganization(baseUrl, "portal-upgrade-ownership");
    provider.customerHistoryBound = false;
    const customerId = `ctm_upgrade_ownership_${randomUUID()}`;
    const subscriptionId = `sub_upgrade_ownership_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active",
      provider: "paddle", providerSubscriptionId: subscriptionId,
      providerCustomerId: customerId,
    });
    const ownershipBeforeApproval = await prisma.billingCustomerOwnership.count({
      where: { organizationId: owner.organizationId, provider: "paddle", providerCustomerId: customerId },
    });
    expect(ownershipBeforeApproval).toBe(0);

    try {
      const refused = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      await expectApiError(
        refused,
        409,
        "BILLING_CUSTOMER_HISTORY_UNVERIFIED",
        "Billing history could not be verified. Contact support to restore subscription management.",
      );
      expect(provider.portalRequests).toEqual([]);

      await seedCustomerOwnership(owner.organizationId, {
        providerCustomerId: customerId,
        source: "operator_review",
      });
      const verified = await request(baseUrl, PORTAL_ROUTE, owner.cookie);
      expect(verified.status).toBe(201);
      await expect(verified.json()).resolves.toEqual({ url: "https://example.com/portal" });
      expect(provider.portalRequests.at(-1)).toEqual({
        providerCustomerId: customerId,
        providerSubscriptionIds: [subscriptionId],
      });
    } finally {
      provider.customerHistoryBound = true;
    }
  });

  it("shows a suspended organization's subscription to owners only", async () => {
    const owner = await createOwnerOrganization(baseUrl, "can-manage");
    await suspendOrganization(owner.organizationId);

    const ownerSubscription = await getSubscriptionView(baseUrl, owner.cookie);
    expect(ownerSubscription.canManage).toBe(true);

    const memberEmail = `can-manage-member-${randomUUID()}@example.com`;
    const member = await signUpFromNewAddress(baseUrl, {
      email: memberEmail,
      password: "billing-http-test-password-1",
      name: "can-manage member",
    });
    await prisma.member.create({
      data: {
        id: randomUUID(),
        organizationId: owner.organizationId,
        userId: member.userId,
        role: "member",
        createdAt: clock.current,
      },
    });

    expect((await request(baseUrl, SUBSCRIPTION_ROUTE, member.cookie)).status).toBe(403);
  });

  it("verifies webhook signatures over raw bytes, applies subscriptions, rejects tampering, and deduplicates redelivery", async () => {
    await seedFixtureOrganization();
    const fixturePath = fileURLToPath(
      new URL("./fixtures/paddle/subscription-updated-seats-3-to-5.json", import.meta.url),
    );
    const rawBody = new Uint8Array(readFileSync(fixturePath));
    const fixture = JSON.parse(new TextDecoder().decode(rawBody)) as PaddleSubscriptionEvent;
    await seedIntent({
      organizationId: "org_123",
      providerSubscriptionId: fixture.data.id,
      providerCustomerId: fixture.data.customer_id,
      plan: "team",
      interval: "year",
      extraSeats: 3,
      status: "open",
    });
    const ts = String(Math.floor(clock.now().getTime() / 1000));
    const signature = await signWebhook(WEBHOOK_SECRET, ts, rawBody);
    const header = `ts=${ts};h1=${signature}`;

    const applied = await request(
      baseUrl,
      WEBHOOK_ROUTE,
      undefined,
      { "paddle-signature": header },
      rawBody,
    );
    expect(applied.status).toBe(200);
    expect(await applied.json()).toEqual({});

    let events = await prisma.billingEvent.findMany({
      where: { provider: "paddle", providerEventId: fixture.event_id },
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      provider: "paddle",
      providerEventId: fixture.event_id,
      type: "subscription.updated",
    });
    await waitForProcessedEvent(fixture.event_id);
    events = await prisma.billingEvent.findMany({
      where: { provider: "paddle", providerEventId: fixture.event_id },
    });
    expect(events[0]?.processedAt).not.toBeNull();
    expect(events[0]?.payload).toMatchObject({
      event_id: fixture.event_id,
      event_type: fixture.event_type,
    });

    const subscriptionAfterValid = await prisma.subscription.findUnique({
      where: { organizationId: "org_123" },
    });
    expect(subscriptionAfterValid?.provider).toBe("paddle");
    expect(subscriptionAfterValid?.providerSubscriptionId).toBe(fixture.data.id);
    expect(subscriptionAfterValid?.providerCustomerId).toBe(fixture.data.customer_id);
    expect(subscriptionAfterValid?.plan).toBe("team");
    expect(subscriptionAfterValid?.interval).toBe("year");
    expect(subscriptionAfterValid?.status).toBe("active");
    expect(subscriptionAfterValid?.extraSeats).toBe(5);
    expect(subscriptionAfterValid?.cancelAtPeriodEnd).toBe(false);
    expect(subscriptionAfterValid?.providerUpdatedAt).toEqual(new Date(fixture.occurred_at));
    const endsAt = fixture.data.current_billing_period?.ends_at;
    expect(subscriptionAfterValid?.currentPeriodEnd).toEqual(
      endsAt === undefined ? null : new Date(endsAt),
    );
    const intent = await prisma.billingCheckoutIntent.findUnique({
      where: { provider_providerSubscriptionId: { provider: "paddle", providerSubscriptionId: fixture.data.id } },
    });
    expect(intent?.organizationId).toBe("org_123");
    expect(intent?.providerSubscriptionId).toBe(fixture.data.id);
    expect(intent?.status).toBe("completed");

    const tamperedText = new TextDecoder().decode(rawBody).replace('"team"', '"tean"');
    const tamperedBody = new TextEncoder().encode(tamperedText);
    expect(tamperedBody.length).toBe(rawBody.length);
    let changedBytes = 0;
    for (let index = 0; index < rawBody.length; index += 1) {
      if (rawBody[index] !== tamperedBody[index]) changedBytes += 1;
    }
    expect(changedBytes).toBe(1);
    const tampered = await request(
      baseUrl,
      WEBHOOK_ROUTE,
      undefined,
      { "paddle-signature": header },
      tamperedBody,
    );
    await expectApiError(tampered, 401, "UNAUTHENTICATED", "Webhook rejected.");
    expect(await prisma.billingEvent.count({ where: { provider: "paddle" } })).toBe(1);
    expect(await prisma.subscription.findUnique({ where: { organizationId: "org_123" } })).toEqual(subscriptionAfterValid);

    const wrongSignature = await signWebhook("wrong-test-webhook-secret", ts, rawBody);
    const wrong = await request(
      baseUrl,
      WEBHOOK_ROUTE,
      undefined,
      { "paddle-signature": `ts=${ts};h1=${wrongSignature}` },
      rawBody,
    );
    await expectApiError(wrong, 401, "UNAUTHENTICATED", "Webhook rejected.");
    expect(await prisma.billingEvent.count({ where: { provider: "paddle" } })).toBe(1);
    expect(await prisma.subscription.findUnique({ where: { organizationId: "org_123" } })).toEqual(subscriptionAfterValid);

    const duplicate = await request(
      baseUrl,
      WEBHOOK_ROUTE,
      undefined,
      { "paddle-signature": header },
      rawBody,
    );
    expect(duplicate.status).toBe(200);
    expect(await duplicate.json()).toEqual({});
    expect(await prisma.billingEvent.count({ where: { provider: "paddle" } })).toBe(1);
    expect(await prisma.subscription.findUnique({ where: { organizationId: "org_123" } })).toEqual(subscriptionAfterValid);
  });

  it("does not trust custom_data organizationId without a stored checkout intent", async () => {
    const fixturePath = fileURLToPath(
      new URL("./fixtures/paddle/subscription-updated-seats-3-to-5.json", import.meta.url),
    );
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as PaddleSubscriptionEvent;
    fixture.event_id = `evt_${randomUUID()}`;
    fixture.data.id = `sub_${randomUUID()}`;
    fixture.data.customer_id = `ctm_${randomUUID()}`;
    fixture.data.custom_data = { organizationId: "org_forged" };
    const rawBody = new TextEncoder().encode(JSON.stringify(fixture));
    const ts = String(Math.floor(clock.now().getTime() / 1000));
    const signature = await signWebhook(WEBHOOK_SECRET, ts, rawBody);

    const response = await request(
      baseUrl,
      WEBHOOK_ROUTE,
      undefined,
      { "paddle-signature": `ts=${ts};h1=${signature}` },
      rawBody,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({});
    await waitForProcessedEvent(fixture.event_id);
    expect(
      await prisma.subscription.findUnique({ where: { organizationId: "org_forged" } }),
    ).toBeNull();
    const event = await prisma.billingEvent.findUnique({
      where: { provider_providerEventId: { provider: "paddle", providerEventId: fixture.event_id } },
    });
    expect(event?.processedAt).not.toBeNull();
  });

  it("stores a checkout intent before returning the checkout url", async () => {
    const owner = await createOwnerOrganization(baseUrl, "checkout-intent");
    const checkout = await request(
      baseUrl,
      CHECKOUT_ROUTE,
      owner.cookie,
      undefined,
      JSON.stringify({ plan: "team", interval: "month", extraSeats: 0 }),
    );
    expect(checkout.status).toBe(201);
    expect(await checkout.json()).toEqual({ url: "https://example.com/checkout" });
    const intent = await prisma.billingCheckoutIntent.findFirst({
      where: { organizationId: owner.organizationId },
    });
    expect(intent).toMatchObject({
      organizationId: owner.organizationId,
      provider: "paddle",
      providerSubscriptionId: null,
      plan: "team",
      interval: "month",
      extraSeats: 0,
      status: "open",
    });
    expect(intent?.providerTransactionId).toMatch(/^txn_/);
    expect(intent?.providerCustomerId).toMatch(/^ctm_/);
    expect(intent?.expectedItems).toEqual([
      { priceId: "pri_01hvteam_month_base", quantity: 1 },
    ]);
    const ownership = await prisma.billingCustomerOwnership.findUnique({
      where: {
        provider_providerCustomerId: {
          provider: "paddle",
          providerCustomerId: intent!.providerCustomerId!,
        },
      },
    });
    expect(ownership).toMatchObject({
      organizationId: owner.organizationId,
      provider: "paddle",
      providerCustomerId: intent!.providerCustomerId,
      source: "server_checkout",
    });
  });

  // The sign-up limit counts client addresses, and the tests above already spent this one's.
  let address = 0;
  async function createOwnerFromNewAddress(label: string) {
    address += 1;
    const email = `${label}-${randomUUID()}@example.com`;
    const response = await request(
      baseUrl,
      "POST /api/auth/sign-up/email",
      undefined,
      { "x-forwarded-for": `203.0.113.${address}` },
      JSON.stringify({ email, password: "billing-http-test-password-1", name: `${label} owner` }),
    );
    expect(response.status).toBe(200);
    await prisma.user.update({ where: { email }, data: { emailVerified: true } });
    const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    const created = await request(
      baseUrl,
      "POST /api/v1/onboarding/organization",
      cookie,
      { "x-forwarded-for": `203.0.113.${address}` },
      JSON.stringify({ name: `${label} organization` }),
    );
    expect(created.status).toBe(201);
    const body = await created.json() as { organization: { id: string } };
    return { organizationId: body.organization.id, cookie, email };
  }

  // Stands in for Paddle's transaction store for one test, then restores the shared fake.
  function fakeTransactions(onCreate: () => Promise<void> = async () => {}) {
    const statuses = new Map<string, string>();
    const canceled: string[] = [];
    // Intents are stamped by the database, so the app clock has to agree for them to count as new.
    const fixedTime = clock.current;
    clock.current = new Date();
    const original = {
      createCheckoutSession: provider.createCheckoutSession,
      getCheckoutTransaction: provider.getCheckoutTransaction,
    };
    const create = provider.createCheckoutSession.bind(provider);
    const url = (id: string) => `https://example.com/checkout/${id}`;
    Object.assign(provider, {
      async createCheckoutSession(input: CheckoutSessionInput) {
        const session = await create(input);
        statuses.set(session.providerTransactionId, "ready");
        await onCreate();
        return { ...session, url: url(session.providerTransactionId) };
      },
      async getCheckoutTransaction(id: string) {
        const status = statuses.get(id);
        return status === undefined ? null : { status, url: url(id), providerSubscriptionId: null };
      },
      async cancelCheckoutTransaction(id: string) {
        canceled.push(id);
        statuses.set(id, "canceled");
      },
    });
    const restore = () => {
      clock.current = fixedTime;
      Object.assign(provider, original);
      delete (provider as { cancelCheckoutTransaction?: unknown }).cancelCheckoutTransaction;
    };
    return { canceled, restore, statuses };
  }

  const teamCheckout = JSON.stringify({ plan: "team", interval: "month", extraSeats: 0 });

  function gate() {
    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { open, opened };
  }

  async function waitFor(done: () => boolean): Promise<void> {
    const started = Date.now();
    while (!done()) {
      if (Date.now() - started > 8000) throw new Error("condition not reached");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  it("holds no transaction or lock during provider calls, and leaves one payable checkout across instances", async () => {
    const owner = await createOwnerFromNewAddress("concurrent-checkout");
    const release = gate();
    let waiting = 0;
    const transactions = fakeTransactions(async () => {
      waiting += 1;
      await release.opened;
    });
    const second = await bootCloudApp(provider);
    try {
      const requestsPerInstance = BILLING_MAX_IN_FLIGHT + 2;
      const refusedPerInstance = requestsPerInstance - BILLING_MAX_IN_FLIGHT;
      const duplicateAttempts = 2 * BILLING_MAX_IN_FLIGHT - 1;
      const totalRequests = requestsPerInstance * 2;
      const statuses: number[] = [];
      const calls = [baseUrl, second.baseUrl].flatMap((url) =>
        Array.from({ length: requestsPerInstance }, async () => {
          const response = await request(url, CHECKOUT_ROUTE, owner.cookie, undefined, teamCheckout);
          statuses.push(response.status);
          return {
            status: response.status,
            body: await response.json() as { url?: string; error?: { code?: string } },
          };
        }),
      );
      // Each instance admits its in-flight limit and refuses the rest. Across both instances, only
      // one unresolved creating attempt is admitted, so one provider call is running while every
      // other admitted checkout observes the unresolved attempt and fails as a stale provider error.
      await waitFor(() => waiting === 1 && statuses.length === totalRequests - 1);
      expect(statuses.filter((status) => status === 429)).toHaveLength(refusedPerInstance * 2);
      expect(statuses.filter((status) => status === 502)).toHaveLength(duplicateAttempts);
      expect(await prisma.billingCheckoutIntent.count({
        where: { organizationId: owner.organizationId, status: "creating" },
      })).toBe(1);
      const [held] = await prisma.$queryRaw<{ transactions: number; locks: number }[]>`SELECT
        (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%') AS transactions,
        (SELECT count(*)::int FROM pg_locks l JOIN pg_database d ON d.oid = l.database WHERE d.datname = current_database() AND l.locktype = 'advisory') AS locks`;
      expect(held).toEqual({ transactions: 0, locks: 0 });
      release.open();
      const results = await Promise.all(calls);
      const redirects = results.filter((result) => result.status === 201);
      expect(redirects).toHaveLength(1);
      expect(results.filter((result) => result.status === 429)).toHaveLength(refusedPerInstance * 2);
      expect(results.filter((result) => result.status === 502)).toHaveLength(duplicateAttempts);
      for (const result of results.filter((result) => result.status === 429)) {
        expect(result.body.error?.code).toBe("RATE_LIMITED");
      }
      for (const result of results.filter((result) => result.status === 502)) {
        expect(result.body.error?.code).toBe("PROVIDER_ERROR");
      }
      const open = await prisma.billingCheckoutIntent.findMany({
        where: { organizationId: owner.organizationId, status: "open" },
      });
      expect(open).toHaveLength(1);
      expect(redirects[0]!.body.url).toBe(
        `https://example.com/checkout/${open[0]!.providerTransactionId}`,
      );
      expect(provider.checkoutRequests).toHaveLength(1);
      expect(transactions.canceled).toEqual([]);
    } finally {
      release.open();
      transactions.restore();
      await second.app.close();
    }
  });

  it("rate limits checkout per organization with Retry-After", async () => {
    const owner = await createOwnerFromNewAddress("checkout-limit");
    const other = await createOwnerFromNewAddress("checkout-limit-other");
    const transactions = fakeTransactions();
    try {
      const checkout = (cookie: string) => request(baseUrl, CHECKOUT_ROUTE, cookie, undefined, teamCheckout);
      for (let count = 0; count < BILLING_RATE_LIMITS.checkout.max; count += 1) {
        expect((await checkout(owner.cookie)).status).toBe(201);
      }
      const limited = await checkout(owner.cookie);
      expect(limited.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
      await expectApiError(limited, 429, "RATE_LIMITED", "Too many billing requests. Try again later.");
      expect((await checkout(other.cookie)).status).toBe(201);
    } finally {
      transactions.restore();
    }
  });

  it.each([
    ["portal", PORTAL_ROUTE, "{}"],
    ["preview", PREVIEW_ROUTE, teamCheckout],
    ["cancel", CANCEL_CHECKOUT_ROUTE, "{}"],
    ["change", CHANGE_SUBSCRIPTION_ROUTE, teamCheckout],
  ] as const)("rate limits %s requests", async (action, route, body) => {
    const owner = await createOwnerFromNewAddress(`limit-${action}`);
    if (action === "portal" || action === "preview") {
      await seedSubscription(owner.organizationId, { plan: "team", interval: "month" });
    }
    let status = 0;
    for (let count = 0; count < BILLING_RATE_LIMITS[action].max; count += 1) {
      status = (await request(baseUrl, route, owner.cookie, undefined, body)).status;
      expect(status).not.toBe(429);
    }
    expect((await request(baseUrl, route, owner.cookie, undefined, body)).status).toBe(429);
  });

  it("rate limits provider-backed pay-transaction checks", async () => {
    const owner = await createOwnerFromNewAddress("pay-transaction-limit");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_pay_limit",
      plan: "team",
      interval: "month",
      status: "open",
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: "ctm_pay_limit" });
    const originalGetCheckoutTransaction = provider.getCheckoutTransaction;
    const originalEnsureCustomerBound = provider.ensureCustomerBound;
    let transactionLookups = 0;
    provider.getCheckoutTransaction = async (id?: string) => {
      transactionLookups += 1;
      return id === transactionId
        ? {
            status: "ready",
            url: `https://example.com/checkout/${transactionId}`,
            providerSubscriptionId: null,
            providerCustomerId: "ctm_pay_limit",
          }
        : null;
    };
    provider.ensureCustomerBound = async (input) => ({
      status: "bound",
      providerCustomerId: input.providerCustomerId,
      taggedOrganizationId: input.organizationId,
    });
    try {
      for (let count = 0; count < BILLING_RATE_LIMITS.payTransaction.max; count += 1) {
        const response = await request(
          baseUrl,
          `GET /api/v1/billing/pay-transactions/${transactionId}?extensions=v2`,
          owner.cookie,
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ kind: "purchase", confirmed: false });
      }
      const limited = await request(
        baseUrl,
        `GET /api/v1/billing/pay-transactions/${transactionId}?extensions=v2`,
        owner.cookie,
      );
      expect(limited.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
      await expectApiError(limited, 429, "RATE_LIMITED", "Too many billing requests. Try again later.");
      expect(transactionLookups).toBe(BILLING_RATE_LIMITS.payTransaction.max);
    } finally {
      provider.getCheckoutTransaction = originalGetCheckoutTransaction;
      provider.ensureCustomerBound = originalEnsureCustomerBound;
    }
  });

  it("rate limits checkout confirmation lookups per organization", async () => {
    const owner = await createOwnerFromNewAddress("checkout-confirmation-limit");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    await seedSubscription(owner.organizationId, { plan: "team", interval: "month", status: "active", provider: "paddle", providerSubscriptionId, providerCustomerId });
    await seedIntent({ organizationId: owner.organizationId, providerTransactionId: transactionId, providerCustomerId, providerSubscriptionId, status: "completed", plan: "team", interval: "month" });
    const original = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) => id === transactionId
      ? { status: "ready", providerCustomerId, providerSubscriptionId, items: [], origin: "api" }
      : null;
    const route = `GET /api/v1/billing/checkout-confirmations/${transactionId}`;
    try {
      for (let count = 0; count < BILLING_RATE_LIMITS.payTransaction.max; count += 1) {
        expect((await request(baseUrl, route, owner.cookie)).status).toBe(200);
      }
      const limited = await request(baseUrl, route, owner.cookie);
      expect(limited.headers.get("retry-after")).toMatch(/^[1-9]\d*$/);
      await expectApiError(limited, 429, "RATE_LIMITED", "Too many billing requests. Try again later.");
    } finally {
      provider.getTransactionDetails = original;
    }
  });

  it("refuses provider-backed pay-transaction checks over the in-flight cap", async () => {
    const owner = await createOwnerFromNewAddress("pay-transaction-in-flight");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_pay_in_flight",
      plan: "team",
      interval: "month",
      status: "open",
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: "ctm_pay_in_flight" });
    const release = gate();
    const originalGetCheckoutTransaction = provider.getCheckoutTransaction;
    const originalEnsureCustomerBound = provider.ensureCustomerBound;
    let transactionLookups = 0;
    provider.getCheckoutTransaction = async (id?: string) => {
      transactionLookups += 1;
      await release.opened;
      return id === transactionId
        ? {
            status: "ready",
            url: `https://example.com/checkout/${transactionId}`,
            providerSubscriptionId: null,
            providerCustomerId: "ctm_pay_in_flight",
          }
        : null;
    };
    provider.ensureCustomerBound = async (input) => ({
      status: "bound",
      providerCustomerId: input.providerCustomerId,
      taggedOrganizationId: input.organizationId,
    });
    try {
      const settled: Response[] = [];
      const calls = Array.from({ length: BILLING_MAX_IN_FLIGHT + 1 }, async () => {
        const response = await request(
          baseUrl,
          `GET /api/v1/billing/pay-transactions/${transactionId}?extensions=v2`,
          owner.cookie,
        );
        settled.push(response);
        return response;
      });
      await waitFor(() => transactionLookups === BILLING_MAX_IN_FLIGHT && settled.length === 1);
      expect(settled[0]!.status).toBe(429);
      release.open();
      const responses = await Promise.all(calls);
      expect(responses.filter((response) => response.status === 200)).toHaveLength(BILLING_MAX_IN_FLIGHT);
      const limited = responses.filter((response) => response.status === 429);
      expect(limited).toHaveLength(1);
      expect(limited[0]!.headers.get("retry-after")).toBe("1");
      await expectApiError(limited[0]!, 429, "RATE_LIMITED", "Too many billing requests. Try again later.");
      expect(transactionLookups).toBe(BILLING_MAX_IN_FLIGHT);
    } finally {
      release.open();
      provider.getCheckoutTransaction = originalGetCheckoutTransaction;
      provider.ensureCustomerBound = originalEnsureCustomerBound;
    }
  });

  it("expires an abandoned checkout and restores the trial seats", async () => {
    const owner = await createOwnerFromNewAddress("abandoned");
    await prisma.organization.update({ where: { id: owner.organizationId }, data: { createdAt: clock.current } });
    const transactions = fakeTransactions();
    const seats = async () => {
      const response = await request(baseUrl, "GET /api/v1/entitlements", owner.cookie);
      return (await response.json() as { limits: { members: number } }).limits.members;
    };
    const openCheckout = async () =>
      (await getSubscriptionView(baseUrl, owner.cookie) as SubscriptionView & { openCheckout?: boolean }).openCheckout;
    try {
      const trialSeats = await seats();
      expect(await openCheckout()).toBeUndefined();
      const standard = JSON.stringify({ plan: "standard", interval: "month", extraSeats: 0 });
      expect((await request(baseUrl, CHECKOUT_ROUTE, owner.cookie, undefined, standard)).status).toBe(201);
      expect(await seats()).toBe(1);
      expect(await openCheckout()).toBe(true);
      const where = { organizationId: owner.organizationId };
      await prisma.billingCheckoutIntent.updateMany({
        where,
        data: { createdAt: new Date(clock.current.getTime() - 25 * 60 * 60 * 1000) },
      });

      await app.get(BillingReconciliation).reconcileAll();

      expect((await prisma.billingCheckoutIntent.findFirstOrThrow({ where })).status).toBe("closed");
      expect(await seats()).toBe(trialSeats);
      expect(await openCheckout()).toBeUndefined();
    } finally {
      transactions.restore();
    }
  });

  it("cancels a seat-blocked recovered Standard draft and lets a Team retry proceed", async () => {
    const owner = await createOwnerFromNewAddress("rejected-standard-draft");
    await prisma.organization.update({ where: { id: owner.organizationId }, data: { createdAt: clock.current } });
    const transactions = fakeTransactions();
    const fakeCreate = provider.createCheckoutSession.bind(provider);
    const originalFindAttemptTransaction = provider.findCustomerTransactionByAttemptId;
    let lostAttemptId: string | undefined;
    let lostSession: CheckoutSessionResult | undefined;
    provider.createCheckoutSession = async (input: CheckoutSessionInput) => {
      const session = await fakeCreate(input);
      lostAttemptId = input.attemptId;
      lostSession = session;
      throw Object.assign(new Error("checkout response lost"), { name: "AbortError" });
    };
    provider.findCustomerTransactionByAttemptId = async (
      providerCustomerId: string,
      attemptId: string,
    ) => {
      if (
        attemptId !== lostAttemptId ||
        lostSession === undefined ||
        providerCustomerId !== lostSession.providerCustomerId
      ) {
        return null;
      }
      const status = transactions.statuses.get(lostSession.providerTransactionId);
      if (status === undefined) {
        return null;
      }
      return {
        providerTransactionId: lostSession.providerTransactionId,
        status,
        providerCustomerId: lostSession.providerCustomerId,
        providerSubscriptionId: null,
        origin: "api",
        items: lostSession.items,
      };
    };
    try {
      const standard = JSON.stringify({ plan: "standard", interval: "month", extraSeats: 0 });
      const lost = await request(baseUrl, CHECKOUT_ROUTE, owner.cookie, undefined, standard);
      await expectApiError(lost, 502, "PROVIDER_ERROR", "Billing provider request failed. Try again.");
      expect(lostSession).toBeDefined();
      const intent = await prisma.billingCheckoutIntent.findFirstOrThrow({
        where: { organizationId: owner.organizationId },
      });
      expect(intent.status).toBe("creating");
      expect(intent.providerTransactionId).toMatch(/^creating_/);
      expect(intent.providerCustomerId).toBe(lostSession!.providerCustomerId);
      expect(intent.transactionDispatched).toBe(true);

      // The trial fills a second seat while the Standard draft is awaiting recovery.
      await addMember(owner.organizationId);
      await prisma.billingCheckoutIntent.update({
        where: { id: intent.id },
        data: { createdAt: new Date(clock.current.getTime() - 25 * 60 * 60 * 1000) },
      });

      provider.createCheckoutSession = fakeCreate;
      const retry = await request(baseUrl, CHECKOUT_ROUTE, owner.cookie, undefined, teamCheckout);
      expect(retry.status).toBe(201);
      const retryBody = await retry.json() as { url: string };

      expect(transactions.canceled).toEqual([lostSession!.providerTransactionId]);
      const attempts = await prisma.billingCheckoutIntent.findMany({
        where: { organizationId: owner.organizationId },
        orderBy: { createdAt: "asc" },
      });
      const rejected = attempts.find((attempt) => attempt.id === intent.id);
      expect(rejected?.status).toBe("closed");
      expect(rejected?.providerTransactionId).toBe(lostSession!.providerTransactionId);
      const open = attempts.find((attempt) => attempt.id !== intent.id && attempt.status === "open");
      expect(open?.plan).toBe("team");
      expect(retryBody.url).toContain(open!.providerTransactionId);
    } finally {
      provider.findCustomerTransactionByAttemptId = originalFindAttemptTransaction;
      transactions.restore();
    }
  });

  it("retires an undispatched attempt after a customer lookup failure, then allows retry and purge", async () => {
    const owner = await createOwnerFromNewAddress("undispatched");
    await prisma.organization.update({ where: { id: owner.organizationId }, data: { createdAt: clock.current } });
    const transactions = fakeTransactions();
    const retryCreate = provider.createCheckoutSession;
    provider.createCheckoutSession = async () => {
      throw Object.assign(new Error("customer lookup timed out"), { name: "AbortError" });
    };
    try {
      const checkout = await request(baseUrl, CHECKOUT_ROUTE, owner.cookie, undefined, teamCheckout);
      await expectApiError(checkout, 502, "PROVIDER_ERROR", "Billing provider request failed. Try again.");
      const intent = await prisma.billingCheckoutIntent.findFirstOrThrow({
        where: { organizationId: owner.organizationId },
      });
      expect(intent.status).toBe("creating");
      expect(intent.providerTransactionId).toMatch(/^creating_/);
      expect(intent.providerCustomerId).toBeNull();
      expect(intent.transactionDispatched).toBe(false);

      await prisma.billingCheckoutIntent.update({
        where: { id: intent.id },
        data: { createdAt: new Date(clock.current.getTime() - 25 * 60 * 60 * 1000) },
      });
      await app.get(BillingReconciliation).reconcileAll();
      expect(
        (await prisma.billingCheckoutIntent.findUniqueOrThrow({ where: { id: intent.id } })).status,
      ).toBe("closed");
      expect(await app.get(BillingReconciliation).confirmForPurge(owner.organizationId)).toBe(true);

      provider.createCheckoutSession = retryCreate;
      const retry = await request(baseUrl, CHECKOUT_ROUTE, owner.cookie, undefined, teamCheckout);
      expect(retry.status).toBe(201);
      const attempts = await prisma.billingCheckoutIntent.findMany({
        where: { organizationId: owner.organizationId },
      });
      expect(attempts.some((attempt) => attempt.id !== intent.id && attempt.status === "open")).toBe(true);
    } finally {
      provider.createCheckoutSession = retryCreate;
      transactions.restore();
    }
  });

  it("classifies overdue recurring renewals as recovery and refuses to cancel recovery transactions", async () => {
    const owner = await createOwnerFromNewAddress("recovery-checkout");
    const transactions = fakeTransactions();
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `customer_${randomUUID().replace(/-/g, "")}`;
    const paidPeriodEnd = new Date(Date.now() + 86_400_000);
    const transactionId = () => `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const details = (overrides: Partial<{
      status: string;
      providerCustomerId: string | null;
      providerSubscriptionId: string | null;
      origin: string;
      collectionMode: string;
      billingPeriodEnd: Date | null;
    }> = {}) => ({
      status: "billed",
      providerCustomerId,
      providerSubscriptionId,
      items: [],
      origin: "subscription_recurring",
      collectionMode: "automatic",
      billingPeriodEnd: paidPeriodEnd,
      ...overrides,
    });
    const recovery = transactionId();
    const nullCustomerRecovery = transactionId();
    const paidRecovery = transactionId();
    const completedRecovery = transactionId();
    const paymentMethodChange = transactionId();
    const subscriptionMismatch = transactionId();
    const customerMismatch = transactionId();
    const unrelatedOrigin = transactionId();
    const listedTransactions: Record<string, ReturnType<typeof details>> = {
      [recovery]: details(),
      [nullCustomerRecovery]: details({ providerCustomerId: null }),
      [paidRecovery]: details({ status: "paid" }),
      [completedRecovery]: details({ status: "completed" }),
      [paymentMethodChange]: details({ status: "ready", origin: "subscription_payment_method_change" }),
      [subscriptionMismatch]: details({ providerSubscriptionId: "sub_other" }),
      [customerMismatch]: details({ providerCustomerId: "ctm_other" }),
      [unrelatedOrigin]: details({ origin: "subscription_renewal" }),
    };
    const originalGetTransactionDetails = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) =>
      listedTransactions[id ?? ""] ?? null;
    try {
      await seedSubscription(owner.organizationId, {
        plan: "team",
        interval: "month",
        status: "past_due",
        providerSubscriptionId,
        providerCustomerId,
      });
      provider.paidPeriodEnd = paidPeriodEnd;
      await prisma.subscription.update({ where: { organizationId: owner.organizationId }, data: { currentPeriodEnd: paidPeriodEnd } });

      for (const accepted of [recovery, paymentMethodChange, nullCustomerRecovery]) {
        const response = await request(baseUrl, `GET /api/v1/billing/pay-transactions/${accepted}`, owner.cookie);
        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({ kind: "recovery" });
      }
      for (const accepted of [paidRecovery, completedRecovery]) {
        const response = await request(baseUrl, `GET /api/v1/billing/pay-transactions/${accepted}?extensions=v2`, owner.cookie);
        await expectApiError(response, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
        const confirmation = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${accepted}`, owner.cookie);
        expect(confirmation.status).toBe(200);
        await expect(confirmation.json()).resolves.toEqual({ kind: "recovery", confirmed: true, settled: true });
      }
      for (const rejected of [subscriptionMismatch, customerMismatch, unrelatedOrigin]) {
        const response = await request(baseUrl, `GET /api/v1/billing/pay-transactions/${rejected}`, owner.cookie);
        await expectApiError(response, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      }

      const cancel = await request(
        baseUrl,
        `${CANCEL_CHECKOUT_ROUTE}?transactionId=${recovery}`,
        owner.cookie,
      );
      await expectApiError(cancel, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      expect(transactions.canceled).toEqual([]);
    } finally {
      provider.getTransactionDetails = originalGetTransactionDetails;
      provider.paidPeriodEnd = null;
      transactions.restore();
    }
  });

  it("keeps a recovery marker intact when checkout confirmation reports settlement", async () => {
    const owner = await createOwnerFromNewAddress("confirmation-read-only-marker");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    const currentPeriodEnd = new Date(clock.current.getTime() + 86_400_000);
    const billingPeriodEnd = new Date(clock.current.getTime());
    await seedSubscription(owner.organizationId, {
      plan: "team",
      interval: "month",
      status: "past_due",
      provider: "paddle",
      providerSubscriptionId,
      providerCustomerId,
      currentPeriodEnd,
    });
    await prisma.subscription.update({
      where: { organizationId: owner.organizationId },
      data: { pendingRecoveryTransactionId: transactionId },
    });
    const original = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) => id === transactionId ? {
      status: "paid",
      providerCustomerId,
      providerSubscriptionId,
      items: [],
      origin: "subscription_recurring",
      collectionMode: "automatic",
      billingPeriodEnd,
    } : null;
    try {
      const response = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, owner.cookie);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ kind: "recovery", confirmed: true, settled: true });
      const marker = await prisma.subscription.findUnique({
        where: { organizationId: owner.organizationId },
        select: { pendingRecoveryTransactionId: true },
      });
      expect(marker?.pendingRecoveryTransactionId).toBe(transactionId);
    } finally {
      provider.getTransactionDetails = original;
    }
  });

  it("does not let a recovery registration recreate a marker after reconciliation settles it", async () => {
    const owner = await createOwnerFromNewAddress("registration-settlement-race");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    await seedSubscription(owner.organizationId, {
      plan: "team",
      interval: "month",
      status: "active",
      provider: "paddle",
      providerSubscriptionId,
      providerCustomerId,
      providerUpdatedAt: clock.current,
    });
    await prisma.subscription.update({
      where: { organizationId: owner.organizationId },
      data: { pendingRecoveryTransactionId: transactionId },
    });
    expect(await prisma.subscription.findUnique({
      where: { organizationId: owner.organizationId },
      select: { pendingRecoveryTransactionId: true },
    })).toEqual({ pendingRecoveryTransactionId: transactionId });
    const unpaid = {
      status: "past_due",
      providerCustomerId,
      providerSubscriptionId,
      items: [],
      origin: "subscription_recurring",
      collectionMode: "automatic",
    };
    const settled = {
      status: "paid",
      providerCustomerId,
      providerSubscriptionId,
      items: [],
      origin: "subscription_recurring",
      collectionMode: "automatic",
    };
    let notifyReadStarted!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      notifyReadStarted = resolve;
    });
    let releaseRegistration!: () => void;
    const registrationReleased = new Promise<void>((resolve) => {
      releaseRegistration = resolve;
    });
    let transactionReads = 0;
    const originalGetTransactionDetails = provider.getTransactionDetails;
    const originalGetSubscription = provider.getSubscription;
    provider.getSubscription = async (id?: string) => id === providerSubscriptionId ? {
      providerSubscriptionId,
      providerCustomerId,
      organizationId: owner.organizationId,
      originTransactionId: null,
      plan: "team",
      interval: "month",
      status: "active",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      extraSeats: 0,
      occurredAt: new Date(clock.current.getTime() + 60_000),
    } : null;
    provider.getTransactionDetails = async (id?: string) => {
      if (id !== transactionId) return null;
      transactionReads += 1;
      if (transactionReads === 1) {
        notifyReadStarted();
        await registrationReleased;
        return unpaid;
      }
      return settled;
    };
    let registration: Promise<Response> | undefined;
    try {
      registration = request(
        baseUrl,
        `POST /api/v1/billing/pay-transactions/${transactionId}`,
        owner.cookie,
      );
      await readStarted;
      await app.get(BillingReconciliation).reconcileAll();
      const settledMarker = await prisma.subscription.findUnique({
        where: { organizationId: owner.organizationId },
        select: { pendingRecoveryTransactionId: true },
      });
      expect(settledMarker?.pendingRecoveryTransactionId).toBeNull();
      releaseRegistration();
      await expectApiError(
        await registration,
        404,
        "CHECKOUT_NOT_FOUND",
        "No open checkout was found for that transaction.",
      );
      const finalMarker = await prisma.subscription.findUnique({
        where: { organizationId: owner.organizationId },
        select: { pendingRecoveryTransactionId: true },
      });
      expect(finalMarker?.pendingRecoveryTransactionId).toBeNull();
    } finally {
      releaseRegistration();
      if (registration !== undefined) {
        const response = await registration.catch(() => undefined);
        await response?.text().catch(() => undefined);
      }
      provider.getTransactionDetails = originalGetTransactionDetails;
      provider.getSubscription = originalGetSubscription;
    }
  });

  it("keeps operator-verified legacy history out of purchase intents through a subsequent webhook", async () => {
    const owner = await createOwnerFromNewAddress("verified-history-webhook");
    const customerId = `ctm_verified_${randomUUID()}`;
    const subscriptionId = `sub_verified_${randomUUID()}`;
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "year", status: "active", extraSeats: 3, provider: "paddle",
      providerSubscriptionId: subscriptionId, providerCustomerId: customerId,
      providerUpdatedAt: new Date("2026-01-01T00:00:00Z"),
    });
    await prisma.$transaction(async (tx) => {
      await recordVerifiedBillingHistory(tx, {
        organizationId: owner.organizationId,
        providerCustomerId: customerId,
        providerSubscriptionId: subscriptionId,
        transactionIds: [transactionId],
      }, {
        approveCustomerPortal: true,
        reviewedFullCustomerHistory: true,
      });
    });
    expect(await prisma.billingCustomerOwnership.findUnique({
      where: { provider_providerCustomerId: { provider: "paddle", providerCustomerId: customerId } },
    })).toMatchObject({
      organizationId: owner.organizationId,
      provider: "paddle",
      providerCustomerId: customerId,
      source: "operator_review",
    });
    expect(await prisma.billingVerifiedHistory.findMany({ where: { organizationId: owner.organizationId } })).toHaveLength(2);
    expect(await prisma.billingCheckoutIntent.findMany({ where: { organizationId: owner.organizationId } })).toEqual([]);

    const fixturePath = fileURLToPath(
      new URL("./fixtures/paddle/subscription-created-team-yearly-3-seats.json", import.meta.url),
    );
    const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as PaddleSubscriptionEvent;
    fixture.event_id = `evt_${randomUUID()}`;
    fixture.data.id = subscriptionId;
    fixture.data.customer_id = customerId;
    fixture.data.transaction_id = transactionId;
    fixture.data.custom_data = { organizationId: owner.organizationId };
    const rawBody = new TextEncoder().encode(JSON.stringify(fixture));
    const ts = String(Math.floor(clock.now().getTime() / 1000));
    const signature = await signWebhook(WEBHOOK_SECRET, ts, rawBody);
    const applied = await request(baseUrl, WEBHOOK_ROUTE, undefined, {
      "paddle-signature": `ts=${ts};h1=${signature}`,
    }, rawBody);
    expect(applied.status).toBe(200);
    await waitForProcessedEvent(fixture.event_id);

    expect(await prisma.subscription.findUniqueOrThrow({ where: { organizationId: owner.organizationId } })).toMatchObject({
      providerSubscriptionId: subscriptionId,
      providerCustomerId: customerId,
      extraSeats: 3,
      status: "active",
    });
    expect(await prisma.billingVerifiedHistory.findMany({ where: { organizationId: owner.organizationId } })).toHaveLength(2);
    expect(await prisma.billingCheckoutIntent.findMany({ where: { organizationId: owner.organizationId } })).toEqual([]);

    const original = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) => id === transactionId ? {
      status: "paid", providerCustomerId: customerId, providerSubscriptionId: subscriptionId, items: [], origin: "api",
    } : null;
    try {
      const purchase = await request(baseUrl, `GET /api/v1/billing/pay-transactions/${transactionId}?extensions=v2`, owner.cookie);
      await expectApiError(purchase, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      const confirmation = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, owner.cookie);
      await expectApiError(confirmation, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
    } finally {
      provider.getTransactionDetails = original;
    }
  });

  it("returns pending for an attributable open intent and settles after its webhook", async () => {
    const owner = await createOwnerFromNewAddress("pending-open-confirmation");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId,
      providerSubscriptionId: null,
      plan: "team", interval: "year", extraSeats: 3, status: "open",
    });
    const original = provider.getTransactionDetails;
    provider.getTransactionDetails = async () => null;
    try {
      const pending = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, owner.cookie);
      expect(pending.status).toBe(200);
      await expect(pending.json()).resolves.toEqual({ kind: "purchase", confirmed: false });

      const other = await createOwnerFromNewAddress("pending-open-foreign");
      const foreign = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, other.cookie);
      await expectApiError(foreign, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");

      provider.getTransactionDetails = async (id?: string) => id === transactionId ? {
        status: "ready", providerCustomerId, providerSubscriptionId: null, items: [],
      } : null;
      const ready = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, owner.cookie);
      expect(ready.status).toBe(200);
      await expect(ready.json()).resolves.toEqual({ kind: "purchase", confirmed: false });

      provider.getTransactionDetails = async (id?: string) => id === transactionId ? {
        status: "completed", providerCustomerId, providerSubscriptionId,
        items: [
          { priceId: "pri_01hvteam_year_base", quantity: 1 },
          { priceId: "pri_01hvteam_year_seat", quantity: 3 },
        ],
      } : null;
      const fixturePath = fileURLToPath(
        new URL("./fixtures/paddle/subscription-created-team-yearly-3-seats.json", import.meta.url),
      );
      const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as PaddleSubscriptionEvent;
      fixture.event_id = `evt_${randomUUID()}`;
      fixture.data.id = providerSubscriptionId;
      fixture.data.customer_id = providerCustomerId;
      fixture.data.transaction_id = transactionId;
      fixture.data.custom_data = { organizationId: owner.organizationId };
      const rawBody = new TextEncoder().encode(JSON.stringify(fixture));
      const ts = String(Math.floor(clock.now().getTime() / 1000));
      const signature = await signWebhook(WEBHOOK_SECRET, ts, rawBody);
      const applied = await request(baseUrl, WEBHOOK_ROUTE, undefined, {
        "paddle-signature": `ts=${ts};h1=${signature}`,
      }, rawBody);
      expect(applied.status).toBe(200);
      await waitForProcessedEvent(fixture.event_id);

      const intent = await prisma.billingCheckoutIntent.findUniqueOrThrow({
        where: { provider_providerTransactionId: { provider: "paddle", providerTransactionId: transactionId } },
      });
      expect(intent.status).toBe("completed");
      expect(intent.providerSubscriptionId).toBe(providerSubscriptionId);
      expect(await prisma.subscription.findUniqueOrThrow({ where: { organizationId: owner.organizationId } }))
        .toMatchObject({ providerSubscriptionId, providerCustomerId, status: "active" });

      const settled = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, owner.cookie);
      expect(settled.status).toBe(200);
      await expect(settled.json()).resolves.toEqual({ kind: "purchase", confirmed: true, settled: true });
    } finally {
      provider.getTransactionDetails = original;
    }
  });

  it("rejects a completed purchase intent whose transaction targets a different subscription", async () => {
    const owner = await createOwnerFromNewAddress("completed-intent-subscription-mismatch");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    const currentSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active", provider: "paddle",
      providerSubscriptionId: currentSubscriptionId, providerCustomerId,
    });
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId,
      providerSubscriptionId,
      plan: "team", interval: "month", status: "completed",
    });
    const original = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) => id === transactionId ? {
      status: "paid", providerCustomerId, providerSubscriptionId, items: [], origin: "api",
    } : null;
    try {
      const response = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, owner.cookie);
      await expectApiError(response, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
    } finally {
      provider.getTransactionDetails = original;
    }
  });

  it("rejects a completed purchase intent whose customer does not match the current subscription", async () => {
    const owner = await createOwnerFromNewAddress("completed-intent-customer-mismatch");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const currentSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    const foreignCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active", provider: "paddle",
      providerSubscriptionId: currentSubscriptionId, providerCustomerId,
    });
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: foreignCustomerId,
      providerSubscriptionId: currentSubscriptionId,
      plan: "team", interval: "month", status: "completed",
    });
    const original = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) => id === transactionId ? {
      status: "paid", providerCustomerId: null, providerSubscriptionId: currentSubscriptionId, items: [], origin: "api",
    } : null;
    try {
      const response = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, owner.cookie);
      await expectApiError(response, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
    } finally {
      provider.getTransactionDetails = original;
    }
  });

  it("confirms an API purchase after its intent and subscription are completed", async () => {
    const owner = await createOwnerFromNewAddress("completed-purchase-return");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    await seedSubscription(owner.organizationId, {
      plan: "team", interval: "month", status: "active", provider: "paddle",
      providerSubscriptionId, providerCustomerId,
    });
    await seedIntent({
      organizationId: owner.organizationId, providerTransactionId: transactionId,
      providerCustomerId, providerSubscriptionId, status: "completed",
      plan: "team", interval: "month",
    });
    const original = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) => id === transactionId ? {
      status: "paid", providerCustomerId, providerSubscriptionId, items: [], origin: "api",
    } : null;
    try {
      const reopenResponse = await request(baseUrl, `GET /api/v1/billing/pay-transactions/${transactionId}?extensions=v2`, owner.cookie);
      await expectApiError(reopenResponse, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");

      const response = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, owner.cookie);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ kind: "purchase", confirmed: true, settled: true });

      const otherOwner = await createOwnerFromNewAddress("foreign-completed-purchase-return");
      const foreignResponse = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${transactionId}`, otherOwner.cookie);
      await expectApiError(foreignResponse, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
    } finally {
      provider.getTransactionDetails = original;
    }
  });

  it("rejects a foreign claim on an eligible past_due renewal and does not settle a stale active renewal", async () => {
    const owner = await createOwnerFromNewAddress("confirmation-ownership-recheck");
    const other = await createOwnerFromNewAddress("confirmation-foreign-intent");
    const transactionId = () => `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `ctm_${randomUUID().replace(/-/g, "")}`;
    const foreignId = transactionId();
    const missingId = transactionId();
    const recurringId = transactionId();
    const pastDueId = transactionId();
    const claimedSubscriptionId = transactionId();
    const claimedProviderSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const paidPeriodEnd = new Date(Date.now() + 86_400_000);
    provider.paidPeriodEnd = paidPeriodEnd;
    await seedSubscription(owner.organizationId, { plan: "team", interval: "month", status: "active", provider: "paddle", providerSubscriptionId, providerCustomerId });
    await prisma.subscription.update({
      where: { organizationId: owner.organizationId },
      data: { currentPeriodEnd: new Date(Date.now() - 86_400_000), pendingRecoveryTransactionId: recurringId },
    });
    await seedIntent({ organizationId: other.organizationId, providerTransactionId: foreignId, providerCustomerId: null, providerSubscriptionId: null, status: "completed", plan: "team", interval: "month" });
    await seedIntent({ organizationId: other.organizationId, providerTransactionId: transactionId(), providerCustomerId: null, providerSubscriptionId: claimedProviderSubscriptionId, status: "completed", plan: "team", interval: "month" });
    const original = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) => id === foreignId || id === recurringId || id === pastDueId || id === claimedSubscriptionId ? {
      status: id === foreignId ? "past_due" : "paid", providerCustomerId, providerSubscriptionId: id === claimedSubscriptionId ? claimedProviderSubscriptionId : providerSubscriptionId, items: [], origin: "subscription_recurring", collectionMode: "automatic", billingPeriodEnd: paidPeriodEnd,
    } : null;
    try {
      await expectApiError(
        await request(baseUrl, `POST /api/v1/billing/pay-transactions/${foreignId}`, owner.cookie),
        404,
        "CHECKOUT_NOT_FOUND",
        "No open checkout was found for that transaction.",
      );
      const marker = await prisma.subscription.findUnique({
        where: { organizationId: owner.organizationId },
        select: { pendingRecoveryTransactionId: true },
      });
      expect(marker?.pendingRecoveryTransactionId).toBe(recurringId);
      await expectApiError(await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${foreignId}`, owner.cookie), 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      await expectApiError(await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${missingId}`, owner.cookie), 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      await expectApiError(await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${claimedSubscriptionId}`, owner.cookie), 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      const stale = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${recurringId}`, owner.cookie);
      expect(await stale.json()).toEqual({ kind: "recovery", confirmed: false });
      await prisma.subscription.update({ where: { organizationId: owner.organizationId }, data: { status: "past_due", currentPeriodEnd: paidPeriodEnd } });
      const recovered = await request(baseUrl, `GET /api/v1/billing/checkout-confirmations/${pastDueId}`, owner.cookie);
      expect(await recovered.json()).toEqual({ kind: "recovery", confirmed: true, settled: true });
    } finally { provider.getTransactionDetails = original; provider.paidPeriodEnd = null; }
  });

  it("classifies a past_due renewal while the local subscription is stale active and rejects foreign transactions", async () => {
    const owner = await createOwnerFromNewAddress("stale-recovery");
    const providerSubscriptionId = `sub_${randomUUID().replace(/-/g, "")}`;
    const providerCustomerId = `customer_${randomUUID().replace(/-/g, "")}`;
    const transactionId = () => `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const details = (overrides: Partial<{
      status: string;
      providerCustomerId: string | null;
      providerSubscriptionId: string | null;
      origin: string;
      collectionMode: string;
    }> = {}) => ({
      status: "past_due",
      providerCustomerId,
      providerSubscriptionId,
      items: [],
      origin: "subscription_recurring",
      collectionMode: "automatic",
      ...overrides,
    });
    const recovery = transactionId();
    const paymentMethodChange = transactionId();
    const subscriptionMismatch = transactionId();
    const customerMismatch = transactionId();
    const unrelatedOrigin = transactionId();
    const manualRenewal = transactionId();
    const listedTransactions: Record<string, ReturnType<typeof details>> = {
      [recovery]: details(),
      [paymentMethodChange]: details({ status: "ready", origin: "subscription_payment_method_change" }),
      [recovery + "_null_customer"]: details({ providerCustomerId: null }),
      [subscriptionMismatch]: details({ providerSubscriptionId: "sub_other" }),
      [customerMismatch]: details({ providerCustomerId: "ctm_other" }),
      [unrelatedOrigin]: details({ origin: "subscription_renewal" }),
      [manualRenewal]: details({ collectionMode: "manual" }),
    };
    const originalGetTransactionDetails = provider.getTransactionDetails;
    provider.getTransactionDetails = async (id?: string) =>
      listedTransactions[id ?? ""] ?? null;
    try {
      await seedSubscription(owner.organizationId, {
        plan: "team",
        interval: "month",
        status: "active",
        providerSubscriptionId,
        providerCustomerId,
      });

      for (const accepted of [recovery, paymentMethodChange]) {
        const response = await request(baseUrl, `GET /api/v1/billing/pay-transactions/${accepted}`, owner.cookie);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ kind: "recovery" });
      }
      for (const rejected of [subscriptionMismatch, customerMismatch, unrelatedOrigin, manualRenewal]) {
        const response = await request(baseUrl, `GET /api/v1/billing/pay-transactions/${rejected}`, owner.cookie);
        await expectApiError(response, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      }
      const subscription = await prisma.subscription.findUniqueOrThrow({
        where: { organizationId: owner.organizationId },
      });
      expect(subscription.status).toBe("active");
    } finally {
      provider.getTransactionDetails = originalGetTransactionDetails;
    }
  });

  it("shows and cancels a local checkout when its legacy customer binding is foreign", async () => {
    const owner = await createOwnerFromNewAddress("foreign-reopen");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: null,
      plan: "team",
      interval: "month",
      status: "open",
    });
    const originalGetCheckoutTransaction = provider.getCheckoutTransaction;
    const originalCheckCustomerBound = provider.checkCustomerBound;
    let transactionStatus = "ready";
    const canceledTransactions: string[] = [];
    const bindingChecks: Parameters<BillingProvider["checkCustomerBound"]>[0][] = [];
    provider.getCheckoutTransaction = async (id?: string) =>
      id === transactionId
        ? {
            status: transactionStatus,
            url: `https://example.com/checkout/${transactionId}`,
            providerSubscriptionId: null,
            providerCustomerId: "ctm_foreign",
          }
        : null;
    provider.cancelCheckoutTransaction = async (id?: string) => {
      if (id !== transactionId) {
        return;
      }
      canceledTransactions.push(id);
      transactionStatus = "canceled";
    };
    provider.checkCustomerBound = async (input) => {
      bindingChecks.push(input);
      return {
        status: "foreign",
        providerCustomerId: input.providerCustomerId,
        taggedOrganizationId: "org_foreign",
      };
    };
    try {
      const subscription = await request(baseUrl, SUBSCRIPTION_ROUTE, owner.cookie);
      expect(subscription.status).toBe(200);
      expect(await subscription.json()).toMatchObject({
        openCheckout: true,
        openCheckoutTransactionId: transactionId,
      });
      expect(bindingChecks).toEqual([]);
      expect(provider.customerBindingWrites).toEqual([]);

      const pay = await request(
        baseUrl,
        `GET /api/v1/billing/pay-transactions/${transactionId}`,
        owner.cookie,
      );
      await expectApiError(pay, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      expect(bindingChecks).toEqual([
        {
          organizationId: owner.organizationId,
          providerCustomerId: "ctm_foreign",
          attributableCustomerIds: [],
        },
      ]);
      expect(provider.customerBindingWrites).toEqual([]);

      const cancel = await request(
        baseUrl,
        `${CANCEL_CHECKOUT_ROUTE}?transactionId=${transactionId}`,
        owner.cookie,
      );
      expect(cancel.status).toBe(204);
      expect(canceledTransactions).toEqual([transactionId]);
      expect(provider.customerBindingWrites).toEqual([]);
    } finally {
      provider.getCheckoutTransaction = originalGetCheckoutTransaction;
      provider.checkCustomerBound = originalCheckCustomerBound;
      delete (provider as { cancelCheckoutTransaction?: unknown }).cancelCheckoutTransaction;
    }
  });

  it("shows and cancels a local checkout when its legacy customer is shared with another organization", async () => {
    const owner = await createOwnerFromNewAddress("shared-reopen-owner");
    const other = await createOwnerFromNewAddress("shared-reopen-other");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    const customerId = "ctm_shared";
    await seedSubscription(owner.organizationId, {
      plan: "team",
      interval: "month",
      status: "canceled",
      providerSubscriptionId: "sub_owner_shared",
      providerCustomerId: customerId,
    });
    await seedSubscription(other.organizationId, {
      plan: "team",
      interval: "month",
      status: "canceled",
      providerSubscriptionId: "sub_other_shared",
      providerCustomerId: customerId,
    });
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: null,
      plan: "team",
      interval: "month",
      status: "open",
    });
    const originalGetCheckoutTransaction = provider.getCheckoutTransaction;
    const originalCheckCustomerBound = provider.checkCustomerBound;
    let transactionStatus = "ready";
    const canceledTransactions: string[] = [];
    const bindingChecks: Parameters<BillingProvider["checkCustomerBound"]>[0][] = [];
    provider.getCheckoutTransaction = async (id?: string) =>
      id === transactionId
        ? {
            status: transactionStatus,
            url: `https://example.com/checkout/${transactionId}`,
            providerSubscriptionId: null,
            providerCustomerId: customerId,
          }
        : null;
    provider.cancelCheckoutTransaction = async (id?: string) => {
      if (id !== transactionId) {
        return;
      }
      canceledTransactions.push(id);
      transactionStatus = "canceled";
    };
    provider.checkCustomerBound = async (input) => {
      bindingChecks.push(input);
      return input.attributableCustomerIds.includes(input.providerCustomerId)
        ? {
            status: "bound",
            providerCustomerId: input.providerCustomerId,
            taggedOrganizationId: input.organizationId,
          }
        : {
            status: "ambiguous",
            providerCustomerId: input.providerCustomerId,
            taggedOrganizationId: null,
          };
    };
    try {
      const subscription = await request(baseUrl, SUBSCRIPTION_ROUTE, owner.cookie);
      expect(subscription.status).toBe(200);
      expect(await subscription.json()).toMatchObject({
        openCheckout: true,
        openCheckoutTransactionId: transactionId,
      });
      expect(bindingChecks).toEqual([]);
      expect(provider.customerBindingWrites).toEqual([]);

      const pay = await request(
        baseUrl,
        `GET /api/v1/billing/pay-transactions/${transactionId}`,
        owner.cookie,
      );
      await expectApiError(pay, 404, "CHECKOUT_NOT_FOUND", "No open checkout was found for that transaction.");
      expect(bindingChecks).toEqual([
        {
          organizationId: owner.organizationId,
          providerCustomerId: customerId,
          attributableCustomerIds: [],
        },
      ]);
      expect(provider.customerBindingWrites).toEqual([]);

      const cancel = await request(
        baseUrl,
        `${CANCEL_CHECKOUT_ROUTE}?transactionId=${transactionId}`,
        owner.cookie,
      );
      expect(cancel.status).toBe(204);
      expect(canceledTransactions).toEqual([transactionId]);
      expect(provider.customerBindingWrites).toEqual([]);
    } finally {
      provider.getCheckoutTransaction = originalGetCheckoutTransaction;
      provider.checkCustomerBound = originalCheckCustomerBound;
      delete (provider as { cancelCheckoutTransaction?: unknown }).cancelCheckoutTransaction;
    }
  });

  it("reopens a legacy checkout whose customer is uniquely attributable", async () => {
    const owner = await createOwnerFromNewAddress("legacy-reopen");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await seedSubscription(owner.organizationId, {
      plan: "team",
      interval: "month",
      status: "canceled",
      providerSubscriptionId: "sub_legacy_unique",
      providerCustomerId: "ctm_legacy_unique",
    });
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: null,
      plan: "team",
      interval: "month",
      status: "open",
    });
    await seedCustomerOwnership(owner.organizationId, {
      providerCustomerId: "ctm_legacy_unique",
      source: "operator_review",
    });
    const originalGetCheckoutTransaction = provider.getCheckoutTransaction;
    const originalCheckCustomerBound = provider.checkCustomerBound;
    const bindingChecks: Parameters<BillingProvider["checkCustomerBound"]>[0][] = [];
    provider.getCheckoutTransaction = async (id?: string) =>
      id === transactionId
        ? {
            status: "ready",
            url: `https://example.com/checkout/${transactionId}`,
            providerSubscriptionId: null,
            providerCustomerId: "ctm_legacy_unique",
          }
        : null;
    provider.checkCustomerBound = async (input) => {
      bindingChecks.push(input);
      return {
        status: "bound",
        providerCustomerId: input.providerCustomerId,
        taggedOrganizationId: null,
      };
    };
    try {
      const subscription = await request(baseUrl, SUBSCRIPTION_ROUTE, owner.cookie);
      expect(subscription.status).toBe(200);
      expect(await subscription.json()).toMatchObject({
        openCheckout: true,
        openCheckoutTransactionId: transactionId,
      });
      expect(bindingChecks).toEqual([]);
      expect(provider.customerBindingWrites).toEqual([]);

      const pay = await request(
        baseUrl,
        `GET /api/v1/billing/pay-transactions/${transactionId}?extensions=v2`,
        owner.cookie,
      );
      expect(pay.status).toBe(200);
      expect(await pay.json()).toMatchObject({ kind: "purchase", confirmed: false });
      expect(bindingChecks).toEqual([
        {
          organizationId: owner.organizationId,
          providerCustomerId: "ctm_legacy_unique",
          attributableCustomerIds: ["ctm_legacy_unique"],
        },
      ]);
      expect(provider.customerBindingWrites).toEqual([]);
    } finally {
      provider.getCheckoutTransaction = originalGetCheckoutTransaction;
      provider.checkCustomerBound = originalCheckCustomerBound;
    }
  });

  it("reopens a properly bound checkout", async () => {
    const owner = await createOwnerFromNewAddress("bound-reopen");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_bound",
      plan: "team",
      interval: "month",
      status: "open",
    });
    await seedCustomerOwnership(owner.organizationId, { providerCustomerId: "ctm_bound" });
    const originalGetCheckoutTransaction = provider.getCheckoutTransaction;
    const originalCheckCustomerBound = provider.checkCustomerBound;
    const bindingChecks: Parameters<BillingProvider["checkCustomerBound"]>[0][] = [];
    provider.getCheckoutTransaction = async (id?: string) =>
      id === transactionId
        ? {
            status: "ready",
            url: `https://example.com/checkout/${transactionId}`,
            providerSubscriptionId: null,
            providerCustomerId: "ctm_bound",
          }
        : null;
    provider.checkCustomerBound = async (input) => {
      bindingChecks.push(input);
      return {
        status: "bound",
        providerCustomerId: input.providerCustomerId,
        taggedOrganizationId: input.organizationId,
      };
    };
    try {
      const subscription = await request(baseUrl, SUBSCRIPTION_ROUTE, owner.cookie);
      expect(subscription.status).toBe(200);
      expect(await subscription.json()).toMatchObject({
        openCheckout: true,
        openCheckoutTransactionId: transactionId,
      });
      expect(bindingChecks).toEqual([]);
      expect(provider.customerBindingWrites).toEqual([]);

      const pay = await request(
        baseUrl,
        `GET /api/v1/billing/pay-transactions/${transactionId}?extensions=v2`,
        owner.cookie,
      );
      expect(pay.status).toBe(200);
      expect(await pay.json()).toMatchObject({ kind: "purchase", confirmed: false });
      expect(bindingChecks).toEqual([
        {
          organizationId: owner.organizationId,
          providerCustomerId: "ctm_bound",
          attributableCustomerIds: ["ctm_bound"],
        },
      ]);
      expect(provider.customerBindingWrites).toEqual([]);
    } finally {
      provider.getCheckoutTransaction = originalGetCheckoutTransaction;
      provider.checkCustomerBound = originalCheckCustomerBound;
    }
  });

  it("shows cancellation to an unverified owner, refuses reopen, and cancels the draft", async () => {
    const owner = await createOwnerFromNewAddress("unverified-reopen");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_bound",
      plan: "team",
      interval: "month",
      status: "open",
    });
    await prisma.user.update({
      where: { email: owner.email },
      data: { emailVerified: false },
    });
    const originalGetCheckoutTransaction = provider.getCheckoutTransaction;
    let transactionStatus = "ready";
    const canceledTransactions: string[] = [];
    let transactionLookups = 0;
    provider.getCheckoutTransaction = async (id?: string) => {
      transactionLookups += 1;
      return id === transactionId
        ? {
            status: transactionStatus,
            url: `https://example.com/checkout/${transactionId}`,
            providerSubscriptionId: null,
            providerCustomerId: "ctm_bound",
          }
        : null;
    };
    provider.cancelCheckoutTransaction = async (id?: string) => {
      if (id !== transactionId) {
        return;
      }
      canceledTransactions.push(id);
      transactionStatus = "canceled";
    };
    try {
      const subscription = await request(baseUrl, SUBSCRIPTION_ROUTE, owner.cookie);
      expect(subscription.status).toBe(200);
      expect(await subscription.json()).toMatchObject({
        openCheckout: true,
        openCheckoutTransactionId: transactionId,
      });
      expect(transactionLookups).toBe(0);
      expect(provider.customerBindingChecks).toEqual([]);
      expect(provider.customerBindingWrites).toEqual([]);

      const pay = await request(
        baseUrl,
        `GET /api/v1/billing/pay-transactions/${transactionId}`,
        owner.cookie,
      );
      await expectApiError(
        pay,
        403,
        "EMAIL_VERIFICATION_REQUIRED",
        "Verify your email address before starting checkout.",
      );
      expect(transactionLookups).toBe(0);
      expect(provider.customerBindingChecks).toEqual([]);
      expect(provider.customerBindingWrites).toEqual([]);

      const cancel = await request(
        baseUrl,
        `${CANCEL_CHECKOUT_ROUTE}?transactionId=${transactionId}`,
        owner.cookie,
      );
      expect(cancel.status).toBe(204);
      expect(canceledTransactions).toEqual([transactionId]);
      expect(transactionLookups).toBe(2);
      expect(provider.customerBindingChecks).toEqual([]);
      expect(provider.customerBindingWrites).toEqual([]);
    } finally {
      provider.getCheckoutTransaction = originalGetCheckoutTransaction;
      delete (provider as { cancelCheckoutTransaction?: unknown }).cancelCheckoutTransaction;
    }
  });

  it("answers subscription summary from database state without provider calls", async () => {
    const owner = await createOwnerFromNewAddress("summary-db-only");
    const transactionId = `txn_${randomUUID().replace(/-/g, "").slice(0, 26)}`;
    await seedIntent({
      organizationId: owner.organizationId,
      providerTransactionId: transactionId,
      providerCustomerId: "ctm_summary",
      plan: "team",
      interval: "month",
      status: "open",
    });
    const originalGetCheckoutTransaction = provider.getCheckoutTransaction;
    const originalCheckCustomerBound = provider.checkCustomerBound;
    const originalEnsureCustomerBound = provider.ensureCustomerBound;
    let providerCalls = 0;
    provider.getCheckoutTransaction = async () => {
      providerCalls += 1;
      throw new Error("subscription summary must not call the provider");
    };
    provider.checkCustomerBound = async () => {
      providerCalls += 1;
      throw new Error("subscription summary must not call the provider");
    };
    provider.ensureCustomerBound = async () => {
      providerCalls += 1;
      throw new Error("subscription summary must not call the provider");
    };
    try {
      for (let count = 0; count < 3; count += 1) {
        const subscription = await request(baseUrl, SUBSCRIPTION_ROUTE, owner.cookie);
        expect(subscription.status).toBe(200);
        expect(await subscription.json()).toMatchObject({
          openCheckout: true,
          openCheckoutTransactionId: transactionId,
        });
      }
      expect(providerCalls).toBe(0);
    } finally {
      provider.getCheckoutTransaction = originalGetCheckoutTransaction;
      provider.checkCustomerBound = originalCheckCustomerBound;
      provider.ensureCustomerBound = originalEnsureCustomerBound;
    }
  });

  it("shows the open checkout to owners only, and lets an owner cancel it", async () => {
    const owner = await createOwnerFromNewAddress("cancel-checkout");
    const transactions = fakeTransactions();
    try {
      expect((await request(baseUrl, CHECKOUT_ROUTE, owner.cookie, undefined, teamCheckout)).status).toBe(201);
      expect(await getSubscriptionView(baseUrl, owner.cookie)).toMatchObject({ openCheckout: true });
      await prisma.member.updateMany({ where: { organizationId: owner.organizationId }, data: { role: "member" } });
      expect((await request(baseUrl, SUBSCRIPTION_ROUTE, owner.cookie)).status).toBe(403);
      await prisma.member.updateMany({ where: { organizationId: owner.organizationId }, data: { role: "owner" } });

      expect((await request(baseUrl, CANCEL_CHECKOUT_ROUTE, owner.cookie)).status).toBe(204);
      expect(await getSubscriptionView(baseUrl, owner.cookie)).not.toHaveProperty("openCheckout");
      expect(transactions.canceled).toHaveLength(1);

      // Paid and settled by the webhook: nothing is open, and the answer is not success.
      await prisma.billingCheckoutIntent.updateMany({
        where: { organizationId: owner.organizationId },
        data: { status: "completed" },
      });
      await seedSubscription(owner.organizationId, { plan: "team", interval: "month" });
      await expectApiError(
        await request(baseUrl, CANCEL_CHECKOUT_ROUTE, owner.cookie),
        409,
        "SUBSCRIPTION_EXISTS",
        "The organization already has an active subscription.",
      );
    } finally {
      transactions.restore();
    }
  });
});

describe("billing HTTP pending plan changes", () => {
  const start = clock.current;
  const hoursAgo = new Date(start.getTime() - 60 * 60 * 1000);
  const originalChangePlan = provider.changePlan;
  const originalGetSubscription = provider.getSubscription;

  beforeEach(async () => {
    provider.reset();
    // These tests share one organization, so start each with a full rate budget.
    Object.assign(app.get(BillingController), { limits: new BillingRateLimiter() });
    const { organizationId } = sharedOwner;
    await prisma.subscription.deleteMany({ where: { organizationId } });
    await prisma.billingCheckoutIntent.deleteMany({ where: { organizationId } });
    await prisma.member.deleteMany({ where: { organizationId, role: "member" } });
  });

  afterEach(() => {
    clock.current = start;
    provider.changePlan = originalChangePlan;
    provider.getSubscription = originalGetSubscription;
    vi.restoreAllMocks();
  });

  function advance(minutes: number): void {
    clock.current = new Date(clock.current.getTime() + minutes * 60_000);
  }

  function failChangeWith(status?: number): void {
    provider.changePlan = async (input, options) => {
      await options.onDispatch();
      provider.changePlanRequests.push(input);
      throw Object.assign(new Error("provider failed"), { status });
    };
  }

  // An organization on the requested monthly plan, plus what the provider currently says about it.
  async function setup(extraSeats: number, plan: "team" | "standard" = "team") {
    const owner = sharedOwner;
    const providerSubscriptionId = `sub_${randomUUID()}`;
    await seedSubscription(owner.organizationId, {
      plan,
      interval: "month",
      extraSeats,
      providerSubscriptionId,
      providerUpdatedAt: hoursAgo,
    });
    const live: SubscriptionSnapshot = {
      providerSubscriptionId,
      providerCustomerId: "customer_pending",
      organizationId: owner.organizationId,
      plan,
      interval: "month",
      status: "active",
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
      extraSeats,
      occurredAt: hoursAgo,
    };
    const reads = { fail: false };
    provider.getSubscription = async (id?: string) => {
      if (reads.fail) throw new Error("provider unreadable");
      return id === providerSubscriptionId ? { ...live } : null;
    };
    const change = async (
      extra: number,
      interval: "month" | "year" = "month",
      requestedPlan: "team" | "standard" = "team",
    ) => {
      const response = await request(
        baseUrl,
        CHANGE_SUBSCRIPTION_ROUTE,
        owner.cookie,
        undefined,
        JSON.stringify({ plan: requestedPlan, interval, extraSeats: extra }),
      );
      return response.status;
    };
    const seatLimit = async () => {
      const response = await request(baseUrl, "GET /api/v1/entitlements", owner.cookie);
      return ((await response.json()) as { limits: { members: number } }).limits.members;
    };
    const row = () => prisma.subscription.findUniqueOrThrow({ where: { organizationId: owner.organizationId } });
    const webhook = (snapshot: SubscriptionSnapshot) =>
      app.get(BillingService).recordAndApply(
        "paddle",
        { eventId: `evt_${randomUUID()}`, type: "subscription.updated", payload: {} },
        { kind: "subscription", eventId: "evt", type: "subscription.updated", snapshot },
      );
    const reconcile = () => app.get(BillingReconciliation).reconcileAll();
    return { ...owner, live, reads, change, seatLimit, row, webhook, reconcile };
  }

  const seats = (extra: number) => seatCount("team", extra);

  it("clears an applied upgrade marker from a same-revision read and does not repeat its PATCH", async () => {
    const org = await setup(0, "standard");
    provider.changePlan = async (
      input: ChangePlanInput,
      options?: { onDispatch?: () => Promise<void> },
    ) => {
      advance(5);
      await options?.onDispatch?.();
      provider.changePlanRequests.push(input);
      Object.assign(org.live, {
        plan: "team",
        interval: "month",
        extraSeats: 2,
        occurredAt: clock.current,
      });
      throw new Error("provider timed out");
    };
    expect(await org.change(2, "month", "team")).toBe(502);
    const marker = await org.row();
    expect(marker).toMatchObject({
      pendingSeatLimit: 1,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 2,
      pendingSettledAt: null,
    });
    expect(await org.seatLimit()).toBe(1);

    provider.changePlan = originalChangePlan;
    expect(await org.webhook({ ...org.live })).toBe("applied");
    expect(await org.row()).toMatchObject({
      plan: "team",
      extraSeats: 2,
      pendingOperationId: marker.pendingOperationId,
      pendingSeatLimit: 1,
      pendingSeatLimitAt: marker.pendingSeatLimitAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 2,
      pendingSettledAt: null,
    });
    expect(await org.seatLimit()).toBe(1);

    const blockedInvite = await request(
      baseUrl,
      "POST /api/v1/organization/invitations",
      org.cookie,
      undefined,
      JSON.stringify({ email: `invite-${randomUUID()}@example.com` }),
    );
    expect(blockedInvite.status).toBe(403);
    expect((await blockedInvite.json() as { error?: { code?: string } }).error?.code).toBe(
      "LIMIT_REACHED",
    );

    // A matching read releases an unacknowledged change only once its dispatch deadline has passed.
    advance(16);
    await org.reconcile();
    expect(await org.row()).toMatchObject({
      plan: "team",
      extraSeats: 2,
      pendingOperationId: null,
      pendingDispatchDeadlineAt: null,
      pendingSettledAt: null,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
    expect(await org.seatLimit()).toBe(seats(2));

    const invite = await request(
      baseUrl,
      "POST /api/v1/organization/invitations",
      org.cookie,
      undefined,
      JSON.stringify({ email: `invite-${randomUUID()}@example.com` }),
    );
    expect(invite.status).toBe(201);

    advance(15);
    expect(await org.change(2, "month", "team")).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([2]);

    expect(await org.change(3, "month", "team")).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([2, 3]);
  });

  it("keeps an ambiguous reservation after the deadline, refuses identical retries, and blocks different changes", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    const earlier = await org.row();
    expect(earlier.pendingDispatchMayHaveSent).toBe(true);
    expect(await org.seatLimit()).toBe(seats(0));

    provider.changePlan = originalChangePlan;
    advance(16);
    expect(await org.change(3)).toBe(409);
    expect(await org.change(0)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
    expect(await org.row()).toMatchObject({
      pendingOperationId: earlier.pendingOperationId,
      pendingDispatchDeadlineAt: earlier.pendingDispatchDeadlineAt,
      pendingDispatchMayHaveSent: true,
      pendingSettledAt: null,
      pendingExtraSeats: 0,
      pendingSeatLimit: seats(0),
      pendingSeatLimitAt: earlier.pendingSeatLimitAt,
    });
    advance(2);
    expect(await org.change(3)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
  });

  it("refuses a retry after a timed-out dispatch and keeps a different change blocked until the earlier PATCH is resolved", async () => {
    const org = await setup(5);
    provider.changePlan = async (
      input: ChangePlanInput,
      options?: { onDispatch?: () => Promise<void> },
    ) => {
      advance(5);
      await options?.onDispatch?.();
      provider.changePlanRequests.push(input);
      throw new Error("provider timed out");
    };
    expect(await org.change(0)).toBe(502);
    const first = await org.row();
    expect(first.pendingDispatchMayHaveSent).toBe(true);
    expect(first.pendingSettledAt).toBeNull();
    expect(await org.seatLimit()).toBe(seats(0));

    // An unchanged provider snapshot does not prove the timed-out PATCH will not land: the
    // identical retry B is refused and no second PATCH is sent.
    provider.changePlan = originalChangePlan;
    advance(16);
    expect(await org.change(0)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);

    // Different change C stays blocked while the earlier PATCH may still land.
    expect(await org.change(3)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
    expect(await org.row()).toMatchObject({
      pendingOperationId: first.pendingOperationId,
      pendingExtraSeats: 0,
      pendingSeatLimit: seats(0),
      pendingDispatchMayHaveSent: true,
      pendingSettledAt: null,
    });

    // A lands: a fresh read confirms its terms and clears the reservation.
    Object.assign(org.live, { extraSeats: 0, occurredAt: clock.current });
    await org.reconcile();
    expect(await org.row()).toMatchObject({
      extraSeats: 0,
      pendingOperationId: null,
      pendingDispatchMayHaveSent: false,
      pendingSettledAt: null,
      pendingPlan: null,
    });
    expect(await org.seatLimit()).toBe(seats(0));

    // C can now run because retry B was never admitted to overwrite it later.
    expect(await org.change(3)).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0, 3]);
  });

  it("keeps the reservation when reconciliation sees unchanged terms", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);

    await org.reconcile();
    expect(await org.seatLimit()).toBe(seats(0));
    advance(16);
    await org.reconcile();
    expect(await org.seatLimit()).toBe(seats(0));
    expect(await org.row()).toMatchObject({
      pendingSeatLimit: seats(0),
      pendingPlan: "team",
    });
  });

  it("keeps the marker while the provider cannot be read, however old it is", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);

    provider.changePlan = originalChangePlan;
    org.reads.fail = true;
    advance(7 * 24 * 60);
    await org.reconcile();
    expect(await org.change(3)).toBe(409);
    expect(await org.seatLimit()).toBe(seats(0));
    expect((await org.row()).pendingExtraSeats).toBe(0);

    org.reads.fail = false;
    expect(await org.change(3)).toBe(409);
    expect(await org.change(0)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
    expect(await org.row()).toMatchObject({
      pendingExtraSeats: 0,
      pendingSeatLimit: seats(0),
      pendingDispatchMayHaveSent: true,
      pendingSettledAt: null,
    });
  });

  it("clears the marker when the provider's revision time is behind our clock", async () => {
    const org = await setup(0);
    expect(await org.change(5)).toBe(202);
    Object.assign(org.live, { extraSeats: 5, occurredAt: new Date(start.getTime() - 2000) });
    expect(await org.webhook({ ...org.live })).toBe("applied");
    expect(await org.row()).toMatchObject({ extraSeats: 5, pendingSeatLimit: null });
    expect(await org.seatLimit()).toBe(seats(5));
  });

  it("settles from a fresh read when the provider never bumps its revision time", async () => {
    const org = await setup(0);
    expect(await org.change(5)).toBe(202);
    org.live.extraSeats = 5;
    expect(await org.change(7)).toBe(202);
    expect(await org.row()).toMatchObject({ extraSeats: 5, pendingExtraSeats: 7, pendingSeatLimit: seats(5) });
  });

  it("does nothing for a request that matches the current terms, including the interval", async () => {
    const org = await setup(2);
    expect(await org.change(2)).toBe(202);
    expect(provider.changePlanRequests).toEqual([]);
    expect((await org.row()).pendingSeatLimit).toBeNull();

    expect(await org.change(2, "year")).toBe(202);
    expect(provider.changePlanRequests).toHaveLength(1);
    expect((await org.row()).pendingInterval).toBe("year");
  });

  it.each([400, 409, 429])("refuses an identical retry after the deadline when the provider would answer %i without releasing the earlier reservation", async (status) => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    const earlier = await org.row();
    expect(earlier.pendingDispatchMayHaveSent).toBe(true);
    advance(16);
    failChangeWith(status);
    expect(await org.change(0)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
    expect(await org.row()).toMatchObject({
      pendingOperationId: earlier.pendingOperationId,
      pendingDispatchDeadlineAt: earlier.pendingDispatchDeadlineAt,
      pendingDispatchMayHaveSent: true,
      pendingSettledAt: null,
      pendingSeatLimit: seats(0),
      pendingSeatLimitAt: earlier.pendingSeatLimitAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    expect(await org.seatLimit()).toBe(seats(0));
    expect(await org.change(3)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
  });

  it("retires an undispatched reservation when an identical retry is rejected, fencing its worker and freeing seats", async () => {
    const org = await setup(5);
    const abandonedAt = clock.current;
    const abandonedOperationId = randomUUID();
    const abandonedMarker = {
      pendingOperationId: abandonedOperationId,
      pendingDispatchDeadlineAt: null,
      pendingDispatchMayHaveSent: false,
      pendingSettledAt: null,
      pendingSeatLimit: seats(0),
      pendingSeatLimitAt: abandonedAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    };
    await prisma.subscription.update({
      where: { organizationId: org.organizationId },
      data: abandonedMarker,
    });
    expect(await org.seatLimit()).toBe(seats(0));

    advance(16);
    provider.changePlan = async (
      input: ChangePlanInput,
      options?: { onDispatch?: () => Promise<void> },
    ) => {
      await options?.onDispatch?.();
      provider.changePlanRequests.push(input);
      throw Object.assign(new Error("provider rejected"), { status: 400 });
    };
    expect(await org.change(0)).toBe(502);
    expect(await org.row()).toMatchObject({
      pendingOperationId: null,
      pendingDispatchDeadlineAt: null,
      pendingDispatchMayHaveSent: false,
      pendingSettledAt: null,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
    expect(await org.seatLimit()).toBe(seats(5));

    const controller = app.get(BillingController) as unknown as {
      dispatchPlanChange(
        billingProvider: BillingProvider,
        organizationId: string,
        pending: {
          providerSubscriptionId: string;
          marker: typeof abandonedMarker;
        },
        change: { plan: "team"; interval: "month"; extraSeats: number },
      ): Promise<void>;
    };
    await expect(controller.dispatchPlanChange(
      provider,
      org.organizationId,
      { providerSubscriptionId: org.live.providerSubscriptionId, marker: abandonedMarker },
      { plan: "team", interval: "month", extraSeats: 0 },
    )).rejects.toMatchObject({
      status: 409,
      code: "PLAN_CHANGE_IN_PROGRESS",
    });
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);

    provider.changePlan = originalChangePlan;
    expect(await org.change(3)).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0, 3]);
    expect(await org.row()).toMatchObject({
      pendingExtraSeats: 3,
      pendingSeatLimit: seats(3),
    });
  });

  it("keeps the earlier ambiguous reservation after an identical retry is refused, until a fresh read confirms the terms", async () => {
    const org = await setup(5);
    provider.changePlan = async (
      input: ChangePlanInput,
      options?: { onDispatch?: () => Promise<void> },
    ) => {
      advance(5);
      await options?.onDispatch?.();
      provider.changePlanRequests.push(input);
      throw new Error("provider timed out");
    };
    expect(await org.change(0)).toBe(502);
    const earlier = await org.row();
    expect(earlier).toMatchObject({
      pendingDispatchDeadlineAt: new Date(start.getTime() + 20 * 60_000),
      pendingDispatchMayHaveSent: true,
      pendingSettledAt: null,
      pendingSeatLimit: seats(0),
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });

    // The provider still shows the old plan, so the timed-out downgrade remains unresolved.
    expect(await getSubscriptionView(baseUrl, org.cookie)).toMatchObject({
      subscription: {
        plan: "team",
        interval: "month",
        extraSeats: 5,
      },
    });
    expect(await org.seatLimit()).toBe(seats(0));

    advance(16);
    provider.changePlan = async (
      input: ChangePlanInput,
      options?: { onDispatch?: () => Promise<void> },
    ) => {
      await options?.onDispatch?.();
      provider.changePlanRequests.push(input);
      throw Object.assign(new Error("provider rejected"), { status: 429 });
    };
    expect(await org.change(0)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
    expect(await org.row()).toMatchObject({
      pendingOperationId: earlier.pendingOperationId,
      pendingDispatchDeadlineAt: earlier.pendingDispatchDeadlineAt,
      pendingDispatchMayHaveSent: true,
      pendingSettledAt: null,
      pendingSeatLimit: seats(0),
      pendingSeatLimitAt: earlier.pendingSeatLimitAt,
      pendingPlan: "team",
      pendingInterval: "month",
      pendingExtraSeats: 0,
    });
    expect(await org.seatLimit()).toBe(seats(0));
    expect(await org.change(3)).toBe(409);

    Object.assign(org.live, { extraSeats: 0, occurredAt: clock.current });
    await org.reconcile();
    expect(await org.row()).toMatchObject({
      pendingOperationId: null,
      pendingDispatchDeadlineAt: null,
      pendingDispatchMayHaveSent: false,
      pendingSettledAt: null,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
    expect(await org.seatLimit()).toBe(seats(0));
  });

  it.each([408, 500])("keeps the marker on a %i", async (status) => {
    const org = await setup(5);
    failChangeWith(status);
    expect(await org.change(0)).toBe(502);
    expect((await org.row()).pendingSeatLimit).toBe(seats(0));
  });

  it("does not let stale or out-of-order webhooks clear a pending change", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);

    // Older than the stored row, even though it shows the requested terms.
    expect(await org.webhook({ ...org.live, extraSeats: 0, occurredAt: new Date(hoursAgo.getTime() - 1000) })).toBe("stale");
    expect((await org.row()).pendingSeatLimit).toBe(seats(0));
    // Newer and long after the window, but not the requested terms: a webhook may be late.
    advance(60);
    expect(await org.webhook({ ...org.live, occurredAt: clock.current })).toBe("applied");
    expect((await org.row()).pendingSeatLimit).toBe(seats(0));
  });

  it("keeps an ambiguous marker until a fresh read observes the requested terms", async () => {
    const org = await setup(5);
    provider.changePlan = async (
      input: ChangePlanInput,
      options?: { onDispatch?: () => Promise<void> },
    ) => {
      advance(5);
      await options?.onDispatch?.();
      provider.changePlanRequests.push(input);
      throw new Error("provider timed out");
    };
    expect(await org.change(0)).toBe(502);
    const dispatchDeadlineAt = new Date(start.getTime() + 20 * 60_000);
    expect(await org.row()).toMatchObject({
      pendingSeatLimit: seats(0),
      pendingDispatchDeadlineAt: dispatchDeadlineAt,
      pendingSettledAt: null,
    });

    advance(11);
    provider.changePlan = originalChangePlan;
    expect(await org.change(3)).toBe(409);
    expect((await org.row()).pendingSeatLimit).toBe(seats(0));
    expect(await org.webhook({
      ...org.live,
      plan: "standard",
      interval: "month",
      extraSeats: 0,
      occurredAt: clock.current,
    })).toBe("applied");
    expect((await org.row()).pendingSeatLimit).toBe(seats(0));

    advance(5);
    Object.assign(org.live, { extraSeats: 0, occurredAt: clock.current });
    await org.reconcile();
    expect(await org.row()).toMatchObject({
      pendingSeatLimit: null,
      pendingDispatchDeadlineAt: null,
    });
  });

  it("holds the lower seat count until a fresh read observes the timed-out downgrade", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    advance(10);
    await org.reconcile();
    expect(await org.seatLimit()).toBe(seats(0));
    expect((await org.row()).pendingSeatLimit).toBe(seats(0));

    advance(6);
    Object.assign(org.live, { extraSeats: 0, occurredAt: clock.current });
    await org.reconcile();
    expect(await org.seatLimit()).toBe(seats(0));
    expect(await org.row()).toMatchObject({
      extraSeats: 0,
      pendingSeatLimit: null,
      pendingPlan: null,
    });

    advance(6);
    await org.reconcile();
    expect(await org.row()).toMatchObject({ extraSeats: 0, pendingSeatLimit: null });
    expect(await org.seatLimit()).toBe(seats(0));
  });

  it("alerts when a change lands after it was given up on and leaves too few seats", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    advance(16);
    await org.reconcile();
    for (let index = 0; index < seats(0); index += 1) {
      await addMember(org.organizationId);
    }
    const send = vi.spyOn(app.get(BillingAlerts), "send");

    await org.webhook({ ...org.live, extraSeats: 0, occurredAt: clock.current });

    expect(send).toHaveBeenCalledWith("subscription.seats_exceeded", org.organizationId, {
      organizationId: org.organizationId,
    });
  });

  it("sends only one of two concurrent changes", async () => {
    const org = await setup(0);
    const statuses = await Promise.all([org.change(3), org.change(5)]);
    expect([...statuses].sort()).toEqual([202, 409]);
    expect(provider.changePlanRequests).toHaveLength(1);
    expect((await org.row()).pendingExtraSeats).toBe(statuses[0] === 202 ? 3 : 5);
  });

  it("applies a timed-out downgrade that landed without a new revision time", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    org.live.extraSeats = 0;
    advance(16);
    await org.reconcile();
    expect(await org.row()).toMatchObject({ extraSeats: 0, pendingSeatLimit: null });
    expect(await org.seatLimit()).toBe(seats(0));
  });

  it("keeps an ambiguous reservation when the provider shows unexpected terms at the same revision", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    org.live.extraSeats = 2;
    advance(14);
    await org.reconcile();
    expect(await org.row()).toMatchObject({
      extraSeats: 5,
      pendingSeatLimit: seats(0),
      pendingPlan: "team",
    });

    advance(2);
    await org.reconcile();
    expect(await org.row()).toMatchObject({
      extraSeats: 5,
      pendingSeatLimit: seats(0),
      pendingPlan: "team",
    });
  });

  it("keeps an ambiguous reservation when the provider shows a status-only difference at the same revision", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    org.live.status = "past_due";
    advance(16);
    await org.reconcile();
    expect(await org.row()).toMatchObject({
      status: "active",
      extraSeats: 5,
      pendingSeatLimit: seats(0),
      pendingPlan: "team",
    });
  });

  it("refuses an identical retry when a change sent despite a matching row times out, until a fresh read confirms the terms", async () => {
    const org = await setup(5);
    org.live.extraSeats = 0;
    failChangeWith();
    expect(await org.change(5)).toBe(502);
    const earlier = await org.row();
    expect(earlier.pendingDispatchMayHaveSent).toBe(true);
    provider.changePlan = originalChangePlan;
    advance(16);
    expect(await org.change(3)).toBe(409);
    expect(await org.change(5)).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([5]);
    expect(await org.row()).toMatchObject({
      pendingOperationId: earlier.pendingOperationId,
      pendingExtraSeats: 5,
      pendingSeatLimit: seats(0),
      pendingDispatchMayHaveSent: true,
      pendingSettledAt: null,
    });

    Object.assign(org.live, { extraSeats: 5, occurredAt: clock.current });
    await org.reconcile();
    expect(await org.row()).toMatchObject({
      extraSeats: 5,
      pendingOperationId: null,
      pendingExtraSeats: null,
      pendingSeatLimit: null,
      pendingDispatchMayHaveSent: false,
      pendingSettledAt: null,
    });
    expect(await org.seatLimit()).toBe(seats(5));
  });

  it("clears a marker on a canceled row without reviving it from a live read", async () => {
    const org = await setup(0);
    await prisma.subscription.update({
      where: { organizationId: org.organizationId },
      data: {
        status: "canceled",
        pendingSeatLimit: seats(0),
        pendingSeatLimitAt: clock.current,
        pendingPlan: "team",
        pendingInterval: "month",
        pendingExtraSeats: 0,
      },
    });
    advance(16);
    await org.reconcile();
    expect(await org.row()).toMatchObject({ status: "canceled", pendingSeatLimit: null, pendingPlan: null });
  });

  it("does not undo another owner's change that landed while an unchanged request was being confirmed", async () => {
    const org = await setup(0);
    const read = provider.getSubscription;
    let release: (() => void) | undefined;
    provider.getSubscription = async (id?: string) => {
      // Hold the first read, and answer it with what the provider says once released.
      if (release === undefined) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return read(id);
    };
    const unchanged = org.change(0);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(await org.change(3)).toBe(202);
    Object.assign(org.live, { extraSeats: 3, occurredAt: clock.current });
    expect(await org.webhook({ ...org.live })).toBe("applied");
    release?.();

    expect(await unchanged).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([3]);
    expect((await org.row()).pendingSeatLimit).toBeNull();
    expect(await org.change(0)).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([3, 0]);
  });

  it("does not let a reconciliation read that started before a change drop its marker", async () => {
    const org = await setup(5);
    // Recorded before its dispatch attempt, so no PATCH has been sent and an overdue identical
    // retry may dispatch while reconciliation is already reading the earlier marker.
    await prisma.subscription.update({
      where: { organizationId: org.organizationId },
      data: {
        pendingOperationId: randomUUID(),
        pendingDispatchDeadlineAt: null,
        pendingDispatchMayHaveSent: false,
        pendingSettledAt: null,
        pendingSeatLimit: seats(0),
        pendingSeatLimitAt: clock.current,
        pendingPlan: "team",
        pendingInterval: "month",
        pendingExtraSeats: 0,
      },
    });
    advance(16);
    const read = provider.getSubscription;
    let release: (() => void) | undefined;
    provider.getSubscription = async (id?: string) => {
      const snapshot = await read(id);
      if (id === org.live.providerSubscriptionId && release === undefined) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return snapshot;
    };
    const reconciling = org.reconcile();
    await vi.waitFor(() => expect(release).toBeDefined());
    provider.changePlan = originalChangePlan;
    expect(await org.change(0)).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
    advance(60);
    release?.();
    await reconciling;
    expect(await org.row()).toMatchObject({
      pendingOperationId: expect.any(String),
      pendingDispatchDeadlineAt: new Date(start.getTime() + 31 * 60_000),
      pendingDispatchMayHaveSent: true,
      pendingExtraSeats: 0,
      pendingSeatLimit: seats(0),
      pendingSettledAt: new Date(start.getTime() + 16 * 60_000),
    });
  });

  it("refuses to change a canceled subscription, whether or not the terms differ", async () => {
    const org = await setup(2);
    await prisma.subscription.update({ where: { organizationId: org.organizationId }, data: { status: "canceled" } });
    expect(await org.change(2)).toBe(404);
    expect(await org.change(4)).toBe(404);
    expect(provider.changePlanRequests).toEqual([]);
    expect((await org.row()).pendingSeatLimit).toBeNull();
  });

  it("clears an unsettled marker when the fresh read finds the subscription canceled", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    const pendingBeforeCancel = await org.row();
    expect(pendingBeforeCancel).toMatchObject({
      pendingSeatLimit: seats(0),
      pendingDispatchDeadlineAt: expect.any(Date),
      pendingSettledAt: null,
    });

    provider.changePlanRequests.length = 0;
    Object.assign(org.live, { status: "canceled", occurredAt: clock.current });
    expect(await org.change(3)).toBe(404);
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject({
      status: "canceled",
      pendingOperationId: null,
      pendingDispatchDeadlineAt: null,
      pendingSettledAt: null,
      pendingSeatLimit: null,
      pendingSeatLimitAt: null,
      pendingPlan: null,
      pendingInterval: null,
      pendingExtraSeats: null,
    });
    expect(await org.change(3)).toBe(404);
    expect(provider.changePlanRequests).toEqual([]);
  });

  it("does not carry a leftover marker over to a replacement subscription", async () => {
    const org = await setup(0);
    await prisma.subscription.update({
      where: { organizationId: org.organizationId },
      data: {
        status: "canceled",
        pendingSeatLimit: seats(0),
        pendingSeatLimitAt: clock.current,
        pendingPlan: "team",
        pendingInterval: "month",
        pendingExtraSeats: 1,
      },
    });
    await app.get(BillingService).applySnapshot("paddle", {
      ...org.live,
      providerSubscriptionId: `sub_${randomUUID()}`,
      extraSeats: 5,
      occurredAt: clock.current,
    });
    expect(await org.row()).toMatchObject({ extraSeats: 5, pendingSeatLimit: null, pendingPlan: null });
    expect(await org.seatLimit()).toBe(seats(5));
  });

  it("asks for a resubmit when the fresh read shows the stored row was behind", async () => {
    const org = await setup(5);
    Object.assign(org.live, { extraSeats: 0, occurredAt: clock.current });
    expect(await org.change(5)).toBe(409);
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject({ extraSeats: 0, pendingSeatLimit: null });

    expect(await org.change(5)).toBe(202);
    expect(provider.changePlanRequests).toHaveLength(1);
    expect(await org.row()).toMatchObject({ extraSeats: 0, pendingExtraSeats: 5, pendingSeatLimit: seats(0) });
  });

  it("sends it with the provider's lower seat count when the revision did not move", async () => {
    const org = await setup(5);
    org.live.extraSeats = 0;
    expect(await org.change(5)).toBe(202);
    expect(provider.changePlanRequests).toHaveLength(1);
    expect(await org.row()).toMatchObject({ pendingExtraSeats: 5, pendingSeatLimit: seats(0) });
  });

  it("returns the provider error when an unchanged request cannot be confirmed", async () => {
    const org = await setup(2);
    org.reads.fail = true;
    expect(await org.change(2)).toBe(502);
    expect(provider.changePlanRequests).toEqual([]);
    expect((await org.row()).pendingSeatLimit).toBeNull();
  });

  it("keeps an ambiguous reservation until a definitive rejection releases it", async () => {
    const org = await setup(5);
    let rejectFirst!: (error: unknown) => void;
    provider.changePlan = async (_input, options) => {
      await options.onDispatch();
      await new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
    };
    const first = org.change(0);
    await vi.waitFor(() => expect(rejectFirst).toBeDefined());
    provider.changePlan = originalChangePlan;
    advance(16);
    expect(await org.change(3)).toBe(409);
    expect(provider.changePlanRequests).toEqual([]);

    rejectFirst(Object.assign(new Error("rejected"), { status: 400 }));
    expect(await first).toBe(502);
    expect(await org.row()).toMatchObject({ pendingSeatLimit: null, pendingPlan: null });
    expect(await org.change(3)).toBe(202);
    expect(await org.row()).toMatchObject({ pendingExtraSeats: 3, pendingSeatLimit: seats(3) });
  });

  const invite = async (cookie: string) => (await request(
    baseUrl,
    "POST /api/v1/organization/invitations",
    cookie,
    undefined,
    JSON.stringify({ email: `invite-${randomUUID()}@example.com` }),
  )).status;

  const noMarker = {
    pendingOperationId: null,
    pendingDispatchDeadlineAt: null,
    pendingDispatchMayHaveSent: false,
    pendingSeatLimit: null,
    pendingPlan: null,
  };

  // Stops a real request after it reserved and before its adapter records the dispatch.
  function pauseBeforeDispatch() {
    const paused: { resume?: () => void } = {};
    provider.changePlan = async (input, options) => {
      await new Promise<void>((resolve) => {
        paused.resume = resolve;
      });
      await options.onDispatch();
      provider.changePlanRequests.push(input);
    };
    return paused;
  }

  it("admits a different change after a worker stopped before recording its dispatch, and fences it", async () => {
    const org = await setup(5);
    const paused = pauseBeforeDispatch();
    const first = org.change(0);
    await vi.waitFor(() => expect(paused.resume).toBeDefined());
    expect(await org.row()).toMatchObject({
      pendingDispatchMayHaveSent: false,
      pendingDispatchDeadlineAt: null,
      pendingSeatLimit: seats(0),
    });
    provider.changePlan = originalChangePlan;
    // Not old enough to retire yet.
    expect(await org.change(3)).toBe(409);

    advance(16);
    expect(await org.change(3)).toBe(202);
    expect(await org.seatLimit()).toBe(seats(3));
    paused.resume?.();
    expect(await first).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([3]);
    expect(await org.row()).toMatchObject({ pendingExtraSeats: 3, pendingSeatLimit: seats(3) });
  });

  it("restores invite capacity from reconciliation when a dispatch was never recorded", async () => {
    const org = await setup(5);
    // Invitations left by earlier tests in this organization would count as seats in use.
    await prisma.invitation.deleteMany({ where: { organizationId: org.organizationId } });
    for (let index = 1; index < seats(0); index += 1) {
      await addMember(org.organizationId);
    }
    const paused = pauseBeforeDispatch();
    const first = org.change(0);
    await vi.waitFor(() => expect(paused.resume).toBeDefined());
    expect(await invite(org.cookie)).toBe(403);

    advance(16);
    await org.reconcile();
    expect(await org.row()).toMatchObject(noMarker);
    expect(await org.seatLimit()).toBe(seats(5));
    expect(await invite(org.cookie)).toBe(201);
    paused.resume?.();
    expect(await first).toBe(409);
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject(noMarker);
  });

  it("releases the reservation when recording the dispatch rolls back", async () => {
    const org = await setup(5);
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION refuse_dispatch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'dispatch refused'; END $$`);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER refuse_dispatch BEFORE UPDATE ON subscription FOR EACH ROW
      WHEN (NEW.pending_dispatch_may_have_sent) EXECUTE FUNCTION refuse_dispatch()`);
    try {
      expect(await org.change(0)).toBe(502);
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER refuse_dispatch ON subscription");
      await prisma.$executeRawUnsafe("DROP FUNCTION refuse_dispatch()");
    }
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject(noMarker);
    expect(await org.seatLimit()).toBe(seats(5));
    expect(await org.change(3)).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([3]);
  });

  it("releases the reservation when the provider fails without asking to record a dispatch", async () => {
    const org = await setup(5);
    provider.changePlan = async () => {
      throw new Error("failed while preparing");
    };
    expect(await org.change(0)).toBe(502);
    expect(await org.row()).toMatchObject(noMarker);
  });

  async function seedMarker(
    organizationId: string,
    marker: { pendingOperationId: string | null; pendingDispatchMayHaveSent: boolean },
  ) {
    await prisma.subscription.update({
      where: { organizationId },
      data: {
        ...marker,
        pendingSeatLimit: seats(0),
        pendingSeatLimitAt: clock.current,
        pendingPlan: "team",
        pendingInterval: "month",
        pendingExtraSeats: 0,
      },
    });
  }

  it("recovers a marker recorded as possibly sent before any deadline was written", async () => {
    const org = await setup(5);
    await seedMarker(org.organizationId, { pendingOperationId: randomUUID(), pendingDispatchMayHaveSent: true });
    advance(16);
    expect(await org.change(3)).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([3]);
  });

  it("keeps a marker without an operation id, which an earlier release wrote without recording its send", async () => {
    const org = await setup(5);
    await seedMarker(org.organizationId, { pendingOperationId: null, pendingDispatchMayHaveSent: false });
    advance(16);
    expect(await org.change(3)).toBe(409);
    await org.reconcile();
    expect(await org.change(0)).toBe(409);
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject({ pendingSeatLimit: seats(0), pendingExtraSeats: 0 });
  });

  it.each([
    ["the same", 0],
    ["a newer", 1],
  ])("sends nothing when a stale row's provider already has the requested terms at %s revision", async (_label, newer) => {
    const org = await setup(5);
    Object.assign(org.live, { extraSeats: 0, occurredAt: new Date(hoursAgo.getTime() + newer * 1000) });
    expect(await org.change(0)).toBe(202);
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject({ ...noMarker, extraSeats: 0 });
    expect(await org.seatLimit()).toBe(seats(0));
  });

  it("strands nothing when the provider cannot be read before a change", async () => {
    const org = await setup(5);
    org.reads.fail = true;
    expect(await org.change(0)).toBe(502);
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject(noMarker);
  });

  it("does not send over another owner's change that landed while the provider was being read", async () => {
    const org = await setup(0);
    const read = provider.getSubscription;
    let release: (() => void) | undefined;
    provider.getSubscription = async (id?: string) => {
      if (release === undefined) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return read(id);
    };
    const first = org.change(7);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(await org.change(3)).toBe(202);
    Object.assign(org.live, { extraSeats: 3, occurredAt: clock.current });
    expect(await org.webhook({ ...org.live })).toBe("applied");
    release?.();
    expect(await first).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([3]);
    expect(await org.row()).toMatchObject(noMarker);
  });

  it("holds a delayed PATCH's marker through a matching refresh until its outcome is known", async () => {
    const org = await setup(5);
    let land: (() => void) | undefined;
    provider.changePlan = async (input, options) => {
      await options.onDispatch();
      await new Promise<void>((resolve) => {
        land = resolve;
      });
      provider.changePlanRequests.push(input);
      Object.assign(org.live, { extraSeats: input.extraSeats, occurredAt: clock.current });
    };
    const first = org.change(0);
    await vi.waitFor(() => expect(land).toBeDefined());
    // Someone else moves the provider to the same terms while our PATCH has not left yet.
    Object.assign(org.live, { extraSeats: 0, occurredAt: new Date(hoursAgo.getTime() + 1000) });
    await org.reconcile();
    expect(await org.change(3)).toBe(409);
    expect(await org.row()).toMatchObject({ extraSeats: 0, pendingExtraSeats: 0, pendingSeatLimit: seats(0) });
    expect(await org.seatLimit()).toBe(seats(0));
    expect(provider.changePlanRequests).toEqual([]);

    land?.();
    expect(await first).toBe(202);
    await org.reconcile();
    expect(await org.row()).toMatchObject(noMarker);
    provider.changePlan = originalChangePlan;
    expect(await org.change(3)).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0, 3]);
  });

  it("alerts when a possibly sent change is past its deadline and the provider shows no outcome", async () => {
    const org = await setup(5);
    const send = vi.spyOn(app.get(BillingAlerts), "send");
    const alerts = () => send.mock.calls.filter(
      ([condition, subject]) => condition === "plan_change.unresolved" && subject === org.organizationId,
    );
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    await org.reconcile();
    expect(alerts()).toEqual([]);

    advance(16);
    await org.reconcile();
    expect(alerts()).toEqual([
      ["plan_change.unresolved", org.organizationId, { organizationId: org.organizationId }],
    ]);
    expect(await org.row()).toMatchObject({ pendingDispatchMayHaveSent: true, pendingSeatLimit: seats(0) });

    send.mockClear();
    Object.assign(org.live, { extraSeats: 0, occurredAt: clock.current });
    await org.reconcile();
    expect(alerts()).toEqual([]);
    expect(await org.row()).toMatchObject(noMarker);
  });

  it("does not report the current terms as in effect while a marker without an operation id is held", async () => {
    const org = await setup(5);
    await seedMarker(org.organizationId, { pendingOperationId: null, pendingDispatchMayHaveSent: false });
    expect(await org.change(5)).toBe(409);
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject({ pendingSeatLimit: seats(0) });
  });

  it("releases a marker without an operation id on a matching read only once it is old", async () => {
    const org = await setup(5);
    await seedMarker(org.organizationId, { pendingOperationId: null, pendingDispatchMayHaveSent: false });
    Object.assign(org.live, { extraSeats: 0, occurredAt: new Date(hoursAgo.getTime() + 1000) });
    await org.reconcile();
    expect(await org.row()).toMatchObject({ extraSeats: 0, pendingSeatLimit: seats(0) });
    advance(16);
    await org.reconcile();
    expect(await org.row()).toMatchObject(noMarker);
  });

  it("does not send over another owner's change that landed while a pending one was being read", async () => {
    const org = await setup(0);
    expect(await org.change(3)).toBe(202);
    const read = provider.getSubscription;
    let release: (() => void) | undefined;
    provider.getSubscription = async (id?: string) => {
      if (release === undefined) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return read(id);
    };
    const late = org.change(7);
    await vi.waitFor(() => expect(release).toBeDefined());
    // The held change is confirmed, and another owner then makes one of their own.
    expect(await org.webhook({ ...org.live, extraSeats: 3, occurredAt: clock.current })).toBe("applied");
    Object.assign(org.live, { extraSeats: 3, occurredAt: clock.current });
    advance(1);
    expect(await org.change(5)).toBe(202);
    Object.assign(org.live, { extraSeats: 5, occurredAt: clock.current });
    expect(await org.webhook({ ...org.live })).toBe("applied");
    release?.();
    expect(await late).toBe(409);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([3, 5]);
    expect(await org.row()).toMatchObject(noMarker);
  });

  it("does not release a change on a read that started before its acknowledgement", async () => {
    const org = await setup(5);
    let acknowledge: (() => void) | undefined;
    provider.changePlan = async (input, options) => {
      await options.onDispatch();
      provider.changePlanRequests.push(input);
      await new Promise<void>((resolve) => {
        acknowledge = resolve;
      });
    };
    const first = org.change(0);
    await vi.waitFor(() => expect(acknowledge).toBeDefined());
    advance(16);
    const read = provider.getSubscription;
    let release: (() => void) | undefined;
    provider.getSubscription = async (id?: string) => {
      const snapshot = await read(id);
      if (id === org.live.providerSubscriptionId && release === undefined) {
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      }
      return snapshot;
    };
    const reconciling = org.reconcile();
    await vi.waitFor(() => expect(release).toBeDefined());
    advance(1);
    acknowledge?.();
    expect(await first).toBe(202);
    release?.();
    await reconciling;
    expect(await org.row()).toMatchObject({ pendingSeatLimit: seats(0), pendingExtraSeats: 0 });
    // A read started after the acknowledgement releases it.
    await org.reconcile();
    expect(await org.row()).toMatchObject(noMarker);
  });

  it("tries a failed release a second time", async () => {
    const org = await setup(5);
    await prisma.$executeRawUnsafe("CREATE SEQUENCE release_attempts");
    await prisma.$executeRawUnsafe(`
      CREATE FUNCTION refuse_first_release() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('release_attempts') = 1 THEN RAISE EXCEPTION 'release refused'; END IF;
        RETURN NEW;
      END $$`);
    await prisma.$executeRawUnsafe(`
      CREATE TRIGGER refuse_first_release BEFORE UPDATE ON subscription FOR EACH ROW
      WHEN (OLD.pending_seat_limit IS NOT NULL AND NEW.pending_seat_limit IS NULL)
      EXECUTE FUNCTION refuse_first_release()`);
    try {
      failChangeWith(400);
      expect(await org.change(0)).toBe(502);
    } finally {
      await prisma.$executeRawUnsafe("DROP TRIGGER refuse_first_release ON subscription");
      await prisma.$executeRawUnsafe("DROP FUNCTION refuse_first_release()");
      await prisma.$executeRawUnsafe("DROP SEQUENCE release_attempts");
    }
    expect(await org.row()).toMatchObject(noMarker);
  });

  it.each(["a change request", "reconciliation"])(
    "does not retire a marker whose dispatch was recorded just before %s retired it",
    async (path) => {
      const org = await setup(5);
      let resume: (() => void) | undefined;
      let recorded: (() => void) | undefined;
      let finish: (() => void) | undefined;
      const dispatched = new Promise<void>((resolve) => {
        recorded = resolve;
      });
      provider.changePlan = async (input, options) => {
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
        await options.onDispatch();
        recorded?.();
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        provider.changePlanRequests.push(input);
      };
      const first = org.change(0);
      await vi.waitFor(() => expect(resume).toBeDefined());
      advance(16);
      const billing = app.get(BillingService);
      const retire = billing.retireUnsentPendingChange.bind(billing);
      // The worker records its dispatch after the marker was judged unsent and before the retire.
      vi.spyOn(billing, "retireUnsentPendingChange").mockImplementation(async (organizationId, marker) => {
        if (organizationId === org.organizationId) {
          resume?.();
          await dispatched;
        }
        return retire(organizationId, marker);
      });
      if (path === "reconciliation") {
        await org.reconcile();
      } else {
        expect(await org.change(3)).toBe(409);
      }
      expect(await org.row()).toMatchObject({
        pendingDispatchMayHaveSent: true,
        pendingSeatLimit: seats(0),
        pendingExtraSeats: 0,
      });
      finish?.();
      expect(await first).toBe(202);
      expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([0]);
    },
  );

  it("does not alert when the unresolved subscription reads as canceled", async () => {
    const org = await setup(5);
    failChangeWith();
    expect(await org.change(0)).toBe(502);
    advance(16);
    const send = vi.spyOn(app.get(BillingAlerts), "send");
    // Older than the stored row, so it is not applied and the marker stays.
    Object.assign(org.live, { status: "canceled", occurredAt: new Date(hoursAgo.getTime() - 1000) });
    await org.reconcile();
    expect(await org.row()).toMatchObject({ pendingSeatLimit: seats(0) });
    expect(send).not.toHaveBeenCalledWith("plan_change.unresolved", org.organizationId, expect.anything());
  });

  it("sends a change when the provider answers with an older revision than the stored row", async () => {
    const org = await setup(5);
    // A webhook stored two extra seats; the read still shows the five before it.
    await prisma.subscription.update({
      where: { organizationId: org.organizationId },
      data: { extraSeats: 2, providerUpdatedAt: clock.current },
    });
    expect(await org.change(5)).toBe(202);
    expect(provider.changePlanRequests.map((sent) => sent.extraSeats)).toEqual([5]);
    expect(await org.row()).toMatchObject({ extraSeats: 2, pendingExtraSeats: 5, pendingSeatLimit: seats(2) });
    expect(await org.seatLimit()).toBe(seats(2));
  });

  it("sends nothing when an older read and the newer stored row both show the requested terms", async () => {
    const org = await setup(5);
    await prisma.subscription.update({
      where: { organizationId: org.organizationId },
      data: { providerUpdatedAt: clock.current },
    });
    expect(await org.change(5)).toBe(202);
    expect(provider.changePlanRequests).toEqual([]);
    expect(await org.row()).toMatchObject(noMarker);
  });

  // Changes the row after a PUT has read the provider and before its same-revision repair.
  function beforeRepair(change: () => Promise<unknown>) {
    const billing = app.get(BillingService);
    const apply = billing.applySnapshot.bind(billing);
    let repairs = 0;
    vi.spyOn(billing, "applySnapshot").mockImplementation(async (...args) => {
      if (args[6] !== undefined) {
        repairs += 1;
        await change();
      }
      return apply(...args);
    });
    return () => repairs;
  }

  it("does not repair a row once a change is pending on it", async () => {
    const org = await setup(5);
    org.live.extraSeats = 0;
    // The intent is added after the first apply of the read, which would otherwise complete it.
    const repairs = beforeRepair(async () => {
      await seedMarker(org.organizationId, { pendingOperationId: randomUUID(), pendingDispatchMayHaveSent: false });
      await seedIntent({
        organizationId: org.organizationId,
        providerSubscriptionId: org.live.providerSubscriptionId,
        plan: "team",
        interval: "month",
        status: "open",
      });
    });
    expect(await org.change(0)).toBe(202);
    expect(repairs()).toBe(1);
    expect(await org.row()).toMatchObject({ extraSeats: 5, pendingExtraSeats: 0, pendingSeatLimit: seats(0) });
    // The refused repair is handled as any other read at the stored revision.
    expect(await prisma.billingCheckoutIntent.findFirstOrThrow({
      where: { organizationId: org.organizationId },
    })).toMatchObject({ status: "completed" });
  });

  it.each([
    ["plan", { plan: "standard" }],
    ["interval", { interval: "year" }],
    ["extra seats", { extraSeats: 2 }],
  ])("does not repair a row whose %s changed after the read", async (_label, moved) => {
    const org = await setup(5);
    org.live.extraSeats = 0;
    const repairs = beforeRepair(() =>
      prisma.subscription.update({ where: { organizationId: org.organizationId }, data: moved }),
    );
    expect(await org.change(0)).toBe(202);
    expect(repairs()).toBe(1);
    expect(await org.row()).toMatchObject({ extraSeats: 5, ...moved });
  });
});
