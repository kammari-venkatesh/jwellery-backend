import mongoose from 'mongoose';

import { foldCatalogueText } from '../utils/catalogueText.js';

import {
  catalogueSchemaOptions,
  catalogueStatus,
  images,
  name,
  nonNegativeInteger,
  slug,
} from './catalogueFields.js';

const collectionSchema = new mongoose.Schema(
  {
    slug: { ...slug, unique: true },
    name,
    searchName: { type: String, select: false },
    description: { type: String, trim: true, maxlength: 3000 },
    images,
    status: catalogueStatus,
    sortOrder: { ...nonNegativeInteger(), default: 0, required: true },
  },
  catalogueSchemaOptions,
);

collectionSchema.pre('validate', function deriveSearchName() {
  if (typeof this.name === 'string') this.searchName = foldCatalogueText(this.name);
});

export const Collection = mongoose.model('Collection', collectionSchema);
