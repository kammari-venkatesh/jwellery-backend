import mongoose from 'mongoose';

import { randomUUID } from 'node:crypto';

import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { ApiError } from '../../utils/ApiError.js';
import {
  catalogueConflict,
  imageReferences,
  MAX_VARIANTS,
  pagedRows,
  QUERY_MS,
  requireRecord,
} from './shared.js';
import { resolveProductTaxonomy } from './taxonomy.js';
import { applyLifecycle, checkImages } from './writeRules.js';
import { catalogueTransaction } from './writeStorage.js';

const statusFilter = (query) => (query.status ? { status: query.status } : {});
const order = { publicId: 1 };

const productFields = {
  _id: 0,
  publicId: 1,
  slug: 1,
  name: 1,
  status: 1,
  featured: 1,
  images: 1,
  demonstration: 1,
  publishedAt: 1,
  updatedAt: 1,
};
const variantFields = {
  _id: 0,
  publicId: 1,
  sku: 1,
  options: 1,
  pricePaise: 1,
  currency: 1,
  saleEnabled: 1,
  status: 1,
  images: 1,
  updatedAt: 1,
};

async function findProduct(publicId, session) {
  return requireRecord(
    await Product.findOne({ publicId })
      .session(session ?? null)
      .maxTimeMS(QUERY_MS),
    'Product not found',
  );
}

function summarizeProduct(row, origins) {
  return {
    id: row.publicId,
    slug: row.slug,
    name: row.name,
    status: row.status,
    featured: Boolean(row.featured),
    demonstration: Boolean(row.demonstration),
    images: imageReferences(row.images, origins),
    publishedAt: row.publishedAt ?? null,
    updatedAt: row.updatedAt,
  };
}

function adminProduct(row, { root, child, collections }, origins) {
  return {
    ...summarizeProduct(row, origins),
    description: row.description,
    category: root?.slug ?? null,
    subcategory: child?.slug ?? null,
    collections: collections.map(({ slug }) => slug).sort(),
    tags: row.tags,
    occasions: row.occasions,
    gifting: row.gifting,
    finish: row.finish ?? null,
    baseMaterial: row.baseMaterial ?? null,
    plating: row.plating ?? null,
    decorativeStones: row.decorativeStones,
    specificationsVerified: Boolean(row.specificationsVerified),
    newArrival: Boolean(row.newArrival),
    bestsellerRank: row.bestsellerRank ?? null,
  };
}

function adminVariant(row, product, origins) {
  return {
    id: row.publicId,
    productId: product.publicId,
    sku: row.sku ?? null,
    options: row.options,
    pricePaise: row.pricePaise,
    currency: row.currency,
    saleEnabled: row.saleEnabled,
    status: row.status,
    images: imageReferences(row.images, origins),
    updatedAt: row.updatedAt,
  };
}

export async function listAdminProducts(query, origins) {
  const { rows, meta } = await pagedRows(
    Product,
    [{ $match: statusFilter(query) }, { $project: productFields }],
    order,
    query,
  );
  return { data: { items: rows.map((row) => summarizeProduct(row, origins)) }, meta };
}

export async function getAdminProduct(id, origins) {
  const row = await findProduct(id);
  const [root, child, collections] = await Promise.all([
    Category.findById(row.categoryId).select('slug').lean(),
    row.subcategoryId ? Category.findById(row.subcategoryId).select('slug').lean() : null,
    Collection.find({ _id: mongoose.trusted({ $in: row.collectionIds }) })
      .select('slug')
      .lean(),
  ]);
  return adminProduct(row, { root, child, collections }, origins);
}

function checkVerifiedSpecifications(row) {
  if (
    row.specificationsVerified &&
    !row.baseMaterial &&
    !row.plating &&
    row.decorativeStones.length === 0
  ) {
    throw new ApiError(
      400,
      'VALIDATION_ERROR',
      'Provide a supplier specification before attesting to verification',
    );
  }
}

async function checkProductPublication(row, taxonomy, origins, session) {
  if (row.demonstration) throw catalogueConflict('Demonstration products cannot be published');
  if (
    [taxonomy.root, taxonomy.child, ...taxonomy.collections].some(
      (entry) => entry && entry.status !== 'active',
    )
  ) {
    throw catalogueConflict('Activate the associated taxonomy before publishing');
  }
  checkImages(row.images, origins);
  if (!row.images.some(({ role }) => role === 'primary')) {
    throw catalogueConflict('Published products require a primary image');
  }
  if (!(await ProductVariant.exists({ productId: row._id, status: 'active' }).session(session))) {
    throw catalogueConflict('Published products require at least one active variant with a price');
  }
}

export async function writeProduct(id, input, origins) {
  return catalogueTransaction(async (session) => {
    const row = id
      ? await findProduct(id, session)
      : new Product({ publicId: input.id ?? randomUUID(), demonstration: false });
    const { id: _publicId, status, category, subcategory, collections, ...fields } = input;
    const priorStatus = row.status;
    applyLifecycle(row, status, fields.slug);
    if (fields.images) checkImages(fields.images, origins);
    if (
      fields.specificationsVerified === undefined &&
      ['baseMaterial', 'plating', 'decorativeStones'].some((field) => Object.hasOwn(fields, field))
    )
      fields.specificationsVerified = false;
    row.set(fields);
    const taxonomy = await resolveProductTaxonomy(
      { category, subcategory, collections },
      id ? row : null,
      session,
    );
    row.categoryId = taxonomy.root._id;
    row.subcategoryId = taxonomy.child?._id;
    row.collectionIds = taxonomy.collections.map(({ _id }) => _id);
    checkVerifiedSpecifications(row);
    if (row.status === 'active') {
      await checkProductPublication(row, taxonomy, origins, session);
      if (priorStatus !== 'active') row.publishedAt = new Date();
    }
    await row.save({ session });
    return adminProduct(row, taxonomy, origins);
  });
}

export async function listAdminVariants(id, query, origins) {
  const product = await findProduct(id);
  const { rows, meta } = await pagedRows(
    ProductVariant,
    [{ $match: { productId: product._id, ...statusFilter(query) } }, { $project: variantFields }],
    order,
    query,
  );
  return { data: { items: rows.map((row) => adminVariant(row, product, origins)) }, meta };
}

async function findVariant(product, publicId, session) {
  return requireRecord(
    await ProductVariant.findOne({ productId: product._id, publicId })
      .session(session ?? null)
      .maxTimeMS(QUERY_MS),
    'Variant not found',
  );
}

export async function getAdminVariant(id, variantId, origins) {
  const product = await findProduct(id);
  return adminVariant(await findVariant(product, variantId), product, origins);
}

export async function writeVariant(id, variantId, input, origins) {
  return catalogueTransaction(async (session) => {
    const product = await findProduct(id, session);
    if (product.status === 'archived') throw catalogueConflict('Archived products are read-only');
    const row = variantId
      ? await findVariant(product, variantId, session)
      : new ProductVariant({ publicId: input.id ?? randomUUID(), productId: product._id });
    if (
      !variantId &&
      (await ProductVariant.countDocuments({ productId: product._id }).session(session)) >=
        MAX_VARIANTS
    ) {
      throw catalogueConflict('This product has reached its variant limit');
    }
    const { id: _publicId, status, ...fields } = input;
    const wasActive = row.status === 'active';
    applyLifecycle(row, status);
    if (fields.images) checkImages(fields.images, origins);
    row.set(fields);
    if (row.status !== 'active') {
      if (fields.saleEnabled === true)
        throw catalogueConflict('Only an active variant can be sale-enabled');
      row.saleEnabled = false;
    }
    if (product.demonstration && row.saleEnabled)
      throw catalogueConflict('Demonstration variants cannot be sale-enabled');
    if (row.status === 'archived' && wasActive && product.status === 'active') {
      const alternative = await ProductVariant.exists({
        productId: product._id,
        status: 'active',
        _id: mongoose.trusted({ $ne: row._id }),
      }).session(session);
      if (!alternative)
        throw catalogueConflict('Publish another variant or archive the product first');
    }
    await row.save({ session });
    return adminVariant(row, product, origins);
  });
}
