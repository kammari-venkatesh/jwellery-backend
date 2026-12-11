import { randomUUID } from 'node:crypto';

import { CommerceReceipt } from '../../models/CommerceReceipt.js';
import { CustomerCommerce } from '../../models/CustomerCommerce.js';
import { Category } from '../../models/Category.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { ApiError } from '../../utils/ApiError.js';
import { limits } from '../../validation/commerce.js';
import { digestSecret } from '../auth/secrets.js';
import { validateCartLines } from '../catalogue/cartValidation.js';
import { publicProductDisplay, retainedProductDisplay } from '../catalogue/display.js';
import { commerceLineDetails } from './lineDetails.js';
import { commerceConflict, commerceTransaction } from './storage.js';

const receiptLifetime = 7 * 86_400_000;
const record = (customerId, session) =>
  CustomerCommerce.findOne({ customerId }).session(session ?? null);
const stateOf = (state) => state ?? { lines: [], wishlist: [], addresses: [], revision: 0 };
const lineDto = ({ productId, variantId, quantity }) => ({ productId, variantId, quantity });
const emptyCart = { lines: [], valid: true, merchandiseSubtotalPaise: 0, currency: 'INR' };
const sortKey = (left, right) => (left < right ? -1 : Number(left > right));

async function bag(state, session, mediaOrigins) {
  const lines = state.lines.map(lineDto);
  const validation = lines.length
    ? await validateCartLines(lines, {
        session,
        displayAccess: mediaOrigins ? 'owned' : undefined,
        mediaOrigins,
      })
    : emptyCart;
  return {
    ...validation,
    lines: commerceLineDetails(validation.lines),
    revision: state.revision,
    limits: { lineQuantity: limits.lineQuantity, lineCount: limits.lines },
  };
}

async function wishlistProducts(productIds, session, includeDisplay = false) {
  if (!productIds.length) return new Map();
  const rows = await Product.aggregate([
    { $match: { publicId: { $in: productIds } } },
    {
      $lookup: {
        from: Category.collection.name,
        localField: 'categoryId',
        foreignField: '_id',
        as: 'category',
        pipeline: [{ $match: { status: 'active', parentId: null } }, { $project: { _id: 1 } }],
      },
    },
    {
      $lookup: {
        from: Category.collection.name,
        localField: 'subcategoryId',
        foreignField: '_id',
        as: 'subcategory',
        pipeline: [{ $match: { status: 'active' } }, { $project: { parentId: 1 } }],
      },
    },
    {
      $lookup: {
        from: ProductVariant.collection.name,
        localField: '_id',
        foreignField: 'productId',
        as: 'variants',
        pipeline: [
          { $match: { status: 'active' } },
          { $limit: 48 },
          {
            $lookup: {
              from: Inventory.collection.name,
              localField: '_id',
              foreignField: 'variantId',
              as: 'inventory',
              pipeline: [{ $project: { availableStock: 1 } }],
            },
          },
          {
            $project: {
              _id: 0,
              available: {
                $and: [
                  { $eq: ['$saleEnabled', true] },
                  { $gt: [{ $ifNull: [{ $first: '$inventory.availableStock' }, 0] }, 0] },
                ],
              },
            },
          },
        ],
      },
    },
    {
      $project: {
        publicId: 1,
        name: 1,
        slug: 1,
        status: 1,
        demonstration: 1,
        ...(includeDisplay ? { images: 1, publishedAt: 1 } : {}),
        published: {
          $and: [
            { $gt: [{ $size: '$category' }, 0] },
            { $gt: [{ $size: '$variants' }, 0] },
            {
              $or: [
                { $eq: [{ $ifNull: ['$subcategoryId', null] }, null] },
                { $eq: [{ $first: '$subcategory.parentId' }, '$categoryId'] },
              ],
            },
          ],
        },
        available: { $anyElementTrue: ['$variants.available'] },
      },
    },
  ])
    .session(session ?? null)
    .option({ maxTimeMS: 3500 });
  return new Map(rows.map((row) => [row.publicId, row]));
}

function savedStatus(row) {
  if (!row) return 'removed';
  if (row.status === 'archived') return 'archived';
  if (row.status !== 'active' || row.demonstration || !row.published) return 'unavailable';
  return row.available ? 'available' : 'sold-out';
}

async function wishlist(state, session, mediaOrigins) {
  const products = await wishlistProducts(
    state.wishlist.map(({ productId }) => productId),
    session,
    Boolean(mediaOrigins),
  );
  return {
    items: state.wishlist.map(({ productId, addedAt }) => {
      const row = products.get(productId);
      const status = savedStatus(row);
      const published = status === 'available' || status === 'sold-out';
      return {
        productId,
        addedAt,
        status,
        product: published ? { id: productId, slug: row.slug, name: row.name } : null,
        ...(mediaOrigins
          ? {
              display: published
                ? publicProductDisplay(row, mediaOrigins)
                : retainedProductDisplay(row),
            }
          : {}),
      };
    }),
    revision: state.revision,
    limit: limits.wishlist,
  };
}

function addressList(state) {
  return {
    addresses: state.addresses.map((item) => ({
      ...item.toObject(),
      isDefault: item.id === state.defaultAddressId,
    })),
    revision: state.revision,
  };
}

async function modify(customerId, { action, response, receipt }, now) {
  return commerceTransaction(async (session) => {
    if (receipt) {
      const existing = await CommerceReceipt.findOne({
        customerId,
        operation: receipt.operation,
        key: receipt.key,
      })
        .session(session)
        .lean();
      if (existing) {
        if (existing.fingerprint !== receipt.fingerprint)
          throw commerceConflict('Idempotency key already belongs to a different merge');
        return existing.result;
      }
    }
    const state = (await record(customerId, session)) ?? new CustomerCommerce({ customerId });
    const change = await action(state, session);
    if (change.changed) {
      state.revision += 1;
      await state.save({ session });
    }
    const result = await response(state, session);
    if (receipt) {
      result.acknowledgements = change.acknowledgements;
      await new CommerceReceipt({
        customerId,
        ...receipt,
        result,
        expiresAt: new Date(now() + receiptLifetime),
      }).save({ session });
    }
    return result;
  });
}

function requireBoundedQuantity(quantity) {
  if (quantity > limits.lineQuantity)
    throw commerceConflict('The variant exceeds the quantity limit');
}

async function checkBagLine(line, session) {
  const current = await validateCartLines([line], { session });
  if (!current.valid) throw commerceConflict('The requested variant or quantity is unavailable');
}

function canonicalGroups(lines) {
  const variants = new Map();
  for (const { productId, variantId, quantity } of lines) {
    const identities = variants.get(variantId) ?? new Map();
    identities.set(productId, (identities.get(productId) ?? 0) + quantity);
    variants.set(variantId, identities);
  }
  return [...variants]
    .sort(([left], [right]) => sortKey(left, right))
    .map(([variantId, identities]) => ({
      variantId,
      items: [...identities]
        .sort(([left], [right]) => sortKey(left, right))
        .map(([productId, quantity]) => ({ productId, quantity })),
    }));
}

function mergeBagAction(groups) {
  return async (state, session) => {
    const candidates = groups
      .filter(({ items }) => items.length === 1)
      .map(({ variantId, items: [line] }) => ({ ...line, variantId }));
    const checks = candidates.length ? await validateCartLines(candidates, { session }) : emptyCart;
    const byVariant = new Map(checks.lines.map((item) => [item.variantId, item]));
    const existing = new Map(state.lines.map((line) => [line.variantId, line]));
    let changed = false;
    const acknowledgements = groups.map(({ variantId, items }) => {
      const checked = byVariant.get(variantId);
      const prior = existing.get(variantId);
      const productId = items.length === 1 ? items[0].productId : null;
      const requestedQuantity = items.reduce((total, item) => total + item.quantity, 0);
      let reason;
      if (!checked || (prior && prior.productId !== productId)) reason = 'variant-product-mismatch';
      else if (!prior && state.lines.length >= limits.lines) reason = 'bag-capacity';
      else if (checked.status === 'removed') reason = 'invalid-variant';
      else if (!checked.availableQuantity) reason = 'unavailable';
      if (reason)
        return {
          productId,
          variantId,
          requestedQuantity,
          acceptedQuantity: 0,
          status: 'rejected',
          reason,
        };
      const before = prior?.quantity ?? 0;
      const room = Math.max(0, Math.min(limits.lineQuantity, checked.availableQuantity) - before);
      const acceptedQuantity = Math.min(room, requestedQuantity);
      if (acceptedQuantity) {
        if (prior) prior.quantity += acceptedQuantity;
        else state.lines.push({ productId, variantId, quantity: acceptedQuantity });
        changed = true;
      }
      return {
        productId,
        variantId,
        requestedQuantity,
        acceptedQuantity,
        status:
          acceptedQuantity === requestedQuantity
            ? 'accepted'
            : acceptedQuantity > 0
              ? 'adjusted'
              : 'rejected',
        reason:
          acceptedQuantity === requestedQuantity
            ? null
            : checked.availableQuantity < limits.lineQuantity
              ? 'stock-limit'
              : 'quantity-limit',
      };
    });
    return { changed, acknowledgements };
  };
}

export function createCustomerCommerce(now = Date.now, { mediaOrigins = [] } = {}) {
  const mutate = (id, response, action, receipt) => modify(id, { action, response, receipt }, now);
  return {
    async getBag(id) {
      return bag(stateOf(await record(id)), undefined, mediaOrigins);
    },
    addLine(id, input) {
      return mutate(id, bag, async (state, session) => {
        const existing = state.lines.find((line) => line.variantId === input.variantId);
        if (existing && existing.productId !== input.productId)
          throw commerceConflict('Variant does not belong to the product');
        if (!existing && state.lines.length >= limits.lines)
          throw commerceConflict('The bag has reached its line limit');
        const quantity = (existing?.quantity ?? 0) + input.quantity;
        requireBoundedQuantity(quantity);
        await checkBagLine({ ...input, quantity }, session);
        if (existing) existing.quantity = quantity;
        else state.lines.push(input);
        return { changed: true };
      });
    },
    setQuantity(id, variantId, quantity) {
      return mutate(id, bag, async (state, session) => {
        const line = state.lines.find((item) => item.variantId === variantId);
        if (!line) throw ApiError.notFound('Bag line not found');
        if (quantity > line.quantity)
          await checkBagLine({ productId: line.productId, variantId, quantity }, session);
        const changed = line.quantity !== quantity;
        line.quantity = quantity;
        return { changed };
      });
    },
    removeLine(id, variantId) {
      return mutate(id, bag, (state) => {
        const next = variantId ? state.lines.filter((item) => item.variantId !== variantId) : [];
        const changed = next.length !== state.lines.length;
        if (changed) state.lines = next;
        return { changed };
      });
    },
    mergeBag(id, lines, key) {
      const groups = canonicalGroups(lines);
      return mutate(id, bag, mergeBagAction(groups), {
        key,
        operation: 'cart-merge',
        fingerprint: digestSecret(JSON.stringify(groups)),
      });
    },

    async getWishlist(id) {
      return wishlist(stateOf(await record(id)), undefined, mediaOrigins);
    },
    setSaved(id, productId, saved) {
      return mutate(id, wishlist, async (state, session) => {
        const index = state.wishlist.findIndex((item) => item.productId === productId);
        if (saved && index < 0) {
          const status = savedStatus((await wishlistProducts([productId], session)).get(productId));
          if (!['available', 'sold-out'].includes(status))
            throw ApiError.notFound('Product not found');
          if (state.wishlist.length >= limits.wishlist)
            throw commerceConflict('The wishlist has reached its limit');
          state.wishlist.push({ productId, addedAt: new Date(now()) });
          return { changed: true };
        }
        if (!saved && index >= 0) {
          state.wishlist.splice(index, 1);
          return { changed: true };
        }
        return { changed: false };
      });
    },
    mergeWishlist(id, ids, key) {
      const productIds = [...new Set(ids)].sort();
      return mutate(
        id,
        wishlist,
        async (state, session) => {
          const catalog = await wishlistProducts(productIds, session);
          const existing = new Set(state.wishlist.map(({ productId }) => productId));
          let changed = false;
          const acknowledgements = productIds.map((productId) => {
            if (existing.has(productId))
              return { productId, status: 'already-present', reason: null };
            const status = savedStatus(catalog.get(productId));
            if (!['available', 'sold-out'].includes(status))
              return { productId, status: 'rejected', reason: status };
            if (state.wishlist.length >= limits.wishlist)
              return { productId, status: 'rejected', reason: 'wishlist-capacity' };
            state.wishlist.push({ productId, addedAt: new Date(now()) });
            changed = true;
            return { productId, status: 'accepted', reason: null };
          });
          return { changed, acknowledgements };
        },
        { key, operation: 'wishlist-merge', fingerprint: digestSecret(JSON.stringify(productIds)) },
      );
    },

    async getAddresses(id) {
      return addressList(stateOf(await record(id)));
    },
    writeAddress(owner, addressId, input) {
      const id = addressId ?? randomUUID();
      return mutate(owner, addressList, (state) => {
        const { isDefault, ...fields } = input;
        if (addressId) {
          const current = state.addresses.find((item) => item.id === id);
          if (!current) throw ApiError.notFound('Address not found');
          current.set(fields);
        } else {
          if (state.addresses.length >= limits.addresses)
            throw commerceConflict('The address book has reached its limit');
          state.addresses.push({ ...fields, id });
        }
        if (isDefault || !state.defaultAddressId) state.defaultAddressId = id;
        else if (isDefault === false && state.defaultAddressId === id) {
          state.defaultAddressId = state.addresses.find((item) => item.id !== id)?.id ?? id;
        }
        return { changed: true };
      });
    },
    removeAddress(owner, id) {
      return mutate(owner, addressList, (state) => {
        const index = state.addresses.findIndex((item) => item.id === id);
        if (index < 0) throw ApiError.notFound('Address not found');
        state.addresses.splice(index, 1);
        if (state.defaultAddressId === id) state.defaultAddressId = state.addresses[0]?.id;
        return { changed: true };
      });
    },
  };
}
