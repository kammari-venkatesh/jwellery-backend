# Customer commerce display metadata handover

Phase 20B can consume the [additive Phase 17 contract](./PHASE17_API_CONTRACT.md#additive-display-metadata-for-phase-20b) from this workspace. The enhanced entries are `data.cart.lines[]`, `data.wishlist.items[]`, `data.validation.lines[]` and `data.quote.lines[]`. Existing entry-level `productId` and `variantId` identify products and variants. `display` contains `name`, nullable `slug` and nullable `image`. Bag and checkout lines also have a nullable `variantDescription`. Existing statuses remain the availability authority.

Display values come from the existing batched product, variant and inventory reads. Owner-only account reads can retain the current catalogue name for an unavailable product with a publication timestamp. Hidden links, images and variant descriptions remain unavailable. Draft, demonstration or missing products and hidden products without a recoverable label have a null display. Checkout exposes only display data for a currently public product and its matching active variant. A URL is returned only for an approved HTTPS primary image. Legacy wishlist `product` keeps its prior shape and null semantics.

Cart and wishlist mutations and replay receipts retain their original payloads. For immediate UI updates, keep metadata for unchanged IDs or refresh the relevant GET. No schema/data migration or public product-by-ID endpoint is needed. Live prices and quantities retain their existing meanings. Historical order snapshots, ownership, quote/payment restrictions and commercial fail-closed behaviour are unchanged.

## Performance

MongoDB operation counts include request authentication where applicable and remained fixed across 1 and 50 bag lines, 1 and 200 wishlist items, and 1 and 50 checkout lines. A populated bag read uses seven operations and a wishlist read uses four. Guest checkout validation and incomplete quote use four each. Sign-in and fixture setup are excluded. The wishlist keeps its existing single catalogue aggregation. There are no new per-item database calls. The measured resource cost is extra projected data, serialization work and payload bytes. The synthetic wire responses added 210 bytes for one bag or checkout line and 10,580 bytes for 50 lines. Wishlist responses added 181 bytes for one saved product and 36,780 bytes at 200. These values are uncompressed and depend on the display strings and images. Latency and compressed size were outside this measurement.

## Verification

The final shared backend checkout passed **149 regression + 78 live replica-set tests = 227 distinct tests**, with zero failures or skips. This includes the concurrent Phase 20A.1 pool timeout and admin inventory regression coverage. ESLint, formatting, startup, read/write readiness, cold restore and cleanup passed. Four new live replica-set cases verify real sign-in on a second cookie session, pre-existing ID-only records, multi-variant labels, wishlist deduplication, owner isolation, disabled/archived/draft/missing records, media allowlisting, current checkout paise, blocked placement and bounded MongoDB operations. The existing order snapshot and merge replay tests also pass. A separate comparison loaded the Phase 19C frontend adapter and confirmed that its normalized cart, wishlist and quote values are identical with and without the additive fields.

## Files

- `src/routes/v1/commerce.routes.js`
- `src/services/catalogue/cartValidation.js`
- `src/services/catalogue/display.js`
- `src/services/commerce/customer.js`
- `src/services/commerce/orders.js`
- `src/tests/live/commerce.live.test.js`
- `docs/PHASE17_API_CONTRACT.md`
- `docs/COMMERCE_DISPLAY_METADATA_HANDOVER.md`

The earlier catalogue verification is recorded in [Phase 20A.1 verification](./PHASE20A1_VERIFICATION.md).
