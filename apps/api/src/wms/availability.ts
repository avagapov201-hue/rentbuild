export function availableToReserve(placedGoodQty: number, activeReservedQty: number): number {
  const placed = Number.isFinite(placedGoodQty) ? placedGoodQty : 0;
  const reserved = Number.isFinite(activeReservedQty) ? activeReservedQty : 0;
  return Math.max(0, placed - reserved);
}

export function isReservableLocationKind(kind: string): boolean {
  return kind === 'storage';
}
