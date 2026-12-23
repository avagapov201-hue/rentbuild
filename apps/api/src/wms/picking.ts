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
  | { ok: true; completeSkuCodes: string[]; shortageSkuCodes: string[] }
  | { ok: false; kind: 'sku' | 'cell' | 'overpick' };

export type PickCommandFingerprintInput =
  | { action: 'create' }
  | { action: 'confirm'; taskId: string; picks: SubmittedPick[] };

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

  const submittedSkuCodes = [...new Set(submitted.map((pick) => pick.skuCode))].sort();
  const completeSkuCodes: string[] = [];
  const shortageSkuCodes: string[] = [];

  for (const skuCode of submittedSkuCodes) {
    const lineAllocations = allocations.filter((allocation) => allocation.skuCode === skuCode);
    const lineComplete = lineAllocations.every((allocation) => {
      const match = submitted.find(
        (pick) => pick.skuCode === allocation.skuCode && pick.locationCode === allocation.locationCode,
      );
      return Boolean(match && match.qty === allocation.qty);
    });
    if (lineComplete) {
      completeSkuCodes.push(skuCode);
    } else {
      shortageSkuCodes.push(skuCode);
    }
  }

  return { ok: true, completeSkuCodes, shortageSkuCodes };
}

export function canonicalizePickCommand(input: PickCommandFingerprintInput): string {
  if (input.action === 'create') {
    return JSON.stringify({ action: 'create' });
  }
  const picks = [...input.picks]
    .map((pick) => ({
      skuCode: pick.skuCode,
      locationCode: pick.locationCode,
      qty: pick.qty,
    }))
    .sort(
      (left, right) =>
        left.skuCode.localeCompare(right.skuCode) ||
        left.locationCode.localeCompare(right.locationCode) ||
        left.qty - right.qty,
    );
  return JSON.stringify({
    action: 'confirm',
    taskId: input.taskId,
    picks,
  });
}
