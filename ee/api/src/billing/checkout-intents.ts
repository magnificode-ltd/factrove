// Attribution for provider subscription snapshots whose organization is not yet known.
// Checkout intents are written by the owner checkout route and bound here; custom_data
// from the provider is never trusted. Alerts carry ids only.

import type { Prisma } from "@prisma/client";
import type { AlertDetails } from "./alerts.js";
import { isPlanKey } from "./plans.js";
import type { Interval } from "./provider/billing-provider.js";
import type {
  BillingProvider,
  SubscriptionSnapshot,
  TransactionItem,
} from "./provider/billing-provider.js";

export const CHECKOUT_INTENT_MISMATCH_CONDITION = "subscription.checkout_intent_mismatch";

export type AttributionAlert = { condition: string; subjectId: string; details: AlertDetails };

export type SnapshotAttribution =
  | { organizationId: string; alert?: undefined }
  | { organizationId: null; alert?: AttributionAlert };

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

// Resolves an unattributed snapshot to its organization and binds the intent on success.
// Explicit organization ids are left untouched for legacy rows and callers that already resolved.
export async function attributeSnapshot(
  db: IntentDb,
  providerName: string,
  snapshot: SubscriptionSnapshot,
  provider: BillingProvider | null,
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
    if (bound.status === "open") {
      await db.billingCheckoutIntent.update({
        where: { id: bound.id },
        data: { status: "completed" },
      });
    }
    return { organizationId: bound.organizationId };
  }

  let transactionIds: string[] = [];
  const originTransactionId = snapshot.originTransactionId ?? null;
  if (originTransactionId !== null && originTransactionId.length > 0) {
    transactionIds = [originTransactionId];
  } else if (provider !== null) {
    transactionIds = await provider.listSubscriptionTransactionIds(snapshot.providerSubscriptionId);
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
    if (intent.providerSubscriptionId !== null && intent.providerSubscriptionId !== snapshot.providerSubscriptionId) {
      return { organizationId: null };
    }
    if (provider === null) {
      return { organizationId: null };
    }
    const transaction = await provider.getTransactionDetails(intent.providerTransactionId);
    if (transaction === null) {
      return { organizationId: null };
    }
    if (!isPlanKey(intent.plan) || (intent.interval !== "month" && intent.interval !== "year")) {
      return { organizationId: null };
    }
    const interval: Interval = intent.interval;
    const expectedItems = await provider.expectedCheckoutItems(
      intent.plan,
      interval,
      intent.extraSeats,
    );
    if (expectedItems === null) {
      return { organizationId: null };
    }
    const statusValid =
      transaction.status === "completed" ||
      (transaction.status === "paid" && transaction.providerSubscriptionId !== null);
    const customerMatches =
      intent.providerCustomerId === null ||
      transaction.providerCustomerId === intent.providerCustomerId;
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
    await db.billingCheckoutIntent.update({
      where: { id: intent.id },
      data: { providerSubscriptionId: snapshot.providerSubscriptionId, status: "completed" },
    });
    return { organizationId: intent.organizationId };
  }

  // Rows created before checkout intents still attribute by their stored subscription row.
  const existing = await db.subscription.findUnique({
    where: {
      provider_providerSubscriptionId: {
        provider: providerName,
        providerSubscriptionId: snapshot.providerSubscriptionId,
      },
    },
    select: { organizationId: true },
  });
  if (existing !== null) {
    return { organizationId: existing.organizationId };
  }
  return { organizationId: null };
}
