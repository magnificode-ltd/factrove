// The Paddle HTTP adapter: the only place that talks to the Paddle API. It owns the
// price catalog, checkout, plan changes and webhook parsing, and never touches the
// database. Payload shapes follow .ref/paddle/ and the billing design doc. Nothing
// here logs or echoes API keys, raw bodies or error details.
import type { PlanKey } from "../../plans.js";
import { OFFERED, plans } from "../../plans.js";
import type {
  BillingProvider,
  ChangePlanOptions,
  CheckoutSessionResult,
  CustomerBindingResult,
  CustomerSubscriptionState,
  Interval,
  OfferedPrice,
  PaidHistoryScanCursor,
  PaidHistoryScanStepResult,
  PlanChangePreview,
  ProviderListOptions,
  SubscriptionSnapshot,
  SubscriptionLifecycle,
  TransactionDetails,
  TransactionItem,
  CheckoutTransaction,
  CustomerTransaction,
  WebhookEnvelope,
  WebhookResult,
} from "../billing-provider.js";
import { WebhookRejected } from "../billing-provider.js";
import {
  buildPriceCatalog,
  CatalogMismatch,
  parseEvent,
  subscriptionLifecycle,
  subscriptionRevisionTime,
  toSnapshot,
  type PaddleEvent,
  type PriceCatalog,
} from "./paddle.mapper.js";
import { verifyPaddleSignature } from "./paddle-signature.js";

export type PaddleConfig = {
  environment: "sandbox" | "production";
  apiKey: string;
  webhookSecret: string;
  clientToken: string;
};

// The minimal fetch surface the adapter uses; web and node runtimes both provide it.
export type PaddleFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    redirect?: "manual" | "error" | "follow";
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

const REQUEST_TIMEOUT_MS = 10_000;
const MAX_SUBSCRIPTION_LIST_PAGES = 500;
const MAX_TRANSACTION_LIST_PAGES = 500;
const MAX_PORTAL_AUDIT_PAGES = 20;
const BASE_URLS: Record<PaddleConfig["environment"], string> = {
  sandbox: "https://sandbox-api.paddle.com",
  production: "https://api.paddle.com",
};

// Null when PADDLE_ENVIRONMENT is empty: billing is disabled and no provider is built.
// Throws with a clear message (never containing a secret value) when the environment
// is set but invalid, or a required key is missing.
export function readPaddleConfig(env: Record<string, string | undefined>): PaddleConfig | null {
  const environment = (env.PADDLE_ENVIRONMENT ?? "").trim();
  if (environment === "") {
    return null;
  }
  if (environment !== "sandbox" && environment !== "production") {
    throw new Error("PADDLE_ENVIRONMENT must be 'sandbox' or 'production'");
  }
  const apiKey = (env.PADDLE_API_KEY ?? "").trim();
  const webhookSecret = (env.PADDLE_WEBHOOK_SECRET ?? "").trim();
  const clientToken = (env.PADDLE_CLIENT_TOKEN ?? "").trim();
  if (apiKey === "") {
    throw new Error("PADDLE_API_KEY is required when PADDLE_ENVIRONMENT is set");
  }
  if (webhookSecret === "") {
    throw new Error("PADDLE_WEBHOOK_SECRET is required when PADDLE_ENVIRONMENT is set");
  }
  if (clientToken === "") {
    throw new Error("PADDLE_CLIENT_TOKEN is required when PADDLE_ENVIRONMENT is set");
  }
  return { environment, apiKey, webhookSecret, clientToken };
}

// Thrown for any non-2xx Paddle response. It carries the status and the error code
// only: the response body can name customers or echo request contents, and the key
// must never appear, so neither reaches the message.
function markRequestNotSent<T>(error: T): T {
  if (typeof error === "object" && error !== null) {
    (error as { requestNotSent?: boolean }).requestNotSent = true;
  }
  return error;
}

function deadlineExceededError(): Error {
  return markRequestNotSent(new Error("Paddle request deadline exceeded"));
}

export class PaddleApiError extends Error {
  readonly code: string;

  constructor(
    readonly status: number,
    code: string,
    readonly attemptTransaction?: {
      providerTransactionId: string;
      providerCustomerId: string | null;
      status: string;
      providerSubscriptionId: string | null;
    },
  ) {
    const sanitizedCode = /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : "unknown";
    super(`Paddle API request failed (status ${status}, code ${sanitizedCode})`);
    this.name = "PaddleApiError";
    this.code = sanitizedCode;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(record: Record<string, unknown> | null, name: string): string | null {
  const value = record?.[name];
  return typeof value === "string" && value.length > 0 ? value : null;
}

type CustomerOrganizationTag = {
  tagged: boolean;
  organizationId: string | null;
};

type PaddleCustomer = {
  id: string;
  customData: Record<string, unknown> | null;
  tagged: boolean;
  organizationId: string | null;
};

function customerOrganizationTag(customer: Record<string, unknown>): CustomerOrganizationTag {
  const rawCustomData = customer.custom_data;
  if (rawCustomData === undefined || rawCustomData === null) {
    return { tagged: false, organizationId: null };
  }
  const customData = asRecord(rawCustomData);
  if (customData === null) {
    return { tagged: true, organizationId: null };
  }
  if (!Object.prototype.hasOwnProperty.call(customData, "organization_id")) {
    return { tagged: false, organizationId: null };
  }
  const organizationId = customData.organization_id;
  return {
    tagged: true,
    organizationId:
      typeof organizationId === "string" && organizationId.length > 0 ? organizationId : null,
  };
}

function requirePagination(raw: Record<string, unknown>, code: string): Record<string, unknown> {
  const pagination = asRecord(asRecord(raw.meta)?.pagination);
  if (pagination === null || typeof pagination.has_more !== "boolean") {
    throw new PaddleApiError(200, code);
  }
  return pagination;
}

function cursorAfter(url: string): string | null {
  try {
    return new URL(url).searchParams.get("after");
  } catch {
    return null;
  }
}

function isDeadlineOrAbortError(error: unknown): boolean {
  const candidate =
    typeof error === "object" && error !== null
      ? (error as { name?: unknown; message?: unknown })
      : null;
  const name = typeof candidate?.name === "string" ? candidate.name : "";
  const message =
    typeof candidate?.message === "string"
      ? candidate.message
      : typeof error === "string"
        ? error
        : "";
  return name === "AbortError" || /deadline|abort/i.test(message);
}

function isRetryableScanError(error: unknown): boolean {
  return (
    error instanceof PaddleApiError &&
    (error.status === 429 || error.status === 408 || error.status >= 500)
  ) || !(error instanceof PaddleApiError);
}

const PORTAL_HOSTNAMES = [
  "customer-portal.paddle.com",
  "sandbox-customer-portal.paddle.com",
];

function portalSessionUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new PaddleApiError(200, "missing_portal_url");
  }
  if (parsed.protocol !== "https:" || !PORTAL_HOSTNAMES.includes(parsed.hostname)) {
    throw new PaddleApiError(200, "missing_portal_url");
  }
  return parsed.toString();
}

// Paddle wraps single-entity responses in "data"; list responses too. Unwrap once,
// defensively, so a bare payload also works.
function unwrapData(raw: Record<string, unknown>): Record<string, unknown> {
  return asRecord(raw.data) ?? raw;
}

function transactionItems(rawItems: unknown): TransactionItem[] {
  if (!Array.isArray(rawItems)) {
    throw new PaddleApiError(200, "missing_transaction_items");
  }
  return rawItems.map((entry) => {
    const item = asRecord(entry);
    const price = asRecord(item?.price);
    const priceId =
      stringField(price, "id") ?? stringField(price, "price_id") ?? stringField(item, "price_id");
    const quantity = item?.quantity;
    if (priceId === null || typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 0) {
      throw new PaddleApiError(200, "invalid_transaction_item");
    }
    return { priceId, quantity };
  });
}

function optionalTransactionItems(record: Record<string, unknown>): TransactionItem[] | undefined {
  if (record.items === undefined) {
    return undefined;
  }
  return transactionItems(record.items);
}

// Plain class, not a Nest provider: the billing module builds it in a useFactory with
// the Paddle config, so its constructor takes values, not injection tokens.
export class PaddleProvider implements BillingProvider {
  readonly name = "paddle";

  private readonly baseUrl: string;
  private catalog: PriceCatalog | null = null;
  private catalogLoad: Promise<PriceCatalog> | null = null;

  constructor(
    private readonly config: PaddleConfig,
    private readonly fetchImpl: PaddleFetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {
    this.baseUrl = BASE_URLS[config.environment];
  }

  // Loads the full active price list (following pagination) and matches it against the
  // offered plans. Throws CatalogMismatch when an offered plan lacks a price. The result
  // is kept for later calls; concurrent callers share one in-flight load.
  async loadCatalog(): Promise<PriceCatalog> {
    if (this.catalogLoad === null) {
      this.catalogLoad = this.fetchCatalog().catch((error: unknown) => {
        this.catalogLoad = null;
        throw error;
      });
    }
    return this.catalogLoad;
  }

  private async ensureCatalog(): Promise<PriceCatalog> {
    return this.catalog ?? (await this.loadCatalog());
  }

  private async fetchCatalog(): Promise<PriceCatalog> {
    const prices: unknown[] = [];
    let url: string | null = this.baseUrl + "/prices?status=active&per_page=200";
    while (url !== null) {
      const page = asRecord(
        await this.request("GET", url),
      );
      if (Array.isArray(page?.data)) {
        prices.push(...page.data);
      }
      const pagination = asRecord(asRecord(page?.meta)?.pagination);
      const next = stringField(pagination, "next");
      if (pagination?.has_more === true && next !== null) {
        this.validateApiUrl(next);
        url = next;
      } else {
        url = null;
      }
    }
    this.catalog = buildPriceCatalog(prices, OFFERED);
    return this.catalog;
  }

  private validateApiUrl(url: string): void {
    try {
      const parsed = new URL(url);
      const base = new URL(this.baseUrl);
      if (
        parsed.protocol !== "https:" ||
        parsed.origin !== base.origin ||
        parsed.username !== "" ||
        parsed.password !== ""
      ) {
        throw new PaddleApiError(200, "invalid_api_url");
      }
    } catch (error) {
      if (error instanceof PaddleApiError) throw error;
      throw new PaddleApiError(200, "invalid_api_url");
    }
  }

  private async request(
    method: string,
    url: string,
    body?: unknown,
    options?: ProviderListOptions,
  ): Promise<Record<string, unknown>> {
    try {
      this.validateApiUrl(url);
    } catch (error) {
      throw markRequestNotSent(error);
    }
    const controller = new AbortController();
    const deadline = options?.deadline;
    const remainingMs = deadline === undefined ? REQUEST_TIMEOUT_MS : deadline - this.clock();
    if (remainingMs <= 0) {
      controller.abort();
      throw deadlineExceededError();
    }
    const timer = setTimeout(
      () => controller.abort(),
      Math.min(REQUEST_TIMEOUT_MS, remainingMs),
    );
    try {
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          "Content-Type": "application/json",
        },
        redirect: "error",
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        throw await this.toApiError(response);
      }
      return asRecord(await response.json()) ?? {};
    } finally {
      clearTimeout(timer);
    }
  }

  // Reads only the error code from a failure body; detail fields can quote request
  // contents, so they are dropped. A non-JSON body still yields the status.
  private async toApiError(response: {
    status: number;
    json(): Promise<unknown>;
  }): Promise<PaddleApiError> {
    let code = "unknown";
    try {
      const parsed = asRecord(await response.json());
      const errorCode = stringField(asRecord(parsed?.error), "code");
      if (errorCode !== null && /^[A-Za-z0-9_.-]{1,64}$/.test(errorCode)) {
        code = errorCode;
      }
    } catch {
      // Keep the default code; the status is all we can report.
    }
    return new PaddleApiError(response.status, code);
  }

  // The complete item list for a plan change or checkout: the base price at quantity 1,
  // plus the seat price when extra seats are requested and the plan allows them.
  private async buildItems(
    plan: PlanKey,
    interval: Interval,
    extraSeats: number,
  ): Promise<{ price_id: string; quantity: number }[]> {
    const catalog = await this.ensureCatalog();
    const base = catalog.base.get(`${plan}:${interval}`);
    if (base === undefined) {
      throw new CatalogMismatch([`${plan}:${interval}:base`]);
    }
    const items: { price_id: string; quantity: number }[] = [
      { price_id: base.id, quantity: 1 },
    ];
    if (extraSeats > 0 && plans[plan].extraSeats) {
      const seat = catalog.seat.get(`${plan}:${interval}`);
      if (seat === undefined) {
        throw new CatalogMismatch([`${plan}:${interval}:seat`]);
      }
      items.push({ price_id: seat.id, quantity: extraSeats });
    }
    return items;
  }

  async expectedCheckoutItems(
    plan: PlanKey,
    interval: Interval,
    extraSeats: number,
  ): Promise<TransactionItem[] | null> {
    try {
      const items = await this.buildItems(plan, interval, extraSeats);
      return items.map((item) => ({ priceId: item.price_id, quantity: item.quantity }));
    } catch (error) {
      if (error instanceof CatalogMismatch) {
        return null;
      }
      throw error;
    }
  }

  async createCheckoutSession(i: {
    organizationId: string;
    email: string;
    plan: PlanKey;
    interval: Interval;
    extraSeats: number;
    attemptId: string;
    attributableCustomerIds?: readonly string[];
    onCustomerResolved?: (providerCustomerId: string) => Promise<void>;
    onBeforeTransactionCreate?: () => Promise<void>;
    deadline?: number;
  }): Promise<CheckoutSessionResult> {
    const items = await this.buildItems(i.plan, i.interval, i.extraSeats);
    const customerId = await this.findOrCreateCustomer(
      i.email,
      i.organizationId,
      i.attributableCustomerIds ?? [],
    );
    // Persisting the customer before creating the transaction lets a lost transaction response be reconciled.
    if (typeof i.onCustomerResolved === "function") {
      await i.onCustomerResolved(customerId);
    }
    // Committing the dispatch mark before the POST distinguishes attempts that may have reached
    // Paddle from attempts that can be retired safely. A failed mark prevents sending the POST.
    if (typeof i.onBeforeTransactionCreate === "function") {
      await i.onBeforeTransactionCreate();
    }
    const deadline = i.deadline;
    if (deadline !== undefined && this.clock() >= deadline) {
      throw deadlineExceededError();
    }
    const raw = await this.request(
      "POST",
      this.baseUrl + "/transactions",
      {
        items,
        customer_id: customerId,
        // Custom data is only a correlation hint for reconciliation, never organization attribution.
        custom_data: { organizationId: i.organizationId, attemptId: i.attemptId },
      },
      deadline === undefined ? undefined : { deadline },
    );
    const data = asRecord(raw.data);
    const providerTransactionId = stringField(data, "id");
    if (providerTransactionId === null) {
      throw new PaddleApiError(200, "missing_transaction_id");
    }
    const url = stringField(asRecord(data?.checkout), "url");
    if (url === null) {
      throw new PaddleApiError(200, "missing_checkout_url");
    }
    return {
      url,
      providerTransactionId,
      providerCustomerId: customerId,
      items: items.map((item) => ({ priceId: item.price_id, quantity: item.quantity })),
    };
  }

  private async findOrCreateCustomer(
    email: string,
    organizationId: string,
    attributableCustomerIds: readonly string[],
  ): Promise<string> {
    const attributable = new Set(attributableCustomerIds);
    const existing = await this.customersByEmail(email);
    const resolved = await this.resolveEmailCustomer(existing, organizationId, attributable);
    if (resolved !== null) {
      return resolved;
    }
    try {
      const created = await this.request("POST", this.baseUrl + "/customers", {
        email,
        // New customer IDs begin with an empty provider history. This durable
        // marker lets the overview portal distinguish them from legacy IDs.
        custom_data: {
          organization_id: organizationId,
          billing_history_organization_id: organizationId,
        },
      });
      const id = stringField(asRecord(created.data), "id");
      if (id === null) {
        throw new PaddleApiError(200, "missing_customer_id");
      }
      return id;
    } catch (error) {
      if (
        error instanceof PaddleApiError &&
        error.status === 409 &&
        error.code === "customer_already_exists"
      ) {
        const raced = await this.customersByEmail(email);
        const resolvedRace = await this.resolveEmailCustomer(raced, organizationId, attributable);
        if (resolvedRace !== null) {
          return resolvedRace;
        }
        throw this.customerConflict();
      }
      throw error;
    }
  }

  private async resolveEmailCustomer(
    customers: readonly PaddleCustomer[],
    organizationId: string,
    attributableCustomerIds: ReadonlySet<string>,
  ): Promise<string | null> {
    const taggedForOrganization = customers.find(
      (customer) =>
        customer.tagged && customer.organizationId === organizationId,
    );
    if (taggedForOrganization !== undefined) {
      return taggedForOrganization.id;
    }
    const taggedForOtherOrganization = customers.filter(
      (customer) => customer.tagged && customer.organizationId !== organizationId,
    );
    if (taggedForOtherOrganization.length > 0) {
      throw this.customerConflict();
    }
    const untagged = customers.filter((customer) => !customer.tagged);
    if (untagged.length === 0) {
      return null;
    }
    if (untagged.length === 1 && attributableCustomerIds.has(untagged[0].id)) {
      await this.bindLegacyCustomer(untagged[0].id, organizationId, untagged[0].customData);
      return untagged[0].id;
    }
    throw this.customerConflict();
  }

  private async customersByEmail(email: string): Promise<PaddleCustomer[]> {
    const page = asRecord(
      await this.request("GET", this.baseUrl + "/customers?email=" + encodeURIComponent(email)),
    );
    if (!Array.isArray(page?.data)) {
      return [];
    }
    const customers: PaddleCustomer[] = [];
    for (const value of page.data) {
      const customer = asRecord(value);
      if (customer === null) {
        continue;
      }
      const id = stringField(customer, "id");
      if (id === null) {
        continue;
      }
      const tag = customerOrganizationTag(customer);
      customers.push({
        id,
        customData: asRecord(customer.custom_data),
        tagged: tag.tagged,
        organizationId: tag.organizationId,
      });
    }
    return customers;
  }

  private customerConflict(): PaddleApiError {
    return new PaddleApiError(409, "customer_email_conflict");
  }

  private async bindLegacyCustomer(
    providerCustomerId: string,
    organizationId: string,
    existingCustomData: Record<string, unknown> | null,
  ): Promise<void> {
    const customData = existingCustomData === null ? {} : { ...existingCustomData };
    customData.organization_id = organizationId;
    await this.request(
      "PATCH",
      `${this.baseUrl}/customers/${encodeURIComponent(providerCustomerId)}`,
      { custom_data: customData },
    );
  }

  private async customerBinding(
    organizationId: string,
    providerCustomerId: string,
    attributableCustomerIds: readonly string[],
    bindLegacy: boolean,
  ): Promise<CustomerBindingResult> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.request(
        "GET",
        `${this.baseUrl}/customers/${encodeURIComponent(providerCustomerId)}`,
      );
    } catch (error) {
      if (error instanceof PaddleApiError && error.status === 404) {
        return {
          status: "ambiguous",
          providerCustomerId,
          taggedOrganizationId: null,
        };
      }
      throw error;
    }
    const customer = unwrapData(raw);
    const tag = customerOrganizationTag(customer);
    if (tag.tagged && tag.organizationId === organizationId) {
      return {
        status: "bound",
        providerCustomerId,
        taggedOrganizationId: tag.organizationId,
      };
    }
    if (tag.tagged) {
      return {
        status: "foreign",
        providerCustomerId,
        taggedOrganizationId: tag.organizationId,
      };
    }
    if (attributableCustomerIds.includes(providerCustomerId)) {
      if (bindLegacy) {
        await this.bindLegacyCustomer(
          providerCustomerId,
          organizationId,
          asRecord(customer.custom_data),
        );
      }
      return {
        status: "bound",
        providerCustomerId,
        taggedOrganizationId: bindLegacy ? organizationId : tag.organizationId,
      };
    }
    return {
      status: "ambiguous",
      providerCustomerId,
      taggedOrganizationId: null,
    };
  }

  // Known server-owned IDs are accepted as before. Older records can also be
  // recovered when Paddle itself carries an exact organization marker.
  async auditPortalHistory(i: { organizationId: string; providerCustomerId: string; transactionIds: readonly string[]; subscriptionIds: readonly string[]; cursor?: import("../billing-provider.js").PortalHistoryAuditCursor }): Promise<false | { verified: true; transactionIds: string[]; subscriptionIds: string[] } | { inProgress: true; cursor: import("../billing-provider.js").PortalHistoryAuditCursor }> {
    const { providerCustomerId, transactionIds: knownTransactionIds, subscriptionIds: knownSubscriptionIds } = i;
    const deadline = this.clock() + 30_000;
    const knownTransactions = new Set(knownTransactionIds);
    const knownSubscriptions = new Set(knownSubscriptionIds);
    const transactionRecords = i.cursor?.transactionRecords ?? [];
    const auditedSubscriptions = new Set(i.cursor?.subscriptionIds ?? []);
    let phase = i.cursor?.phase ?? "transactions";
    let reconciling = i.cursor?.reconcile === true;
    let detailIndex = i.cursor?.detailIndex;
    let url = i.cursor?.nextUrl ?? `${this.baseUrl}/transactions?customer_id=${encodeURIComponent(providerCustomerId)}&per_page=100`;
    const initialTransactionsUrl = `${this.baseUrl}/transactions?customer_id=${encodeURIComponent(providerCustomerId)}&per_page=100`;
    const inProgress = (): { inProgress: true; cursor: import("../billing-provider.js").PortalHistoryAuditCursor } => ({
      inProgress: true,
      cursor: { phase, nextUrl: url, transactionRecords, subscriptionIds: [...auditedSubscriptions], reconcile: reconciling, ...(detailIndex === undefined ? {} : { detailIndex }) },
    });
    if (detailIndex !== undefined) {
      const ids = [...auditedSubscriptions];
      for (let index = detailIndex; index < ids.length; index += 1) {
        try {
          const current = unwrapData(await this.request("GET", `${this.baseUrl}/subscriptions/${encodeURIComponent(ids[index]!)}`, undefined, { deadline }));
          if (stringField(current, "id") !== ids[index] || stringField(current, "customer_id") !== providerCustomerId) return false;
        } catch (error) {
          if (error instanceof PaddleApiError && error.status === 404) return false;
          if (isDeadlineOrAbortError(error)) { detailIndex = index; return inProgress(); }
          throw error;
        }
      }
      detailIndex = undefined;
      const auditedTransactions = new Set<string>();
      for (const transaction of transactionRecords) {
        if (knownTransactions.has(transaction.id) || (transaction.subscriptionId !== null && auditedSubscriptions.has(transaction.subscriptionId))) {
          auditedTransactions.add(transaction.id);
        } else return false;
      }
      return { verified: true, transactionIds: [...auditedTransactions], subscriptionIds: [...auditedSubscriptions] };
    }
    for (let page = 0; page < MAX_PORTAL_AUDIT_PAGES; page += 1) {
      let raw: Record<string, unknown>;
      try {
        raw = await this.request("GET", url, undefined, { deadline });
      } catch (error) {
        if (isDeadlineOrAbortError(error)) return inProgress();
        throw error;
      }
      if (!Array.isArray(raw.data)) throw new PaddleApiError(200, phase === "transactions" ? "invalid_transaction_list" : "invalid_subscription_list");
      for (const value of raw.data) {
        const record = asRecord(value);
        if (record === null) return false;
        const id = stringField(record, "id");
        if (id === null || stringField(record, "customer_id") !== providerCustomerId) return false;
        if (phase === "transactions") {
          transactionRecords.push({ id, subscriptionId: stringField(record, "subscription_id") });
        } else if (knownSubscriptions.has(id)) {
          auditedSubscriptions.add(id);
        } else return false;
      }
      const pagination = requirePagination(raw, phase === "transactions" ? "incomplete_transaction_list" : "incomplete_subscription_list");
      if (pagination.has_more) {
        const next = stringField(pagination, "next");
        if (next === null) throw new PaddleApiError(200, "incomplete_transaction_list");
        this.validateApiUrl(next);
        url = next;
      } else if (phase === "transactions") {
        phase = "subscriptions";
        url = `${this.baseUrl}/subscriptions?customer_id=${encodeURIComponent(providerCustomerId)}&per_page=100`;
      } else {
        if (!reconciling) {
          // The first pass can span multiple calls. Start again from the newest
          // provider records before trusting its cached results.
          reconciling = true;
          phase = "transactions";
          url = initialTransactionsUrl;
          continue;
        }
        // Paddle pages are ordered newest first and are not snapshot-isolated.
        // Re-read both heads after the complete scans; a new provider-only row
        // arriving behind a checkpoint changes the head and invalidates the view.
        try {
          const [transactionHead, subscriptionHead] = await Promise.all([
            this.request("GET", initialTransactionsUrl, undefined, { deadline }),
            this.request("GET", `${this.baseUrl}/subscriptions?customer_id=${encodeURIComponent(providerCustomerId)}&per_page=100`, undefined, { deadline }),
          ]);
          const txData = Array.isArray(transactionHead.data) ? transactionHead.data : [];
          const subData = Array.isArray(subscriptionHead.data) ? subscriptionHead.data : [];
          const firstTx = txData.length > 0 ? stringField(asRecord(txData[0]) ?? {}, "id") : null;
          const firstSub = subData.length > 0 ? stringField(asRecord(subData[0]) ?? {}, "id") : null;
          if (firstTx !== (transactionRecords[0]?.id ?? null) || firstSub !== ([...auditedSubscriptions][0] ?? null)) return false;
        } catch (error) {
          if (isDeadlineOrAbortError(error)) return inProgress();
          throw error;
        }
        // Cached and newly observed subscription IDs must still belong to this
        // customer at the time the portal token is issued.
        detailIndex = 0;
        return this.auditPortalHistory({ ...i, cursor: { phase, nextUrl: url, transactionRecords, subscriptionIds: [...auditedSubscriptions], reconcile: reconciling, detailIndex } });
      }
    }
    return inProgress();
  }

  async checkCustomerBound(i: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult> {
    return this.customerBinding(
      i.organizationId,
      i.providerCustomerId,
      i.attributableCustomerIds,
      false,
    );
  }

  async ensureCustomerBound(i: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult> {
    return this.customerBinding(
      i.organizationId,
      i.providerCustomerId,
      i.attributableCustomerIds,
      true,
    );
  }

  async previewPlanChange(i: {
    providerSubscriptionId: string;
    plan: PlanKey;
    interval: Interval;
    extraSeats: number;
  }): Promise<PlanChangePreview> {
    const items = await this.buildItems(i.plan, i.interval, i.extraSeats);
    const raw = await this.request(
      "PATCH",
      `${this.baseUrl}/subscriptions/${encodeURIComponent(i.providerSubscriptionId)}/preview`,
      { items, proration_billing_mode: "prorated_immediately" },
    );
    const data = unwrapData(raw);
    const immediate = asRecord(data.immediate_transaction);
    const next = asRecord(data.next_transaction);
    const immediateTotals = asRecord(asRecord(immediate?.details)?.totals);
    const grandTotal = stringField(immediateTotals, "grand_total");
    const summaryResult = asRecord(asRecord(data.update_summary)?.result);
    const summaryAction = stringField(summaryResult, "action");
    const summaryAmount = stringField(summaryResult, "amount");
    const creditToBalance = stringField(immediateTotals, "credit_to_balance") ??
      stringField(asRecord(asRecord(data.update_summary)?.result), "credit_to_balance");
    if (data.immediate_transaction === undefined) {
      throw new PaddleApiError(200, "invalid_preview_total");
    }
    let amountDueNow = 0;
    if (data.immediate_transaction !== null) {
      if (immediate === null || grandTotal === null || !/^-?\d+$/.test(grandTotal)) {
        throw new PaddleApiError(200, "invalid_preview_total");
      }
      amountDueNow = Number.parseInt(grandTotal, 10);
    }
    let prorationCredit = 0;
    if (summaryAction !== null) {
      if (
        (summaryAction !== "credit" && summaryAction !== "charge") ||
        summaryAmount === null ||
        !/^-?\d+$/.test(summaryAmount)
      ) {
        throw new PaddleApiError(200, "invalid_preview_total");
      }
      if (summaryAction === "credit") prorationCredit = Math.abs(Number.parseInt(summaryAmount, 10));
    }
    const parsedBalanceCredit = creditToBalance !== null && /^\d+$/.test(creditToBalance)
      ? Number.parseInt(creditToBalance, 10)
      : 0;
    const hasBalanceCredit = parsedBalanceCredit > 0;
    const creditAmount = hasBalanceCredit ? parsedBalanceCredit : prorationCredit;
    const currency =
      stringField(immediateTotals, "currency_code") ??
      stringField(asRecord(asRecord(next?.details)?.totals), "currency_code") ??
      stringField(data, "currency_code");
    if (currency === null) {
      throw new PaddleApiError(200, "missing_currency");
    }
    const startsAt =
      stringField(asRecord(asRecord(next)?.billing_period), "starts_at") ??
      stringField(data, "next_billed_at");
    return {
      amountDueNow,
      creditToBalance: creditAmount,
      creditKind: hasBalanceCredit ? "balance" : "proration",
      currency,
      nextBilledAt: startsAt === null ? null : new Date(startsAt),
    };
  }

  async changePlan(
    i: {
      providerSubscriptionId: string;
      plan: PlanKey;
      interval: Interval;
      extraSeats: number;
    },
    options: ChangePlanOptions,
  ): Promise<void> {
    let items: { price_id: string; quantity: number }[];
    try {
      items = await this.buildItems(i.plan, i.interval, i.extraSeats);
    } catch (error) {
      // Catalog resolution happens before dispatch, so no PATCH was sent.
      throw markRequestNotSent(error);
    }
    // Resolve the catalog before committing dispatch, and do not send the PATCH when the dispatch
    // mark fails: the reservation must still belong to this operation when the request is sent.
    await options.onDispatch();
    const deadline = options.deadline;
    // Enforce the recorded dispatch deadline immediately before sending. A worker paused after
    // committing the dispatch mark may resume after another instance replaced the reservation.
    if (deadline !== undefined && this.clock() >= deadline) {
      throw deadlineExceededError();
    }
    await this.request(
      "PATCH",
      `${this.baseUrl}/subscriptions/${encodeURIComponent(i.providerSubscriptionId)}`,
      { items, proration_billing_mode: "prorated_immediately" },
      deadline === undefined ? undefined : { deadline },
    );
  }

  async createPortalSession(i: {
    providerCustomerId: string;
    providerSubscriptionId: string;
  }): Promise<{ url: string }> {
    const raw = await this.request(
      "POST",
      `${this.baseUrl}/customers/${encodeURIComponent(i.providerCustomerId)}/portal-sessions`,
      { subscription_ids: [i.providerSubscriptionId] },
    );
    const urls = asRecord(unwrapData(raw).urls);
    const url = stringField(asRecord(urls?.general), "overview");
    if (url === null) {
      throw new PaddleApiError(200, "missing_portal_url");
    }
    return { url: portalSessionUrl(url) };
  }

  async getSubscription(providerSubscriptionId: string, options?: ProviderListOptions): Promise<SubscriptionSnapshot | null> {
    const catalog = await this.ensureCatalog();
    let raw: Record<string, unknown>;
    try {
      raw = await this.request(
        "GET",
        `${this.baseUrl}/subscriptions/${encodeURIComponent(providerSubscriptionId)}`,
        undefined,
        options,
      );
    } catch (error) {
      if (error instanceof PaddleApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    const occurredAt = subscriptionRevisionTime(raw.data);
    if (occurredAt === null) {
      throw new PaddleApiError(200, "missing_revision");
    }
    const result = await toSnapshot(raw.data, occurredAt, catalog);
    return result.ok ? result.snapshot : null;
  }

  async getSubscriptionLifecycle(
    providerSubscriptionId: string,
    options?: ProviderListOptions,
  ): Promise<SubscriptionLifecycle | null> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.request(
        "GET",
        `${this.baseUrl}/subscriptions/${encodeURIComponent(providerSubscriptionId)}`,
        undefined,
        options,
      );
    } catch (error) {
      if (error instanceof PaddleApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    const data = unwrapData(raw);
    const lifecycle = subscriptionLifecycle(data);
    if (lifecycle === null || lifecycle.id !== providerSubscriptionId) {
      const revised = !Number.isNaN(Date.parse(stringField(data, "updated_at") ?? ""));
      throw new PaddleApiError(200, revised ? "invalid_subscription_lifecycle" : "missing_revision");
    }
    return {
      providerSubscriptionId,
      status: lifecycle.status,
      occurredAt: lifecycle.occurredAt,
    };
  }

  async cancelCheckoutTransaction(providerTransactionId: string, options?: ProviderListOptions): Promise<void> {
    await this.request(
      "PATCH",
      `${this.baseUrl}/transactions/${encodeURIComponent(providerTransactionId)}`,
      { status: "canceled" },
      options,
    );
  }

  async getCheckoutTransaction(
    providerTransactionId: string,
    options?: ProviderListOptions,
  ): Promise<CheckoutTransaction | null> {
    let raw: Record<string, unknown>;
    try {
      raw = await this.request(
        "GET",
        `${this.baseUrl}/transactions/${encodeURIComponent(providerTransactionId)}`,
        undefined,
        options,
      );
    } catch (error) {
      if (error instanceof PaddleApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
    const transaction = unwrapData(raw);
    const status = stringField(transaction, "status");
    if (status === null) {
      throw new PaddleApiError(200, "missing_transaction_status");
    }
    return {
      status,
      url: stringField(asRecord(transaction.checkout), "url"),
      providerSubscriptionId: stringField(transaction, "subscription_id"),
      providerCustomerId: stringField(transaction, "customer_id"),
    };
  }

  private async fetchTransaction(
    providerTransactionId: string,
    options?: ProviderListOptions,
  ): Promise<Record<string, unknown> | null> {
    try {
      const raw = await this.request(
        "GET",
        `${this.baseUrl}/transactions/${encodeURIComponent(providerTransactionId)}`,
        undefined,
        options,
      );
      return unwrapData(raw);
    } catch (error) {
      if (error instanceof PaddleApiError && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  async getTransactionDetails(
    providerTransactionId: string,
    options?: ProviderListOptions,
  ): Promise<TransactionDetails | null> {
    const transaction = await this.fetchTransaction(providerTransactionId, options);
    if (transaction === null) {
      return null;
    }
    const status = stringField(transaction, "status");
    if (status === null) {
      throw new PaddleApiError(200, "missing_transaction_status");
    }
    const items = transactionItems(transaction.items);
    const origin = stringField(transaction, "origin");
    const collectionMode = stringField(transaction, "collection_mode");
    return {
      status,
      providerCustomerId: stringField(transaction, "customer_id"),
      providerSubscriptionId: stringField(transaction, "subscription_id"),
      items,
      ...(origin === null ? {} : { origin }),
      ...(collectionMode === null ? {} : { collectionMode }),
    };
  }

  async findCustomerTransactionByAttemptId(
    providerCustomerId: string,
    attemptId: string,
    options?: ProviderListOptions,
  ): Promise<CustomerTransaction | null> {
    if (providerCustomerId.length === 0 || attemptId.length === 0) {
      throw new PaddleApiError(200, "invalid_attempt_lookup");
    }
    let url =
      this.baseUrl +
      "/transactions?customer_id=" + encodeURIComponent(providerCustomerId) + "&per_page=30";
    const matches: CustomerTransaction[] = [];
    for (let page = 0; page < MAX_TRANSACTION_LIST_PAGES; page += 1) {
      if (options?.deadline !== undefined && this.clock() >= options.deadline) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      const raw = await this.request("GET", url, undefined, options);
      const entities = raw.data;
      if (!Array.isArray(entities)) {
        throw new PaddleApiError(200, "invalid_transaction_list");
      }
      for (const entity of entities) {
        const record = asRecord(entity);
        if (record === null) {
          throw new PaddleApiError(200, "invalid_transaction_list");
        }
        const id = stringField(record, "id");
        if (id === null) {
          throw new PaddleApiError(200, "missing_transaction_id");
        }
        const customData = asRecord(record.custom_data);
        const correlatedAttemptId = stringField(customData, "attemptId");
        if (correlatedAttemptId !== attemptId) {
          continue;
        }
        // Only the API checkout transaction is the original purchase. Renewals can inherit
        // custom_data, including attemptId, and must never be adopted as the checkout transaction.
        const origin = stringField(record, "origin");
        if (origin !== "api") {
          continue;
        }
        const customerId = stringField(record, "customer_id");
        const status = stringField(record, "status");
        if (status === null) {
          throw new PaddleApiError(200, "missing_transaction_status");
        }
        // custom_data is only a correlation hint; the transaction must belong to the bound customer.
        if (customerId !== providerCustomerId) {
          throw new PaddleApiError(200, "transaction_customer_mismatch", {
            providerTransactionId: id,
            providerCustomerId: customerId,
            status,
            providerSubscriptionId: stringField(record, "subscription_id"),
          });
        }
        matches.push({
          providerTransactionId: id,
          status,
          providerCustomerId: providerCustomerId,
          providerSubscriptionId: stringField(record, "subscription_id"),
          origin: "api",
          items: optionalTransactionItems(record),
        });
        if (matches.length > 1) {
          throw new PaddleApiError(200, "ambiguous_attempt_transaction");
        }
      }
      const pagination = requirePagination(raw, "incomplete_transaction_list");
      if (!pagination.has_more) {
        return matches.length === 0 ? null : matches[0];
      }
      const next = stringField(pagination, "next");
      if (next === null) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      this.validateApiUrl(next);
      const nextCursor = cursorAfter(next);
      if (nextCursor === null || nextCursor === cursorAfter(url)) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      url = next;
    }
    throw new PaddleApiError(200, "incomplete_transaction_list");
  }

  async listSubscriptionTransactionIds(
    providerSubscriptionId: string,
    options?: ProviderListOptions,
  ): Promise<string[]> {
    const ids: string[] = [];
    let url =
      this.baseUrl +
      "/transactions?subscription_id=" + encodeURIComponent(providerSubscriptionId) + "&per_page=30";
    for (let page = 0; page < MAX_TRANSACTION_LIST_PAGES; page += 1) {
      if (options?.deadline !== undefined && this.clock() >= options.deadline) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      const raw = await this.request("GET", url, undefined, options);
      const entities = raw.data;
      if (!Array.isArray(entities)) {
        throw new PaddleApiError(200, "invalid_transaction_list");
      }
      for (const entity of entities) {
        const id = stringField(asRecord(entity), "id");
        if (id === null) {
          throw new PaddleApiError(200, "missing_transaction_id");
        }
        ids.push(id);
      }
      const pagination = requirePagination(raw, "incomplete_transaction_list");
      if (!pagination.has_more) {
        return ids;
      }
      const next = stringField(pagination, "next");
      if (next === null) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      this.validateApiUrl(next);
      const nextCursor = cursorAfter(next);
      if (nextCursor === null || nextCursor === cursorAfter(url)) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      url = next;
    }
    throw new PaddleApiError(200, "incomplete_transaction_list");
  }

  async getLastPaidPeriodEnd(
    providerSubscriptionId: string,
    options?: ProviderListOptions,
  ): Promise<Date | null> {
    const transactionIds = await this.listSubscriptionTransactionIds(providerSubscriptionId, options);
    let latestEnd: Date | null = null;
    for (const transactionId of transactionIds) {
      if (options?.deadline !== undefined && this.clock() >= options.deadline) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      const transaction = await this.fetchTransaction(transactionId, options);
      if (transaction === null) {
        throw new PaddleApiError(200, "missing_transaction");
      }
      const status = stringField(transaction, "status");
      if (status === null) {
        throw new PaddleApiError(200, "missing_transaction_status");
      }
      if (status !== "completed" && status !== "paid") {
        continue;
      }
      if (stringField(transaction, "subscription_id") !== providerSubscriptionId) {
        continue;
      }
      const billingPeriod = asRecord(transaction.billing_period);
      const endsAt = stringField(billingPeriod, "ends_at");
      if (endsAt === null) {
        throw new PaddleApiError(200, "missing_billing_period_end");
      }
      const parsedEnd = new Date(endsAt);
      if (!Number.isFinite(parsedEnd.getTime())) {
        throw new PaddleApiError(200, "invalid_billing_period_end");
      }
      if (latestEnd === null || parsedEnd.getTime() > latestEnd.getTime()) {
        latestEnd = parsedEnd;
      }
    }
    return latestEnd;
  }

  async scanLastPaidPeriodEnd(
    providerSubscriptionId: string,
    cursor: PaidHistoryScanCursor | null,
    options?: ProviderListOptions,
  ): Promise<PaidHistoryScanStepResult> {
    const scanCursor: PaidHistoryScanCursor =
      cursor === null
        ? {
            nextAfter: null,
            listComplete: false,
            pendingTransactionIds: [],
            latestEndIso: null,
            pagesFetched: 0,
          }
        : {
            nextAfter: cursor.nextAfter,
            listComplete: cursor.listComplete,
            pendingTransactionIds: [...cursor.pendingTransactionIds],
            latestEndIso: cursor.latestEndIso,
            pagesFetched: cursor.pagesFetched,
          };
    const deadlineReached = () =>
      options?.deadline !== undefined && this.clock() >= options.deadline;
    let latestEndMs =
      scanCursor.latestEndIso === null ? null : Date.parse(scanCursor.latestEndIso);
    if (latestEndMs !== null && !Number.isFinite(latestEndMs)) {
      throw new PaddleApiError(200, "invalid_billing_period_end");
    }

    while (true) {
      while (scanCursor.pendingTransactionIds.length > 0) {
        if (deadlineReached()) {
          return { status: "partial", cursor: scanCursor };
        }
        const transactionId = scanCursor.pendingTransactionIds[0];
        let transaction: Record<string, unknown> | null;
        try {
          transaction = await this.fetchTransaction(transactionId, options);
        } catch (error) {
          if (deadlineReached()) {
            return { status: "partial", cursor: scanCursor };
          }
          if (isDeadlineOrAbortError(error) || isRetryableScanError(error)) {
            return { status: "partial", cursor: scanCursor, retryableError: true };
          }
          throw error;
        }
        if (transaction === null) {
          throw new PaddleApiError(200, "missing_transaction");
        }
        const status = stringField(transaction, "status");
        if (status === null) {
          throw new PaddleApiError(200, "missing_transaction_status");
        }
        if (
          (status === "completed" || status === "paid") &&
          stringField(transaction, "subscription_id") === providerSubscriptionId
        ) {
          const billingPeriod = asRecord(transaction.billing_period);
          const endsAt = stringField(billingPeriod, "ends_at");
          if (endsAt === null) {
            throw new PaddleApiError(200, "missing_billing_period_end");
          }
          const parsedEnd = new Date(endsAt);
          if (!Number.isFinite(parsedEnd.getTime())) {
            throw new PaddleApiError(200, "invalid_billing_period_end");
          }
          if (latestEndMs === null || parsedEnd.getTime() > latestEndMs) {
            latestEndMs = parsedEnd.getTime();
            scanCursor.latestEndIso = parsedEnd.toISOString();
          }
        }
        scanCursor.pendingTransactionIds.shift();
      }

      if (scanCursor.listComplete) {
        return {
          status: "complete",
          end: latestEndMs === null ? null : new Date(latestEndMs),
        };
      }
      if (scanCursor.pagesFetched >= MAX_TRANSACTION_LIST_PAGES) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      if (deadlineReached()) {
        return { status: "partial", cursor: scanCursor };
      }

      const url =
        this.baseUrl +
        "/transactions?subscription_id=" +
        encodeURIComponent(providerSubscriptionId) +
        "&per_page=30" +
        (scanCursor.nextAfter ? "&after=" + encodeURIComponent(scanCursor.nextAfter) : "");
      let raw: Record<string, unknown>;
      try {
        raw = await this.request("GET", url, undefined, options);
      } catch (error) {
        if (deadlineReached()) {
          return { status: "partial", cursor: scanCursor };
        }
        if (isDeadlineOrAbortError(error) || isRetryableScanError(error)) {
          return { status: "partial", cursor: scanCursor, retryableError: true };
        }
        throw error;
      }

      const entities = raw.data;
      if (!Array.isArray(entities)) {
        throw new PaddleApiError(200, "invalid_transaction_list");
      }
      for (const entity of entities) {
        const id = stringField(asRecord(entity), "id");
        if (id === null) {
          throw new PaddleApiError(200, "missing_transaction_id");
        }
        scanCursor.pendingTransactionIds.push(id);
      }
      scanCursor.pagesFetched += 1;

      const pagination = requirePagination(raw, "incomplete_transaction_list");
      if (!pagination.has_more) {
        scanCursor.listComplete = true;
        scanCursor.nextAfter = null;
        continue;
      }
      const next = stringField(pagination, "next");
      if (next === null) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      this.validateApiUrl(next);
      const nextCursor = cursorAfter(next);
      if (nextCursor === null || nextCursor === cursorAfter(url)) {
        throw new PaddleApiError(200, "incomplete_transaction_list");
      }
      scanCursor.nextAfter = nextCursor;
    }
  }

  async listSubscriptions(options?: ProviderListOptions): Promise<SubscriptionSnapshot[]> {
    const catalog = await this.ensureCatalog();
    const snapshots: SubscriptionSnapshot[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_SUBSCRIPTION_LIST_PAGES; page += 1) {
      const url =
        this.baseUrl +
        "/subscriptions?per_page=200&order_by=id[ASC]" +
        (after === null ? "" : `&after=${encodeURIComponent(after)}`);
      if (options?.deadline !== undefined && this.clock() >= options.deadline) {
        throw new PaddleApiError(200, "incomplete_subscription_list");
      }
      const raw = await this.request("GET", url, undefined, options);
      const entities = Array.isArray(raw.data) ? raw.data : [];
      for (const entity of entities) {
        const occurredAt = subscriptionRevisionTime(entity);
        if (occurredAt === null) {
          continue;
        }
        const result = await toSnapshot(entity, occurredAt, catalog);
        if (result.ok) {
          snapshots.push(result.snapshot);
        }
      }
      const pagination = asRecord(asRecord(raw.meta)?.pagination);
      if (pagination?.has_more !== true) {
        break;
      }
      const last = entities.length > 0 ? asRecord(entities[entities.length - 1]) : null;
      const lastId = stringField(last, "id");
      if (lastId === null) {
        break;
      }
      after = lastId;
    }
    return snapshots;
  }

  async listSubscriptionsByCustomer(
    providerCustomerId: string,
    options?: ProviderListOptions,
  ): Promise<SubscriptionSnapshot[]> {
    const catalog = await this.ensureCatalog();
    const snapshots: SubscriptionSnapshot[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_SUBSCRIPTION_LIST_PAGES; page += 1) {
      const url =
        this.baseUrl +
        "/subscriptions?customer_id=" + encodeURIComponent(providerCustomerId) +
        "&per_page=200&order_by=id[ASC]" +
        (after === null ? "" : `&after=${encodeURIComponent(after)}`);
      if (options?.deadline !== undefined && this.clock() >= options.deadline) {
        throw new PaddleApiError(200, "incomplete_subscription_list");
      }
      const raw = await this.request("GET", url, undefined, options);
      const entities = Array.isArray(raw.data) ? raw.data : [];
      for (const entity of entities) {
        const occurredAt = subscriptionRevisionTime(entity);
        if (occurredAt === null) {
          continue;
        }
        const result = await toSnapshot(entity, occurredAt, catalog);
        if (result.ok) {
          snapshots.push(result.snapshot);
        }
      }
      const pagination = asRecord(asRecord(raw.meta)?.pagination);
      if (pagination?.has_more !== true) {
        return snapshots;
      }
      const next = stringField(pagination, "next");
      if (next === null) {
        throw new PaddleApiError(200, "incomplete_subscription_list");
      }
      const last = entities.length > 0 ? asRecord(entities[entities.length - 1]) : null;
      const lastId = stringField(last, "id");
      if (lastId === null) {
        throw new PaddleApiError(200, "incomplete_subscription_list");
      }
      after = lastId;
    }
    throw new PaddleApiError(200, "incomplete_subscription_list");
  }

  async listCustomerSubscriptionStates(
    providerCustomerId: string,
    options?: ProviderListOptions,
  ): Promise<CustomerSubscriptionState[]> {
    const states: CustomerSubscriptionState[] = [];
    let after: string | null = null;
    for (let page = 0; page < MAX_SUBSCRIPTION_LIST_PAGES; page += 1) {
      if (options?.deadline !== undefined && this.clock() >= options.deadline) {
        throw new PaddleApiError(200, "incomplete_subscription_list");
      }
      const url =
        this.baseUrl +
        "/subscriptions?customer_id=" + encodeURIComponent(providerCustomerId) +
        "&per_page=200&order_by=id[ASC]" +
        (after === null ? "" : `&after=${encodeURIComponent(after)}`);
      const raw = await this.request("GET", url, undefined, options);
      if (!Array.isArray(raw.data)) {
        throw new PaddleApiError(200, "invalid_subscription_list");
      }
      const entities = raw.data;
      for (const entity of entities) {
        const record = asRecord(entity);
        const providerSubscriptionId = stringField(record, "id");
        const status = stringField(record, "status");
        if (providerSubscriptionId === null || status === null) {
          throw new PaddleApiError(200, "invalid_subscription_list");
        }
        const updatedAt = new Date(stringField(record, "updated_at") ?? "");
        states.push({
          providerSubscriptionId,
          status,
          ...(Number.isNaN(updatedAt.getTime()) ? {} : { occurredAt: updatedAt }),
        });
      }
      const pagination = requirePagination(raw, "incomplete_subscription_list");
      if (!pagination.has_more) {
        return states;
      }
      const next = stringField(pagination, "next");
      if (next === null) {
        throw new PaddleApiError(200, "incomplete_subscription_list");
      }
      const last = entities.length > 0 ? asRecord(entities[entities.length - 1]) : null;
      const lastId = stringField(last, "id");
      if (lastId === null || lastId === after) {
        throw new PaddleApiError(200, "incomplete_subscription_list");
      }
      after = lastId;
    }
    throw new PaddleApiError(200, "incomplete_subscription_list");
  }

  async listOfferedPrices(): Promise<OfferedPrice[]> {
    const catalog = await this.ensureCatalog();
    const offered: OfferedPrice[] = [];
    for (const plan of OFFERED) {
      for (const interval of ["month", "year"] as const) {
        const base = catalog.base.get(`${plan}:${interval}`);
        if (base === undefined) {
          continue;
        }
        const seat = catalog.seat.get(`${plan}:${interval}`);
        offered.push({
          plan,
          interval,
          price: {
            amount: Number.parseInt(base.unit_price.amount, 10),
            currency: base.unit_price.currency_code,
          },
          extraSeatPrice:
            seat === undefined
              ? null
              : {
                  amount: Number.parseInt(seat.unit_price.amount, 10),
                  currency: seat.unit_price.currency_code,
                },
        });
      }
    }
    return offered;
  }

  clientConfig(): { environment: "sandbox" | "production"; clientToken: string } {
    return { environment: this.config.environment, clientToken: this.config.clientToken };
  }

  private async verifiedEvent(
    rawBody: Uint8Array,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<PaddleEvent> {
    let signature: string | undefined;
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() === "paddle-signature") {
        signature = Array.isArray(value) ? value[0] : value;
        break;
      }
    }
    const verified = await verifyPaddleSignature(
      rawBody,
      signature,
      this.config.webhookSecret,
      this.clock(),
    );
    if (!verified) {
      throw new WebhookRejected();
    }
    let json: unknown;
    try {
      json = JSON.parse(new TextDecoder().decode(rawBody));
    } catch {
      throw new WebhookRejected();
    }
    const event = parseEvent(json);
    if (event === null) {
      throw new WebhookRejected();
    }
    return event;
  }

  private async mapEvent(event: PaddleEvent): Promise<WebhookResult> {
    if (!event.event_type.startsWith("subscription.")) {
      return { kind: "ignored", eventId: event.event_id, type: event.event_type };
    }
    const occurredAt = subscriptionRevisionTime(event.data);
    if (occurredAt === null) {
      return { kind: "ignored", eventId: event.event_id, type: event.event_type, reason: "invalid" };
    }
    const originTransactionId =
      event.event_type === "subscription.created"
        ? stringField(asRecord(event.data), "transaction_id")
        : null;
    const result = await toSnapshot(
      event.data,
      occurredAt,
      await this.ensureCatalog(),
      originTransactionId,
    );
    if (!result.ok) {
      return { kind: "ignored", eventId: event.event_id, type: event.event_type, reason: result.reason };
    }
    return {
      kind: "subscription",
      eventId: event.event_id,
      type: event.event_type,
      snapshot: result.snapshot,
    };
  }

  async verifyWebhookEnvelope(
    rawBody: Uint8Array,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<WebhookEnvelope> {
    const event = await this.verifiedEvent(rawBody, headers);
    return { eventId: event.event_id, type: event.event_type };
  }

  async parseStoredEvent(payload: unknown): Promise<WebhookResult> {
    const event = parseEvent(payload);
    if (event === null) {
      throw new WebhookRejected();
    }
    return this.mapEvent(event);
  }

  async parseWebhook(
    rawBody: Uint8Array,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<WebhookResult> {
    return this.mapEvent(await this.verifiedEvent(rawBody, headers));
  }
}
