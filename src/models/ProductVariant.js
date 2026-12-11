import mongoose from 'mongoose';

import { catalogueKey } from '../utils/catalogueText.js';

import {
  boundedArray,
  catalogueSchemaOptions,
  catalogueStatus,
  images,
  nonNegativeInteger,
  stableId,
} from './catalogueFields.js';

const { Schema } = mongoose;
const embedded = { _id: false, strict: 'throw' };
const optionValue = { type: String, trim: true, lowercase: true, maxlength: 100 };

const additionalOption = new Schema(
  {
    name: {
      ...optionValue,
      required: true,
      match: /^(?!(?:finish|size|length)(?:$|-))[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/,
    },
    value: { ...optionValue, required: true },
  },
  embedded,
);

const options = new Schema(
  {
    finish: { ...optionValue, minlength: 1 },
    size: { ...optionValue, minlength: 1 },
    lengthMm: { ...nonNegativeInteger(), min: 1 },
    other: boundedArray(additionalOption, 8),
  },
  embedded,
);

const productVariantSchema = new Schema(
  {
    publicId: { ...stableId, unique: true },
    productId: { type: Schema.Types.ObjectId, ref: 'Product', required: true, immutable: true },
    sku: { type: String, trim: true, uppercase: true, match: /^[A-Z0-9][A-Z0-9._-]{0,79}$/ },
    options: { type: options, default: () => ({}), required: true },
    optionKey: { type: String, required: true, select: false },
    finishKey: { type: String, select: false },
    pricePaise: { ...nonNegativeInteger(), required: true },
    currency: { type: String, enum: ['INR'], default: 'INR', required: true },
    saleEnabled: { type: Boolean, default: false, required: true },
    images,
    status: catalogueStatus,
  },
  catalogueSchemaOptions,
);

productVariantSchema.pre('validate', function setOptionIdentity() {
  if (!this.isNew && !this.isModified('options') && !this.isModified('optionKey')) return;

  const { finish, size, lengthMm, other } = this.options ?? {};
  if (other?.some((option) => !option?.name || !option?.value)) {
    this.invalidate('options.other', 'Each option needs a name and a value');
    return;
  }
  const otherOptions = (other ?? []).map(({ name, value }) => [name, value]);
  otherOptions.sort(([first], [second]) => first.localeCompare(second, 'en'));
  if (new Set(otherOptions.map(([name]) => name)).size !== otherOptions.length) {
    this.invalidate('options.other', 'Option names must be unique');
  }
  this.finishKey = typeof finish === 'string' ? catalogueKey(finish) : '';
  this.optionKey = JSON.stringify([finish, size, lengthMm, otherOptions]);
});

productVariantSchema.index(
  { sku: 1 },
  { unique: true, partialFilterExpression: { sku: { $type: 'string' } } },
);
productVariantSchema.index({ productId: 1, optionKey: 1 }, { unique: true });
productVariantSchema.index({ productId: 1, status: 1, publicId: 1 });

export const ProductVariant = mongoose.model('ProductVariant', productVariantSchema);
