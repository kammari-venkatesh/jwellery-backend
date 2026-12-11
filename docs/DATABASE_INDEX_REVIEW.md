# Database index review

Mongoose schemas are the index specification. The preparation command inspects ordered keys, uniqueness, partial predicates and TTL, detects conflicting same-key definitions and scalar duplicate groups, and emits collection and field names only. It performs no maintenance deletes and never calls `syncIndexes`. MongoDB's unique build is the definitive check against concurrent changes and BSON multikey edge cases.

| Area                           | Required current indexes and purpose                                                                                                                                                                                                                                                                                                               |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authentication                 | User public ID, normalized email, and partial verification/reset digests unique. Session digest unique, user lookup, expiry TTL. Auth startup validates the complete manifest and production refuses to start when it is absent.                                                                                                                   |
| Catalogue and media references | Category parent+slug unique and scoped list ordering. Collection slug unique and active list ordering. Product public ID and slug unique. Existing category/status, subcategory/status, collection/status and status/public ID indexes support scope and status access. Variant public ID/SKU/option uniqueness and product/status/public ID join. |
| Inventory                      | Inventory variant reference unique. Adjustment actor/key unique plus TTL. The single catalogue control document serializes reference-changing catalogue mutations.                                                                                                                                                                                 |
| Customer commerce and quotes   | Customer commerce owner unique. Receipt owner+operation+key unique plus TTL. Quote public ID unique plus TTL.                                                                                                                                                                                                                                      |
| Orders and payments            | Order public ID and quote ID are unique. Scoped request key and partial provider/reference constraints enforce idempotence. Customer/time, time-only, reconciliation/time and reservation state/expiry indexes support list and expiry paths. Payment event provider/id is unique.                                                                 |

See actual schemas and `--plan` output for the exact field order and deployed names. No index definition changes are included. The benchmark reports existing join indexes and measured collection scans. Assess heavier search changes and admin sort/index alternatives on target data before proposing new persistent indexes. Maintain online build headroom for memory, temporary disk, writes, oplog and replication lag. Enforce simple collation where the existing schema expects it.

## Staged build and verification

1. Confirm DB identity, primary, replica health, least-privilege runtime and separate maintenance roles. Take an encrypted verified backup and establish the rollback window. Quiesce application writes for a required uniqueness repair, including other deployments sharing the database.
2. Inject `MONGODB_URI` via the approved mechanism and explicitly pass the target database name. Run a read-only plan. Resolve reported duplicates, missing scalar keys, incompatible collation and definitions through a separately reviewed, backed-up repair. Never print duplicate values or credentials.
3. Run the apply command only after review. It processes auth, catalogue/inventory, then customer commerce/orders/payment events. It builds only missing indexes and creates the catalogue control document by majority upsert. Run the plan again, verify `/api/v1/ready/writes`, restart processes that started without auth, and compare index inventory with the preflight snapshot.

```sh
node scripts/prepare-storage.mjs --plan <explicit-database-name>
node scripts/prepare-storage.mjs --apply <explicit-database-name>
node scripts/prepare-storage.mjs --plan <explicit-database-name>
```

The tool requires a writable replica-set primary and matches the connected database name against the argument before any write. If an index build or verification fails, preserve logs, keep affected capabilities out of service, review collections and rerun. An earlier successful build can safely remain. Revert app changes separately if necessary. Any drop or definition replacement requires an approved change and audit of dependencies. A hidden candidate can help diagnose query-plan impact only where operationally approved. Disabling a uniqueness constraint requires quiescing every writer, an explicit owner change, and an approved restore or reconciliation procedure.

The live migration test uses an empty synthetic database, then checks a read-only plan, wrong target, duplicate refusal, initial build, repeat build, and controlled removal and repair of a required commerce index.

## Phase 20A.1 query-plan review

Phase 20A.1 changes **no index definitions**. The rewritten discovery pipeline uses existing indexes. These plans were captured on MongoDB 8.2.6 with the 20,000-product synthetic dataset:

| Access                                                                | Engine and strategy                | Index                                                                               |
| --------------------------------------------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------- |
| Public product match (unscoped)                                       | SBE `IXSCAN` + `FETCH`             | `status_1_publicId_1`                                                               |
| Public product match with `categoryScope` (pushed down by identifier) | SBE `IXSCAN` + `FETCH`             | `categoryId_1_status_1__id_1`                                                       |
| `subcategoryScope` / `collectionScope` push-down                      | Planner choice                     | `subcategoryId_1_status_1__id_1` / `collectionIds_1_status_1__id_1`                 |
| Product → variants join                                               | SBE `EQ_LOOKUP`, `IndexedLoopJoin` | `productId_1_optionKey_1` (unique; `productId` prefix)                              |
| Variant → inventory join                                              | SBE `EQ_LOOKUP`, `IndexedLoopJoin` | `variantId_1` (unique)                                                              |
| Active categories / collections (one bounded read per listing)        | Classic find on small collections  | Collection scan of the small taxonomy collections; the result is capped at 501 rows |

No collection scan was observed on products, variants or inventory at any dataset size. The variant join examines every variant of each candidate product, including archived ones, and its stock rows. That is why `totalDocsExamined` rises (for example 838 → 2,112 at 100 products for the filtered browse) while execution time falls 3–6×. The slot-based engine runs these index probes far more cheaply than the classic per-document `$lookup` sub-pipeline.

**Candidate index not added:** `{ productId: 1, status: 1, publicId: 1 }` already exists, but the pipeline-less join cannot filter by status in the probe. Adding a partial index would not help an `EQ_LOOKUP`. If archived-variant accumulation becomes significant, measure a status-partial variant collection design before adding persistent indexes.

**Taxonomy read:** the categories and collections collections hold tens of active records. A scan is cheaper than any index here. If either exceeds 500 active records, the pipeline automatically falls back to per-product lookups. Revisit `{ status: 1 }` indexes only if taxonomy grows past that limit.
