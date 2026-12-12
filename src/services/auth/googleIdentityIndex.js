import { isDeepStrictEqual } from 'node:util';

import { User } from '../../models/User.js';
import { googleUnavailable } from './firebaseGoogle.js';

export const googleIndexKeys = { googleUid: 1 };
export const googleIndexOptions = {
  name: 'unique_google_customer_uid',
  unique: true,
  partialFilterExpression: { googleUid: { $type: 'string' } },
};

export const matchesGoogleIndex = (index) =>
  isDeepStrictEqual(index.key, googleIndexKeys) &&
  index.unique === true &&
  isDeepStrictEqual(index.partialFilterExpression, googleIndexOptions.partialFilterExpression) &&
  !index.collation &&
  !index.sparse;

export async function requireGoogleIndex() {
  try {
    const indexes = await User.collection.listIndexes({ timeoutMS: 2000 }).toArray();
    if (indexes.some(matchesGoogleIndex)) return;
  } catch {
    // Google identity remains unavailable while storage is unreachable.
  }
  throw googleUnavailable();
}
