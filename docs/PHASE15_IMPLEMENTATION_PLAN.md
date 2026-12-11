# Phase 15 implementation plan

Phase 14 provides the Express 5 app, versioned probes, centralized envelopes and errors, CORS, Helmet, input validation, rate limits, structured logging, explicit indexes and MongoDB lifecycle management. Its 91 regression and 11 live integration cases use separate Vitest selectors.

1. Implement identities, explicit authentication indexes, password hashing and opaque cookie sessions. Protect security credentials from selection and serialization.
2. Build atomic, expiring recovery and verification challenges and add an injectable, provider-free delivery boundary. Enforce administrator MFA and document manual provisioning.
3. Reconcile the stable frontend email/password forms and the frontend handover if available. Keep integration decisions open until the frontend contract is published. Use the existing /api/v1 conventions and preserve the shared API constant parity contract.
4. Add authentication, authorization and self-profile routes. Document address and device-local guest merge contracts. Defer address persistence, checkout and frontend API wiring.
5. Verify regressions, authentication controls and indexes against isolated MongoDB. Review dependencies, deployments and failure behavior before recording readiness.
