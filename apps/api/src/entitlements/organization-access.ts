import { entitlementsSchema, type EntitlementsResponse } from "@factrove/contracts";
import type { Prisma } from "@prisma/client";
import { ApiErrorException } from "../services/api-error.js";
import type { Entitlements } from "./entitlements.js";

// Fails closed: a lookup that throws or does not parse is a refusal.
export async function readOrganizationAccess(
  entitlements: Entitlements,
  organizationId: string,
  tx?: Prisma.TransactionClient,
): Promise<EntitlementsResponse> {
  let response: unknown;
  try {
    response = await entitlements.get(organizationId, tx);
  } catch {
    throw new ApiErrorException(503, "ACCESS_CHECK_UNAVAILABLE", "Organization access could not be checked. Try again.");
  }
  const parsed = entitlementsSchema.safeParse(response);
  if (!parsed.success) {
    throw new ApiErrorException(503, "ACCESS_CHECK_UNAVAILABLE", "Organization access could not be checked. Try again.");
  }
  return parsed.data;
}

export async function ensureOrganizationActive(
  entitlements: Entitlements,
  organizationId: string,
  tx?: Prisma.TransactionClient,
): Promise<void> {
  const response = await readOrganizationAccess(entitlements, organizationId, tx);
  if (response.status === "suspended") {
    throw new ApiErrorException(403, "ACCESS_SUSPENDED", "Access to this organization is suspended.");
  }
}
