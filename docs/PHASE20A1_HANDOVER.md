# Phase 20A.1 handover: targeted backend performance stabilization

**Status: READY_FOR_REVIEW.** This is not approved. Commercial activation and deployment are out of scope.

Phase 20A.1 measured the Phase 20A large-catalogue failures, fixed the measured causes without new infrastructure, index changes or contract changes, and re-verified the backend. Full method, tables and plans are in the [performance audit, Phase 20A.1 section](./BACKEND_PERFORMANCE_AUDIT.md#phase-20a1-targeted-stabilization-2026-12-11). Raw data is in [PHASE20A1_BENCHMARK_RESULTS.json](./PHASE20A1_BENCHMARK_RESULTS.json).

## Root causes (measured)

1. **Catalogue listing and search joined the entire public catalogue per request.** The joins were five classic per-document `$lookup` sub-pipelines. At 20,000 products they took ≈2.1–2.2 s of a ≈2.4 s request. Under host contention the tail crossed the 3.5 s deadline, which produced the Phase 20A 503s on the filtered browse and scoped search. Contributing causes:
   - Scope filters were applied after the joins.
   - Ruled out by measurement: collection scans, sort spills, facet math and connection contention.
2. **The admin stock list joined every variant** through classic lookups before paginating: ≈1.65 s at 60,000 variants. It was the source of every deadline expiry in the saturation runs.
3. **Pool wait-queue timeouts returned HTTP 500 instead of 503.** This was a Phase 20A defect: the driver's error name is `MongoWaitQueueTimeoutError`, and the handler matched a different name.
4. **Hot-row stock adjustments** (benchmark property): concurrent audited adjustments to one inventory row serialize through `WriteConflict` retries. Correctness and idempotency hold.

## Implemented

| Change                                                                                                                                                                                                                                                               | File                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Pipeline-less variant and stock `$lookup`s placed first, so they run in MongoDB's slot-based engine. Active filtering, `publicId` ordering, the 48-variant limit and stock normalization run as array expressions.                                                   | `src/services/catalogue/discovery.js`                                                                |
| Active taxonomy resolved inline from two bounded reads (≤ 500 each), with automatic fallback to the previous lookups. Scope slugs are pushed down to indexed product IDs while the joined-slug match is kept. The taxonomy read shares the unchanged 3.5 s deadline. | `src/services/catalogue/discovery.js`                                                                |
| Admin stock list moved to the same slot-based joins. Orphaned variants stay excluded from rows and totals.                                                                                                                                                           | `src/services/catalogue/inventory.js`                                                                |
| Pool wait-queue timeout mapped to the sanitized 503 envelope.                                                                                                                                                                                                        | `src/middlewares/errorHandler.js`                                                                    |
| Server-in-child-process scalability benchmark with mongod CPU, `currentOp`, driver failure codes, memory and deadline-aware explain. The shared deterministic fixture was extracted.                                                                                 | `scripts/phase20a1-benchmark.mjs`, `scripts/catalogue-fixture.mjs`, `scripts/phase20a-benchmark.mjs` |

Not changed:

- Index definitions.
- Query deadlines.
- Exact totals and cross-filter facet semantics.
- Search scoring.
- Sort orders and tie-breaks.
- Bestseller ranking.
- Publication, variant and stock visibility rules.
- Integer paise.
- Authorization.
- Transactions and idempotency.
- Commercial fail-closed paths.

No cache, Redis, Atlas Search or Elasticsearch was introduced.

## Before → after (measured on a shared, contended host)

| Workload                                          | Phase 20A                                                                      | Phase 20A.1                                 |
| ------------------------------------------------- | ------------------------------------------------------------------------------ | ------------------------------------------- |
| 20k filtered browse, service call                 | 5 of 5 hit the 3.5 s deadline (uncapped DB 13.1 s under load; 2.1–3.3 s quiet) | 371 ms median, 0 deadline failures          |
| 20k scoped search, service call                   | 3,457 ms, 4 of 5 deadline failures                                             | 54 ms, 0 failures                           |
| 20k mixed, 1 / 10 / 25 clients                    | 25% / 29% / 23% errors                                                         | 0% / 0% / 0%                                |
| 20k mixed, 50 clients                             | 48.8% errors (66 × 503, 129 × 500), 11.6 req/s                                 | 7.5% errors (20 × 503, 0 × 500), 17.4 req/s |
| 10k mixed, 50 clients (re-run)                    | p95 13.3 s, 12.9 req/s, 4.5% errors                                            | p95 3.0 s, 46.2 req/s, 0%                   |
| 1k mixed, 50 clients (the 20A reference workload) | p95 1,195 ms, 121 req/s                                                        | p95 348 ms, 410 req/s, 0 errors             |
| Admin stock list, 60k variants                    | ≈1,650 ms                                                                      | ≈620 ms                                     |
| HTTP 500s across the whole curve                  | up to 148 per workload                                                         | **0**                                       |

Remaining errors at 20k and 50 clients:

- 503 deadline responses, mostly from the admin stock list.
- 10 client-side 15 s timeouts on the single-row adjustment.

Timed-out operations did not linger: there were zero active aggregations in `currentOp` after every workload.

**Measurement caveat:** other agents' workloads shared the host (load average 7–15). Repeated runs varied up to ~3×, so the 10,000-product rows come from a quieter re-run. These numbers are lab results, not production SLAs.

## Memory

The Phase 20A "239 → 269 MiB" figure included the in-process load generator. Measured with the server isolated:

- RSS grows with in-flight concurrency: 132–224 MiB at 1 client and 244–272 MiB at 50 clients.
- A 4-round sustained 50-client run on the candidate stayed at 265–275 MiB.
- RSS fell to 74 MiB after 15 s idle.
- Heap used was 33 MiB after a forced GC.

There was no unbounded growth, and no cache was added. Mongod resident memory scales with the dataset, up to ~1.5 GiB at 20,000 products.

## Correctness evidence

[`catalogueEquivalence.live.test.js`](../src/tests/live/catalogueEquivalence.live.test.js) has 7 tests comparing the new code with frozen Phase 20A oracles ([discovery](../src/tests/live/reference/phase20aDiscovery.js), [stock list](../src/tests/live/reference/phase20aInventory.js)) using `toStrictEqual`. It covers:

- 3 randomized seeded catalogues × 140 queries (listings, facets, exact totals, ordering, pages) plus every product detail.
- The > 500-taxonomy fallback, and the inline path against the lookup path.
- Over-limit legacy variants.
- Scope push-down with the slot-based engine.
- The admin stock list across statuses, pages and orphaned variants.

Seeded mutations were caught: draft-as-active, reversed variant order, and a nested-projection defect in the first stock-list rewrite. A new unit test constructs the driver's real `WaitQueueTimeoutError` and fails without the handler fix.

## Verification (final shared tree, 2026-12-11)

| Suite                                                             |  Passed | Failed | Skipped |
| ----------------------------------------------------------------- | ------: | -----: | ------: |
| Backend regression (`npm test`, 11 files)                         |     149 |      0 |       0 |
| Disposable MongoDB 8.2.6 replica-set (`npm run test:db`, 7 files) |      78 |      0 |       0 |
| **Distinct total**                                                | **227** |  **0** |   **0** |

The 227 versus the 215 baseline: +1 regression test (wait-queue mapping), +7 live tests (equivalence), and +4 live tests for commerce display metadata added in parallel by another agent ([its handover](./COMMERCE_DISPLAY_METADATA_HANDOVER.md)). The live suite covers:

- Authentication and authorization.
- Inventory concurrency and idempotency.
- Transactions.
- Production-mode commercial placement refusal (fail-closed).
- Storage readiness and index preparation.

Also passed:

- ESLint and `prettier --check`.
- `npm audit`: 0 vulnerabilities.
- `prepare-storage --apply` on a fresh disposable DB.
- Startup and HTTP probes: `/health` 200, `/ready` 200, `/ready/writes` 200 with authentication, catalogue and commerce storage up, and empty-catalogue listing and search 200.
- SIGTERM shutdown: "Shutting down" → "MongoDB connection closed" → "Shutdown complete", exit 0.

An independent replay by the parallel agent is recorded in [PHASE20A1_VERIFICATION.md](./PHASE20A1_VERIFICATION.md). It is consistent: 20k browse ≈2.5 s → 0.41 s, scoped search ≈1.0 s → 54 ms.

## API compatibility (for the frontend agents)

- Endpoints, request schemas, response bodies and status codes are unchanged. The equivalence suite shows byte-identical catalogue, product and admin stock DTOs.
- **One status-code correction:** when the MongoDB connection pool is exhausted, requests now return **503 `SERVICE_UNAVAILABLE`** (the documented Phase 20A behavior) instead of 500 `INTERNAL_ERROR`. Clients should treat it like any other 503: transient, retryable.
- The Phase 20A write-readiness probe (`GET /api/v1/ready/writes`) and the corrupt stored price/stock handling are unchanged.

## Security findings

The six open findings were reviewed individually in the [security audit](./BACKEND_SECURITY_AUDIT.md#phase-20a1-review-of-the-six-remaining-findings). None was downgraded.

| Finding                    | Severity      | Disposition                              |
| -------------------------- | ------------- | ---------------------------------------- |
| S8, discovery capacity     | Medium        | Partially remediated, still Medium       |
| S6, shared rate limits     | Medium        | Deferred: infrastructure                 |
| S10, deployment validation | Low           | Deferred: infrastructure                 |
| S7, email provider         | Medium        | Deferred: business decision and provider |
| S11, commercial activation | Informational | Deferred: business decision              |
| S9                         | Low           | Accepted limitation                      |

The S4 "503 on driver unavailability" claim was found incomplete and is now completed. The query-plan review is in [DATABASE_INDEX_REVIEW.md](./DATABASE_INDEX_REVIEW.md#phase-20a1-query-plan-review).

## Remaining limitations and owner decisions

- **Broad catalogue queries are still O(public catalogue)** to keep exact totals and cross-filter facets. Above ~20,000 products, or for high concurrent broad-listing traffic, one of these is required, and each needs approval:
  - Materialized per-product discovery summaries maintained on write: a migration plus an invalidation design.
  - Shared ingress rate limiting (S6).
  - A paid search and facet engine.
- **The admin stock list processes every variant per request.** Making it O(page) requires an owner decision on how orphaned variants should count.
- **Capacity must be re-measured on deployment-shaped infrastructure** with production filter distributions. Lab estimates are in the performance audit.
- Commercial placement, real payments, COD, shipping, cancellations and refunds remain **blocked** and untouched.

## Modified files (Phase 20A.1)

- Implementation:
  - `src/services/catalogue/discovery.js`
  - `src/services/catalogue/inventory.js`
  - `src/middlewares/errorHandler.js`
- Tests:
  - `src/tests/app.api.test.js`
  - `src/tests/live/catalogueEquivalence.live.test.js` (new)
  - `src/tests/live/reference/phase20aDiscovery.js` (new)
  - `src/tests/live/reference/phase20aInventory.js` (new)
- Tools:
  - `scripts/phase20a1-benchmark.mjs` (new)
  - `scripts/catalogue-fixture.mjs` (new)
  - `scripts/phase20a-benchmark.mjs`
- Docs:
  - `docs/PHASE20A1_HANDOVER.md` (new)
  - `docs/PHASE20A1_BENCHMARK_RESULTS.json` (new)
  - `docs/BACKEND_PERFORMANCE_AUDIT.md`
  - `docs/BACKEND_SECURITY_AUDIT.md`
  - `docs/DATABASE_INDEX_REVIEW.md`
  - `docs/PHASE20A_HANDOVER.md`

Files changed in parallel by another agent for the commerce display metadata contract are listed in [its handover](./COMMERCE_DISPLAY_METADATA_HANDOVER.md). They are not part of this change set.

Nothing was committed, pushed, merged or deployed. All benchmark and test databases were disposable on an isolated loopback replica set (port 27471) and were dropped.
