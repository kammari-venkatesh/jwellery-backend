import mongoose from 'mongoose';

import { catalogueSchemaOptions } from './catalogueFields.js';

const schema = new mongoose.Schema(
  {
    actorId: { type: String, required: true },
    requestKey: { type: String, required: true },
    variantId: { type: mongoose.Schema.Types.ObjectId, required: true, ref: 'ProductVariant' },
    delta: { type: Number, required: true, validate: Number.isSafeInteger },
    reason: { type: String, required: true },
    availableStock: { type: Number, required: true },
    reservedStock: { type: Number, required: true },
    at: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  catalogueSchemaOptions,
);

schema.index({ actorId: 1, requestKey: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const StockAdjustment = mongoose.model('StockAdjustment', schema);
