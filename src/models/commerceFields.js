import mongoose from 'mongoose';

import { catalogueSchemaOptions, nonNegativeInteger } from './catalogueFields.js';

export const storageOptions = catalogueSchemaOptions;
export const money = () => ({ ...nonNegativeInteger(), required: true });
export const embedded = (fields) => new mongoose.Schema(fields, { _id: false, strict: 'throw' });
export const ownerRef = { type: mongoose.Schema.Types.ObjectId, ref: 'User' };
export const opaque = { type: String, maxlength: 160, required: true };
export const contactSchema = embedded({
  fullName: { type: String, required: true },
  email: { type: String, required: true },
  mobile: { type: String, required: true },
});
export const addressFields = {
  line1: { type: String, required: true },
  line2: String,
  city: { type: String, required: true },
  state: { type: String, required: true },
  pinCode: { type: String, required: true },
  country: { type: String, enum: ['IN'], required: true },
};
export const addressSchema = embedded(addressFields);
export const moneyFields = embedded({
  merchandiseSubtotalPaise: money(),
  discountPaise: money(),
  shippingPaise: money(),
  taxPaise: money(),
  payablePaise: money(),
  currency: { type: String, enum: ['INR'], required: true },
});
export const lineFields = {
  productId: opaque,
  variantId: opaque,
  quantity: { ...money(), min: 1, max: 10 },
};
export const snapshot = embedded({
  ...lineFields,
  variantRef: { type: mongoose.Schema.Types.ObjectId, ref: 'ProductVariant', required: true },
  productName: { type: String, required: true },
  slug: opaque,
  sku: String,
  options: mongoose.Schema.Types.Mixed,
  image: embedded({ url: String, alt: String, role: String }),
  unitPricePaise: money(),
  lineSubtotalPaise: money(),
});
