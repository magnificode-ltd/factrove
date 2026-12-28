import type { Prisma } from "@prisma/client";

// Durable customer-level ownership evidence. Provider customer metadata is never
// accepted as proof; only a customer created by this server or reviewed by an
// operator against Paddle's full legacy history can establish ownership.
export const SERVER_CUSTOMER_OWNERSHIP_SOURCE = "server_checkout";
export const OPERATOR_CUSTOMER_OWNERSHIP_SOURCE = "operator_review";
export const CHECKOUT_RECOVERY_CUSTOMER_OWNERSHIP_SOURCE = "checkout_recovery";

type OwnershipDb = Pick<Prisma.TransactionClient, "billingCustomerOwnership">;

export async function recordServerCustomerOwnership(
  db: OwnershipDb,
  organizationId: string,
  provider: string,
  providerCustomerId: string,
): Promise<boolean> {
  try {
    await db.billingCustomerOwnership.create({
      data: {
        organizationId,
        provider,
        providerCustomerId,
        source: SERVER_CUSTOMER_OWNERSHIP_SOURCE,
      },
    });
    return true;
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002") {
      const existing = await db.billingCustomerOwnership.findUnique({
        where: {
          provider_providerCustomerId: {
            provider,
            providerCustomerId,
          },
        },
      });
      return existing !== null && existing.organizationId === organizationId;
    }
    throw error;
  }
}

export async function recordOperatorCustomerOwnership(
  db: OwnershipDb,
  organizationId: string,
  provider: string,
  providerCustomerId: string,
): Promise<void> {
  await db.billingCustomerOwnership.updateMany({
    where: {
      organizationId,
      provider,
      providerCustomerId,
      source: CHECKOUT_RECOVERY_CUSTOMER_OWNERSHIP_SOURCE,
    },
    data: { source: OPERATOR_CUSTOMER_OWNERSHIP_SOURCE },
  });
  await db.billingCustomerOwnership.upsert({
    where: {
      provider_providerCustomerId: {
        provider,
        providerCustomerId,
      },
    },
    create: {
      organizationId,
      provider,
      providerCustomerId,
      source: OPERATOR_CUSTOMER_OWNERSHIP_SOURCE,
    },
    update: {},
  });
}

function matchesCustomerOwnership(
  ownership: { organizationId: string; providerCustomerId: string; source: string } | null,
  organizationId: string,
  providerCustomerId: string,
): ownership is { organizationId: string; providerCustomerId: string; source: string } {
  return ownership !== null &&
    ownership.organizationId === organizationId &&
    ownership.providerCustomerId === providerCustomerId;
}

export function hasVerifiedCustomerOwnership(
  ownership: { organizationId: string; providerCustomerId: string; source: string } | null,
  organizationId: string,
  providerCustomerId: string,
): boolean {
  return matchesCustomerOwnership(ownership, organizationId, providerCustomerId) &&
    (ownership.source === SERVER_CUSTOMER_OWNERSHIP_SOURCE ||
      ownership.source === OPERATOR_CUSTOMER_OWNERSHIP_SOURCE);
}

export function hasCheckoutCustomerOwnership(
  ownership: { organizationId: string; providerCustomerId: string; source: string } | null,
  organizationId: string,
  providerCustomerId: string,
): boolean {
  return matchesCustomerOwnership(ownership, organizationId, providerCustomerId) &&
    (ownership.source === SERVER_CUSTOMER_OWNERSHIP_SOURCE ||
      ownership.source === OPERATOR_CUSTOMER_OWNERSHIP_SOURCE ||
      ownership.source === CHECKOUT_RECOVERY_CUSTOMER_OWNERSHIP_SOURCE);
}
