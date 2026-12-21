const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type CryptoLike = {
  randomUUID?: () => string;
  getRandomValues?: (array: Uint8Array) => Uint8Array;
};

function formatUuidV4(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function uuidV4FromGetRandomValues(cryptoApi: CryptoLike): string {
  if (typeof cryptoApi.getRandomValues !== 'function') {
    throw new Error('Не удалось создать commandId: Web Crypto недоступен');
  }

  const bytes = new Uint8Array(16);
  cryptoApi.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  return formatUuidV4(bytes);
}

export function createCommandId(cryptoApi: CryptoLike = globalThis.crypto): string {
  if (typeof cryptoApi?.randomUUID === 'function') {
    try {
      const id = cryptoApi.randomUUID();
      if (typeof id === 'string' && UUID_V4.test(id)) {
        return id;
      }
    } catch {
      // randomUUID is Secure-Context-only and may throw on LAN HTTP origins.
    }
  }

  return uuidV4FromGetRandomValues(cryptoApi ?? {});
}
