import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createDatabase } from '../../config/database.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { silentLogger } from '../helpers.js';

const rootId = new mongoose.Types.ObjectId();
const productId = new mongoose.Types.ObjectId();
const variantId = new mongoose.Types.ObjectId();
const productFields = {
  publicId: 'demo-ring-01',
  slug: 'demo-ring-01',
  name: 'Demonstration ring',
  description: 'Illustrative product.',
  categoryId: rootId,
};
const variantFields = {
  productId,
  publicId: 'demo-ring-01--standard',
  pricePaise: 29900,
  sku: 'DEMO-RING-01',
};
const duplicate = (keyPattern) => ({ code: 11000, keyPattern });

describe('catalogue models against isolated MongoDB', () => {
  let database;
  let initialCollections;

  beforeAll(async () => {
    const target = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = target.replace(/[^/]+$/, 'jewellery_' + randomUUID().replaceAll('-', '') + '_test');
    database = createDatabase({
      uri: requireTestDatabaseUri(uri),
      serverSelectionTimeoutMS: 3000,
      maxPoolSize: 5,
      directConnection: true,
      logger: silentLogger,
    });
    await database.connect();
    initialCollections = await mongoose.connection.db.listCollections().toArray();
    for (const Model of [Category, Collection, Product, ProductVariant, Inventory]) {
      await Model.createIndexes();
    }

    await Category.create({ _id: rootId, slug: 'rings', name: 'Rings' });
    await Product.create({ _id: productId, ...productFields });
    await ProductVariant.create({ _id: variantId, ...variantFields });
    await Inventory.create({ variantId, availableStock: 2 });
  });

  afterAll(async () => {
    await database?.disconnect();
  });

  it('uses a unique test namespace and creates nothing automatically', async () => {
    expect(mongoose.connection.name).toMatch(/^jewellery_[a-f0-9]{32}_test$/);
    expect(initialCollections).toEqual([]);
    expect(
      await Product.findOne({ publicId: productFields.publicId }).select('slug').lean(),
    ).toEqual({ _id: productId, slug: productFields.slug });
    expect((await Inventory.findOne({ variantId })).stockStatus).toBe('in_stock');
  });

  it('enforces a category slug per parent and a unique collection slug', async () => {
    await Category.create({ parentId: rootId, slug: 'rings', name: 'Child rings' });
    await expect(
      Category.create({ parentId: rootId, slug: 'rings', name: 'Duplicate child' }),
    ).rejects.toMatchObject(duplicate({ parentId: 1, slug: 1 }));
    await Collection.create({ slug: 'signature', name: 'Signature' });
    await expect(Collection.create({ slug: 'signature', name: 'Duplicate' })).rejects.toMatchObject(
      duplicate({ slug: 1 }),
    );
  });

  it('rejects duplicate product slugs and stable identifiers', async () => {
    await expect(
      Product.create({ ...productFields, publicId: 'demo-ring-02' }),
    ).rejects.toMatchObject(duplicate({ slug: 1 }));
    await expect(Product.create({ ...productFields, slug: 'demo-ring-02' })).rejects.toMatchObject(
      duplicate({ publicId: 1 }),
    );
  });

  it('enforces normalized SKU and product options while allowing multiple variants without SKUs', async () => {
    const alternate = {
      ...variantFields,
      publicId: 'demo-ring-01--blue',
      options: { finish: 'Blue' },
    };
    await expect(
      ProductVariant.create({ ...alternate, sku: ' demo-ring-01 ' }),
    ).rejects.toMatchObject(duplicate({ sku: 1 }));
    await expect(
      ProductVariant.create({ ...alternate, options: {}, sku: undefined }),
    ).rejects.toMatchObject(duplicate({ productId: 1, optionKey: 1 }));
    await ProductVariant.create({ ...alternate, sku: undefined });
    await ProductVariant.create({
      ...alternate,
      publicId: 'demo-ring-01--black',
      options: { finish: 'Black' },
      sku: undefined,
    });
    await expect(
      ProductVariant.create({ ...alternate, options: { finish: 'White' }, sku: undefined }),
    ).rejects.toMatchObject(duplicate({ publicId: 1 }));
  });

  it('preserves a variant option key when a projected document updates pricing', async () => {
    const variant = await ProductVariant.create({
      ...variantFields,
      sku: undefined,
      publicId: 'demo-ring-01--green',
      options: { finish: 'green' },
    });
    const pricingOnly = await ProductVariant.findById(variant._id).select('pricePaise');
    pricingOnly.pricePaise = 31000;
    await pricingOnly.save();
    const updated = await ProductVariant.findById(variant._id).select('+optionKey');
    expect(updated.pricePaise).toBe(31000);
    expect(updated.optionKey).toBe(variant.optionKey);
  });

  it('uses one inventory record per variant and rejects unapproved filter shapes', async () => {
    await expect(Inventory.create({ variantId })).rejects.toMatchObject(
      duplicate({ variantId: 1 }),
    );
    await expect(Product.find({ unknownField: true }).exec()).rejects.toMatchObject({
      name: 'StrictModeError',
    });
    await expect(ProductVariant.find({ pricePaise: { $gt: 0 } }).exec()).rejects.toMatchObject({
      name: 'CastError',
    });
  });
});
