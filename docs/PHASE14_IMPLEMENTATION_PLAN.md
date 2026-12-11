# Phase 14 implementation plan

## Phase 00 audit

The existing JavaScript ESM backend runs Node 24, Express 5, Mongoose, Zod and npm. `app.js` builds an injectable HTTP app. `server.js` validates environment variables, starts MongoDB, starts HTTP and installs graceful shutdown. Production fails fast on initial connection failure. Health and readiness already live under `/api/v1`, with separate liveness and ping-backed readiness. Shared response helpers, error codes, request IDs, Express async errors, CORS, Helmet, JSON limits, Pino and an in-memory API limiter are already present. Vitest covers configuration, lifecycle and middleware, with an opt-in live MongoDB suite. There are no implemented models. The original database design is a Phase 00 proposal.

The database manager can improve concurrent connection reuse and ping deadlines. Development currently enables index creation by default. JSON parsing occurs before rate limiting and logs include query strings and unexpected error messages. The code has no reusable request validation or pagination convention for future catalogue routes.

## Implementation sequence

1. Keep the app, process and API entry points. Bound startup and readiness operations, make indexes explicitly managed, and constrain the opt-in MongoDB test target.
2. Implement catalogue taxonomy, collections, products, variants and stock. Document commerce entities whose identity, lifecycle or ownership is still unsettled.
3. Preserve the probe and error contracts. Add request validation and paging primitives, move JSON limits behind the limiter, and minimize request and error logging.
4. Draft API contracts using the stable Phase 09 and 10 architecture. Document fixture import criteria and a manual development seed strategy.
5. Run formatting, lint, regression, isolated live integration, startup checks and dependency audit. Capture exact results in the handover.

Phase 15 owns authentication. Phase 16 owns the live catalogue read path and availability. Checkout, stock reservations, orders, provider integration and fulfillment follow later phases.
