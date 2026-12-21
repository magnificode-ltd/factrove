import type { EntitlementFeature } from "@factrove/contracts";

// Never change what an existing plan key includes. To change an offer, add a new key (for example
// team_v2) and offer only the new key. Existing subscriptions keep the key they were sold.
// Prices are not in code.
export type PlanKey = "standard" | "team";

export type Plan = {
  includedSeats: number;
  extraSeats: boolean;
  storageBytes: number; // recorded, not enforced
  storagePerExtraSeat?: number; // recorded, not enforced
  features: Record<EntitlementFeature, boolean>;
};

export type PlanDisplay = {
  description: string;
  features: string[];
};

export const TRIAL_DAYS = 14;
export const TRIAL_PLAN: PlanKey = "team";
export const DELETE_AFTER_DAYS = 30;
const GB = 1024 ** 3;

export const plans: Record<PlanKey, Plan> = {
  standard: { includedSeats: 1, extraSeats: false, storageBytes: 2 * GB, features: { "share.password": false } },
  team: {
    includedSeats: 10,
    extraSeats: true,
    storageBytes: 10 * GB,
    storagePerExtraSeat: 2 * GB,
    features: { "share.password": true },
  },
};

export const planDisplay: Record<PlanKey, PlanDisplay> = {
  standard: {
    description: "For solo builders",
    features: [
      "1 seat included",
      "Unlimited artifacts",
      "2 GB storage",
      "Public share link for each artifact",
      "Share artifacts with your organization",
      "CLI, REST API, and MCP server access",
      "Unlimited API keys",
    ],
  },
  team: {
    description: "For teams sharing and collaborating",
    features: [
      "10 seats included, plus optional extra seats",
      "Everything in Standard",
      "10 GB storage (+ 2 GB per extra seat)",
      "Password-protected share links",
      "Invite teammates up to your seat count",
      "Manage team members and invitations",
    ],
  },
};

export function seatCount(plan: PlanKey, extraSeats: number): number {
  return plans[plan].includedSeats + (plans[plan].extraSeats ? extraSeats : 0);
}

export const OFFERED: PlanKey[] = ["standard", "team"];

export function isPlanKey(value: string): value is PlanKey {
  return Object.prototype.hasOwnProperty.call(plans, value);
}
