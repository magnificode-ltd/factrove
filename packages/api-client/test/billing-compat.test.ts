import { describe, expect, it } from "vitest";
import {
  billingPayTransactionResponseSchema,
  planChangePreviewResponseSchema,
  billingSubscriptionResponseSchema,
} from "@factrove/contracts";

describe("billing response rollout compatibility", () => {
  it("accepts older API responses that omit fields added by the current web bundle", () => {
    expect(planChangePreviewResponseSchema.parse({
      amountDueNow: 1200, creditToBalance: 0, currency: "USD", nextBilledAt: null,
    })).toMatchObject({ amountDueNow: 1200 });
    expect(billingSubscriptionResponseSchema.parse({ subscription: null, canManage: true }))
      .toMatchObject({ subscription: null, canManage: true });
  });

  it("accepts new API fields when an older web bundle validates its known response fields", () => {
    expect(planChangePreviewResponseSchema.parse({
      amountDueNow: 1200, creditToBalance: 0, creditKind: "proration", currency: "USD",
      nextBilledAt: null, futureField: "safe to ignore",
    })).toMatchObject({ creditKind: "proration" });
    expect(billingSubscriptionResponseSchema.parse({
      subscription: null, canManage: true, openCheckout: true,
      openCheckoutTransactionId: "txn_0123456789abcdefghijklmnop", futureField: true,
    })).toMatchObject({ openCheckout: true });
    expect(billingPayTransactionResponseSchema.parse({
      kind: "recovery", confirmed: true, settled: true,
    })).toMatchObject({ settled: true });
  });
});
