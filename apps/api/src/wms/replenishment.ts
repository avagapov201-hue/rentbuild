export type ReplenishmentMode = 'order_deficit' | 'below_min' | 'manual';
export type SourceStrategy = 'lot_expiry' | 'proximity' | 'fixed_priority';
export type ReplenishmentTaskStatus = 'open' | 'exception' | 'completed' | 'cancelled';
export type LocationKind = 'receiving' | 'storage' | 'hold' | 'pick' | 'quarantine';
export type StockQuality = 'good' | 'hold' | 'quarantine';

export const OPEN_TASK_STATUSES: ReplenishmentTaskStatus[] = ['open', 'exception'];

export function isOpenTaskStatus(status: string): boolean {
  return status === 'open' || status === 'exception';
}

export function isBlockedLocationKind(kind: string): boolean {
  return kind === 'hold' || kind === 'quarantine';
}

export function isBlockedQuality(quality: string): boolean {
  return quality === 'hold' || quality === 'quarantine';
}

export function isSourceLocationKind(kind: string): boolean {
  return kind === 'storage';
}

export function isPickLocationKind(kind: string): boolean {
  return kind === 'pick';
}

export function pickFreeRemainder(pickQty: number, reservedQty: number): number {
  return Math.max(0, toInt(pickQty) - toInt(reservedQty));
}

export function availableToOrder(
  pickQty: number,
  otherOrdersReservedQty: number,
): number {
  return Math.max(0, toInt(pickQty) - toInt(otherOrdersReservedQty));
}

export function belowMinTriggered(
  pickFreeQty: number,
  openAssignedQty: number,
  minQty: number,
): boolean {
  return toInt(pickFreeQty) + toInt(openAssignedQty) < toInt(minQty);
}

export function qtyBelowMin(
  targetQty: number,
  pickFreeQty: number,
  openAssignedQty: number,
): number {
  return Math.max(0, toInt(targetQty) - toInt(pickFreeQty) - toInt(openAssignedQty));
}

export function qtyOrderDeficit(
  orderNeedQty: number,
  freeAvailableToOrderQty: number,
  openAssignedForOrderQty: number,
): number {
  return Math.max(
    0,
    toInt(orderNeedQty) - toInt(freeAvailableToOrderQty) - toInt(openAssignedForOrderQty),
  );
}

export function qtyManual(
  targetQty: number,
  pickFreeQty: number,
  openAssignedQty: number,
): number {
  return Math.max(0, toInt(targetQty) - toInt(pickFreeQty) - toInt(openAssignedQty));
}

export type SourceCandidate = {
  locationId: string;
  locationCode: string;
  zone: string | null;
  proximity: number;
  goodQty: number;
  earliestExpiry: string | null;
  earliestLotCode: string | null;
  priority: number | null;
};

export function selectSingleSource(
  strategy: SourceStrategy,
  candidates: SourceCandidate[],
): SourceCandidate | null {
  const eligible = candidates.filter(
    (candidate) => candidate.goodQty > 0 && isFiniteNumber(candidate.proximity),
  );
  if (eligible.length === 0) {
    return null;
  }

  const ranked = [...eligible].sort((left, right) => compareSources(strategy, left, right));
  return ranked[0] ?? null;
}

export type PickCandidate = {
  locationId: string;
  locationCode: string;
  active: boolean;
  kind: string;
  compatible: boolean;
  capacity: number;
  priority: number | null;
};

export function selectPickTarget(
  candidates: PickCandidate[],
  neededQty: number,
): PickCandidate | null {
  const eligible = candidates
    .filter(
      (candidate) =>
        candidate.active &&
        isPickLocationKind(candidate.kind) &&
        candidate.compatible &&
        candidate.priority !== null &&
        candidate.capacity >= neededQty,
    )
    .sort((left, right) => {
      const leftPriority = left.priority ?? Number.MAX_SAFE_INTEGER;
      const rightPriority = right.priority ?? Number.MAX_SAFE_INTEGER;
      if (leftPriority !== rightPriority) {
        return leftPriority - rightPriority;
      }
      return left.locationCode.localeCompare(right.locationCode);
    });
  return eligible[0] ?? null;
}

export function describeMissingPickTarget(
  candidates: PickCandidate[],
  neededQty: number,
): string {
  if (candidates.length === 0) {
    return 'Нет целевых ячеек отбора для SKU.';
  }
  if (!candidates.some((candidate) => candidate.active && isPickLocationKind(candidate.kind))) {
    return 'Нет активной ячейки роли «отбор».';
  }
  if (
    !candidates.some(
      (candidate) =>
        candidate.active && isPickLocationKind(candidate.kind) && candidate.compatible,
    )
  ) {
    return 'Нет активной ячейки отбора, совместимой с SKU.';
  }
  if (
    !candidates.some(
      (candidate) =>
        candidate.active &&
        isPickLocationKind(candidate.kind) &&
        candidate.compatible &&
        candidate.capacity >= neededQty,
    )
  ) {
    return 'Нет ячейки отбора с вместимостью не меньше всей потребности.';
  }
  return 'Нет допустимой целевой ячейки отбора по приоритету правила SKU.';
}

function compareSources(
  strategy: SourceStrategy,
  left: SourceCandidate,
  right: SourceCandidate,
): number {
  if (strategy === 'lot_expiry') {
    const expiry = compareNullableText(left.earliestExpiry, right.earliestExpiry);
    if (expiry !== 0) {
      return expiry;
    }
    const lot = compareNullableText(left.earliestLotCode, right.earliestLotCode);
    if (lot !== 0) {
      return lot;
    }
  } else if (strategy === 'proximity') {
    if (left.proximity !== right.proximity) {
      return left.proximity - right.proximity;
    }
  } else {
    const leftPriority = left.priority ?? Number.MAX_SAFE_INTEGER;
    const rightPriority = right.priority ?? Number.MAX_SAFE_INTEGER;
    if (leftPriority !== rightPriority) {
      return leftPriority - rightPriority;
    }
  }
  return left.locationCode.localeCompare(right.locationCode);
}

function compareNullableText(left: string | null, right: string | null): number {
  if (left === right) {
    return 0;
  }
  if (left === null) {
    return 1;
  }
  if (right === null) {
    return -1;
  }
  return left.localeCompare(right);
}

function toInt(value: number): number {
  return Number.isFinite(value) ? Math.trunc(value) : 0;
}

function isFiniteNumber(value: number): boolean {
  return Number.isFinite(value);
}
