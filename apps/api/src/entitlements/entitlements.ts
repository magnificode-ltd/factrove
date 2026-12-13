import type { EntitlementAction, EntitlementsResponse } from "@factrove/contracts";
import type { Prisma } from "@prisma/client";

export const ENTITLEMENTS = Symbol("ENTITLEMENTS");

// tx is the caller's database transaction, when the check has to count rows inside it.
export interface Entitlements {
  get(organizationId: string): Promise<EntitlementsResponse>;
  assert(organizationId: string, action: EntitlementAction, tx?: Prisma.TransactionClient): Promise<void>;
}
