import { isDeepStrictEqual } from 'node:util';

import { AuthSession } from '../../models/AuthSession.js';
import { User } from '../../models/User.js';

/** Fail closed rather than taking authentication traffic without enforced unique keys or expiry. */
export async function assertAuthenticationIndexes() {
  for (const Model of [User, AuthSession]) {
    const actual = await Model.collection.listIndexes({ timeoutMS: 2000 }).toArray();
    for (const [key, options] of Model.schema.indexes()) {
      const exists = actual.some(
        (index) =>
          isDeepStrictEqual(Object.entries(index.key), Object.entries(key)) &&
          Boolean(index.unique) === Boolean(options.unique) &&
          index.expireAfterSeconds === options.expireAfterSeconds &&
          isDeepStrictEqual(index.partialFilterExpression, options.partialFilterExpression) &&
          !index.sparse &&
          !index.collation,
      );
      if (!exists) throw new Error('Required authentication index is missing');
    }
  }
}
