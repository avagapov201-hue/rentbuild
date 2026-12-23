import { canonicalizePickCommand, evaluatePickConfirm } from './picking';

const allocations = [
  {
    skuId: 'sku-1',
    skuCode: 'SKU-TEST-001',
    locationId: 'a',
    locationCode: 'LOC-PICK-A',
    qty: 5,
  },
  {
    skuId: 'sku-1',
    skuCode: 'SKU-TEST-001',
    locationId: 'b',
    locationCode: 'LOC-PICK-B',
    qty: 4,
  },
  {
    skuId: 'sku-2',
    skuCode: 'SKU-TEST-002',
    locationId: 'a',
    locationCode: 'LOC-PICK-A',
    qty: 2,
  },
];

describe('evaluatePickConfirm', () => {
  it('accepts a full match of every active allocation', () => {
    expect(
      evaluatePickConfirm(allocations, [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 5 },
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-B', qty: 4 },
        { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-A', qty: 2 },
      ]),
    ).toEqual({
      ok: true,
      completeSkuCodes: ['SKU-TEST-001', 'SKU-TEST-002'],
      shortageSkuCodes: [],
    });
  });

  it('accepts a fully confirmed order line without requiring the other lines', () => {
    expect(
      evaluatePickConfirm(allocations, [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 5 },
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-B', qty: 4 },
      ]),
    ).toEqual({
      ok: true,
      completeSkuCodes: ['SKU-TEST-001'],
      shortageSkuCodes: [],
    });
  });

  it('rejects a foreign SKU', () => {
    expect(
      evaluatePickConfirm(allocations, [
        { skuCode: 'SKU-OTHER', locationCode: 'LOC-PICK-A', qty: 5 },
      ]),
    ).toEqual({ ok: false, kind: 'sku' });
  });

  it('rejects a cell that is not allocated to the order', () => {
    expect(
      evaluatePickConfirm(allocations, [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-C', qty: 1 },
      ]),
    ).toEqual({ ok: false, kind: 'cell' });
  });

  it('rejects over-pick above the allocated quantity', () => {
    expect(
      evaluatePickConfirm(allocations, [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 6 },
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-B', qty: 4 },
        { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-A', qty: 2 },
      ]),
    ).toEqual({ ok: false, kind: 'overpick' });
  });

  it('marks only the short submitted line and keeps a fully confirmed sibling line complete', () => {
    expect(
      evaluatePickConfirm(allocations, [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 5 },
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-B', qty: 3 },
        { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-A', qty: 2 },
      ]),
    ).toEqual({
      ok: true,
      completeSkuCodes: ['SKU-TEST-002'],
      shortageSkuCodes: ['SKU-TEST-001'],
    });
  });

  it('treats a missing allocation of a submitted line as that line shortage', () => {
    expect(
      evaluatePickConfirm(allocations, [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 5 },
      ]),
    ).toEqual({
      ok: true,
      completeSkuCodes: [],
      shortageSkuCodes: ['SKU-TEST-001'],
    });
  });
});

describe('canonicalizePickCommand', () => {
  it('treats reordered confirm picks as the same canonical payload', () => {
    const first = canonicalizePickCommand({
      action: 'confirm',
      taskId: 'task-1',
      picks: [
        { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-A', qty: 2 },
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 4 },
      ],
    });
    const second = canonicalizePickCommand({
      action: 'confirm',
      taskId: 'task-1',
      picks: [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 4 },
        { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-A', qty: 2 },
      ],
    });
    expect(first).toBe(second);
  });

  it('changes the canonical payload when confirm picks differ', () => {
    const original = canonicalizePickCommand({
      action: 'confirm',
      taskId: 'task-1',
      picks: [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 4 },
        { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-A', qty: 2 },
      ],
    });
    const changed = canonicalizePickCommand({
      action: 'confirm',
      taskId: 'task-1',
      picks: [
        { skuCode: 'SKU-TEST-001', locationCode: 'LOC-PICK-A', qty: 3 },
        { skuCode: 'SKU-TEST-002', locationCode: 'LOC-PICK-A', qty: 2 },
      ],
    });
    expect(original).not.toBe(changed);
  });
});
