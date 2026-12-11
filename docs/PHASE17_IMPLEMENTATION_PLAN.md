# AYRA Phase 17 implementation plan

Phase 16 baseline is 115 backend regression and 42 independent live MongoDB tests. The app already provides role checks, Origin validation, public catalogue identity, exact pagination and atomic stock balance updates. Phase 19A supplies the storefront account session and guest stores. Saved commerce, order and payment endpoints are new.

1. Publish the route and integration draft. Reuse the Phase 16 authoritative validator and the Phase 15 session and role policies.
2. Implement owned customer commerce and retry-safe merge receipts, then checkout validation and explicit incomplete quotes.
3. Implement replica-set order and stock reservations, owner-secured guest retrieval, and independent payment and fulfilment state transitions. Run payable flows only through an explicitly isolated test adapter and test policy.
4. Define deployment indexes, policy blockers, deterministic API examples and exact verification results. Leave frontend integration, real provider calls and shared phase tracker updates to their owners.

## Delivered design

The customer aggregate combines owned, bounded collections with a durable per-operation merge receipt and a shared revision. Checkout extracts authoritative catalogue snapshots explicitly. Placement, payment and inventory transitions use one replica-set transaction per operation. Guest capabilities are server-generated and only their digests are retained. Sandbox policy is authenticated as an internal test object tied to the connection that created it. The shipped server does not construct a test policy or provider.
