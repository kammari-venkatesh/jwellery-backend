# Phase 14 database architecture

This document defines the Phase 14 catalogue models. [Database Design](DATABASE_DESIGN.md) records the earlier Phase 00 proposals.

## Relationships

```mermaid
erDiagram
  Category o|--o{ Category : "parent of subcategory"
  Category ||--o{ Product : "primary category"
  Category o|--o{ Product : "optional subcategory"
  Collection }o--o{ Product : "editorial membership"
  Product ||--o{ ProductVariant : "sellable options"
  ProductVariant ||--o| Inventory : "stock balance"
  Customer ||--o{ Address : "saved addresses (draft)"
  Customer o|--o| Cart : "owns active cart (draft)"
  Customer ||--o| Wishlist : "owns wishlist (draft)"
  Customer o|--o{ Order : "places orders (draft)"
  Cart ||--o{ CartLine : "embeds (draft)"
  Wishlist ||--o{ WishlistItem : "embeds (draft)"
  Order ||--|{ OrderItem : "embeds snapshots (draft)"
  Order ||--o{ Payment : "has attempts (draft)"
  Order ||--o{ Shipment : "has fulfillments (draft)"
```

## Implemented catalogue models

All five models have MongoDB ObjectIds, creation and update timestamps, strict writes and explicit index creation. Public product and variant IDs are immutable, separate from MongoDB references. Use explicit response projections and serializers to expose public IDs.

- **Category and subcategory** share `Category`. Each row has a name, slug, optional description and ordered images, status, sort order, and an immutable parent reference. A root has `parentId: null`. The catalogue write service owns the two-level hierarchy rule and verifies that a chosen subcategory belongs to the product's root. Scoped slugs allow the same name under different parents.
- **Collection** has a name, unique slug, optional description and ordered images, and status. Products own membership through bounded `collectionIds`. Keep membership in one place so editing a product and retiring a collection cannot create opposing lists.
- **Product** has a public ID, unique slug, name, description, root category, optional subcategory, collections, tags, base material, finish, plating, decorative stone descriptors, ordered images, lifecycle status and featured flag. Status is `draft`, `active` or `archived`. Optional material attributes represent supplier-confirmed data or remain omitted. A finish or plating label carries no inference about the composition. Embedded descriptive attributes and ordered image records are bounded and usually read with their owning product.
- **ProductVariant** references one product and carries a public ID, optional uppercase SKU, options, `pricePaise`, `INR`, ordering eligibility (`saleEnabled`), ordered images and lifecycle status. Options may include finish and size keys, integer millimetres and bounded pairs for additional named options. Empty options describe a real standard configuration when one exists. The internal `optionKey` is derived from trimmed, lower-cased options with additional names sorted. Phase 16 writes option changes using document validation and save. Query updates, bulk writes and direct driver writes can bypass that derivation. Set up equivalent guards before adding these write paths.
- **Inventory** references one variant and stores `availableStock` and `reservedStock` as non-negative safe integers. `stockStatus` derives from available stock as `in_stock` or `out_of_stock`. Lean API reads can compute that result from their projection. Missing inventory is unavailable for sale. Inventory has timestamps and its own collection so stock writes stay independent from merchandising writes.

MongoDB references provide typed identifiers. The catalogue service will check that referenced categories, collections, products and variants exist, enforce active visibility, and verify catalogue relationships on writes. Import in dependency order and use archives for records already referenced by commerce data.

## Indexes and access paths

- **Category** unique `(parentId, slug)` resolves root and nested routes. `(parentId, status, sortOrder, _id)` serves ordered sibling menus.
- **Collection** unique `slug` resolves editorial detail pages.
- **Product** unique `publicId` resolves persisted client references and unique `slug` resolves detail routes. `(categoryId, status, _id)`, `(subcategoryId, status, _id)` and multikey `(collectionIds, status, _id)` address constrained listing and stable ID order. Choose newest, featured, price, popularity and search access paths after Phase 16 has queries and representative data.
- **ProductVariant** unique `publicId` serves deep links. Unique partial `sku` covers assigned string SKUs and allows multiple variants without a SKU. Unique `(productId, optionKey)` enforces combinations within a product and supports reads by product prefix.
- **Inventory** unique `variantId` supports reads, reservations and restocks per variant.
- **Future accounts and orders** consider unique normalized email, partial unique normalized phone if phone identity is selected, unique order number, and `(customerId, placedAt descending, _id descending)` for customer history. Scope payment reference uniqueness by provider and identifier type. Add operational indexes after their queries exist.

The runtime does not create catalogue collections or indexes automatically. For new or existing databases, review duplicate and missing keys, assess index build impact, and create declared indexes through an approved, explicit migration. The isolated live suite demonstrates explicit `createIndexes()` on a disposable database. Duplicate conflicts have MongoDB error code `11000`. Future services should map expected identity conflicts to a reviewed public error and never return index values or raw driver errors.

## Provisional customer and commerce contracts

- **Customer** owns public identity and profile, with normalized email and optionally phone, account state, and verification timestamps. Phase 15 owns how credentials, sessions, verification and account lifecycle are stored. Keep credentials out of public projections.
- **Address** is a customer-owned saved address with recipient, contact, delivery fields, country and optional defaults. Reference the customer for ownership checks and independent updates. Confirm address limits, default-address concurrency and geographic scope. Orders embed copies.
- **Cart and cart lines** are a bounded cart document with customer identity or a guest key, revision, optional expiry and lines keyed by variant. A line carries product and variant IDs, positive integer quantity and timestamps. Server-side pricing and inventory determine the current result. Guest expiry, identity, cart merge and caps depend on the completed storefront flow.
- **Wishlist** is a bounded list embedded in one customer document, with product ID, optional variant ID and addition time. Confirm identity, guest merge and cache behavior before enabling sync.
- **Order and order items** use an order document with public order number, customer reference if applicable, address and pricing snapshots, totals, status and placement time. Bounded embedded lines keep a historical copy of public IDs, SKU, product name, selected options, quantity, order-time unit price and applied allocations. Future order APIs never recalculate existing orders from the catalogue. Choose the transition model, operator audit retention, and checkout idempotency scope with the order workflow.
- **Payment** records independently changing attempts and references an order. Keep provider references, currency, amount, status and transition timestamps. Webhook and refund deduplication and idempotency are provider-dependent. Store no card number or CVV.
- **Shipment** references an order and stores external fulfillment reference, tracking details, fulfillment status and bounded metadata for allocated order line IDs and quantities. Carrier, partial shipment and event retention policy are open.

## Pricing and stock authority

All authoritative INR amounts are non-negative safe integers in paise. Validate intermediate additions and multiplications or use integer arithmetic with an explicit range check before persistence or JSON serialization. Catalogue variant price is current. An order snapshots order-time line price and quantity, merchandise subtotal, shipping, tax, discount and final payable as separate fields. Tax inclusion, discount allocation, rounding and tax jurisdiction need owner policy before implementing calculations.

Phase 16 will resolve availability from an active product, an active and sale-enabled variant, and positive available stock. Browse availability is a point-in-time read. Checkout later re-prices and reserves server-side. Reserve with a single conditional atomic update requiring `availableStock >= quantity` and decrementing available while incrementing reserved. Commit/release each reservation exactly once using guarded state transitions, and restore available stock on release. A worker should release expired active reservations, with idempotent retries and contention tests. TTL deletion of an active reservation cannot restore stock. Use transactions on a replica set when a state transition spans balances, reservation records and orders. Validate quantity and bounds at the service boundary because MongoDB update operators such as `$inc` bypass Mongoose document validation.

## Fixture mapping and development seed strategy

Keep established Phase 09 demonstration product IDs and Phase 10 slugs/deep-link variant IDs when importing approved demonstration fixtures. Map fixture IDs to `publicId` and keep redirects for any changed public slug. Map taxonomy keys to references and retain only source variants (including a standard variant for an actual optionless item). Map integer fixture prices to `pricePaise` for local demos only. Map visual swatch labels to an approved finish vocabulary. Require verified composition or leave material, plating and stone descriptors unset. Review names, descriptions and media rights before any publication. Fixture stock flags never become sellable quantities.

The seed strategy is manual. Start a disposable, loopback-only MongoDB with a new data directory and use an explicitly named isolated development or test namespace. A future seed command should require `NODE_ENV=development`, an explicit seed-only URI and an opt-in flag. Reject shared hosts, auth, URI options, default databases and production execution before connecting. Create indexes explicitly on the isolated database. Insert root categories, child categories, collections, products, variants and stock in dependency order, with deterministic demonstration identifiers and insert-only upserts by stable keys. Preserve existing rows and fail if a key belongs to non-demo data. Use draft records, visibly fictional descriptions, and zero stock unless a test scenario needs a synthetic count. Never wipe collections, seed an admin user, or run seeding during app boot. Phase 14 ships this plan and isolated test fixtures.
