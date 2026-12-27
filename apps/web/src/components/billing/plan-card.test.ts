import { describe, expect, it } from "vitest";
import { displayedExtraSeats } from "./plan-card";

describe("displayedExtraSeats", () => {
  it("uses the paid subscription quantity for the current plan", () => {
    expect(displayedExtraSeats({
      currentPlan: true,
      subscriptionExtraSeats: 3,
      draftExtraSeats: 0,
    })).toBe(3);
  });

  it("keeps draft quantities for plans being quoted", () => {
    expect(displayedExtraSeats({
      currentPlan: false,
      subscriptionExtraSeats: 3,
      draftExtraSeats: 2,
    })).toBe(2);
  });
});
