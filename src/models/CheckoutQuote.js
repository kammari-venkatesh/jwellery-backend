import mongoose from 'mongoose';

import {
  addressSchema,
  contactSchema,
  moneyFields,
  opaque,
  ownerRef,
  snapshot,
  storageOptions,
} from './commerceFields.js';
import { boundedArray } from './catalogueFields.js';

const schema = new mongoose.Schema(
  {
    publicId: { ...opaque, unique: true, immutable: true },
    customerId: ownerRef,
    guestDigest: { type: String, select: false },
    lines: boundedArray(snapshot, 50),
    contact: { type: contactSchema, required: true },
    deliveryAddress: { type: addressSchema, required: true },
    totals: { type: moneyFields, required: true },
    fingerprint: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    consumedAt: Date,
    sandbox: { type: Boolean, enum: [true], required: true },
  },
  storageOptions,
);

schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
export const CheckoutQuote = mongoose.model('CheckoutQuote', schema);
