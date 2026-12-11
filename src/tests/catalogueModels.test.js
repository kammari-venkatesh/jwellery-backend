import mongoose from 'mongoose';
import { describe, expect, it } from 'vitest';

import { Category } from '../models/Category.js';
import { Collection } from '../models/Collection.js';
import { Inventory } from '../models/Inventory.js';
import { Product } from '../models/Product.js';
import { ProductVariant } from '../models/ProductVariant.js';

const categoryId = new mongoose.Types.ObjectId();
const productId = new mongoose.Types.ObjectId();
const variantFields = { publicId: 'demo-ring-01--standard', productId, pricePaise: 129900 };
const productFields = {
  publicId: 'demo-ring-01',
  slug: 'demo-ring-01',
  name: 'Demonstration ring',
  description: 'Illustrative product.',
  categoryId,
};

describe('catalogue documents', () => {
  it('supports a root category, a subcategory and an editorial collection', async () => {
    const root = new Category({ slug: 'rings', name: 'Rings' });
    const child = new Category({ slug: 'bands', name: 'Bands', parentId: root._id });
    const collection = new Collection({ slug: 'signature', name: 'Signature' });

    await expect(
      Promise.all([root.validate(), child.validate(), collection.validate()]),
    ).resolves.toBeDefined();
    expect(root.parentId).toBeNull();
    expect(child.parentId).toEqual(root._id);
    expect(collection.status).toBe('draft');
  });

  it('keeps material, finish, plating and decorative details independent', async () => {
    const product = new Product({
      ...productFields,
      baseMaterial: 'Brass',
      finish: 'Polished',
      plating: 'Clear coating',
      decorativeStones: [{ label: 'Glass accent', color: 'Blue' }],
      images: [
        { url: 'https://example.com/ring.webp', alt: 'Demonstration ring', role: 'primary' },
      ],
    });

    await expect(product.validate()).resolves.toBeUndefined();
    expect(product).toMatchObject({
      status: 'draft',
      featured: false,
      baseMaterial: 'Brass',
      finish: 'Polished',
      plating: 'Clear coating',
    });
    expect(product.decorativeStones[0].label).toBe('Glass accent');
  });

  it('accepts unknown composition and requires valid product identity and image URLs', async () => {
    await expect(new Product(productFields).validate()).resolves.toBeUndefined();
    const invalid = new Product({
      ...productFields,
      slug: 'Demo Ring!',
      categoryId: 'missing',
      images: [{ url: 'https://user:password@example.com/ring.webp', alt: 'Ring' }],
    });
    await expect(invalid.validate()).rejects.toMatchObject({
      errors: expect.objectContaining({
        slug: expect.anything(),
        categoryId: expect.anything(),
        'images.0.url': expect.anything(),
      }),
    });
    expect(() => new Product({ ...productFields, certifiedPurity: '22K' })).toThrow();
  });

  it('stores no editorial rank when omitted, null or cleared, and accepts a positive safe integer', async () => {
    const omitted = new Product(productFields);
    const explicitNull = new Product({ ...productFields, bestsellerRank: null });
    const ranked = new Product({ ...productFields, bestsellerRank: Number.MAX_SAFE_INTEGER });

    await Promise.all([omitted.validate(), explicitNull.validate(), ranked.validate()]);
    expect(omitted.bestsellerRank).toBeUndefined();
    expect(explicitNull.bestsellerRank).toBeUndefined();
    expect(ranked.bestsellerRank).toBe(Number.MAX_SAFE_INTEGER);

    ranked.bestsellerRank = null;
    await expect(ranked.validate()).resolves.toBeUndefined();
    expect(ranked.bestsellerRank).toBeUndefined();
  });

  it.each([-1, 1.5, 0])('rejects an invalid editorial rank of %s', async (bestsellerRank) => {
    await expect(
      new Product({ ...productFields, bestsellerRank }).validate(),
    ).rejects.toHaveProperty('errors.bestsellerRank');
  });

  it('normalizes finish and size, uppercases SKU and derives a stable option key', async () => {
    const first = new ProductVariant({
      ...variantFields,
      sku: ' ring.1 ',
      optionKey: 'supplied',
      options: {
        finish: ' Black ',
        size: ' Medium ',
        lengthMm: 22,
        other: [
          { name: 'style', value: 'Classic' },
          { name: 'accent', value: 'Blue' },
        ],
      },
    });
    const second = new ProductVariant({
      ...variantFields,
      options: {
        finish: 'black',
        size: 'medium',
        lengthMm: 22,
        other: [
          { name: 'accent', value: 'blue' },
          { name: 'style', value: 'classic' },
        ],
      },
    });
    await first.validate();
    await second.validate();
    expect(first).toMatchObject({ currency: 'INR', saleEnabled: false, sku: 'RING.1' });
    expect(first.optionKey).toEqual(second.optionKey);
    expect(first.optionKey).not.toBe('supplied');
  });

  it.each([0, Number.MAX_SAFE_INTEGER])('accepts safe INR paise %s', async (pricePaise) => {
    await expect(
      new ProductVariant({ ...variantFields, pricePaise }).validate(),
    ).resolves.toBeUndefined();
  });

  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '50', true, null])(
    'rejects invalid monetary values %s',
    async (pricePaise) => {
      await expect(
        new ProductVariant({ ...variantFields, pricePaise }).validate(),
      ).rejects.toHaveProperty('errors.pricePaise');
    },
  );

  it('rejects foreign currency and duplicate additional option names', async () => {
    const variant = new ProductVariant({
      ...variantFields,
      currency: 'USD',
      options: {
        other: [
          { name: 'accent', value: 'blue' },
          { name: 'ACCENT', value: 'black' },
        ],
      },
    });
    await expect(variant.validate()).rejects.toMatchObject({
      errors: expect.objectContaining({
        currency: expect.anything(),
        'options.other': expect.anything(),
      }),
    });
  });

  it('derives stock status from sellable units, independently of reservations', async () => {
    const stock = new Inventory({ variantId: new mongoose.Types.ObjectId(), reservedStock: 4 });
    await expect(stock.validate()).resolves.toBeUndefined();
    expect(stock.stockStatus).toBe('out_of_stock');
    stock.availableStock = 1;
    expect(stock.toJSON().stockStatus).toBe('in_stock');
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])('rejects invalid stock %s', async (count) => {
    const stock = new Inventory({
      variantId: new mongoose.Types.ObjectId(),
      availableStock: count,
      reservedStock: count,
    });
    await expect(stock.validate()).rejects.toMatchObject({
      errors: expect.objectContaining({
        availableStock: expect.anything(),
        reservedStock: expect.anything(),
      }),
    });
  });
});
