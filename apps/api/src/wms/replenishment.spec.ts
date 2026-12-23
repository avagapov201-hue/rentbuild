import {
  availableToOrder,
  belowMinTriggered,
  describeMissingPickTarget,
  isOpenTaskStatus,
  pickFreeRemainder,
  qtyBelowMin,
  qtyManual,
  qtyOrderDeficit,
  selectPickTarget,
  selectSingleSource,
} from './replenishment';

describe('replenishment formulas', () => {
  it('triggers below-min from free pick remainder plus open assignments', () => {
    expect(belowMinTriggered(2, 1, 5)).toBe(true);
    expect(qtyBelowMin(10, 2, 1)).toBe(7);
    expect(belowMinTriggered(2, 3, 5)).toBe(false);
    expect(qtyBelowMin(10, 2, 3)).toBe(5);
  });

  it('computes order deficit without subtracting other orders assignments', () => {
    const available = availableToOrder(5, 3);
    expect(available).toBe(2);
    expect(qtyOrderDeficit(4, available, 1)).toBe(1);
    expect(qtyOrderDeficit(4, available, 1)).toBe(1);
  });

  it('computes manual quantity to the SKU target', () => {
    expect(qtyManual(10, 2, 3)).toBe(5);
    expect(qtyManual(10, 7, 3)).toBe(0);
  });

  it('treats exception tasks as still open', () => {
    expect(isOpenTaskStatus('open')).toBe(true);
    expect(isOpenTaskStatus('exception')).toBe(true);
    expect(isOpenTaskStatus('completed')).toBe(false);
    expect(isOpenTaskStatus('cancelled')).toBe(false);
  });

  it('does not return negative free remainders', () => {
    expect(pickFreeRemainder(2, 5)).toBe(0);
    expect(availableToOrder(2, 5)).toBe(0);
  });
});

describe('replenishment source and target selection', () => {
  const sources = [
    {
      locationId: 'a',
      locationCode: 'LOC-STORAGE-A',
      zone: 'Z1',
      proximity: 5,
      goodQty: 4,
      earliestExpiry: '2027-01-10',
      earliestLotCode: 'LOT-B',
      priority: 2,
    },
    {
      locationId: 'b',
      locationCode: 'LOC-STORAGE-B',
      zone: 'Z2',
      proximity: 1,
      goodQty: 8,
      earliestExpiry: '2026-12-01',
      earliestLotCode: 'LOT-A',
      priority: 1,
    },
  ];

  it('selects one source by lot/expiry, proximity or fixed priority', () => {
    expect(selectSingleSource('lot_expiry', sources)?.locationCode).toBe('LOC-STORAGE-B');
    expect(selectSingleSource('proximity', sources)?.locationCode).toBe('LOC-STORAGE-B');
    expect(selectSingleSource('fixed_priority', sources)?.locationCode).toBe('LOC-STORAGE-B');
  });

  it('selects the first compatible pick cell by explicit SKU priority', () => {
    const selected = selectPickTarget(
      [
        {
          locationId: 'p2',
          locationCode: 'LOC-PICK-B',
          active: true,
          kind: 'pick',
          compatible: true,
          capacity: 20,
          priority: 2,
        },
        {
          locationId: 'p1',
          locationCode: 'LOC-PICK-A',
          active: true,
          kind: 'pick',
          compatible: true,
          capacity: 20,
          priority: 1,
        },
      ],
      7,
    );
    expect(selected?.locationCode).toBe('LOC-PICK-A');
  });

  it('explains why no pick target is allowed', () => {
    expect(
      describeMissingPickTarget(
        [
          {
            locationId: 'p1',
            locationCode: 'LOC-PICK-A',
            active: true,
            kind: 'pick',
            compatible: true,
            capacity: 3,
            priority: 1,
          },
        ],
        7,
      ),
    ).toMatch(/вместимостью/);
  });
});
