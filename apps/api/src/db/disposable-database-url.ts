const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const DISPOSABLE_PORT = '55432';
const DISPOSABLE_DATABASE = 'rentbuild_test';

export function assertDisposableTestDatabaseUrl(raw: string | undefined): URL {
  if (!raw) {
    throw new Error(
      'DATABASE_URL is required and must point to the disposable test database at loopback:55432/rentbuild_test',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(
      'Integration tests may run only against the disposable database at loopback:55432/rentbuild_test',
    );
  }

  const protocolOk = parsed.protocol === 'postgresql:' || parsed.protocol === 'postgres:';
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const database = decodeURIComponent(parsed.pathname.replace(/^\//, ''));

  if (
    !protocolOk ||
    !LOOPBACK_HOSTS.has(host) ||
    parsed.port !== DISPOSABLE_PORT ||
    database !== DISPOSABLE_DATABASE
  ) {
    throw new Error(
      'Integration tests may run only against the disposable database at loopback:55432/rentbuild_test',
    );
  }

  return parsed;
}
