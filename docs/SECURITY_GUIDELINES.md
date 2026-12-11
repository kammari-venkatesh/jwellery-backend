# Security Guidelines

> Phase 00 includes only foundational controls. **The platform is not production-secure yet.** Helmet and CORS are a baseline, not a security posture. Authentication, authorization and CSRF controls are implemented in Phase 15. Payment verification and launch controls remain pending.

## 1. Implemented in Phase 00

| Control                | Where                                 | Notes                                                                                                                                                                        |
| ---------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Environment validation | `backend/src/config/env.js`           | Fails fast. Errors name variables, never values. Production requires `MONGODB_URI` and **https** origins                                                                     |
| Security headers       | Helmet defaults                       | CSP, HSTS, nosniff, frame-options and more. `x-powered-by` disabled                                                                                                          |
| CORS allow-list        | `middlewares/cors.js`                 | Exact `CLIENT_ORIGIN` / `ADMIN_ORIGIN`. Other browser origins get `403 CORS_REJECTED`. `credentials: true` for future cookies                                                |
| Body size limit        | `express.json({ limit })`             | Default 100 kB → `413`                                                                                                                                                       |
| Rate limiting          | `middlewares/rateLimiter.js`          | 300 req / 15 min / IP on `/api/v1` (probes exempt). In-memory: single instance only                                                                                          |
| Safe errors            | `middlewares/errorHandler.js`         | Generic message for unexpected errors. Stack logged server-side only                                                                                                         |
| Request IDs            | `middlewares/requestId.js`            | Incoming IDs accepted only if they match a strict pattern (no log injection)                                                                                                 |
| Log hygiene            | `utils/logger.js`, `requestLogger.js` | Request logs contain only id, method, URL and status. Pino `redact` for auth headers, cookies, password, token, secret, card fields. Mongo URIs redacted from error messages |
| Query safety           | `config/database.js`                  | Mongoose `sanitizeFilter` + `strictQuery`                                                                                                                                    |
| Secrets hygiene        | `.gitignore`, `.env.example`          | Real `.env*` ignored. No `VITE_` secrets. No payment or auth secrets introduced                                                                                              |

**Known limitations:** the rate limiter is per-process. `TRUST_PROXY` must be set correctly behind a proxy, or limits key on the proxy IP. Phase 14 excludes query strings from request logs. Keep secrets out of URL paths. Helmet's CSP targets the API's JSON responses. The frontends' CSP must be set by their hosting.

## 2. Authentication

Phase 15 uses revocable opaque sessions with Secure, HttpOnly, host-only cookies in production. Passwords are hashed with scrypt. Password recovery and email verification use hashed, single-use challenges. Administrator sign-in requires an enrolled MFA factor and an administrator origin. See the [authentication architecture and deployment requirements](AUTHENTICATION_ARCHITECTURE.md).

## 3. CSRF

Phase 15 uses exact Origin checking for authentication mutations and SameSite cookies. Preserve the trusted allowlist on future cookie-authenticated writes. Deploy distinct storefront and admin hosts under same-origin proxies and review new cross-site flows. GET requests do not change state.

## 4. Authorization

Use the authenticated identity, role guard and service ownership filters. Return 404 for missing or non-owned customer resources. A future administrator route requires explicit authorization. Significant operational changes need an audit trail.

## 5. Input handling

- Validate params, query and body with Zod at the boundary. Use strict schemas, whitelisted sort and filter keys, and bounded string lengths.
- **NoSQL injection:** never pass raw request objects into queries. `sanitizeFilter` is defence in depth, not the primary control.
- **XSS:** React escapes output by default. `dangerouslySetInnerHTML` is banned except for sanitised CMS content (DOMPurify with an allow-list). Store rich text as structured blocks, not raw HTML. Build a strict CSP for the storefront and admin at hosting level.
- **Open redirects:** redirect targets come from an allow-list of relative paths.

## 6. Payments (planned, Phase 17)

- Razorpay order created **server-side** with a server-computed amount.
- Verify `razorpay_signature` (HMAC-SHA256 of `order_id|payment_id` with the key secret) on the client callback, and verify `X-Razorpay-Signature` on webhooks against the **raw body** with the webhook secret, using constant-time comparison.
- Webhooks are idempotent (unique event ID). The amount and currency must match the order. Order state changes only from verified events.
- No card data touches our systems (PCI scope stays with Razorpay). Test and live keys are separate, and live keys exist only in production secrets.

## 7. File uploads (planned)

Admin only. Signed direct uploads to Cloudinary with a server-issued signature, MIME and extension allow-lists (jpeg, png, webp, avif, mp4), size caps, EXIF stripping, no SVG uploads (script risk), and generated filenames.

## 8. Secret management

- Secrets only in environment or secret-manager variables (hosting provider or cloud secret manager). Never in the repository, images or `VITE_` variables.
- Separate credentials per environment. Least-privilege MongoDB users (app user: readWrite on its database only).
- Rotate on staff changes or suspected exposure. `.env.example` documents names only.
- CI uses no production secrets.

## 9. Audit logging and monitoring

- Append-only admin audit log (see DATABASE_DESIGN.md).
- Structured logs with `requestId`, shipped to a log service (to choose). Alerts on 5xx rate, readiness failures and webhook signature failures.
- Error monitoring (e.g. Sentry) with PII scrubbing.

## 10. Data privacy

- Applicable law: India's Digital Personal Data Protection Act 2023. Collect the minimum, record purpose and consent (marketing consent kept separately per channel), and support access, correction and erasure (anonymise while keeping statutory records).
- Never log PII beyond what is needed (no full addresses or phone numbers in logs). Mask emails in admin lists where possible.
- Privacy policy, cookie notice and retention schedule are business deliverables (Phase 13).

## 11. Dependency and supply-chain security

- A lockfile per project (`frontend/`, `backend/`) and `npm ci` in CI. Lifecycle install scripts are gated by npm's allow-list (`npm install-scripts`).
- `npm audit` in CI (planned as a non-blocking report first), plus Dependabot or Renovate (to enable once a remote repository exists).
- Add dependencies only with a stated reason (DECISIONS.md for anything significant). Prefer the platform: Node's `--env-file` instead of dotenv, and `crypto.randomUUID` instead of a uuid package.

## 12. Pre-launch security checklist (Phase 20)

Threat model review · authentication/authorization tests including IDOR cases · CSRF tests · storefront/admin CSP · TLS and HSTS preload decision · shared rate-limit store · webhook replay tests · secret rotation drill · backup/restore drill · `npm audit` clean or risk-accepted · OWASP ASVS L2 spot check · penetration test if budget allows.

## 13. Phase 00 closure security review (2026-12-10)

| Area                    | Finding                                                                                                                                  | Evidence                                                              |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Environment validation  | OK. **Hardened:** production now also requires https `CLIENT_ORIGIN`/`ADMIN_ORIGIN`                                                      | `env.test.js` (17 tests)                                              |
| Secret redaction        | OK. **Hardened:** the unexpected-error log now redacts MongoDB URI credentials in message and stack (it previously logged the raw error) | `app.api.test.js` redaction test. Live run: password absent from logs |
| CORS                    | Exact allow-list. Unknown origin → 403 with no CORS headers. Preflight allowed for configured origins                                    | 4 API tests                                                           |
| Body limits             | 100 kB default → 413. Malformed JSON → 400                                                                                               | 2 API tests                                                           |
| Rate limiting           | 429 with standard envelope. Probes exempt. **Limitation:** in-memory, per instance                                                       | 1 API test                                                            |
| Request ID validation   | Strict pattern. Unsafe input replaced with a UUID                                                                                        | 3 API tests                                                           |
| Error consistency       | Single envelope for 400/403/404/413/429/500/503                                                                                          | API tests                                                             |
| Production stack traces | Never in responses (any environment). Verified in production mode                                                                        | `production mode` test                                                |
| MongoDB connection      | URI only from env and never logged. `sanitizeFilter` + `strictQuery`. `autoIndex` off in production. Selection timeout and pool bounded  | live suite                                                            |
| Graceful shutdown       | Server closed before DB. Single run. Forced exit after the timeout                                                                       | unit + live tests                                                     |

**Production deployment limitations (still open):** no authentication, authorization or CSRF protection yet (Phase 15). The rate limiter needs a shared store before multi-instance deployment. `TRUST_PROXY` must match the real proxy chain. The storefront and admin CSP must be configured at hosting. Query strings are logged. Production MongoDB needs TLS (`mongodb+srv` enables it), a least-privilege database user and an IP access list. No dependency-update automation yet (no remote repository). `npm audit` reports 0 vulnerabilities as of 2026-12-10, which is a point-in-time result only.
