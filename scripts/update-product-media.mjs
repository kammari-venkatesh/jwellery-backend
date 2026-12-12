import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';

import mongoose from 'mongoose';

import { PRODUCTION_DATABASE_NAME } from '../src/config/databaseSelection.js';
import { loadEnv } from '../src/config/env.js';
import { requireTestDatabaseUri } from '../src/config/testDatabase.js';
import { Product } from '../src/models/Product.js';
import { checkImages } from '../src/services/catalogue/writeRules.js';
import {
  catalogueTransaction,
  checkCatalogueWriteStorage,
} from '../src/services/catalogue/writeStorage.js';
import { productPatch } from '../src/validation/catalogue.js';

const manifestUrl = new URL('../seeds/ayra-phase22b-media.json', import.meta.url);
const mediaOrigin = 'https://jwellery-frontend-azure.vercel.app';
const stems = {
  'demo-earrings-06': 'clio-petit-hoops',
  'demo-necklace-03': 'lyra-duo-layering-set',
  'demo-necklace-05': 'nora-halo-pendant',
  'demo-necklace-06': 'talia-paperclip-link-chain',
};
const suffixes = ['', '-alt', '-detail', '-worn'];
const roles = ['primary', 'alternate', 'detail', 'scale'];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const metadata = (record) => (Object.hasOwn(record, 'images') ? record.images : null);

export async function loadMediaPlan(origins) {
  const { version, products } = JSON.parse(await readFile(manifestUrl, 'utf8'));
  if (
    version !== 1 ||
    !isDeepStrictEqual(
      products.map(({ id }) => id),
      Object.keys(stems),
    )
  )
    throw new Error('The media manifest must contain the four exact products in order.');
  const checksums = new Set();
  return products.map(({ id, images }) => {
    if (images.length !== roles.length) throw new Error('Each product must have four views.');
    const refs = images.map(({ fileName, role, alt, width, height, sha256: hash }, index) => {
      if (
        role !== roles[index] ||
        fileName !== 'product-' + stems[id] + suffixes[index] + '.webp' ||
        !Number.isSafeInteger(width) ||
        !Number.isSafeInteger(height) ||
        width <= 0 ||
        height <= 0 ||
        width * 4 !== height * 3 ||
        !/^[a-f0-9]{64}$/.test(hash) ||
        checksums.has(hash)
      )
        throw new Error('Unexpected media file, role, dimensions, or checksum.');
      checksums.add(hash);
      return { url: mediaOrigin + '/media/catalogue/' + fileName, role, alt };
    });
    const after = productPatch.parse({ images: refs }).images;
    checkImages(after, origins);
    return { id, after, hashes: images.map((image) => image.sha256) };
  });
}

function recordFor(rows, target) {
  const row = rows.find(({ publicId }) => publicId === target.id);
  if (!row || row.slug !== target.id || row.status !== 'active')
    throw new Error('Expected active product with exact public ID and slug ' + target.id);
  return row;
}

async function readTargets(session) {
  return Product.collection
    .find(
      { publicId: { $in: Object.keys(stems) } },
      { session, projection: { publicId: 1, slug: 1, status: 1, images: 1 } },
    )
    .toArray();
}

export async function planMediaUpdate(targets) {
  const rows = await readTargets();
  return {
    version: 1,
    database: mongoose.connection.db.databaseName,
    products: targets.map((target) => {
      const row = recordFor(rows, target);
      return {
        id: target.id,
        objectId: String(row._id),
        before: metadata(row),
        after: target.after,
      };
    }),
  };
}

export async function updateMedia(targets, backup, rollback = false) {
  if (
    backup.version !== 1 ||
    backup.database !== mongoose.connection.db.databaseName ||
    !isDeepStrictEqual(
      backup.products.map(({ id, after }) => ({ id, after })),
      targets.map(({ id, after }) => ({ id, after })),
    )
  )
    throw new Error('Backup does not match this database and media plan.');
  return catalogueTransaction(
    async (session) => {
      const rows = await readTargets(session);
      const updated = [];
      for (const change of backup.products) {
        const row = recordFor(rows, change);
        if (String(row._id) !== change.objectId)
          throw new Error('Product was replaced: ' + change.id);
        const [expected, desired] = rollback
          ? [change.after, change.before]
          : [change.before, change.after];
        const current = metadata(row);
        if (isDeepStrictEqual(current, desired)) continue;
        if (!isDeepStrictEqual(current, expected))
          throw new Error('Image metadata changed since backup: ' + change.id);
        if (desired !== null) productPatch.parse({ images: desired });
        const result = await Product.collection.updateOne(
          {
            _id: row._id,
            images: expected === null ? { $exists: false } : expected,
          },
          desired === null ? { $unset: { images: '' } } : { $set: { images: desired } },
          { session },
        );
        if (result.modifiedCount !== 1) throw new Error('Concurrent image update: ' + change.id);
        updated.push(change.id);
      }
      return updated;
    },
    { serialize: false },
  );
}

async function verifyDeployedMedia(targets) {
  const refs = targets.flatMap(({ after, hashes }) => after.map(({ url }, i) => [url, hashes[i]]));
  for (const [url, hash] of refs) {
    const response = await fetch(url, {
      redirect: 'error',
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || response.headers.get('content-type')?.split(';')[0] !== 'image/webp')
      throw new Error('Deployed WebP unavailable: ' + url);
    const bytes = await response.arrayBuffer();
    if (sha256(Buffer.from(bytes)) !== hash)
      throw new Error('Deployed WebP checksum mismatch: ' + url);
  }
}

async function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      backup: { type: 'string' },
      'confirm-owner-approval': { type: 'boolean' },
    },
  });
  const [mode] = positionals;
  if (
    positionals.length !== 1 ||
    !['dry-run', 'apply', 'rollback'].includes(mode) ||
    !values.backup
  )
    throw new Error(
      'Usage: update-product-media.mjs dry-run|apply|rollback --backup <private file>',
    );
  const config = loadEnv();
  const { uri, dbName } = config.database;
  const production = config.isProduction && dbName === PRODUCTION_DATABASE_NAME;
  if (!production) requireTestDatabaseUri(uri);
  if (!dbName) throw new Error('An explicit database name is required.');
  if (production && mode !== 'dry-run' && !values['confirm-owner-approval'])
    throw new Error('Production changes require recorded owner approval.');
  const targets = await loadMediaPlan(config.catalogue.mediaOrigins);
  if (production && mode === 'apply') await verifyDeployedMedia(targets);
  await mongoose.connect(uri, {
    dbName,
    autoIndex: false,
    autoCreate: false,
    directConnection: !production,
    serverSelectionTimeoutMS: 5000,
  });
  try {
    if (mongoose.connection.db.databaseName !== dbName || !(await checkCatalogueWriteStorage()))
      throw new Error('Selected database does not have the required catalogue storage.');
    if (mode === 'dry-run') {
      const plan = await planMediaUpdate(targets);
      await writeFile(values.backup, JSON.stringify(plan, null, 2) + '\n', {
        mode: 0o600,
        flag: 'wx',
      });
      console.log(
        JSON.stringify({
          mode,
          database: dbName,
          changes: plan.products
            .filter(({ before, after }) => !isDeepStrictEqual(before, after))
            .map(({ id }) => id),
        }),
      );
    } else {
      const backup = JSON.parse(await readFile(values.backup, 'utf8'));
      console.log(
        JSON.stringify({
          mode,
          database: dbName,
          updated: await updateMedia(targets, backup, mode === 'rollback'),
        }),
      );
    }
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await run();
  } catch (error) {
    console.error(
      error?.constructor === Error ? error.message : 'Catalogue media operation failed',
    );
    process.exitCode = 1;
  }
}
