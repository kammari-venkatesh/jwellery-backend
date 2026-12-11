# Phase 20A handover

**READY_FOR_REVIEW** for this backend change set. Production import or release requires the owner decisions and operating controls listed below.

> **Phase 20A.1 follow-up (2026-12-11):** the 20,000-product timeouts, the pool-saturation HTTP 500s and the slow admin stock list have been addressed. See [Phase 20A.1 handover](./PHASE20A1_HANDOVER.md). Two statements below are superseded by measurement. The 269 MiB peak RSS included the in-process load generator. "Known driver unavailability produces sanitized 503" did not hold for pool wait-queue timeouts until 20A.1.

## Implemented

- Redacted raw request URLs from Pino access and child logs. Matched route patterns preserve correlation. Malformed Express parameter encoding maps to structured 400. Common MongoDB network, checkout and execution timeouts map to sanitized 503. HTTP and DB wait bounds protect stalled work.
- Added a no-store `GET /api/v1/ready/writes` with authentication, catalogue and commerce storage indicators. Existing liveness and DB readiness responses retain their fields and status semantics. Schema-dependent mutations recheck index readiness with a 15-second cap on reuse and a disconnect generation boundary.
- Hardened authoritative checkout against corrupt stored prices, currencies and stock. Shared URL validation for catalogue and model media references. Existing valid integer paise, stable opaque identifiers, role/cookie behavior, pagination, facet counts, and rank methods remain compatible.
- Batched the stock lookup and shared invariant variant filtering across the catalogue facets. Preserved storefront and admin DTO semantics. Changed no index definition. Added an explicitly invoked, non-dropping preparation script for the existing schema and a reproducible comparison benchmark.

## Verification

| Suite                                            | Passed | Failed | Skipped | Files |
| ------------------------------------------------ | -----: | -----: | ------: | ----: |
| Backend regression (unit, mocked and HTTP tests) |    148 |      0 |       0 |    11 |
| Disposable MongoDB 8.2.6 replica-set tests       |     67 |      0 |       0 |     6 |
| Distinct total                                   |    215 |      0 |       0 |    17 |

The suites use disjoint selectors and have no skip reasons. Twelve regression cases and five live cases extend the prior 198-pass baseline. Previous authorization, TOTP/session, CSRF, injection and mass assignment, pagination, transaction rollback, inventory concurrency, sandbox isolation and idempotency tests passed. New checks cover log/error redaction, framework path decoding, origin/forwarded address handling, media, limits, write capability expiration and auth gating, corrupted data, and index preparation/repair. Thirty HTTP response comparisons against the baseline matched, excluding request IDs. These comparisons and process smoke checks are separate from the 215 suite tests.

ESLint, full formatting check and npm audit passed with 0 advisory vulnerabilities. Local process checks covered invalid configuration, unavailable MongoDB, unprepared storage, missing auth indexes, ready storage, SIGTERM, DB loss and successful cold-copy recovery. The original and restored synthetic data directories were isolated and cleaned. No production connection was used.

Security disposition across 11 findings was 0 Critical, 0 High, 7 Medium, 3 Low and 1 Informational. Five were fixed (4 Medium and 1 Low). Six remain (3 Medium, 2 Low and 1 Informational), including explicitly accepted operational limits and owner/infrastructure blockers. Evidence and disposition are in the [security audit](./BACKEND_SECURITY_AUDIT.md).

## Performance and readiness limits

At 1,000 products and 50 clients, mixed p95 was 2,648.18 → 1,924.81 ms, throughput 50.36 → 82.11 requests/s, and peak process RSS 239 → 269 MiB. At 5,000 products the filtered list explain took 1,057 → 806 ms with the same documents examined. A 20,000-product test reached query timeouts with four candidate requests returning 503, versus one baseline request returning 500. Large discovery capacity remains a release validation item. See the [performance methodology and results](./BACKEND_PERFORMANCE_AUDIT.md).

Commercial quote/placement, real payment, COD, shipping, fulfilment, cancellation and refund policies remain unavailable. Phase 20A supplies no provider and activates no policy. Transactional email and deployment controls still require the owner and infrastructure decisions documented in the [commercial blockers](./COMMERCIAL_RELEASE_BLOCKERS.md) and [production checklist](./PRODUCTION_CONFIGURATION_CHECKLIST.md). Deployment, publishing and production data were outside this change set.

## Modified backend files

### Implementation and configuration

- [.env.example](../.env.example)
- [eslint.config.js](../eslint.config.js)
- [src/app.js](../src/app.js)
- [src/config/database.js](../src/config/database.js)
- [src/config/env.js](../src/config/env.js)
- [src/config/storageReadiness.js](../src/config/storageReadiness.js)
- [src/middlewares/errorHandler.js](../src/middlewares/errorHandler.js)
- [src/middlewares/requestLogger.js](../src/middlewares/requestLogger.js)
- [src/models/catalogueFields.js](../src/models/catalogueFields.js)
- [src/routes/v1/adminCatalogue.routes.js](../src/routes/v1/adminCatalogue.routes.js)
- [src/routes/v1/auth.routes.js](../src/routes/v1/auth.routes.js)
- [src/routes/v1/commerce.routes.js](../src/routes/v1/commerce.routes.js)
- [src/routes/v1/health.routes.js](../src/routes/v1/health.routes.js)
- [src/routes/v1/index.js](../src/routes/v1/index.js)
- [src/server.js](../src/server.js)
- [src/services/catalogue/cartValidation.js](../src/services/catalogue/cartValidation.js)
- [src/services/catalogue/discovery.js](../src/services/catalogue/discovery.js)
- [src/services/catalogue/shared.js](../src/services/catalogue/shared.js)
- [src/services/catalogue/writeStorage.js](../src/services/catalogue/writeStorage.js)
- [src/utils/mediaUrl.js](../src/utils/mediaUrl.js)

### Tests and tools

- [scripts/phase20a-benchmark.mjs](../scripts/phase20a-benchmark.mjs)
- [scripts/prepare-storage.mjs](../scripts/prepare-storage.mjs)
- [src/tests/app.api.test.js](../src/tests/app.api.test.js)
- [src/tests/catalogueApi.test.js](../src/tests/catalogueApi.test.js)
- [src/tests/env.test.js](../src/tests/env.test.js)
- [src/tests/live/catalogueApi.live.test.js](../src/tests/live/catalogueApi.live.test.js)
- [src/tests/live/storage.live.test.js](../src/tests/live/storage.live.test.js)
- [src/tests/storageReadiness.test.js](../src/tests/storageReadiness.test.js)

### Handover and evidence

- [docs/API_AUTHORIZATION_MATRIX.md](./API_AUTHORIZATION_MATRIX.md)
- [docs/BACKEND_OPERATIONS_RUNBOOK.md](./BACKEND_OPERATIONS_RUNBOOK.md)
- [docs/BACKEND_PERFORMANCE_AUDIT.md](./BACKEND_PERFORMANCE_AUDIT.md)
- [docs/BACKEND_SECURITY_AUDIT.md](./BACKEND_SECURITY_AUDIT.md)
- [docs/COMMERCIAL_RELEASE_BLOCKERS.md](./COMMERCIAL_RELEASE_BLOCKERS.md)
- [docs/DATABASE_INDEX_REVIEW.md](./DATABASE_INDEX_REVIEW.md)
- [docs/PHASE20A_BENCHMARK_RESULTS.json](./PHASE20A_BENCHMARK_RESULTS.json)
- [docs/PHASE20A_HANDOVER.md](./PHASE20A_HANDOVER.md)
- [docs/PHASE20A_IMPLEMENTATION_PLAN.md](./PHASE20A_IMPLEMENTATION_PLAN.md)
- [docs/PRODUCTION_CONFIGURATION_CHECKLIST.md](./PRODUCTION_CONFIGURATION_CHECKLIST.md)
