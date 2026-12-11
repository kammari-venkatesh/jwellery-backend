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
| `AUTH_ADMIN_TOTP_KEY`               | Optional secret retained for future reactivation. Current admin sign-in has no key dependency.                                                         |
| `AUTH_CUSTOMER_SESSION_TTL_SECONDS` | `86400` (default, 24 hours).                                                                                                                           |
| `AUTH_ADMIN_SESSION_TTL_SECONDS`    | `14400` (default, 4 hours).                                                                                                                            |
| `LOG_LEVEL`                         | `info` or the approved structured log level.                                                                                                           |
| `TRUST_PROXY`                       | Defaults to zero. Verify forwarded-IP behavior through both Vercel projects before selecting trusted hops or defining a shared ingress rate limit.     |

Use bare HTTPS origins without paths or trailing slashes. Store credentials and TOTP material in the deployment secret store. Production and preview values apply independently, so a preview alias needs a separate isolated configuration before using authenticated features. Keep the build's `VITE_SITE_ORIGIN` tied to the approved storefront alias and indexing and structured data offers gated by owner decisions.

Review database network access for the selected Vercel region and connectivity feature. Do not assume a cold worker has a stable outbound address or that localhost-to-Atlas success proves cloud access. If MongoDB reachability fails after environment validation, use an owner-approved network path. Treat any need for paid static networking as an infrastructure decision rather than opening Atlas to the internet. Use a separate index operator, run `scripts/prepare-storage.mjs --plan ayra_production`, review the explicit `--apply` step and re-run the plan. Direct inspection on 2026-12-11 confirmed all 37 declared schema indexes and `catalogue_write_control` are already `present` on `ayra_production` (an earlier check showed `pending` only because local `.env` pointed at an empty `jewellery_dev` database). See [database index review](./DATABASE_INDEX_REVIEW.md).

## Administrator provisioning

From the backend repository in a private macOS Terminal using zsh, run the production command as the authorized operator. Replace the username and display name arguments. Enter the production MongoDB URI at the hidden prompt, then enter and confirm a unique 15–128-character passphrase when the script prompts. The database credential needs the existing authentication reads and administrator insert access.

```zsh
(
  read -rs 'MONGODB_URI?Production MongoDB URI: '
  printf '\n'
  export MONGODB_URI
  export NODE_ENV=production MONGODB_DB_NAME=ayra_production
  export CLIENT_ORIGIN=https://jwellery-frontend-azure.vercel.app
  export ADMIN_ORIGIN=https://jwellery-frontend-azure.vercel.app
  node scripts/provision-admin.mjs --database ayra_production --username 'YOUR_USERNAME' --name 'YOUR_FULL_NAME'
)
```

The script checks the selected database and indexes, hashes the password with scrypt and refuses duplicate usernames without modifying existing accounts. The browser login uses the username and passphrase. TOTP and administrator email verification are inactive. Existing email-only administrator accounts require fresh username provisioning before their operators can use the new sign-in. No index or catalogue migration is needed.

### Rotate an administrator password

Use the same private Terminal and database environment shown above. Replace the last command with the following command and enter the replacement passphrase at both hidden prompts.

```zsh
node scripts/provision-admin.mjs --database ayra_production --rotate-password --username admin
```

Rotation updates the existing administrator's scrypt hash and increments the authentication version in one database write. The old password and all prior sessions for that administrator lose access. The operator credential needs update access to the authentication user collection. For a local-only account, use the loopback configuration and include `--local-development`.

### Restrict hosted administrator access

Apply any network allowlist to both Vercel projects. The storefront rule must cover the admin page and proxied requests. The backend rule must independently cover direct access, including generated deployment URLs. Protect the admin namespace and realm-marked authentication requests, including login, session and logout. The shared customer authentication endpoints and catalogue must stay public.

Confirm that requests from outside the allowlist are denied at the firewall, that the operator can still reach the admin page and API through the storefront, and that an anonymous request to the direct API stays blocked by the firewall. Test both projects before relying on the controls. Vercel Hobby's Standard Deployment Protection leaves production domains public. [WAF custom rules](https://vercel.com/docs/vercel-firewall/vercel-waf/custom-rules) · [Deployment Protection](https://vercel.com/docs/deployment-protection)

### Local development

Use a running loopback replica set and an isolated `ayra_admin_dev` database. Start the backend from the same terminal after provisioning so it uses that database and the default local admin origin. If you already set a conflicting database name or origins in your shell, use a fresh terminal or set the local values explicitly.

```zsh
export NODE_ENV=development MONGODB_DB_NAME=ayra_admin_dev
export MONGODB_URI='mongodb://127.0.0.1:27017/ayra_admin_dev'
export CLIENT_ORIGIN=http://localhost:5173 ADMIN_ORIGIN=http://localhost:5174
node scripts/prepare-storage.mjs --apply ayra_admin_dev
node scripts/provision-admin.mjs --database ayra_admin_dev --local-development --username admin --name 'Local Operations'
npm run dev
```

Enter the requested local development password at the hidden prompts. From the frontend repository run `API_PROXY_TARGET=http://localhost:5001 npm run dev:admin`, then open `http://localhost:5174/login`. The stored account is development-only, and serverless execution never enables development credentials. Use the same hostname when opening the UI so its Origin matches the backend configuration.

## Verification order

1. Save the two matching Production origins and deploy the backend commit containing shared-origin support. Confirm JSON HTTP 200 at the direct API's `/api/v1/health`, `/api/v1/ready`, `/api/v1/ready/writes` and `/api/v1/products?pageSize=1`. An empty approved catalogue returns an empty result page.
2. Deploy the unified frontend commit on the existing storefront project. Repeat the API checks through its HTTPS origin and verify `/admin/login`, an admin deep link and private-path `noindex, nofollow` and `no-store` headers.
3. From one browser, use a verified customer and a privately provisioned administrator. Verify login, reload, logout, independent sessions and CSRF. The customer cookie is `__Host-ayra_session`. The admin uses `__Host-ayra_admin_session` with `X-Ayra-Session: admin` on shared authentication endpoints. Admin APIs validate the stored administrator role. Both cookies are host-only, Secure, HttpOnly and SameSite=Lax. The shared origin means both applications rely on the same CSP and XSS protections. Verify inventory writes and idempotency against expressly designated fixture records and keep commercial features fail-closed.
4. After the owner approves catalogue records, verify taxonomy pages, price and stock visibility, search and product details with those records. See the [demonstration release checklist](./DEMO_CATALOGUE_APPROVAL.md).

See the [deployment audit](./VERCEL_DEPLOYMENT_AUDIT.md) for observed hosted responses, runtime limits and the remaining Phase 21 blockers.
