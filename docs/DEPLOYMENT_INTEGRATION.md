# AYRA Vercel deployment integration

The deployment uses two Vercel projects and one MongoDB Atlas replica set. The API project uses the backend repository root. The frontend project builds both applications from the frontend repository, serving the storefront at `/` and AYRA Operations at `/admin`.

- [Storefront](https://jwellery-frontend-azure.vercel.app)
- [AYRA Operations](https://jwellery-frontend-azure.vercel.app/admin)
- [API liveness](https://jwellery-backend-murex.vercel.app/api/v1/health)

## Vercel project settings

The API project's `vercel.json` sets `framework: null`. It rewrites requests to the exported Node handler in `api/index.js`. The hosted handler awaits the Express response and reuses initialized state in a warm instance. Local `npm start` uses the standalone listener. Both use the lockfile and Node 24.

The existing storefront project uses the Vite preset, Node 24.x, Root Directory `client` and “Include source files outside of the Root Directory”. Use `npm ci --prefix .. --include=dev` to install, `npm --prefix .. run build:unified` to build and `dist` for the output. The alternative existing repository-root configuration uses `npm ci --include=dev`, `npm run build:unified` and `client/dist`. Keep `VITE_SITE_ORIGIN=https://jwellery-frontend-azure.vercel.app` and `VITE_API_BASE_URL` unset or `/api/v1`. Each configuration proxies browser `/api/*` requests before routing either application shell. [Vercel monorepos](https://vercel.com/docs/monorepos/monorepo-faq) · [Vercel external rewrites](https://vercel.com/docs/routing/rewrites)

Configure the following in the **Production** environment of the API project and then redeploy. These values apply at runtime.

| Key                                 | Production value                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`                          | `production`                                                                                                                                           |
| `MONGODB_URI`                       | Secret Atlas SRV URL from a dedicated runtime credential scoped to the explicit `ayra_production` database. Preserve Atlas TLS and connection options. |
| `CLIENT_ORIGIN`                     | `https://jwellery-frontend-azure.vercel.app`                                                                                                           |
| `ADMIN_ORIGIN`                      | `https://jwellery-frontend-azure.vercel.app`                                                                                                           |
| `CATALOGUE_MEDIA_ORIGINS`           | Comma-separated HTTPS asset origins after approval.                                                                                                    |
| `AUTH_ADMIN_TOTP_KEY`               | Secret from secure enrollment. Administrator login requires this and a verified, enrolled operator.                                                    |
| `AUTH_CUSTOMER_SESSION_TTL_SECONDS` | `86400` (default, 24 hours).                                                                                                                           |
| `AUTH_ADMIN_SESSION_TTL_SECONDS`    | `14400` (default, 4 hours).                                                                                                                            |
| `LOG_LEVEL`                         | `info` or the approved structured log level.                                                                                                           |
| `TRUST_PROXY`                       | Defaults to zero. Verify forwarded-IP behavior through both Vercel projects before selecting trusted hops or defining a shared ingress rate limit.     |

Use bare HTTPS origins without paths or trailing slashes. Store credentials and TOTP material in the deployment secret store. Production and preview values apply independently, so a preview alias needs a separate isolated configuration before using authenticated features. Keep the build's `VITE_SITE_ORIGIN` tied to the approved storefront alias and indexing and structured data offers gated by owner decisions.

Review database network access for the selected Vercel region and connectivity feature. Do not assume a cold worker has a stable outbound address or that localhost-to-Atlas success proves cloud access. If MongoDB reachability fails after environment validation, use an owner-approved network path. Treat any need for paid static networking as an infrastructure decision rather than opening Atlas to the internet. Use a separate index operator, run `scripts/prepare-storage.mjs --plan ayra_production`, review the explicit `--apply` step and re-run the plan. Direct inspection on 2026-12-11 confirmed all 37 declared schema indexes and `catalogue_write_control` are already `present` on `ayra_production` (an earlier check showed `pending` only because local `.env` pointed at an empty `jewellery_dev` database). See [database index review](./DATABASE_INDEX_REVIEW.md).

## Initial administrator provisioning

After `AUTH_ADMIN_TOTP_KEY` is generated (32 random bytes encoded as `base64url`) and stored in Vercel Secrets, provision the initial administrator interactively over a private terminal targeting `ayra_production`:

```bash
MONGODB_URI="<ayra_production SRV URI>" \
AUTH_ADMIN_TOTP_KEY="<32-byte base64url key>" \
node scripts/provision-admin.mjs --database ayra_production --email "<admin-email>" --name "<Full Name>"
```

The script reads the 15–128 character passphrase without terminal echo (refusing `--password` flags), verifies authentication indexes exist, seals a random 20-byte TOTP seed bound to `publicId`, refuses duplicate emails, and prints the one-time Base32 secret and `otpauth://` URI once. Scan it into an authenticator app and clear terminal scrollback.

## Verification order

1. Save the two matching Production origins and deploy the backend commit containing shared-origin support. Confirm JSON HTTP 200 at the direct API's `/api/v1/health`, `/api/v1/ready`, `/api/v1/ready/writes` and `/api/v1/products?pageSize=1`. An empty approved catalogue returns an empty result page.
2. Deploy the unified frontend commit on the existing storefront project. Repeat the API checks through its HTTPS origin and verify `/admin/login`, an admin deep link and private-path `noindex, nofollow` and `no-store` headers.
3. From one browser, use a verified customer and a TOTP-enrolled administrator. Verify login, reload, logout, independent sessions and CSRF. The customer cookie is `__Host-ayra_session`. The admin uses `__Host-ayra_admin_session` with `X-Ayra-Session: admin` on shared authentication endpoints. Admin APIs validate the stored administrator role. Both cookies are host-only, Secure, HttpOnly and SameSite=Lax. The shared origin means both applications rely on the same CSP and XSS protections. Verify inventory writes and idempotency against expressly designated fixture records and keep commercial features fail-closed.
4. After the owner approves catalogue records, verify taxonomy pages, price and stock visibility, search and product details with those records. See the [demonstration release checklist](./DEMO_CATALOGUE_APPROVAL.md).

See the [deployment audit](./VERCEL_DEPLOYMENT_AUDIT.md) for observed hosted responses, runtime limits and the remaining Phase 21 blockers.
