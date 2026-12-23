// Attribution for provider subscription snapshots whose organization is not yet known.
// Checkout intents are written by the owner checkout route and bound here; custom_data
// from the provider is never trusted. Alerts carry ids only.

import type { Prisma } from "@prisma/client";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import type { AlertDetails } from "./alerts.js";
import { isPlanKey } from "./plans.js";
import { lockOrganization } from "./purge-port.js";
import type { Interval } from "./provider/billing-provider.js";
import type {
  BillingProvider,
  CustomerTransaction,
  ProviderListOptions,
  SubscriptionSnapshot,
  TransactionItem,
} from "./provider/billing-provider.js";

export const CHECKOUT_INTENT_MISMATCH_CONDITION = "subscription.checkout_intent_mismatch";
export const CHECKOUT_ATTEMPT_PREFIX = "creating_";

export function checkoutAttemptTransactionId(): string {
  return CHECKOUT_ATTEMPT_PREFIX + (globalThis as { crypto: { randomUUID(): string } }).crypto.randomUUID();
}

export function isCheckoutAttemptTransactionId(providerTransactionId: string): boolean {
  return providerTransactionId.startsWith(CHECKOUT_ATTEMPT_PREFIX);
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

type IntentDb = Pick<Prisma.TransactionClient, "billingCheckoutIntent" | "subscription">;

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

  const bound = await db.billingCheckoutIntent.findUnique({
    where: {
      provider_providerSubscriptionId: {
        provider: providerName,
        providerSubscriptionId: snapshot.providerSubscriptionId,
      },
    },
  });
  if (bound !== null) {
    if (bound.status === "creating" || isCheckoutAttemptTransactionId(bound.providerTransactionId)) {
      return { organizationId: null };
    }
    if (bound.status === "open") {
      return {
        organizationId: bound.organizationId,
        binding: { intentId: bound.id, providerSubscriptionId: snapshot.providerSubscriptionId },
      };
    }
    return { organizationId: bound.organizationId };
  }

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

  if (
    options?.allowStoredMappingShortcut === true &&
    snapshot.status === "canceled"
  ) {
    const storedSubscription = await storedSubscriptionMapping();
    if (storedSubscription !== null) {
      return { organizationId: storedSubscription.organizationId };
    }
  }

  let transactionIds: string[] = [];
  const originTransactionId = snapshot.originTransactionId ?? null;
  const hasOriginTransactionId = originTransactionId !== null && originTransactionId.length > 0;
  if (hasOriginTransactionId) {
    transactionIds = [originTransactionId];
  } else if (provider !== null) {
    transactionIds = await provider.listSubscriptionTransactionIds(
      snapshot.providerSubscriptionId,
      deadlineMs === undefined ? undefined : { deadline: deadlineMs },
    );
  }

  let intent: IntentRow | null = null;
  for (const transactionId of transactionIds) {
    intent = await db.billingCheckoutIntent.findUnique({
      where: {
        provider_providerTransactionId: {
          provider: providerName,
          providerTransactionId: transactionId,
        },
      },
    });
    if (intent !== null) {
      break;
    }
  }

  if (intent !== null) {
    // A creating attempt never names a real provider transaction; never send its placeholder.
    if (intent.status === "creating" || isCheckoutAttemptTransactionId(intent.providerTransactionId)) {
      return { organizationId: null };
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
    select: { providerSubscriptionId: true, status: true },
  });
  if (intent === null || intent.status === "creating") {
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
      providerSubscriptionId: true,
      status: true,
    },
  });
  if (
    intent === null ||
    intent.organizationId !== organizationId ||
    intent.providerSubscriptionId !== providerSubscriptionId ||
    intent.status === "creating"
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
};

export type CreatingAttemptResolution =
  | {
      kind: "matched";
      transaction: CustomerTransaction;
      status: "open" | "completed" | "closed";
    }
  | { kind: "absent" }
  | {
      kind: "unresolved";
      reason: "customer_unknown" | "lookup_failed" | "transaction_mismatch" | "unknown_status";
    };

export type CreatingAttemptUpdateData = {
  providerTransactionId?: string;
  providerCustomerId?: string | null;
  providerSubscriptionId?: string | null;
  expectedItems?: Prisma.InputJsonValue;
  status?: string;
  transactionDispatched?: boolean;
  updatedAt?: Date;
};

export type CreatingAttemptUpdateResult = "updated" | "stale" | "failed";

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
): Promise<CreatingAttemptResolution> {
  const placeholder = isCheckoutAttemptTransactionId(attempt.providerTransactionId);
  // The dispatch mark commits before POST /transactions, so an undispatched attempt without a
  // real transaction id could not have created a transaction and may be closed as absent.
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
    } catch {
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    if (matched === null) {
      return { kind: "absent" };
    }
    const normalized = normalizeCustomerTransaction(matched);
    if (
      normalized === null ||
      normalized.providerTransactionId === attempt.providerTransactionId
    ) {
      return { kind: "unresolved", reason: "lookup_failed" };
    }
    if (
      normalized.providerCustomerId !== null &&
      normalized.providerCustomerId !== attempt.providerCustomerId
    ) {
      return { kind: "unresolved", reason: "transaction_mismatch" };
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
    if (
      attempt.providerCustomerId !== null &&
      rawCustomerId !== null &&
      rawCustomerId !== attempt.providerCustomerId
    ) {
      return { kind: "unresolved", reason: "transaction_mismatch" };
    }
    const customerId =
      rawCustomerId !== null && rawCustomerId !== ""
        ? rawCustomerId
        : attempt.providerCustomerId;
    if (customerId === null) {
      return { kind: "unresolved", reason: "transaction_mismatch" };
    }
    let items: TransactionItem[] | undefined;
    if (details.items !== undefined) {
      const parsed = transactionItems(details.items);
      if (parsed === null) {
        return { kind: "unresolved", reason: "lookup_failed" };
      }
      items = parsed;
    }
    transaction = {
      providerTransactionId: attempt.providerTransactionId,
      status: details.status,
      providerCustomerId: customerId,
      providerSubscriptionId:
        rawSubscriptionId !== null && rawSubscriptionId !== "" ? rawSubscriptionId : null,
      ...(items === undefined ? {} : { items }),
    };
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
  },
  data: CreatingAttemptUpdateData,
): Promise<CreatingAttemptUpdateResult> {
  try {
    return await prisma.$transaction(
      async (tx) => {
        await lockOrganization(tx, attempt.organizationId);
        const updated = await tx.billingCheckoutIntent.updateMany({
          where: {
            id: attempt.id,
            status: "creating",
            providerTransactionId: attempt.providerTransactionId,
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

export async function commitCreatingAttemptResolution(
  prisma: PrismaService,
  attempt: CreatingAttempt,
  resolution: CreatingAttemptResolution,
): Promise<CreatingAttemptUpdateResult> {
  if (resolution.kind === "unresolved") {
    return "failed";
  }
  if (resolution.kind === "absent") {
    return updateCreatingAttempt(prisma, attempt, { status: "closed" });
  }
  const transaction = resolution.transaction;
  const providerCustomerId = transaction.providerCustomerId ?? attempt.providerCustomerId;
  if (providerCustomerId === null) {
    return "failed";
  }
  return updateCreatingAttempt(prisma, attempt, {
    providerTransactionId: transaction.providerTransactionId,
    providerCustomerId,
    status: resolution.status,
    ...(transaction.providerSubscriptionId === null
      ? {}
      : { providerSubscriptionId: transaction.providerSubscriptionId }),
    ...(transaction.items === undefined
      ? {}
      : { expectedItems: transaction.items as unknown as Prisma.InputJsonValue }),
  });
}
