# AYRA customer commerce architecture

Phase 17 uses the existing Phase 15 customer session and Phase 16 catalogue validator. Phase 19A currently keeps the guest bag and wishlist on device. This backend implements an explicit sign-in handoff. See the [API contract](PHASE17_API_CONTRACT.md).

## Customer state

`CustomerCommerce` has one unique owner reference, a revision, variant-keyed bag lines, product-level wishlist entries and saved addresses. All queries scope to the authenticated internal customer ID. The API never accepts an owner ID. Bounded arrays let MongoDB transact a revision, one collection mutation and its receipt together without requiring separate collections for each list. The bag limits are 10 units per line and 50 lines. The wishlist limit is 200. These are compatibility and resource constraints, independent of stock and commercial volume policy. Saved addresses use a technical limit of 20.

Bag records hold public product ID, public variant ID and quantity. No display prices or inventory are stored there. Reads resolve current price and availability using the Phase 16 validator. Adds and increases check the full proposed line against real variant membership and available stock. Reductions and removals can repair a stale bag. A removal, wishlist set-delete or clear with no change preserves the revision. Changed state increments the shared revision. Purchase placement leaves the account bag intact so the storefront can acknowledge the order before changing local or account state.

Wishlists store one row per public product ID. A published sold-out product can remain saved. Archived, removed or unavailable products are reported without exposing unpublished merchandising information. Address data includes the on-screen delivery fields, normalized Indian mobile, country and six-digit PIN as strings. A saved address belongs to the account. The first address becomes default and removal transfers the default to the first remaining entry. A guest supplies a delivery snapshot directly at checkout without a stored address or a session.

## Merge protocol

The client reads `ayra:bag:v2` and `ayra:wishlist:v2` after confirmed sign-in and sends explicit requests. Omit client options, timestamps, stock and prices. The backend canonicalizes identifiers, combines duplicates within a guest variant group and rejects conflicting product IDs. It retains existing account lines. New variants are considered in stable public-ID order with stock and capacity checks, with no inventory hold. On the wishlist, a set union preserves existing entries and adds eligible new IDs in stable order. Already-saved products are acknowledged separately.

The response includes an updated state snapshot, a shared revision, and per-entry acknowledgements. A single transaction commits accepted changes and the durable `CommerceReceipt`. Invalid entries are reported individually and do not undo valid entries. Database failures roll back all changes and their receipt. A repeat with the same canonical request and account/operation/key returns the original acknowledgement. A different payload is a conflict. An identical key in another account is independent. Receipt TTL gives a minimum seven-day replay horizon. The client should submit a new key only for a new attempt and inspect current state before retrying beyond that horizon. If the returned revision predates local data, refetch instead of replacing newer state. Remove only acknowledged units or saves whose guest snapshot is still current and only for the same account. Unapplied entries remain for review.

## Deployment and privacy

Commerce reads and writes use no-store responses. Mutations require the configured storefront Origin. Admin operations use the configured admin origin and the existing administrator session. Checkout validation can run with catalogue storage before the commerce write migration. Review indexes and data retention before launch. The application does not create indexes automatically.

Apply the approved migration using `commerceModels` from `src/services/commerce/storage.js` and the declared `Model.createIndexes()` operations, after reviewing uniqueness and production impact. Use the Phase 16 catalogue indexes and coordination row, and a MongoDB replica set. The `checkCommerceStorage()` startup probe verifies the expected index definitions and a replica set. Missing prerequisites disable commerce storage routes without changing the health and readiness meanings or prior API contracts. Never connect the integration suite to shared or production data.
