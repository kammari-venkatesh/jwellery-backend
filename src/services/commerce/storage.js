import { isDeepStrictEqual } from 'node:util';

import mongoose from 'mongoose';

import { CheckoutQuote } from '../../models/CheckoutQuote.js';
import { CommerceOrder } from '../../models/CommerceOrder.js';
import { CommerceReceipt } from '../../models/CommerceReceipt.js';
import { CustomerCommerce } from '../../models/CustomerCommerce.js';
import { PaymentEvent } from '../../models/PaymentEvent.js';
import { ApiError } from '../../utils/ApiError.js';

export const commerceModels = [
  CustomerCommerce,
  CommerceReceipt,
  CheckoutQuote,
  CommerceOrder,
  PaymentEvent,
];
export const commerceConflict = (message) => new ApiError(409, 'COMMERCE_CONFLICT', message);
export const commerceUnavailable = (message = 'Commerce write storage is unavailable') =>
  ApiError.serviceUnavailable(message);

export async function checkCommerceStorage() {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 }, { timeoutMS: 2000 });
  if (!hello.setName) return false;
  for (const Model of commerceModels) {
    const indexes = await Model.collection.listIndexes({ timeoutMS: 2000 }).toArray();
    const valid = Model.schema
      .indexes()
      .every(([keys, options]) =>
        indexes.some(
          (index) =>
            isDeepStrictEqual(Object.entries(keys), Object.entries(index.key)) &&
            Boolean(options.unique) === Boolean(index.unique) &&
            isDeepStrictEqual(options.partialFilterExpression, index.partialFilterExpression) &&
            options.expireAfterSeconds === index.expireAfterSeconds &&
            !index.collation &&
            !index.sparse,
        ),
      );
    if (!valid) return false;
  }
  return true;
}

export async function commerceTransaction(work) {
  const session = await mongoose.connection.startSession();
  const run = () =>
    session.withTransaction(() => work(session), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      timeoutMS: 8000,
    });
  try {
    try {
      return await run();
    } catch (error) {
      // First insert or a unique idempotency receipt may have won the race in another transaction.
      if (error?.code !== 11000) throw error;
      return await run();
    }
  } catch (error) {
    if (error?.code === 11000)
      throw commerceConflict('A matching commerce operation already exists');
    if ([20, 50, 251].includes(error?.code)) throw commerceUnavailable();
    throw error;
  } finally {
    await session.endSession();
  }
}
