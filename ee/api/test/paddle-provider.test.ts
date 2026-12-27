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

type Envelope = { event_id: string; event_type: string; occurred_at: string; data: Record<string, unknown> };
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

async function signedSubscriptionData(name: string): Promise<Record<string, unknown>> {
  const event = fixture<Envelope>(name);
  return structuredClone(event.data);
}

async function signedEventBody(
  name: string,
  mutate?: (data: Record<string, unknown>) => void,
): Promise<Uint8Array> {
  const envelope = fixture<Envelope>(name);
  const data = await signedSubscriptionData(name);
  mutate?.(data);
  return new TextEncoder().encode(JSON.stringify({ ...envelope, data }));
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
  it("creates a transaction with complete items and reference custom_data, and returns checkout details", async () => {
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
    let resolvedCustomerId: string | null = null;
    let resolvedBeforeTransaction = false;

    const result = await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "year",
      extraSeats: 3,
      attemptId: "creating_test",
      onCustomerResolved: async (providerCustomerId) => {
        resolvedCustomerId = providerCustomerId;
        resolvedBeforeTransaction =
          calls.some((call) => call.method === "POST" && call.url.endsWith("/customers")) &&
          !calls.some((call) => call.method === "POST" && call.url.endsWith("/transactions"));
      },
    });

    expect(result).toEqual({
      url: "https://pay.example.com/checkout?_ptxn=txn_1",
      providerTransactionId: "txn_1",
      providerCustomerId: "ctm_new",
      items: [
        { priceId: "pri_01hvteam_year_base", quantity: 1 },
        { priceId: "pri_01hvteam_year_seat", quantity: 3 },
      ],
    });
    const customerCreate = findCall(calls, "POST", "/customers");
    expect(customerCreate?.body).toEqual({
      email: "user@example.com",
      custom_data: {
        organization_id: "org_123",
        billing_history_organization_id: "org_123",
      },
    });
    const transaction = findCall(calls, "POST", "/transactions");
    expect(transaction?.body).toEqual({
      items: [
        { price_id: "pri_01hvteam_year_base", quantity: 1 },
        { price_id: "pri_01hvteam_year_seat", quantity: 3 },
      ],
      customer_id: "ctm_new",
      custom_data: { organizationId: "org_123", attemptId: "creating_test" },
    });
    expect(transaction?.headers.Authorization).toBe("Bearer test-api-key");
    expect(transaction?.headers["Content-Type"]).toBe("application/json");
    expect(transaction?.url).toBe("https://sandbox-api.paddle.com/transactions");
    expect(resolvedCustomerId).toBe("ctm_new");
    expect(resolvedBeforeTransaction).toBe(true);
  });

  it("marks dispatch after customer resolution and before posting the transaction", async () => {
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
          ? { status: 201, body: { data: { id: "txn_1", checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    const events: string[] = [];

    await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "month",
      extraSeats: 0,
      attemptId: "creating_test",
      onCustomerResolved: async () => {
        events.push("customer");
      },
      onBeforeTransactionCreate: async () => {
        events.push("dispatch");
        expect(findCall(calls, "POST", "/transactions")).toBeUndefined();
      },
    });

    expect(events).toEqual(["customer", "dispatch"]);
    expect(findCall(calls, "POST", "/transactions")).toBeDefined();
  });

  it("does not post the transaction when the dispatch mark fails", async () => {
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
          ? { status: 201, body: { data: { id: "txn_1", checkout: { url: "https://pay.example.com/c" } } } }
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
        attemptId: "creating_test",
        onCustomerResolved: async () => undefined,
        onBeforeTransactionCreate: async () => {
          throw new Error("dispatch mark failed");
        },
      }),
    ).rejects.toThrow("dispatch mark failed");

    expect(findCall(calls, "POST", "/customers")).toBeDefined();
    expect(findCall(calls, "POST", "/transactions")).toBeUndefined();
  });

  it("refuses to post the transaction when the dispatch deadline has passed at send time", async () => {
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
          ? { status: 201, body: { data: { id: "txn_1", checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const nowStart = Date.parse("2027-01-15T09:00:00Z");
    const deadline = nowStart + 15 * 60_000;
    let now = nowStart;
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => now);

    const refusal = await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "month",
      extraSeats: 0,
      attemptId: "creating_test",
      deadline,
      onCustomerResolved: async () => undefined,
      onBeforeTransactionCreate: async () => {
        now = deadline + 1_000;
      },
    }).catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(Error);
    expect((refusal as Error).message).toBe("Paddle request deadline exceeded");
    expect((refusal as { requestNotSent?: boolean }).requestNotSent).toBe(true);

    expect(findCall(calls, "POST", "/customers")).toBeDefined();
    expect(findCall(calls, "POST", "/transactions")).toBeUndefined();
  });

  it("omits the seat item for a plan that does not allow extra seats", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "ctm_existing",
                    custom_data: { organization_id: "org_123" },
                  },
                ],
              },
            }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { id: "txn_2", checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "standard",
      interval: "month",
      extraSeats: 2,
      attemptId: "creating_test",
    });

    const transaction = findCall(calls, "POST", "/transactions");
    expect(transaction?.body).toMatchObject({
      items: [{ price_id: "pri_01hvstandard_month_base", quantity: 1 }],
    });
  });

  it("reuses only a customer bound to the same organization", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? {
              status: 200,
              body: {
                data: [
                  { id: "ctm_unbound" },
                  { id: "ctm_foreign", custom_data: { organization_id: "org_456" } },
                  { id: "ctm_existing", custom_data: { organization_id: "org_123" } },
                ],
              },
            }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { id: "txn_3", checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "month",
      extraSeats: 0,
      attemptId: "creating_test",
    });

    expect(calls.filter((call) => call.method === "POST" && call.url.endsWith("/customers"))).toHaveLength(0);
    const transaction = findCall(calls, "POST", "/transactions");
    expect(transaction?.body).toMatchObject({ customer_id: "ctm_existing" });
  });

  it("reuses a tagged customer for the same organization without patching it", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "ctm_existing",
                    custom_data: { organization_id: "org_123", note: "keep" },
                  },
                ],
              },
            }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { id: "txn_tagged", checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const result = await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "month",
      extraSeats: 0,
      attemptId: "creating_test",
    });

    expect(findCall(calls, "POST", "/customers")).toBeUndefined();
    expect(findCall(calls, "PATCH", "/customers/")).toBeUndefined();
    expect(findCall(calls, "POST", "/transactions")?.body).toMatchObject({
      customer_id: "ctm_existing",
    });
    expect(result.providerCustomerId).toBe("ctm_existing");
  });

  it("adopts and tags a uniquely attributable legacy customer while preserving custom data", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "ctm_legacy",
                    custom_data: { note: "keep", region: "EU" },
                  },
                ],
              },
            }
          : undefined,
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/customers/ctm_legacy")
          ? { status: 200, body: { data: { id: "ctm_legacy" } } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { id: "txn_legacy", checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const result = await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "month",
      extraSeats: 0,
      attemptId: "creating_test",
      attributableCustomerIds: ["ctm_legacy"],
    });

    const patch = findCall(calls, "PATCH", "/customers/ctm_legacy");
    expect(patch?.body).toEqual({
      custom_data: { note: "keep", region: "EU", organization_id: "org_123" },
    });
    expect(findCall(calls, "POST", "/customers")).toBeUndefined();
    expect(findCall(calls, "POST", "/transactions")?.body).toMatchObject({
      customer_id: "ctm_legacy",
    });
    expect(result.providerCustomerId).toBe("ctm_legacy");
  });

  it.each([
    [
      "unattributable legacy",
      { id: "ctm_unbound" },
      [] as readonly string[],
    ],
    [
      "foreign tagged",
      { id: "ctm_foreign", custom_data: { organization_id: "org_456" } },
      ["ctm_foreign"] as readonly string[],
    ],
  ])("refuses to reuse an %s customer", async (_label, customer, attributableCustomerIds) => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? { status: 200, body: { data: [customer] } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/customers")
          ? { status: 201, body: { data: { id: "ctm_new" } } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { id: "txn_5", checkout: { url: "https://pay.example.com/c" } } } }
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
        attemptId: "creating_test",
        attributableCustomerIds,
      }),
    ).rejects.toThrow(new PaddleApiError(409, "customer_email_conflict"));

    expect(findCall(calls, "POST", "/customers")).toBeUndefined();
    expect(findCall(calls, "POST", "/transactions")).toBeUndefined();
  });

  it("refuses ambiguous legacy customer records even when one is attributable", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? {
              status: 200,
              body: {
                data: [
                  { id: "ctm_legacy", custom_data: { note: "keep" } },
                  { id: "ctm_ambiguous" },
                ],
              },
            }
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
        attemptId: "creating_test",
        attributableCustomerIds: ["ctm_legacy"],
      }),
    ).rejects.toThrow(new PaddleApiError(409, "customer_email_conflict"));

    expect(findCall(calls, "POST", "/customers")).toBeUndefined();
    expect(findCall(calls, "POST", "/transactions")).toBeUndefined();
  });

  it("never adopts an attributable legacy customer when a foreign tagged customer shares the email", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? {
              status: 200,
              body: {
                data: [
                  { id: "ctm_legacy", custom_data: { note: "keep" } },
                  { id: "ctm_foreign", custom_data: { organization_id: "org_456" } },
                ],
              },
            }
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
        attemptId: "creating_test",
        attributableCustomerIds: ["ctm_legacy"],
      }),
    ).rejects.toThrow(new PaddleApiError(409, "customer_email_conflict"));

    expect(findCall(calls, "POST", "/customers")).toBeUndefined();
    expect(findCall(calls, "POST", "/transactions")).toBeUndefined();
  });

  it("recovers only the matching organization's customer after a 409 customer_already_exists", async () => {
    let customerLookups = 0;
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) => {
        if (call.method !== "GET" || !call.url.includes("/customers?email=")) return undefined;
        customerLookups += 1;
        return {
          status: 200,
          body: {
            data: customerLookups === 1
              ? []
              : [
                  { id: "ctm_foreign", custom_data: { organization_id: "org_456" } },
                  { id: "ctm_unbound" },
                  { id: "ctm_raced", custom_data: { organization_id: "org_123" } },
                ],
          },
        };
      },
      (call) =>
        call.method === "POST" && call.url.endsWith("/customers")
          ? { status: 409, body: { error: { code: "customer_already_exists" } } }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { id: "txn_4", checkout: { url: "https://pay.example.com/c" } } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await provider.createCheckoutSession({
      organizationId: "org_123",
      email: "user@example.com",
      plan: "team",
      interval: "month",
      extraSeats: 0,
      attemptId: "creating_test",
    });

    expect(customerLookups).toBe(2);
    const transaction = findCall(calls, "POST", "/transactions");
    expect(transaction?.body).toMatchObject({ customer_id: "ctm_raced" });
  });

  it.each([
    ["unbound", { id: "ctm_unbound" }],
    ["foreign", { id: "ctm_foreign", custom_data: { organization_id: "org_456" } }],
  ])(
    "throws customer_email_conflict after a 409 when the existing customer is %s",
    async (_label, customer) => {
      let customerLookups = 0;
      const { fetchImpl, calls } = makeFetch([
        pricesRoute(),
        (call) => {
          if (call.method !== "GET" || !call.url.includes("/customers?email=")) return undefined;
          customerLookups += 1;
          return {
            status: 200,
            body: { data: customerLookups === 1 ? [] : [customer] },
          };
        },
        (call) =>
          call.method === "POST" && call.url.endsWith("/customers")
            ? { status: 409, body: { error: { code: "customer_already_exists" } } }
            : undefined,
        (call) =>
          call.method === "POST" && call.url.endsWith("/transactions")
            ? { status: 201, body: { data: { id: "txn_conflict", checkout: { url: "https://pay.example.com/c" } } } }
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
          attemptId: "creating_test",
        }),
      ).rejects.toThrow(new PaddleApiError(409, "customer_email_conflict"));

      expect(customerLookups).toBe(2);
      expect(findCall(calls, "POST", "/transactions")).toBeUndefined();
    },
  );

  it("throws PaddleApiError when the transaction has no id", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "ctm_existing",
                    custom_data: { organization_id: "org_123" },
                  },
                ],
              },
            }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { checkout: { url: "https://pay.example.com/c" } } } }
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
        attemptId: "creating_test",
      }),
    ).rejects.toThrow(new PaddleApiError(200, "missing_transaction_id"));
  });

  it("throws PaddleApiError when the transaction has no checkout url", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/customers?email=")
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "ctm_existing",
                    custom_data: { organization_id: "org_123" },
                  },
                ],
              },
            }
          : undefined,
      (call) =>
        call.method === "POST" && call.url.endsWith("/transactions")
          ? { status: 201, body: { data: { id: "txn_5", checkout: null } } }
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
        attemptId: "creating_test",
      }),
    ).rejects.toThrow(PaddleApiError);
  });
});

describe("ensureCustomerBound", () => {
  it("does not use client supplied transaction custom data as an ownership proof", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) => call.url.endsWith("/customers/ctm_legacy")
        ? { status: 200, body: { data: { id: "ctm_legacy", custom_data: {} } } }
        : undefined,
      (call) => call.url.includes("/transactions?customer_id=ctm_legacy")
        ? { status: 200, body: {
            data: [{ custom_data: { organizationId: "org_123" } }],
            meta: { pagination: { has_more: false, next: null } },
          } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.checkCustomerBound({
      organizationId: "org_123", providerCustomerId: "ctm_legacy",
      attributableCustomerIds: ["ctm_legacy"],
    })).resolves.toMatchObject({ status: "bound", taggedOrganizationId: null });
    expect(calls.some((call) => call.method === "PATCH")).toBe(false);
  });

  it("leaves provider history auditing to the portal-specific server-owned ID check", async () => {
    const { fetchImpl } = makeFetch([
      (call) => call.url.endsWith("/customers/ctm_mixed")
        ? { status: 200, body: { data: { id: "ctm_mixed", custom_data: {} } } }
        : undefined,
      (call) => call.url.includes("/transactions?customer_id=ctm_mixed")
        ? { status: 200, body: {
            data: [{ custom_data: { organizationId: "org_456" } }],
            meta: { pagination: { has_more: false, next: null } },
          } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.checkCustomerBound({
      organizationId: "org_123", providerCustomerId: "ctm_mixed",
      attributableCustomerIds: ["ctm_mixed"],
    })).resolves.toMatchObject({ status: "bound", taggedOrganizationId: null });
  });

  it("backfills an attributable legacy customer through ensureCustomerBound", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) => call.url.endsWith("/customers/ctm_legacy")
        ? { status: 200, body: { data: { id: "ctm_legacy", custom_data: {} } } }
        : undefined,
      (call) => call.method === "PATCH" && call.url.endsWith("/customers/ctm_legacy")
        ? { status: 200, body: { data: { id: "ctm_legacy" } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.ensureCustomerBound({
      organizationId: "org_123", providerCustomerId: "ctm_legacy", attributableCustomerIds: ["ctm_legacy"],
    })).resolves.toMatchObject({ status: "bound", taggedOrganizationId: "org_123" });
    expect(calls.some((call) => call.method === "PATCH")).toBe(true);
  });

  it("audits portal transactions and subscriptions against server-owned IDs", async () => {
    const { fetchImpl } = makeFetch([
      (call) => call.url.includes("/transactions?")
        ? { status: 200, body: { data: [{ id: "txn_owned", customer_id: "ctm_legacy", subscription_id: "sub_owned" }], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
      (call) => call.url.includes("/subscriptions?")
        ? { status: 200, body: { data: [{ id: "sub_owned", customer_id: "ctm_legacy" }], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
      (call) => call.url.endsWith("/subscriptions/sub_owned")
        ? { status: 200, body: { data: { id: "sub_owned", customer_id: "ctm_legacy" } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_legacy", transactionIds: ["txn_owned"], subscriptionIds: ["sub_owned"] })).resolves.toMatchObject({ verified: true, transactionIds: ["txn_owned"], subscriptionIds: ["sub_owned"] });
    const unknownProvider = new PaddleProvider(CONFIG, makeFetch([
      (call) => call.url.includes("/transactions?")
        ? { status: 200, body: { data: [{ id: "txn_unknown", customer_id: "ctm_legacy", subscription_id: null }], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
      (call) => call.url.includes("/subscriptions?")
        ? { status: 200, body: { data: [], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
    ]).fetchImpl);
    await expect(unknownProvider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_legacy", transactionIds: [], subscriptionIds: ["sub_owned"] })).resolves.toBe(false);
  });

  it("accepts transactions from a verified historical subscription after resubscription", async () => {
    const { fetchImpl } = makeFetch([
      (call) => call.url.includes("/transactions?")
        ? { status: 200, body: { data: [{ id: "txn_old", customer_id: "ctm_history", subscription_id: "sub_old" }, { id: "txn_new", customer_id: "ctm_history", subscription_id: "sub_new" }], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
      (call) => call.url.includes("/subscriptions?")
        ? { status: 200, body: { data: [{ id: "sub_old", customer_id: "ctm_history" }, { id: "sub_new", customer_id: "ctm_history" }], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
      (call) => call.url.endsWith("/subscriptions/sub_old") || call.url.endsWith("/subscriptions/sub_new")
        ? { status: 200, body: { data: { id: call.url.endsWith("/subscriptions/sub_old") ? "sub_old" : "sub_new", customer_id: "ctm_history" } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.auditPortalHistory({
      organizationId: "org_123", providerCustomerId: "ctm_history",
      transactionIds: ["txn_old", "txn_new"],
      subscriptionIds: ["sub_old", "sub_new"],
    })).resolves.toMatchObject({ verified: true, transactionIds: ["txn_old", "txn_new"], subscriptionIds: ["sub_old", "sub_new"] });
  });

  it("does not treat buyer-writable Paddle custom_data as ownership proof", async () => {
    const { fetchImpl } = makeFetch([
      (call) => call.url.includes("/transactions?")
        ? { status: 200, body: { data: [
            { id: "txn_legacy", customer_id: "ctm_legacy", subscription_id: "sub_legacy" },
            { id: "txn_org_marker", customer_id: "ctm_legacy", subscription_id: null, custom_data: { organizationId: "org_123" } },
          ], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
      (call) => call.url.includes("/subscriptions?")
        ? { status: 200, body: { data: [{ id: "sub_legacy", customer_id: "ctm_legacy", custom_data: { organization_id: "org_123" } }], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_legacy", transactionIds: [], subscriptionIds: ["sub_current"] }))
      .resolves.toBe(false);
  });

  it("audits transaction histories beyond Paddle's three page boundary", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) => {
        if (!call.url.includes("/transactions?")) return undefined;
        const requestedPage = Number(new URL(call.url).searchParams.get("page") ?? 1);
        return {
          status: 200,
          body: {
            data: Array.from({ length: 30 }, (_, i) => ({
              id: `txn_page${requestedPage}_${i}`,
              customer_id: "ctm_long",
              subscription_id: null,
            })),
            meta: { pagination: { has_more: requestedPage < 4, next: requestedPage < 4 ? `https://sandbox-api.paddle.com/transactions?page=${requestedPage + 1}` : null } },
          },
        };
      },
      (call) => call.url.includes("/subscriptions?")
        ? { status: 200, body: { data: [], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
    ]);
    const ids = Array.from({ length: 120 }, (_, i) => `txn_page${Math.floor(i / 30) + 1}_${i % 30}`);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_long", transactionIds: ids, subscriptionIds: [] }))
      .resolves.toMatchObject({ verified: true, transactionIds: ids, subscriptionIds: [] });
    expect(calls.filter((call) => call.url.includes("/transactions?")).length).toBe(9);
  });

  it("continues portal audits past the per-request page budget", async () => {
    let transactionPage = 0;
    const { fetchImpl } = makeFetch([
      (call) => {
        if (!call.url.includes("/transactions?")) return undefined;
        transactionPage += 1;
        const requestedPage = Number(new URL(call.url).searchParams.get("page") ?? 1);
        return { status: 200, body: {
          data: Array.from({ length: 30 }, (_, index) => ({ id: `txn_batch_${requestedPage}_${index}`, customer_id: "ctm_batch", subscription_id: null })),
          meta: { pagination: { has_more: requestedPage < 21, next: requestedPage < 21 ? `https://sandbox-api.paddle.com/transactions?page=${requestedPage + 1}` : null } },
        } };
      },
      (call) => call.url.includes("/subscriptions?")
        ? { status: 200, body: { data: [], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
    ]);
    const ids = Array.from({ length: 630 }, (_, index) => `txn_batch_${Math.floor(index / 30) + 1}_${index % 30}`);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    const first = await provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_batch", transactionIds: ids, subscriptionIds: [] });
    expect(first).toMatchObject({ inProgress: true });
    if (first === false || !("inProgress" in first)) throw new Error("Expected a resumable audit cursor.");
    let result = await provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_batch", transactionIds: ids, subscriptionIds: [], cursor: first.cursor });
    while (result !== false && "inProgress" in result) {
      result = await provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_batch", transactionIds: ids, subscriptionIds: [], cursor: result.cursor });
    }
    expect(result).toMatchObject({ verified: true, transactionIds: ids });
    expect(transactionPage).toBeGreaterThan(21);
  });

  it("reconciles newly added provider history before verifying a resumed audit", async () => {
    let transactionPage = 0;
    let sawReconciliation = false;
    const { fetchImpl } = makeFetch([
      (call) => {
        if (!call.url.includes("/transactions?")) return undefined;
        transactionPage += 1;
        if (transactionPage === 22) sawReconciliation = true;
        const page = transactionPage <= 21 ? transactionPage : Number(new URL(call.url).searchParams.get("page") ?? 1);
        return { status: 200, body: { data: [
          { id: `txn_newest_${page}`, customer_id: "ctm_changed", subscription_id: null },
          ...(sawReconciliation && page === 1 ? [{ id: "txn_added_between_batches", customer_id: "ctm_changed", subscription_id: null }] : []),
        ], meta: { pagination: { has_more: page < 21, next: page < 21 ? `https://sandbox-api.paddle.com/transactions?page=${page + 1}` : null } } } };
      },
      (call) => call.url.includes("/subscriptions?")
        ? { status: 200, body: { data: [], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
    ]);
    const ids = Array.from({ length: 21 }, (_, index) => `txn_newest_${index + 1}`);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    const first = await provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_changed", transactionIds: ids, subscriptionIds: [] });
    if (first === false || !("inProgress" in first)) throw new Error("Expected a resumable audit cursor.");
    const resumed = await provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_changed", transactionIds: ids, subscriptionIds: [], cursor: first.cursor });
    expect(resumed).toMatchObject({ inProgress: true, cursor: { reconcile: true } });
    if (resumed === false || !("inProgress" in resumed)) throw new Error("Expected reconciliation cursor.");
    await expect(provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_changed", transactionIds: ids, subscriptionIds: [], cursor: resumed.cursor })).resolves.toBe(false);
  });

  it("rechecks cached subscription ownership when resuming a portal audit", async () => {
    let detailReads = 0;
    const { fetchImpl } = makeFetch([
      (call) => call.url.includes("/transactions?")
        ? { status: 200, body: { data: [{ id: "txn_owned", customer_id: "ctm_revoke", subscription_id: "sub_owned" }], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
      (call) => call.url.includes("/subscriptions?")
        ? { status: 200, body: { data: [{ id: "sub_owned", customer_id: "ctm_revoke" }], meta: { pagination: { has_more: false, next: null } } } }
        : undefined,
      (call) => call.url.endsWith("/subscriptions/sub_owned")
        ? { status: 200, body: { data: { id: "sub_owned", customer_id: ++detailReads === 1 ? "ctm_other" : "ctm_revoke" } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.auditPortalHistory({
      organizationId: "org_123", providerCustomerId: "ctm_revoke", transactionIds: ["txn_owned"], subscriptionIds: ["sub_owned"],
      cursor: {
        phase: "subscriptions",
        nextUrl: "https://sandbox-api.paddle.com/subscriptions?customer_id=ctm_revoke&per_page=100",
        transactionRecords: [{ id: "txn_owned", subscriptionId: "sub_owned" }],
        subscriptionIds: ["sub_owned"],
        reconcile: true,
      },
    })).resolves.toBe(false);
    expect(detailReads).toBe(1);
  });

  it("returns its last completed page when the audit deadline expires before the page limit", async () => {
    let now = 1_000;
    let page = 0;
    const { fetchImpl } = makeFetch([
      (call) => {
        if (!call.url.includes("/transactions?")) return undefined;
        page += 1;
        if (page === 2) now = 32_000;
        return { status: 200, body: { data: [{ id: `txn_clock_${page}`, customer_id: "ctm_clock", subscription_id: null }], meta: { pagination: { has_more: true, next: `https://sandbox-api.paddle.com/transactions?page=${page + 1}` } } } };
      },
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => now);
    const result = await provider.auditPortalHistory({ organizationId: "org_123", providerCustomerId: "ctm_clock", transactionIds: ["txn_clock_1", "txn_clock_2"], subscriptionIds: [] });
    expect(result).toMatchObject({ inProgress: true, cursor: { nextUrl: expect.stringContaining("page=3"), transactionRecords: [{ id: "txn_clock_1" }, { id: "txn_clock_2" }] } });
    expect(page).toBe(2);
  });

  it("returns a resumable detail cursor when the deadline expires during subscription verification", async () => {
    let now = 5_000;
    const { fetchImpl } = makeFetch([
      (call) => {
        if (!call.url.endsWith("/subscriptions/sub_slow")) return undefined;
        now = 36_000;
        throw new DOMException("deadline", "AbortError");
      },
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => now);
    const result = await provider.auditPortalHistory({
      organizationId: "org_123", providerCustomerId: "ctm_slow", transactionIds: ["txn_slow"], subscriptionIds: ["sub_slow"],
      cursor: { phase: "subscriptions", nextUrl: "https://sandbox-api.paddle.com/subscriptions?customer_id=ctm_slow&per_page=100", transactionRecords: [{ id: "txn_slow", subscriptionId: "sub_slow" }], subscriptionIds: ["sub_slow"], reconcile: true, detailIndex: 0 },
    });
    expect(result).toMatchObject({ inProgress: true, cursor: { detailIndex: 0, subscriptionIds: ["sub_slow"] } });
  });

  it("accepts a customer tagged for the same organization without patching it", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/customers/ctm_bound")
          ? {
              status: 200,
              body: {
                data: {
                  id: "ctm_bound",
                  custom_data: {
                    organization_id: "org_123",
                    billing_history_organization_id: "org_123",
                    note: "keep",
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.ensureCustomerBound({
        organizationId: "org_123",
        providerCustomerId: "ctm_bound",
        attributableCustomerIds: [],
      }),
    ).resolves.toEqual({
      status: "bound",
      providerCustomerId: "ctm_bound",
      taggedOrganizationId: "org_123",
    });
    expect(findCall(calls, "PATCH", "/customers/")).toBeUndefined();
  });

  it("reports a customer tagged for another organization and never patches it", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/customers/ctm_foreign")
          ? {
              status: 200,
              body: {
                data: {
                  id: "ctm_foreign",
                  custom_data: { organization_id: "org_456", note: "keep" },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.ensureCustomerBound({
        organizationId: "org_123",
        providerCustomerId: "ctm_foreign",
        attributableCustomerIds: ["ctm_foreign"],
      }),
    ).resolves.toEqual({
      status: "foreign",
      providerCustomerId: "ctm_foreign",
      taggedOrganizationId: "org_456",
    });
    expect(findCall(calls, "PATCH", "/customers/")).toBeUndefined();
  });

  it("backfills a uniquely attributable legacy customer without wiping custom data", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/customers/ctm_legacy")
          ? {
              status: 200,
              body: {
                data: {
                  id: "ctm_legacy",
                  custom_data: { note: "keep", region: "EU" },
                },
              },
            }
          : undefined,
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/customers/ctm_legacy")
          ? { status: 200, body: { data: { id: "ctm_legacy" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.ensureCustomerBound({
        organizationId: "org_123",
        providerCustomerId: "ctm_legacy",
        attributableCustomerIds: ["ctm_legacy"],
      }),
    ).resolves.toEqual({
      status: "bound",
      providerCustomerId: "ctm_legacy",
      taggedOrganizationId: "org_123",
    });
    expect(findCall(calls, "PATCH", "/customers/ctm_legacy")?.body).toEqual({
      custom_data: { note: "keep", region: "EU", organization_id: "org_123" },
    });
  });

  it("reports an untagged customer with no unique attribution as ambiguous", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/customers/ctm_ambiguous")
          ? {
              status: 200,
              body: { data: { id: "ctm_ambiguous", custom_data: { note: "keep" } } },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.ensureCustomerBound({
        organizationId: "org_123",
        providerCustomerId: "ctm_ambiguous",
        attributableCustomerIds: ["ctm_other"],
      }),
    ).resolves.toEqual({
      status: "ambiguous",
      providerCustomerId: "ctm_ambiguous",
      taggedOrganizationId: null,
    });
    expect(findCall(calls, "PATCH", "/customers/")).toBeUndefined();
  });

  it("reports a missing customer as ambiguous", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/customers/ctm_missing")
          ? { status: 404, body: { error: { code: "not_found" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.ensureCustomerBound({
        organizationId: "org_123",
        providerCustomerId: "ctm_missing",
        attributableCustomerIds: ["ctm_missing"],
      }),
    ).resolves.toEqual({
      status: "ambiguous",
      providerCustomerId: "ctm_missing",
      taggedOrganizationId: null,
    });
    expect(findCall(calls, "PATCH", "/customers/")).toBeUndefined();
  });
});

describe("previewPlanChange", () => {
  it("uses the explicit balance credit when it differs from the proration summary", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) => call.method === "PATCH" && call.url.endsWith("/preview")
        ? { status: 200, body: { data: {
            immediate_transaction: { details: { totals: { grand_total: "0", credit_to_balance: "5000", currency_code: "USD" } } },
            next_transaction: null,
            update_summary: { result: { action: "credit", amount: "9798", currency_code: "USD" } },
          } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.previewPlanChange({
      providerSubscriptionId: "sub_1", plan: "team", interval: "month", extraSeats: 0,
    })).resolves.toMatchObject({ creditToBalance: 5000, creditKind: "balance" });
  });

  it("falls back to the summary proration credit when balance credit is zero", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) => call.method === "PATCH" && call.url.endsWith("/preview")
        ? { status: 200, body: { data: {
            immediate_transaction: { details: { totals: { grand_total: "0", credit_to_balance: "0", currency_code: "USD" } } },
            next_transaction: null,
            update_summary: { result: { action: "credit", amount: "4200", currency_code: "USD" } },
          } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.previewPlanChange({
      providerSubscriptionId: "sub_1", plan: "team", interval: "month", extraSeats: 0,
    })).resolves.toMatchObject({ creditToBalance: 4200, creditKind: "proration" });
  });

  it("normalizes a signed summary credit when no immediate transaction totals exist", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) => call.method === "PATCH" && call.url.endsWith("/preview")
        ? { status: 200, body: { data: {
            immediate_transaction: null,
            next_transaction: null,
            update_summary: { result: { action: "credit", amount: "-9798", currency_code: "USD" } },
            currency_code: "USD",
          } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.previewPlanChange({
      providerSubscriptionId: "sub_1", plan: "team", interval: "month", extraSeats: 0,
    })).resolves.toMatchObject({ amountDueNow: 0, creditToBalance: 9798, currency: "USD" });
  });
  it("reports a yearly to monthly downgrade credit from update_summary", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/preview")
          ? {
              status: 200,
              body: {
                data: {
                  immediate_transaction: {
                    details: { totals: {
                      grand_total: "0",
                      credit_to_balance: "9798",
                      currency_code: "USD",
                    } },
                  },
                  next_transaction: null,
                  update_summary: {
                    credit: { amount: "9798", currency_code: "USD" },
                    charge: { amount: "0", currency_code: "USD" },
                    result: { action: "credit", amount: "9798", currency_code: "USD" },
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.previewPlanChange({
      providerSubscriptionId: "sub_1",
      plan: "team",
      interval: "month",
      extraSeats: 0,
    })).resolves.toMatchObject({ amountDueNow: 0, creditToBalance: 9798, currency: "USD" });
  });

  it("reports a 4 to 1 extra seat reduction credit from update_summary", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/preview")
          ? {
              status: 200,
              body: {
                data: {
                  immediate_transaction: {
                    details: { totals: {
                      grand_total: "0",
                      credit_to_balance: "22537",
                      currency_code: "USD",
                    } },
                  },
                  next_transaction: null,
                  update_summary: {
                    credit: { amount: "22537", currency_code: "USD" },
                    charge: { amount: "0", currency_code: "USD" },
                    result: { action: "credit", amount: "22537", currency_code: "USD" },
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.previewPlanChange({
      providerSubscriptionId: "sub_1",
      plan: "team",
      interval: "year",
      extraSeats: 1,
    })).resolves.toMatchObject({ amountDueNow: 0, creditToBalance: 22537, currency: "USD" });
  });

  it("uses tax-inclusive grand_total after existing customer credits for an upgrade charge", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) => call.method === "PATCH" && call.url.endsWith("/preview")
        ? { status: 200, body: { data: {
            immediate_transaction: { details: { totals: {
              grand_total: "8100", currency_code: "USD", credit_to_balance: "2500",
            } } },
            next_transaction: null,
            update_summary: { result: { action: "charge", amount: "10000", currency_code: "USD" } },
          } } }
        : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    await expect(provider.previewPlanChange({
      providerSubscriptionId: "sub_1", plan: "team", interval: "month", extraSeats: 0,
    })).resolves.toMatchObject({ amountDueNow: 8100, creditToBalance: 2500, currency: "USD" });
  });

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
      creditToBalance: 0,
      creditKind: "proration",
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

  it("returns amountDueNow: 0 when immediate_transaction is null", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/preview")
          ? {
              status: 200,
              body: {
                data: {
                  immediate_transaction: null,
                  currency_code: "USD",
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
  });

  it("rejects an omitted immediate_transaction when currency is present", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && call.url.endsWith("/preview")
          ? {
              status: 200,
              body: {
                data: {
                  currency_code: "USD",
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.previewPlanChange({
        providerSubscriptionId: "sub_1",
        plan: "team",
        interval: "month",
        extraSeats: 0,
      }),
    ).rejects.toThrow(new PaddleApiError(200, "invalid_preview_total"));
  });

  it("rejects a present immediate_transaction with missing or non-numeric grand_total", async () => {
    const preview = async (totals: Record<string, unknown>) => {
      const { fetchImpl } = makeFetch([
        pricesRoute(),
        (call) =>
          call.method === "PATCH" && call.url.endsWith("/preview")
            ? {
                status: 200,
                body: {
                  data: {
                    immediate_transaction: { details: { totals } },
                    currency_code: "USD",
                  },
                },
              }
            : undefined,
      ]);
      const provider = new PaddleProvider(CONFIG, fetchImpl);
      return provider.previewPlanChange({
        providerSubscriptionId: "sub_1",
        plan: "team",
        interval: "month",
        extraSeats: 0,
      });
    };

    await expect(preview({ currency_code: "USD" })).rejects.toThrow(
      new PaddleApiError(200, "invalid_preview_total"),
    );
    await expect(preview({ grand_total: "12.50", currency_code: "USD" })).rejects.toThrow(
      new PaddleApiError(200, "invalid_preview_total"),
    );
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
  it("marks dispatch after resolving the catalog and before sending the PATCH", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && !call.url.endsWith("/preview")
          ? { status: 200, body: { data: { id: "sub_1" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);
    const events: string[] = [];

    await provider.changePlan(
      {
        providerSubscriptionId: "sub_1",
        plan: "team",
        interval: "year",
        extraSeats: 5,
      },
      {
        onDispatch: async () => {
          events.push("dispatch");
          expect(findCall(calls, "PATCH", "/subscriptions/sub_1")).toBeUndefined();
        },
      },
    );

    expect(events).toEqual(["dispatch"]);
    expect(findCall(calls, "PATCH", "/subscriptions/sub_1")).toBeDefined();
  });

  it("refuses to send the PATCH when the dispatch deadline has passed at send time", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && !call.url.endsWith("/preview")
          ? { status: 200, body: { data: { id: "sub_1" } } }
          : undefined,
    ]);
    let now = Date.parse("2027-01-15T09:00:00Z");
    const deadline = now + 15 * 60_000;
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => now);

    await expect(
      provider.changePlan(
        {
          providerSubscriptionId: "sub_1",
          plan: "team",
          interval: "year",
          extraSeats: 5,
        },
        {
          deadline,
          onDispatch: async () => {
            // Simulate a worker that pauses after committing the dispatch mark and resumes
            // after the recorded deadline.
            now = deadline + 1_000;
          },
        },
      ),
    ).rejects.toThrow("Paddle request deadline exceeded");

    expect(findCall(calls, "PATCH", "/subscriptions/sub_1")).toBeUndefined();
  });

  it("does not send the PATCH when the dispatch mark fails", async () => {
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "PATCH" && !call.url.endsWith("/preview")
          ? { status: 200, body: { data: { id: "sub_1" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.changePlan(
        {
          providerSubscriptionId: "sub_1",
          plan: "team",
          interval: "year",
          extraSeats: 5,
        },
        {
          onDispatch: async () => {
            throw new Error("dispatch mark failed");
          },
        },
      ),
    ).rejects.toThrow("dispatch mark failed");

    expect(findCall(calls, "PATCH", "/subscriptions/sub_1")).toBeUndefined();
  });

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
    }, { onDispatch: async () => {} });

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
  it("returns Paddle's authenticated general overview URL and scopes the session to the stored subscription", async () => {
    const url = "https://sandbox-customer-portal.paddle.com/login?token=session-secret";
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "POST" && call.url.endsWith("/portal-sessions")
          ? {
              status: 201,
              body: {
                data: {
                  urls: {
                    general: { overview: url },
                    subscriptions: [
                      {
                        id: "sub_2",
                        update_subscription_payment_method:
                          "https://customer-portal.paddle.com/other-card?token=other-secret&subscription_id=sub_2",
                      },
                      {
                        id: "sub_1",
                        update_subscription_payment_method:
                          "https://customer-portal.paddle.com/update-card?action=update_subscription_payment_method&token=secret&subscription_id=sub_1",
                      },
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

    expect(session).toEqual({ url });
    const post = findCall(calls, "POST", "/portal-sessions");
    expect(post?.url).toContain("/customers/ctm_1/portal-sessions");
    expect(post?.body).toEqual({ subscription_ids: ["sub_1"] });
  });

  it("rejects a general overview URL on a foreign host", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "POST" && call.url.endsWith("/portal-sessions")
          ? {
              status: 201,
              body: {
                data: {
                  urls: {
                    general: { overview: "https://customer-portal.example.com/overview?token=secret" },
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.createPortalSession({
        providerCustomerId: "ctm_1",
        providerSubscriptionId: "sub_1",
      }),
    ).rejects.toThrow(new PaddleApiError(200, "missing_portal_url"));
  });

  it("rejects a non-https portal link", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "POST" && call.url.endsWith("/portal-sessions")
          ? {
              status: 201,
              body: {
                data: {
                  urls: {
                    general: { overview: "http://customer-portal.paddle.com/overview?token=secret" },
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.createPortalSession({
        providerCustomerId: "ctm_1",
        providerSubscriptionId: "sub_1",
      }),
    ).rejects.toThrow(new PaddleApiError(200, "missing_portal_url"));
  });

  it("rejects a response without a general overview URL", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "POST" && call.url.endsWith("/portal-sessions")
          ? {
              status: 201,
              body: {
                data: {
                  urls: {
                    subscriptions: [],
                  },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.createPortalSession({
        providerCustomerId: "ctm_1",
        providerSubscriptionId: "sub_1",
      }),
    ).rejects.toThrow(new PaddleApiError(200, "missing_portal_url"));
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
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.updated_at = "2026-12-20T09:00:05.118Z";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshot = await provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w");

    expect(snapshot).toMatchObject({
      providerSubscriptionId: "sub_01hv7x2k9m3n4p5q6r7s8t9v0w",
      organizationId: null,
      originTransactionId: null,
      plan: "team",
      interval: "year",
      extraSeats: 3,
    });
  });

  it("uses updated_at as occurredAt", async () => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.updated_at = "2026-12-20T08:30:00Z";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshot = await provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w");

    expect(snapshot?.occurredAt).toEqual(new Date("2026-12-20T08:30:00Z"));
  });

  it("uses updated_at as revision time and paused_at as pausedAt", async () => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.status = "paused";
    data.paused_at = "2026-12-20T10:00:00Z";
    data.updated_at = "2026-12-21T10:00:00Z";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshot = await provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w");

    expect(snapshot?.occurredAt).toEqual(new Date("2026-12-21T10:00:00Z"));
    expect(snapshot?.pausedAt).toEqual(new Date("2026-12-20T10:00:00Z"));
  });

  it("gives the same occurredAt for repeated reads of an unchanged subscription", async () => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.updated_at = "2026-12-20T08:30:00Z";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    let nowMs = Date.parse("2027-01-15T09:00:00Z");
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => nowMs);

    const first = await provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w");
    nowMs += 60_000;
    const second = await provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w");

    expect(first?.occurredAt).toEqual(new Date("2026-12-20T08:30:00Z"));
    expect(second?.occurredAt).toEqual(first?.occurredAt);
  });

  it.each([
    ["an item price is malformed", "sub_01hv7x2k9m3n4p5q6r7s8t9v0w", true],
    ["another subscription is returned", "sub_other", false],
  ])("reads the lifecycle by identity, status and revision when %s", async (_label, requested, usable) => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.status = "canceled";
    data.updated_at = "2026-12-20T08:30:00Z";
    if (usable) (data.items as Array<Record<string, unknown>>)[0]!.price = { id: "pri_broken" };
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));
    const read = provider.getSubscriptionLifecycle(requested);

    if (usable) {
      await expect(read).resolves.toEqual({
        providerSubscriptionId: requested,
        status: "canceled",
        occurredAt: new Date("2026-12-20T08:30:00Z"),
      });
    } else {
      await expect(read).rejects.toThrow(PaddleApiError);
    }
  });

  it("carries the revision time in customer subscription states", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: "sub_1", status: "canceled", updated_at: "2026-12-20T08:30:00Z" }],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ctm_1")).resolves.toEqual([
      { providerSubscriptionId: "sub_1", status: "canceled", occurredAt: new Date("2026-12-20T08:30:00Z") },
    ]);
  });

  it("fails when updated_at is invalid", async () => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.updated_at = "not-a-date";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    await expect(provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w")).rejects.toThrow(
      new PaddleApiError(200, "missing_revision"),
    );
  });

  it("fails when updated_at is missing", async () => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    delete data.updated_at;
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    await expect(provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w")).rejects.toThrow(
      new PaddleApiError(200, "missing_revision"),
    );
  });

  it("maps a fetched subscription without trusting custom_data organizationId", async () => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.updated_at = "2026-12-20T08:30:00Z";
    const customData = data.custom_data as Record<string, unknown>;
    customData.organizationId = "org_456";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshot = await provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w");
    expect(snapshot?.organizationId).toBeNull();
  });
});

describe("getSubscriptionLifecycle", () => {
  it("returns null on 404", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 404, body: { error: { code: "not_found" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.getSubscriptionLifecycle("sub_missing")).resolves.toBeNull();
  });

  it("reads status and revision even when the items cannot map to a plan", async () => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.status = "canceled";
    data.updated_at = "2026-12-20T08:30:00Z";
    const items = data.items as Array<Record<string, unknown>>;
    items[0]!.price = {
      id: "pri_unmappable",
      unit_price: { amount: "100", currency_code: "USD" },
      custom_data: { item: "base", plan: "unmappable" },
    };
    items.length = 1;
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    await expect(provider.getSubscription("sub_01hv7x2k9m3n4p5q6r7s8t9v0w")).resolves.toBeNull();
    await expect(
      provider.getSubscriptionLifecycle("sub_01hv7x2k9m3n4p5q6r7s8t9v0w"),
    ).resolves.toEqual({
      providerSubscriptionId: "sub_01hv7x2k9m3n4p5q6r7s8t9v0w",
      status: "canceled",
      occurredAt: new Date("2026-12-20T08:30:00Z"),
    });
  });

  it("fails when updated_at is invalid", async () => {
    const data = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    data.updated_at = "not-a-date";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.method === "GET" && call.url.includes("/subscriptions/")
          ? { status: 200, body: { data } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    await expect(
      provider.getSubscriptionLifecycle("sub_01hv7x2k9m3n4p5q6r7s8t9v0w"),
    ).rejects.toThrow(new PaddleApiError(200, "missing_revision"));
  });
});

describe("point read deadlines", () => {
  it("fails point reads past the deadline before fetching", async () => {
    const deadline = 999;
    const { fetchImpl, calls } = makeFetch([pricesRoute()]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => 1_000);
    await provider.loadCatalog();

    await expect(provider.getSubscription("sub_1", { deadline })).rejects.toThrow(
      "Paddle request deadline exceeded",
    );
    await expect(provider.getCheckoutTransaction("txn_1", { deadline })).rejects.toThrow(
      "Paddle request deadline exceeded",
    );
    await expect(provider.getTransactionDetails("txn_1", { deadline })).rejects.toThrow(
      "Paddle request deadline exceeded",
    );
    expect(calls.map((call) => call.url)).toEqual([
      "https://sandbox-api.paddle.com/prices?status=active&per_page=200",
    ]);
  });
});

describe("listSubscriptions", () => {
  it("pages through subscriptions using the last id and configured base URL", async () => {
    const first = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    first.id = "sub_1";
    first.updated_at = "2026-12-20T08:30:00Z";
    const second = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    second.id = "sub_2";
    second.updated_at = "2026-12-20T09:30:00Z";
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.url === "https://sandbox-api.paddle.com/subscriptions?per_page=200&order_by=id[ASC]"
          ? {
              status: 200,
              body: {
                data: [first],
                meta: {
                  pagination: {
                    has_more: true,
                    next: "https://evil.example/subscriptions?after=sub_1",
                  },
                },
              },
            }
          : undefined,
      (call) =>
        call.url ===
        "https://sandbox-api.paddle.com/subscriptions?per_page=200&order_by=id[ASC]&after=sub_1"
          ? {
              status: 200,
              body: { data: [second], meta: { pagination: { has_more: false, next: null } } },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshots = await provider.listSubscriptions();

    expect(snapshots.map((snapshot) => snapshot.providerSubscriptionId)).toEqual(["sub_1", "sub_2"]);
    expect(
      calls
        .filter((call) => call.url.includes("/subscriptions?"))
        .map((call) => call.url),
    ).toEqual([
      "https://sandbox-api.paddle.com/subscriptions?per_page=200&order_by=id[ASC]",
      "https://sandbox-api.paddle.com/subscriptions?per_page=200&order_by=id[ASC]&after=sub_1",
    ]);
    expect(snapshots[0]).toMatchObject({
      providerSubscriptionId: "sub_1",
      organizationId: null,
      originTransactionId: null,
      plan: "team",
      interval: "year",
      extraSeats: 3,
    });
  });

  it("stops pagination when the deadline passes between pages", async () => {
    const deadline = 2_000;
    let nowMs = 1_000;
    const first = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    first.id = "sub_1";
    first.updated_at = "2026-12-20T08:30:00Z";
    const firstUrl =
      "https://sandbox-api.paddle.com/subscriptions?per_page=200&order_by=id[ASC]";
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) => {
        if (call.url !== firstUrl) {
          return undefined;
        }
        nowMs = deadline;
        return {
          status: 200,
          body: {
            data: [first],
            meta: {
              pagination: {
                has_more: true,
                next: firstUrl + "&after=sub_1",
              },
            },
          },
        };
      },
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => nowMs);

    await expect(provider.listSubscriptions({ deadline })).rejects.toThrow(
      new PaddleApiError(200, "incomplete_subscription_list"),
    );
    expect(calls.filter((call) => call.url.includes("/subscriptions?"))).toHaveLength(1);
  });

  it("keeps subscriptions whose custom_data organization binding differs", async () => {
    const valid = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    valid.id = "sub_valid";
    valid.updated_at = "2026-12-20T08:30:00Z";
    const invalid = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    invalid.id = "sub_invalid";
    invalid.updated_at = "2026-12-20T08:31:00Z";
    (invalid.custom_data as Record<string, unknown>).organizationId = "org_456";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.url === "https://sandbox-api.paddle.com/subscriptions?per_page=200&order_by=id[ASC]"
          ? {
              status: 200,
              body: {
                data: [valid, invalid],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshots = await provider.listSubscriptions();

    expect(snapshots.map((snapshot) => snapshot.providerSubscriptionId)).toEqual(["sub_valid", "sub_invalid"]);
    expect(snapshots.map((snapshot) => snapshot.organizationId)).toEqual([null, null]);
  });

  it("skips subscriptions whose revision time is missing or invalid", async () => {
    const valid = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    valid.id = "sub_valid";
    valid.updated_at = "2026-12-20T08:30:00Z";
    const missing = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    missing.id = "sub_missing_revision";
    delete missing.updated_at;
    const invalid = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    invalid.id = "sub_invalid_revision";
    invalid.updated_at = "not-a-date";
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.url === "https://sandbox-api.paddle.com/subscriptions?per_page=200&order_by=id[ASC]"
          ? {
              status: 200,
              body: {
                data: [valid, missing, invalid],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshots = await provider.listSubscriptions();

    expect(snapshots.map((snapshot) => snapshot.providerSubscriptionId)).toEqual(["sub_valid"]);
  });
});

describe("listSubscriptionsByCustomer", () => {
  it("pages through a customer's subscriptions with the customer filter", async () => {
    const first = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    first.id = "sub_1";
    first.updated_at = "2026-12-20T08:30:00Z";
    const second = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    second.id = "sub_2";
    second.updated_at = "2026-12-20T09:30:00Z";
    const firstUrl =
      "https://sandbox-api.paddle.com/subscriptions?customer_id=ct_1&per_page=200&order_by=id[ASC]";
    const secondUrl = firstUrl + "&after=sub_1";
    const { fetchImpl, calls } = makeFetch([
      pricesRoute(),
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [first],
                meta: { pagination: { has_more: true, next: secondUrl } },
              },
            }
          : undefined,
      (call) =>
        call.url === secondUrl
          ? {
              status: 200,
              body: {
                data: [second],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => Date.parse("2027-01-15T09:00:00Z"));

    const snapshots = await provider.listSubscriptionsByCustomer("ct_1");

    expect(snapshots.map((snapshot) => snapshot.providerSubscriptionId)).toEqual(["sub_1", "sub_2"]);
    expect(calls.filter((call) => call.url.includes("/subscriptions?")).map((call) => call.url)).toEqual([
      firstUrl,
      secondUrl,
    ]);
  });

  it("fails when pagination is incomplete", async () => {
    const { fetchImpl } = makeFetch([
      pricesRoute(),
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: "sub_1" }],
                meta: { pagination: { has_more: true, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listSubscriptionsByCustomer("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_subscription_list"),
    );
  });
});

describe("listCustomerSubscriptionStates", () => {
  it("pages through ids and statuses without catalog mapping or revision checks", async () => {
    const unknownItems = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    unknownItems.id = "sub_unknown_items";
    unknownItems.status = "active";
    unknownItems.updated_at = "not-a-date";
    ((unknownItems.items as Record<string, unknown>[])[0].price as Record<string, unknown>).id =
      "pri_unknown";
    const missingRevision = await signedSubscriptionData("subscription-created-team-yearly-3-seats.json");
    missingRevision.id = "sub_missing_revision";
    missingRevision.status = "future_status";
    delete missingRevision.updated_at;
    const firstUrl =
      "https://sandbox-api.paddle.com/subscriptions?customer_id=ct_1&per_page=200&order_by=id[ASC]";
    const secondUrl = firstUrl + "&after=sub_unknown_items";
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [unknownItems],
                meta: { pagination: { has_more: true, next: secondUrl } },
              },
            }
          : undefined,
      (call) =>
        call.url === secondUrl
          ? {
              status: 200,
              body: {
                data: [missingRevision],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const states = await provider.listCustomerSubscriptionStates("ct_1");

    expect(states).toEqual([
      { providerSubscriptionId: "sub_unknown_items", status: "active" },
      { providerSubscriptionId: "sub_missing_revision", status: "future_status" },
    ]);
    expect(calls.map((call) => call.url)).toEqual([firstUrl, secondUrl]);
  });

  it("throws when data is not an array", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: { data: { id: "sub_1", status: "active" } },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "invalid_subscription_list"),
    );
  });

  it("throws when an entity lacks a string id or status", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: {
                data: [
                  { id: "sub_1", status: "active" },
                  { id: "sub_2", status: 7 },
                ],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "invalid_subscription_list"),
    );
  });

  it("throws when pagination is incomplete", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: "sub_1", status: "active" }],
                meta: { pagination: { has_more: true, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_subscription_list"),
    );
  });

  it("throws when pagination has no last id", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: {
                data: [],
                meta: { pagination: { has_more: true, next: "https://example.invalid/next" } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_subscription_list"),
    );
  });

  it("throws when pagination metadata is missing", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: "sub_1", status: "active" }],
                meta: {},
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_subscription_list"),
    );
  });

  it("throws when has_more is not a boolean", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: "sub_1", status: "active" }],
                meta: {
                  pagination: { has_more: "true", next: "https://example.invalid/next" },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_subscription_list"),
    );
  });

  it("throws when the cursor does not advance", async () => {
    const firstUrl =
      "https://sandbox-api.paddle.com/subscriptions?customer_id=ct_1&per_page=200&order_by=id[ASC]";
    const secondUrl = firstUrl + "&after=sub_1";
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [{ id: "sub_1", status: "active" }],
                meta: { pagination: { has_more: true, next: secondUrl } },
              },
            }
          : call.url === secondUrl
            ? {
                status: 200,
                body: {
                  data: [{ id: "sub_1", status: "active" }],
                  meta: { pagination: { has_more: true, next: secondUrl } },
                },
              }
            : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_subscription_list"),
    );
    expect(calls).toHaveLength(2);
  });

  it("throws when the page cap is reached while has_more is true", async () => {
    let page = 0;
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.url.includes("/subscriptions?customer_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: `sub_${++page}`, status: "active" }],
                meta: {
                  pagination: { has_more: true, next: "https://example.invalid/next" },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listCustomerSubscriptionStates("ct_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_subscription_list"),
    );
    expect(calls).toHaveLength(500);
  });
});

describe("getCheckoutTransaction", () => {
  it("maps a checkout transaction", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/transactions/txn_1")
          ? {
              status: 200,
              body: {
                data: {
                  id: "txn_1",
                  status: "completed",
                  subscription_id: "sub_1",
                  customer_id: "ctm_1",
                  checkout: { url: "https://pay.example.com/checkout?_ptxn=txn_1" },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const transaction = await provider.getCheckoutTransaction("txn_1");

    expect(transaction).toEqual({
      status: "completed",
      url: "https://pay.example.com/checkout?_ptxn=txn_1",
      providerSubscriptionId: "sub_1",
      providerCustomerId: "ctm_1",
    });
    expect(findCall(calls, "GET", "/transactions/txn_1")?.url).toBe(
      "https://sandbox-api.paddle.com/transactions/txn_1",
    );
  });

  it("keeps null url and subscription id", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/transactions/txn_1")
          ? { status: 200, body: { data: { status: "draft", subscription_id: null, checkout: null } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.getCheckoutTransaction("txn_1")).resolves.toEqual({
      status: "draft",
      url: null,
      providerSubscriptionId: null,
      providerCustomerId: null,
    });
  });

  it("returns null on 404", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/transactions/txn_missing")
          ? { status: 404, body: { error: { code: "not_found" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.getCheckoutTransaction("txn_missing")).resolves.toBeNull();
  });

  it("fails when the transaction status is missing", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/transactions/txn_1")
          ? { status: 200, body: { data: { subscription_id: "sub_1", checkout: null } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.getCheckoutTransaction("txn_1")).rejects.toThrow(
      new PaddleApiError(200, "missing_transaction_status"),
    );
  });
});

describe("getTransactionDetails", () => {
  it("maps transaction status, customer, subscription, origin, collection mode, and items", async () => {
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/transactions/txn_1")
          ? {
              status: 200,
              body: {
                data: {
                  id: "txn_1",
                  status: "completed",
                  customer_id: "ctm_1",
                  subscription_id: "sub_1",
                  origin: "subscription_payment_method_change",
                  collection_mode: "automatic",
                  items: [
                    { price: { id: "pri_01hvteam_year_base" }, quantity: 1 },
                    { price_id: "pri_01hvteam_year_seat", quantity: 3 },
                  ],
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const details = await provider.getTransactionDetails("txn_1");

    expect(details).toEqual({
      status: "completed",
      providerCustomerId: "ctm_1",
      providerSubscriptionId: "sub_1",
      origin: "subscription_payment_method_change",
      collectionMode: "automatic",
      items: [
        { priceId: "pri_01hvteam_year_base", quantity: 1 },
        { priceId: "pri_01hvteam_year_seat", quantity: 3 },
      ],
    });
    expect(findCall(calls, "GET", "/transactions/txn_1")?.url).toBe(
      "https://sandbox-api.paddle.com/transactions/txn_1",
    );
  });

  it("keeps null customer and subscription ids", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/transactions/txn_1")
          ? {
              status: 200,
              body: {
                data: {
                  status: "ready",
                  customer_id: null,
                  subscription_id: null,
                  items: [],
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.getTransactionDetails("txn_1")).resolves.toEqual({
      status: "ready",
      providerCustomerId: null,
      providerSubscriptionId: null,
      items: [],
    });
  });

  it("returns null on 404", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/transactions/txn_missing")
          ? { status: 404, body: { error: { code: "not_found" } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.getTransactionDetails("txn_missing")).resolves.toBeNull();
  });

  it("fails when transaction status is missing", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.method === "GET" && call.url.endsWith("/transactions/txn_1")
          ? { status: 200, body: { data: { items: [] } } }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.getTransactionDetails("txn_1")).rejects.toThrow(
      new PaddleApiError(200, "missing_transaction_status"),
    );
  });
});

describe("findCustomerTransactionByAttemptId", () => {
  it("finds the matching transaction on a later page", async () => {
    const firstUrl =
      "https://sandbox-api.paddle.com/transactions?customer_id=ctm_1&per_page=30";
    const nextUrl = firstUrl + "&after=txn_2";
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "txn_1",
                    customer_id: "ctm_1",
                    status: "ready",
                    custom_data: { attemptId: "creating_other" },
                  },
                  {
                    id: "txn_2",
                    customer_id: "ctm_1",
                    status: "draft",
                    custom_data: { attemptId: "creating_other" },
                  },
                ],
                meta: { pagination: { has_more: true, next: nextUrl } },
              },
            }
          : undefined,
      (call) =>
        call.url === nextUrl
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "txn_3",
                    customer_id: "ctm_1",
                    subscription_id: "sub_1",
                    status: "completed",
                    origin: "api",
                    custom_data: { attemptId: "creating_attempt" },
                    items: [{ price: { id: "pri_01hvteam_month_base" }, quantity: 1 }],
                  },
                ],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.findCustomerTransactionByAttemptId("ctm_1", "creating_attempt"),
    ).resolves.toEqual({
      providerTransactionId: "txn_3",
      providerCustomerId: "ctm_1",
      providerSubscriptionId: "sub_1",
      status: "completed",
      origin: "api",
      items: [{ priceId: "pri_01hvteam_month_base", quantity: 1 }],
    });
    expect(calls.map((call) => call.url)).toEqual([firstUrl, nextUrl]);
  });

  it("returns null only after a complete list has no matching attempt", async () => {
    const firstUrl =
      "https://sandbox-api.paddle.com/transactions?customer_id=ctm_1&per_page=30";
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "txn_1",
                    customer_id: "ctm_1",
                    status: "ready",
                    custom_data: { attemptId: "creating_other" },
                  },
                ],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.findCustomerTransactionByAttemptId("ctm_1", "creating_attempt"),
    ).resolves.toBeNull();
  });

  it("refuses empty lookup ids instead of treating them as absent", async () => {
    const provider = new PaddleProvider(CONFIG, makeFetch([]).fetchImpl);

    await expect(
      provider.findCustomerTransactionByAttemptId("", "creating_attempt"),
    ).rejects.toThrow(new PaddleApiError(200, "invalid_attempt_lookup"));
    await expect(
      provider.findCustomerTransactionByAttemptId("ctm_1", ""),
    ).rejects.toThrow(new PaddleApiError(200, "invalid_attempt_lookup"));
  });

  it("throws when a matching attempt transaction belongs to another customer", async () => {
    const firstUrl =
      "https://sandbox-api.paddle.com/transactions?customer_id=ctm_1&per_page=30";
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "txn_1",
                    customer_id: "ctm_foreign",
                    status: "ready",
                    origin: "api",
                    custom_data: { attemptId: "creating_attempt" },
                  },
                ],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    let thrown: unknown;
    try {
      await provider.findCustomerTransactionByAttemptId("ctm_1", "creating_attempt");
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PaddleApiError);
    expect(thrown).toMatchObject({
      status: 200,
      code: "transaction_customer_mismatch",
      attemptTransaction: {
        providerTransactionId: "txn_1",
        providerCustomerId: "ctm_foreign",
        status: "ready",
        providerSubscriptionId: null,
      },
    });
  });

  it("ignores renewal transactions that inherit attemptId metadata", async () => {
    const firstUrl =
      "https://sandbox-api.paddle.com/transactions?customer_id=ctm_1&per_page=30";
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "txn_renewal",
                    customer_id: "ctm_1",
                    subscription_id: "sub_renewal",
                    status: "completed",
                    origin: "subscription_renewal",
                    custom_data: { attemptId: "creating_attempt" },
                  },
                ],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.findCustomerTransactionByAttemptId("ctm_1", "creating_attempt"),
    ).resolves.toBeNull();
  });

  it("throws when more than one original purchase matches the attempt", async () => {
    const firstUrl =
      "https://sandbox-api.paddle.com/transactions?customer_id=ctm_1&per_page=30";
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [
                  {
                    id: "txn_a",
                    customer_id: "ctm_1",
                    status: "ready",
                    origin: "api",
                    custom_data: { attemptId: "creating_attempt" },
                  },
                  {
                    id: "txn_b",
                    customer_id: "ctm_1",
                    status: "ready",
                    origin: "api",
                    custom_data: { attemptId: "creating_attempt" },
                  },
                ],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.findCustomerTransactionByAttemptId("ctm_1", "creating_attempt"),
    ).rejects.toThrow(new PaddleApiError(200, "ambiguous_attempt_transaction"));
  });

  it("throws when the transaction list cannot be completed", async () => {
    const firstUrl =
      "https://sandbox-api.paddle.com/transactions?customer_id=ctm_1&per_page=30";
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [],
                meta: { pagination: { has_more: true, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(
      provider.findCustomerTransactionByAttemptId("ctm_1", "creating_attempt"),
    ).rejects.toThrow(new PaddleApiError(200, "incomplete_transaction_list"));
  });
});

describe("expectedCheckoutItems", () => {
  it("maps checkout terms to base and seat price ids", async () => {
    const { fetchImpl } = makeFetch([pricesRoute()]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.expectedCheckoutItems("team", "year", 3)).resolves.toEqual([
      { priceId: "pri_01hvteam_year_base", quantity: 1 },
      { priceId: "pri_01hvteam_year_seat", quantity: 3 },
    ]);
  });

  it("ignores extra seats for plans without seat pricing", async () => {
    const { fetchImpl } = makeFetch([pricesRoute()]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.expectedCheckoutItems("standard", "month", 3)).resolves.toEqual([
      { priceId: "pri_01hvstandard_month_base", quantity: 1 },
    ]);
  });

  it("returns null when the catalog cannot resolve checkout items", async () => {
    const { fetchImpl } = makeFetch([
      (call) => call.url.includes("/prices") ? { status: 200, body: { data: [] } } : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.expectedCheckoutItems("team", "month", 0)).resolves.toBeNull();
  });
});

describe("listSubscriptionTransactionIds", () => {
  it("pages through transactions for a subscription", async () => {
    const firstUrl = "https://sandbox-api.paddle.com/transactions?subscription_id=sub_1&per_page=30";
    const nextUrl = firstUrl + "&after=txn_2";
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [{ id: "txn_1" }, { id: "txn_2" }],
                meta: { pagination: { has_more: true, next: nextUrl } },
              },
            }
          : undefined,
      (call) =>
        call.url === nextUrl
          ? {
              status: 200,
              body: {
                data: [{ id: "txn_3" }],
                meta: { pagination: { has_more: false, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    const ids = await provider.listSubscriptionTransactionIds("sub_1");

    expect(ids).toEqual(["txn_1", "txn_2", "txn_3"]);
    expect(calls.map((call) => call.url)).toEqual([firstUrl, nextUrl]);
  });

  it("stops before the first page request when the deadline has passed", async () => {
    const deadline = 999;
    const { fetchImpl, calls } = makeFetch([]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => 1_000);

    await expect(
      provider.listSubscriptionTransactionIds("sub_1", { deadline }),
    ).rejects.toThrow(new PaddleApiError(200, "incomplete_transaction_list"));
    expect(calls).toHaveLength(0);
  });

  it("fails when pagination is incomplete", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/transactions?subscription_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: "txn_1" }],
                meta: { pagination: { has_more: true, next: null } },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listSubscriptionTransactionIds("sub_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_transaction_list"),
    );
  });

  it("fails when pagination metadata is missing", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/transactions?subscription_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: "txn_1" }],
                meta: {},
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listSubscriptionTransactionIds("sub_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_transaction_list"),
    );
  });

  it("fails when has_more is not a boolean", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/transactions?subscription_id=")
          ? {
              status: 200,
              body: {
                data: [{ id: "txn_1" }],
                meta: {
                  pagination: { has_more: "true", next: "https://example.invalid/next" },
                },
              },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listSubscriptionTransactionIds("sub_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_transaction_list"),
    );
  });

  it("fails when the cursor does not advance", async () => {
    const firstUrl =
      "https://sandbox-api.paddle.com/transactions?subscription_id=sub_1&per_page=30";
    const nextUrl = firstUrl + "&after=txn_2";
    const { fetchImpl, calls } = makeFetch([
      (call) =>
        call.url === firstUrl
          ? {
              status: 200,
              body: {
                data: [{ id: "txn_1" }, { id: "txn_2" }],
                meta: { pagination: { has_more: true, next: nextUrl } },
              },
            }
          : call.url === nextUrl
            ? {
                status: 200,
                body: {
                  data: [{ id: "txn_3" }],
                  meta: { pagination: { has_more: true, next: nextUrl } },
                },
              }
            : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listSubscriptionTransactionIds("sub_1")).rejects.toThrow(
      new PaddleApiError(200, "incomplete_transaction_list"),
    );
    expect(calls).toHaveLength(2);
  });

  it("fails when a transaction has no id", async () => {
    const { fetchImpl } = makeFetch([
      (call) =>
        call.url.includes("/transactions?subscription_id=")
          ? {
              status: 200,
              body: { data: [{}], meta: { pagination: { has_more: false, next: null } } },
            }
          : undefined,
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl);

    await expect(provider.listSubscriptionTransactionIds("sub_1")).rejects.toThrow(
      new PaddleApiError(200, "missing_transaction_id"),
    );
  });
});

describe("scanLastPaidPeriodEnd", () => {
  const pendingCursor = {
    nextAfter: null,
    listComplete: false,
    pendingTransactionIds: ["txn_1"],
    latestEndIso: null,
    pagesFetched: 0,
  };
  const emptyCursor = {
    nextAfter: null,
    listComplete: false,
    pendingTransactionIds: [],
    latestEndIso: null,
    pagesFetched: 0,
  };
  const abortError = () => {
    const error = new Error("request timed out");
    error.name = "AbortError";
    return error;
  };

  it("marks a transaction-read abort retryable before the scan deadline", async () => {
    const { fetchImpl } = makeFetch([
      () => {
        throw abortError();
      },
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => 1_000);

    const result = await provider.scanLastPaidPeriodEnd("sub_1", pendingCursor, { deadline: 5_000 });

    expect(result).toEqual({ status: "partial", cursor: pendingCursor, retryableError: true });
  });

  it("marks a transaction-list abort retryable before the scan deadline", async () => {
    const { fetchImpl } = makeFetch([
      (call) => {
        if (call.url.includes("/transactions?subscription_id=")) throw abortError();
        return undefined;
      },
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => 1_000);

    const result = await provider.scanLastPaidPeriodEnd("sub_1", emptyCursor, { deadline: 5_000 });

    expect(result).toEqual({ status: "partial", cursor: emptyCursor, retryableError: true });
  });

  it("does not mark a request abort retryable once the scan deadline has passed", async () => {
    const deadline = 5_000;
    let nowMs = 1_000;
    const { fetchImpl } = makeFetch([
      (call) => {
        if (call.url.includes("/transactions?subscription_id=")) {
          nowMs = deadline;
          throw abortError();
        }
        return undefined;
      },
    ]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => nowMs);

    const result = await provider.scanLastPaidPeriodEnd("sub_1", emptyCursor, { deadline });

    expect(result).toEqual({ status: "partial", cursor: emptyCursor });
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
    const body = await signedEventBody(
      "subscription-created-team-yearly-3-seats.json",
      (data) => {
        data.updated_at = "2026-12-20T08:30:00Z";
      },
    );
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
      organizationId: null,
      originTransactionId: "txn_01hv7wptq8987qeep44cyrewp9",
      plan: "team",
      interval: "year",
      extraSeats: 3,
    });
    expect(result.snapshot.occurredAt).toEqual(new Date("2026-12-20T08:30:00Z"));
  });

  it("keeps originTransactionId null for subscription.updated", async () => {
    const body = await signedEventBody(
      "subscription-updated-seats-3-to-5.json",
      (data) => {
        data.updated_at = "2027-03-04T10:15:22.118Z";
      },
    );
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const result = await providerWithCatalog().parseWebhook(body, {
      "paddle-signature": header(ts, h1),
    });

    expect(result.kind).toBe("subscription");
    if (result.kind !== "subscription") return;
    expect(result.snapshot.organizationId).toBeNull();
    expect(result.snapshot.originTransactionId).toBeNull();
  });

  it("ignores a subscription event with a missing updated_at", async () => {
    const body = await signedEventBody("subscription-created-team-yearly-3-seats.json");
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const result = await providerWithCatalog().parseWebhook(body, {
      "paddle-signature": header(ts, h1),
    });

    expect(result).toMatchObject({
      kind: "ignored",
      eventId: "evt_01jf8k2m3n4p5q6r7s8t9v0w1",
      type: "subscription.created",
      reason: "invalid",
    });
  });

  it("ignores a subscription event with an invalid updated_at", async () => {
    const body = await signedEventBody(
      "subscription-created-team-yearly-3-seats.json",
      (data) => {
        data.updated_at = "not-a-date";
      },
    );
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const result = await providerWithCatalog().parseWebhook(body, {
      "paddle-signature": header(ts, h1),
    });

    expect(result).toMatchObject({
      kind: "ignored",
      eventId: "evt_01jf8k2m3n4p5q6r7s8t9v0w1",
      type: "subscription.created",
      reason: "invalid",
    });
  });

  it("rejects a bad signature", async () => {
    const body = await signedEventBody("subscription-created-team-yearly-3-seats.json");
    const ts = String(NOW_MS / 1000);
    const h1 = await sign("wrong-secret", ts, body);

    await expect(
      providerWithCatalog().parseWebhook(body, { "paddle-signature": header(ts, h1) }),
    ).rejects.toThrow(WebhookRejected);
  });

  it("maps a subscription event without custom_data as unattributed", async () => {
    const event = fixture<Envelope>("subscription-created-no-org.json");
    event.data.updated_at = "2027-01-15T08:30:00Z";
    const body = new TextEncoder().encode(JSON.stringify(event));
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const result = await providerWithCatalog().parseWebhook(body, {
      "paddle-signature": header(ts, h1),
    });

    expect(result.kind).toBe("subscription");
    if (result.kind !== "subscription") return;
    expect(result.eventId).toBe("evt_01jf8k2m3n4p5q6r7s8t9v0w6");
    expect(result.type).toBe("subscription.created");
    expect(result.snapshot.organizationId).toBeNull();
    expect(result.snapshot.originTransactionId).toBe("txn_01hv7wptq8987qeep44cyrewp9");
  });

  it("maps a subscription event even when custom_data organizationId changed", async () => {
    const body = await signedEventBody(
      "subscription-created-team-yearly-3-seats.json",
      (data) => {
        data.updated_at = "2026-12-20T08:30:00Z";
        (data.custom_data as Record<string, unknown>).organizationId = "org_456";
      },
    );
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const result = await providerWithCatalog().parseWebhook(body, {
      "paddle-signature": header(ts, h1),
    });

    expect(result.kind).toBe("subscription");
    if (result.kind !== "subscription") return;
    expect(result.snapshot.organizationId).toBeNull();
    expect(result.snapshot.originTransactionId).toBe("txn_01hv7wptq8987qeep44cyrewp9");
  });

  it("maps a subscription event without any organization signature", async () => {
    const event = fixture<Envelope>("subscription-created-team-yearly-3-seats.json");
    event.data.updated_at = "2026-12-20T08:30:00Z";
    const body = new TextEncoder().encode(JSON.stringify(event));
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const result = await providerWithCatalog().parseWebhook(body, {
      "paddle-signature": header(ts, h1),
    });

    expect(result.kind).toBe("subscription");
    if (result.kind !== "subscription") return;
    expect(result.snapshot.organizationId).toBeNull();
    expect(result.snapshot.originTransactionId).toBe("txn_01hv7wptq8987qeep44cyrewp9");
  });

  it("verifies a signature and returns the envelope without loading the catalog", async () => {
    const { fetchImpl, calls } = makeFetch([]);
    const provider = new PaddleProvider(CONFIG, fetchImpl, () => NOW_MS);
    const body = await signedEventBody("subscription-created-team-yearly-3-seats.json");
    const ts = String(NOW_MS / 1000);
    const h1 = await sign(CONFIG.webhookSecret, ts, body);

    const envelope = await provider.verifyWebhookEnvelope(body, {
      "paddle-signature": header(ts, h1),
    });

    expect(envelope).toEqual({
      eventId: "evt_01jf8k2m3n4p5q6r7s8t9v0w1",
      type: "subscription.created",
    });
    expect(calls).toEqual([]);
  });

  it("maps a stored payload with the same rules as parseWebhook", async () => {
    const event = fixture<Envelope>("subscription-created-team-yearly-3-seats.json");
    event.data.updated_at = "2026-12-20T08:30:00Z";

    const result = await providerWithCatalog().parseStoredEvent(event);

    expect(result.kind).toBe("subscription");
    if (result.kind !== "subscription") return;
    expect(result.snapshot.originTransactionId).toBe("txn_01hv7wptq8987qeep44cyrewp9");
    expect(result.snapshot.plan).toBe("team");
  });

  it("ignores non-subscription stored payloads and rejects malformed ones", async () => {
    const provider = providerWithCatalog();
    expect(
      await provider.parseStoredEvent({
        event_id: "evt_payment",
        event_type: "transaction.completed",
        occurred_at: "2026-12-20T08:30:00Z",
        data: {},
      }),
    ).toEqual({ kind: "ignored", eventId: "evt_payment", type: "transaction.completed" });
    await expect(provider.parseStoredEvent({})).rejects.toThrow(WebhookRejected);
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


  it("sanitizes unsafe multiline provider error codes", () => {
    expect(new PaddleApiError(400, "bad\ncode").code).toBe("unknown");
  });
});
