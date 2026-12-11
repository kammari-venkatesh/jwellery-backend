import { performance } from 'node:perf_hooks';

import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import {
  imageReferences,
  MAX_VARIANTS,
  paginationMeta,
  QUERY_MS,
  requireRecord,
} from './shared.js';

const active = { status: 'active' };
const lookup = (Model, localField, foreignField, as, pipeline) => ({
  $lookup: {
    from: Model.collection.name,
    localField,
    foreignField,
    as,
    ...(pipeline ? { pipeline } : {}),
  },
});
const publicTaxonomy = { _id: 1, slug: 1, name: 1, parentId: 1, searchName: 1 };
const sortedTaxonomy = { sortOrder: 1, slug: 1 };

const variantAvailability = {
  $and: [
    { $eq: ['$$variant.saleEnabled', true] },
    {
      $let: {
        vars: { stockOffset: { $indexOfArray: ['$stock.variantId', '$$variant._id'] } },
        in: {
          $cond: [
            { $lt: ['$$stockOffset', 0] },
            false,
            { $gt: [{ $arrayElemAt: ['$stock.availableStock', '$$stockOffset'] }, 0] },
          ],
        },
      },
    },
  ],
};

// Pipeline-less $lookup stages directly after the initial $match are eligible for the
// slot-based engine. Measured at 20,000 products, the variant and stock joins fell from
// roughly 1,000 ms with filtering sub-pipelines to about 120 ms. Filtering, ordering and
// the variant limit therefore run as array expressions after the join.
function variantStages(detail) {
  return [
    lookup(ProductVariant, '_id', 'productId', 'variants'),
    // Keep both joins adjacent: a stage between them ends the slot-based engine prefix.
    lookup(Inventory, 'variants._id', 'variantId', 'stock'),
    {
      $set: {
        variants: {
          $slice: [
            {
              $sortArray: {
                input: {
                  $filter: {
                    input: '$variants',
                    as: 'variant',
                    cond: { $eq: ['$$variant.status', 'active'] },
                  },
                },
                sortBy: { publicId: 1 },
              },
            },
            MAX_VARIANTS,
          ],
        },
        // Normalize missing stock so the projected stock arrays stay aligned.
        stock: {
          $map: {
            input: '$stock',
            as: 'row',
            in: {
              variantId: '$$row.variantId',
              availableStock: { $ifNull: ['$$row.availableStock', 0] },
            },
          },
        },
      },
    },
    { $match: { 'variants.0': { $exists: true } } },
    {
      $set: {
        variants: {
          $map: {
            input: '$variants',
            as: 'variant',
            in: {
              ...(detail
                ? {
                    publicId: '$$variant.publicId',
                    sku: '$$variant.sku',
                    options: '$$variant.options',
                    currency: '$$variant.currency',
                    images: '$$variant.images',
                  }
                : {}),
              finishKey: '$$variant.finishKey',
              pricePaise: '$$variant.pricePaise',
              available: variantAvailability,
            },
          },
        },
      },
    },
    { $unset: 'stock' },
  ];
}

/** Active taxonomy is small enough to resolve inline; larger sets keep per-product lookups. */
export const TAXONOMY_INLINE_LIMIT = 500;
const publicCollection = { _id: 1, slug: 1, name: 1, searchName: 1 };

export async function loadPublicTaxonomy() {
  const [categories, collections] = await Promise.all([
    Category.find(active, publicTaxonomy)
      .limit(TAXONOMY_INLINE_LIMIT + 1)
      .lean()
      .maxTimeMS(QUERY_MS),
    Collection.find(active, publicCollection)
      .sort({ slug: 1 })
      .limit(TAXONOMY_INLINE_LIMIT + 1)
      .lean()
      .maxTimeMS(QUERY_MS),
  ]);
  if (categories.length > TAXONOMY_INLINE_LIMIT || collections.length > TAXONOMY_INLINE_LIMIT) {
    return null;
  }
  return { categories, collections };
}

const firstById = (records, field) => ({
  $first: {
    $filter: { input: { $literal: records }, as: 'record', cond: { $eq: ['$$record._id', field] } },
  },
});

function taxonomyStages(inline) {
  const parentRule = {
    $match: {
      $expr: {
        $or: [
          { $eq: [{ $ifNull: ['$subcategoryId', null] }, null] },
          { $eq: ['$subcategory.parentId', '$category._id'] },
        ],
      },
    },
  };
  if (inline) {
    const roots = inline.categories.filter(({ parentId }) => (parentId ?? null) === null);
    return [
      {
        $set: {
          category: firstById(roots, '$categoryId'),
          subcategory: firstById(inline.categories, '$subcategoryId'),
          collections: {
            $map: {
              input: {
                $filter: {
                  input: { $literal: inline.collections },
                  as: 'record',
                  cond: { $in: ['$$record._id', { $ifNull: ['$collectionIds', []] }] },
                },
              },
              as: 'record',
              in: {
                slug: '$$record.slug',
                name: '$$record.name',
                searchName: '$$record.searchName',
              },
            },
          },
        },
      },
      { $match: { category: { $exists: true } } },
      parentRule,
    ];
  }
  return [
    lookup(Category, 'categoryId', '_id', 'category', [
      { $match: { ...active, parentId: null } },
      { $project: publicTaxonomy },
    ]),
    { $unwind: '$category' },
    lookup(Category, 'subcategoryId', '_id', 'subcategory', [
      { $match: active },
      { $project: publicTaxonomy },
    ]),
    { $set: { subcategory: { $first: '$subcategory' } } },
    parentRule,
    lookup(Collection, 'collectionIds', '_id', 'collections', [
      { $match: active },
      { $project: { _id: 0, slug: 1, name: 1, searchName: 1 } },
      { $sort: { slug: 1 } },
    ]),
  ];
}

function joinedProducts(detail, scope = {}, inline = null) {
  return [
    ...variantStages(detail),
    ...taxonomyStages(inline),
    ...(Object.keys(scope).length ? [{ $match: scope }] : []),
  ];
}

function baseFilters(query) {
  const scope = {};
  if (query.categoryScope) scope['category.slug'] = query.categoryScope;
  if (query.subcategoryScope) scope['subcategory.slug'] = query.subcategoryScope;
  if (query.collectionScope) scope['collections.slug'] = query.collectionScope;
  return scope;
}

/**
 * Narrows the indexed product match to the scoped taxonomy identifiers. The joined slug
 * match still runs afterwards, so this only removes rows that it would reject.
 */
function scopeIds(query, inline) {
  if (!inline) return {};
  const ids = (records, slug, rootOnly) =>
    records
      .filter((record) => record.slug === slug && (!rootOnly || (record.parentId ?? null) === null))
      .map(({ _id }) => _id);
  const match = {};
  if (query.categoryScope)
    match.categoryId = { $in: ids(inline.categories, query.categoryScope, true) };
  if (query.subcategoryScope)
    match.subcategoryId = { $in: ids(inline.categories, query.subcategoryScope) };
  if (query.collectionScope)
    match.collectionIds = { $in: ids(inline.collections, query.collectionScope) };
  return match;
}

const literal = (value) => ({ $literal: value });
const concatenateWords = (path) => ({
  $reduce: {
    input: { $ifNull: [path, []] },
    initialValue: '',
    in: { $concat: ['$$value', ' ', { $ifNull: ['$$this', ''] }] },
  },
});
const normalizedName = (value, fallback) => ({
  $ifNull: [value, { $toLower: { $ifNull: [fallback, ''] } }],
});

function searchStages(query) {
  if (!query) return [];
  const fields = [
    [normalizedName('$discovery.title', '$name'), 30],
    [concatenateWords('$discovery.tags'), 12],
    [normalizedName('$category.searchName', '$category.name'), 10],
    [normalizedName('$subcategory.searchName', '$subcategory.name'), 10],
    [concatenateWords('$variants.finishKey'), 8],
    [concatenateWords('$discovery.stones'), 8],
    [{ $ifNull: ['$discovery.material', ''] }, 8],
    [{ $ifNull: ['$discovery.finish', ''] }, 8],
    [concatenateWords('$collections.searchName'), 6],
    [normalizedName('$discovery.description', '$description'), 4],
  ];
  const scores = query.split(' ').map((token) => ({
    $add: fields.map(([value, weight]) => ({
      $cond: [{ $gte: [{ $indexOfCP: [value, literal(token)] }, 0] }, weight, 0],
    })),
  }));
  return [
    { $set: { tokenScores: scores } },
    { $match: { tokenScores: { $ne: 0 } } },
    {
      $set: {
        score: {
          $add: [
            { $sum: '$tokenScores' },
            { $cond: [{ $eq: [{ $indexOfCP: [fields[0][0], literal(query)] }, 0] }, 12, 0] },
          ],
        },
      },
    },
  ];
}

const productGroups = {
  category: 'category.slug',
  subcategory: 'subcategory.slug',
  collection: 'collections.slug',
  material: 'discovery.material',
  stone: 'discovery.stones',
  occasion: 'occasions',
  gifting: 'gifting',
  tag: 'discovery.tags',
};

const facetGroups = [...Object.keys(productGroups), 'finish', 'availability'];

const facetLabels = {
  category: '$category.name',
  subcategory: '$subcategory.name',
  collection: '$collections.name',
  material: '$baseMaterial',
};

const variantFinish = {
  $cond: [
    { $ne: [{ $ifNull: ['$$variant.finishKey', ''] }, ''] },
    '$$variant.finishKey',
    { $ifNull: ['$discovery.finish', ''] },
  ],
};
const availability = (path) => ({ $cond: [path, 'in-stock', 'out-of-stock'] });

function variantFilter(query, excluded) {
  const clauses = [];
  if (excluded !== 'finish' && query.finish?.length)
    clauses.push({ $in: [variantFinish, query.finish] });
  if (excluded !== 'availability' && query.availability?.length) {
    clauses.push({ $in: [availability('$$variant.available'), query.availability] });
  }
  if (query.minPricePaise !== undefined)
    clauses.push({ $gte: ['$$variant.pricePaise', query.minPricePaise] });
  if (query.maxPricePaise !== undefined)
    clauses.push({ $lte: ['$$variant.pricePaise', query.maxPricePaise] });
  if (!clauses.length) return '$variants';
  return {
    $filter: { input: '$variants', as: 'variant', cond: { $and: clauses } },
  };
}

function groupFilters(query, matchingField, excluded) {
  const fields = Object.fromEntries(
    Object.entries(productGroups)
      .filter(([group]) => group !== excluded && query[group]?.length)
      .map(([group, field]) => [field, { $in: query[group] }]),
  );
  const omitsVariantFilter =
    (excluded === 'finish' || excluded === 'availability') && query[excluded]?.length;
  const input = omitsVariantFilter ? variantFilter(query, excluded) : null;
  return [
    { $match: fields },
    ...(input ? [{ $set: { [matchingField]: input } }] : []),
    ...(matchingField === 'matching' ? [{ $match: { 'matching.0': { $exists: true } } }] : []),
  ];
}

function countFacet(query, matchingField, group) {
  const inputs = groupFilters(query, matchingField, group);
  let value = '$' + productGroups[group];
  const label = facetLabels[group];
  if (group === 'finish' || group === 'availability') {
    inputs.push({ $unwind: '$' + matchingField });
    value =
      group === 'finish'
        ? {
            $cond: [
              { $ne: [{ $ifNull: ['$' + matchingField + '.finishKey', ''] }, ''] },
              '$' + matchingField + '.finishKey',
              '$discovery.finish',
            ],
          }
        : availability('$' + matchingField + '.available');
  } else if (group === 'collection') {
    inputs.push({ $unwind: '$collections' });
  } else if (['stone', 'tag', 'gifting', 'occasion'].includes(group)) {
    inputs.push({ $unwind: value });
  }
  return [
    ...inputs,
    { $project: { value, label: label ?? value, productId: '$_id' } },
    { $match: { value: { $type: 'string', $ne: '' } } },
    { $group: { _id: { value: '$value', product: '$productId' }, label: { $min: '$label' } } },
    { $group: { _id: '$_id.value', label: { $min: '$label' }, count: { $sum: 1 } } },
    { $sort: { count: -1, _id: 1 } },
    { $limit: 100 },
    { $project: { _id: 0, value: '$_id', label: 1, count: 1 } },
  ];
}

const sortOrder = {
  featured: { featured: -1, publicId: 1 },
  newest: { firstPublished: -1, publicId: 1 },
  'price-asc': { priceFromPaise: 1, publicId: 1 },
  'price-desc': { priceFromPaise: -1, publicId: 1 },
  bestselling: { ranked: -1, editorialRankForSort: 1, publicId: 1 },
  relevance: { score: -1, publicId: 1 },
};

const listingProjection = {
  _id: 0,
  publicId: 1,
  slug: 1,
  name: 1,
  featured: 1,
  category: 1,
  subcategory: 1,
  collections: 1,
  priceFromPaise: 1,
  priceToPaise: 1,
  anyAvailable: 1,
  variantCount: 1,
  images: {
    $map: {
      input: { $ifNull: ['$images', []] },
      as: 'image',
      in: { url: '$$image.url', alt: '$$image.alt', role: '$$image.role' },
    },
  },
};

/**
 * Builds the listing pipeline. Pass the result of loadPublicTaxonomy() to resolve taxonomy
 * inline; without it the pipeline keeps the equivalent per-product taxonomy lookups.
 */
export function cataloguePipeline(query, inline = null) {
  const match = { ...active, demonstration: { $ne: true }, ...scopeIds(query, inline) };
  if (query.excludeProductId) match.publicId = { $ne: query.excludeProductId };
  if (query.view === 'new-arrivals') match.newArrival = true;
  if (query.view === 'bestsellers') match.bestsellerRank = { $gt: 0 };
  const sort =
    query.sort ??
    (query.q
      ? 'relevance'
      : ({
          'new-arrivals': 'newest',
          bestsellers: 'bestselling',
        }[query.view] ?? 'featured'));
  const matching = variantFilter(query);
  const matchingField = matching === '$variants' ? 'variants' : 'matching';
  const pageFilters = groupFilters(query, matchingField);
  const facets = Object.fromEntries(
    facetGroups.map((group) => [group, countFacet(query, matchingField, group)]),
  );

  return {
    sort,
    stages: [
      { $match: match },
      ...joinedProducts(false, baseFilters(query), inline),
      ...searchStages(query.q),
      ...(matchingField === 'matching' ? [{ $set: { matching } }] : []),
      {
        $facet: {
          ...facets,
          count: [...pageFilters, { $count: 'value' }],
          items: [
            ...pageFilters,
            {
              $set: {
                firstPublished: { $ifNull: ['$publishedAt', '$createdAt'] },
                ranked: { $gt: [{ $ifNull: ['$bestsellerRank', 0] }, 0] },
                editorialRankForSort: { $ifNull: ['$bestsellerRank', 0] },
                priceFromPaise: { $min: '$' + matchingField + '.pricePaise' },
                priceToPaise: { $max: '$' + matchingField + '.pricePaise' },
                anyAvailable: { $anyElementTrue: ['$' + matchingField + '.available'] },
                variantCount: { $size: '$variants' },
              },
            },
            { $sort: sortOrder[sort] },
            { $skip: (query.page - 1) * query.pageSize },
            { $limit: query.pageSize },
            { $project: listingProjection },
          ],
        },
      },
    ],
  };
}

const taxonomy = (record) => (record ? { slug: record.slug, name: record.name } : null);

function productCard(row, origins) {
  const media = imageReferences(row.images, origins);
  return {
    id: row.publicId,
    slug: row.slug,
    name: row.name,
    featured: Boolean(row.featured),
    category: taxonomy(row.category),
    subcategory: taxonomy(row.subcategory),
    collections: row.collections.map(taxonomy),
    image: media.find(({ role }) => role === 'primary') ?? media[0] ?? null,
    priceFromPaise: row.priceFromPaise,
    priceToPaise: row.priceToPaise,
    currency: 'INR',
    availability: row.anyAvailable ? 'in-stock' : 'out-of-stock',
    variantCount: row.variantCount,
  };
}

export async function listProducts(query, origins) {
  const started = performance.now();
  const { stages, sort } = cataloguePipeline(query, await loadPublicTaxonomy());
  // The taxonomy read shares the single request query budget.
  const remaining = Math.max(1, Math.floor(QUERY_MS - (performance.now() - started)));
  const [result] = await Product.aggregate(stages).option({ maxTimeMS: remaining });
  const {
    count = [],
    items = [],
    ...facets
  } = result ?? Object.fromEntries(facetGroups.map((group) => [group, []]));
  const meta = paginationMeta(query, count[0]?.value ?? 0);
  if (sort === 'bestselling' || query.view === 'bestsellers') meta.rankingSource = 'editorial';
  return { data: { items: items.map((row) => productCard(row, origins)), facets }, meta };
}

export async function getProductBySlug(slug, origins) {
  const [row] = await Product.aggregate([
    { $match: { ...active, slug, demonstration: { $ne: true } } },
    ...joinedProducts(true),
    {
      $project: {
        ...listingProjection,
        description: 1,
        tags: 1,
        finish: 1,
        baseMaterial: 1,
        plating: 1,
        decorativeStones: 1,
        specificationsVerified: 1,
        variants: 1,
      },
    },
  ]).option({ maxTimeMS: QUERY_MS });
  requireRecord(row, 'Product not found');

  const prices = row.variants.map(({ pricePaise }) => pricePaise);
  const card = productCard(
    {
      ...row,
      priceFromPaise: Math.min(...prices),
      priceToPaise: Math.max(...prices),
      anyAvailable: row.variants.some(({ available }) => available),
      variantCount: prices.length,
    },
    origins,
  );
  const variants = row.variants.map((variant) => ({
    id: variant.publicId,
    productId: card.id,
    sku: variant.sku ?? null,
    options: variant.options,
    pricePaise: variant.pricePaise,
    currency: variant.currency,
    availability: variant.available ? 'in-stock' : 'out-of-stock',
    images: imageReferences(variant.images, origins),
  }));
  return {
    ...card,
    description: row.description,
    tags: row.tags,
    images: imageReferences(row.images, origins),
    finish: row.finish ?? null,
    baseMaterial: row.specificationsVerified ? (row.baseMaterial ?? null) : null,
    plating: row.specificationsVerified ? (row.plating ?? null) : null,
    decorativeStones: row.specificationsVerified ? (row.decorativeStones ?? []) : [],
    status: 'active',
    variants,
  };
}

export const taxonomySort = sortedTaxonomy;
