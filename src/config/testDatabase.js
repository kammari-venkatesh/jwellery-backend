const isolatedTestUri =
  /^mongodb:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::([1-9]\d{0,4}))?\/([a-z][a-z0-9_]{0,49}_test)$/;

/** Opt-in test targets are single-node loopback only, with an explicit test database. */
export function requireTestDatabaseUri(value) {
  const match = typeof value === 'string' && isolatedTestUri.exec(value);
  if (!match || Number(match[1] ?? 27017) > 65535) {
    throw new Error(
      'Expected a loopback MongoDB URI with an explicit _test database and no options or credentials',
    );
  }
  return value;
}
