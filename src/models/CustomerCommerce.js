import mongoose from 'mongoose';

import { boundedArray, nonNegativeInteger } from './catalogueFields.js';
import {
  addressFields,
  embedded,
  lineFields,
  opaque,
  ownerRef,
  storageOptions,
} from './commerceFields.js';

const schema = new mongoose.Schema(
  {
    customerId: { ...ownerRef, required: true, unique: true, immutable: true },
    revision: { ...nonNegativeInteger(), default: 0, required: true },
    lines: boundedArray(embedded(lineFields), 50),
    wishlist: boundedArray(
      embedded({ productId: opaque, addedAt: { type: Date, required: true } }),
      200,
    ),
    addresses: boundedArray(
      embedded({
        ...addressFields,
        id: opaque,
        fullName: { type: String, required: true },
        mobile: { type: String, required: true },
      }),
      20,
    ),
    defaultAddressId: String,
  },
  storageOptions,
);

export const CustomerCommerce = mongoose.model('CustomerCommerce', schema);
