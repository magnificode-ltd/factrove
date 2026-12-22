import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import type { ActorService, ActorWithOrganization } from "@factrove/api/dist/auth/actor.service.js";
import type { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingController } from "../src/billing/billing.controller.js";
import type { Clock } from "../src/billing/clock.js";
import type { BillingProvider, OfferedPrice } from "../src/billing/provider/billing-provider.js";

const request = { headers: {} };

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
) {
  const memberFindUnique = vi.fn(async () => (memberRole === null ? null : { role: memberRole }));
  const subscriptionFindUnique = vi.fn(async () => null);
  const billingCheckoutIntentFindFirst = vi.fn(async () => openCheckoutIntent);
  const actors = {
    hasCredentialHeader: () => false,
    requireOrganizationActor: async () => actor,
  } as unknown as ActorService;
  const prisma = {
    subscription: { findUnique: subscriptionFindUnique },
    member: { findUnique: memberFindUnique },
    billingCheckoutIntent: { findFirst: billingCheckoutIntentFindFirst },
  } as unknown as PrismaService;
  const controller = new BillingController(
    actors,
    prisma,
    provider,
    {} as unknown as Clock,
  );

  return { controller, memberFindUnique, billingCheckoutIntentFindFirst };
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
