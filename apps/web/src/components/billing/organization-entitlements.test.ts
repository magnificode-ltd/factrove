import { describe, expect, it, vi } from "vitest";
import { getEntitlementsForOrganization } from "./organization-entitlements";

describe("getEntitlementsForOrganization", () => {
  it("does not fetch entitlements when billing has no organization context", async () => {
    const getEntitlements = vi.fn().mockResolvedValue({ billing: { enabled: true } });
    const result = await getEntitlementsForOrganization({
      getContext: vi.fn().mockResolvedValue({ organization: null }),
      getEntitlements,
    });

    expect(result).toBeNull();
    expect(getEntitlements).not.toHaveBeenCalled();
  });

  it("fetches entitlements when the user has an organization", async () => {
    const entitlements = { billing: { enabled: true } };
    const getEntitlements = vi.fn().mockResolvedValue(entitlements);
    await expect(getEntitlementsForOrganization({
      getContext: vi.fn().mockResolvedValue({ organization: { id: "org-1" } }),
      getEntitlements,
    })).resolves.toBe(entitlements);
    expect(getEntitlements).toHaveBeenCalledOnce();
  });
});
