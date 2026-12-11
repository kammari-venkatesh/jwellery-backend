# Phase 16 inventory architecture

Inventory is one balance per variant. `availableStock` represents unreserved units. `reservedStock` represents units held by a later checkout workflow. `totalStock = availableStock + reservedStock`. Both stored values and their sum must remain non-negative safe integers. `stockStatus` describes the inventory balance only. Public orderability additionally requires published product and variant states and a sale-enabled variant.

## Admin adjustments

Read one variant at `GET /api/v1/admin/inventory/:variantId` or page balances under `GET /api/v1/admin/inventory`. A known variant with no inventory reports zero and `initialized: false`. Archived variants remain accessible for stock reconciliation. Public reads never expose counts or operator data.

Submit an adjustment using a new key for each intentional action. Retry a transport failure with the same key and exact payload.

```http
POST /api/v1/admin/inventory/public-variant-identifier/adjustments
Origin: https://admin.example.com
Idempotency-Key: stock-adjustment-example-1
Content-Type: application/json

{"delta":-2,"reason":"Physical recount"}
```

The key is 8–128 ASCII letters, digits or `._:-`. The delta is a nonzero safe integer and the reason is required (up to 300 characters). The authenticated administrator supplies the actor ID by session. A signed adjustment changes available stock only. MongoDB checks the proposed bounds with exact BSON integer arithmetic. The transaction writes the balance, last adjustment and a replay receipt together. A negative adjustment on absent or insufficient stock returns `409 STOCK_CONFLICT` without changing the balance. Concurrent adjustments use MongoDB conflict retries. A newly initialized balance also participates in the same transaction.

A key is unique per administrator. An identical retry returns the recorded result, and a different variant or payload returns 409. Receipts have a minimum seven-day replay horizon with TTL cleanup afterward. They are not a permanent audit log. Retain the most recent adjustment summary on the balance. Review operational history and retention needs before launch. Do not retry an uncertain adjustment after the replay window without inspecting the current balance.

## Commerce validation

`validateCartLines(lines)` is an internal read-only service. Inputs are public `productId` and `variantId` plus positive integer quantity. It validates catalogue publication and taxonomy, stored product–variant relationships, the variant sale flag, and observed available units. Duplicate variants are evaluated against the summed requested quantity. It returns canonical line identities, current `unitPricePaise`, available quantity, line status and a safe integer merchandise subtotal for accepted lines. The result is a point-in-time quote without an inventory hold.

Phase 17 can use the validation to merge matching variants within approved limits and re-price during checkout. It must reserve stock atomically within the later checkout flow. This phase creates no orders, reservations, expiry worker, payment adjustments or fulfilment events.
