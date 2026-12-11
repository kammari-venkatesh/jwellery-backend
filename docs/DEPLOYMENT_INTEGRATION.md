# AYRA deployment integration

The public storefront at `https://jwellery-frontend.vercel.app` served HTML for the home page and its API paths. The GitHub revision serving that deployment used an unrestricted SPA rewrite. Express must be the upstream for `/api/v1/:path*`. A shell page or 200 with `text/html` is a failed API probe.

## Render and Atlas

The Render Blueprint requests one Free Node web service and uses the repository lockfile and Node 24. Production starts with `npm start`, uses Render's injected `PORT`, and gates deploy health on `/api/v1/ready/writes`. Free Render instances can sleep, and Free Atlas has shared compute and operational limits. Use this combination for integration verification. [Render free instances](https://render.com/docs/free) · [Atlas Free limits](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/)

Set these values in the Render dashboard:

| Key                       | Production value                                                                                                                                          |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                | `production`                                                                                                                                              |
| `MONGODB_URI`             | Secret Atlas SRV URI for a dedicated runtime user scoped to `ayra_production`. Set the database path explicitly. Retain Atlas TLS and connection options. |
| `CLIENT_ORIGIN`           | Exact approved HTTPS storefront origin, with no path or trailing slash                                                                                    |
| `ADMIN_ORIGIN`            | Exact distinct HTTPS origin of the separate admin Vercel project                                                                                          |
| `CATALOGUE_MEDIA_ORIGINS` | Approved comma-separated HTTPS asset origins once the owner has approved images                                                                           |
| `AUTH_ADMIN_TOTP_KEY`     | Optional secret from a secure enrollment procedure. Required when enabling administrator sign-in with a verified, enrolled administrator.                 |
| `LOG_LEVEL`               | `info`                                                                                                                                                    |
| `TRUST_PROXY`             | Defaults to zero. Measure and verify the actual Render and Vercel forwarding chain before changing the hop count.                                         |

Use Render's dashboard to obtain outbound CIDRs and allowlist only the needed ranges in Atlas. A temporary local Atlas entry for the index operator can be removed when the operator work is complete. Use a scoped runtime credential and a separate maintenance identity for index changes. Keep URIs, database passwords, TOTP seeds and keys inside private dashboard fields or the ignored local environment file. [Render outbound IP addresses](https://render.com/docs/outbound-ip-addresses)

The Atlas index promotion uses `scripts/prepare-storage.mjs --plan ayra_production`, an explicitly reviewed `--apply`, and then `--plan` again. The verification script checks authentication, catalogue and commerce storage. In production, a service without the required auth indexes exits during start.

## Vercel routing and admin

Keep two projects on the same frontend Git repository, using `client` and `admin` as their respective project roots. Build using the Vite preset and install with the workspace lockfile, keeping the repository's shared workspace available. Each application outputs `dist` relative to its root. The storefront's build retains the static SEO pages, robots policy, CSP and other headers in its Vercel routing configuration. Keep `VITE_API_BASE_URL` unset so browser calls remain same-origin at `/api/v1`. Configure `VITE_SITE_ORIGIN` using the approved storefront origin and keep indexing and structured data offers off until approved.

Once the actual Render service URL serves API JSON, put a rewrite from `/api/v1/:path*` to the actual Render HTTPS origin followed by `/api/v1/:path*` ahead of the SPA fallback in each app's `vercel.json`. Mirror storefront routing in the root config if the storefront project builds from repository root. Keep all current response headers. Use no browser redirect or client-side host override. Verify through the deployed domains that cookies survive the proxy and private endpoints remain uncached. [Vercel external rewrites](https://vercel.com/docs/routing/rewrites) · [Vercel monorepos](https://vercel.com/docs/monorepos)

## Smoke verification order

1. Directly against the actual Render service, confirm `/api/v1/health`, `/api/v1/ready`, `/api/v1/ready/writes`, and `/api/v1/products?pageSize=1` return 200 and JSON. Empty catalogue results at this step are expected for freshly prepared storage.
2. Through both Vercel projects, compare JSON/status, response request IDs, Origin restrictions and cache headers. Open storefront catalogue routes directly and on refresh to check SPA/static SEO and CSS.
3. After the owner approves catalogue records, verify each taxonomy, curated listing, search, known product detail and missing product. Use an existing test account with genuinely verified email for sign-in, session, bag and wishlist. Use provisioned TOTP for admin checks. Checkout must still be unavailable for commercial order placement.
4. Review the [demonstration release checklist](./DEMO_CATALOGUE_APPROVAL.md) before any import. Phase 17 commerce gates, shipping, tax, provider and email policies apply.

Vercel Hobby is limited to personal or non-commercial use. Confirm the existing team's eligibility for this business deployment. An eligible existing plan is required if the use is commercial. [Vercel terms](https://vercel.com/legal/terms#hobby-plan)
