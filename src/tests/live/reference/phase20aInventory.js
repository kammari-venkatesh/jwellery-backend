// Frozen Phase 20A admin stock list, kept only as the equivalence oracle for the
// Phase 20A.1 rewrite. Do not use it in application code.

import { Inventory } from '../../../models/Inventory.js';
import { Product } from '../../../models/Product.js';
import { ProductVariant } from '../../../models/ProductVariant.js';
import { pagedRows } from '../../../services/catalogue/shared.js';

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

export async function listStock(query) {
  const { rows, meta } = await pagedRows(
    ProductVariant,
    [
      { $match: query.status ? { status: query.status } : {} },
      {
        $lookup: {
          from: Product.collection.name,
          localField: 'productId',
          foreignField: '_id',
          as: 'product',
          pipeline: [{ $project: { _id: 0, publicId: 1 } }],
        },
      },
      { $unwind: '$product' },
      {
        $lookup: {
          from: Inventory.collection.name,
          localField: '_id',
          foreignField: 'variantId',
          as: 'stock',
          pipeline: [
            {
              $project: {
                _id: 0,
                availableStock: 1,
                reservedStock: 1,
                updatedAt: 1,
                lastAdjustment: 1,
              },
            },
          ],
        },
      },
      { $project: { _id: 0, publicId: 1, product: 1, stock: { $first: '$stock' } } },
    ],
    { publicId: 1 },
    query,
  );
  return {
    data: {
      items: rows.map(({ publicId, product, stock }) =>
        stockResponse(publicId, stock, product.publicId),
      ),
    },
    meta,
  };
}
