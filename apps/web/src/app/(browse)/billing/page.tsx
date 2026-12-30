import { notFound } from "next/navigation";
import { FactroveApiError } from "@factrove/api-client";
import { createRequestClient } from "@/api/server-client";
import BillingPageClient from "./billing-client";

export const dynamic = "force-dynamic";

async function callerRole(): Promise<string | null> {
  try {
    const { caller } = await (await createRequestClient()).listOrganizationMembers({ limit: 1 });
    return caller.role;
  } catch (error) {
    if (error instanceof FactroveApiError) return null;
    throw error;
  }
}

export default async function BillingPage() {
  const role = await callerRole();
  if (role !== null && role !== "owner") {
    notFound();
  }
  return <BillingPageClient caller={role === null ? undefined : { role }} />;
}
