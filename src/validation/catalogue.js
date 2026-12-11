import { z } from 'zod';

import { catalogueKey, foldCatalogueText } from '../utils/catalogueText.js';
import { paginationQuery } from './pagination.js';

const keyPattern = /^[\p{L}\p{N}\p{M}]+(?:-[\p{L}\p{N}\p{M}]+)*$/u;
export const slugInput = z
  .string()
  .max(160)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
export const publicIdInput = z
  .string()
  .max(160)
  .regex(/^[a-z0-9]+(?:-+[a-z0-9]+)*$/);
const quantity = z.number().int().positive();
const nonNegative = z.number().int().min(0);
const text = (max) => z.string().trim().min(1).max(max);
const optionalText = (max) => text(max).nullable().optional();
const decimalPaise = z
  .string()
  .regex(/^\d{1,16}$/)
  .transform(Number)
  .pipe(nonNegative);
const switchStatus = z.enum(['active', 'archived']);
const group = (value) =>
  z
    .union([z.string().max(640), z.array(z.string().max(160)).max(8)])
    .transform((values) =>
      (Array.isArray(values) ? values : [values])
        .flatMap((entry) => entry.split(','))
        .map((entry) => entry.trim())
        .filter(Boolean),
    )
    .pipe(z.array(value).max(8))
    .transform((values) => [...new Set(values)])
    .optional();
const key = z.string().max(120).regex(keyPattern);

const paging = paginationQuery.strict();
const searchTerm = z
  .string()
  .max(100)
  .transform(foldCatalogueText)
  .refine((value) => value.split(' ').length <= 8, 'Use at most eight search terms');
const listing = paging.extend({
  q: searchTerm.optional(),
  categoryScope: slugInput.optional(),
  subcategoryScope: slugInput.optional(),
  collectionScope: slugInput.optional(),
  excludeProductId: publicIdInput.optional(),
  view: z.enum(['new-arrivals', 'bestsellers']).optional(),
  sort: z
    .enum(['featured', 'newest', 'price-asc', 'price-desc', 'bestselling', 'relevance'])
    .optional(),
  category: group(slugInput),
  subcategory: group(slugInput),
  collection: group(slugInput),
  finish: group(key),
  material: group(key),
  stone: group(key),
  tag: group(key),
  occasion: group(slugInput),
  gifting: group(slugInput),
  availability: group(z.enum(['in-stock', 'out-of-stock'])),
  minPricePaise: decimalPaise.optional(),
  maxPricePaise: decimalPaise.optional(),
});

function listingInput(requireSearch) {
  return z.object({
    query: listing.superRefine((query, ctx) => {
      if ((requireSearch || query.sort === 'relevance') && !query.q) {
        ctx.addIssue({ code: 'custom', path: ['q'], message: 'Enter a search term' });
      }
      if (query.subcategoryScope && !query.categoryScope) {
        ctx.addIssue({
          code: 'custom',
          path: ['categoryScope'],
          message: 'Category scope is required for a subcategory',
        });
      }
      if (query.minPricePaise !== undefined && query.minPricePaise > query.maxPricePaise) {
        ctx.addIssue({
          code: 'custom',
          path: ['maxPricePaise'],
          message: 'Maximum must be at least the minimum',
        });
      }
    }),
  });
}
export const productListInput = listingInput(false);
export const productSearchInput = listingInput(true);
export const pageInput = z.object({ query: paging });
export const adminPageInput = z.object({
  query: paging.extend({ status: z.enum(['draft', 'active', 'archived']).optional() }),
});

export const pathFields = {
  slug: slugInput,
  subcategory: slugInput,
  id: publicIdInput,
  variantId: publicIdInput,
};

export function readInput(params = {}, query = z.strictObject({})) {
  return z.object({ params: z.strictObject(params), query });
}

export function writeInput(params, body) {
  return z.object({ params: z.strictObject(params), body });
}

export const mediaImage = z.strictObject({
  url: z.string().max(2048).url(),
  alt: text(250),
  role: z.enum(['primary', 'alternate', 'detail', 'scale', 'other']).optional(),
});

const media = z.array(mediaImage).max(24);
const uniqueSlugs = (max) =>
  z
    .array(slugInput)
    .max(max)
    .refine((items) => new Set(items).size === items.length, 'Remove duplicate entries');

export const taxonomyCreate = z.strictObject({
  slug: slugInput,
  name: text(180),
  description: optionalText(2000),
  images: media.optional(),
  sortOrder: nonNegative.optional(),
});

function patch(schema) {
  return schema
    .partial()
    .extend({ status: switchStatus.optional() })
    .refine((value) => Object.keys(value).length > 0, 'Supply an update');
}

export const taxonomyPatch = patch(taxonomyCreate);

const decorativeStone = z.strictObject({
  label: text(120).refine(
    (value) => Boolean(catalogueKey(value)),
    'Enter a valid stone description',
  ),
  color: text(80).optional(),
  shape: text(80).optional(),
  setting: text(80).optional(),
});
export const productCreate = z.strictObject({
  id: publicIdInput.optional(),
  slug: slugInput,
  name: text(180),
  description: text(8000),
  category: slugInput,
  subcategory: slugInput.nullable().optional(),
  collections: uniqueSlugs(24).optional(),
  tags: z.array(text(80)).max(40).optional(),
  occasions: uniqueSlugs(16).optional(),
  gifting: uniqueSlugs(16).optional(),
  baseMaterial: optionalText(120),
  finish: optionalText(120),
  plating: optionalText(120),
  decorativeStones: z.array(decorativeStone).max(16).optional(),
  specificationsVerified: z.boolean().optional(),
  images: media.optional(),
  featured: z.boolean().optional(),
  newArrival: z.boolean().optional(),
  bestsellerRank: quantity.nullable().optional(),
});
export const productPatch = patch(productCreate.omit({ id: true }));

const options = z.strictObject({
  finish: text(100)
    .refine((value) => Boolean(catalogueKey(value)), 'Enter a valid finish')
    .optional(),
  size: text(100).optional(),
  lengthMm: quantity.optional(),
  other: z
    .array(
      z.strictObject({
        name: z
          .string()
          .max(100)
          .regex(/^(?!(?:finish|size|length)(?:$|-))[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/),
        value: text(100),
      }),
    )
    .max(8)
    .refine(
      (items) => new Set(items.map(({ name }) => name)).size === items.length,
      'Option names must be unique',
    )
    .optional(),
});
export const variantCreate = z.strictObject({
  id: publicIdInput.optional(),
  sku: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9][A-Z0-9._-]{0,79}$/)
    .nullable()
    .optional(),
  options: options.optional(),
  pricePaise: nonNegative,
  currency: z.literal('INR').optional(),
  images: media.optional(),
});
export const variantPatch = patch(
  variantCreate.omit({ id: true }).extend({ saleEnabled: z.boolean() }),
);

export const stockAdjustment = z.strictObject({
  delta: z
    .number()
    .int()
    .refine((value) => value !== 0, 'Enter a nonzero adjustment'),
  reason: text(300),
});
export const cartValidationInput = z
  .array(
    z.strictObject({
      productId: publicIdInput,
      variantId: publicIdInput,
      quantity,
    }),
  )
  .min(1)
  .max(100);
