import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import mongoose from 'mongoose';
import { expect, it } from 'vitest';

import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { createStorageCheck } from '../../config/storageReadiness.js';
import { assertAuthenticationIndexes } from '../../services/auth/indexes.js';
import { checkCatalogueWriteStorage } from '../../services/catalogue/writeStorage.js';
import { checkCommerceStorage } from '../../services/commerce/storage.js';

const execute = promisify(execFile);
const script = fileURLToPath(new URL('../../../scripts/prepare-storage.mjs', import.meta.url));

it('plans without writing, rejects duplicate data, and repairs a missing index through an explicit rerun', async () => {
  const base = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
  const name = 'storage_' + randomUUID().replaceAll('-', '') + '_test';
  const uri = requireTestDatabaseUri(base.replace(/[^/]+$/, name));
  const run = (action, databaseName = name) =>
    execute(process.execPath, [script, action, databaseName], {
      timeout: 20000,
      env: { ...process.env, NODE_ENV: 'test', MONGODB_URI: uri },
    });
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false, directConnection: true });
  const { db } = mongoose.connection;
  try {
    await expect(run('--apply', 'wrong_test')).rejects.toMatchObject({
      stderr: expect.stringContaining('name does not match'),
    });
    expect((await run('--plan')).stdout).toContain('pending users.publicId');
    expect(await db.listCollections().toArray()).toEqual([]);
    await db.collection('users').insertMany([
      { publicId: 'duplicate', email: 'first@example.test' },
      { publicId: 'duplicate', email: 'second@example.test' },
    ]);
    await expect(run('--apply')).rejects.toMatchObject({
      stdout: expect.stringContaining('blocked users.publicId'),
    });
    expect(
      (await db.collection('users').listIndexes().toArray()).map(
        ({ name: indexName }) => indexName,
      ),
    ).toEqual(['_id_']);
    await db.collection('users').deleteMany({ publicId: 'duplicate' });
    expect((await run('--apply')).stdout).toContain('commerce storage verified');
    expect((await run('--apply')).stdout).not.toContain('pending');
    await expect(assertAuthenticationIndexes()).resolves.toBeUndefined();
    await expect(checkCatalogueWriteStorage()).resolves.toBe(true);

    let time = 0;
    const ready = createStorageCheck({ connectionGeneration: 0 }, checkCommerceStorage, {
      ttlMs: 10,
      now: () => time,
    });
    expect(await ready()).toBe(true);
    const receipts = db.collection('commercereceipts');
    const unique = (await receipts.listIndexes().toArray()).find(({ unique }) => unique);
    await receipts.dropIndex(unique.name);
    time = 10;
    expect(await ready()).toBe(false);
    expect((await run('--apply')).stdout).toContain(
      'pending commercereceipts.customerId,operation,key',
    );
    time = 20;
    expect(await ready()).toBe(true);
  } finally {
    await db.dropDatabase();
    await mongoose.disconnect();
  }
}, 40000);
