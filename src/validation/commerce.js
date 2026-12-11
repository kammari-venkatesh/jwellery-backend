import { z } from 'zod';

import { publicIdInput } from './catalogue.js';
import { paginationQuery } from './pagination.js';

export const limits = Object.freeze({ lineQuantity: 10, lines: 50, wishlist: 200, addresses: 20 });
const text = (max) => z.string().trim().min(1).max(max);
const optionalLine = z
  .union([
    z
      .string()
      .trim()
      .max(120)
      .transform((value) => value || null),
    z.null(),
  ])
  .optional();
const mobile = z
  .string()
  .max(24)
  .transform((value) =>
    value.replace(/[\s()-]/g, '').replace(/^(\+91|0091|91(?=\d{10}$)|0(?=\d{10}$))/, ''),
  )
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number'))
  .transform((value) => '+91' + value);

// Wire names mirror the checkout's existing Indian state and territory selector.
const states = [
  'Andaman and Nicobar Islands',
  'Andhra Pradesh',
  'Arunachal Pradesh',
  'Assam',
  'Bihar',
  'Chandigarh',
  'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi',
  'Goa',
  'Gujarat',
  'Haryana',
  'Himachal Pradesh',
  'Jammu and Kashmir',
  'Jharkhand',
  'Karnataka',
  'Kerala',
  'Ladakh',
  'Lakshadweep',
  'Madhya Pradesh',
  'Maharashtra',
  'Manipur',
  'Meghalaya',
  'Mizoram',
  'Nagaland',
  'Odisha',
  'Puducherry',
  'Punjab',
  'Rajasthan',
  'Sikkim',
  'Tamil Nadu',
  'Telangana',
  'Tripura',
  'Uttar Pradesh',
  'Uttarakhand',
  'West Bengal',
];
export const deliveryAddress = z.strictObject({
  line1: text(120),
  line2: optionalLine,
  city: text(60),
  state: z.enum(states),
  pinCode: z
    .string()
    .trim()
    .regex(/^[1-9]\d{5}$/),
  country: z.literal('IN'),
});
export const address = deliveryAddress.extend({
  fullName: text(100),
  mobile,
  isDefault: z.boolean().optional(),
});
export const addressPatch = address
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Provide an address update');
export const contact = z.strictObject({
  fullName: text(100),
  mobile,
  email: z.string().trim().max(254).toLowerCase().pipe(z.email()),
});

const quantity = z.number().int().min(1).max(limits.lineQuantity);
export const lineInput = z.strictObject({
  productId: publicIdInput,
  variantId: publicIdInput,
  quantity,
});
export const quantityInput = z.strictObject({ quantity });
const lines = z.array(lineInput).min(1).max(limits.lines);
export const mergeBagInput = z.strictObject({ lines: z.array(lineInput).max(limits.lines) });
export const mergeWishlistInput = z.strictObject({
  productIds: z.array(publicIdInput).max(limits.wishlist),
});
export const checkoutInput = z.strictObject({
  version: z.literal(1).optional(),
  lines: lines.refine(
    (items) => new Set(items.map(({ variantId }) => variantId)).size === items.length,
    'Provide one checkout line per variant',
  ),
  contact,
  deliveryAddress,
  deliveryOptionId: text(80).nullish(),
});
export const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{8,128}$/, 'Supply an idempotency key of 8–128 permitted characters');
export const uuid = z.uuid();
export const orderInput = z.strictObject({ quoteId: uuid });
export const shipmentInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('prepare') }),
  z.strictObject({
    action: z.literal('ship'),
    carrierReference: text(100),
    trackingReference: text(120),
  }),
  z.strictObject({ action: z.literal('deliver') }),
]);
export const empty = z.strictObject({}).optional();
export const orderPaging = paginationQuery.strict();
export const adminOrderPaging = orderPaging.extend({
  id: uuid.optional(),
  orderState: z.enum(['awaiting_payment', 'confirmed', 'cancelled', 'expired']).optional(),
  paymentState: z.enum(['pending', 'failed', 'paid', 'reconciliation_required']).optional(),
  fulfilmentState: z.enum(['unfulfilled', 'processing', 'shipped', 'delivered']).optional(),
  reservationState: z.enum(['held', 'released', 'committed']).optional(),
  reconciliationRequired: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
});
export const requestInput = ({ params = {}, body = empty, query = z.strictObject({}) } = {}) =>
  z.object({
    params: z.strictObject(params),
    body,
    query,
  });

export const paymentEventInput = z.strictObject({
  eventId: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+$/),
  type: z
    .string()
    .max(40)
    .regex(/^[a-z][a-z_-]+$/),
  reference: z
    .string()
    .max(160)
    .regex(/^[A-Za-z0-9._:-]+$/),
  amountPaise: z.number().int().nonnegative().optional(),
  currency: z
    .string()
    .length(3)
    .regex(/^[A-Z]+$/)
    .optional(),
});
