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

const categorySchema = new mongoose.Schema(
  {
    slug,
    name,
    searchName: { type: String, select: false },
    parentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Category',
      default: null,
      immutable: true,
    },
    description: { type: String, trim: true, maxlength: 2000 },
    images,
    status: catalogueStatus,
    sortOrder: { ...nonNegativeInteger(), default: 0, required: true },
  },
  catalogueSchemaOptions,
);

categorySchema.index({ parentId: 1, slug: 1 }, { unique: true });
categorySchema.index({ parentId: 1, status: 1, sortOrder: 1, _id: 1 });

categorySchema.pre('validate', function deriveSearchName() {
  if (typeof this.name === 'string') this.searchName = foldCatalogueText(this.name);
});

export const Category = mongoose.model('Category', categorySchema);
