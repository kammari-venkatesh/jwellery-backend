import { isDeepStrictEqual } from 'node:util';

import mongoose from 'mongoose';

import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { StockAdjustment } from '../../models/StockAdjustment.js';
import { ApiError } from '../../utils/ApiError.js';
import { catalogueConflict } from './shared.js';

export const catalogueModels = [
  Category,
  Collection,
  Product,
  ProductVariant,
  Inventory,
  StockAdjustment,
];
export const catalogueControlCollection = 'catalogue_write_control';
const controlId = 'catalogue';

const control = () => mongoose.connection.db.collection(catalogueControlCollection);

export async function checkCatalogueWriteStorage() {
  const hello = await mongoose.connection.db.admin().command({ hello: 1 }, { timeoutMS: 2000 });
  if (!hello.setName && hello.msg !== 'isdbgrid') return false;

  for (const Model of catalogueModels) {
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
  return Boolean(
    await control().findOne({ _id: controlId }, { timeoutMS: 2000, projection: { _id: 1 } }),
  );
}

export async function catalogueTransaction(work, { serialize = true } = {}) {
  const session = await mongoose.connection.startSession();
  try {
    return await session.withTransaction(
      async () => {
        if (serialize) {
          // Update the same document first to serialize changes that can invalidate references.
          const result = await control().updateOne(
            { _id: controlId },
            { $inc: { revision: 1 } },
            { session },
          );
          if (result.matchedCount !== 1)
            throw ApiError.serviceUnavailable('Catalogue write storage is unavailable');
        }
        return work(session);
      },
      { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' }, timeoutMS: 8000 },
    );
  } catch (error) {
    if (error?.code === 11000)
      throw catalogueConflict('A catalogue identifier or variant option already exists');
    if ([20, 50, 251].includes(error?.code))
      throw ApiError.serviceUnavailable('Catalogue write was unavailable');
    throw error;
  } finally {
    await session.endSession();
  }
}
