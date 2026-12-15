import { Injectable } from "@nestjs/common";
import {
  entitlementsSchema,
  type EntitlementAction,
  type EntitlementsResponse,
} from "@factrove/contracts";
import type { Prisma } from "@prisma/client";
import type { EntitlementCheck, Entitlements } from "./entitlements.js";

// The default for this server: nothing is capped, and billing is not enabled.
export const unlimitedEntitlementsResponse = entitlementsSchema.parse({
  status: "active",
  limits: {},
  banner: null,
  billing: { enabled: false },
});

@Injectable()
export class UnlimitedEntitlements implements Entitlements {
  get(organizationId: string, tx?: Prisma.TransactionClient): Promise<EntitlementsResponse> {
    void organizationId;
    void tx;
    return Promise.resolve(unlimitedEntitlementsResponse);
  }

  assert(
    organizationId: string,
    action: EntitlementAction,
    tx?: Prisma.TransactionClient,
    check?: EntitlementCheck,
  ): Promise<void> {
    void organizationId;
    void action;
    void tx;
    void check;
    return Promise.resolve();
  }
}
