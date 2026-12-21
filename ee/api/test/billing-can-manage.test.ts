import "reflect-metadata";
import { describe, expect, it, vi } from "vitest";
import type { ActorService, ActorWithOrganization } from "@factrove/api/dist/auth/actor.service.js";
import type { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { BillingController } from "../src/billing/billing.controller.js";
import type { Clock } from "../src/billing/clock.js";
import type { BillingProvider } from "../src/billing/provider/billing-provider.js";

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
) {
  const memberFindUnique = vi.fn(async () => (memberRole === null ? null : { role: memberRole }));
  const subscriptionFindUnique = vi.fn(async () => null);
  const actors = {
    hasCredentialHeader: () => false,
    requireOrganizationActor: async () => actor,
  } as unknown as ActorService;
  const prisma = {
    subscription: { findUnique: subscriptionFindUnique },
    member: { findUnique: memberFindUnique },
  } as unknown as PrismaService;
  const controller = new BillingController(
    actors,
    prisma,
    {} as unknown as BillingProvider,
    {} as unknown as Clock,
  );

  return { controller, memberFindUnique };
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
});
