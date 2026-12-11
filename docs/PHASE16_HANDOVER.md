# AYRA Phase 16 handover

**Status: READY_FOR_REVIEW**  
**Verification date: 11 December 2026 (India time).**

Phase 16 implements backend product and taxonomy reads, literal catalogue search, exact filtered pagination and facets, administrator lifecycle management, and transactional inventory adjustments. The read-only cart validation service gives Phase 17 a server-owned membership, price and availability check. Phase 15 authentication and existing storefront and admin code remain unchanged.

- [Implementation plan and baseline audit](PHASE16_IMPLEMENTATION_PLAN.md)
- [Implemented API contract for Claude and Antigravity](PHASE16_API_CONTRACT.md)
- [Catalogue architecture, publication and migration](CATALOGUE_API_ARCHITECTURE.md)
- [Inventory adjustments and commerce validation](INVENTORY_API_ARCHITECTURE.md)
- [Development fixture mapping and import safety](CATALOGUE_SEED_GUIDE.md)

## Verification

- Backend Prettier and ESLint passed.
- Vitest backend regression **115 passed, 0 failed, 0 skipped**, including the existing 100 Phase 15 regression cases.
- Disposable MongoDB 8.2.6 replica-set suite **42 passed, 0 failed, 0 skipped**, including the previous 27 live cases. Covered authorization, visibility, taxonomy and option integrity, concurrent and idempotent stock changes, cart validation and pagination. The suites have disjoint selectors for **157 distinct passing tests**.
- Startup and SIGTERM verified with and without the isolated database. Health stayed 200, readiness tracked database connectivity, and an initialized catalogue served public reads. Production-mode startup on disposable MongoDB still rejects missing Phase 15 auth indexes. The catalogue write gate requires a replica set and the explicit catalogue migration.
- npm audit reported **0 vulnerabilities** and no dependency or lockfile changes. No shared database or external search or media service was used.
- The change set is confined to `backend/`. No frontend code, configuration, lockfile, media, creative-staging or shared tracker was edited.

## Local measurements

The isolated dataset contained 25 product records and 27 variants. Median database round trips were 16.64 ms for an unfiltered listing with facets, 16.26 ms for scoped and finish-filtered listing, and 24.66 ms for accent-folded search. Slug lookup examined 1 index key and 1 document. The scoped aggregation explain reported indexed joins using `_id_`, `parentId_1_slug_1`, `productId_1_status_1_publicId_1`, `variantId_1`.

Measurements were five queries per shape, taken in Vitest against a synthetic, disposable loopback dataset. These timings describe the local aggregation only. They do not project production scale or end-user latency. The early scope stage reduces variant and inventory joins for nonmatching products. Review facets and literal search costs with representative imported data before launch.

## Integration handoff and remaining decisions

- **Claude.** Wire public listing cards and PDP DTOs in the authorized integration phase. Preserve public slugs and opaque product and variant IDs. Use `meta.totalItems` and `hasNextPage`, adapt variant media to the gallery, and retire the fixture-prefix membership assumption. INR paise and backend availability become authoritative inputs. Guest checkout and matching-variant merge preparation remain in scope for Phase 17, with product-level wishlist deduplication.
- **Antigravity.** Use the admin routes, exact mutation Origin and existing MFA session. Keep draft, active and archived distinct. Reuse the adjustment key only when retrying the same submitted delta and reason. Handle validation and 409 conflicts before updating local state.
- **Owner and operations.** Supply approved catalogue records and image origins, verified material and photo data, actual variant prices and opening inventory. Approve editorial arrival and bestseller selections, stock-adjustment retention and audit policy, assortment scale and any launch catalogue limits. Complete the Phase 15 email-delivery work before customer auth launch. Catalogue writes require reviewed indexes and replica-set preparation.

## Post-Phase 17 stabilization

Admin product create and PATCH now treat explicit `bestsellerRank: null` as unassigned and persist it by omitting or unsetting the stored field. Omitting the field on PATCH keeps an assigned rank. Admin detail and writes return null for an unassigned rank. Assigned ranks start at 1. Invalid values return structured 400 validation errors. Ranked products sort first, followed by unranked products in stable public-ID order. The curated view includes only positive ranks and accepts legacy null records as unranked. The public response shape is unchanged. No data migration is required.

The integrated stabilization reran **136 regression tests** and **62 live MongoDB tests**, with **0 failed and 0 skipped**. The suites are disjoint and total **198 distinct passes**. See the [updated catalogue API contract](PHASE16_API_CONTRACT.md).
