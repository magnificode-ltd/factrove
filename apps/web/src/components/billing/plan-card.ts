export function displayedExtraSeats(input: {
  currentPlan: boolean;
  subscriptionExtraSeats: number | undefined;
  draftExtraSeats: number;
}): number {
  return input.currentPlan
    ? input.subscriptionExtraSeats ?? 0
    : input.draftExtraSeats;
}
