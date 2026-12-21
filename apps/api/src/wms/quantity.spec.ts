import { parseCommandId, parsePositiveInt } from './quantity';

describe('quantity parsing', () => {
  it('accepts positive integers', () => {
    expect(parsePositiveInt(10)).toBe(10);
  });

  it('rejects zero, negative, fractional and non-numeric values', () => {
    expect(parsePositiveInt(0)).toBeNull();
    expect(parsePositiveInt(-1)).toBeNull();
    expect(parsePositiveInt(1.5)).toBeNull();
    expect(parsePositiveInt('10')).toBeNull();
    expect(parsePositiveInt(null)).toBeNull();
  });

  it('requires a non-empty commandId', () => {
    expect(parseCommandId('abc')).toBe('abc');
    expect(parseCommandId('  ')).toBeNull();
    expect(parseCommandId(12)).toBeNull();
  });
});
