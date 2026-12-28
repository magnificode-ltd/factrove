import { describe, expect, it } from "vitest";
import {
  billingPayTransactionResponseSchema,
  planChangePreviewResponseSchema,
  billingSubscriptionResponseSchema,
} from "@factrove/contracts";

const originMainSubscriptionResponseSchema = billingSubscriptionResponseSchema
  .omit({ completedCheckoutTransactionId: true, pendingRecoveryTransactionId: true })
  .strict();
const originMainPreviewResponseSchema = planChangePreviewResponseSchema
  .omit({ prorationCredit: true })
  .strict();

describe("billing response rollout compatibility", () => {
  it("lets this web parse responses from the origin/main API", () => {
    const oldPreviewResponse = { amountDueNow: 1200, currency: "USD", nextBilledAt: null };
    const oldPayResponse = { kind: "recovery" };
    const oldSubscriptionResponse = { subscription: null, canManage: true,
      openCheckout: true, openCheckoutTransactionId: "txn_0123456789abcdefghijklmnop" };

    expect(planChangePreviewResponseSchema.parse(oldPreviewResponse)).toEqual(oldPreviewResponse);
    expect(billingPayTransactionResponseSchema.parse(oldPayResponse)).toEqual(oldPayResponse);
    expect(billingSubscriptionResponseSchema.parse(oldSubscriptionResponse)).toEqual(oldSubscriptionResponse);
  });

  it("keeps default API responses compatible with the origin/main schemas", () => {
    const defaultPreviewResponse = { amountDueNow: 1200, currency: "USD", nextBilledAt: null };
    const defaultPayResponse = { kind: "purchase" };
    const defaultSubscriptionResponse = { subscription: null, canManage: true,
      openCheckout: true, openCheckoutTransactionId: "txn_0123456789abcdefghijklmnop" };

    expect(Object.keys(defaultPreviewResponse).sort()).toEqual(["amountDueNow", "currency", "nextBilledAt"]);
    expect(Object.keys(defaultPayResponse)).toEqual(["kind"]);
    expect(originMainSubscriptionResponseSchema.parse(defaultSubscriptionResponse)).toEqual(defaultSubscriptionResponse);
    expect(originMainPreviewResponseSchema.parse(defaultPreviewResponse)).toEqual(defaultPreviewResponse);
    expect(() => originMainSubscriptionResponseSchema.parse({
      ...defaultSubscriptionResponse,
      completedCheckoutTransactionId: "txn_0123456789abcdefghijklmnop",
      pendingRecoveryTransactionId: "txn_0123456789abcdefghijklmnop",
    })).toThrow();
    expect(defaultPreviewResponse).toMatchObject({ amountDueNow: 1200, currency: "USD", nextBilledAt: null });
    expect(defaultPayResponse).toMatchObject({ kind: "purchase" });
    expect(defaultSubscriptionResponse).toMatchObject({ openCheckout: true });
  });

  it("accepts the explicitly opted-in extensions in this web bundle", () => {
    expect(planChangePreviewResponseSchema.parse({
      amountDueNow: 1200, creditToBalance: 0, creditKind: "proration", currency: "USD",
      nextBilledAt: null,
    })).toMatchObject({ creditKind: "proration" });
    expect(planChangePreviewResponseSchema.parse({
      amountDueNow: 0, creditToBalance: 202, creditKind: "balance", prorationCredit: 9798,
      currency: "USD", nextBilledAt: null,
    })).toMatchObject({ prorationCredit: 9798 });
    expect(() => originMainPreviewResponseSchema.parse({
      amountDueNow: 1200, currency: "USD", nextBilledAt: null, prorationCredit: 9798,
    })).toThrow();
    expect(billingPayTransactionResponseSchema.parse({
      kind: "recovery", confirmed: true, settled: true,
    })).toMatchObject({ settled: true });
    expect(billingSubscriptionResponseSchema.parse({
      subscription: null, canManage: true,
      completedCheckoutTransactionId: "txn_0123456789abcdefghijklmnop",
      pendingRecoveryTransactionId: "txn_0123456789abcdefghijklmnop",
    })).toMatchObject({ completedCheckoutTransactionId: "txn_0123456789abcdefghijklmnop" });
  });
});
