// Attribution for provider subscription snapshots whose organization is not yet known.
// Checkout intents are written by the owner checkout route and bound here; custom_data
// from the provider is never trusted. Alerts carry ids only.

import type { Prisma } from "@prisma/client";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import type { AlertDetails } from "./alerts.js";
import { isPlanKey, seatCount } from "./plans.js";
import { countSeatsInUse } from "./plan-entitlements.js";
import { lockOrganization } from "./purge-port.js";
import type { Interval } from "./provider/billing-provider.js";
import type {
  BillingProvider,
  CheckoutTransaction,
  CustomerTransaction,
  ProviderListOptions,
  SubscriptionLifecycle,
  SubscriptionSnapshot,
  TransactionDetails,
  TransactionItem,
} from "./provider/billing-provider.js";

export const CHECKOUT_INTENT_MISMATCH_CONDITION = "subscription.checkout_intent_mismatch";
export const CHECKOUT_INTENT_OPERATOR_STATE = "needs_operator";
// Set by an operator who rejects a quarantined payment; see ee/README.md.
export const CHECKOUT_INTENT_REFUSED_STATE = "refused";
export const CHECKOUT_INTENT_PROVISIONING_UNRESOLVED_STATE = "customer_provisioning_unresolved";
export const CHECKOUT_ATTEMPT_PREFIX = "creating_";
export const LEGACY_SUBSCRIPTION_WITNESS_PREFIX = "legacy-subscription:";
export const CHECKOUT_SEND_DEADLINE_MS = 15 * 60 * 1000;

// Quarantined and refused payments grant nothing, and hold checkout and purge until their
// subscription is confirmed canceled.
export function isHeldCheckoutIntent(status: string): boolean {
  return status === CHECKOUT_INTENT_OPERATOR_STATE || status === CHECKOUT_INTENT_REFUSED_STATE;
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002";
}

function paidTransactionStatus(status: string): boolean {
  return status === "paid" || status === "completed" || status === "billed";
}

function paidAttemptTransactionMismatch(error: unknown): CustomerTransaction | null {
  if (typeof error !== "object" || error === null) {
    return null;
  }
  const record = error as {
    code?: unknown;
    attemptTransaction?: {
      providerTransactionId?: unknown;
      providerCustomerId?: unknown;
      status?: unknown;
      providerSubscriptionId?: unknown;
    };
    providerTransactionId?: unknown;
    providerCustomerId?: unknown;
    status?: unknown;
    providerSubscriptionId?: unknown;
  };
  if (record.code !== "transaction_customer_mismatch") {
    return null;
  }
  const details = record.attemptTransaction ?? record;
  const providerTransactionId = details.providerTransactionId;
  const providerCustomerId = details.providerCustomerId;
  const status = details.status;
  const providerSubscriptionId = details.providerSubscriptionId;
  if (
    typeof providerTransactionId !== "string" ||
    providerTransactionId.length === 0 ||
    typeof status !== "string" ||
    !paidTransactionStatus(status) ||
    (providerCustomerId !== null && typeof providerCustomerId !== "string") ||
    (providerSubscriptionId !== null && typeof providerSubscriptionId !== "string")
  ) {
    return null;
  }
  return {
    providerTransactionId,
    status,
    providerCustomerId: providerCustomerId ?? null,
    providerSubscriptionId,
  };
}

function mismatchedTransactionResolution(
  transaction: CustomerTransaction,
): CreatingAttemptResolution {
  const status = checkoutStatusFromTransaction(transaction.status);
  if (status === "completed") {
    return { kind: "matched", transaction, status, mismatch: true };
  }
  return { kind: "unresolved", reason: "transaction_mismatch" };
}

export function checkoutAttemptTransactionId(): string {
  return CHECKOUT_ATTEMPT_PREFIX + (globalThis as { crypto: { randomUUID(): string } }).crypto.randomUUID();
}

export function isCheckoutAttemptTransactionId(providerTransactionId: string): boolean {
  return providerTransactionId.startsWith(CHECKOUT_ATTEMPT_PREFIX);
}

export function isHistoricalSubscriptionWitnessTransactionId(providerTransactionId: string): boolean {
  return providerTransactionId.startsWith(LEGACY_SUBSCRIPTION_WITNESS_PREFIX);
}

export type AttributionAlert = { condition: string; subjectId: string; details: AlertDetails };

export type SnapshotIntentBinding = {
  intentId: string;
  providerSubscriptionId: string;
};

export type SnapshotAttribution =
  | {
      organizationId: string;
      alert?: undefined;
      binding?: SnapshotIntentBinding;
      retry?: undefined;
    }
  | { organizationId: null; alert?: AttributionAlert; retry?: true };

type IntentDb = Pick<Prisma.TransactionClient, "billingCheckoutIntent" | "subscription" | "billingCustomerOwnership" | "billingVerifiedHistory">;

type IntentRow = {
  id: string;
  organizationId: string;
  providerTransactionId: string;
  providerSubscriptionId: string | null;
  providerCustomerId: string | null;
  plan: string;
  interval: string;
  extraSeats: number;
  expectedItems?: Prisma.JsonValue | null;
  status: string;
};

function sameItems(left: readonly TransactionItem[], right: readonly TransactionItem[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const keys = (items: readonly TransactionItem[]) =>
    items.map((item) => `${item.priceId}\u0000${item.quantity}`).sort();
  const leftKeys = keys(left);
  const rightKeys = keys(right);
  return leftKeys.every((key, index) => key === rightKeys[index]);
}

// undefined marks a legacy intent with no stored items; null marks an unusable stored value.
function storedExpectedItems(value: Prisma.JsonValue | null | undefined): TransactionItem[] | null | undefined {
  if (value === null || value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return null;
  }
  const items: TransactionItem[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return null;
    }
    const priceId = entry.priceId;
    const quantity = entry.quantity;
    if (
      typeof priceId !== "string" ||
      typeof quantity !== "number" ||
      !Number.isInteger(quantity) ||
      quantity < 0
    ) {
      return null;
    }
    items.push({ priceId, quantity });
  }
  return items;
}

// Reads a subscription's lifecycle without requiring its items to map to a plan. The raw
// adapter lookup is preferred; mapped snapshots and customer subscription states are fallbacks.
export async function checkoutSubscriptionLifecycle(
  provider: BillingProvider,
  providerSubscriptionId: string,
  providerCustomerId: string | null,
  options?: ProviderListOptions,
): Promise<SubscriptionLifecycle | null> {
  if (typeof provider.getSubscriptionLifecycle === "function") {
    try {
      const lifecycle = await provider.getSubscriptionLifecycle(providerSubscriptionId, options);
      if (lifecycle !== null && lifecycle.providerSubscriptionId === providerSubscriptionId) {
        return lifecycle;
      }
    } catch {
      // Fall through to the mapped lookup and the raw customer list.
    }
  }
  try {
    const snapshot = await provider.getSubscription(providerSubscriptionId, options);
    if (snapshot !== null && snapshot.providerSubscriptionId === providerSubscriptionId) {
      return {
        providerSubscriptionId,
        status: snapshot.status,
        occurredAt: snapshot.occurredAt,
      };
    }
  } catch {
    // Fall through to the raw customer list.
  }
  if (
    providerCustomerId !== null &&
    providerCustomerId.length > 0 &&
    typeof provider.listCustomerSubscriptionStates === "function"
  ) {
    try {
      const states = await provider.listCustomerSubscriptionStates(providerCustomerId, options);
      if (Array.isArray(states)) {
        const state = states.find(
          (candidate) =>
            candidate !== null &&
            typeof candidate === "object" &&
            candidate.providerSubscriptionId === providerSubscriptionId &&
            typeof candidate.status === "string",
        );
        if (state !== undefined) {
          return {
            providerSubscriptionId,
            status: state.status,
            occurredAt: state.occurredAt ?? null,
          };
        }
      }
    } catch {
      // No lifecycle could be read.
    }
  }
  return null;
}

// Resolves an unattributed snapshot to its organization without writing. Callers lock the
// organization before binding the returned intent so checkout and attribution writes serialize.
// Explicit organization ids are left untouched for legacy rows and callers that already resolved.
export async function attributeSnapshot(
  db: IntentDb,
  providerName: string,
  snapshot: SubscriptionSnapshot,
  provider: BillingProvider | null,
  deadlineMs?: number,
  options?: { allowStoredMappingShortcut?: boolean },
): Promise<SnapshotAttribution> {
  if (snapshot.organizationId !== null) {
    return { organizationId: snapshot.organizationId };
  }

  const storedBound = await db.billingCheckoutIntent.findUnique({
    where: {
      provider_providerSubscriptionId: {
        provider: providerName,
        providerSubscriptionId: snapshot.providerSubscriptionId,
      },
    },
  });
  // Legacy ownership records live outside purchase intents. Ignore any stray
  // ownership_verified row during attribution, binding, and completion.
  const bound = storedBound !== null &&
    storedBound.status !== "ownership_verified" &&
    !isHistoricalSubscriptionWitnessTransactionId(storedBound.providerTransactionId)
    ? storedBound
    : null;
  const storedSubscriptionMapping = () =>
    db.subscription.findUnique({
      where: {
        provider_providerSubscriptionId: {
          provider: providerName,
          providerSubscriptionId: snapshot.providerSubscriptionId,
        },
      },
      select: { organizationId: true },
    });

  // A held payment grants nothing until an operator releases it. A subscription already stored
  // for an organization was applied before and keeps updating. A quarantine asks for a retry so
  // the event is kept (dead-lettered at worst, still requeueable) until the operator decides.
  const held = async (intent: IntentRow): Promise<SnapshotAttribution> => {
    const stored = await storedSubscriptionMapping();
    if (stored !== null) {
      return { organizationId: stored.organizationId };
    }
    return {
      organizationId: null,
      retry: true,
      alert: {
        condition: CHECKOUT_INTENT_MISMATCH_CONDITION,
        subjectId: intent.id,
        details: { organizationId: intent.organizationId },
      },
    };
  };
  const refused = async (): Promise<SnapshotAttribution> => {
    const stored = await storedSubscriptionMapping();
    return { organizationId: stored?.organizationId ?? null };
  };

  const originTransactionId = snapshot.originTransactionId ?? null;
  const hasOriginTransactionId = originTransactionId !== null && originTransactionId.length > 0;
  const listTransactionIds = async (): Promise<string[]> =>
    provider === null
      ? []
      : provider.listSubscriptionTransactionIds(
          snapshot.providerSubscriptionId,
          deadlineMs === undefined ? undefined : { deadline: deadlineMs },
        );
  const transactionIntents = async (transactionIds: readonly string[]): Promise<IntentRow[]> => {
    const found: IntentRow[] = [];
    for (const transactionId of transactionIds) {
      const match = await db.billingCheckoutIntent.findUnique({
        where: {
          provider_providerTransactionId: {
            provider: providerName,
            providerTransactionId: transactionId,
          },
        },
      });
      if (
        match !== null &&
        match.status !== "ownership_verified" &&
        !isHistoricalSubscriptionWitnessTransactionId(match.providerTransactionId)
      ) {
        found.push(match);
      }
    }
    return found;
  };

  if (bound !== null) {
    if (bound.status === CHECKOUT_INTENT_OPERATOR_STATE) {
      return held(bound);
    }
    if (bound.status === CHECKOUT_INTENT_REFUSED_STATE) {
      return refused();
    }
    if (bound.status === "creating" || isCheckoutAttemptTransactionId(bound.providerTransactionId)) {
      return { organizationId: null };
    }
    // Before a first grant, another intent's held payment for this subscription wins over the link.
    if ((await storedSubscriptionMapping()) === null) {
      const transactionIds = new Set(await listTransactionIds());
      if (hasOriginTransactionId) {
        transactionIds.add(originTransactionId);
      }
      const others = await transactionIntents([...transactionIds]);
      const other =
        others.find((intent) => intent.status === CHECKOUT_INTENT_OPERATOR_STATE) ??
        others.find((intent) => intent.status === CHECKOUT_INTENT_REFUSED_STATE);
      if (other !== undefined) {
        // A refusal is final, so its event is processed; a quarantine keeps it.
        return other.status === CHECKOUT_INTENT_REFUSED_STATE ? refused() : held(other);
      }
    }
    if (bound.status === "open") {
      return {
        organizationId: bound.organizationId,
        binding: { intentId: bound.id, providerSubscriptionId: snapshot.providerSubscriptionId },
      };
    }
    return { organizationId: bound.organizationId };
  }

  if (
    options?.allowStoredMappingShortcut === true &&
    snapshot.status === "canceled"
  ) {
    const storedSubscription = await storedSubscriptionMapping();
    if (storedSubscription !== null) {
      return { organizationId: storedSubscription.organizationId };
    }
  }

  const matches = await transactionIntents(
    hasOriginTransactionId ? [originTransactionId] : await listTransactionIds(),
  );
  const intent =
    matches.find((match) => match.status === CHECKOUT_INTENT_OPERATOR_STATE) ??
    matches.find((match) => match.status === CHECKOUT_INTENT_REFUSED_STATE) ??
    matches[0] ??
    null;

  if (intent !== null) {
    if (intent.status === CHECKOUT_INTENT_OPERATOR_STATE) {
      return held(intent);
    }
    if (intent.status === CHECKOUT_INTENT_REFUSED_STATE) {
      return refused();
    }
    // A creating attempt never names a real provider transaction; never send its placeholder.
    if (isCheckoutAttemptTransactionId(intent.providerTransactionId)) {
      return { organizationId: null };
    }
    // An attempt that recovery has not finished yet; keep the event until it settles.
    if (intent.status === "creating") {
      return { organizationId: null, retry: true };
    }
    if (intent.providerSubscriptionId !== null && intent.providerSubscriptionId !== snapshot.providerSubscriptionId) {
      return { organizationId: null };
    }
    if (provider === null) {
      return { organizationId: null };
    }
    const transaction = await provider.getTransactionDetails(
      intent.providerTransactionId,
      deadlineMs === undefined ? undefined : { deadline: deadlineMs },
    );
    if (transaction === null) {
      return { organizationId: null };
    }
    const customerMatches =
      intent.providerCustomerId === null ||
      transaction.providerCustomerId === intent.providerCustomerId;
    if (
      transaction.status === "paid" &&
      transaction.providerSubscriptionId === null &&
      customerMatches
    ) {
      return { organizationId: null, retry: true };
    }
    if (!isPlanKey(intent.plan) || (intent.interval !== "month" && intent.interval !== "year")) {
      return { organizationId: null };
    }
    const interval: Interval = intent.interval;
    const storedItems = storedExpectedItems(intent.expectedItems);
    const expectedItems =
      storedItems === undefined
        ? await provider.expectedCheckoutItems(intent.plan, interval, intent.extraSeats)
        : storedItems;
    if (expectedItems === null) {
      return { organizationId: null };
    }
    const statusValid =
      transaction.status === "completed" ||
      (transaction.status === "paid" && transaction.providerSubscriptionId !== null);
    if (
      !statusValid ||
      transaction.providerSubscriptionId !== snapshot.providerSubscriptionId ||
      !customerMatches ||
      !sameItems(transaction.items, expectedItems)
    ) {
      return {
        organizationId: null,
        alert: {
          condition: CHECKOUT_INTENT_MISMATCH_CONDITION,
          subjectId: snapshot.providerSubscriptionId,
          details: { organizationId: intent.organizationId },
        },
      };
    }
    return {
      organizationId: intent.organizationId,
      binding: { intentId: intent.id, providerSubscriptionId: snapshot.providerSubscriptionId },
    };
  }

  const storedSubscription = await storedSubscriptionMapping();
  if (storedSubscription !== null) {
    return { organizationId: storedSubscription.organizationId };
  }

  return { organizationId: null };
}

// Records an intent resolved by attributeSnapshot without marking it settled. The caller must hold
// the organization lock; this recheck prevents a stale resolution from overwriting an intent already
// bound elsewhere. Completion happens only after the subscription row has been applied.
export async function bindSnapshotIntent(
  db: Pick<Prisma.TransactionClient, "billingCheckoutIntent">,
  binding: SnapshotIntentBinding,
): Promise<boolean> {
  const intent = await db.billingCheckoutIntent.findUnique({
    where: { id: binding.intentId },
    select: { providerTransactionId: true, providerSubscriptionId: true, status: true },
  });
  if (
    intent === null ||
    intent.status === "creating" ||
    intent.status === "ownership_verified" ||
    isHistoricalSubscriptionWitnessTransactionId(intent.providerTransactionId) ||
    isHeldCheckoutIntent(intent.status)
  ) {
    return false;
  }
  if (
    intent.providerSubscriptionId !== null &&
    intent.providerSubscriptionId !== binding.providerSubscriptionId
  ) {
    return false;
  }
  await db.billingCheckoutIntent.update({
    where: { id: binding.intentId },
    data: {
      providerSubscriptionId: binding.providerSubscriptionId,
    },
  });
  return true;
}

// Marks the intent bound to this subscription completed once its subscription row has been applied.
// The caller must hold the organization lock so the binding cannot race with checkout or attribution.
export async function completeSnapshotIntent(
  db: Pick<Prisma.TransactionClient, "billingCheckoutIntent">,
  provider: string,
  organizationId: string,
  providerSubscriptionId: string,
): Promise<boolean> {
  const intent = await db.billingCheckoutIntent.findUnique({
    where: {
      provider_providerSubscriptionId: {
        provider,
        providerSubscriptionId,
      },
    },
    select: {
      id: true,
      organizationId: true,
      providerTransactionId: true,
      providerSubscriptionId: true,
      status: true,
    },
  });
  if (
    intent === null ||
    intent.organizationId !== organizationId ||
    intent.providerSubscriptionId !== providerSubscriptionId ||
    intent.status === "creating" ||
    intent.status === "ownership_verified" ||
    isHistoricalSubscriptionWitnessTransactionId(intent.providerTransactionId) ||
    isHeldCheckoutIntent(intent.status)
  ) {
    return false;
  }
  if (intent.status === "completed") {
    return true;
  }
  await db.billingCheckoutIntent.update({
    where: { id: intent.id },
    data: { status: "completed" },
  });
  return true;
}

export type CreatingAttempt = {
  id: string;
  organizationId: string;
  providerTransactionId: string;
  providerCustomerId: string | null;
  transactionDispatched: boolean;
  transactionSendRefused: boolean;
  sendDeadlineAt?: Date | null;
  plan: string;
  interval: string;
  extraSeats: number;
  expectedItems?: Prisma.JsonValue | null;
};

export type CreatingAttemptResolution =
  | {
      kind: "matched";
      transaction: CustomerTransaction;
      status: "open" | "completed" | "closed";
      mismatch?: true;
    }
  | { kind: "absent" }
  | {
      kind: "unresolved";
      reason:
        | "customer_unknown"
        | "lookup_failed"
        | "transaction_mismatch"
        | "unknown_status"
        | "dispatch_pending"
        | "dispatch_unconfirmed";
    };

export type CreatingAttemptUpdateData = {
  providerTransactionId?: string;
  providerCustomerId?: string | null;
  providerSubscriptionId?: string | null;
  expectedItems?: Prisma.InputJsonValue;
  status?: string;
  transactionDispatched?: boolean;
  transactionSendRefused?: boolean;
  sendDeadlineAt?: Date | null;
  updatedAt?: Date;
};

export type CreatingAttemptUpdateResult = "updated" | "stale" | "failed";
export type CreatingAttemptCommitResult = CreatingAttemptUpdateResult | "operator_review";

function transactionItems(value: unknown): TransactionItem[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  const items: TransactionItem[] = [];
  for (const entry of value) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      return null;
    }
    const priceId = entry.priceId;
    const quantity = entry.quantity;
    if (
      typeof priceId !== "string" ||
      priceId.length === 0 ||
      typeof quantity !== "number" ||
      !Number.isInteger(quantity) ||
      quantity < 0
    ) {
      return null;
    }
    items.push({ priceId, quantity });
  }
  return items;
}

function normalizeCustomerTransaction(value: CustomerTransaction): CustomerTransaction | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const providerTransactionId = value.providerTransactionId;
  const status = value.status;
  if (
    typeof providerTransactionId !== "string" ||
    providerTransactionId.length === 0 ||
    typeof status !== "string" ||
    status.length === 0
  ) {
    return null;
  }
  const rawCustomerId = value.providerCustomerId;
  if (rawCustomerId !== undefined && rawCustomerId !== null && typeof rawCustomerId !== "string") {
    return null;
  }
  const rawSubscriptionId = value.providerSubscriptionId;
  if (rawSubscriptionId !== undefined && rawSubscriptionId !== null && typeof rawSubscriptionId !== "string") {
    return null;
  }
  const rawOrigin = value.origin;
  if (rawOrigin !== undefined && rawOrigin !== null && typeof rawOrigin !== "string") {
    return null;
  }
  let items: TransactionItem[] | undefined;
  if (value.items !== undefined) {
    const parsed = transactionItems(value.items);
    if (parsed === null) {
      return null;
    }
    items = parsed;
  }
  return {
    providerTransactionId,
    status,
    providerCustomerId: rawCustomerId === undefined || rawCustomerId === "" ? null : rawCustomerId,
    providerSubscriptionId: rawSubscriptionId === undefined || rawSubscriptionId === "" ? null : rawSubscriptionId,
    origin: rawOrigin === undefined || rawOrigin === "" ? null : rawOrigin,
    ...(items === undefined ? {} : { items }),
  };
}

function checkoutStatusFromTransaction(status: string): "open" | "completed" | "closed" | null {
  if (status === "canceled") {
    return "closed";
  }
  if (status === "draft" || status === "ready") {
    return "open";
  }
  if (status === "paid" || status === "completed" || status === "billed") {
    return "completed";
  }
  return null;
}

// Resolves one unresolved creating attempt against the provider. custom_data is only a
// correlation hint; the transaction must stay within the attempt's bound customer.
export async function resolveCreatingAttempt(
  provider: BillingProvider,
  attempt: CreatingAttempt,
  options?: ProviderListOptions,
  nowMs: number = Date.now(),
): Promise<CreatingAttemptResolution> {
  const placeholder = isCheckoutAttemptTransactionId(attempt.providerTransactionId);
  // A recorded refusal means the adapter never started POST /transactions. An undispatched
  // attempt without a real transaction id is also known unsent and may close as absent.
  if (attempt.transactionSendRefused) {
    return { kind: "absent" };
  }
  if (!attempt.transactionDispatched && (attempt.providerTransactionId.length === 0 || placeholder)) {
    return { kind: "absent" };
  }
  if (attempt.providerTransactionId.length === 0) {
    return { kind: "unresolved", reason: "lookup_failed" };
  }
  let transaction: CustomerTransaction;
  if (placeholder) {
    if (attempt.providerCustomerId === null || attempt.providerCustomerId.length === 0) {
      return { kind: "unresolved", reason: "customer_unknown" };
    }
    const find = provider.findCustomerTransactionByAttemptId;
    if (typeof find !== "function") {
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    let matched: CustomerTransaction | null;
    try {
      matched = await find.call(
        provider,
        attempt.providerCustomerId,
        attempt.providerTransactionId,
        options,
      );
    } catch (error) {
      const mismatch = paidAttemptTransactionMismatch(error);
      if (mismatch !== null) {
        return mismatchedTransactionResolution(mismatch);
      }
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    if (matched === null) {
      if (!attempt.transactionDispatched) {
        return { kind: "absent" };
      }
      if (
        attempt.sendDeadlineAt !== null &&
        attempt.sendDeadlineAt !== undefined &&
        attempt.sendDeadlineAt.getTime() > nowMs
      ) {
        return { kind: "unresolved", reason: "dispatch_pending" };
      }
      // A dispatched attempt may have sent just before its deadline, and Paddle can expose the
      // transaction after an empty list. Neither a list miss nor passing the deadline proves
      // the POST failed, so keep the attempt reserved until the outcome is confirmed or resolved.
      return { kind: "unresolved", reason: "dispatch_unconfirmed" };
    }
    const normalized = normalizeCustomerTransaction(matched);
    if (
      normalized === null ||
      normalized.providerTransactionId === attempt.providerTransactionId
    ) {
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    if (
      (normalized.providerCustomerId !== null &&
        normalized.providerCustomerId !== attempt.providerCustomerId) ||
      (normalized.origin !== undefined &&
        normalized.origin !== null &&
        normalized.origin !== "api")
    ) {
      return mismatchedTransactionResolution(normalized);
    }
    transaction = {
      ...normalized,
      providerCustomerId: normalized.providerCustomerId ?? attempt.providerCustomerId,
    };
  } else {
    if (typeof provider.getTransactionDetails !== "function") {
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    let details;
    try {
      details = await provider.getTransactionDetails(attempt.providerTransactionId, options);
    } catch {
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    if (details === null) {
      return { kind: "absent" };
    }
    if (typeof details !== "object" || typeof details.status !== "string" || details.status.length === 0) {
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    const rawCustomerId = details.providerCustomerId;
    const rawSubscriptionId = details.providerSubscriptionId;
    if (
      (rawCustomerId !== null && typeof rawCustomerId !== "string") ||
      (rawSubscriptionId !== null && typeof rawSubscriptionId !== "string")
    ) {
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    let items: TransactionItem[] | undefined;
    if (details.items !== undefined) {
      const parsed = transactionItems(details.items);
      if (parsed === null) {
        return { kind: "unresolved", reason: "lookup_failed" };
      }
      items = parsed;
    }
    const customerId =
      rawCustomerId !== null && rawCustomerId !== ""
        ? rawCustomerId
        : attempt.providerCustomerId;
    transaction = {
      providerTransactionId: attempt.providerTransactionId,
      status: details.status,
      providerCustomerId: customerId,
      providerSubscriptionId:
        rawSubscriptionId !== null && rawSubscriptionId !== "" ? rawSubscriptionId : null,
      ...(items === undefined ? {} : { items }),
    };
    if (
      (details.origin !== undefined &&
        details.origin !== null &&
        details.origin !== "api") ||
      (attempt.providerCustomerId !== null &&
        rawCustomerId !== null &&
        rawCustomerId !== attempt.providerCustomerId) ||
      customerId === null
    ) {
      return mismatchedTransactionResolution(transaction);
    }
  }
  const status = checkoutStatusFromTransaction(transaction.status);
  if (status === null) {
    return { kind: "unresolved", reason: "unknown_status" };
  }
  return { kind: "matched", transaction, status };
}

// Only the exact unresolved attempt can change, under the organization lock. A late
// finalization changes status/providerTransactionId and makes this conditional update a no-op.
export async function updateCreatingAttempt(
  prisma: PrismaService,
  attempt: {
    id: string;
    organizationId: string;
    providerTransactionId: string;
    transactionDispatched?: boolean;
  },
  data: CreatingAttemptUpdateData,
): Promise<CreatingAttemptUpdateResult> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await lockOrganization(tx, attempt.organizationId);
        const transactionDispatched =
          data.transactionDispatched === true
            ? false
            : attempt.transactionDispatched;
        const updated = await tx.billingCheckoutIntent.updateMany({
          where: {
            id: attempt.id,
            organizationId: attempt.organizationId,
            status: "creating",
            providerTransactionId: attempt.providerTransactionId,
            ...(transactionDispatched === undefined
              ? {}
              : { transactionDispatched }),
          },
          data,
        });
        return updated.count === 1 ? "updated" : "stale";
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
  } catch {
    return "failed";
  }
}

// Dispatch is a conditional false -> true transition on the exact creating attempt.
export async function markCreatingAttemptDispatched(
  prisma: PrismaService,
  attempt: {
    id: string;
    organizationId: string;
    providerTransactionId: string;
  },
  sendDeadlineAt: Date,
): Promise<CreatingAttemptUpdateResult> {
  return updateCreatingAttempt(
    prisma,
    { ...attempt, transactionDispatched: false },
    { transactionDispatched: true, sendDeadlineAt },
  );
}

// Records that the adapter definitively refused to send the transaction POST for this attempt.
export async function markCreatingAttemptSendRefused(
  prisma: PrismaService,
  attempt: {
    id: string;
    organizationId: string;
    providerTransactionId: string;
    transactionDispatched: boolean;
  },
): Promise<CreatingAttemptUpdateResult> {
  return updateCreatingAttempt(prisma, attempt, { transactionSendRefused: true });
}

// Advances only the attempt's backoff timestamp, without requiring its original transaction id.
// A rejected draft retains its real provider transaction id while a cancel remains unconfirmed.
export async function touchCreatingAttempt(
  prisma: PrismaService,
  attempt: { id: string; organizationId: string },
  updatedAt: Date,
): Promise<CreatingAttemptUpdateResult> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await lockOrganization(tx, attempt.organizationId);
        const updated = await tx.billingCheckoutIntent.updateMany({
          where: {
            id: attempt.id,
            organizationId: attempt.organizationId,
            status: "creating",
          },
          data: { updatedAt },
        });
        return updated.count === 1 ? "updated" : "stale";
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
  } catch {
    return "failed";
  }
}

function liveSubscription(row: { provider: string; status: string } | null): boolean {
  return (
    row !== null &&
    row.provider !== "grant" &&
    (
      row.status === "active" ||
      row.status === "trialing" ||
      row.status === "past_due" ||
      row.status === "paused"
    )
  );
}

async function attributableCustomerIdsForRecovery(
  db: IntentDb,
  organizationId: string,
  providerName: string,
  ownedCustomerIds: readonly (string | null | undefined)[],
): Promise<string[]> {
  const owned = new Set<string>();
  const addOwned = (providerCustomerId: string | null | undefined) => {
    if (typeof providerCustomerId === "string" && providerCustomerId.length > 0) {
      owned.add(providerCustomerId);
    }
  };
  for (const providerCustomerId of ownedCustomerIds) {
    addOwned(providerCustomerId);
  }
  const organizationIntents = await db.billingCheckoutIntent.findMany({
    where: { organizationId, provider: providerName },
    select: { providerCustomerId: true },
  });
  for (const intent of organizationIntents) {
    addOwned(intent.providerCustomerId);
  }
  if (owned.size === 0) {
    return [];
  }
  const customerIds = [...owned];
  const [otherSubscriptions, otherIntents, otherOwnerships, otherHistory] = await Promise.all([
    db.subscription.findMany({
      where: {
        providerCustomerId: { in: customerIds },
        organizationId: { not: organizationId },
      },
      select: { providerCustomerId: true },
    }),
    db.billingCheckoutIntent.findMany({
      where: {
        providerCustomerId: { in: customerIds },
        organizationId: { not: organizationId },
      },
      select: { providerCustomerId: true },
    }),
    db.billingCustomerOwnership.findMany({
      where: {
        providerCustomerId: { in: customerIds },
        organizationId: { not: organizationId },
      },
      select: { providerCustomerId: true },
    }),
    db.billingVerifiedHistory.findMany({
      where: {
        providerCustomerId: { in: customerIds },
        organizationId: { not: organizationId },
      },
      select: { providerCustomerId: true },
    }),
  ]);
  const shared = new Set<string>();
  for (const subscription of otherSubscriptions) {
    if (subscription.providerCustomerId !== null) {
      shared.add(subscription.providerCustomerId);
    }
  }
  for (const intent of otherIntents) {
    if (intent.providerCustomerId !== null) {
      shared.add(intent.providerCustomerId);
    }
  }
  for (const ownership of otherOwnerships) {
    if (ownership.providerCustomerId !== null) {
      shared.add(ownership.providerCustomerId);
    }
  }
  for (const history of otherHistory) {
    if (history.providerCustomerId !== null) {
      shared.add(history.providerCustomerId);
    }
  }
  return customerIds.filter((providerCustomerId) => !shared.has(providerCustomerId));
}

async function bindRecoveredCustomer(
  prisma: PrismaService,
  provider: BillingProvider,
  organizationId: string,
  providerCustomerId: string,
): Promise<"bound" | "rejected" | "unavailable"> {
  if (typeof provider.ensureCustomerBound !== "function") {
    return "unavailable";
  }
  let attributableCustomerIds: string[];
  try {
    attributableCustomerIds = await attributableCustomerIdsForRecovery(
      prisma,
      organizationId,
      provider.name,
      [providerCustomerId],
    );
  } catch {
    return "unavailable";
  }
  let binding;
  try {
    binding = await provider.ensureCustomerBound({
      organizationId,
      providerCustomerId,
      attributableCustomerIds,
    });
  } catch {
    return "unavailable";
  }
  return binding.status === "bound" && binding.providerCustomerId === providerCustomerId
    ? "bound"
    : "rejected";
}

// The subscription link is dropped only when another intent already holds it. Any other error
// fails the write, so the attempt is retried with the link.
async function updateExactCreatingAttempt(
  prisma: PrismaService,
  attempt: CreatingAttempt,
  expectedTransactionId: string,
  data: {
    providerTransactionId: string;
    providerCustomerId: string | null;
    providerSubscriptionId?: string;
    status?: string;
  },
): Promise<CreatingAttemptUpdateResult> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await lockOrganization(tx, attempt.organizationId);
        await tx.$queryRaw`SELECT id FROM organization WHERE id = ${attempt.organizationId} FOR UPDATE`;
        const intent = await tx.billingCheckoutIntent.findUnique({
          where: { id: attempt.id },
          select: {
            organizationId: true,
            providerTransactionId: true,
            status: true,
            transactionDispatched: true,
            plan: true,
            interval: true,
            extraSeats: true,
          },
        });
        if (
          intent === null ||
          intent.organizationId !== attempt.organizationId ||
          intent.status !== "creating" ||
          intent.providerTransactionId !== expectedTransactionId ||
          intent.transactionDispatched !== attempt.transactionDispatched ||
          intent.plan !== attempt.plan ||
          intent.interval !== attempt.interval ||
          intent.extraSeats !== attempt.extraSeats
        ) {
          return "stale";
        }
        const updated = await tx.billingCheckoutIntent.updateMany({
          where: {
            id: attempt.id,
            organizationId: attempt.organizationId,
            status: "creating",
            providerTransactionId: expectedTransactionId,
            transactionDispatched: attempt.transactionDispatched,
          },
          data,
        });
        return updated.count === 1 ? "updated" : "stale";
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
  } catch (error) {
    if (data.providerSubscriptionId !== undefined && isUniqueViolation(error)) {
      return updateExactCreatingAttempt(prisma, attempt, expectedTransactionId, {
        ...data,
        providerSubscriptionId: undefined,
      });
    }
    return "failed";
  }
}

type RecoveredDraftCancellation =
  | { kind: "canceled" }
  | { kind: "completed"; transaction: CheckoutTransaction }
  | { kind: "failed" };

// Cancels an unpaid draft and re-reads it to confirm the outcome. Paid/completed transactions are
// never canceled; they are returned so the normal completion rules can decide whether to adopt them.
async function cancelRecoveredOpenDraft(
  provider: BillingProvider,
  providerTransactionId: string,
): Promise<RecoveredDraftCancellation> {
  const cancel = provider.cancelCheckoutTransaction;
  if (typeof cancel !== "function") {
    return { kind: "failed" };
  }
  let current: CheckoutTransaction | null;
  try {
    current = await provider.getCheckoutTransaction(providerTransactionId);
  } catch {
    return { kind: "failed" };
  }
  if (current === null || current.status === "canceled") {
    return { kind: "canceled" };
  }
  if (current.status === "paid" || current.status === "completed" || current.status === "billed") {
    return { kind: "completed", transaction: current };
  }
  if (current.status !== "draft" && current.status !== "ready") {
    return { kind: "failed" };
  }
  try {
    await cancel.call(provider, providerTransactionId);
  } catch {
    // The read below decides: the cancel can have applied, or the buyer can have just paid.
  }
  let after: CheckoutTransaction | null;
  try {
    after = await provider.getCheckoutTransaction(providerTransactionId);
  } catch {
    return { kind: "failed" };
  }
  if (after === null || after.status === "canceled") {
    return { kind: "canceled" };
  }
  if (after.status === "paid" || after.status === "completed" || after.status === "billed") {
    return { kind: "completed", transaction: after };
  }
  return { kind: "failed" };
}

type RecoveredPaidTransactionCheck =
  | { kind: "matched"; details: TransactionDetails }
  | { kind: "mismatch" }
  | { kind: "lookup_failed" };

// Re-reads the paid transaction before adopting it: recovery must apply the same customer,
// item and binding checks as a normal completion, never trust the status-only checkout read.
async function checkRecoveredPaidTransactionDetails(
  provider: BillingProvider,
  attempt: CreatingAttempt,
  transactionId: string,
  providerCustomerId: string,
  expectedItems: TransactionItem[] | null,
): Promise<RecoveredPaidTransactionCheck> {
  if (
    expectedItems === null ||
    !isPlanKey(attempt.plan) ||
    (attempt.interval !== "month" && attempt.interval !== "year") ||
    !Number.isInteger(attempt.extraSeats) ||
    attempt.extraSeats < 0
  ) {
    return { kind: "mismatch" };
  }
  let details: TransactionDetails | null;
  try {
    details = await provider.getTransactionDetails(transactionId);
  } catch {
    return { kind: "lookup_failed" };
  }
  if (details === null || typeof details !== "object") {
    return { kind: "lookup_failed" };
  }
  if (typeof details.status !== "string" || details.status.length === 0) {
    return { kind: "lookup_failed" };
  }
  const rawCustomerId = details.providerCustomerId;
  const rawSubscriptionId = details.providerSubscriptionId;
  if (
    (rawCustomerId !== null && typeof rawCustomerId !== "string") ||
    (rawSubscriptionId !== null && typeof rawSubscriptionId !== "string")
  ) {
    return { kind: "lookup_failed" };
  }
  const items = transactionItems(details.items);
  if (items === null) {
    return { kind: "lookup_failed" };
  }
  if (
    details.origin !== undefined &&
    details.origin !== null &&
    details.origin !== "api"
  ) {
    return { kind: "mismatch" };
  }
  const subscriptionId =
    rawSubscriptionId !== null && rawSubscriptionId !== "" ? rawSubscriptionId : null;
  if (rawCustomerId !== providerCustomerId || !sameItems(items, expectedItems)) {
    return { kind: "mismatch" };
  }
  // Paid without a subscription id yet is transitional, not a mismatch.
  if (details.status === "paid" && subscriptionId === null) {
    return { kind: "lookup_failed" };
  }
  if (details.status !== "completed" && details.status !== "paid") {
    return { kind: "mismatch" };
  }
  return {
    kind: "matched",
    details: {
      status: details.status,
      providerCustomerId,
      providerSubscriptionId: subscriptionId,
      items,
      ...(details.origin === undefined ? {} : { origin: details.origin }),
    },
  };
}

async function parkRecoveredPaidMismatch(
  prisma: PrismaService,
  attempt: CreatingAttempt,
  transaction: CustomerTransaction,
): Promise<CreatingAttemptCommitResult> {
  const providerCustomerId = attempt.providerCustomerId ?? transaction.providerCustomerId;
  return quarantineAttempt(prisma, attempt, attempt.providerTransactionId, {
    providerTransactionId: transaction.providerTransactionId,
    providerCustomerId,
    providerSubscriptionId: transaction.providerSubscriptionId,
  });
}

// Parks an attempt for operator review, keeping the subscription the provider linked to the
// payment so its lifecycle stays readable when the transaction lookup is inconclusive.
async function quarantineAttempt(
  prisma: PrismaService,
  attempt: CreatingAttempt,
  expectedTransactionId: string,
  data: {
    providerTransactionId: string;
    providerCustomerId: string | null;
    providerSubscriptionId: string | null | undefined;
  },
): Promise<CreatingAttemptCommitResult> {
  const { providerSubscriptionId, ...rest } = data;
  const parked = await updateExactCreatingAttempt(prisma, attempt, expectedTransactionId, {
    ...rest,
    status: CHECKOUT_INTENT_OPERATOR_STATE,
    ...(providerSubscriptionId ? { providerSubscriptionId } : {}),
  });
  return parked === "updated" ? "operator_review" : parked;
}

// A recovered draft that fails finalization is owned and unpaid. Keep its real transaction id
// first, cancel outside the database transaction, and close the exact attempt only after the
// provider confirms the cancellation (or that the transaction is absent). If the cancellation
// races with payment, adopt a matching transaction only after re-reading its full details;
// a mismatch is parked in an explicit operator-resolvable state instead of completed.
async function rejectRecoveredOpenDraft(
  prisma: PrismaService,
  attempt: CreatingAttempt,
  transaction: CustomerTransaction,
  providerCustomerId: string,
  provider: BillingProvider,
  expectedItems: TransactionItem[] | null,
): Promise<CreatingAttemptCommitResult> {
  const transactionId = transaction.providerTransactionId;
  const retained = await updateExactCreatingAttempt(
    prisma,
    attempt,
    attempt.providerTransactionId,
    {
      providerTransactionId: transactionId,
      providerCustomerId,
    },
  );
  if (retained !== "updated") {
    return retained;
  }
  const cancellation = await cancelRecoveredOpenDraft(provider, transactionId);
  if (cancellation.kind === "canceled") {
    return updateExactCreatingAttempt(prisma, attempt, transactionId, {
      providerTransactionId: transactionId,
      providerCustomerId,
      status: "closed",
    });
  }
  if (cancellation.kind === "completed") {
    const fresh = cancellation.transaction;
    const checked = await checkRecoveredPaidTransactionDetails(
      provider,
      attempt,
      transactionId,
      providerCustomerId,
      expectedItems,
    );
    if (checked.kind === "lookup_failed") {
      return "failed";
    }
    const freshCustomerMismatch =
      fresh.providerCustomerId !== undefined &&
      fresh.providerCustomerId !== null &&
      fresh.providerCustomerId !== providerCustomerId;
    const freshSubscriptionMismatch =
      fresh.providerSubscriptionId !== null &&
      checked.kind === "matched" &&
      checked.details.providerSubscriptionId !== fresh.providerSubscriptionId;
    if (checked.kind === "mismatch" || freshCustomerMismatch || freshSubscriptionMismatch) {
      return quarantineAttempt(prisma, attempt, transactionId, {
        providerTransactionId: transactionId,
        providerCustomerId,
        providerSubscriptionId: fresh.providerSubscriptionId,
      });
    }
    const linked = checked.details.providerSubscriptionId;
    return updateExactCreatingAttempt(prisma, attempt, transactionId, {
      providerTransactionId: transactionId,
      providerCustomerId,
      status: "completed",
      ...(linked === null ? {} : { providerSubscriptionId: linked }),
    });
  }
  return "failed";
}

// Recovered attempts must pass the same purchase checks as a normal checkout before they
// become payable or complete. Provider calls stay outside the locked finalization transaction.
export async function commitCreatingAttemptResolution(
  prisma: PrismaService,
  attempt: CreatingAttempt,
  resolution: CreatingAttemptResolution,
  provider?: BillingProvider,
): Promise<CreatingAttemptCommitResult> {
  if (resolution.kind === "unresolved") {
    return "failed";
  }
  if (resolution.kind === "absent") {
    return updateCreatingAttempt(prisma, attempt, { status: "closed" });
  }
  const transaction = resolution.transaction;
  if (resolution.mismatch === true) {
    return parkRecoveredPaidMismatch(prisma, attempt, transaction);
  }
  const paid = paidTransactionStatus(transaction.status);
  const providerCustomerId = transaction.providerCustomerId ?? attempt.providerCustomerId;
  if (providerCustomerId === null || providerCustomerId.length === 0) {
    return paid
      ? parkRecoveredPaidMismatch(prisma, attempt, transaction)
      : "failed";
  }
  if (resolution.status === "closed") {
    return updateCreatingAttempt(prisma, attempt, {
      providerTransactionId: transaction.providerTransactionId,
      providerCustomerId,
      status: "closed",
    });
  }
  // Ownership is verified before any recovered draft can be rejected or published.
  if (provider !== undefined) {
    const binding = await bindRecoveredCustomer(
      prisma,
      provider,
      attempt.organizationId,
      providerCustomerId,
    );
    // A provider or database error says nothing about ownership; leave the attempt retryable.
    if (binding !== "bound") {
      return binding === "rejected" && paid
        ? parkRecoveredPaidMismatch(prisma, attempt, transaction)
        : "failed";
    }
  }
  const rejectOpen =
    resolution.status === "open" && provider !== undefined
      ? async (expectedItems: TransactionItem[] | null): Promise<CreatingAttemptCommitResult> =>
          rejectRecoveredOpenDraft(
            prisma,
            attempt,
            transaction,
            providerCustomerId,
            provider,
            expectedItems,
          )
      : async (): Promise<CreatingAttemptCommitResult> => "failed";
  const rejectMismatched = async (
    expectedItems: TransactionItem[] | null,
  ): Promise<CreatingAttemptCommitResult> =>
    paid
      ? parkRecoveredPaidMismatch(prisma, attempt, transaction)
      : rejectOpen(expectedItems);
  if (
    !isPlanKey(attempt.plan) ||
    (attempt.interval !== "month" && attempt.interval !== "year") ||
    !Number.isInteger(attempt.extraSeats) ||
    attempt.extraSeats < 0
  ) {
    return rejectMismatched(null);
  }
  const plan = attempt.plan;
  const interval: Interval = attempt.interval;
  const storedItems = storedExpectedItems(attempt.expectedItems);
  if (storedItems === null) {
    return rejectMismatched(null);
  }
  let expectedItems: TransactionItem[] | null;
  if (storedItems === undefined) {
    if (provider === undefined) {
      return "failed";
    }
    try {
      expectedItems = await provider.expectedCheckoutItems(
        plan,
        interval,
        attempt.extraSeats,
      );
    } catch {
      return "failed";
    }
  } else {
    expectedItems = storedItems;
  }
  if (expectedItems === null) {
    return "failed";
  }
  if (transaction.items === undefined || !sameItems(transaction.items, expectedItems)) {
    return rejectMismatched(expectedItems);
  }
  // A paid transaction gains its subscription id shortly after payment. Retry until it does.
  if (transaction.status === "paid" && transaction.providerSubscriptionId === null) {
    return "failed";
  }
  const statusValid =
    resolution.status === "open" ||
    transaction.status === "completed" ||
    transaction.status === "paid";
  if (!statusValid) {
    return rejectMismatched(expectedItems);
  }
  const commit = (providerSubscriptionId: string | null) =>
    prisma.$transaction(
      async (tx): Promise<CreatingAttemptUpdateResult | "rejected"> => {
        await lockOrganization(tx, attempt.organizationId);
        await tx.$queryRaw`SELECT id FROM organization WHERE id = ${attempt.organizationId} FOR UPDATE`;
        const intent = await tx.billingCheckoutIntent.findUnique({
          where: { id: attempt.id },
          select: {
            organizationId: true,
            providerTransactionId: true,
            status: true,
            transactionDispatched: true,
            plan: true,
            interval: true,
            extraSeats: true,
          },
        });
        if (
          intent === null ||
          intent.organizationId !== attempt.organizationId ||
          intent.status !== "creating" ||
          intent.providerTransactionId !== attempt.providerTransactionId ||
          intent.transactionDispatched !== attempt.transactionDispatched ||
          intent.plan !== attempt.plan ||
          intent.interval !== attempt.interval ||
          intent.extraSeats !== attempt.extraSeats
        ) {
          return "stale";
        }
        if (resolution.status === "open") {
          const row = await tx.subscription.findUnique({
            where: { organizationId: attempt.organizationId },
            select: { provider: true, status: true },
          });
          if (liveSubscription(row)) {
            return "rejected";
          }
          const used = await countSeatsInUse(tx, attempt.organizationId);
          if (seatCount(plan, attempt.extraSeats) < used.members + used.pending) {
            return "rejected";
          }
        }
        const updated = await tx.billingCheckoutIntent.updateMany({
          where: {
            id: attempt.id,
            organizationId: attempt.organizationId,
            status: "creating",
            providerTransactionId: attempt.providerTransactionId,
            transactionDispatched: attempt.transactionDispatched,
          },
          data: {
            providerTransactionId: transaction.providerTransactionId,
            providerCustomerId,
            status: resolution.status,
            ...(providerSubscriptionId === null ? {} : { providerSubscriptionId }),
          },
        });
        return updated.count === 1 ? "updated" : "stale";
      },
      { maxWait: 10_000, timeout: 20_000 },
    );
  const link = resolution.status === "completed" ? transaction.providerSubscriptionId || null : null;
  let outcome: CreatingAttemptUpdateResult | "rejected";
  try {
    outcome = await commit(link).catch((error: unknown) => {
      if (link === null || !isUniqueViolation(error)) {
        throw error;
      }
      return commit(null);
    });
  } catch {
    return "failed";
  }
  if (outcome === "rejected") {
    if (provider === undefined) {
      return "failed";
    }
    return rejectRecoveredOpenDraft(
      prisma,
      attempt,
      transaction,
      providerCustomerId,
      provider,
      expectedItems,
    );
  }
  return outcome;
}
