export type PickAllocation = {
  skuId: string;
  skuCode: string;
  locationId: string;
  locationCode: string;
  qty: number;
};

export type SubmittedPick = {
  skuCode: string;
  locationCode: string;
  qty: number;
};

export type PickConfirmDecision =
  | { ok: true }
  | { ok: false; kind: 'sku' | 'cell' | 'overpick' | 'shortage' };

function allocationKey(skuCode: string, locationCode: string): string {
  return `${skuCode}::${locationCode}`;
}

export function evaluatePickConfirm(
  allocations: PickAllocation[],
  submitted: SubmittedPick[],
): PickConfirmDecision {
  const required = new Map(
    allocations.map((allocation) => [
      allocationKey(allocation.skuCode, allocation.locationCode),
      allocation,
    ]),
  );
  const seen = new Set<string>();

  for (const pick of submitted) {
    const skuAllocated = allocations.some((allocation) => allocation.skuCode === pick.skuCode);
    if (!skuAllocated) {
      return { ok: false, kind: 'sku' };
    }
    const key = allocationKey(pick.skuCode, pick.locationCode);
    const allocation = required.get(key);
    if (!allocation) {
      return { ok: false, kind: 'cell' };
    }
    if (seen.has(key)) {
      return { ok: false, kind: 'overpick' };
    }
    seen.add(key);
    if (pick.qty > allocation.qty) {
      return { ok: false, kind: 'overpick' };
    }
  }

  for (const allocation of allocations) {
    const match = submitted.find(
      (pick) => pick.skuCode === allocation.skuCode && pick.locationCode === allocation.locationCode,
    );
    if (!match || match.qty < allocation.qty) {
      return { ok: false, kind: 'shortage' };
    }
  }

  return { ok: true };
}
