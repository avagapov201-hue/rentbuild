import { describe, expect, it } from 'vitest';
import { createCommandId } from './command-id';

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe('createCommandId', () => {
  it('creates unique UUID v4 commandIds when randomUUID is unavailable on insecure HTTP', () => {
    const insecureCrypto = {
      getRandomValues: (bytes: Uint8Array) => globalThis.crypto.getRandomValues(bytes),
    };

    const first = createCommandId(insecureCrypto);
    const second = createCommandId(insecureCrypto);

    expect(first).toMatch(UUID_V4);
    expect(second).toMatch(UUID_V4);
    expect(first).not.toBe(second);
  });

  it('falls back to getRandomValues when randomUUID throws in an insecure context', () => {
    const insecureCrypto = {
      randomUUID: () => {
        throw new TypeError('crypto.randomUUID is not available in insecure contexts');
      },
      getRandomValues: (bytes: Uint8Array) => globalThis.crypto.getRandomValues(bytes),
    };

    expect(createCommandId(insecureCrypto)).toMatch(UUID_V4);
  });
});
