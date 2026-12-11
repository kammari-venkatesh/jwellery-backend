import mongoose from 'mongoose';

import { catalogueKey, foldCatalogueText } from '../utils/catalogueText.js';

import {
  boundedArray,
  catalogueSchemaOptions,
  catalogueStatus,
  decorativeStoneSchema,
  images,
  name,
  nonNegativeInteger,
  slug,
  stableId,
} from './catalogueFields.js';

const { ObjectId } = mongoose.Schema.Types;

const productSchema = new mongoose.Schema(
  {
    publicId: { ...stableId, unique: true },
    slug: { ...slug, unique: true },
    name,
    description: { type: String, trim: true, maxlength: 8000, required: true },
    categoryId: { type: ObjectId, ref: 'Category', required: true },
    subcategoryId: { type: ObjectId, ref: 'Category' },
    collectionIds: boundedArray({ type: ObjectId, ref: 'Collection', required: true }, 24),
    tags: boundedArray(
      { type: String, trim: true, lowercase: true, maxlength: 80, required: true },
      40,
    ),
    baseMaterial: { type: String, trim: true, maxlength: 120 },
    finish: { type: String, trim: true, maxlength: 120 },
    plating: { type: String, trim: true, maxlength: 120 },
    decorativeStones: boundedArray(decorativeStoneSchema, 16),
    images,
    status: catalogueStatus,
    featured: { type: Boolean, default: false, required: true },
    newArrival: { type: Boolean, default: false },
    bestsellerRank: {
      ...nonNegativeInteger(),
      min: 1,
      set: (value) => (value === null ? undefined : value),
    },
    publishedAt: Date,
    demonstration: { type: Boolean, immutable: true },
    specificationsVerified: { type: Boolean, default: false },
    occasions: boundedArray({ type: String, match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ }, 16),
    gifting: boundedArray({ type: String, match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/ }, 16),
    discovery: {
      title: String,
      description: String,
      tags: [String],
      finish: String,
      material: String,
      stones: [String],
    },
  },
  catalogueSchemaOptions,
);

productSchema.index({ categoryId: 1, status: 1, _id: 1 });
productSchema.index({ subcategoryId: 1, status: 1, _id: 1 });
productSchema.index({ collectionIds: 1, status: 1, _id: 1 });

productSchema.index({ status: 1, publicId: 1 });

productSchema.pre('validate', function deriveDiscovery() {
  const { name, description, finish, baseMaterial, decorativeStones, specificationsVerified } =
    this;
  const key = (value) => (typeof value === 'string' ? catalogueKey(value) : '');
  const text = (value) => (typeof value === 'string' ? foldCatalogueText(value) : '');
  this.discovery = {
    title: text(name),
    description: text(description),
    tags: [...new Set((this.tags ?? []).map(key).filter(Boolean))],
    finish: key(finish),
    material: specificationsVerified ? key(baseMaterial) : '',
    stones: specificationsVerified
      ? [...new Set((decorativeStones ?? []).map((stone) => key(stone?.label)).filter(Boolean))]
      : [],
  };
});

export const Product = mongoose.model('Product', productSchema);
