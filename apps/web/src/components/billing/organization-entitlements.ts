type BillingContextClient<T> = {
  getContext(): Promise<{ organization: unknown | null }>;
  getEntitlements(): Promise<T>;
};

export type BillingContextError = { status?: number; code?: string };

export async function getEntitlementsForOrganization<T>(
  client: BillingContextClient<T>,
): Promise<T | null> {
  let context: { organization: unknown | null };
  try {
    context = await client.getContext();
  } catch (error) {
    const apiError = error as BillingContextError;
    if (apiError.status === 403 && apiError.code === "ORGANIZATION_SETUP_REQUIRED") {
      return null;
    }
    // Suspended organizations still have a valid membership. Entitlements is
    // intentionally available so the owner can see the controls to restore access.
    if (apiError.status !== 403 || apiError.code !== "ACCESS_SUSPENDED") throw error;
    return client.getEntitlements();
  }
  if (!context.organization) return null;
  return client.getEntitlements();
}
