import mongoose from 'mongoose';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { ProductVariant } from '../models/ProductVariant.js';
import { buildTestApp } from './helpers.js';
import { catalogueKey, foldCatalogueText } from '../utils/catalogueText.js';
import { paginationMeta } from '../services/catalogue/shared.js';
import { productCreate, productListInput, productPatch } from '../validation/catalogue.js';

describe('catalogue API boundaries', () => {
  const app = buildTestApp();

  it.each([
    'page=51',
    'pageSize=49',
    'minPricePaise=1.2',
    'maxPricePaise=9007199254740992',
    'minPricePaise=120&maxPricePaise=100',
    'category%5B%24ne%5D=ring',
    'sort=%24natural',
    'subcategoryScope=solitaire',
    'sort=relevance',
    'material=a,b,c,d,e,f,g,h,i',
  ])('rejects invalid or unbounded discovery input %s', async (query) => {
    const response = await request(app)
      .get('/api/v1/products?' + query)
      .expect(400);
    expect(response.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('normalizes search and set filters without weakening stable identifiers', () => {
    expect(foldCatalogueText('  LUMIÈRE  कान की  ')).toBe('lumiere कान की');
    expect(catalogueKey('Brushed Café Finish')).toBe('brushed-cafe-finish');
    expect(
      productListInput.parse({ query: { finish: ['matte,polished', 'matte'], collection: '' } })
        .query,
    ).toMatchObject({ finish: ['matte', 'polished'], collection: [], pageSize: 12 });
  });

  it('reports the exact full page count and the reachable window separately', () => {
    expect(paginationMeta({ page: 50, pageSize: 12 }, 650)).toEqual({
      page: 50,
      pageSize: 12,
      totalItems: 650,
      totalPages: 55,
      hasNextPage: false,
    });
    expect(paginationMeta({ page: 1, pageSize: 12 }, 0)).toMatchObject({
      totalPages: 0,
      hasNextPage: false,
    });
  });

  it('accepts omitted, null and positive ranks and rejects invalid ranks on both writes', () => {
    const input = {
      name: 'Fixture',
      description: 'Synthetic product',
      slug: 'fixture',
      category: 'bands',
    };
    expect(productCreate.parse(input)).not.toHaveProperty('bestsellerRank');
    expect(productPatch.parse({ name: 'Updated' })).not.toHaveProperty('bestsellerRank');

    for (const bestsellerRank of [null, 1, Number.MAX_SAFE_INTEGER]) {
      expect(productCreate.parse({ ...input, bestsellerRank }).bestsellerRank).toBe(bestsellerRank);
      expect(productPatch.parse({ bestsellerRank }).bestsellerRank).toBe(bestsellerRank);
    }

    for (const bestsellerRank of [-1, 1.5, 0, Number.MAX_SAFE_INTEGER + 1, '1']) {
      expect(productCreate.safeParse({ ...input, bestsellerRank }).success).toBe(false);
      expect(productPatch.safeParse({ bestsellerRank }).success).toBe(false);
    }
  });

  it('returns validated envelopes when catalogue storage is unavailable', async () => {
    await request(app).get('/api/v1/products').expect(503);
    await request(app).get('/api/v1/search').expect(400);
    await request(app).get('/api/v1/products/invalid%20slug').expect(400);
    await request(app).get('/api/v1/health').expect(200);
  });
});

describe('development catalogue mapping', () => {
  const uri = 'mongodb://127.0.0.1:29433/ayra_demo_0123456789abcdef0123456789abcdef_test';
  it('maps all fixture identities consistently into draft, non-sellable documents', async () => {
    const { demoCataloguePlan } = await import('../services/catalogue/demoMapping.js');
    const plan = demoCataloguePlan({ nodeEnv: 'development', uri });
    expect(plan).toEqual(demoCataloguePlan({ nodeEnv: 'development', uri }));
    expect(plan.products).toHaveLength(24);
    const variantCount = plan.products.flatMap((item) => item.variants).length;
    expect(variantCount).toBe(154);
    for (const row of plan.products) {
      const productId = new mongoose.Types.ObjectId();
      const documents = row.variants.map(
        (variant) => new ProductVariant({ ...variant, productId }),
      );
      await Promise.all(documents.map((variant) => variant.validate()));
      expect(new Set(documents.map(({ optionKey }) => optionKey)).size).toBe(documents.length);
    }
    const variants = plan.products.flatMap((item) => item.variants);
    expect(new Set(variants.map(({ publicId }) => publicId)).size).toBe(variants.length);
    expect(plan.products.find(({ publicId }) => publicId === 'demo-ring-01')).toMatchObject({
      slug: 'demo-ring-01',
      categorySlug: 'rings',
      demonstration: true,
      status: 'draft',
    });
    expect(
      plan.products.every(
        ({ status, specificationsVerified, variants }) =>
          status === 'draft' &&
          !specificationsVerified &&
          variants.every(
            (variant) => Number.isSafeInteger(variant.pricePaise) && !variant.saleEnabled,
          ),
      ),
    ).toBe(true);
    expect(JSON.stringify(plan)).not.toMatch(/baseMaterial|availableStock|carat|certification/);
  });

  it('refuses production, remote and non-dedicated namespaces', async () => {
    const { demoCataloguePlan } = await import('../services/catalogue/demoMapping.js');
    expect(() => demoCataloguePlan({ nodeEnv: 'production', uri })).toThrow();
    expect(() =>
      demoCataloguePlan({ nodeEnv: 'development', uri: uri.replace('127.0.0.1', 'host.example') }),
    ).toThrow();
    expect(() =>
      demoCataloguePlan({ nodeEnv: 'test', uri: 'mongodb://127.0.0.1/shared_test' }),
    ).toThrow();
  });
});

describe('catalogue media references', () => {
  it('requires literal HTTPS and exact approved origins and excludes credentials and URL delimiters', async () => {
    const { approvedImage } = await import('../services/catalogue/shared.js');
    const origins = ['https://media.example.test'];
    expect(approvedImage({ url: origins[0] + '/a%3Fb.webp' }, origins)).toBe(true);
    for (const url of [
      'http://media.example.test/a.webp',
      'data:image/png;base64,AAAA',
      'https://media.example.test.evil.test/a.webp',
      'https://us%65r@media.example.test/a.webp',
      'https://@media.example.test/a.webp',
      'https:///media.example.test/a.webp',
      'https://media.example.test/a.webp?',
      'https://media.example.test/a.webp#',
      'https://media.example.test/a.webp?signature=private',
      'https://media.example.test/a.webp#fragment',
      'https://media.example.test\\a.webp',
    ]) {
      expect(approvedImage({ url }, origins), url).toBe(false);
    }
  });
});
