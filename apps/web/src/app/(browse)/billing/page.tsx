import { notFound } from "next/navigation";
import { FactroveApiError } from "@factrove/api-client";
import { createRequestClient } from "@/api/server-client";
import BillingPageClient from "./billing-client";

export const dynamic = "force-dynamic";

type CallerAccess = "owner" | "pass-through" | "denied";

async function callerAccess(): Promise<CallerAccess> {
  const client = await createRequestClient();
  try {
    const { caller } = await client.listOrganizationMembers({ limit: 1 });
    return caller.role === "owner" ? "owner" : "denied";
  } catch (error) {
    if (
      error instanceof FactroveApiError &&
      (error.status === 401 ||
        (error.status === 403 && error.code === "ORGANIZATION_SETUP_REQUIRED"))
    ) {
      return "pass-through";
    }
    if (
      error instanceof FactroveApiError &&
      error.status === 403 &&
      error.code === "ACCESS_SUSPENDED"
    ) {
      try {
        const { canManage } = await client.getBillingSubscription();
        return canManage === true ? "owner" : "denied";
      } catch {
        return "denied";
      }
    }
    return "denied";
  }
}

export default async function BillingPage() {
  const access = await callerAccess();
  if (access === "denied") notFound();
  return <BillingPageClient caller={access === "owner" ? { role: "owner" } : undefined} />;
}
