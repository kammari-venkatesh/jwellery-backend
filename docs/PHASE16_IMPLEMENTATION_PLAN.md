# Phase 16 implementation plan

The baseline is Phase 14's five catalogue and inventory models, Phase 15's cookie sessions and role middleware, 100 backend regression cases and 27 separate live MongoDB cases. Existing backend startup, explicit index migration, response envelopes and test isolation stay in place. The storefront uses 12-item pages, cross-group facets, accent-folded search, variant deep links and integer fixture paise. The fixture data is illustrative.

1. Publish the backend contract before implementing routes. Preserve opaque IDs and persisted membership, exact totals and Phase 15 auth.
2. Implement public catalogue read pipelines, detail projections and taxonomy views. Add controlled admin writes for taxonomy, products and variants and atomic inventory adjustments.
3. Prepare a demo import mapping and read-only cart validation service. Keep stock holds, guest synchronization, checkout and payment out of the phase.
4. Verify the full regression and isolated MongoDB suites, query plans, health and readiness, audit and working-tree isolation. Finalize the contract, operator notes and handover.

## Implemented design

Product reads aggregate visible taxonomy, configured variants and stock status using the existing models. Search, filters, exact totals and cross-group facets share the same listing pipeline. Administrator mutations reuse Phase 15 session resolution and role checks. Taxonomy and product writes serialize in replica-set transactions to preserve reference and publication invariants. Stock adjustments use a separate atomic balance and replay receipt transaction. The development mapping remains draft-only and never connects to a database.
