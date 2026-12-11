# Phase 14 API foundation

The backend runs Node 24, npm 11+, Express 5, Mongoose and Zod. `src/app.js` constructs the app for injection and tests. `src/server.js` owns environment validation, database startup, listening and shutdown. Versioned routers dispatch requests to controllers. Business rules and database access belong to services as resource routes are added. Models define persistence and validation modules parse public inputs.

## HTTP conventions

- Base path `/api/v1`. `GET /health` reports HTTP liveness and skips MongoDB. `GET /ready` reports 200 when MongoDB answers a bounded ping and 503 otherwise. Both paths use `Cache-Control: no-store` and bypass rate limiting. Keep readiness for orchestration and avoid using it as a per-request database check.
- Success uses `{ success: true, data, meta?, requestId }`. Errors use `{ success: false, error: { code, message, details }, requestId }`. `X-Request-Id` carries the same identifier. Well-formed caller IDs are echoed. Allow only correlation identifiers there.
- Request schemas use scalar allowlists and explicit bounds. `validateRequest` parses `params`, `query` and `body` into `res.locals.input`. Zod failures return 400 with field details. Malformed JSON gives 400, unsupported encoding gives 415 with `INVALID_JSON`, oversized input gives 413, unknown routes give 404, and throttled requests give 429. Express 5 forwards thrown errors and rejected handler promises. Unexpected 500 responses use static public text in every environment.
- `paginationQuery` parses decimal strings and defaults to 12 items and page 1. Cap `page` at 50 and `pageSize` at 48. `pageWindow` computes a bounded offset and requests one extra record for `meta.hasNextPage`. Remove the extra row from the result. Return `page`, `pageSize` and `hasNextPage`. Add total counts only when the contract needs them. Each sort needs a stable tie-breaker. Consider cursor pagination for deeper admin and order history queries.

## Security controls

Helmet sets response security headers and the framework header is disabled. CORS checks exact configured storefront and admin origins and supports credentials. Production environment validation requires explicit HTTPS origins and a MongoDB URI. The rate limiter runs before JSON parsing for versioned non-probe requests, with a default of 300 per IP per 15 minutes. The JSON parser defaults to 100 KB. Set the trusted proxy hop count to the real deployment topology and use a shared limiter store before scaling to multiple instances.

The app uses simple query parsing. Services must build Mongoose filters, updates, sort clauses and projections from validated scalar inputs and fixed fields. Global Mongoose settings reject unknown query fields and sanitize filter operators. Use server-generated trusted operators only where required. Aggregation and native driver queries require the same allowlists at the service boundary. Mongoose schema constraints do not guarantee referential existence or enforce arbitrary raw updates.

Pino request logging records request ID, method, path without query values, status and latency. Request headers and bodies are excluded. Unexpected HTTP, readiness and MongoDB errors log error type and correlation where available, with no arbitrary exception messages or stacks. Never log credentials, PII, raw documents, provider payloads, or private access tokens in paths. Inject runtime secrets using the deployment secret store. Backend samples contain no passwords.

## Runtime and verification

Use [the environment example](../.env.example). Non-production without a configured database can serve liveness while readiness stays 503. Production exits on an initial connection failure. The driver manages subsequent reconnects after a successful connection. In development after an initial connection failure, restart the backend when the database is available. The database manager shares overlapping connect calls and reuses one pool. By default it selects/connects within 5 seconds, has a maximum pool size of 10 and has no minimum pool. The readiness ping has a 2-second budget. Graceful shutdown drains HTTP before disconnecting MongoDB, with a 10-second default deadline.

Run `npm run format:check`, `npm run lint`, `npm test`, and `npm audit` from `backend/`. Live integration requires a disposable localhost MongoDB process with its own data directory. Use `MONGODB_TEST_URI=mongodb://127.0.0.1:29214/jewellery_test npm run test:db` for a process listening on the example port. The live suite validates the loopback URI and test database name, uses direct connections without replica discovery, creates a unique namespace for catalogue writes, and explicitly builds its indexes. It never drops a shared namespace. Shut down the disposable process when finished. The regular regression suite uses ephemeral HTTP listeners and needs permission to bind loopback locally.

For startup checks, use a vacant HTTP port and set `NODE_ENV=test` and `MONGODB_URI` to the isolated instance before `npm start`. Check both probes under `/api/v1`, then send SIGTERM to the Node process you started. Without a URI the service should still return liveness 200 and readiness 503 in test or development.

## Query and resource budgets

Reuse the MongoDB connection and project only card or detail fields for the current response. Use lean reads for listings and explicit serializers for public DTOs. Fetch needed variants and inventory in bounded batches by indexed IDs to avoid per-product lookups. Keep search, facet counts and sort query filters bounded. Use representative data and `explain('executionStats')` before expanding the index set. Page-size caps and embedded array bounds constrain memory. Local readiness and index checks use synthetic data, so production throughput remains unmeasured.
