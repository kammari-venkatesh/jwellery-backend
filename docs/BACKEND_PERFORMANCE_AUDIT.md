# Backend performance audit

## Method

The same synthetic workload and indexes ran sequentially against the pre-20A backend snapshot and the candidate on a loopback one-member MongoDB 8.2.6 replica set. The host was an Apple M5 arm64 with 10 available CPU threads and 16 GiB RAM. Node.js was v24.21.0. Each worker used a fresh database, one MongoDB client with 10 pooled sockets, and isolated test identities. The app and database shared the host. Both paths used the same benchmark pool settings and prepared schema. Core route tests bypassed periodic readiness refresh overhead via the existing injected prepared-storage option.

The deterministic fixture used 12 roots and child categories, nine collections, mixed active/draft/archived and demonstration products, ranked/unranked products, three variants per product, and stock across sale, unavailable and missing-equivalent states. It included an authenticated customer bag/wishlist and synthetic order history. The main mix hit filtered catalogue, scoped search, product detail, admin products, admin inventory, customer bag, checkout validation and customer order history. Higher concurrency included distinct, audited stock adjustments on the same inventory row.

Cold is the first HTTP request after app start and fixture/index preparation, with filesystem and MongoDB caches potentially warm. Before warm samples, the 100 and 1,000 product runs exercised 15 API equivalence cases and the 100 through 5,000 runs executed Explain. The reported 20,000 path completed a single first request before six short browse/search samples per build. P99 is reported only for 100+ mixed samples. Latency uses nearest-rank percentiles and all times are milliseconds. For full per-route bytes, failures, CPU and memory data and query execution stages see [benchmark results](./PHASE20A_BENCHMARK_RESULTS.json).

## HTTP and host results

Values are baseline → candidate. Errors are requests with non-200 status or client timeouts. RSS is peak process memory in MiB, and CPU is summed app user+system milliseconds over each workload.

| Products | Clients | Requests per build |             p50 |               p95 |               p99 |     Requests/s | Errors | Peak RSS MiB |  App CPU ms |
| -------: | ------: | -----------------: | --------------: | ----------------: | ----------------: | -------------: | -----: | -----------: | ----------: |
|      100 |       1 |                 64 |      1.7 → 1.89 |      15.07 → 12.7 |                 — | 210.95 → 228.7 |  0 → 0 |    165 → 166 |   114 → 133 |
|     1000 |       1 |                 64 |     2.81 → 2.78 |    149.75 → 132.1 |                 — |  27.68 → 28.64 |  0 → 0 |    180 → 176 |   197 → 216 |
|     1000 |      10 |                 80 |    7.19 → 16.55 |   358.68 → 385.59 |                 — |  64.32 → 61.14 |  0 → 0 |    193 → 194 |   221 → 213 |
|     1000 |      25 |                200 | 119.69 → 105.66 |   766.53 → 709.55 | 1656.94 → 1232.55 |   69.5 → 83.52 |  0 → 0 |    198 → 199 |   707 → 715 |
|     1000 |      50 |                400 |  408.35 → 291.5 | 2648.18 → 1924.81 |  4895.67 → 3354.7 |  50.36 → 82.11 |  0 → 0 |    239 → 269 | 1705 → 1395 |
|     5000 |       1 |                 24 |     5.87 → 4.81 |  1011.26 → 708.41 |                 — |    3.95 → 5.58 |  0 → 0 |    170 → 170 |   164 → 115 |
|    20000 |       1 |                  6 | 921.6 → 3515.58 | 3505.63 → 3572.09 |                 — |    0.49 → 0.35 |  1 → 4 |    186 → 184 |    93 → 152 |

The first filtered list returned 200 at every size in this run. Product counts 100, 1,000, 5,000 and 20,000 had first-request latencies of 46 → 44, 156 → 250, 885 → 771, 3361 → 2172 ms, respectively. The 20,000-product warm sample reached the 3.5 s server-side query budget. Baseline had one HTTP 500 and candidate had four HTTP 503 responses. That sample captures a capacity limit and run-to-run variability rather than a supported 20,000-product target. Candidate translates known DB timeouts to 503. Several lighter/cold rows also varied or regressed. Production capacity and latency require a separate deployment-shaped benchmark.

At 1,000 products and 50 clients, p95 improved 27.3% and throughput went from 50.36 to 82.11 requests/s. Peak app RSS increased 239 → 269 MiB at this load. The pool reached all 10 sockets from concurrency 10 upward. At 50 clients the total observed checkout wait fell from 210.2 to 131.0 seconds across all overlapping checkouts, and wire commands per HTTP request moved from 9.10 to 8.92. There were zero pool checkout failures in the recorded run. Server explain and driver metrics are available. CPU measurements cover the Node process only. At 5,000 products the filtered browse median improved 1,011.26 → 708.41 ms, based on three observations per build.

## Query plans and behavior

- At 1,000 products, the filtered listing explain used 869 product documents and keys on both builds. It examined 2,240 variant documents and 2,240 inventory documents (4,480 in the previous combined step). The new plan retains the product/status/public ID join index and the unique variant-inventory index. The measured execution time moved 164 → 151 ms. At 5,000 it examined 4,343 starting products and 22,416 combined variant/inventory documents in both builds. Execution time moved 1,057 → 806 ms. Docs examined are unchanged. The batched lookup reduces per-variant join setup and reuses the invariant price/finish/availability filtering before the facet stage. The two facets which relax a variant filter still evaluate their own branch rules.
- The pipeline associates stock by the retained variant ID rather than result position, uses zero for absent stock, honors the sale flag, and preserves SKU/options, price summary, total variant count, ranked ordering, and public visibility. Thirty full HTTP response comparisons matched, excluding request IDs, across search, scoped/filtered listing, facets, stable ordering, rank, page counts and product detail. The live suite verifies visibility, no stock cases, joins, and ranked/unranked behavior.
- Search and browse still join and scan many candidates, especially for broad scopes and exact cross-filter counts. Existing admin product and taxonomy pages use bounded sorting with count aggregation. Inventory reads use stable variant identity and indexed reads. Customer bag/wishlist/address reads use the owner unique key. Bag display batches related catalogue and stock reads. Checkout performs bounded product/variant/stock and taxonomy batches with integer pricing. Order lists match owner/status before sorting. The controlled mix exercises representatives, and the database review records index coverage.
- No response caching was added. Taxonomy metadata is a possible low-risk future cache after defining publish/archive invalidation across instances. Search and catalogue payloads include prices and inventory signals. Session, private order, address, admin output, authoritative price and inventory, reservation and payment results require freshness or owner isolation. The operational write probe cache has three bounded checks per process and is independent of application response data.
- Further work depends on production-shaped scope/filter distributions and latency objectives. If large broad queries are required, measure a separately reviewed indexed search design, selective scope optimization, and/or deliberate data materialization with equivalence coverage. Keep the exact pagination totals and facet rules through any migration.

## Phase 20A.1 targeted stabilization (2026-12-11)

### Method changes

[`scripts/phase20a1-benchmark.mjs`](../scripts/phase20a1-benchmark.mjs) runs each build's API in a **separate child process**. Server memory therefore excludes the HTTP load generator. In the Phase 20A harness the 50 concurrent `fetch` clients shared the app process, and that RSS was reported as backend memory. The deterministic fixture is the same one Phase 20A used, now in [`scripts/catalogue-fixture.mjs`](../scripts/catalogue-fixture.mjs). Each size × concurrency workload uses the same eight-endpoint mix. At concurrency > 1, every ninth request is an audited stock adjustment on the same inventory row. Samples per workload are 24 at one client and 8 × clients otherwise. The harness also records:

- Mongod CPU (`ps`), WiredTiger cache, and documents and keys scanned per request (`serverStatus`).
- Aggregations still active after each workload (`currentOp`).
- Driver `commandFailed` codes and pool checkout failures.
- The server's unhandled-error types.

A DB or service timing that hits the deadline is recorded as a result, not as a harness crash.

Baseline is the Phase 20A tree (frozen copy). Candidate is the current tree. Hardware and software: Apple M5, 10 threads, 16 GiB, Node v24.21.0, MongoDB 8.2.6 one-member replica set with a 1 GiB WiredTiger cache on loopback. The app and DB share the host.

**Noise warning (measured, not estimated):** other agents' builds and tests ran on the same host throughout. The load average was 8.95 at the start of the final curve run and peaked at 15.23. All latency values carry that contention. Repeated runs of the same build differed by up to ~3× at 10,000 products. For example, candidate filtered-browse DB time was 187 ms on a quiet run and 1,357 ms during the curve. The 10,000-product rows below come from a separate re-run.

### Root causes (measured)

1. **Per-document classic `$lookup` over the whole public catalogue.**
   - _Mechanism:_ every listing and search joined category, subcategory, collections, variants and stock for every active public product before any facet group filter applied. Cross-filter facets need the unfiltered set.
   - _Measurement:_ at 20,000 products (16,814 public), these five indexed sub-pipeline lookups took ≈2.05–2.2 s of a ≈2.35–2.45 s request. The 12 facet branches added ≈0.3 s.
   - _Not the cause:_ there was **no** collection scan and **no** blocking-sort spill, the facet stage itself was not the bottleneck, and pool contention was not the primary cause.
   - _Why requests failed:_ with host contention the tail crossed the 3.5 s `maxTimeMS`. The Phase 20A 20,000-product sample contained only two request shapes, three samples each: the filtered browse `/products?category=category-1&finish=matte&availability=in-stock&maxPricePaise=5000&pageSize=24` and the scoped search `/search?q=pearl+fixture&categoryScope=category-1`. The four 503s were therefore drawn from these two requests. The 20A results did not record which samples failed. Reproduced: baseline 20k filtered-browse DB time was 2.1–3.3 s quiet and 13.1 s under load, and **5 of 5** service calls hit the deadline in the final run. Scoped search was 2.5–4.1 s, with 4 of 5 deadline failures.
2. **Scope applied after the joins.** A scoped search still joined all 16,814 public products before keeping the 1,401 in scope.
3. **Admin stock list joins every variant before paginating.**
   - _Measurement:_ `GET /admin/inventory` sorts and counts all variants, joining product and stock per variant through classic sub-pipelines. At 20k products (60,000 variants) it took ≈1.65 s.
   - _Effect:_ it produced every `MaxTimeMSExpired` in the saturation runs.
4. **Pool-exhaustion errors returned HTTP 500 (a defect in Phase 20A).**
   - _Mechanism:_ the driver's `WaitQueueTimeoutError` reports its name as `MongoWaitQueueTimeoutError`. The error handler compared against `WaitQueueTimeoutError`, so pool wait-queue timeouts fell through to a generic 500 instead of the intended sanitized 503.
   - _Measurement:_ the baseline produced 26–148 HTTP 500s per saturated workload. Captured by driver `connectionCheckOutFailed` events and handler error types.
5. **Single-row stock adjustment contention.** This is a benchmark property, not a defect. Concurrent audited adjustments to the **same** inventory row produce hundreds of `WriteConflict` transaction retries (e.g. 377–539 per 50-client run). The surviving requests queue for 6–10 s and some exceed the 15 s client timeout. Idempotency and correctness hold: each retry aborts cleanly (`NoSuchTransaction` after abort).

### Implemented optimizations

| Change                                                                                                                                                                                                                                                                                                         | File                                  | Evidence                                                      |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ------------------------------------------------------------- |
| Variant and stock joins are **pipeline-less `$lookup`s placed directly after the product `$match`**. MongoDB pushes them into the slot-based engine (`EQ_LOOKUP`, `IndexedLoopJoin`). Active-status filtering, `publicId` ordering, the 48-variant limit and stock normalization now run as array expressions. | `src/services/catalogue/discovery.js` | 20k: variants join 430 → 50 ms, variants + stock 122 ms total |
| **Inline taxonomy:** active categories and collections are read once per request (two bounded `find`s, ≤ 500 each) and resolved with `$literal` arrays. Larger taxonomies automatically fall back to the previous per-product lookups.                                                                         | same                                  | 20k: three taxonomy lookups 650 → 50 ms                       |
| **Scope push-down:** `categoryScope`, `subcategoryScope` and `collectionScope` slugs become indexed product `_id` filters. The original joined-slug `$match` is retained, so results are unchanged.                                                                                                            | same                                  | Scoped search uses `categoryId_1_status_1__id_1`              |
| **Shared deadline:** the taxonomy read and the aggregation share one 3.5 s budget. The deadline itself is **unchanged**.                                                                                                                                                                                       | same                                  | —                                                             |
| **Admin stock list** uses the same adjacent pipeline-less joins, with the orphan-variant exclusion kept.                                                                                                                                                                                                       | `src/services/catalogue/inventory.js` | 60k variants: 1,650 → ~620 ms; filtered page 190 → 72 ms      |
| **Pool wait-queue timeout → 503**: both driver names are matched.                                                                                                                                                                                                                                              | `src/middlewares/errorHandler.js`     | Candidate produced **zero HTTP 500s** across the curve        |

Rejected or not attempted:

- **Caching:** no response caching was added.
- **Exact counts:** no count estimation; totals stay exact.
- **Paid infrastructure:** none (Redis, Atlas Search, Elasticsearch).
- **Indexes:** no index changes.
- **Deadline:** not raised.
- **Early `$match` between the two joins:** tried and reverted. It ends the slot-based engine prefix and doubled the inventory-join cost.

### Correctness

[`src/tests/live/catalogueEquivalence.live.test.js`](../src/tests/live/catalogueEquivalence.live.test.js) compares the rewritten code with frozen Phase 20A oracles ([discovery](../src/tests/live/reference/phase20aDiscovery.js), [stock list](../src/tests/live/reference/phase20aInventory.js)) using `toStrictEqual`.

The generated catalogues use 3 seeds × 240 products and 140 random queries per seed. They include:

- Archived roots and children, and slugs repeated across parents.
- Dangling and missing category IDs, and parent mismatches.
- Inactive and duplicate collections, and missing `collectionIds`.
- Draft, archived and demonstration products.
- Products with no active variant, and products with 55 variants (over the limit).
- Missing, null, zero and negative stock, and variants without inventory.
- `$`-prefixed taxonomy names, sort-key ties, and every sort, view, scope, filter, price and page combination.

The suite asserts that at least a third of the queries return rows. It also checks every product detail, the > 500-taxonomy fallback, the inline path against the lookup fallback, scope push-down, and the admin stock list across statuses, pages and orphaned variants.

Mutation checks: treating draft variants as active, reversing variant order, and a wrong nested projection were each caught. The last one was a genuine defect in the first stock-list rewrite, found by this suite.

### Results

Values are baseline → candidate from the final curve run. The 10,000 rows come from the re-run described above.

| Products | Clients |            p50 ms |             p95 ms |              p99 ms |      Requests/s |   Error rate | HTTP 503 | HTTP 500 | Server peak RSS MiB |    mongod CPU s |
| -------: | ------: | ----------------: | -----------------: | ------------------: | --------------: | -----------: | -------: | -------: | ------------------: | --------------: |
|      100 |       1 |       2.68 → 3.79 |       13.71 → 8.06 |               — → — | 188.01 → 231.25 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           131 → 132 |     0.09 → 0.06 |
|      100 |      10 |      11.43 → 7.03 |      37.58 → 18.81 |               — → — |  524.46 → 847.7 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           136 → 142 |     0.52 → 0.17 |
|      100 |      25 |      21.88 → 10.9 |     138.43 → 71.85 |     230.91 → 191.83 | 403.32 → 583.76 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           168 → 176 |     1.28 → 0.49 |
|      100 |      50 |     35.75 → 14.98 |    341.68 → 246.07 |      752.48 → 344.6 | 404.47 → 784.57 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           239 → 246 |     2.68 → 0.94 |
|    1,000 |       1 |       2.57 → 2.03 |      120.9 → 30.32 |               — → — |  31.67 → 118.77 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           142 → 144 |     0.72 → 0.18 |
|    1,000 |      10 |       5.48 → 6.39 |     219.46 → 60.93 |               — → — |  97.68 → 400.28 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           165 → 166 |     4.28 → 0.92 |
|    1,000 |      25 |     70.14 → 21.36 |    394.51 → 143.57 |     980.69 → 270.72 | 120.61 → 446.95 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           169 → 176 |     12.7 → 2.71 |
|    1,000 |      50 |    168.07 → 40.72 |   1194.95 → 348.42 |    2020.71 → 666.95 |   121.3 → 410.2 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           229 → 244 |    26.78 → 5.77 |
|    5,000 |       1 |       3.73 → 4.43 |    546.04 → 170.99 |               — → — |    7.16 → 25.79 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           162 → 179 |     3.32 → 0.89 |
|    5,000 |      10 |      8.42 → 10.05 |   1121.09 → 353.96 |               — → — |   19.91 → 75.41 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           169 → 182 |    21.45 → 5.01 |
|    5,000 |      25 |    403.71 → 88.32 |   2247.95 → 766.54 |    5302.59 → 1220.5 |   24.89 → 85.27 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           172 → 186 |   70.05 → 15.94 |
|    5,000 |      50 |  1124.96 → 341.46 |  6702.13 → 4026.27 |  13099.13 → 6519.97 |   19.85 → 42.17 |  0.8% → 0.0% |    0 → 0 |    0 → 0 |           234 → 225 |  142.67 → 34.95 |
|   10,000 |       1 |        5.4 → 4.01 |   1115.89 → 300.89 |               — → — |     3.5 → 15.09 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           182 → 183 |     6.83 → 1.56 |
|   10,000 |      10 |      10.88 → 9.81 |    2176.5 → 634.87 |               — → — |   10.22 → 41.05 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           184 → 185 |     41.82 → 9.2 |
|   10,000 |      25 |    752.45 → 79.87 |  4418.39 → 1169.16 |    6635.2 → 2061.57 |   13.57 → 53.56 |  0.0% → 0.0% |    0 → 0 |    0 → 0 |           188 → 193 |  126.87 → 30.27 |
|   10,000 |      50 |  1924.56 → 462.52 | 13330.29 → 3006.09 |  15001.88 → 5258.62 |    12.87 → 46.2 |  4.5% → 0.0% |    0 → 0 |    0 → 0 |           241 → 247 |  274.61 → 76.23 |
|   20,000 |       1 |     32.81 → 10.71 |   3555.84 → 592.75 |               — → — |     0.82 → 7.62 | 25.0% → 0.0% |    6 → 0 |    0 → 0 |            91 → 224 |    21.98 → 3.11 |
|   20,000 |      10 |      39.24 → 9.24 |  3538.59 → 1767.26 |               — → — |     5.63 → 16.1 | 28.7% → 0.0% |   23 → 0 |    0 → 0 |            99 → 244 |   57.46 → 23.71 |
|   20,000 |      25 |  1946.69 → 226.12 |   6961.2 → 3373.76 |  11774.93 → 7042.67 |     7.9 → 19.46 | 23.0% → 0.0% |   44 → 0 |    0 → 0 |           117 → 269 |  156.12 → 80.23 |
|   20,000 |      50 | 3136.36 → 1231.33 |  7526.83 → 7920.94 | 10664.88 → 15002.13 |    11.64 → 17.4 | 48.8% → 7.5% |  66 → 20 |  129 → 0 |           150 → 272 | 307.43 → 151.69 |

Filtered browse and scoped search, measured in the server process on the same datasets. DB time is uncapped. The service call runs under the 3.5 s deadline. Docs examined are summed from explain and rise with the slot-based joins, because every variant and its stock row are probed. Execution is still several times faster.

| Products | Request |     DB median ms | Service median ms (3.5 s deadline) | Deadline failures (of 5) | Docs examined (explain) | SBE join |
| -------: | ------- | ---------------: | ---------------------------------: | -----------------------: | ----------------------: | -------- |
|      100 | browse  |       13.1 → 3.7 |                         12.7 → 4.5 |                    0 → 0 |             838 → 2,112 | no → yes |
|      100 | search  |        4.7 → 2.4 |                            5 → 2.8 |                    0 → 0 |               246 → 175 | no → yes |
|    1,000 | browse  |     114.7 → 18.8 |                       125.1 → 19.1 |                    0 → 0 |          8,302 → 21,116 | no → yes |
|    1,000 | search  |       63.7 → 3.7 |                         35.7 → 4.1 |                    0 → 0 |           2,342 → 1,737 | no → yes |
|    5,000 | browse  |    545.7 → 111.3 |                        544.6 → 109 |                    0 → 0 |        41,482 → 105,635 | no → yes |
|    5,000 | search  |     145.3 → 16.3 |                         145.9 → 15 |                    0 → 0 |          11,708 → 8,798 | no → yes |
|   10,000 | browse  |   1119.1 → 195.5 |                       1126 → 196.6 |                    0 → 0 |        82,950 → 211,274 | no → yes |
|   10,000 | search  |       298.6 → 26 |                       298.8 → 26.6 |                    0 → 0 |         23,405 → 17,596 | no → yes |
|   20,000 | browse  | 13092.2 → 1238.5 |                          — → 370.8 |                    5 → 0 |       165,911 → 422,594 | no → yes |
|   20,000 | search  |    3794.2 → 52.2 |                      3457.4 → 53.9 |                    4 → 0 |         46,810 → 35,213 | no → yes |

**Where degradation begins (this host, contended):**

- Baseline: errors appear at 5,000 products with 50 clients (client timeouts), at 10,000 with 10–50 clients (deadline 503s and pool-timeout 500s in the contended run), and at 20,000 with one client. Its very first 20,000-product request returned 503.
- Candidate: zero errors through 10,000 products at every level (re-run; the contended curve run showed 6–27% 503s at 10,000 with 10–50 clients, all from deadline expiry under host load) and through 20,000 products up to 25 clients.
- At 50 clients and 20,000 products the candidate returns 7.5% 503s. Most come from the admin stock list, plus 10 client timeouts on the single-row adjustment.
- At 20,000 products the candidate's filtered-browse DB time was 0.37–1.24 s depending on host load. Throughput on broad listings is bounded by mongod CPU. Under contention, p95 at 25–50 clients exceeds 3 s at 10,000–20,000 products.

**Timed-out work:** every workload ended with **zero** active aggregations in `currentOp`. `maxTimeMS` terminates the server-side operation, so a timed-out request does not keep consuming mongod CPU after its 503.

### Memory (measured)

The 20A figure of 239 → 269 MiB was **process RSS including the in-process load generator** (50 concurrent `fetch` clients and response buffers). With the server isolated:

- **Server RSS tracks in-flight concurrency, not dataset size or retained state:**

  | Products | 1 client (MiB) | 50 clients (MiB) |
  | -------: | -------------: | ---------------: |
  |      100 |            132 |              246 |
  |    1,000 |            144 |              244 |
  |   20,000 |            224 |              272 |

  The variation comes from concurrent request and response objects, V8 young-generation growth and driver socket buffers.

- **Sustained load (1,000 products, 4 × 400 requests at 50 clients):**
  - Candidate RSS went 265 → 272 → 273 → 275 MiB. Heap used stayed 60–78 MiB.
  - After 15 s idle, RSS was 74 MiB, because the OS reclaimed pages.
  - After a forced GC, heap used was **33 MiB** and heap total 42 MiB. The baseline was equivalent (heap 31 MiB after GC).
  - **No unbounded growth and no retained-object leak was observed.** The 20A.1 code adds no cache. Its only per-request extra allocation is the bounded taxonomy array (≤ 500 + 500 records).
- **Mongod resident memory** grows with the dataset: from ~400 MiB to ~1.5 GiB at 20,000 products with a 1 GiB WiredTiger cache. Size the database host for the catalogue's working set.

### Production capacity assumptions

These are **estimates** derived from this single-host lab and are not SLAs. Validate them on deployment-shaped hardware with production filter distributions.

- Up to ~5,000 public products: the mixed workload stays error-free to 50 concurrent clients on this hardware. At ≤ 25 clients, mixed p95 stayed at or below 766 ms on this host.
- 10,000–20,000 public products: error-free to ~25 concurrent mixed clients in these runs, even on the contended host. Beyond the capacity point, expect structured deadline 503s rather than unbounded latency. Measure the sustainable broad-listing rate on the target database tier; it was not derived here.
- Unfiltered or broad listings are the cost driver. Each one evaluates every public product to keep exact totals and cross-filter facets.

### Remaining limitations and owner decisions

- **Broad-query cost still grows linearly with the catalogue** (S8 remains Medium). Going beyond this requires one of the following, each needing approval:
  - Pre-computed and materialized discovery documents: a variant/stock summary per product, maintained on write, which needs a migration and an invalidation design.
  - Shared ingress rate limiting (S6).
  - A dedicated search and facet engine (Atlas Search, Elasticsearch or OpenSearch), which is paid infrastructure.
- **The admin stock list still joins every variant** to keep exact totals that exclude orphaned variants. It is an authenticated admin path with low expected concurrency. Paginating by `publicId` before joining would make it O(page), but orphaned variants would then appear in rows and totals. Products are never hard-deleted through the API, so this needs an explicit owner decision on orphan semantics.
- **Hot-row stock adjustments serialize.** This is expected for the transactional audit design. It is not representative of normal admin use.
- **Lab noise:** these measurements cannot replace a deployment-shaped benchmark.

## Reproduce

Install the locked dependencies for both the baseline and candidate, and start a disposable loopback MongoDB replica set. Set `MONGODB_TEST_URI` to a direct loopback URI with an explicit `_test` database. The runner rejects network hosts, credentials and URI options, creates its own UUID-named database per worker, and drops only those temporary databases. The optional positionals are dataset sizes and maximum clients for the 1,000-product mixed load.

```sh
node scripts/phase20a-benchmark.mjs /path/to/pre-phase20a/backend 100,1000,5000,20000 50
```

Each JSON line contains hardware or a completed size. Treat timeouts, HTTP errors, or a missing workload as such when reporting. [MongoDB facet stage limits](https://www.mongodb.com/docs/manual/reference/operator/aggregation/facet/)

Phase 20A.1 curve (server in a child process, all sizes and concurrency levels):

```sh
MONGODB_TEST_URI=mongodb://127.0.0.1:27471/bench_test \
  node scripts/phase20a1-benchmark.mjs /path/to/phase20a/backend 100,1000,5000,10000,20000 1,10,25,50
```

Full per-endpoint results, status breakdowns, driver failure codes, memory and explain data are in [Phase 20A.1 benchmark results](./PHASE20A1_BENCHMARK_RESULTS.json).
