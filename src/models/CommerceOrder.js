import mongoose from 'mongoose';

import { boundedArray } from './catalogueFields.js';
import {
  addressSchema,
  contactSchema,
  embedded,
  moneyFields,
  opaque,
  ownerRef,
  snapshot,
  storageOptions,
} from './commerceFields.js';

const state = (values, initial) => ({
  type: String,
  required: true,
  enum: values,
  default: initial,
});
const schema = new mongoose.Schema(
  {
    publicId: { ...opaque, unique: true, immutable: true },
    quoteId: { ...opaque, unique: true, immutable: true },
    customerId: { ...ownerRef, immutable: true },
    guestDigest: { type: String, select: false, immutable: true },
    ownerKey: { type: String, required: true, immutable: true, select: false },
    requestKey: { type: String, required: true, immutable: true, select: false },
    lines: { ...boundedArray(snapshot, 50), immutable: true },
    contact: { type: contactSchema, required: true, immutable: true },
    deliveryAddress: { type: addressSchema, required: true, immutable: true },
    totals: { type: moneyFields, required: true, immutable: true },
    placedAt: { type: Date, required: true, immutable: true },
    sandbox: { type: Boolean, enum: [true], required: true, immutable: true },
    orderState: state(
      ['awaiting_payment', 'confirmed', 'cancelled', 'expired'],
      'awaiting_payment',
    ),
    fulfilmentState: state(['unfulfilled', 'processing', 'shipped', 'delivered'], 'unfulfilled'),
    paymentState: state(['pending', 'failed', 'paid', 'reconciliation_required'], 'pending'),
    refundState: state(['none', 'requested'], 'none'),
    paymentProvider: String,
    paymentReference: String,
    reconciliationRequired: { type: Boolean, default: false },
    reconciliationReason: String,
    reservation: {
      type: embedded({
        id: opaque,
        state: state(['held', 'released', 'committed'], 'held'),
        expiresAt: { type: Date, required: true },
        changedAt: { type: Date, required: true },
      }),
      required: true,
    },
    shipment: embedded({
      carrierReference: String,
      trackingReference: String,
      preparedAt: Date,
      shippedAt: Date,
      deliveredAt: Date,
    }),
    audit: boundedArray(
      embedded({
        event: opaque,
        actor: opaque,
        at: { type: Date, required: true },
      }),
      32,
    ),
  },
  storageOptions,
);

schema.index({ ownerKey: 1, requestKey: 1 }, { unique: true });
schema.index({ customerId: 1, placedAt: -1, publicId: 1 });
schema.index({ placedAt: -1, publicId: 1 });
schema.index({ 'reservation.state': 1, 'reservation.expiresAt': 1 });
schema.index({ reconciliationRequired: 1, placedAt: -1, publicId: 1 });
schema.index(
  { paymentProvider: 1, paymentReference: 1 },
  {
    unique: true,
    partialFilterExpression: { paymentReference: { $type: 'string' } },
  },
);
export const CommerceOrder = mongoose.model('CommerceOrder', schema);
