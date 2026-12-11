# Database Design (proposed)

**Historical Phase 00 proposal.** For the implemented artificial-jewellery catalogue and updated provisional commerce contracts, see [Phase 14 database architecture](DATABASE_ARCHITECTURE.md).

**Original status: PLAN ONLY.** No Mongoose models exist in Phase 00. Every field below is a **proposal pending business requirements**. In particular, the product range (gold, diamond, silver, platinum, fashion or artificial jewellery) is **not yet confirmed**, so jewellery attributes are optional and type-dependent.

## 1. Cross-cutting rules (mandatory for future phases)

1. **Money:** integers in minor units (paise), e.g. `pricePaise: 1245000` = ₹12,450.00, with `currency: 'INR'`. No floats, and no `Decimal128` arithmetic in JS. Rounding rules (per line vs. per invoice) are defined once in a pricing service.
2. **Authoritative pricing on the server.** Client totals are only for display.
3. **Immutable snapshots.** An order stores copies of product name, SKU, variant attributes, unit price, making charge, tax rate and amount, and discount at the time of purchase. Later catalogue edits never change past orders.
4. **Atomic inventory.** Decrement with a conditional update (`{ sku, available: { $gte: qty } }` + `$inc`). Use multi-document transactions (replica set or Atlas required) where an order, its reservation and its payment must change together.
5. **No overselling:** a reservation is created at checkout with a TTL (proposed 15 min) and confirmed on payment capture. A job releases expired reservations.
6. **No duplicate payments:** unique index on provider payment ID and webhook event ID. Idempotency keys on checkout.
7. **Webhooks** are signature-verified before any state change (see SECURITY_GUIDELINES.md).
8. **Auditable state machines:** orders, payments, refunds and shipments keep an append-only `statusHistory[]` of `{ from, to, at, actorType, actorId, reason }`. Transitions are validated against an allowed-transition table.
9. Timestamps on every collection (`createdAt`, `updatedAt`). Soft delete (`deletedAt`) for catalogue and content. Hard delete only for genuinely ephemeral data.
10. `strictQuery` and `sanitizeFilter` are enabled globally, and schemas use `strict: true`.

## 2. Relationships

```text
User 1─* Address        User 1─1 Wishlist      User 1─1 Cart (or guest cart by token)
Category 1─* Category (parent)   Product *─1 Category    Product *─* Collection
Product 1─* ProductVariant 1─1 Inventory 1─* InventoryReservation
Order *─1 User   Order 1─* Payment 1─* Refund   Order 1─* Shipment
Review *─1 Product, *─1 User (verified via Order)   Coupon 1─* Order (redemptions)
AdminAuditLog *─1 User(admin)
```

References are stored as ObjectIds. Embedding is reserved for data that is owned and bounded (cart items, order lines, status history).

## 3. Collections

### users

- **Purpose:** customers and staff accounts.
- **Fields:** `email` (lower-cased), `phone` (E.164), `passwordHash`, `name`, `roles[]` (`customer` | `admin` | `catalog_manager` | `order_manager` | `support`), `status` (`active` | `suspended`), `emailVerifiedAt`, `marketingConsent { email, whatsapp, updatedAt }`, `lastLoginAt`, `failedLoginCount`, `lockedUntil`.
- **Indexes:** unique `email`. Unique sparse `phone`. `roles`.
- **Validation:** email format, phone format, roles enum.
- **Lifecycle:** soft-deactivate. Erasure requests anonymise PII while keeping orders for statutory retention.
- **Security:** `passwordHash` is `select: false` and never serialised. Refresh tokens live in a separate `sessions` collection (Phase 15).

### addresses

- **Fields:** `userId`, `label`, `fullName`, `phone`, `line1`, `line2`, `landmark`, `city`, `state`, `pincode` (6 digits), `country: 'IN'`, `isDefaultShipping`, `isDefaultBilling`, `gstin?`.
- **Indexes:** `userId`. Partial unique `{ userId, isDefaultShipping: true }`.
- **Lifecycle:** deleted by the user. Orders keep their own snapshot.

### categories

- **Fields:** `name`, `slug`, `parentId`, `path` (materialised, e.g. `rings/engagement`), `description`, `image`, `sortOrder`, `isActive`, `seo { title, description }`.
- **Indexes:** unique `slug`. `parentId`. `path`.

### collections

- **Fields:** `name`, `slug`, `story` (editorial copy), `heroMedia`, `productIds[]` (or rule-based query), `startsAt`, `endsAt`, `isActive`, `seo`.
- **Indexes:** unique `slug`. `{ isActive, startsAt }`.

### products

- **Purpose:** the sellable design. Variants carry SKU, size and price.
- **Fields:** `name`, `slug`, `description`, `categoryId`, `collectionIds[]`, `tags[]`, `status` (`draft` | `active` | `archived`), `media[] { publicId, url, alt, type, width, height, sortOrder }`, `seo`, `jewelleryType` (ring, necklace, earrings, …), and proposed jewellery attributes (all optional until confirmed):
  - `metal { type: gold|silver|platinum|other, purity: '22K'|'18K'|'925'|..., colour: yellow|white|rose }`
  - `gemstones[] { type, shape, count, caratTotal, colour, clarity, setting }`
  - `diamond { caratTotal, colour, clarity, cut, certifiedBy, certificateNumber }`
  - `certifications[] { issuer: BIS|IGI|GIA|SGL|..., number, documentUrl }`. Hallmark (HUID) is per item, so it is stored on the variant or inventory unit.
  - `pricingModel`: `fixed` | `dynamic` (dynamic = metal rate × net weight + making charge + stone value + tax)
- **Indexes:** unique `slug`. `{ status, categoryId }`. `collectionIds`. Text index on `name`, `tags`, `description` (until a search service exists).
- **Lifecycle:** draft → active → archived. Never hard-deleted once ordered.
- **Unavailable products:** remain addressable (for SEO and past orders) with an availability state. See the deployment and SEO notes.

### productVariants

- **Fields:** `productId`, `sku`, `size` (ring size system and value, chain length), `grossWeightMg`, `netMetalWeightMg`, `stoneWeightMg`, `pricePaise` (fixed model), `makingCharge { type: flat|percent|perGram, value }`, `taxRateBps` (e.g. 300 = 3% GST, pending tax confirmation), `compareAtPricePaise?`, `isActive`.
- **Weights in integer milligrams** avoid float arithmetic.
- **Indexes:** unique `sku`. `productId`.

### inventory

- **Fields:** `variantId`, `sku`, `onHand`, `reserved`, `available` (= onHand − reserved, maintained atomically), `location`, `lowStockThreshold`, `version`.
- **Indexes:** unique `{ variantId, location }`. `sku`.
- **Rules:** updates only through the inventory service, using conditional `$inc`. Each unique piece (one-of-a-kind) is `onHand: 1`.

### inventoryReservations

- **Fields:** `variantId`, `quantity`, `cartId | orderId`, `status` (`active` | `confirmed` | `released` | `expired`), `expiresAt`.
- **Indexes:** `{ status, expiresAt }` for the expiry job. `orderId`. A TTL index only on **terminal** records, because active reservations must be released by the job so the stock comes back.

### wishlists

- **Fields:** `userId`, `items[] { productId, variantId?, addedAt }` (capped, proposed 200).
- **Indexes:** unique `userId`.

### carts

- **Fields:** `userId?`, `guestToken?` (hashed), `items[] { variantId, quantity, addedAt }`, `couponCode?`, `expiresAt`.
- Prices are **not** stored. They are recomputed on every read or quote.
- **Indexes:** unique sparse `userId`. Unique sparse `guestToken`. TTL on `expiresAt` for guest carts.

### orders

- **Fields:** `orderNumber` (human-friendly, unique), `userId`, `lines[]` (full snapshots: product, variant, SKU, attributes, unit price, making charge, tax, discount, line total, all in paise), `totals { subtotalPaise, discountPaise, taxPaise, shippingPaise, grandTotalPaise }`, `currency`, `shippingAddress` and `billingAddress` (snapshots), `couponSnapshot?`, `status` (`pending_payment` → `paid` → `processing` → `shipped` → `delivered`, plus `cancelled`, `refunded` and `partially_refunded`), `statusHistory[]`, `idempotencyKey`, `placedAt`.
- **Indexes:** unique `orderNumber`. `{ userId, placedAt: -1 }`. `{ status, placedAt: -1 }`. Unique `idempotencyKey`.
- **Lifecycle:** retained for the statutory period (to confirm: 8 years is typical for Indian tax records). Never hard-deleted.

### payments

- **Fields:** `orderId`, `provider: 'razorpay'`, `providerOrderId`, `providerPaymentId`, `amountPaise`, `currency`, `status` (`created` | `authorized` | `captured` | `failed` | `refunded`), `method`, `statusHistory[]`, `processedEventIds[]` (bounded) or a separate `webhookEvents` collection.
- **Indexes:** unique `providerOrderId`. Unique sparse `providerPaymentId`. `orderId`.
- **Security:** no card data is ever stored (provider tokens only). Raw webhook payloads go to restricted storage with limited retention.

### refunds

- **Fields:** `orderId`, `paymentId`, `providerRefundId`, `amountPaise`, `reason`, `status`, `initiatedBy`, `statusHistory[]`.
- **Indexes:** unique sparse `providerRefundId`. `orderId`.
- **Rule:** the sum of refunds ≤ the captured amount, enforced in a transaction.

### shipments

- **Fields:** `orderId`, `carrier`, `awb`, `trackingUrl`, `lineIds[]`, `status`, `events[]`, `insuredValuePaise`, `shippedAt`, `deliveredAt`.
- **Indexes:** unique `{ carrier, awb }`. `orderId`.

### reviews

- **Fields:** `productId`, `userId`, `orderId` (verified purchase), `rating` 1–5, `title`, `body`, `media[]`, `status` (`pending` | `published` | `rejected`), `moderatedBy`.
- **Indexes:** unique `{ userId, productId, orderId }`. `{ productId, status, createdAt: -1 }`.
- **Rule:** published only after moderation. No seeded or fabricated reviews.

### coupons

- **Fields:** `code` (upper-cased), `type` (`percent` | `fixed`), `value` (bps or paise), `minOrderPaise`, `maxDiscountPaise`, `startsAt`, `endsAt`, `usageLimit`, `perUserLimit`, `usedCount`, `eligibleCategoryIds[]`, `isActive`.
- **Indexes:** unique `code`. `{ isActive, endsAt }`.
- **Rule:** `usedCount` is incremented atomically with a limit condition.

### homepageContent (content blocks)

- **Fields:** `key` (e.g. `homepage`), `blocks[] { type, data, sortOrder, isVisible }`, `status` (`draft` | `published`), `publishedAt`, `version`.
- **Indexes:** unique `{ key, status }`.
- **Rule:** publishing creates a new version, so earlier versions stay restorable.

### adminAuditLogs

- **Fields:** `actorId`, `actorRoles`, `action` (e.g. `product.update`), `entityType`, `entityId`, `changes` (diff, secrets removed), `ip`, `userAgent`, `requestId`, `at`.
- **Indexes:** `{ entityType, entityId, at: -1 }`. `{ actorId, at: -1 }`.
- **Rule:** append-only (no update or delete permission for the app user). Retention to confirm.

## 4. Environments and data safety

- Separate databases per environment, chosen by `MONGODB_URI`. Unit tests never require a database.
- No seed data in production. Development seeds (later phases) must be obviously fictional and live in a script that refuses to run when `NODE_ENV=production`.
- Index changes ship as reviewed migration scripts (tooling to be chosen in Phase 14). Production does not auto-create indexes (`autoIndex: false`).
- Transactions need a replica set (Atlas or a local single-node replica set).

## 5. Pending business inputs

The product types and materials sold · the pricing model (fixed vs. live metal-rate) · GST rates and HSN codes · making-charge rules · certification and hallmark requirements · return and exchange policy (which drives refund states) · whether COD is offered · data retention periods · multi-location inventory or a single location.
