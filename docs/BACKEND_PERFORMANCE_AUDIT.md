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

## Reproduce

Install the locked dependencies for both the baseline and candidate, and start a disposable loopback MongoDB replica set. Set `MONGODB_TEST_URI` to a direct loopback URI with an explicit `_test` database. The runner rejects network hosts, credentials and URI options, creates its own UUID-named database per worker, and drops only those temporary databases. The optional positionals are dataset sizes and maximum clients for the 1,000-product mixed load.

```sh
node scripts/phase20a-benchmark.mjs /path/to/pre-phase20a/backend 100,1000,5000,20000 50
```

Each JSON line contains hardware or a completed size. Treat timeouts, HTTP errors, or a missing workload as such when reporting. [MongoDB facet stage limits](https://www.mongodb.com/docs/manual/reference/operator/aggregation/facet/)
