# AYRA Vercel deployment integration

The deployment uses three Vercel projects and a MongoDB Atlas replica set. The API project points to the backend repository root. The storefront and admin projects point to `client` and `admin` respectively in the frontend repository, with workspace source outside the project root included at build time. Use the Vite preset and `dist` relative to each frontend root. [Vercel monorepos](https://vercel.com/docs/monorepos/monorepo-faq)

- Storefront production alias verified on 2026-12-11. [AYRA storefront](https://jwellery-frontend-azure.vercel.app)
- API production alias verified on 2026-12-11. [AYRA API](https://jwellery-backend-murex.vercel.app/api/v1/health)
- Separate admin project and its public hostname are pending at this audit. Select an eligible Vercel team and its existing plan when preparing the project. Vercel Hobby is limited to personal or non-commercial use. [Vercel terms](https://vercel.com/legal/terms#hobby-plan)

## Vercel project settings

The API project's `vercel.json` sets `framework: null`. It rewrites requests to the exported Node handler in `api/index.js`. The hosted handler awaits the Express response and reuses initialized state in a warm instance. Local `npm start` uses the standalone listener. Both use the lockfile and Node 24.

Both frontend configurations rewrite browser `/api/*` requests to the API origin. Keep the API base unset or relative (`/api/v1`) at build time. The storefront's Content Security Policy uses `connect-src 'self'`, so an absolute API-host override would fail the policy. Keep the proxy before the SPA fallback. For a storefront project building from the repository root, keep the root routing config aligned with `client/vercel.json`. [Vercel external rewrites](https://vercel.com/docs/routing/rewrites)

Configure the following in the **Production** environment of the API project and then redeploy. These values apply at runtime.

| Key                       | Production value                                                                                                                                       |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`                | `production`                                                                                                                                           |
| `MONGODB_URI`             | Secret Atlas SRV URL from a dedicated runtime credential scoped to the explicit `ayra_production` database. Preserve Atlas TLS and connection options. |
| `CLIENT_ORIGIN`           | `https://jwellery-frontend-azure.vercel.app`                                                                                                           |
| `ADMIN_ORIGIN`            | Verified exact HTTPS origin of the separate AYRA admin Vercel project.                                                                                 |
| `CATALOGUE_MEDIA_ORIGINS` | Comma-separated HTTPS asset origins after approval.                                                                                                    |
| `AUTH_ADMIN_TOTP_KEY`     | Secret from secure enrollment. Administrator login requires this and a verified, enrolled operator.                                                    |
| `LOG_LEVEL`               | `info` or the approved structured log level.                                                                                                           |
| `TRUST_PROXY`             | Defaults to zero. Verify forwarded-IP behavior through both Vercel projects before selecting trusted hops or defining a shared ingress rate limit.     |

Use bare HTTPS origins without paths or trailing slashes. Store credentials and TOTP material in the deployment secret store. Production and preview values apply independently, so a preview alias needs a separate isolated configuration before using authenticated features. Keep the build's `VITE_SITE_ORIGIN` tied to the approved storefront alias and indexing and structured data offers gated by owner decisions.

Review database network access for the selected Vercel region and connectivity feature. Do not assume a cold worker has a stable outbound address or that localhost-to-Atlas success proves cloud access. If MongoDB reachability fails after environment validation, use an owner-approved network path. Treat any need for paid static networking as an infrastructure decision rather than opening Atlas to the internet. Use a separate index operator, run `scripts/prepare-storage.mjs --plan ayra_production`, review the explicit `--apply` step and re-run the plan. See [database index review](./DATABASE_INDEX_REVIEW.md).

## Verification order

1. Deploy the existing admin app separately and record its actual production HTTPS origin. Apply both origins to the API project and redeploy. Confirm JSON 200 at the direct API's `/api/v1/health`, `/api/v1/ready`, `/api/v1/ready/writes` and `/api/v1/products?pageSize=1`. Empty results are normal for an empty approved catalogue.
2. Repeat through each Vercel frontend. Verify same-origin proxy requests preserve the Origin, request ID, Set-Cookie and no-store headers needed by authentication. Check the storefront's page title, CSP and private-path headers.
3. Use an actually verified customer and an enrolled admin. In a fresh browser, verify sign-in, reload, logout, role isolation and blocked CSRF. Verify inventory writes and idempotency only against expressly designated fixture records. Keep payment and commercial order flows disabled.
4. After the owner approves catalogue records, verify taxonomy pages, price and stock visibility, search and product details with those records. See the [demonstration release checklist](./DEMO_CATALOGUE_APPROVAL.md).

See the [deployment audit](./VERCEL_DEPLOYMENT_AUDIT.md) for observed hosted responses, runtime limits and the remaining Phase 21 blockers.
