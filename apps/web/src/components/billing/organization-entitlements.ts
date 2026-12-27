type BillingContextClient<T> = {
  getContext(): Promise<{ organization: unknown | null }>;
  getEntitlements(): Promise<T>;
};

export async function getEntitlementsForOrganization<T>(
  client: BillingContextClient<T>,
): Promise<T | null> {
  const context = await client.getContext();
  if (!context.organization) return null;
  return client.getEntitlements();
}
