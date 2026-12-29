type BillingContextClient<T> = {
  getContext(): Promise<{ organization: unknown | null }>;
  getEntitlements(): Promise<T>;
};

export type BillingContextError = { status?: number; code?: string };

export type BillingOrganizationEntitlements<T> = {
  organizationId: string | null;
  entitlements: T;
  entitlementsRequestedAt: number;
};

export async function getEntitlementsWithOrganization<T>(
  client: BillingContextClient<T>,
): Promise<BillingOrganizationEntitlements<T> | null> {
  let organizationId: string | null;
  try {
    const context = await client.getContext();
    const organization = context.organization as { id?: unknown } | null;
    if (!organization || typeof organization.id !== "string") return null;
    organizationId = organization.id;
  } catch (error) {
    const apiError = error as BillingContextError;
    if (apiError.status === 403 && apiError.code === "ORGANIZATION_SETUP_REQUIRED") {
      return null;
    }
    // Suspended organizations still have a valid membership. Entitlements is
    // intentionally available so the owner can see the controls to restore access.
    if (apiError.status !== 403 || apiError.code !== "ACCESS_SUSPENDED") throw error;
    organizationId = null;
  }
  const entitlementsRequestedAt = Date.now();
  const entitlements = await client.getEntitlements();
  return {
    organizationId,
    entitlements,
    entitlementsRequestedAt,
  };
}

export async function getEntitlementsForOrganization<T>(
  client: BillingContextClient<T>,
): Promise<T | null> {
  const context = await getEntitlementsWithOrganization(client);
  return context?.entitlements ?? null;
}
