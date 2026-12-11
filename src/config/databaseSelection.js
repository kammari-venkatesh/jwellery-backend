const MONGO_SCHEME = /^mongodb(?:\+srv)?:\/\//i;
const VALID_DATABASE_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

export const PRODUCTION_DATABASE_NAME = 'ayra_production';
export const DISALLOWED_PRODUCTION_DATABASES = Object.freeze(
  new Set(['test', 'admin', 'local', 'config']),
);

/**
 * Extracts the database path segment from a MongoDB URI without invoking `new URL()` on
 * multi-host seed lists and without ever returning or embedding credentials.
 */
export function parseMongoDatabaseName(uri) {
  if (typeof uri !== 'string' || !MONGO_SCHEME.test(uri)) return { status: 'invalid' };
  const afterScheme = uri.replace(MONGO_SCHEME, '');
  const hashIndex = afterScheme.indexOf('#');
  const withoutHash = hashIndex === -1 ? afterScheme : afterScheme.slice(0, hashIndex);
  const queryIndex = withoutHash.indexOf('?');
  const beforeQuery = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex);
  const slashIndex = beforeQuery.indexOf('/');
  if (slashIndex === -1) return { status: 'missing' };

  const pathPart = beforeQuery.slice(slashIndex + 1);
  if (!pathPart) return { status: 'missing' };
  if (!VALID_DATABASE_NAME.test(pathPart)) return { status: 'invalid' };
  return { status: 'ok', dbName: pathPart };
}

export function isValidDatabaseName(value) {
  return typeof value === 'string' && VALID_DATABASE_NAME.test(value);
}

/**
 * Shared database selection & validation logic used identically by standalone Express
 * (`src/server.js`) and Vercel Serverless (`api/index.js`) via `loadEnv()`.
 *
 * Returns `{ dbName, issues }` where `issues` contains `{ path, message }` entries that never
 * include supplied URIs, credentials, or raw environment values.
 */
export function resolveDatabaseSelection({ nodeEnv, uri, dbName }) {
  const issues = [];
  const explicitDbName = typeof dbName === 'string' && dbName.length > 0 ? dbName : undefined;

  if (explicitDbName && !isValidDatabaseName(explicitDbName)) {
    issues.push({
      path: ['MONGODB_DB_NAME'],
      message: 'must be a valid MongoDB database name (letters, numbers, underscores, hyphens)',
    });
  }

  if (!uri) {
    if (nodeEnv === 'production') {
      issues.push({ path: ['MONGODB_URI'], message: 'is required in production' });
    }
    return { dbName: explicitDbName, issues };
  }

  const parsed = parseMongoDatabaseName(uri);
  if (parsed.status === 'invalid') {
    issues.push({
      path: ['MONGODB_URI'],
      message: 'must specify a valid database name path segment',
    });
  }

  const uriDbName = parsed.status === 'ok' ? parsed.dbName : undefined;
  if (uriDbName && explicitDbName && uriDbName !== explicitDbName) {
    issues.push({
      path: ['MONGODB_DB_NAME'],
      message: 'must match the database name specified in MONGODB_URI',
    });
  }

  const resolvedDbName = explicitDbName ?? uriDbName;

  if (nodeEnv === 'production') {
    if (!resolvedDbName && parsed.status !== 'invalid') {
      issues.push({
        path: ['MONGODB_URI'],
        message: 'must specify an explicit database name in production (or set MONGODB_DB_NAME)',
      });
    } else if (
      resolvedDbName &&
      DISALLOWED_PRODUCTION_DATABASES.has(resolvedDbName.toLowerCase())
    ) {
      const targetPath =
        explicitDbName && DISALLOWED_PRODUCTION_DATABASES.has(explicitDbName.toLowerCase())
          ? 'MONGODB_DB_NAME'
          : 'MONGODB_URI';
      issues.push({
        path: [targetPath],
        message: 'must not target the default test or system database in production',
      });
    }
  }

  return { dbName: resolvedDbName, issues };
}
