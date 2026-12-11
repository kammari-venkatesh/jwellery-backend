import mongoose from 'mongoose';

import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { StockAdjustment } from '../../models/StockAdjustment.js';
import { ApiError } from '../../utils/ApiError.js';
import { pagedRows, QUERY_MS, requireRecord } from './shared.js';
import { catalogueTransaction } from './writeStorage.js';

const MAX_STOCK = mongoose.mongo.Long.fromNumber(Number.MAX_SAFE_INTEGER);
const replayWindowMs = 7 * 24 * 60 * 60 * 1000;

function stockResponse(variantId, inventory, productId) {
  const {
    availableStock = 0,
    reservedStock = 0,
    updatedAt = null,
    lastAdjustment = null,
  } = inventory ?? {};
  return {
    variantId,
    productId,
    initialized: Boolean(inventory),
    availableStock,
    reservedStock,
    totalStock: availableStock + reservedStock,
    stockStatus: availableStock > 0 ? 'in_stock' : 'out_of_stock',
    updatedAt,
    lastAdjustment: lastAdjustment
      ? {
          delta: lastAdjustment.delta,
          reason: lastAdjustment.reason,
          actorId: lastAdjustment.actorId,
          at: lastAdjustment.at,
        }
      : null,
  };
}

async function findStockVariant(variantId, session) {
  const variant = requireRecord(
    await ProductVariant.findOne({ publicId: variantId })
      .select('publicId productId')
      .session(session ?? null)
      .maxTimeMS(QUERY_MS)
      .lean(),
    'Variant not found',
  );
  const product = requireRecord(
    await Product.findById(variant.productId)
      .select('publicId')
      .session(session ?? null)
      .maxTimeMS(QUERY_MS)
      .lean(),
    'Product not found',
  );
  return { variant, product };
}

export async function getStock(variantId) {
  const { variant, product } = await findStockVariant(variantId);
  const stock = await Inventory.findOne({ variantId: variant._id }).maxTimeMS(QUERY_MS).lean();
  return stockResponse(variantId, stock, product.publicId);
}

export async function listStock(query) {
  const { rows, meta } = await pagedRows(
    ProductVariant,
    [
      { $match: query.status ? { status: query.status } : {} },
      // Adjacent pipeline-less joins run in the slot-based engine (Phase 20A.1); a
      // sub-pipeline or a stage between them would force per-variant classic lookups.
      {
        $lookup: {
          from: Product.collection.name,
          localField: 'productId',
          foreignField: '_id',
          as: 'product',
        },
      },
      {
        $lookup: {
          from: Inventory.collection.name,
          localField: '_id',
          foreignField: 'variantId',
          as: 'stock',
        },
      },
      // Variants without a product stay excluded from rows and totals.
      { $match: { 'product.0': { $exists: true } } },
      {
        $project: {
          _id: 0,
          publicId: 1,
          // A nested projection on the joined array would apply per element.
          productPublicId: { $first: '$product.publicId' },
          stock: {
            $first: {
              $map: {
                input: '$stock',
                as: 'row',
                in: {
                  availableStock: '$$row.availableStock',
                  reservedStock: '$$row.reservedStock',
                  updatedAt: '$$row.updatedAt',
                  lastAdjustment: '$$row.lastAdjustment',
                },
              },
            },
          },
        },
      },
    ],
    { publicId: 1 },
    query,
  );
  return {
    data: {
      items: rows.map(({ publicId, productPublicId, stock }) =>
        stockResponse(publicId, stock, productPublicId),
      ),
    },
    meta,
  };
}

const stockConflict = (message) => new ApiError(409, 'STOCK_CONFLICT', message);

export async function adjustStock(variantId, { delta, reason }, actorId, requestKey) {
  const at = new Date();
  const exactDelta = mongoose.mongo.Long.fromNumber(delta);
  const lastAdjustment = { delta, reason, actorId, at };
  const apply = () =>
    catalogueTransaction(
      async (session) => {
        const { variant, product } = await findStockVariant(variantId, session);
        const replay = await StockAdjustment.findOne({ actorId, requestKey })
          .session(session)
          .lean();
        if (replay) {
          if (
            !replay.variantId.equals(variant._id) ||
            replay.delta !== delta ||
            replay.reason !== reason
          ) {
            throw stockConflict('This adjustment key was already used for a different request');
          }
          return stockResponse(
            variantId,
            { ...replay, updatedAt: replay.at, lastAdjustment: replay },
            product.publicId,
          );
        }

        if (delta > 0) {
          await Inventory.collection.updateOne(
            { variantId: variant._id },
            {
              $setOnInsert: {
                variantId: variant._id,
                availableStock: 0,
                reservedStock: 0,
                createdAt: at,
              },
            },
            { session, upsert: true },
          );
        }

        // Use BSON int64 arithmetic for the guard. Three JS safe integers fit in int64 without rounding.
        const updated = await Inventory.collection.findOneAndUpdate(
          {
            variantId: variant._id,
            $expr: {
              $and: [
                { $gte: [{ $add: [{ $toLong: '$availableStock' }, exactDelta] }, 0] },
                {
                  $lte: [
                    {
                      $add: [
                        { $toLong: '$availableStock' },
                        { $toLong: '$reservedStock' },
                        exactDelta,
                      ],
                    },
                    MAX_STOCK,
                  ],
                },
              ],
            },
          },
          { $inc: { availableStock: exactDelta }, $set: { lastAdjustment, updatedAt: at } },
          { session, returnDocument: 'after' },
        );
        if (!updated)
          throw stockConflict('The adjustment would make stock negative or exceed its safe range');

        await new StockAdjustment({
          ...lastAdjustment,
          variantId: variant._id,
          requestKey,
          availableStock: updated.availableStock,
          reservedStock: updated.reservedStock,
          expiresAt: new Date(at.getTime() + replayWindowMs),
        }).save({ session });
        return stockResponse(variantId, updated, product.publicId);
      },
      { serialize: false },
    );
  try {
    return await apply();
  } catch (error) {
    if (error?.code !== 'CATALOGUE_CONFLICT') throw error;
    // Retry once to read a competing first-inventory insert or durable adjustment receipt.
    return apply();
  }
}
