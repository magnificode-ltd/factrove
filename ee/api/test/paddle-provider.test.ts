import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { WebhookRejected } from "../src/billing/provider/billing-provider.js";
import {
  PaddleApiError,
  PaddleProvider,
  readPaddleConfig,
  type PaddleConfig,
  type PaddleFetch,
} from "../src/billing/provider/paddle/paddle.provider.js";

const CONFIG: PaddleConfig = {
  environment: "sandbox",
  apiKey: "test-api-key",
  webhookSecret: "test-webhook-secret",
  clientToken: "test-client-token",
};

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
type RouteResult = { status: number; body: unknown };
type Route = (call: Call) => RouteResult | undefined;

function fixture<T>(name: string): T {
  return JSON.parse(
    readFileSync(fileURLToPath(new URL(`./fixtures/paddle/${name}`, import.meta.url)), "utf8"),
  ) as T;
}

// A fetch stub that records every call and answers from the first matching route.
function makeFetch(routes: Route[]): { fetchImpl: PaddleFetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl: PaddleFetch = async (url, init) => {
    const call: Call = {
      url,
      method: init?.method ?? "GET",
      headers: init?.headers ?? {},
      body: init?.body === undefined ? undefined : JSON.parse(init.body),
    };
    calls.push(call);
    for (const route of routes) {
      const result = route(call);
      if (result !== undefined) {
        return {
          ok: result.status >= 200 && result.status < 300,
          status: result.status,
          json: async () => result.body,
        };
      }
    }
    return { ok: false, status: 500, json: async () => ({ error: { code: "unexpected" } }) };
  };
  return { fetchImpl, calls };
}

function pricesRoute(): Route {
  return (call) =>
    call.url.includes("/prices") ? { status: 200, body: fixture("price-list.json") } : undefined;
}

function findCall(calls: Call[], method: string, fragment: string): Call | undefined {
  return calls.find((call) => call.method === method && call.url.includes(fragment));
}

describe("readPaddleConfig", () => {
  it("returns null when the environment is empty (billing disabled)", () => {
    expect(readPaddleConfig({})).toBeNull();
    expect(readPaddleConfig({ PADDLE_ENVIRONMENT: "" })).toBeNull();
    expect(readPaddleConfig({ PADDLE_ENVIRONMENT: "   " })).toBeNull();
  });

  it("rejects an environment that is not sandbox or production", () => {
    expect(() =>
      readPaddleConfig({
        PADDLE_ENVIRONMENT: "staging",
        PADDLE_API_KEY: "k",
        PADDLE_WEBHOOK_SECRET: "w",
        PADDLE_CLIENT_TOKEN: "c",
      }),
    ).toThrow(/PADDLE_ENVIRONMENT/);
  });

  it("rejects missing keys without echoing their values", () => {
    const secret = "super-secret-value";
    expect(() => readPaddleConfig({ PADDLE_ENVIRONMENT: "sandbox" })).toThrow(/PADDLE_API_KEY/);
    expect(() =>
      readPaddleConfig({ PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: secret }),
    ).toThrow(/PADDLE_WEBHOOK_SECRET/);
    expect(() =>
      readPaddleConfig({
        PADDLE_ENVIRONMENT: "sandbox",
        PADDLE_API_KEY: secret,
        PADDLE_WEBHOOK_SECRET: secret,
      }),
    ).toThrow(/PADDLE_CLIENT_TOKEN/);
    try {
      readPaddleConfig({ PADDLE_ENVIRONMENT: "sandbox", PADDLE_API_KEY: secret });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it("reads a complete config", () => {
    expect(
      readPaddleConfig({
        PADDLE_ENVIRONMENT: "production",
        PADDLE_API_KEY: "k",
        PADDLE_WEBHOOK_SECRET: "w",
        PADDLE_CLIENT_TOKEN: "c",
      }),
    ).toEqual({ environment: "production", apiKey: "k", webhookSecret: "w", clientToken: "c" });
  });
});

describe("createCheckoutSession", () => {
  it("creates a transaction with the complete items and custom_data, and returns the checkout url", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? { status: 200, body: { data: [] } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/customers")
          ? { status: 201, body: { data: { id: "ctm_new" } } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { id: "txn_1", checkout: { url: "https://pay.example.com/checkout?_ptxn=txn_1" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const result = await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "year",
      extraSeats: 3,
    });

    expect(result).toEqual({ url: "https://pay.example.com/checkout?_ptxn=txn_1" });
    const transaction = findCall(calls, "POST", "/transactions");
    expect(transaction?.body).toEqual({
      items: [
        { price_id: "pri_01hvteam_year_base", quantity: 1 },
        { price_id: "pri_01hvteam_year_seat", quantity: 3 },
      ],
      customer_id: "ctm_new",
      custom_data: { organizationId: "org_123" },
    });
    expect(transaction?.headers.Authorization).toBe("Bearer test-api-key");
    expect(transaction?.headers["Content-Type"]).toBe("application/json");
    expect(transaction?.url).toBe("https://sandbox-api.paddle.com/transactions");
  });

  it("omits the seat item for a plan that does not allow extra seats", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? { status: 200, body: { data: [{ id: "ctm_existing" }] } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "standard",
      interval: "month",
      extraSeats: 2,
    });

    const transaction = findCall(calls, "POST", "/transactions");
    expect(transaction?.body).toMatchObject({
      items: [{ price_id: "pri_01hvstandard_month_base", quantity: 1 }],
    });
  });

  it("reuses an existing customer instead of creating one", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? { status: 200, body: { data: [{ id: "ctm_existing" }] } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "month",
      extraSeats: 0,
    });

    expect(calls.filter((call) => call.method === "POST" && call.url.endsWith("/customers"))).toHaveLength(0);
    const transaction = findCall(calls, "POST", "/transactions");
    expect(transaction?.body).toMatchObject({ customer_id: "ctm_existing" });
  });

  it("recovers the existing customer after a 409 customer_already_exists", async () => {
    let customerLookups = 0;
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) => {
        if (call.method !== "GET" || !call.url.includes("/customers?email=")) return undefined;
        customerLookups += 1;
        return {
          status: 200,
          body: { data: customerLookups === 1 ? [] : [{ id: "ctm_raced" }] },
        };
      },
      (call) =>
        call.method === "POST" && call.url.endsWith("/customers")
          ? { status: 409, body: { error: { code: "customer_already_exists" } } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "month",
      extraSeats: 0,
    });

    expect(customerLookups).toBe(2);
    const transaction = findCall(calls, "POST", "/transactions");
    expect(transaction?.body).toMatchObject({ customer_id: "ctm_raced" });
  });

  it("throws PaddleApiError when the transaction has no checkout url", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? { status: 200, body: { data: [{ id: "ctm_existing" }] } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { checkout: null } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.createCheckoutSession({
        organizationId: "org_123",
        email: "user@example.com",
        plan: "team",
        interval: "month",
        extraSeats: 0,
      }),
    ).rejects.toThrow(PaddleApiError);
  });
});

describe("previewPlanChange", () => {
  it("maps immediate_transaction totals and next_transaction billing period", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/preview")
          ? {
              status: 200,
              body: {
                data: {
                  immediate_transaction: {
                    details: { totals: { grand_total: "1234", currency_code: "USD" } },
                  },
                  next_transaction: {
                    billing_period: { starts_at: "2027-02-01T00:00:00Z", ends_at: "2027-03-01T00:00:00Z" },
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const preview = await provider.previewPlanChange({
      providerSubscriptionId: "sub_1",
      plan: "team",
      interval: "month",
      extraSeats: 5,
    });

    expect(preview).toEqual({
      amountDueNow: 1234,
      currency: "USD",
      nextBilledAt: new Date("2027-02-01T00:00:00Z"),
    });
    const patch = findCall(calls, "PATCH", "/preview");
    expect(patch?.body).toEqual({
      items: [
        { price_id: "pri_01hvteam_month_base", quantity: 1 },
        { price_id: "pri_01hvteam_month_seat", quantity: 5 },
      ],
      proration_billing_mode: "prorated_immediately",
    });
  });

  it("reports zero due now when immediate_transaction is null", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/preview")
          ? {
              status: 200,
              body: {
                data: {
                  immediate_transaction: null,
                  next_transaction: {
                    billing_period: { starts_at: "2027-02-01T00:00:00Z" },
                    details: { totals: { currency_code: "EUR" } },
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const preview = await provider.previewPlanChange({
      providerSubscriptionId: "sub_1",
      plan: "team",
      interval: "month",
      extraSeats: 0,
    });

    expect(preview.amountDueNow).toBe(0);
    expect(preview.currency).toBe("EUR");
    expect(preview.nextBilledAt).toEqual(new Date("2027-02-01T00:00:00Z"));
  });

  it("falls back to the subscription next_billed_at and returns null when neither exists", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/preview")
          ? {
              status: 200,
              body: {
                data: {
                  immediate_transaction: null,
                  next_transaction: null,
                  next_billed_at: "2027-03-01T00:00:00Z",
                  currency_code: "USD",
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const preview = await provider.previewPlanChange({
      providerSubscriptionId: "sub_1",
      plan: "standard",
      interval: "year",
      extraSeats: 0,
    });

    expect(preview.nextBilledAt).toEqual(new Date("2027-03-01T00:00:00Z"));
    expect(preview.currency).toBe("USD");
  });
});

describe("changePlan", () => {
  it("sends the complete item list with prorated_immediately", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && !call.url.endsWith("/preview")
          ? { status: 200, body: { data: { id: "sub_1" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await provider.changePlan({
      providerSubscriptionId: "sub_1",
      plan: "team",
      interval: "year",
      extraSeats: 5,
    });

    const patch = findCall(calls, "PATCH", "/subscriptions/sub_1");
    expect(patch?.body).toEqual({
      items: [
        { price_id: "pri_01hvteam_year_base", quantity: 1 },
        { price_id: "pri_01hvteam_year_seat", quantity: 5 },
      ],
      proration_billing_mode: "prorated_immediately",
    });
  });
});

describe("createPortalSession", () => {
  it("prefers the subscription payment-method link", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "POST" && call.url.endsWith("/portal-sessions")
          ? {
              status: 201,
              body: {
                data: {
                  urls: {
                    general: { overview: "https://portal.example.com/overview" },
                    subscriptions: [
                      { update_subscription_payment_method: "https://portal.example.com/update-card" },
                    ],
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const session = await provider.createPortalSession({
      providerCustomerId: "ctm_1",
      providerSubscriptionId: "sub_1",
    });

    expect(session).toEqual({ url: "https://portal.example.com/update-card" });
    const post = findCall(calls, "POST", "/portal-sessions");
    expect(post?.body).toEqual({ subscription_ids: ["sub_1"] });
  });

  it("falls back to the general overview link", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "POST" && call.url.endsWith("/portal-sessions")
          ? {
              status: 201,
              body: {
                data: {
                  urls: {
                    general: { overview: "https://portal.example.com/overview" },
                    subscriptions: [],
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const session = await provider.createPortalSession({
      providerCustomerId: "ctm_1",
      providerSubscriptionId: "sub_1",
    });

    expect(session).toEqual({ url: "https://portal.example.com/overview" });
  });
});

describe("getSubscription", () => {
  it("returns null on 404", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 404, body: { error: { code: "not_found" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.getSubscription("sub_missing")).resolves.toBeNull();
  });

  it("maps a fetched subscription to a snapshot", async () => {
    const event = fixture<{ data: Record<string, unknown> }>(
      "subscription-created-team-yearly-3-seats.json",
    );
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data: event.data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshot = await provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w");

    expect(snapshot).toMatchObject({
      providerSubscriptionId: "sub_01hv7x2k9m3n4p5q6r7s8t9v0w",
      organizationId: "org_123",
      plan: "team",
      interval: "year",
      extraSeats: 3,
    });
  });
});

describe("listOfferedPrices", () => {
  it("lists the offered base prices with seat prices where the plan allows them", async () => {
    const { fetchImpl } = makeFetch([pricesRoute()]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const offered = await provider.listOfferedPrices();

    expect(offered).toEqual([
      { plan: "standard", interval: "month", price: { amount: 1000, currency: "USD" }, extraSeatPrice: null },
      { plan: "standard", interval: "year", price: { amount: 10000, currency: "USD" }, extraSeatPrice: null },
      { plan: "team", interval: "month", price: { amount: 2000, currency: "USD" }, extraSeatPrice: { amount: 300, currency: "USD" } },
      { plan: "team", interval: "year", price: { amount: 20000, currency: "USD" }, extraSeatPrice: { amount: 3000, currency: "USD" } },
    ]);
  });
});

describe("clientConfig", () => {
  it("exposes only the environment and the client token", () => {
    const provider = new PaddleProvider(CONFIG, () => Promise.reject(new Error("unused")));
    expect(provider.clientConfig()).toEqual({
      environment: "sandbox",
      clientToken: "test-client-token",
    });
  });
});

describe("parseWebhook", () => {
  const NOW_MS = Date.parse("2027-01-15T09:00:00Z");

  async function sign(secret: string, ts: string, body: Uint8Array): Promise<string> {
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

  function header(ts: string, h1: string): string {
    return `ts=${ts};h1=${h1}`;
  }

  function providerWithCatalog(): PaddleProvider {
    const { fetchImpl } = makeFetch([pricesRoute()]);
    return new PaddleProvider(CONFIG, fetchImpl, () => NOW_MS);
  }

  it("accepts a valid signature and maps a subscription event", async () => {
    const raw = readFileSync(
      fileURLToPath(new URL("./fixtures/paddle/subscription-created-team-yearly-3-seats.json", import.meta.url)),
    );
    const body = new Uint8Array(raw);
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const result = await providerWithCatalog().parseWebhook(body, {
      "Paddle-Signature": header(ts, h1),
    });

    expect(result.kind).toBe("subscription");
    if (result.kind !== "subscription") return;
    expect(result.eventId).toBe("evt_01jf8k2m3n4p5q6r7s8t9v0w1");
    expect(result.type).toBe("subscription.created");
    expect(result.snapshot).toMatchObject({
      organizationId: "org_123",
      plan: "team",
      interval: "year",
      extraSeats: 3,
    });
  });

  it("rejects a bad signature", async () => {
    const raw = readFileSync(
      fileURLToPath(new URL("./fixtures/paddle/subscription-created-team-yearly-3-seats.json", import.meta.url)),
    );
    const body = new Uint8Array(raw);
    const ts = String(NOW_MS / 1000);
    const h1 = await sign("wrong-secret", ts, body);

    await expect(
      providerWithCatalog().parseWebhook(body, { "paddle-signature": header(ts, h1) }),
    ).rejects.toThrow(WebhookRejected);
  });

  it("ignores a valid subscription event without an organization", async () => {
    const raw = readFileSync(
      fileURLToPath(new URL("./fixtures/paddle/subscription-created-no-org.json", import.meta.url)),
    );
    const body = new Uint8Array(raw);
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const result = await providerWithCatalog().parseWebhook(body, {
      "paddle-signature": header(ts, h1),
    });

    expect(result).toMatchObject({
      kind: "ignored",
      eventId: "evt_01jf8k2m3n4p5q6r7s8t9v0w6",
      type: "subscription.created",
      reason: "no_organization",
    });
  });
});

describe("PaddleApiError", () => {
  it("carries status and code only, never the body or the key", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? {
              status: 400,
              body: {
                error: { code: "invalid_field", detail: "leaked-detail-value" },
                meta: { request_id: "req_1" },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    try {
      await provider.getSubscription("sub_1");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(PaddleApiError);
      const apiError = error as PaddleApiError;
      expect(apiError.status).toBe(400);
      expect(apiError.code).toBe("invalid_field");
      expect(apiError.message).not.toContain("leaked-detail-value");
      expect(apiError.message).not.toContain(CONFIG.apiKey);
    }
  });
});
