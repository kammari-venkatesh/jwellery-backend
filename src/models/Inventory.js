import mongoose from 'mongoose';

import { catalogueSchemaOptions, nonNegativeInteger } from './catalogueFields.js';

const inventorySchema = new mongoose.Schema(
  {
    variantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'ProductVariant',
      required: true,
      immutable: true,
      unique: true,
    },
    availableStock: { ...nonNegativeInteger(), required: true, default: 0 },
    reservedStock: { ...nonNegativeInteger(), required: true, default: 0 },
    lastAdjustment: {
      type: new mongoose.Schema(
        {
          delta: { type: Number, required: true, validate: Number.isSafeInteger },
          reason: { type: String, required: true, trim: true, maxlength: 300 },
          actorId: { type: String, required: true, maxlength: 160 },
          at: { type: Date, required: true },
        },
        { _id: false, strict: 'throw' },
      ),
    },
  },
  { ...catalogueSchemaOptions, toJSON: { virtuals: true } },
);

inventorySchema.virtual('stockStatus').get(function getStockStatus() {
  return this.availableStock > 0 ? 'in_stock' : 'out_of_stock';
});

export const Inventory = mongoose.model('Inventory', inventorySchema);
