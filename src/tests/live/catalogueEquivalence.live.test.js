import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDatabase } from '../../config/database.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { Product } from '../../models/Product.js';
import {
  cataloguePipeline,
  getProductBySlug,
  listProducts,
  loadPublicTaxonomy,
  TAXONOMY_INLINE_LIMIT,
} from '../../services/catalogue/discovery.js';
import { listStock } from '../../services/catalogue/inventory.js';
import { MAX_VARIANTS } from '../../services/catalogue/shared.js';
import { catalogueModels } from '../../services/catalogue/writeStorage.js';
import { productListInput, productSearchInput } from '../../validation/catalogue.js';
import { silentLogger } from '../helpers.js';
import * as reference from './reference/phase20aDiscovery.js';
import * as referenceStock from './reference/phase20aInventory.js';

const origins = ['https://media.example.test'];
const { ObjectId } = mongoose.Types;

/** Small deterministic PRNG so failures reproduce from the seed alone. */
function random(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (items) => items[Math.floor(next() * items.length)];
  const chance = (p) => next() < p;
  const subset = (items, max) =>
    Array.from({ length: Math.floor(next() * (max + 1)) }, () => pick(items));
  return { next, pick, chance, subset };
}

const words = ['pearl', 'gold', 'matte', 'polished', 'glass', 'band', 'édit', 'hoop', 'charm'];
const stones = ['pearl', 'glass', 'onyx', 'opal'];
const tags = ['handmade', 'gift', 'stackable', 'minimal'];
const finishes = ['matte', 'polished', 'brushed', '', undefined];
const materials = ['brass', 'silver', 'steel', undefined];

async function seedCatalogue(db, seed, size, { taxonomyPadding = 0 } = {}) {
  const r = random(seed);
  const roots = Array.from({ length: 6 }, (_, i) => ({
    _id: new ObjectId(),
    slug: 'root-' + i,
    name: i === 5 ? '$Dollar Root' : 'Root ' + i,
    status: i === 4 ? 'archived' : 'active',
    parentId: i % 2 ? null : undefined,
    ...(i % 3 ? { searchName: 'root ' + i } : {}),
  }));
  const children = roots.flatMap((root, i) =>
    ['edit', 'stack', 'mini'].slice(0, 1 + (i % 3)).map((slug, j) => ({
      _id: new ObjectId(),
      slug,
      name: 'Child ' + i + '-' + j,
      status: j === 2 ? 'archived' : 'active',
      parentId: root._id,
    })),
  );
  // Padding pushes the active taxonomy over the inline limit to exercise the lookup fallback.
  const padding = Array.from({ length: taxonomyPadding }, (_, i) => ({
    _id: new ObjectId(),
    slug: 'padding-' + i,
    name: 'Padding ' + i,
    status: 'active',
    parentId: null,
  }));
  const collections = Array.from({ length: 8 }, (_, i) => ({
    _id: new ObjectId(),
    slug: 'collection-' + ((i * 5) % 8),
    name: 'Collection ' + i,
    status: i % 4 === 3 ? 'archived' : 'active',
    ...(i % 2 ? { searchName: 'collection ' + i + ' edit' } : {}),
  }));
  const strip = (row) =>
    Object.fromEntries(Object.entries(row).filter(([, value]) => value !== undefined));
  await db.collection('categories').insertMany([...roots, ...children, ...padding].map(strip));
  await db.collection('collections').insertMany(collections);

  const products = [];
  const variants = [];
  const inventory = [];
  for (let i = 0; i < size; i++) {
    const root = r.chance(0.03) ? { _id: new ObjectId() } : r.pick(roots);
    const own = children.filter(({ parentId }) => parentId.equals(root._id));
    const subcategory = r.chance(0.4)
      ? undefined
      : r.chance(0.8) && own.length
        ? r.pick(own)
        : r.pick(children);
    const name = r.subset(words, 3).join(' ') || 'plain';
    const product = strip({
      _id: new ObjectId(),
      publicId: 'p-' + seed + '-' + String(i).padStart(4, '0'),
      slug: 's-' + seed + '-' + i,
      name: name.charAt(0).toUpperCase() + name.slice(1),
      description: 'synthetic ' + r.subset(words, 4).join(' '),
      status: r.pick(['active', 'active', 'active', 'active', 'draft', 'archived']),
      demonstration: r.chance(0.05) ? true : r.chance(0.5) ? false : undefined,
      featured: r.chance(0.3),
      newArrival: r.chance(0.3),
      bestsellerRank: r.pick([undefined, null, 0, 1, 2, 2, 3, 7]),
      categoryId: r.chance(0.01) ? undefined : root._id,
      subcategoryId: subcategory?._id,
      collectionIds: r.chance(0.1) ? undefined : r.subset(collections, 3).map(({ _id }) => _id),
      baseMaterial: r.pick(['Brass', 'Silver', undefined]),
      occasions: r.subset(['evening', 'everyday', 'bridal'], 2),
      gifting: r.subset(['gifts', 'under-2000'], 2),
      tags: r.subset(tags, 2),
      createdAt: new Date(Date.UTC(2025, 0, 1) + Math.floor(r.next() * 4) * 86400000),
      publishedAt: r.chance(0.5)
        ? new Date(Date.UTC(2025, 1, 1) + Math.floor(r.next() * 4) * 86400000)
        : undefined,
      images: r.chance(0.8)
        ? [
            { url: origins[0] + '/p' + i + '.webp', alt: 'Image', role: 'primary' },
            { url: 'https://elsewhere.example.test/x.webp', alt: 'Other' },
          ]
        : [],
      discovery: strip({
        title: r.chance(0.9) ? name.toLowerCase() : undefined,
        description: r.chance(0.5) ? 'synthetic ' + r.pick(words) : undefined,
        stones: r.subset(stones, 2),
        material: r.pick(materials),
        tags: r.subset(tags, 2),
        finish: r.pick(finishes),
      }),
    });
    products.push(product);
    const variantCount = i % 97 === 5 ? MAX_VARIANTS + 7 : Math.floor(r.next() * 5);
    for (let v = 0; v < variantCount; v++) {
      const variant = strip({
        _id: new ObjectId(),
        productId: product._id,
        publicId: 'v-' + seed + '-' + i + '-' + Math.floor(r.next() * 1e9).toString(36) + v,
        sku: r.chance(0.5) ? 'SKU-' + seed + '-' + i + '-' + v : undefined,
        optionKey: String(v),
        status: r.pick(['active', 'active', 'active', 'archived', 'draft']),
        saleEnabled: r.chance(0.8),
        finishKey: r.pick(finishes),
        options: { size: String(v) },
        pricePaise: 500 + Math.floor(r.next() * 12) * 250,
        currency: 'INR',
        images: r.chance(0.3) ? [{ url: origins[0] + '/v.webp', alt: 'Variant' }] : [],
      });
      variants.push(variant);
      if (r.chance(0.15)) continue;
      inventory.push(
        strip({
          variantId: variant._id,
          availableStock: r.pick([undefined, null, 0, 0, 1, 5, 20, -1]),
          reservedStock: 0,
        }),
      );
    }
  }
  await db.collection('products').insertMany(products);
  if (variants.length) await db.collection('productvariants').insertMany(variants);
  if (inventory.length) await db.collection('inventories').insertMany(inventory);
  return { products, roots, children, collections };
}

function randomQueries(seed, count, fixture) {
  const r = random(seed * 7919);
  const queries = [];
  const slugs = (records) => [...new Set(records.map(({ slug }) => slug))];
  while (queries.length < count) {
    const raw = {};
    const search = r.chance(0.35);
    if (search) raw.q = r.subset([...words, 'root', 'collection', 'zzz'], 3).join(' ') || 'pearl';
    if (r.chance(0.3)) raw.categoryScope = r.pick([...slugs(fixture.roots), 'missing']);
    if (raw.categoryScope && r.chance(0.4))
      raw.subcategoryScope = r.pick(['edit', 'stack', 'mini']);
    if (r.chance(0.2)) raw.collectionScope = r.pick(slugs(fixture.collections));
    if (r.chance(0.3)) raw.category = r.subset(slugs(fixture.roots), 2).join(',');
    if (r.chance(0.2)) raw.subcategory = r.subset(['edit', 'stack', 'mini'], 2).join(',');
    if (r.chance(0.2)) raw.collection = r.subset(slugs(fixture.collections), 2).join(',');
    if (r.chance(0.3)) raw.finish = r.subset(['matte', 'polished', 'brushed'], 2).join(',');
    if (r.chance(0.2)) raw.material = r.subset(['brass', 'silver', 'steel'], 2).join(',');
    if (r.chance(0.2)) raw.stone = r.subset(stones, 2).join(',');
    if (r.chance(0.15)) raw.tag = r.subset(tags, 2).join(',');
    if (r.chance(0.15)) raw.occasion = r.subset(['evening', 'everyday', 'bridal'], 2).join(',');
    if (r.chance(0.1)) raw.gifting = r.pick(['gifts', 'under-2000']);
    if (r.chance(0.3)) raw.availability = r.pick(['in-stock', 'out-of-stock']);
    if (r.chance(0.2)) raw.minPricePaise = String(500 + Math.floor(r.next() * 6) * 250);
    if (r.chance(0.2)) raw.maxPricePaise = String(1500 + Math.floor(r.next() * 8) * 250);
    if (r.chance(0.2)) raw.view = r.pick(['new-arrivals', 'bestsellers']);
    if (r.chance(0.5)) {
      raw.sort = r.pick(['featured', 'newest', 'price-asc', 'price-desc', 'bestselling']);
      if (search && r.chance(0.3)) raw.sort = 'relevance';
    }
    if (r.chance(0.1)) raw.excludeProductId = fixture.products[0].publicId;
    raw.pageSize = String(r.pick([1, 5, 12, 24, 48]));
    raw.page = String(r.pick([1, 1, 2, 3]));
    const parsed = (search ? productSearchInput : productListInput).safeParse({ query: raw });
    if (parsed.success) queries.push(parsed.data.query);
  }
  return queries;
}

async function outcome(read) {
  try {
    return { value: await read() };
  } catch (error) {
    return { status: error.statusCode ?? error.status, message: error.message };
  }
}

describe('Phase 20A.1 catalogue query equivalence against disposable MongoDB', () => {
  let database;

  beforeAll(async () => {
    const base = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = base.replace(/[^/]+$/, 'eq_' + randomUUID().replaceAll('-', '') + '_test');
    database = createDatabase({
      uri: requireTestDatabaseUri(uri),
      directConnection: true,
      maxPoolSize: 10,
      serverSelectionTimeoutMS: 4000,
      logger: silentLogger,
    });
    await database.connect();
  });

  afterAll(async () => {
    await mongoose.connection.db?.dropDatabase();
    await database?.disconnect();
  });

  async function reset() {
    await mongoose.connection.db.dropDatabase();
    for (const Model of catalogueModels) await Model.createIndexes();
  }

  for (const seed of [11, 29, 47]) {
    it(`matches the Phase 20A listings, facets, totals and details (seed ${seed})`, async () => {
      await reset();
      const fixture = await seedCatalogue(mongoose.connection.db, seed, 240);
      const queries = randomQueries(seed, 140, fixture);
      const inline = await loadPublicTaxonomy();
      expect(inline).not.toBeNull();
      let nonEmpty = 0;
      for (const query of queries) {
        const expected = await reference.listProducts(query, origins);
        const actual = await listProducts(query, origins);
        expect(actual, JSON.stringify(query)).toStrictEqual(expected);
        if (actual.meta.totalItems) nonEmpty++;
        // The lookup fallback must agree with the inline taxonomy path.
        const [fallback] = await Product.aggregate(cataloguePipeline(query).stages);
        const [inlined] = await Product.aggregate(cataloguePipeline(query, inline).stages);
        expect(inlined, JSON.stringify(query)).toStrictEqual(fallback);
      }
      // Guard against a vacuous comparison of empty results.
      expect(nonEmpty).toBeGreaterThan(queries.length / 3);
      for (const { slug } of fixture.products) {
        const expected = await outcome(() => reference.getProductBySlug(slug, origins));
        expect(await outcome(() => getProductBySlug(slug, origins)), slug).toStrictEqual(expected);
      }
    });
  }

  it('falls back to per-product taxonomy lookups for a large taxonomy', async () => {
    await reset();
    const fixture = await seedCatalogue(mongoose.connection.db, 83, 120, {
      taxonomyPadding: TAXONOMY_INLINE_LIMIT,
    });
    expect(await loadPublicTaxonomy()).toBeNull();
    for (const query of randomQueries(83, 40, fixture)) {
      expect(await listProducts(query, origins), JSON.stringify(query)).toStrictEqual(
        await reference.listProducts(query, origins),
      );
    }
  });

  it('keeps the variant limit and publicId ordering for oversized legacy products', async () => {
    await reset();
    const fixture = await seedCatalogue(mongoose.connection.db, 5, 12);
    const oversized = fixture.products[5];
    const detail = await outcome(() => getProductBySlug(oversized.slug, origins));
    const expected = await outcome(() => reference.getProductBySlug(oversized.slug, origins));
    expect(detail).toStrictEqual(expected);
    if (detail.value) {
      const ids = detail.value.variants.map(({ id }) => id);
      expect(ids.length).toBeLessThanOrEqual(MAX_VARIANTS);
      expect(ids).toStrictEqual([...ids].sort());
    }
  });

  it('matches the Phase 20A admin stock list, including orphaned variants', async () => {
    await reset();
    await seedCatalogue(mongoose.connection.db, 61, 150);
    // Variants whose product no longer exists must stay out of rows and totals.
    const orphans = Array.from({ length: 7 }, (_, i) => ({
      _id: new ObjectId(),
      productId: new ObjectId(),
      publicId: 'orphan-' + i,
      optionKey: String(i),
      status: i % 2 ? 'active' : 'archived',
      pricePaise: 500,
      currency: 'INR',
    }));
    await mongoose.connection.db.collection('productvariants').insertMany(orphans);
    await mongoose.connection.db
      .collection('inventories')
      .insertOne({ variantId: orphans[0]._id, availableStock: 3, reservedStock: 0 });
    let compared = 0;
    for (const status of [undefined, 'active', 'archived', 'draft']) {
      for (const [page, pageSize] of [
        [1, 1],
        [1, 24],
        [2, 24],
        [3, 7],
        [50, 48],
      ]) {
        const query = { page, pageSize, ...(status ? { status } : {}) };
        const expected = await referenceStock.listStock(query);
        expect(await listStock(query), JSON.stringify(query)).toStrictEqual(expected);
        compared += expected.data.items.length;
      }
    }
    expect(compared).toBeGreaterThan(100);
  });

  it('pushes taxonomy scope into the indexed product match', async () => {
    await reset();
    await seedCatalogue(mongoose.connection.db, 3, 30);
    const inline = await loadPublicTaxonomy();
    const query = { page: 1, pageSize: 12, categoryScope: 'root-1', collectionScope: 'nope' };
    const [match] = cataloguePipeline(query, inline).stages;
    expect(match.$match.categoryId.$in).toHaveLength(1);
    expect(match.$match.collectionIds).toStrictEqual({ $in: [] });
    const explain = await Product.aggregate(cataloguePipeline(query, inline).stages).explain(
      'queryPlanner',
    );
    // Variant and stock joins stay in the slot-based engine prefix.
    expect(JSON.stringify(explain)).toContain('EQ_LOOKUP');
  });
});
