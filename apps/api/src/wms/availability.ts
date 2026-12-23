export function availableToReserve(placedGoodQty: number, activeReservedQty: number): number {
  const placed = Number.isFinite(placedGoodQty) ? placedGoodQty : 0;
  const reserved = Number.isFinite(activeReservedQty) ? activeReservedQty : 0;
  return Math.max(0, placed - reserved);
}

export function isReservableLocationKind(kind: string): boolean {
  return kind === 'pick';
}

export type PickAllocationPlan = {
  locationId: string;
  locationCode: string;
  qty: number;
};

export function allocatePickReservation(
  requestedQty: number,
  cells: Array<{ locationId: string; locationCode: string; availableQty: number }>,
): PickAllocationPlan[] | null {
  let remaining = requestedQty;
  const allocations: PickAllocationPlan[] = [];
  for (const cell of cells) {
    if (remaining <= 0) {
      break;
    }
    const take = Math.min(remaining, Math.max(0, cell.availableQty));
    if (take <= 0) {
      continue;
    }
    allocations.push({
      locationId: cell.locationId,
      locationCode: cell.locationCode,
      qty: take,
    });
    remaining -= take;
  }
  return remaining === 0 ? allocations : null;
}
