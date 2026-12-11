import { EventEmitter } from 'node:events';

import { describe, expect, it, vi } from 'vitest';

import { createDatabase } from '../config/database.js';
import { redactConnectionStrings } from '../utils/redact.js';

import { silentLogger } from './helpers.js';

/** Minimal stand-in for mongoose: these are unit tests, not live MongoDB integration tests. */
function fakeMongoose({ readyState = 0, ping = vi.fn().mockResolvedValue({ ok: 1 }) } = {}) {
  const connection = Object.assign(new EventEmitter(), {
    readyState,
    db: { admin: () => ({ ping }) },
  });
  return {
    connection,
    connect: vi.fn(async () => {
      connection.readyState = 1;
    }),
    disconnect: vi.fn(async () => {
      connection.readyState = 0;
    }),
  };
}

const baseOptions = { serverSelectionTimeoutMS: 1000, maxPoolSize: 5, logger: silentLogger };

describe('createDatabase (mocked driver)', () => {
  it('skips connecting when no URI is configured', async () => {
    const mongooseInstance = fakeMongoose();
    const database = createDatabase({ ...baseOptions, uri: undefined, mongooseInstance });

    await expect(database.connect()).resolves.toBe(false);
    expect(mongooseInstance.connect).not.toHaveBeenCalled();
    await expect(database.checkHealth()).resolves.toBe(false);
  });

  it('connects with explicit timeout and pool options', async () => {
    const mongooseInstance = fakeMongoose();
    const uri = 'mongodb://localhost:27017/jewellery_test';
    const database = createDatabase({ ...baseOptions, uri, mongooseInstance });

    await database.connect();

    expect(mongooseInstance.connect).toHaveBeenCalledWith(
      uri,
      expect.objectContaining({
        serverSelectionTimeoutMS: 1000,
        connectTimeoutMS: 1000,
        maxPoolSize: 5,
        minPoolSize: 0,
        autoIndex: false,
        autoCreate: false,
      }),
    );
  });

  it('shares one connection attempt across callers and reuses the established pool', async () => {
    const mongooseInstance = fakeMongoose();
    const database = createDatabase({ ...baseOptions, uri: 'mongodb://x', mongooseInstance });

    await expect(Promise.all([database.connect(), database.connect()])).resolves.toEqual([
      true,
      true,
    ]);
    await expect(database.connect()).resolves.toBe(true);
    expect(mongooseInstance.connect).toHaveBeenCalledOnce();
    expect(mongooseInstance.connection.listenerCount('connected')).toBe(1);
  });

  it('clears a failed attempt so callers can retry', async () => {
    const mongooseInstance = fakeMongoose();
    mongooseInstance.connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const database = createDatabase({ ...baseOptions, uri: 'mongodb://x', mongooseInstance });

    await expect(database.connect()).rejects.toThrow();
    await expect(database.connect()).resolves.toBe(true);
    expect(mongooseInstance.connect).toHaveBeenCalledTimes(2);
  });

  it('propagates connection failures to the caller', async () => {
    const mongooseInstance = fakeMongoose();
    mongooseInstance.connect.mockRejectedValue(new Error('ECONNREFUSED'));
    const database = createDatabase({ ...baseOptions, uri: 'mongodb://x', mongooseInstance });

    await expect(database.connect()).rejects.toThrow('ECONNREFUSED');
  });

  it('is healthy only when connected and the ping succeeds', async () => {
    const database = createDatabase({
      ...baseOptions,
      uri: 'mongodb://x',
      mongooseInstance: fakeMongoose({ readyState: 1 }),
    });

    await expect(database.checkHealth()).resolves.toBe(true);
  });

  it.each([
    ['disconnected', { readyState: 0 }],
    ['connecting', { readyState: 2 }],
    ['ping fails', { readyState: 1, ping: vi.fn().mockRejectedValue(new Error('x')) }],
    ['ping hangs', { readyState: 1, ping: vi.fn(() => new Promise(() => {})) }],
  ])('is unhealthy when %s', async (_label, state) => {
    const database = createDatabase({
      ...baseOptions,
      uri: 'mongodb://x',
      mongooseInstance: fakeMongoose(state),
    });

    await expect(database.checkHealth({ timeoutMs: 20 })).resolves.toBe(false);
  });

  it('disconnects only when a connection exists', async () => {
    const idle = fakeMongoose();
    await createDatabase({
      ...baseOptions,
      uri: 'mongodb://x',
      mongooseInstance: idle,
    }).disconnect();
    expect(idle.disconnect).not.toHaveBeenCalled();

    const open = fakeMongoose({ readyState: 1 });
    await createDatabase({
      ...baseOptions,
      uri: 'mongodb://x',
      mongooseInstance: open,
    }).disconnect();
    expect(open.disconnect).toHaveBeenCalledOnce();
  });

  it('passes explicit dbName and refuses connected database mismatch', async () => {
    const matched = fakeMongoose();
    matched.connect.mockImplementation(async () => {
      matched.connection.readyState = 1;
      matched.connection.db.databaseName = 'ayra_production';
    });
    const db = createDatabase({
      ...baseOptions,
      uri: 'mongodb+srv://cluster.example.net/?retryWrites=true',
      dbName: 'ayra_production',
      mongooseInstance: matched,
    });
    expect(db.dbName).toBe('ayra_production');
    await expect(db.connect()).resolves.toBe(true);
    expect(matched.connect).toHaveBeenCalledWith(
      'mongodb+srv://cluster.example.net/?retryWrites=true',
      expect.objectContaining({ dbName: 'ayra_production' }),
    );

    const wrong = fakeMongoose();
    wrong.connect.mockImplementation(async () => {
      wrong.connection.readyState = 1;
      wrong.connection.db.databaseName = 'test';
    });
    const mismatchedDb = createDatabase({
      ...baseOptions,
      uri: 'mongodb+srv://cluster.example.net/?retryWrites=true',
      dbName: 'ayra_production',
      mongooseInstance: wrong,
    });
    await expect(mismatchedDb.connect()).rejects.toThrow(/does not match configured database/);
    expect(wrong.disconnect).toHaveBeenCalledOnce();
  });
});

describe('redactConnectionStrings', () => {
  it('removes credentials from MongoDB URIs', () => {
    expect(
      redactConnectionStrings('failed: mongodb+srv://shop:s3cret@cluster0.example.net/app'),
    ).toBe('failed: mongodb+srv://[REDACTED]@cluster0.example.net/app');
  });
});
