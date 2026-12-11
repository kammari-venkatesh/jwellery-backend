# AYRA Phase 17 API contract

**Implemented backend contract with sandbox and policy-gated routes.** Paths are under `/api/v1` and follow the existing success, error and request ID envelopes. Private responses use `Cache-Control: no-store`. Phase 15 cookies, exact Origin checks and role guards remain in force. Product and variant public IDs are opaque and all authoritative amounts are integer INR paise.

## Customer commerce and guest merge

| Method and path                                                | Body and response                                                                                                   |
| -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `GET /me/cart`                                                 | Current bag and revision, with current validation, unit prices, and merchandise subtotal                            |
| `POST /me/cart/items`                                          | `{ productId, variantId, quantity }`, add to the same variant line or insert it                                     |
| `PATCH /me/cart/items/:variantId`                              | `{ quantity }`, replace the quantity                                                                                |
| `DELETE /me/cart/items/:variantId`, `DELETE /me/cart`          | Remove one line or clear the bag                                                                                    |
| `GET /me/wishlist`, `PUT/DELETE /me/wishlist/items/:productId` | Product-level list and idempotent set changes                                                                       |
| `POST /me/cart/merge`                                          | `{ lines: [{ productId, variantId, quantity }] }` plus `Idempotency-Key`                                            |
| `POST /me/wishlist/merge`                                      | `{ productIds: [...] }` plus `Idempotency-Key`                                                                      |
| `GET/POST /me/addresses`, `PATCH/DELETE /me/addresses/:id`     | Own addresses. Fields match checkout: `fullName, mobile, line1, line2?, city, state, pinCode, country, isDefault?`. |

Customer session required. Mutations require the exact configured storefront Origin. Account routes require the reviewed commerce indexes on replica-set storage. A 503 from unprepared storage is an unavailable state and should not be shown as an empty account. Current compatibility limits are 10 units per variant, 50 bag lines and 200 saved products. Bag and wishlist responses report current unavailable or archived records. Shopping actions never reserve stock. Merge responses acknowledge accepted, adjusted and rejected entries with reasons and return canonical state. Keys are scoped by customer and endpoint. An identical canonical request replays its original acknowledgement and state revision during the minimum seven-day receipt window. A different request with the same key conflicts. Clear only confirmed units or saves for the still-current customer. Keep unrelated or concurrently updated guest data. If the receipt revision is stale, read the latest server state before rendering.

## Checkout and orders

| Method and path                                                              | Scope                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /checkout/validate` and `POST /checkout/quote`                         | Guest or customer. Body `{ lines, contact, deliveryAddress }` with identity/quantity only per line. Contact contains `fullName, email, mobile`. Address contains `line1, line2?, city, state, pinCode, country`. |
| `POST /orders`                                                               | Isolated sandbox only. Body `{ quoteId }` plus `Idempotency-Key`. Session or server-issued guest bearer binds the quote to the caller. Returns the public order ID and placement timestamp.                      |
| `GET /me/orders`, `GET /me/orders/:id`                                       | Authenticated owner history/detail, exact pagination for history                                                                                                                                                 |
| `GET /orders/:id`                                                            | Guest access only with the order's scoped Bearer capability. Response omits guest contact/address.                                                                                                               |
| `POST /orders/:id/payment`                                                   | Owner session or scoped guest credential. Sandbox creates/reuses a provider intent.                                                                                                                              |
| `POST /payments/webhooks/:provider`                                          | Sandbox adapter verifies exact raw payload bytes before any JSON processing. Commercial provider unavailable.                                                                                                    |
| `POST /orders/:id/cancellation`, `POST /orders/:id/refund-request`           | Owner sandbox lifecycle only and policy constrained. Refund request records an intent and never moves funds.                                                                                                     |
| `GET /admin/orders`, `GET /admin/orders/:id`                                 | Administrator-only exact pagination, public-ID search and lifecycle filters, order-scoped detail                                                                                                                 |
| `POST /admin/orders/:id/reconcile`, `POST /admin/orders/reservations/expire` | Sandbox verified provider lookup and explicit expiry worker trigger                                                                                                                                              |
| `POST /admin/orders/:id/fulfilment`                                          | Explicit sandbox actions `prepare`, `ship`, `deliver`. Ship requires supplied carrier and tracking references.                                                                                                   |

Checkout validates live inventory, membership and pricing. Payable quotes in the isolated sandbox have explicit expiry and require an unchanged authoritative recalculation before placement. In production, shipping, tax and payment policies are unapproved. Quotes report known merchandise subtotal and validation results, with unknown charges and payable amount as `null` and a non-payable status. Commercial order creation, provider calls, shipping, cancellations and refunds remain blocked. A frontend success callback does not authorize payment.

Expected responses include `400 VALIDATION_ERROR`, `401 UNAUTHENTICATED`, `403 FORBIDDEN` or `CSRF_REJECTED`, `404 NOT_FOUND` for missing or non-owned resources, `409 COMMERCE_CONFLICT` for invalid transitions, stale quotes, stock contention or idempotency mismatches, and `503 SERVICE_UNAVAILABLE` for disabled capabilities.

## Storefront integration

- Bag responses use `data.cart { revision, lines, valid, merchandiseSubtotalPaise, currency, limits }`. Each line contains `productId`, `variantId`, `quantity`, `status`, `unitPricePaise` and `availableQuantity`. An unavailable line remains visible. Quantities returned to storefront callers are bounded by the 10-unit compatibility limit, while the backend evaluates eligibility against actual stock. The merchandise subtotal includes accepted lines only and is not the final amount.
- Wishlist responses use `data.wishlist { revision, items, limit }`. Each item contains `productId`, `addedAt`, `status` and the current public product summary or null. Sale availability and archival determine whether the UI can offer bag insertion.
- Guest bag merge adds `acknowledgements [{ productId, variantId, requestedQuantity, acceptedQuantity, status, reason }]` to its cart response. A conflicting ID group has `productId: null`. Wishlist merge adds `acknowledgements [{ productId, status, reason }]` to its wishlist response. `already-present` requires no second server insert. Make the request by explicit authenticated action and omit browser-only v2 storage fields and all price information.
- Commerce quantities are per variant in the bag and per product in the wishlist. Cart mutations never reserve stock. An empty read-only bag can report `valid: true` but checkout requires at least one line. An unavailable line remains visible so a customer can remove or reduce it.
- Merges can return HTTP 200 with rejected or adjusted entries. Keep rejected guest entries and subtract only the acknowledged quantity from an unchanged guest line. A wishlist `already-present` acknowledgement confirms that the customer already has the save. Reuse the exact key and canonical payload to retry, and refetch if a replayed revision predates current account state. Merge acknowledgements are specific to the customer that submitted the request.
- Address responses use `data { addresses, revision }`. The backend uses India-only checkout wire names. An omitted address field on PATCH is preserved. An explicit null on `line2` clears it. The default flag is derived from the single stored default ID. The backend requires no saved address for guest checkout.
- Checkout accepts optional `version: 1` and `deliveryOptionId`. Omit any preview payment object. The sandbox recognizes only its explicit test delivery option or a null/omitted option. `data.validation` returns current line results. `data.quote` includes `version`, `status`, `quoteId`, `expiresAt`, `totals`, `lines` and `blockers`. Status is `invalid`, `incomplete`, or sandbox-only `payable`. An invalid or incomplete checkout can return HTTP 200. Use the status, blocker codes and null payable field to disable placement. Merchandise subtotal is authoritative only for lines with status `available`. It excludes rejected lines and stays separate from shipping, tax, discounts and payable. The service does not provide a separate line subtotal field, so a storefront display can derive it from the approved line quantity and integer unit price for available lines.

## Additive display metadata for Phase 20B

| Response                                              | Additive fields                                                                                       |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /me/cart` → `data.cart.lines[]`                  | `display` and `variantDescription`                                                                    |
| `GET /me/wishlist` → `data.wishlist.items[]`          | `display`                                                                                             |
| `POST /checkout/validate` → `data.validation.lines[]` | `display` and `variantDescription`                                                                    |
| `POST /checkout/quote` → `data.quote.lines[]`         | `display` and `variantDescription`, including invalid, incomplete and isolated sandbox payable quotes |

- `display` is always present on the listed read entries. It is either `null` or `{ name: string, slug: string | null, image: { url: string, alt: string | null, role: "primary" } | null }`. `name` is nonempty. Use a link only when `slug` is present. The image is a primary HTTPS reference on a configured media origin. An absent or rejected primary yields `null` even when another image role exists. Media URLs with credentials, queries and fragments are excluded.
- `variantDescription` is always present on the listed bag or checkout lines. It is a plain-text string or `null`. It uses up to four groups of current public variant options ordered by finish, size, length in millimetres and then remaining labels. Groups and options are separated by `·`. An example is `polished · Size 2 · 40 mm · stone tone: blue`. SKU, internal IDs and raw option storage are excluded. A wishlist item stays product-level and has neither `variantId` nor `variantDescription`.
- The existing entry-level identifiers carry identity. `productId` and, on a line, `variantId` remain opaque strings. Keep the existing `status` for availability, including `quantity-unavailable`, `unavailable`, `removed` and the wishlist's `sold-out` and `archived`. Display data can exist when a publicly visible item is sold out or a variant has sales disabled. Availability and prices continue to come from the existing server fields.
- Bag and wishlist reads can show a name-only display for an existing owner record when an active or archived, non-demonstration product has a stored publication timestamp but is no longer resolvable as a public selection. In that case `slug`, `image`, and any line `variantDescription` are null. A missing record, a draft, a demonstration product or an unavailable record with no recoverable safe label returns `display: null`. Legacy wishlist `product` still carries the existing public summary or `null`. A name-only `display` does not make that product eligible for navigation or purchase.
- Checkout accepts arbitrary validated input IDs and therefore only returns display data for a currently visible product and a matching active variant, regardless of session. Unmatched or hidden selections return both fields as null. Checkout prices, stock limits, subtotal rules, and quote/order snapshots are unchanged.
- Bag and wishlist mutations and idempotent merge receipts retain their existing response shape. After a mutation, Phase 20B can retain display metadata for unchanged identities or refresh the corresponding GET if it needs current display data. Treat an absent field as a legacy response and explicit null as unavailable display data. These fields are never part of a write payload.

## Orders and administration

- Payable guest quotes add a scoped `guestToken` once. Send it in the Authorization header, never in URLs or logs. Customer quotes use their authenticated session. Placement returns `201 data.order { id, placedAt, sandbox }` for the first success and identical retries. A changed or consumed quote conflicts, with 404 possible after its TTL cleanup. History uses `meta { page, pageSize, totalItems, totalPages, hasNextPage }`. List payloads omit PII. Admin list also supports `id`, `orderState`, `paymentState`, `fulfilmentState`, `reservationState` and `reconciliationRequired` filters.
- Sandbox payment initiation returns `data.payment { provider, reference, sandbox }`. Sandbox webhooks use the exact raw JSON bytes and `X-Sandbox-Signature` only in tests. Reconciliation and callbacks return an outcome and duplicate marker. Reference, currency, amount, and current reservation are validated by the backend, with no trusted frontend success callback.
- Sandbox administrator cancellation and refund-request actions are also under `/admin/orders/:id/cancellation` and `/admin/orders/:id/refund-request`. The admin origin is required. A refund request records state only. Commercial order, provider, shipping, cancellation and refund operations are disabled pending business approval.

### What administrators can integrate now

On initialized storage, administrator reads are `GET /admin/orders` and `GET /admin/orders/:id`. Listing uses exact public order ID, the documented lifecycle filters and exact pagination. There is no free-text or customer-PII search. List summaries omit contact and delivery details. Detail is order-scoped and includes reservation state, provider reference when present, reconciliation reason and audit. Display an empty order history once an authorized read succeeds with no data.

Sandbox-only mutations are `POST /admin/orders/reservations/expire` and the order-specific `reconcile`, `fulfilment`, `cancellation` and `refund-request` actions. Fulfilment is a directed transition with `prepare`, `ship` and `deliver`. Shipping in the sandbox records supplied references only. These routes require an administrator session and the exact configured administrator Origin for mutations. The running service returns 503 for correctly formed, authorized requests to disabled actions even with prepared storage. Keep commercial action controls unavailable. A generic status PATCH, a real gateway or refund execution endpoint, carrier quotes and tracking integration, COD, and a commercial cancellation or returns workflow are pending.

### Example incomplete quote

The example uses synthetic catalogue data and illustrates the response in the running service when checkout policies are unavailable.

```json
{
  "version": 1,
  "status": "incomplete",
  "quoteId": null,
  "expiresAt": null,
  "totals": {
    "merchandiseSubtotalPaise": 1000,
    "shippingPaise": null,
    "taxPaise": null,
    "discountPaise": null,
    "payablePaise": null,
    "currency": "INR"
  },
  "blockers": ["SHIPPING_POLICY_PENDING", "TAX_POLICY_PENDING", "PAYMENT_PROVIDER_UNAVAILABLE"]
}
```

Consult the [commerce](COMMERCE_ARCHITECTURE.md), [order](ORDER_ARCHITECTURE.md), [reservation](INVENTORY_RESERVATION_ARCHITECTURE.md), [payment](PAYMENT_ARCHITECTURE.md) and [fulfilment](SHIPPING_FULFILMENT_ARCHITECTURE.md) notes for transition guards, migration, authorization and deployment.
