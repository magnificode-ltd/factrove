// The billing provider interface from the design doc, adjusted for this repo:
// raw webhook bodies stay Uint8Array (no node: Buffer), headers keep the shape
// Node's HTTP layer produces, and reconciliation and startup catalog checks get
// their own methods. Core never sees this file.
import type { PlanKey } from "../plans.js";

export const BILLING_PROVIDER = Symbol("BILLING_PROVIDER");

export type Interval = "month" | "year";
export type SubStatus = "trialing" | "active" | "past_due" | "paused" | "canceled";
export type ProviderListOptions = { deadline?: number };
export type ChangePlanOptions = {
  // Called immediately before the PATCH. An adapter must not send unless it has resolved: the
  // caller treats a change whose onDispatch never completed as not sent.
  onDispatch: () => Promise<void>;
  // Milliseconds since epoch. The caller fills this from onDispatch (or sets it for a direct
  // call); the adapter refuses to send the PATCH once this deadline passes, so a worker paused
  // after committing the dispatch mark cannot apply a stale change late.
  deadline?: number;
  operationId?: string;
};

export interface SubscriptionSnapshot {
  providerSubscriptionId: string;
  providerCustomerId: string;
  organizationId: string | null; // null until checkout intent attribution
  originTransactionId?: string | null;
  plan: PlanKey;
  interval: Interval;
  status: SubStatus;
  currentPeriodEnd: Date | null;
  cancelAtPeriodEnd: boolean;
  extraSeats: number; // the seat item's quantity; 0 when there is none
  pausedAt?: Date | null;
  occurredAt: Date;
}

export interface PlanChangePreview {
  amountDueNow: number; // minor units, tax included
  creditToBalance: number; // minor units credited to the customer balance
  creditKind?: "balance" | "proration";
  currency: string;
  nextBilledAt: Date | null;
}

export type WebhookResult =
  | { kind: "subscription"; eventId: string; type: string; snapshot: SubscriptionSnapshot }
  | { kind: "ignored"; eventId: string; type: string; reason?: "no_organization" | "unknown_items" | "invalid" };

export type WebhookEnvelope = { eventId: string; type: string };

export interface OfferedPrice {
  plan: PlanKey;
  interval: Interval;
  price: { amount: number; currency: string };
  extraSeatPrice: { amount: number; currency: string } | null;
}

export interface CustomerSubscriptionState {
  providerSubscriptionId: string;
  status: string;
  occurredAt?: Date | null;
}

export interface SubscriptionLifecycle {
  providerSubscriptionId: string;
  status: string;
  occurredAt: Date | null;
}

export interface CheckoutTransaction {
  status: string;
  url: string | null;
  providerSubscriptionId: string | null;
  providerCustomerId?: string | null;
}

export type CustomerBindingStatus = "bound" | "foreign" | "ambiguous";

export interface CustomerBindingResult {
  status: CustomerBindingStatus;
  providerCustomerId: string;
  taggedOrganizationId: string | null;
  historyOrganizationId?: string | null;
}

export type PortalHistoryAuditCursor = {
  phase: "transactions" | "subscriptions";
  nextUrl: string;
  transactionRecords: Array<{ id: string; subscriptionId: string | null }>;
  subscriptionIds: string[];
  reconcile?: boolean;
  detailIndex?: number;
};

export interface TransactionItem {
  priceId: string;
  quantity: number;
}

export interface TransactionDetails {
  status: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  items: TransactionItem[];
  origin?: string | null;
  collectionMode?: string | null;
}

export interface CustomerTransaction {
  providerTransactionId: string;
  status: string;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  origin?: string | null;
  items?: TransactionItem[];
}

export interface CheckoutSessionResult {
  url: string;
  providerTransactionId: string;
  providerCustomerId: string | null;
  items: TransactionItem[];
}

export interface PaidHistoryScanCursor {
  nextAfter: string | null;
  listComplete: boolean;
  pendingTransactionIds: string[];
  latestEndIso: string | null;
  pagesFetched: number;
}

export type PaidHistoryScanStepResult =
  | { status: "complete"; end: Date | null }
  | { status: "partial"; cursor: PaidHistoryScanCursor; retryableError?: boolean };

export interface BillingProvider {
  readonly name: string; // 'paddle'
  createCheckoutSession(i: {
    organizationId: string;
    email: string;
    plan: PlanKey;
    interval: Interval;
    extraSeats: number;
    attemptId: string;
    attributableCustomerIds?: readonly string[];
    onCustomerResolved?: (providerCustomerId: string) => Promise<void>;
    // Must commit before POST /transactions; if it rejects, the transaction POST must not be sent.
    onBeforeTransactionCreate?: () => Promise<void>;
    // Milliseconds since epoch. The caller fills this from onBeforeTransactionCreate; the adapter
    // refuses to send the transaction POST once this deadline passes, so a paused worker cannot
    // send a stale checkout transaction late.
    deadline?: number;
  }): Promise<CheckoutSessionResult>;
  // Checks whether the customer belongs to this organization without writing provider state.
  // An untagged customer is accepted only when attributableCustomerIds establishes unique ownership.
  checkCustomerBound(i: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult>;
  // Verifies the customer is bound to this organization, backfilling the tag when the
  // caller established that legacy attribution is unique.
  ensureCustomerBound(i: {
    organizationId: string;
    providerCustomerId: string;
    attributableCustomerIds: readonly string[];
  }): Promise<CustomerBindingResult>;
  auditPortalHistory?(i: { organizationId: string; providerCustomerId: string; transactionIds: readonly string[]; subscriptionIds: readonly string[]; cursor?: PortalHistoryAuditCursor }): Promise<false | { verified: true; transactionIds: string[]; subscriptionIds: string[] } | { inProgress: true; cursor: PortalHistoryAuditCursor }>;
  previewPlanChange(i: { providerSubscriptionId: string; plan: PlanKey; interval: Interval; extraSeats: number }): Promise<PlanChangePreview>;
  changePlan(
    i: { providerSubscriptionId: string; plan: PlanKey; interval: Interval; extraSeats: number },
    options: ChangePlanOptions,
  ): Promise<void>;
  createPortalSession(i: { providerCustomerId: string; providerSubscriptionId: string }): Promise<{ url: string }>;
  verifyWebhookEnvelope(
    rawBody: Uint8Array,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<WebhookEnvelope>;
  parseWebhook(rawBody: Uint8Array, headers: Record<string, string | string[] | undefined>): Promise<WebhookResult>;
  parseStoredEvent(payload: unknown): Promise<WebhookResult>;
  // Null when the subscription does not exist; reconciliation treats null as a failed check.
  getSubscription(providerSubscriptionId: string, options?: ProviderListOptions): Promise<SubscriptionSnapshot | null>;
  // Null when the subscription does not exist. Reads status and revision without catalog mapping.
  getSubscriptionLifecycle?(providerSubscriptionId: string, options?: ProviderListOptions): Promise<SubscriptionLifecycle | null>;
  // Null when the checkout transaction does not exist.
  getCheckoutTransaction(providerTransactionId: string, options?: ProviderListOptions): Promise<CheckoutTransaction | null>;
  // Finds a transaction created for an attempt within the customer's transactions. Null when none matches.
  findCustomerTransactionByAttemptId?(
    providerCustomerId: string,
    attemptId: string,
    options?: ProviderListOptions,
  ): Promise<CustomerTransaction | null>;
  // Cancels an open checkout transaction. The caller re-reads it to confirm the final status.
  cancelCheckoutTransaction?(providerTransactionId: string, options?: ProviderListOptions): Promise<void>;
  // Null when the transaction does not exist.
  getTransactionDetails(providerTransactionId: string, options?: ProviderListOptions): Promise<TransactionDetails | null>;
  // Null when the catalog cannot resolve the checkout items.
  expectedCheckoutItems(
    plan: PlanKey,
    interval: Interval,
    extraSeats: number,
  ): Promise<TransactionItem[] | null>;
  // All transaction ids for a subscription, following pagination; throws when the list is incomplete.
  listSubscriptionTransactionIds(providerSubscriptionId: string, options?: ProviderListOptions): Promise<string[]>;
  // Latest paid billing period end, or null when none can be determined; throws when the history cannot be verified.
  getLastPaidPeriodEnd?(providerSubscriptionId: string, options?: ProviderListOptions): Promise<Date | null>;
  scanLastPaidPeriodEnd?(providerSubscriptionId: string, cursor: PaidHistoryScanCursor | null, options?: ProviderListOptions): Promise<PaidHistoryScanStepResult>;
  // Lists subscription snapshots so reconciliation can restore missing local rows.
  listSubscriptions?(options?: ProviderListOptions): Promise<SubscriptionSnapshot[]>;
  // Lists a customer's subscription snapshots, paged; throws when the list is incomplete.
  listSubscriptionsByCustomer?(providerCustomerId: string, options?: ProviderListOptions): Promise<SubscriptionSnapshot[]>;
  // Lists a customer's subscription ids and statuses without catalog mapping, paged; throws when incomplete.
  listCustomerSubscriptionStates?(providerCustomerId: string, options?: ProviderListOptions): Promise<CustomerSubscriptionState[]>;
  // The catalog the adapter matched at startup; prices are not in code.
  listOfferedPrices(): Promise<OfferedPrice[]>;
  clientConfig(): { environment: "sandbox" | "production"; clientToken: string };
}

// Thrown for any webhook signature or format failure. The message stays generic:
// it reaches the caller, and details would only help an attacker.
export class WebhookRejected extends Error {
  constructor() {
    super("Webhook rejected");
    this.name = "WebhookRejected";
  }
}
