import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import type { ActorService, ActorWithOrganization } from "@factrove/api/dist/auth/actor.service.js";
import type { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingController } from "../src/billing/billing.controller.js";
import type { Clock } from "../src/billing/clock.js";
import type { BillingProvider, OfferedPrice, TransactionDetails } from "../src/billing/provider/billing-provider.js";

const request = { headers: {} };

type SubscriptionRecord = {
  provider: string;
  status: string;
  providerSubscriptionId: string | null;
  providerCustomerId: string | null;
};

function sessionActor(organizationId: string, membershipId: string | null): ActorWithOrganization {
  return {
    via: "session",
    sessionId: "session_1",
    organizationStatus: "ready",
    apiKey: null,
    membershipId,
    organization: { id: organizationId, name: organizationId },
  } as unknown as ActorWithOrganization;
}

function createController(
  actor: ActorWithOrganization,
  memberRole: "owner" | "member" | null,
  provider: BillingProvider = {} as unknown as BillingProvider,
  openCheckoutIntent: { providerTransactionId: string } | null = null,
  subscription: SubscriptionRecord | null = null,
) {
  const memberFindUnique = vi.fn(async () =>
    memberRole === null
      ? null
      : {
          role: memberRole,
          user: { email: "owner@example.com", emailVerified: true },
        },
  );
  const subscriptionFindUnique = vi.fn(async () => subscription);
  const billingCheckoutIntentFindFirst = vi.fn(async () => openCheckoutIntent);
  const billingCheckoutIntentFindMany = vi.fn(async () => []);
  const actors = {
    hasCredentialHeader: () => false,
    requireOrganizationActor: async () => actor,
  } as unknown as ActorService;
  const prisma = {
    subscription: { findUnique: subscriptionFindUnique },
    member: { findUnique: memberFindUnique },
    billingCheckoutIntent: {
      findFirst: billingCheckoutIntentFindFirst,
      findMany: billingCheckoutIntentFindMany,
    },
  } as unknown as PrismaService;
  const controller = new BillingController(
    actors,
    prisma,
    provider,
    {} as unknown as Clock,
  );

  return {
    controller,
    memberFindUnique,
    subscriptionFindUnique,
    billingCheckoutIntentFindFirst,
    billingCheckoutIntentFindMany,
  };
}

describe("BillingController.getSubscription canManage", () => {
  it("is true for an owner in an active organization", async () => {
    const { controller } = createController(sessionActor("org_active", "membership_owner"), "owner");

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({ canManage: true });
  });

  it("is false for a member in an active organization", async () => {
    const { controller } = createController(sessionActor("org_active", "membership_member"), "member");

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({ canManage: false });
  });

  it("is true for an owner in a suspended organization", async () => {
    const { controller } = createController(sessionActor("org_suspended", "membership_owner"), "owner");

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({ canManage: true });
  });

  it("is false for a member in a suspended organization", async () => {
    const { controller } = createController(sessionActor("org_suspended", "membership_member"), "member");

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({ canManage: false });
  });

  it("is false without a membership id and skips the membership lookup", async () => {
    const { controller, memberFindUnique } = createController(sessionActor("org_active", null), null);

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({ canManage: false });
    expect(memberFindUnique).not.toHaveBeenCalled();
  });

  it("is false when the membership row is missing", async () => {
    const { controller, memberFindUnique } = createController(
      sessionActor("org_active", "membership_missing"),
      null,
    );

    const result = await controller.getSubscription(request);

    expect(result).toMatchObject({ canManage: false });
    expect(memberFindUnique).toHaveBeenCalledWith({
      where: { id: "membership_missing" },
      select: { role: true },
    });
  });

  it("returns the provider transaction id for an owner's open checkout", async () => {
    const transactionId = "txn_0123456789abcdefghjkmnpqrs";
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      { name: "paddle" } as unknown as BillingProvider,
      { providerTransactionId: transactionId },
    );

    const result = await controller.getSubscription(request);

    expect(result).toEqual({
      subscription: null,
      canManage: true,
      openCheckout: true,
      openCheckoutTransactionId: transactionId,
    });
    expect(billingCheckoutIntentFindFirst).toHaveBeenCalledWith({
      where: { organizationId: "org_active", provider: "paddle", status: "open" },
      select: { providerTransactionId: true },
    });
  });
});

describe("BillingController.getPayTransaction", () => {
  const transactionId = "txn_0123456789abcdefghjkmnpqrs";
  const storedSubscription: SubscriptionRecord = {
    provider: "paddle",
    status: "active",
    providerSubscriptionId: "sub_stored",
    providerCustomerId: "ctm_stored",
  };

  function providerWithTransaction(transaction: TransactionDetails | null | Error) {
    const getTransactionDetails = vi.fn(async () => {
      if (transaction instanceof Error) {
        throw transaction;
      }
      return transaction;
    });
    return {
      provider: { name: "paddle", getTransactionDetails } as unknown as BillingProvider,
      getTransactionDetails,
    };
  }

  function transactionDetails(overrides: Partial<TransactionDetails> = {}): TransactionDetails {
    return {
      status: "ready",
      providerCustomerId: "ctm_stored",
      providerSubscriptionId: "sub_stored",
      items: [],
      origin: "subscription_payment_method_change",
      ...overrides,
    };
  }

  it("classifies the organization's own open checkout intent as purchase", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(null);
    const { controller, billingCheckoutIntentFindFirst } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      { providerTransactionId: transactionId },
      null,
    );

    await expect(controller.getPayTransaction(request, transactionId)).resolves.toEqual({
      kind: "purchase",
    });
    expect(billingCheckoutIntentFindFirst).toHaveBeenCalledWith({
      where: { organizationId: "org_active", provider: "paddle", status: "open" },
      select: { providerTransactionId: true },
    });
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("classifies a transaction attached to the stored subscription as recovery", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(transactionDetails());
    const { controller, subscriptionFindUnique } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId)).resolves.toEqual({
      kind: "recovery",
    });
    expect(subscriptionFindUnique).toHaveBeenCalledWith({
      where: { organizationId: "org_active" },
      select: {
        provider: true,
        status: true,
        providerSubscriptionId: true,
        providerCustomerId: true,
      },
    });
    expect(getTransactionDetails).toHaveBeenCalledWith(transactionId);
  });

  it("returns 404 for a transaction attached to another organization's subscription", async () => {
    const { provider } = providerWithTransaction(
      transactionDetails({ providerSubscriptionId: "sub_other" }),
    );
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId)).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
      message: "No open checkout was found for that transaction.",
    });
  });

  it("returns 404 when a transaction customer does not match the stored customer", async () => {
    const { provider } = providerWithTransaction(
      transactionDetails({ providerCustomerId: "ctm_other" }),
    );
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId)).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
  });

  it("returns 404 when the transaction has an unrelated origin", async () => {
    const { provider } = providerWithTransaction(
      transactionDetails({ origin: "subscription_renewal" }),
    );
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId)).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
  });

  it.each(["past_due", "billed"])(
    "classifies an overdue automatically collected recurring renewal with status %s as recovery",
    async (status) => {
      const { provider } = providerWithTransaction(
        transactionDetails({
          status,
          origin: "subscription_recurring",
          collectionMode: "automatic",
        }),
      );
      const { controller } = createController(
        sessionActor("org_active", "membership_owner"),
        "owner",
        provider,
        null,
        { ...storedSubscription, status: "past_due" },
      );

      await expect(controller.getPayTransaction(request, transactionId)).resolves.toEqual({
        kind: "recovery",
      });
    },
  );

  it.each([
    {
      label: "a paid recurring renewal",
      transaction: transactionDetails({ status: "paid", origin: "subscription_recurring", collectionMode: "automatic" }),
      subscriptionStatus: "past_due",
    },
    {
      label: "a ready recurring renewal",
      transaction: transactionDetails({ status: "ready", origin: "subscription_recurring", collectionMode: "automatic" }),
      subscriptionStatus: "past_due",
    },
    {
      label: "a manually collected recurring renewal",
      transaction: transactionDetails({ status: "billed", origin: "subscription_recurring", collectionMode: "manual" }),
      subscriptionStatus: "past_due",
    },
    {
      label: "a recurring renewal without a collection mode",
      transaction: transactionDetails({ status: "billed", origin: "subscription_recurring" }),
      subscriptionStatus: "past_due",
    },
    {
      label: "an overdue recurring renewal on a subscription that is not past_due",
      transaction: transactionDetails({ status: "billed", origin: "subscription_recurring", collectionMode: "automatic" }),
      subscriptionStatus: "active",
    },
  ])("returns 404 for $label", async ({ transaction, subscriptionStatus }) => {
    const { provider } = providerWithTransaction(transaction);
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      { ...storedSubscription, status: subscriptionStatus },
    );

    await expect(controller.getPayTransaction(request, transactionId)).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
  });

  it("returns 404 for an unknown transaction", async () => {
    const { provider } = providerWithTransaction(null);
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId)).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
    });
  });

  it("rejects a member before looking up the transaction", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(transactionDetails());
    const { controller } = createController(
      sessionActor("org_active", "membership_member"),
      "member",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId)).rejects.toMatchObject({
      status: 403,
      code: "FORBIDDEN",
      message: "Only an owner can manage billing.",
    });
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("rejects an invalid transaction id", async () => {
    const { provider, getTransactionDetails } = providerWithTransaction(null);
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, "txn_bad")).rejects.toMatchObject({
      status: 400,
      code: "INVALID_REQUEST",
      message: "The checkout transaction id is invalid.",
    });
    expect(getTransactionDetails).not.toHaveBeenCalled();
  });

  it("maps provider lookup failures to 502", async () => {
    const { provider } = providerWithTransaction(new Error("provider unavailable"));
    const { controller } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      storedSubscription,
    );

    await expect(controller.getPayTransaction(request, transactionId)).rejects.toMatchObject({
      status: 502,
      code: "PROVIDER_ERROR",
      message: "Billing provider request failed. Try again.",
    });
  });
});

describe("BillingController.cancelCheckoutSession", () => {
  const transactionId = "txn_0123456789abcdefghjkmnpqrs";
  const recoverySubscription: SubscriptionRecord = {
    provider: "paddle",
    status: "past_due",
    providerSubscriptionId: "sub_stored",
    providerCustomerId: "ctm_stored",
  };

  it("does not treat a recovery transaction as a cancelable purchase checkout", async () => {
    const cancelCheckoutTransaction = vi.fn(async () => {});
    const provider = {
      name: "paddle",
      cancelCheckoutTransaction,
    } as unknown as BillingProvider;
    const { controller, billingCheckoutIntentFindMany } = createController(
      sessionActor("org_active", "membership_owner"),
      "owner",
      provider,
      null,
      recoverySubscription,
    );

    await expect(controller.cancelCheckoutSession(request, transactionId)).rejects.toMatchObject({
      status: 404,
      code: "CHECKOUT_NOT_FOUND",
      message: "No open checkout was found for that transaction.",
    });
    expect(billingCheckoutIntentFindMany).toHaveBeenCalledWith({
      where: { organizationId: "org_active", provider: "paddle", status: { in: ["open", "completed"] } },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        providerTransactionId: true,
        providerSubscriptionId: true,
        providerCustomerId: true,
        plan: true,
        interval: true,
        extraSeats: true,
        status: true,
        createdAt: true,
      },
    });
    expect(cancelCheckoutTransaction).not.toHaveBeenCalled();
  });
});

describe("BillingController.listPlans", () => {
  const offeredPrices: OfferedPrice[] = [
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

  const plansWithoutDisplay = [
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
  ];

  function controllerWithOfferedPrices() {
    const provider = {
      listOfferedPrices: async () => offeredPrices,
    } as unknown as BillingProvider;
    return createController(
      sessionActor("org_active", "membership_member"),
      "member",
      provider,
    ).controller;
  }

  it("omits description and features by default and for non-1 display values", async () => {
    const controller = controllerWithOfferedPrices();

    for (const display of [undefined, "0", "true", "01", ["1", "0"]]) {
      await expect(controller.listPlans(request, display)).resolves.toEqual({
        plans: plansWithoutDisplay,
      });
    }
  });

  it("includes description and features when display=1", async () => {
    const controller = controllerWithOfferedPrices();

    await expect(controller.listPlans(request, "1")).resolves.toEqual({
      plans: [
        {
          key: "standard",
          interval: "month",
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
          includedSeats: 1,
          allowsExtraSeats: false,
          price: { amount: 1200, currency: "USD" },
          extraSeatPrice: null,
        },
        {
          key: "team",
          interval: "year",
          description: "For teams sharing and collaborating",
          features: [
            "10 seats included, plus optional extra seats",
            "Everything in Standard",
            "10 GB storage (+ 2 GB per extra seat)",
            "Password-protected share links",
            "Invite teammates up to your seat count",
            "Manage team members and invitations",
          ],
          includedSeats: 10,
          allowsExtraSeats: true,
          price: { amount: 12000, currency: "USD" },
          extraSeatPrice: { amount: 600, currency: "USD" },
        },
      ],
    });
  });
});
