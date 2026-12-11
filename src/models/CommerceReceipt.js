import mongoose from 'mongoose';

import { ownerRef, storageOptions } from './commerceFields.js';

const schema = new mongoose.Schema(
  {
    customerId: { ...ownerRef, required: true },
    operation: { type: String, enum: ['cart-merge', 'wishlist-merge'], required: true },
    key: { type: String, required: true },
    fingerprint: { type: String, required: true },
    result: { type: mongoose.Schema.Types.Mixed, required: true },
    expiresAt: { type: Date, required: true },
  },
  storageOptions,
);

schema.index({ customerId: 1, operation: 1, key: 1 }, { unique: true });
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const CommerceReceipt = mongoose.model('CommerceReceipt', schema);
