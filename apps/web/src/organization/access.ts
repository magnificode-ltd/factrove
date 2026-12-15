import { FactroveApiError, type FactroveClient } from "@factrove/api-client";
import { isSameOriginPath } from "@factrove/contracts";

export function isAccessSuspended(error: unknown): boolean {
  return error instanceof FactroveApiError && error.status === 403 && error.code === "ACCESS_SUSPENDED";
}

export function isLimitReached(error: unknown): boolean {
  return error instanceof FactroveApiError && error.status === 403 && error.code === "LIMIT_REACHED";
}

export async function suspendedRedirectPath(client: FactroveClient, currentPath: string): Promise<string | null> {
  try {
    const entitlements = await client.getEntitlements();
    const redirectTo = entitlements.suspension?.redirectTo;
    if (entitlements.status !== "suspended" || !redirectTo || !isSameOriginPath(redirectTo)) {
      return null;
    }
    const pathPart = redirectTo.split(/[?#]/, 1)[0];
    if (pathPart === currentPath) {
      return null;
    }
    return redirectTo;
  } catch {
    return null;
  }
}
