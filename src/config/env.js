import { z } from 'zod';

import { DEFAULT_SESSION_TTL_SECONDS } from '../constants/index.js';

import { resolveDatabaseSelection } from './databaseSelection.js';
import { requireTestDatabaseUri } from './testDatabase.js';

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'];

/** Treat empty strings (e.g. `PORT=`) as "not set" so defaults apply. */
const optional = (schema) => z.preprocess((value) => (value === '' ? undefined : value), schema);

function isBareOrigin(value) {
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) && url.origin === value;
  } catch {
    return false;
  }
}

const origin = z.string().refine(isBareOrigin, {
  message: 'must be an http(s) origin only (scheme://host[:port]) with no path or trailing slash',
});

const bodyUnits = { b: 1, kb: 1024, mb: 1024 ** 2 };

const integer = (min, max) => z.coerce.number().int().min(min).max(max);

const envSchema = z
  .object({
    NODE_ENV: optional(z.enum(['development', 'test', 'production']).default('development')),
    PORT: optional(integer(1, 65535).default(5001)),
    MONGODB_URI: optional(
      z
        .string()
        .regex(/^mongodb(\+srv)?:\/\/\S+$/, 'must start with mongodb:// or mongodb+srv://')
        .optional(),
    ),
    MONGODB_DB_NAME: optional(z.string().trim().optional()),
    CATALOGUE_MEDIA_ORIGINS: optional(
      z
        .string()
        .default('')
        .transform((value) =>
          value
            .split(',')
            .map((entry) => entry.trim())
            .filter(Boolean),
        )
        .pipe(
          z.array(origin.refine((value) => value.startsWith('https://'), 'must use https')).max(12),
        ),
    ),
    CLIENT_ORIGIN: optional(origin.default('http://localhost:5173')),
    ADMIN_ORIGIN: optional(origin.default('http://localhost:5174')),
    LOG_LEVEL: optional(z.enum(LOG_LEVELS).default('info')),
    TRUST_PROXY: optional(integer(0, 10).default(0)),
    JSON_BODY_LIMIT: optional(
      z
        .string()
        .refine((value) => {
          const parts = /^(\d+)(b|kb|mb)$/i.exec(value);
          if (!parts) return false;
          const size = Number(parts[1]) * bodyUnits[parts[2].toLowerCase()];
          return size >= 1 && size <= bodyUnits.mb;
        }, 'must specify a limit from 1b to 1mb, for example 100kb')
        .default('100kb'),
    ),
    RATE_LIMIT_WINDOW_MS: optional(integer(1000, 86_400_000).default(900_000)),
    RATE_LIMIT_MAX: optional(integer(1, 100_000).default(300)),
    MONGODB_SERVER_SELECTION_TIMEOUT_MS: optional(integer(500, 60_000).default(5000)),
    MONGODB_MAX_POOL_SIZE: optional(integer(1, 200).default(10)),
    AUTH_RATE_LIMIT_WINDOW_MS: optional(integer(1000, 3_600_000).default(900_000)),
    AUTH_RATE_LIMIT_MAX: optional(integer(1, 100).default(15)),
    AUTH_CUSTOMER_SESSION_TTL_SECONDS: optional(
      integer(300, 604_800).default(DEFAULT_SESSION_TTL_SECONDS.customer),
    ),
    AUTH_ADMIN_SESSION_TTL_SECONDS: optional(
      integer(300, 86_400).default(DEFAULT_SESSION_TTL_SECONDS.admin),
    ),
    AUTH_ADMIN_TOTP_KEY: optional(
      z
        .string()
        .refine((value) => {
          const key = Buffer.from(value, 'base64url');
          return key.length === 32 && key.toString('base64url') === value;
        }, 'must be a 32-byte base64url key')
        .optional(),
    ),
    SHUTDOWN_TIMEOUT_MS: optional(integer(1000, 120_000).default(10_000)),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'test' && env.MONGODB_URI) {
      try {
        requireTestDatabaseUri(env.MONGODB_URI);
      } catch (error) {
        ctx.addIssue({ code: 'custom', path: ['MONGODB_URI'], message: error.message });
      }
    }
    const selection = resolveDatabaseSelection({
      nodeEnv: env.NODE_ENV,
      uri: env.MONGODB_URI,
      dbName: env.MONGODB_DB_NAME,
    });
    for (const issue of selection.issues) {
      ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message });
    }
    if (env.NODE_ENV === 'production') {
      for (const name of ['CLIENT_ORIGIN', 'ADMIN_ORIGIN']) {
        if (!env[name].startsWith('https://')) {
          ctx.addIssue({ code: 'custom', path: [name], message: 'must use https in production' });
        }
      }
    }
  });

export class EnvValidationError extends Error {
  constructor(issues) {
    // Only variable names and rule messages are reported — never the supplied values.
    const lines = issues.map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`);
    super(`Invalid environment configuration:\n${lines.join('\n')}`);
    this.name = 'EnvValidationError';
  }
}

/**
 * Validates environment variables and returns a frozen, camelCased config object.
 * @param {Record<string, string | undefined>} source defaults to process.env
 */
export function loadEnv(source = process.env) {
  const result = envSchema.safeParse(source);
  if (!result.success) {
    throw new EnvValidationError(result.error.issues);
  }
  const env = result.data;
  const { dbName } = resolveDatabaseSelection({
    nodeEnv: env.NODE_ENV,
    uri: env.MONGODB_URI,
    dbName: env.MONGODB_DB_NAME,
  });

  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === 'production',
    port: env.PORT,
    logLevel: env.LOG_LEVEL,
    trustProxy: env.TRUST_PROXY,
    jsonBodyLimit: env.JSON_BODY_LIMIT,
    corsOrigins: Object.freeze([...new Set([env.CLIENT_ORIGIN, env.ADMIN_ORIGIN])]),
    rateLimit: Object.freeze({ windowMs: env.RATE_LIMIT_WINDOW_MS, max: env.RATE_LIMIT_MAX }),
    database: Object.freeze({
      uri: env.MONGODB_URI,
      dbName,
      directConnection: env.NODE_ENV === 'test',
      serverSelectionTimeoutMS: env.MONGODB_SERVER_SELECTION_TIMEOUT_MS,
      maxPoolSize: env.MONGODB_MAX_POOL_SIZE,
    }),
    catalogue: Object.freeze({ mediaOrigins: Object.freeze(env.CATALOGUE_MEDIA_ORIGINS) }),
    auth: Object.freeze({
      adminOrigin: env.ADMIN_ORIGIN,
      customerOrigin: env.CLIENT_ORIGIN,
      unifiedOrigin: env.CLIENT_ORIGIN === env.ADMIN_ORIGIN,
      sessionTtlSeconds: Object.freeze({
        customer: env.AUTH_CUSTOMER_SESSION_TTL_SECONDS,
        admin: env.AUTH_ADMIN_SESSION_TTL_SECONDS,
      }),
      rateLimit: Object.freeze({
        windowMs: env.AUTH_RATE_LIMIT_WINDOW_MS,
        max: env.AUTH_RATE_LIMIT_MAX,
      }),
      adminTotpKey: env.AUTH_ADMIN_TOTP_KEY,
    }),
    shutdownTimeoutMs: env.SHUTDOWN_TIMEOUT_MS,
  });
}
