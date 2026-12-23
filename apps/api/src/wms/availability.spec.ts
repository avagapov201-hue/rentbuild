import {
  allocatePickReservation,
  availableToReserve,
  isReservableLocationKind,
} from './availability';

describe('reservation availability', () => {
  it('subtracts active reservations from placed good quantity', () => {
    expect(availableToReserve(10, 4)).toBe(6);
    expect(availableToReserve(4, 4)).toBe(0);
  });

  it('does not return a negative available quantity', () => {
    expect(availableToReserve(3, 4)).toBe(0);
    expect(availableToReserve(0, 0)).toBe(0);
  });

  it('allows reservation only from pick locations', () => {
    expect(isReservableLocationKind('pick')).toBe(true);
    expect(isReservableLocationKind('storage')).toBe(false);
    expect(isReservableLocationKind('receiving')).toBe(false);
    expect(isReservableLocationKind('hold')).toBe(false);
    expect(isReservableLocationKind('quarantine')).toBe(false);
    expect(isReservableLocationKind('pack')).toBe(false);
  });

  it('splits a full line across pick cells in the given priority order', () => {
    expect(
      allocatePickReservation(9, [
        { locationId: 'a', locationCode: 'LOC-PICK-A', availableQty: 5 },
        { locationId: 'b', locationCode: 'LOC-PICK-B', availableQty: 6 },
      ]),
    ).toEqual([
      { locationId: 'a', locationCode: 'LOC-PICK-A', qty: 5 },
      { locationId: 'b', locationCode: 'LOC-PICK-B', qty: 4 },
    ]);
  });

  it('rejects the whole line when pick cells cannot cover the requested quantity', () => {
    expect(
      allocatePickReservation(9, [
        { locationId: 'a', locationCode: 'LOC-PICK-A', availableQty: 3 },
        { locationId: 'b', locationCode: 'LOC-PICK-B', availableQty: 2 },
      ]),
    ).toBeNull();
  });
});
