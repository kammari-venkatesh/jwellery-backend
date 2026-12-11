import mongoose from 'mongoose';

import { storageOptions } from './commerceFields.js';

const schema = new mongoose.Schema(
  {
    provider: { type: String, required: true },
    eventId: { type: String, required: true },
    fingerprint: { type: String, required: true },
    reference: { type: String, required: true },
    type: { type: String, required: true },
    outcome: {
      type: String,
      required: true,
      enum: ['applied', 'ignored', 'unmatched', 'reconciliation'],
    },
  },
  storageOptions,
);

schema.index({ provider: 1, eventId: 1 }, { unique: true });
export const PaymentEvent = mongoose.model('PaymentEvent', schema);
