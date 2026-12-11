import mongoose from 'mongoose';

import { Category } from '../../models/Category.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { cartValidationInput } from '../../validation/catalogue.js';
import { describeVariant, publicProductDisplay, retainedProductDisplay } from './display.js';
import { catalogueConflict, imageReferences, QUERY_MS } from './shared.js';

const byPublicId = (rows) => new Map(rows.map((row) => [row.publicId, row]));
const related = (rows, key = '_id') => new Map(rows.map((row) => [String(row[key]), row]));
const lookup = (Model, filter, fields) =>
  Model.find(filter).select(fields).maxTimeMS(QUERY_MS).lean();

function totalsFor(lines) {
  const totals = new Map();
  for (const line of lines) {
    const total = (totals.get(line.variantId) ?? 0) + line.quantity;
    if (!Number.isSafeInteger(total))
      throw catalogueConflict('Requested quantity exceeds its safe range');
    totals.set(line.variantId, total);
  }
  return totals;
}

/** Read-only. Results reflect observed catalogue and available stock and never reserve it. */
export async function validateCartLines(
  input,
  { session, includeSnapshots = false, displayAccess, mediaOrigins = [] } = {},
) {
  const lines = cartValidationInput.parse(input);
  const totals = totalsFor(lines);
  const readPair = async (first, second) =>
    session
      ? [await first.session(session), await second.session(session)]
      : Promise.all([first, second]);
  const [products, variants] = await readPair(
    lookup(
      Product,
      {
        publicId: mongoose.trusted({ $in: [...new Set(lines.map(({ productId }) => productId))] }),
      },
      'publicId categoryId subcategoryId status demonstration' +
        (includeSnapshots || displayAccess ? ' name slug images' : '') +
        (displayAccess === 'owned' ? ' publishedAt' : ''),
    ),
    lookup(
      ProductVariant,
      { publicId: mongoose.trusted({ $in: [...totals.keys()] }) },
      'publicId productId status saleEnabled pricePaise currency' +
        (includeSnapshots ? ' sku' : '') +
        (includeSnapshots || displayAccess ? ' options' : ''),
    ),
  );
  const [inventory, categories] = await readPair(
    lookup(
      Inventory,
      { variantId: mongoose.trusted({ $in: variants.map(({ _id }) => _id) }) },
      'variantId availableStock',
    ),
    lookup(
      Category,
      {
        _id: mongoose.trusted({
          $in: products.flatMap(({ categoryId, subcategoryId }) =>
            subcategoryId ? [categoryId, subcategoryId] : [categoryId],
          ),
        }),
        status: 'active',
      },
      'parentId',
    ),
  );
  const productMap = byPublicId(products);
  const variantMap = byPublicId(variants);
  const stockMap = related(inventory, 'variantId');
  const categoryMap = related(categories);
  let merchandiseSubtotalPaise = 0;
  const snapshots = [];

  const results = lines.map((line) => {
    const product = productMap.get(line.productId);
    const variant = variantMap.get(line.variantId);
    const root = categoryMap.get(String(product?.categoryId));
    const child = categoryMap.get(String(product?.subcategoryId));
    const matches = product && variant?.productId?.equals?.(product._id);
    const publiclyVisible = Boolean(
      matches &&
      product.status === 'active' &&
      !product.demonstration &&
      root &&
      !root.parentId &&
      (!product.subcategoryId || child?.parentId?.equals(root._id)) &&
      variant.status === 'active',
    );
    const display = displayAccess
      ? {
          display: publiclyVisible
            ? publicProductDisplay(product, mediaOrigins)
            : displayAccess === 'owned'
              ? retainedProductDisplay(product)
              : null,
          variantDescription: publiclyVisible ? describeVariant(variant.options) : null,
        }
      : undefined;
    const unavailable = (status) => ({
      ...line,
      status,
      unitPricePaise: null,
      availableQuantity: 0,
      ...display,
    });

    if (!matches) return unavailable('removed');
    if (
      !publiclyVisible ||
      !variant.saleEnabled ||
      !Number.isSafeInteger(variant.pricePaise) ||
      variant.pricePaise < 0 ||
      variant.currency !== 'INR'
    )
      return unavailable('unavailable');

    const availableQuantity = stockMap.get(String(variant._id))?.availableStock ?? 0;
    if (!Number.isSafeInteger(availableQuantity) || availableQuantity < 0)
      return unavailable('unavailable');
    const status =
      availableQuantity >= totals.get(line.variantId)
        ? 'available'
        : availableQuantity > 0
          ? 'quantity-unavailable'
          : 'unavailable';
    if (status === 'available') {
      const linePaise = line.quantity * variant.pricePaise;
      if (!Number.isSafeInteger(linePaise + merchandiseSubtotalPaise)) {
        throw catalogueConflict('The merchandise subtotal exceeds its safe range');
      }
      merchandiseSubtotalPaise += linePaise;
      if (includeSnapshots) {
        const images = imageReferences(product.images, mediaOrigins);
        snapshots.push({
          ...line,
          variantRef: variant._id,
          productName: product.name,
          slug: product.slug,
          sku: variant.sku,
          options: variant.options,
          image: images.find(({ role }) => role === 'primary') ?? images[0],
          unitPricePaise: variant.pricePaise,
          lineSubtotalPaise: linePaise,
        });
      }
    }
    return { ...line, status, unitPricePaise: variant.pricePaise, availableQuantity, ...display };
  });
  return {
    lines: results,
    currency: 'INR',
    merchandiseSubtotalPaise,
    valid: results.every(({ status }) => status === 'available'),
    ...(includeSnapshots ? { snapshots } : {}),
  };
}
