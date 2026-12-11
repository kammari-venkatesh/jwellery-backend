# Phase 20A.1 verification

The checked-in catalogue rewrite was verified before changing customer commerce. The existing index definitions and API contracts were retained. The six live equivalence tests cover frozen Phase 20A output for generated catalogues, the large-taxonomy fallback, stable variant limits and indexed taxonomy scope.

- Backend regression suite: **148 passed**, zero failed or skipped.
- Isolated MongoDB 8.2.6 replica-set suite: **73 passed**, zero failed or skipped.
- Distinct suite total: **221 passed**. Startup, liveness, write readiness, graceful shutdown, production-mode commercial placement refusal and recovery after a disposable cold-copy restore passed separately.
- ESLint, formatting after normalizing the two Phase 20A.1 review docs, and npm audit passed. The npm advisory registry reported zero vulnerabilities.

## Focused large-catalogue replay

Fresh synthetic replica-set databases and the pre-20A.1 backend snapshot were used with the repository benchmark. Workloads used 24 requests at concurrency 1 and 80 at concurrency 10 per build and size. Times are mixed-workload p95 in milliseconds. These runs characterize the local fixture only. They leave production capacity, shared ingress rate limiting and the other open security findings subject to the existing operating requirements.

| Products | Clients |  p95 before → after | Requests/s before → after | HTTP 503 before → after |
| -------: | ------: | ------------------: | ------------------------: | ----------------------: |
|    5,000 |       1 |     583.82 → 436.23 |              6.93 → 13.99 |                   0 → 0 |
|    5,000 |      10 | 1,441.46 → 1,225.19 |             15.09 → 27.49 |                   0 → 0 |
|   20,000 |       1 | 3,510.05 → 1,740.98 |               1.16 → 3.54 |                   2 → 0 |
|   20,000 |      10 | 3,534.72 → 3,516.82 |               5.64 → 8.74 |                  23 → 9 |

At 20,000 products the filtered-listing service median moved from 2,498.4 to 411.4 ms, and scoped-search median moved from 1,019 to 54.5 ms. Explain verified slot-based equality lookups on the rewritten catalogue path. Both builds used the existing indexes. The candidate left no active aggregate in the measured post-workload checks. Nine of 80 requests still reached the deadline at 10 concurrent clients, so that workload remains a capacity limitation. The first benchmark attempt stopped when the old harness aborted on a baseline query deadline. The 5,000-product row comes from the complete pair observed before that interruption. The 20,000-product row comes from the completed rerun with the deadline-aware harness.

See [database index review](./DATABASE_INDEX_REVIEW.md) for the detailed query-plan and index rationale, and [backend security audit](./BACKEND_SECURITY_AUDIT.md) for open production findings. Verification here describes the catalogue rewrite in the checked-in baseline, before any subsequent overlapping edits.
