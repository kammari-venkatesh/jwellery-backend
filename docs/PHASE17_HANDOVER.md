# AYRA Phase 17 handover

**Verified subdivisions: READY_FOR_REVIEW**  
**Commercial payment, shipping, placement, cancellation and refunds: BLOCKED**  
**Verification date: 11 December 2026 (India time).**

Customer bag, wishlist, guest merge, saved addresses, checkout validation and non-payable quotes are ready for review. The transactional order, reservation, payment and fulfilment foundations are ready for sandbox review. Commercial order placement remains disabled until the outstanding policies and integrations are approved.

- [Contract for Claude and Antigravity](PHASE17_API_CONTRACT.md)
- [Implementation plan](PHASE17_IMPLEMENTATION_PLAN.md)
- [Commerce and migration](COMMERCE_ARCHITECTURE.md)
- [Orders and guest access](ORDER_ARCHITECTURE.md)
- [Inventory reservations](INVENTORY_RESERVATION_ARCHITECTURE.md)
- [Payment and reconciliation](PAYMENT_ARCHITECTURE.md)
- [Shipping and fulfilment](SHIPPING_FULFILMENT_ARCHITECTURE.md)

## Verification

- Backend formatting and lint passed.
- Backend regression **131 passed, 0 failed, 0 skipped** across 10 files, including the existing 115 Phase 16 regression checks.
- Isolated MongoDB 8.2.6 replica-set integration **59 passed, 0 failed, 0 skipped** across 5 files, including the previous 42 live cases.
- The test selectors are disjoint. **190 distinct passes**. Live tests verified concurrent customer merges and order retries, oversell prevention, atomic rollback, single release and commit, quote expiry, webhook authentication and replay, late payment reconciliation, role and guest access and lifecycle guards. Provider responses were synthetic.
- Backend startup, probes and SIGTERM verified with and without disposable MongoDB. Startup recognized prepared commerce storage, and commercial order placement still returned 503. No production database, gateway, shipping adapter or email service was contacted.
- npm audit reported **0 vulnerabilities**. No dependencies or lockfile changed.
- Changes were confined to `backend/`. Phase 15 and Phase 16 public contracts remain compatible. No frontend code, shared tracker, frozen media or creative staging changed.

## Integrator handoff

Claude can adopt the customer commerce routes without conflating the account lists with device guest storage. Submit explicit merge requests with a key for each confirmed signed-in customer, show per-item outcomes and respect revisions. Use current INR paise from the server, preserve opaque IDs, and show a non-payable state while charges are unknown. A guest can validate checkout without signing in. Guest order access remains capability-based and is not linked by email.

Antigravity can use administrator order filters, safe summaries and order-scoped detail. The mutation routes represent sandbox state transitions. They are not an arbitrary status-update API. Real shipment or refund confirmation UI depends on approved provider workflows.

## Owner decisions and release prerequisites

Approve the payment provider, COD policy, carrier and serviceability, shipping charges, tax and invoicing, reservation duration and expiry worker operations, cancellation/refund eligibility, permanent audit/retention, guest capability expiry or recovery and verified account linking. Provision explicit indexes and replica-set storage. Phase 15 production email delivery remains a separate open dependency for normal customer onboarding. Complete provider integration and independent reconciliation/security testing before any commercial activation.

To repeat verification, run `npm test`, `npm run lint`, `npm run format:check` and `npm audit` from `backend/`. For `npm run test:db`, start a disposable single-member replica set with a fresh data directory and a loopback-only listener. Initiate it with its loopback member, wait for primary and set an explicit URI such as `MONGODB_TEST_URI=mongodb://127.0.0.1:29217/ayra_test`. The tests create unique namespaces within that isolated instance. Shut it down afterward. Never point the live suite at shared or production storage.

## Post-Phase 17 stabilization

The [integration contract](PHASE17_API_CONTRACT.md) now identifies the actual customer and administrator routes, per-line merge acknowledgement handling and request projections, saved-address availability, the meaning of the authoritative merchandise subtotal, and the UI treatment of non-payable quotes. Admin order list and detail are scoped reads on prepared storage. Mutation capabilities for order placement, payments, fulfilment, expiry processing, cancellation and refund requests remain sandbox-only or commercially blocked. Free-text or customer-PII order search, provider-backed fulfilment and actual refund execution remain pending.

Full rerun: **136 regression tests and 62 isolated MongoDB replica-set tests**, with **0 failures, 0 skips, and no overlap** (**198 distinct passes**). On prepared storage in production mode, the updated integration test confirmed blocked placement, payment initiation and webhooks, fulfilment, cancellation, refund requests and reconciliation. The test checked that those requests left orders, quotes, payment events and stock unchanged. No provider or rate policy was added.
