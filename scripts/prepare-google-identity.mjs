import { pathToFileURL } from 'node:url';

import mongoose from 'mongoose';

import { loadEnv } from '../src/config/env.js';
import { User } from '../src/models/User.js';
import {
  googleIndexKeys,
  googleIndexOptions,
  matchesGoogleIndex,
} from '../src/services/auth/googleIdentityIndex.js';

export async function prepareGoogleIdentity(collection, action) {
  const indexes = await collection.listIndexes({ timeoutMS: 5000 }).toArray();
  if (indexes.some(matchesGoogleIndex)) return 'present';
  if (indexes.some((index) => index.name === googleIndexOptions.name || index.key.googleUid === 1))
    throw new Error('A conflicting Google identity index requires review');
  if (action === '--verify') throw new Error('The Google identity index is missing');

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
  if (conflicts) throw new Error('Duplicate Google identities require review');
  if (action === '--plan') return 'pending';

  await collection.createIndex(googleIndexKeys, googleIndexOptions);
  return prepareGoogleIdentity(collection, '--verify');
}

async function main() {
  const [action, databaseName, ...extra] = process.argv.slice(2);
  const { database } = loadEnv();
  if (
    extra.length ||
    !['--plan', '--apply', '--verify'].includes(action) ||
    !databaseName ||
    !database.uri ||
    databaseName !== database.dbName
  )
    throw new Error(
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
    if (mongoose.connection.db.databaseName !== databaseName) throw new Error('Database mismatch');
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
    const safe = error?.name === 'Error' ? error.message : 'Database index preparation failed';
    process.stderr.write(safe + '\n');
    process.exitCode = 1;
  }
}
