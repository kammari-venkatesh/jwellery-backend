import { pathToFileURL } from 'node:url';

import mongoose from 'mongoose';

import { loadEnv } from '../src/config/env.js';
import { User } from '../src/models/User.js';
import {
  googleIndexKeys,
  googleIndexOptions,
  matchesGoogleIndex,
} from '../src/services/auth/googleIdentityIndex.js';

const actions = ['--plan', '--apply', '--verify'];

class MigrationError extends Error {}

export async function prepareGoogleIdentity(collection, action) {
  if (!actions.includes(action)) throw new MigrationError('Invalid index preparation action');
  const indexes = await collection.listIndexes({ timeoutMS: 5000 }).toArray();
  if (indexes.some(matchesGoogleIndex)) return 'present';
  if (
    indexes.some(
      (index) => index.name === googleIndexOptions.name || Object.hasOwn(index.key, 'googleUid'),
    )
  )
    throw new MigrationError('A conflicting Google identity index requires review');
  if (action === '--verify') throw new MigrationError('The Google identity index is missing');

  const conflicts = await collection
    .aggregate(
      [
        { $match: googleIndexOptions.partialFilterExpression },
        { $group: { _id: '$googleUid', count: { $sum: 1 } } },
        { $match: { count: { $gt: 1 } } },
        { $limit: 1 },
        { $project: { _id: 0, count: 1 } },
      ],
      { maxTimeMS: 60_000 },
    )
    .hasNext();
  if (conflicts) throw new MigrationError('Duplicate Google identities require review');
  if (action === '--plan') return 'pending';

  await collection.createIndex(googleIndexKeys, googleIndexOptions);
  return prepareGoogleIdentity(collection, '--verify');
}

async function main() {
  const [action, databaseName, ...extra] = process.argv.slice(2);
  const { database } = loadEnv();
  if (
    extra.length ||
    !actions.includes(action) ||
    !databaseName ||
    !database.uri ||
    databaseName !== database.dbName
  )
    throw new MigrationError(
      'Usage: prepare-google-identity.mjs --plan|--apply|--verify <configured database>',
    );

  try {
    await mongoose.connect(database.uri, {
      dbName: database.dbName,
      directConnection: database.directConnection,
      autoCreate: false,
      autoIndex: false,
      serverSelectionTimeoutMS: 5000,
    });
    if (mongoose.connection.db.databaseName !== databaseName)
      throw new MigrationError('Database mismatch');
    const state = await prepareGoogleIdentity(User.collection, action);
    process.stdout.write(state + ' users.googleUid\n');
  } finally {
    await mongoose.disconnect();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    await main();
  } catch (error) {
    // Operational errors may include driver details. Avoid printing connection information.
    const safe =
      error instanceof MigrationError ? error.message : 'Database index preparation failed';
    process.stderr.write(safe + '\n');
    process.exitCode = 1;
  }
}
