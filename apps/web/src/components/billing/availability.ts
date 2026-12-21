import { browserApiUrl } from "@/public-config";

export async function billingEnabledForInstance(): Promise<boolean> {
  try {
    const response = await fetch(
      `${browserApiUrl()}/api/v1/billing/availability`,
      {
        credentials: "omit",
        cache: "no-store",
      },
    );

    if (!response.ok) {
      return false;
    }

    const availability = (await response.json()) as unknown;
    if (
      typeof availability !== "object" ||
      availability === null ||
      Array.isArray(availability)
    ) {
      return false;
    }

    const keys = Object.keys(availability);
    return (
      keys.length === 1 &&
      keys[0] === "enabled" &&
      (availability as { enabled?: unknown }).enabled === true
    );
  } catch {
    return false;
  }
}
