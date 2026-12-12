import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import mongoose from 'mongoose';
import { afterAll, beforeAll, expect, it } from 'vitest';

import {
  loadMediaPlan,
  planMediaUpdate,
  updateMedia,
} from '../../../scripts/update-product-media.mjs';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';

const exec = promisify(execFile);
const origin = 'https://jwellery-frontend-azure.vercel.app';
const dbName = 'phase22b_' + randomUUID().replaceAll('-', '') + '_test';

beforeAll(async () => {
  const base = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
  const uri = requireTestDatabaseUri(base.replace(/[^/]+$/, dbName));
  const env = {
    ...process.env,
    NODE_ENV: 'test',
    MONGODB_URI: uri,
    MONGODB_DB_NAME: dbName,
  };
  await mongoose.connect(uri, {
    directConnection: true,
    autoIndex: false,
    autoCreate: false,
  });
  await exec(process.execPath, ['scripts/prepare-storage.mjs', '--apply', dbName], { env });

  const seedUrl = new URL('../../../seeds/ayra-catalogue-proposal.json', import.meta.url);
  const seed = JSON.parse(await readFile(seedUrl, 'utf8'));
  const fixtureDir = await mkdtemp(join(tmpdir(), 'ayra-media-seed-'));
  try {
    // Import the real catalogue fields without requiring a sibling storefront checkout.
    // Add the original image references below. The browser suite verifies the image bytes.
    const fixturePath = join(fixtureDir, 'catalogue.json');
    const products = seed.products.map((product) => ({ ...product, images: [] }));
    await writeFile(fixturePath, JSON.stringify({ ...seed, products }));
    await exec(
      process.execPath,
      [
        'scripts/import-catalogue.mjs',
        '--apply',
        '--database',
        dbName,
        '--mode',
        'publish',
        '--confirm-owner-approval',
        '--seed',
        fixturePath,
      ],
      { env },
    );
    await Product.collection.bulkWrite(
      seed.products.map(({ id, images }) => ({
        updateOne: {
          filter: { publicId: id },
          update: {
            $set: {
              images: (images ?? []).map(({ fileName, role, alt }) => ({
                url: origin + '/media/catalogue/' + fileName,
                role,
                alt,
              })),
            },
          },
        },
      })),
    );
  } finally {
    await rm(fixtureDir, { recursive: true, force: true });
  }
});

afterAll(async () => {
  if (mongoose.connection.db?.databaseName === dbName) await mongoose.connection.db.dropDatabase();
  await mongoose.disconnect();
});

it('plans four changes, updates only media, safely replays, and rolls back the full 24-product fixture', async () => {
  const targets = await loadMediaPlan([origin]);
  const snapshot = async () => ({
    products: await Product.collection
      .find({}, { sort: { publicId: 1 }, projection: { images: 0 } })
      .toArray(),
    variants: await ProductVariant.collection.find({}, { sort: { publicId: 1 } }).toArray(),
    inventory: await Inventory.collection.find({}, { sort: { _id: 1 } }).toArray(),
  });
  const original = await snapshot();
  const plan = await planMediaUpdate(targets);
  expect(await planMediaUpdate(targets)).toEqual(plan);
  expect(original.products).toHaveLength(24);
  expect(original.variants).toHaveLength(154);
  expect(original.inventory).toHaveLength(154);
  expect(original.variants.every((v) => !v.saleEnabled)).toBe(true);
  expect(await updateMedia(targets, plan)).toEqual(targets.map(({ id }) => id));
  expect(await updateMedia(targets, plan)).toEqual([]);
  const published = await Product.collection.find({}).toArray();
  expect(
    new Set(published.map((p) => p.images.find(({ role }) => role === 'primary')?.url)).size,
  ).toBe(24);
  for (const row of await planMediaUpdate(targets).then((result) => result.products))
    expect(row.before).toEqual(row.after);
  expect(await snapshot()).toEqual(original);
  expect(await updateMedia(targets, plan, true)).toEqual(targets.map(({ id }) => id));
  expect(await updateMedia(targets, plan, true)).toEqual([]);
  expect(await planMediaUpdate(targets)).toEqual(plan);
  expect(await snapshot()).toEqual(original);
});

it('refuses a stale backup and aborts other product updates in the transaction', async () => {
  const targets = await loadMediaPlan([origin]);
  const plan = await planMediaUpdate(targets);
  const last = plan.products.at(-1);
  await Product.collection.updateOne(
    { publicId: last.id },
    {
      $set: {
        images: [{ ...last.after[0], alt: 'Concurrent authorized edit' }],
      },
    },
  );
  await expect(updateMedia(targets, plan)).rejects.toThrow(/changed since backup/);
  const current = await planMediaUpdate(targets);
  expect(current.products.slice(0, -1)).toEqual(plan.products.slice(0, -1));
  expect(current.products.at(-1).before[0].alt).toBe('Concurrent authorized edit');
  await expect(updateMedia(targets, { ...plan, database: 'wrong_test' })).rejects.toThrow(
    /does not match/,
  );
});
