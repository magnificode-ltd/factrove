import type { EntitlementAction, EntitlementsResponse } from "@factrove/contracts";
import type { Prisma } from "@prisma/client";

export const ENTITLEMENTS = Symbol("ENTITLEMENTS");

// invitationId names a pending invitation that already holds a seat. A check for it counts no new seat.
export type EntitlementCheck = { invitationId?: string };

// members.invite counts members plus live pending invitations, plus one new seat unless
// check.invitationId names one of those pending invitations.
// tx is the caller's database transaction, when the check has to count rows inside it.
export interface Entitlements {
  get(organizationId: string): Promise<EntitlementsResponse>;
  assert(
    organizationId: string,
    action: EntitlementAction,
    tx?: Prisma.TransactionClient,
    check?: EntitlementCheck,
  ): Promise<void>;
}
