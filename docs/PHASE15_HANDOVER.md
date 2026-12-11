# Phase 15 handover

**Status: READY_FOR_REVIEW**  
**Verification date: 11 December 2026 (India time).**

Phase 15 adds customer and administrator authentication using revocable MongoDB-backed sessions, customer registration, login and logout, session restoration, self-profile reads and edits, email verification and password recovery. Administrator access requires the administrator origin, a password and enrolled TOTP. The role guard and ownership middleware are reusable. The backend uses the completed frontend handover's versioned login, session and profile paths. Customer and administrator absolute session lifetimes are independently configurable with existing defaults of 24 and 4 hours respectively. Deployment and integration still require review.

- [Implementation plan](PHASE15_IMPLEMENTATION_PLAN.md)
- [Authentication architecture and index requirements](AUTHENTICATION_ARCHITECTURE.md)
- [API contract, frontend differences and deferred addresses and guest merge](AUTHENTICATION_API_CONTRACT.md)
- [Security review and test instructions](AUTHENTICATION_SECURITY_REVIEW.md)

## Verification

- Backend formatting and lint passed.
- Backend regression **100 passed, 0 failed, 0 skipped**, including all 91 Phase 14 regression tests.
- Live MongoDB integration **27 passed, 0 failed, 0 skipped**, including all 11 Phase 14 live cases. Used MongoDB 8.2.6 in a disposable loopback instance and separate test namespaces.
- That is **127 distinct passing tests**. Vitest excludes `src/tests/live/` from the regression command and only includes it in the live command.
- Startup with no database returned health 200, readiness 503 and authentication 503. Startup with a connected database lacking auth indexes returned health 200, readiness 200 and authentication 503 in test mode. Production-mode startup failed closed for missing indexes against the disposable MongoDB. With indexes present, health and readiness returned 200 and protected profile returned 401 without a session. Started backend processes exited 0 on SIGTERM.
- npm audit reported **0 vulnerabilities**. No package or lockfile changes. No shared database or real email account was used.
- All source and documentation changes were confined to `backend/`. The frontend, shared phase tracker, creative staging and frozen assets were untouched.

## Frontend contract reconciliation

- Email/password and the existing profile field names align with the backend. Email remains read-only in profile edits. Mobile is optional on the account and required by the current checkout contact form.
- The address draft uses the checkout's recipient and address field names, including Indian state display names, string PINs and `IN`. Guest checkout is the recommendation for owner review. No addresses or guest checkout endpoints were added.
- The guest merge draft documents the exact bag and product-level wishlist storage, deterministic ordering and retry behavior, and a proposed sum-and-cap policy. Backend product and variant identity is opaque with database membership checks. Frontend safeguards do not set server limits.
- [Phase 16 catalogue draft](API_CONTRACT_DRAFT.md#phase-16-pagination-contract) requires exact filtered totals and consistent paging for listing and search. Authoritative variant prices use integer INR `pricePaise`.

## Remaining decisions and release blockers

An approved email provider and the frontend verification and reset flows are required before new customers can verify their email and sign in. No customer verification or recovery mail is emitted by the running app. Review email verification policy, session lifetimes, administrator enrollment and emergency recovery, and deployment origins. Administrator enrollment requires an approved operator process. There are no provisioned production admins.

The backend uses a 15-code-point registration and reset minimum. The current storefront shows an eight-character hint and needs a coordinated change before integration. The default session design uses same-origin proxies, no refresh endpoint and exact origins for mutations. The current frontend remains in preview.

Apply reviewed indexes before production deployment, set deployment-level or shared rate limiting before adding replicas, and evaluate a breached-password check and operational monitoring. Deferred work includes verified contact changes, address persistence, guest cart and wishlist merge, and protected commerce APIs.
