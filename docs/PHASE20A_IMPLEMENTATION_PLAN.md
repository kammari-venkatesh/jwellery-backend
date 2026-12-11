# Phase 20A implementation plan

## Baseline and scope

The accepted stabilization baseline was 136 regression and 62 isolated replica-set passes. The Phase 14–17 handovers, authentication contract and architecture, catalogue and inventory documentation, demo seed guide, and current Express/Mongoose implementation were compared. The supported storefront and administration APIs are the compatibility baseline. The existing rank, pagination, integer paise, session cookie, TOTP, guest-checkout direction, and disabled commercial contracts apply.

1. Review ingress, request validation, errors, identity, object ownership, datastore privileges, transactions, and operational configuration. Record severity and residual hazards in [Backend security audit](./BACKEND_SECURITY_AUDIT.md).
2. Bound transport and database contention, protect log records and checkout totals, and expose an additive transactional storage probe. Verify restart, schema preparation, connection loss, and migration reruns on isolated MongoDB.
3. Reduce repeated catalogue work. Compare complete HTTP envelopes excluding request IDs, then measure cold and warm runs with identical generated fixtures, indexes, and pool limits. Keep any query change accountable to the existing facet, ordering and visibility contract.
4. Run regression, live MongoDB, dependency audit, formatting, lint and startup/shutdown checks. Record exact results and operational and commercial blockers in [Phase 20A handover](./PHASE20A_HANDOVER.md).

The verification boundary is a loopback Node process and a disposable MongoDB replica set. Owners of storefront, admin frontend, shared trackers and production infrastructure retain those areas.
