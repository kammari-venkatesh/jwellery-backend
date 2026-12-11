# AYRA payment adapter and reconciliation

Commercial payment remains blocked. The running backend wires no provider and rejects payment initiation and webhooks. Razorpay is a candidate, and no gateway or SDK is installed. The sandbox is injected only into a test app with a direct isolated test database. It uses explicit synthetic amounts and test-only HMAC credentials. The simulated lifecycle is not provider certification.

## Adapter boundary

The adapter supports `initiate({ id, amountPaise, currency })` with the public order ID as provider idempotency input, `verifyWebhook(rawBytes, signature)` returning a canonical event, `lookup(reference)` for verified provider status, and `requestRefund` as an unavailable capability. Future real adapters must verify event authenticity and authoritative order/intent data according to the approved provider. Creation and lookup happen outside MongoDB's transaction retry callback. Verified event application runs inside the transaction. A successful browser callback cannot mark payment paid.

Webhook routing reads exact application/json bytes before the JSON middleware. Sandbox verification compares the HMAC in constant time, then parses an allowlisted event schema. Initiation stores a provider/order reference only after ownership, order state and reservation checks. The event resolves the provider/reference pair in storage and requires exact amount and currency to confirm. The backend stores no card numbers, bank data, PINs, gateway credentials, raw webhook payloads or bearer credentials.

## Event handling

A unique provider/event ID and canonical payload fingerprint prevent duplicate processing. Reusing an event ID with a conflicting payload returns 409. Unknown event kinds are recorded and ignored. When a verified event arrives before its intent reference is persisted it is recorded as unmatched. A verified retry or administrator lookup can apply it once the association exists. Provider lookup uses the same event processor and must return a matching reference. Reservation commit, order confirmation and event receipt share one transaction so a failed write remains retryable.

Out-of-order failures cannot downgrade a verified payment. A prior failure and subsequent valid success can confirm an unexpired hold. A currency/amount mismatch, late success or unresolved discrepancy is recorded for administrative reconciliation. Existing paid status is preserved if a later event conflicts with it. Reconciliation-required orders do not enter fulfilment. Manual resolution and settlement policy need owner approval.

The sandbox stores an eligible refund request without moving funds. Upstream refund initiation, provider idempotency and unique refund references, asynchronous refund reconciliation, partial refunds and verified returns all require approved policies and a real provider review.
