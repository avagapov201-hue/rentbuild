import { assertDisposableTestDatabaseUrl } from './disposable-database-url';

describe('disposable test database URL guard', () => {
  it('accepts only the explicit loopback disposable URL', () => {
    expect(
      assertDisposableTestDatabaseUrl(
        'postgresql://rentbuild:rentbuild@127.0.0.1:55432/rentbuild_test',
      ).port,
    ).toBe('55432');
    expect(
      assertDisposableTestDatabaseUrl(
        'postgres://rentbuild:rentbuild@localhost:55432/rentbuild_test',
      ).hostname,
    ).toBe('localhost');
  });

  it('refuses missing, local-dev, production-like and non-loopback URLs before any connection', () => {
    const refused = [
      undefined,
      '',
      'not-a-url',
      'postgresql://rentbuild:rentbuild@127.0.0.1:5432/rentbuild',
      'postgresql://rentbuild:rentbuild@127.0.0.1:5432/rentbuild_test',
      'postgresql://rentbuild:rentbuild@127.0.0.1:55432/rentbuild',
      'postgresql://rentbuild:rentbuild@localhost:55432/rentbuild',
      'postgresql://rentbuild:rentbuild@host.docker.internal:55432/rentbuild_test',
      'postgresql://rentbuild:rentbuild@db.example:55432/rentbuild_test',
      'postgresql://rentbuild:rentbuild@10.0.0.8:55432/rentbuild_test',
    ];

    for (const value of refused) {
      expect(() => assertDisposableTestDatabaseUrl(value)).toThrow(
        /loopback:55432\/rentbuild_test/,
      );
    }
  });
});
