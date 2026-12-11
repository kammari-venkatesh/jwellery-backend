import { describe, expect, it } from 'vitest';

import { EnvValidationError, loadEnv } from '../config/env.js';

describe('loadEnv', () => {
  it('applies safe defaults for local development', () => {
    const config = loadEnv({});

    expect(config).toMatchObject({
      nodeEnv: 'development',
      isProduction: false,
      port: 5001,
      logLevel: 'info',
      corsOrigins: ['http://localhost:5173', 'http://localhost:5174'],
      database: { uri: undefined },
    });
    expect(Object.isFrozen(config)).toBe(true);
  });

  it('treats empty values as unset', () => {
    expect(loadEnv({ PORT: '', MONGODB_URI: '' })).toMatchObject({
      port: 5001,
      database: { uri: undefined },
    });
  });

  it.each([
    ['PORT', { PORT: 'abc' }],
    ['PORT', { PORT: '70000' }],
    ['NODE_ENV', { NODE_ENV: 'staging' }],
    ['LOG_LEVEL', { LOG_LEVEL: 'verbose' }],
    ['CLIENT_ORIGIN', { CLIENT_ORIGIN: 'not-a-url' }],
    ['ADMIN_ORIGIN', { ADMIN_ORIGIN: 'http://localhost:5174/admin' }],
    ['MONGODB_URI', { MONGODB_URI: 'postgres://localhost/db' }],
  ])('rejects an invalid %s', (name, source) => {
    expect(() => loadEnv(source)).toThrow(EnvValidationError);
    expect(() => loadEnv(source)).toThrow(name);
  });

  it('requires MONGODB_URI in production', () => {
    expect(() => loadEnv({ NODE_ENV: 'production' })).toThrow(
      /MONGODB_URI: is required in production/,
    );
  });

  it('requires https origins in production', () => {
    const production = {
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://cluster.example.net/app',
    };

    expect(() => loadEnv(production)).toThrow(/CLIENT_ORIGIN: must use https in production/);
    expect(() =>
      loadEnv({
        ...production,
        CLIENT_ORIGIN: 'https://www.example.com',
        ADMIN_ORIGIN: 'https://admin.example.com',
      }),
    ).not.toThrow();
  });

  it('accepts a shared bare production HTTPS origin and retains the session lifetimes', () => {
    const origin = 'https://shop.example.test';
    const env = {
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://cluster.example.net/app',
      CLIENT_ORIGIN: origin,
      ADMIN_ORIGIN: origin,
    };
    const config = loadEnv(env);
    expect(config.corsOrigins).toEqual([origin]);
    expect(config.auth.unifiedOrigin).toBe(true);
    expect(config.auth.sessionTtlSeconds).toEqual({ customer: 86400, admin: 14400 });
    expect(() => loadEnv({ ...env, ADMIN_ORIGIN: origin + '/admin' })).toThrow(/ADMIN_ORIGIN/);
  });

  it('never echoes supplied values in the error message', () => {
    const secretUri = 'mysql://admin:SuperSecret123@db.internal/shop';

    expect(() => loadEnv({ MONGODB_URI: secretUri })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('SuperSecret123') }),
    );
  });
});

describe('test database isolation', () => {
  it.each(['127.0.0.1:27099', 'localhost', '[::1]:27099'])(
    'accepts explicit loopback %s',
    (host) => {
      const uri = 'mongodb://' + host + '/jewellery_test';
      expect(loadEnv({ NODE_ENV: 'test', MONGODB_URI: uri }).database).toMatchObject({
        uri,
        directConnection: true,
      });
    },
  );

  it.each([
    'mongodb+srv://localhost/jewellery_test',
    'mongodb://shop.example.com/jewellery_test',
    'mongodb://127.0.0.1,shop.example.com/jewellery_test',
    'mongodb://127.0.0.1:65536/jewellery_test',
    'mongodb://127.0.0.1/jewellery',
    'mongodb://127.0.0.1/jewellery_test?replicaSet=shared',
    'mongodb://user:secret@127.0.0.1/jewellery_test',
    'mongodb://127.0.0.1/jewellery%5ftest',
  ])('refuses an unsafe test target %s', (uri) => {
    expect(() => loadEnv({ NODE_ENV: 'test', MONGODB_URI: uri })).toThrow(/loopback MongoDB URI/);
  });
});

describe('request body configuration', () => {
  it.each(['0b', '2mb', '9999999999999999999kb'])('rejects unsafe limits (%s)', (limit) => {
    expect(() => loadEnv({ JSON_BODY_LIMIT: limit })).toThrow(/JSON_BODY_LIMIT/);
  });

  it('accepts the configured upper boundary', () => {
    expect(loadEnv({ JSON_BODY_LIMIT: '1mb' }).jsonBodyLimit).toBe('1mb');
  });
});

describe('production database selection hardening', () => {
  const prodBase = {
    NODE_ENV: 'production',
    CLIENT_ORIGIN: 'https://jwellery-frontend-azure.vercel.app',
    ADMIN_ORIGIN: 'https://jwellery-frontend-azure.vercel.app',
  };

  it.each([
    [
      'trailing slash with query',
      'mongodb+srv://user:S3cretPass@cluster0.example.net/?retryWrites=true',
    ],
    [
      'no slash before query',
      'mongodb+srv://user:S3cretPass@cluster0.example.net?retryWrites=true',
    ],
    ['host only without path', 'mongodb+srv://user:S3cretPass@cluster0.example.net'],
  ])(
    'rejects production MONGODB_URI with missing database name (%s) without leaking credentials',
    (_label, uri) => {
      let caught;
      try {
        loadEnv({ ...prodBase, MONGODB_URI: uri });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(EnvValidationError);
      expect(caught.message).toMatch(/MONGODB_URI/);
      expect(caught.message).not.toContain('S3cretPass');
      expect(caught.message).not.toContain('mongodb+srv://');
    },
  );

  it.each([
    [
      'default test DB in URI',
      { MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/test?retryWrites=true' },
    ],
    [
      'uppercase TEST DB in URI',
      { MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/TEST' },
    ],
    [
      'admin DB in URI',
      { MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/admin' },
    ],
    [
      'local DB in URI',
      { MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/local' },
    ],
    [
      'config DB in URI',
      { MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/config' },
    ],
    [
      'default test DB via MONGODB_DB_NAME',
      {
        MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/?retryWrites=true',
        MONGODB_DB_NAME: 'test',
      },
    ],
    [
      'nested slash in URI path',
      { MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/ayra_production/extra' },
    ],
    [
      'dot in DB name',
      { MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/ayra.prod' },
    ],
    [
      'mismatch between URI DB and MONGODB_DB_NAME',
      {
        MONGODB_URI: 'mongodb+srv://user:S3cretPass@cluster0.example.net/jewellery_dev',
        MONGODB_DB_NAME: 'ayra_production',
      },
    ],
  ])(
    'rejects incorrect or disallowed production database (%s) without leaking credentials',
    (_label, overrides) => {
      let caught;
      try {
        loadEnv({ ...prodBase, ...overrides });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(EnvValidationError);
      expect(caught.message).toMatch(/MONGODB_URI|MONGODB_DB_NAME/);
      expect(caught.message).not.toContain('S3cretPass');
      expect(caught.message).not.toContain('mongodb+srv://');
    },
  );

  it('resolves explicit ayra_production database via MONGODB_URI path, MONGODB_DB_NAME, or both matching', () => {
    const viaUri = loadEnv({
      ...prodBase,
      MONGODB_URI:
        'mongodb+srv://user:S3cretPass@cluster0.example.net/ayra_production?retryWrites=true&w=majority',
    });
    expect(viaUri.database.dbName).toBe('ayra_production');

    const viaEnvName = loadEnv({
      ...prodBase,
      MONGODB_URI:
        'mongodb+srv://user:S3cretPass@cluster0.example.net/?retryWrites=true&w=majority',
      MONGODB_DB_NAME: 'ayra_production',
    });
    expect(viaEnvName.database.dbName).toBe('ayra_production');

    const viaBoth = loadEnv({
      ...prodBase,
      MONGODB_URI:
        'mongodb+srv://user:S3cretPass@cluster0.example.net/ayra_production?retryWrites=true',
      MONGODB_DB_NAME: 'ayra_production',
    });
    expect(viaBoth.database.dbName).toBe('ayra_production');
  });
});
