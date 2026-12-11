# API Contracts

Base path: **`/api/v1`**. JSON over HTTPS. Implemented in Phase 00: `GET /health` and `GET /ready` only. Every other resource below is a **plan**: none of those endpoints exist.

## 1. Conventions

| Topic          | Rule                                                                                                                                                                               |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Resource names | Plural, kebab-case nouns: `/products`, `/product-variants`, `/orders/:orderId/shipments`                                                                                           |
| Identifiers    | MongoDB ObjectId strings in paths; human-facing references (`orderNumber`, `sku`) as separate fields                                                                               |
| JSON fields    | camelCase. Dates are ISO-8601 UTC strings. Money is an **integer in minor units** (`amountPaise`) plus `currency: "INR"`                                                           |
| Methods        | `GET` read, `POST` create/command, `PATCH` partial update, `PUT` full replace (rare), `DELETE` remove                                                                              |
| Commands       | Non-CRUD actions use sub-resources: `POST /orders/:id/cancel`                                                                                                                      |
| Versioning     | URL major version (`/api/v1`). Additive changes are allowed within v1. Breaking changes need `/api/v2` and a deprecation window, announced with `Deprecation` and `Sunset` headers |
| Request IDs    | Every response has `X-Request-Id` and `requestId` in the body. A caller may send `X-Request-Id` (8–128 chars of `[A-Za-z0-9._:-]`), otherwise a UUID is generated                  |
| Caching        | `Cache-Control: no-store` on probes and all authenticated responses. Public catalogue reads may set short `max-age` + `ETag` later                                                 |

## 2. Response envelopes

**Success**

```json
{ "success": true, "data": {}, "requestId": "request-id" }
```

**Error**

```json
{
  "success": false,
  "error": { "code": "VALIDATION_ERROR", "message": "Invalid request data", "details": [] },
  "requestId": "request-id"
}
```

`message` is safe to show users. `details` is an array, for validation errors `{ "path": "email", "message": "..." }`. Stack traces, driver errors and configuration values are never returned.

**Paginated (offset)**

```json
{
  "success": true,
  "data": [],
  "meta": { "page": 1, "limit": 20, "total": 0, "totalPages": 0 },
  "requestId": "request-id"
}
```

**Paginated (cursor)**, for high-volume or frequently-changing lists (orders, audit logs, reviews):

```json
{
  "success": true,
  "data": [],
  "meta": { "limit": 20, "nextCursor": "opaque-string-or-null", "hasMore": false },
  "requestId": "request-id"
}
```

Cursors are opaque (base64 of the sort key + `_id`) and are only valid with the same filter and sort.

## 3. Query conventions

| Concern         | Convention                                                                                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Pagination      | `?page=1&limit=20` (limit max 100) or `?cursor=...&limit=20`                                                                                               |
| Filtering       | Whitelisted fields only: `?category=rings&metal=gold&minPrice=100000&maxPrice=500000` (paise). Repeat a key for multi-select: `?metal=gold&metal=platinum` |
| Sorting         | `?sort=price` ascending, `?sort=-createdAt` descending. Only whitelisted keys                                                                              |
| Search          | `/search?q=...` (dedicated resource)                                                                                                                       |
| Field selection | Not supported in v1                                                                                                                                        |

Unknown query keys are rejected with `400 VALIDATION_ERROR` rather than silently ignored, so filter typos surface.

## 4. Validation

Every request (params, query, body) is validated at the route boundary with a Zod schema before the controller runs. Schemas are strict: unknown fields are rejected. The JSON body limit defaults to 100 kB, and upload endpoints get their own limits.

## 5. Status codes and error codes

| HTTP                  | `error.code`                    | When                                                          |
| --------------------- | ------------------------------- | ------------------------------------------------------------- |
| 200 / 201 / 202 / 204 | —                               | Success / created / accepted / no content                     |
| 400                   | `VALIDATION_ERROR`              | Schema validation failed ✅ implemented (handler)             |
| 400                   | `INVALID_JSON`                  | Malformed JSON body ✅ implemented                            |
| 401                   | `UNAUTHENTICATED`               | Missing or expired session                                    |
| 403                   | `FORBIDDEN`                     | Authenticated but not allowed                                 |
| 403                   | `CORS_REJECTED`                 | Browser origin not allowed ✅ implemented                     |
| 404                   | `NOT_FOUND`                     | Unknown route or resource ✅ implemented                      |
| 409                   | `CONFLICT`                      | Duplicate or state conflict, e.g. a cancelled order (planned) |
| 409                   | `IDEMPOTENCY_CONFLICT`          | Same key, different payload (planned)                         |
| 413                   | `PAYLOAD_TOO_LARGE`             | Body over the limit ✅ implemented                            |
| 422                   | `OUT_OF_STOCK`, `PRICE_CHANGED` | Business rule failures at checkout (planned)                  |
| 429                   | `RATE_LIMITED`                  | Too many requests ✅ implemented                              |
| 500                   | `INTERNAL_ERROR`                | Unexpected error, details hidden ✅ implemented               |
| 503                   | `SERVICE_UNAVAILABLE`           | Dependency down / not ready ✅ implemented                    |

Constants: `backend/src/constants/api.js` → `ERROR_CODES` (mirrored in `frontend/shared/constants/api.js`; a parity test guards drift, ADR-029).

## 6. Authentication and authorization

Phase 15 implements customer and administrator identities, opaque cookie sessions, authentication middleware, a reusable role guard and ownership checks. See the [authentication API contract](AUTHENTICATION_API_CONTRACT.md) for the live routes, error codes and the deferred address and merge contracts.

## 7. Idempotency

`POST` endpoints with side effects (`/checkout`, `/orders`, `/payments/*`, `/refunds`) require an `Idempotency-Key` header (UUID, client-generated, 24 h retention). The same key and payload replays the stored response. The same key with a different payload returns `409 IDEMPOTENCY_CONFLICT`. Payment webhooks are deduplicated by provider event ID.

## 8. Implemented endpoints

### `GET /api/v1/health` (liveness)

`200`

```json
{ "success": true, "data": { "status": "healthy", "service": "jewellery-api" }, "requestId": "..." }
```

### `GET /api/v1/ready` (readiness)

`200` when MongoDB is connected and answers `ping` within 2 s:

```json
{
  "success": true,
  "data": { "status": "ready", "service": "jewellery-api", "checks": { "database": "up" } },
  "requestId": "..."
}
```

`503` otherwise (including when no database is configured or the check throws):

```json
{
  "success": false,
  "error": {
    "code": "SERVICE_UNAVAILABLE",
    "message": "Service is not ready",
    "details": [{ "dependency": "database", "status": "down" }]
  },
  "requestId": "..."
}
```

Both probes send `Cache-Control: no-store` and are exempt from rate limiting.

## 9. Planned resource groups

| Group           | Purpose                                          | Example endpoints (planned)                                                                 | Auth                 |
| --------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------- | -------------------- |
| `/me/addresses` | Saved addresses                                  | `GET/POST /me/addresses`                                                                    | Customer             |
| `/products`     | Catalogue                                        | `GET /products`, `GET /products/:slug`                                                      | Public               |
| `/categories`   | Category tree                                    | `GET /categories`, `GET /categories/:slug`                                                  | Public               |
| `/collections`  | Editorial collections                            | `GET /collections/:slug`                                                                    | Public               |
| `/search`       | Full-text search and suggestions                 | `GET /search?q=`, `GET /search/suggest?q=`                                                  | Public               |
| `/inventory`    | Availability for display                         | `GET /inventory/availability?sku=`                                                          | Public (coarse)      |
| `/wishlist`     | Saved items                                      | `GET /wishlist`, `POST /wishlist/items`, `DELETE /wishlist/items/:variantId`                | Customer             |
| `/cart`         | Bag (guest via signed cookie, merged on sign-in) | `GET /cart`, `POST /cart/items`, `PATCH /cart/items/:id`                                    | Public / customer    |
| `/checkout`     | Server-priced quote, reservation, order creation | `POST /checkout/quote`, `POST /checkout` (Idempotency-Key)                                  | Customer             |
| `/orders`       | Order history and actions                        | `GET /orders`, `GET /orders/:orderNumber`, `POST /orders/:id/cancel`                        | Customer             |
| `/payments`     | Razorpay order and verification, webhook         | `POST /payments/razorpay/order`, `POST /payments/razorpay/verify`, `POST /payments/webhook` | Customer / signature |
| `/shipping`     | Serviceability, rates, tracking webhook          | `GET /shipping/serviceability?pincode=`                                                     | Public / signature   |
| `/reviews`      | Verified-purchase reviews                        | `GET /products/:id/reviews`, `POST /reviews`                                                | Public / customer    |
| `/coupons`      | Validate a code against the cart                 | `POST /coupons/validate`                                                                    | Customer             |
| `/content`      | Homepage and editorial blocks                    | `GET /content/homepage`                                                                     | Public               |
| `/admin`        | All back-office operations                       | `/admin/products`, `/admin/orders`, `/admin/inventory`, `/admin/audit-logs`                 | Admin roles          |

The contracts for each group are written in the phase that implements it, and this document is updated in the same change.
