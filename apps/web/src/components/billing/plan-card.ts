export function displayedExtraSeats(input: {
  currentPlan: boolean;
  offersCheckout?: boolean;
  subscriptionExtraSeats: number | undefined;
  draftExtraSeats: number;
}): number {
  return input.currentPlan && input.offersCheckout !== true
    ? input.subscriptionExtraSeats ?? 0
    : input.draftExtraSeats;
}
