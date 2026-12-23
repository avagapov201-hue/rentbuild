import { availableToReserve, isReservableLocationKind } from './availability';

describe('reservation availability', () => {
  it('subtracts active reservations from placed good quantity', () => {
    expect(availableToReserve(10, 4)).toBe(6);
    expect(availableToReserve(4, 4)).toBe(0);
  });

  it('does not return a negative available quantity', () => {
    expect(availableToReserve(3, 4)).toBe(0);
    expect(availableToReserve(0, 0)).toBe(0);
  });

  it('allows reservation only from storage locations', () => {
    expect(isReservableLocationKind('storage')).toBe(true);
    expect(isReservableLocationKind('receiving')).toBe(false);
    expect(isReservableLocationKind('hold')).toBe(false);
    expect(isReservableLocationKind('pick')).toBe(false);
    expect(isReservableLocationKind('quarantine')).toBe(false);
  });
});
