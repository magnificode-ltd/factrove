import { Inject, Injectable } from "@nestjs/common";
import { entitlementsSchema, type EntitlementAction, type EntitlementsResponse } from "@factrove/contracts";
import type { Prisma } from "@prisma/client";
import type { EntitlementCheck, Entitlements } from "@factrove/api/dist/entitlements/index.js";
import { PrismaService } from "@factrove/api/dist/database/prisma.service.js";
import { ApiErrorException } from "@factrove/api/dist/services/api-error.js";
import { CLOCK, type Clock } from "./clock.js";
import { DELETE_AFTER_DAYS, TRIAL_DAYS, TRIAL_PLAN, isPlanKey, plans, seatCount, type PlanKey } from "./plans.js";

export const DAY_MS = 86_400_000;
export const BILLING_PATH = "/billing";
export const GRANT_BANNER_DAYS = 30;
export const SHARE_NOTICE = "This link isn't available because its owner's subscription has ended. If someone sent it to you, ask them to renew.";
export const ACCESS_CHECK_MESSAGE = "Organization access could not be checked. Try again.";
export const SUSPENDED_MESSAGE = "Access to this organization is suspended.";
export const SEATS_FULL_MESSAGE = "All seats are in use. Add seats in Billing.";
export const PASSWORD_PLAN_MESSAGE = "Password-protected links need the Team plan. An owner can change plans in Billing.";

export type SubscriptionRow = { plan: string; status: "trialing" | "active" | "past_due" | "paused" | "canceled"; extraSeats: number; pendingSeatLimit: number | null; pendingSeatLimitAt: Date | null; currentPeriodEnd: Date | null; verifiedPaidThrough?: Date | null; provider: string; providerSubscriptionId?: string | null; providerUpdatedAt: Date; pausedAt: Date | null; deletesAt: Date | null };
export type OrganizationState =
  | { kind: "paying"; plan: PlanKey; extraSeats: number; grantEndsAt: Date | null }
  | { kind: "trial"; endsAt: Date }
  | { kind: "expired"; endsAt: Date; deletesAt: Date };

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

// A canceled subscription loses access at the later of its paid-through date and the cancellation: a
// failed renewal keeps access (past_due) long after the last paid period. The provider's revision time
// stands in for the cancellation time; a later provider update can only move this forward.
export function canceledAccessEnd(verifiedPaidThrough: Date, canceledAt: Date): Date {
  return canceledAt.getTime() > verifiedPaidThrough.getTime() ? canceledAt : verifiedPaidThrough;
}

export function daysLeft(endsAt: Date, now: Date): number {
  return Math.max(1, Math.ceil((endsAt.getTime() - now.getTime()) / DAY_MS));
}

export function resolveState(organization: { createdAt: Date }, subscription: SubscriptionRow | null, now: Date): OrganizationState {
  if (subscription === null) {
    const endsAt = addDays(organization.createdAt, TRIAL_DAYS);
    if (now.getTime() < endsAt.getTime()) {
      return { kind: "trial", endsAt };
    }
    return expired(endsAt, null);
  }
  const plan = subscription.plan;
  if (!isPlanKey(plan)) {
    throw new Error("Unknown plan key.");
  }
  if (!Number.isSafeInteger(subscription.extraSeats) || subscription.extraSeats < 0) {
    throw new Error("Invalid seat count.");
  }
  const paying: OrganizationState = { kind: "paying", plan, extraSeats: subscription.extraSeats, grantEndsAt: null };
  // Anything that is not an explicit case below fails the lookup, so a bad row never grants access.
  if (subscription.provider === "grant") {
    const endsAt = subscription.currentPeriodEnd;
    if (subscription.status !== "active" || plan !== "team" || endsAt === null) {
      throw new Error("Invalid grant row.");
    }
    if (now.getTime() < endsAt.getTime()) {
      return { ...paying, grantEndsAt: endsAt };
    }
    return expired(endsAt, subscription.deletesAt);
  }
  if (subscription.provider !== "paddle") {
    throw new Error("Unknown provider.");
  }
  switch (subscription.status) {
    case "active":
    case "past_due":
      return paying;
    case "paused":
      return expired(subscription.pausedAt ?? subscription.providerUpdatedAt, subscription.deletesAt);
    case "canceled": {
      // Access lasts only to the provider-verified paid-through date. Without verification there is none.
      const verifiedPaidThrough = subscription.verifiedPaidThrough ?? null;
      if (verifiedPaidThrough !== null && now.getTime() < verifiedPaidThrough.getTime()) {
        return paying;
      }
      const endsAt = canceledAccessEnd(verifiedPaidThrough ?? subscription.providerUpdatedAt, subscription.providerUpdatedAt);
      return expired(endsAt, subscription.deletesAt);
    }
    default:
      throw new Error("Unsupported subscription status.");
  }
}

function effectivePendingSeatLimit(subscription: SubscriptionRow): number | null {
  if (
    subscription.pendingSeatLimit === null ||
    subscription.pendingSeatLimit === undefined ||
    !Number.isSafeInteger(subscription.pendingSeatLimit) ||
    subscription.pendingSeatLimit < 0
  ) {
    return null;
  }
  return subscription.pendingSeatLimit;
}

type CheckoutIntentRow = {
  status: string;
  plan: string;
  extraSeats: number;
  providerSubscriptionId: string | null;
};

function hasLivePaidSubscription(subscription: SubscriptionRow | null): boolean {
  return (
    subscription !== null &&
    subscription.provider !== "grant" &&
    (
      subscription.status === "active" ||
      subscription.status === "trialing" ||
      subscription.status === "past_due" ||
      subscription.status === "paused"
    )
  );
}

function checkoutIntentSeatLimit(
  subscription: SubscriptionRow | null,
  intents: readonly CheckoutIntentRow[],
): number | null {
  if (hasLivePaidSubscription(subscription)) {
    return null;
  }
  let limit: number | null = null;
  for (const intent of intents) {
    if (intent.status !== "open") {
      continue;
    }
    if (!isPlanKey(intent.plan) || !Number.isSafeInteger(intent.extraSeats) || intent.extraSeats < 0) {
      continue;
    }
    const seats = seatCount(intent.plan, intent.extraSeats);
    limit = limit === null ? seats : Math.min(limit, seats);
  }
  return limit;
}

function expired(endsAt: Date, deletesAt: Date | null): OrganizationState {
  return { kind: "expired", endsAt, deletesAt: deletesAt ?? addDays(endsAt, DELETE_AFTER_DAYS) };
}

export function toEntitlements(state: OrganizationState, now: Date): EntitlementsResponse {
  if (state.kind === "paying") {
    const p = plans[state.plan];
    const members = seatCount(state.plan, state.extraSeats);
    let banner: { text: string; href: string; memberText: string } | null = null;
    if (state.grantEndsAt !== null && state.grantEndsAt.getTime() - now.getTime() <= GRANT_BANNER_DAYS * DAY_MS) {
      const n = daysLeft(state.grantEndsAt, now);
      const ends = "Your free Team access ends in " + n + (n === 1 ? " day" : " days") + ".";
      banner = { text: ends + " Choose a plan in Billing.", href: BILLING_PATH, memberText: ends };
    }
    return entitlementsSchema.parse({ status: "active", limits: { members }, features: { ...p.features }, banner, billing: { enabled: true } });
  }
  if (state.kind === "trial") {
    const p = plans[TRIAL_PLAN];
    const n = daysLeft(state.endsAt, now);
    const ends = "Your free trial ends in " + n + (n === 1 ? " day" : " days") + ".";
    return entitlementsSchema.parse({ status: "active", limits: { members: p.includedSeats }, features: { ...p.features }, banner: { text: ends + " Choose a plan in Billing.", href: BILLING_PATH, memberText: ends }, billing: { enabled: true } });
  }
  return entitlementsSchema.parse({ status: "suspended", limits: { members: 0 }, features: { "share.password": false }, suspension: { redirectTo: BILLING_PATH, shareNotice: SHARE_NOTICE }, banner: null, billing: { enabled: true } });
}

@Injectable()
export class PlanEntitlements implements Entitlements {
  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async get(organizationId: string, tx?: Prisma.TransactionClient): Promise<EntitlementsResponse> {
    const db = tx ?? this.prisma;
    const organization = await db.organization.findUnique({ where: { id: organizationId }, select: { createdAt: true } });
    if (organization === null) throw new Error("Organization not found.");
    const subscription = await db.subscription.findUnique({ where: { organizationId }, select: { plan: true, status: true, extraSeats: true, pendingSeatLimit: true, pendingSeatLimitAt: true, currentPeriodEnd: true, verifiedPaidThrough: true, provider: true, providerSubscriptionId: true, providerUpdatedAt: true, pausedAt: true, deletesAt: true } });
    const now = this.clock.now();
    const entitlements = toEntitlements(resolveState(organization, subscription, now), now);
    const pendingLimit = subscription === null ? null : effectivePendingSeatLimit(subscription);
    if (
      pendingLimit !== null &&
      entitlements.limits.members !== null &&
      entitlements.limits.members !== undefined
    ) {
      entitlements.limits.members = Math.min(entitlements.limits.members, pendingLimit);
    }
    if (!hasLivePaidSubscription(subscription)) {
      const intents = await db.billingCheckoutIntent.findMany({
        where: { organizationId, status: { in: ["open", "completed"] } },
        select: {
          status: true,
          plan: true,
          extraSeats: true,
          providerSubscriptionId: true,
        },
      });
      const checkoutLimit = checkoutIntentSeatLimit(subscription, intents);
      if (checkoutLimit !== null) {
        entitlements.limits.members =
          entitlements.limits.members === null || entitlements.limits.members === undefined
            ? checkoutLimit
            : Math.min(entitlements.limits.members, checkoutLimit);
      }
    }
    return entitlements;
  }

  async assert(organizationId: string, action: EntitlementAction, tx?: Prisma.TransactionClient, check?: EntitlementCheck): Promise<void> {
    let entitlements: EntitlementsResponse;
    try {
      entitlements = await this.get(organizationId, tx);
    } catch {
      throw new ApiErrorException(503, "ACCESS_CHECK_UNAVAILABLE", ACCESS_CHECK_MESSAGE);
    }
    if (entitlements.status === "suspended") throw new ApiErrorException(403, "ACCESS_SUSPENDED", SUSPENDED_MESSAGE);
    if (action === "share.password") {
      if (entitlements.features?.["share.password"] !== true) throw new ApiErrorException(403, "LIMIT_REACHED", PASSWORD_PLAN_MESSAGE);
      return;
    }
    const limit = entitlements.limits.members;
    if (limit === null || limit === undefined) return;
    const db = tx ?? this.prisma;
    const used = await countSeatsInUse(db, organizationId, check?.invitationId);
    if (used.members + used.pending + used.newSeats > limit) throw new ApiErrorException(403, "LIMIT_REACHED", SEATS_FULL_MESSAGE);
  }
}

export async function countSeatsInUse(db: Prisma.TransactionClient | PrismaService, organizationId: string, invitationId?: string): Promise<{ members: number; pending: number; newSeats: number }> {
  const [row] = await db.$queryRaw<{ members: number; pending: number }[]>` SELECT
      (SELECT count(*)::int FROM member WHERE "organizationId" = ${organizationId}) AS members,
      (SELECT count(*)::int FROM invitation WHERE "organizationId" = ${organizationId} AND status = 'pending' AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')) AS pending`;
  let newSeats = 1;
  if (invitationId !== undefined) {
    const [named] = await db.$queryRaw<{ held: boolean }[]>` SELECT EXISTS (SELECT 1 FROM invitation WHERE id = ${invitationId} AND "organizationId" = ${organizationId} AND status = 'pending' AND "expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')) AS held`;
    if (named?.held === true) newSeats = 0;
  }
  return { members: row?.members ?? 0, pending: row?.pending ?? 0, newSeats };
}
