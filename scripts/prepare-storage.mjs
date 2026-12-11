import { isDeepStrictEqual } from 'node:util';

import mongoose from 'mongoose';

import { loadEnv } from '../src/config/env.js';
import { AuthSession } from '../src/models/AuthSession.js';
import { User } from '../src/models/User.js';
import { assertAuthenticationIndexes } from '../src/services/auth/indexes.js';
import {
  catalogueControlCollection,
  catalogueModels,
  checkCatalogueWriteStorage,
} from '../src/services/catalogue/writeStorage.js';
import { checkCommerceStorage, commerceModels } from '../src/services/commerce/storage.js';

const models = [User, AuthSession, ...catalogueModels, ...commerceModels];
const keyMatches = (actual, keys) =>
  isDeepStrictEqual(Object.entries(actual.key), Object.entries(keys));
const hasOptions = (actual, options) =>
  Boolean(actual.unique) === Boolean(options.unique) &&
  actual.expireAfterSeconds === options.expireAfterSeconds &&
  isDeepStrictEqual(actual.partialFilterExpression, options.partialFilterExpression) &&
  !actual.sparse &&
  !actual.collation;

async function duplicates(model, keys, options) {
  const observedFields = Object.keys(keys);
  const [result] = await model.collection
    .aggregate(
      [
        ...(options.partialFilterExpression ? [{ $match: options.partialFilterExpression }] : []),
        {
          $group: {
            _id: observedFields.map((field) => ({ $ifNull: ['$' + field, null] })),
            count: { $sum: 1 },
            malformed: {
              $max: {
                $cond: [{ $or: observedFields.map((field) => ({ $isArray: '$' + field })) }, 1, 0],
              },
            },
          },
        },
        { $match: { $or: [{ count: { $gt: 1 } }, { malformed: 1 }] } },
        { $limit: 1 },
        { $project: { _id: 0, conflict: { $literal: true } } },
      ],
      { allowDiskUse: true, maxTimeMS: 60000 },
    )
    .toArray();
  return Boolean(result);
}

async function prepare(action, expectedDatabase) {
  const config = loadEnv();
  if (!config.database.uri || !expectedDatabase)
    throw new Error('An explicit database name and MONGODB_URI are required');
  await mongoose.connect(config.database.uri, {
    ...(config.database.dbName ? { dbName: config.database.dbName } : {}),
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 5000,
  });
  const { db } = mongoose.connection;
  if (db.databaseName !== expectedDatabase) throw new Error('Database name does not match');
  const hello = await db.admin().command({ hello: 1 }, { timeoutMS: 2000 });
  if (!hello.setName || !hello.isWritablePrimary)
    throw new Error('A writable replica-set primary is required');

  const pending = [];
  let blockers = 0;
  for (const model of models) {
    const { collection } = model;
    const exists = await db
      .listCollections({ name: collection.name }, { nameOnly: true })
      .hasNext();
    const actual = exists ? await collection.listIndexes().toArray() : [];
    for (const [keys, options] of model.schema.indexes()) {
      const label = collection.name + '.' + Object.keys(keys).join(',');
      if (actual.some((index) => keyMatches(index, keys) && hasOptions(index, options))) {
        process.stdout.write('present ' + label + '\n');
      } else if (
        actual.some((index) => keyMatches(index, keys)) ||
        (exists && options.unique && (await duplicates(model, keys, options)))
      ) {
        process.stdout.write('blocked ' + label + '\n');
        blockers++;
      } else {
        process.stdout.write('pending ' + label + '\n');
        pending.push({ collection, keys, options });
      }
    }
  }
  if (blockers)
    throw new Error('Index conflicts or duplicate values require a reviewed data correction');
  if (action === '--plan') return;
  for (const { collection, keys, options } of pending) {
    await collection.createIndex(keys, options);
  }
  await db
    .collection(catalogueControlCollection)
    .updateOne(
      { _id: 'catalogue' },
      { $setOnInsert: { revision: 0 } },
      { upsert: true, writeConcern: { w: 'majority' } },
    );
  await assertAuthenticationIndexes();
  if (!(await checkCatalogueWriteStorage()) || !(await checkCommerceStorage()))
    throw new Error('Storage verification failed');
  process.stdout.write('Authentication, catalogue and commerce storage verified\n');
}

const [action, databaseName] = process.argv.slice(2);
try {
  if (!['--plan', '--apply'].includes(action)) throw new Error('Expected --plan or --apply');
  await prepare(action, databaseName);
} catch (error) {
  // MongoDB messages can include connection details or values from unique indexes.
  process.stderr.write(
    error.constructor === Error
      ? error.message + '\n'
      : 'Storage preparation failed (' + error.name + ')\n',
  );
  process.exitCode = 1;
} finally {
  await mongoose.disconnect();
}
