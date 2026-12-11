import manifest from '../../../seeds/storefront-demo-map.json' with { type: 'json' };

import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { MAX_VARIANTS } from './shared.js';

/** Produce an insert-only development import plan. This helper never connects to MongoDB. */
export function demoCataloguePlan({ nodeEnv, uri } = {}) {
  if (!['development', 'test'].includes(nodeEnv)) {
    throw new Error('Demo mapping requires an explicit development or test environment');
  }
  const target = requireTestDatabaseUri(uri);
  if (!/\/ayra_demo_[a-f0-9]{32}_test$/.test(target)) {
    throw new Error('Demo mapping requires a dedicated ayra_demo_<32 hex digits>_test namespace');
  }
  const taxonomy = new Map();
  const collections = new Set();
  const products = manifest.map((row) => {
    if (!row.variants.length || row.variants.length > MAX_VARIANTS) {
      throw new Error('Invalid demonstration variant count');
    }
    taxonomy.set(row.category, taxonomy.get(row.category) ?? new Set());
    if (row.subcategory) taxonomy.get(row.category).add(row.subcategory);
    for (const collection of row.collections) collections.add(collection);
    const variants = row.variants.map(({ id, pricePaise, options }) => {
      if (!Number.isSafeInteger(pricePaise) || pricePaise < 0)
        throw new Error('Invalid demonstration price');
      return {
        publicId: id,
        options: structuredClone(options),
        pricePaise,
        currency: 'INR',
        status: 'draft',
        saleEnabled: false,
      };
    });
    return {
      publicId: row.id,
      slug: row.slug,
      categorySlug: row.category,
      subcategorySlug: row.subcategory,
      collectionSlugs: [...row.collections],
      name: 'Demonstration ' + row.id,
      description: 'Illustrative development record.',
      demonstration: true,
      status: 'draft',
      specificationsVerified: false,
      variants,
    };
  });
  return {
    categories: [...taxonomy].map(([slug, children]) => ({ slug, children: [...children] })),
    collections: [...collections],
    products,
  };
}
