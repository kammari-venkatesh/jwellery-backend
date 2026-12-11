# Deployment Plan

**Status: PLAN.** Nothing has been deployed, and no hosting accounts or paid services have been created. Provider choices are pending (see PROJECT_REQUIREMENTS.md).

## 1. Target topology (recommended)

```text
                 ┌──────────── CDN / edge (TLS, caching, compression) ────────────┐
www.<brand>.com  │ /*  → client static build (frontend/client/dist)                         │
                 │ /api/* → API service                                             │
admin.<brand>.com│ /*  → admin static build (frontend/admin/dist), access-restricted         │
                 │ /api/* → API service                                             │
                 └──────────────────────────────────────────────────────────────────┘
API service: Node 24 container(s) behind a load balancer → MongoDB Atlas (replica set, India region)
```

- **Same-origin `/api` routing** keeps cookies first-party, avoids CORS preflights, and matches the relative `VITE_API_BASE_URL=/api/v1`. CORS stays configured as a guard.
- Each frontend deploys independently (separate build and release). The API deploys independently, with backward-compatible changes within `/api/v1`.
- SPA hosting must rewrite unknown paths to `index.html`, while `/api/*` and real assets are excluded.

## 2. Environments

| Env         | Frontends                    | API                                                       | Database                                                         |
| ----------- | ---------------------------- | --------------------------------------------------------- | ---------------------------------------------------------------- |
| development | Vite dev servers (5173/5174) | `node --watch` (5001)                                     | local or Atlas dev cluster, `jewellery_dev`                      |
| test / CI   | built in CI                  | in-process via Supertest. Real process without DB for e2e | none (mocked). Disposable MongoDB later                          |
| staging     | preview builds, `noindex`    | staging API                                               | separate Atlas project, `jewellery_staging`, fictional data only |
| production  | release builds               | production API                                            | Atlas production project, `jewellery_prod`, backups + PITR       |

## 3. Configuration and secrets

- API config comes from environment variables validated at start-up (`backend/.env.example`). In production: `NODE_ENV=production`, `MONGODB_URI` (required), exact HTTPS `CLIENT_ORIGIN`/`ADMIN_ORIGIN`, `TRUST_PROXY` equal to the real proxy hop count, and `LOG_LEVEL=info`.
- Secrets live in the host's secret manager, never in images or the repository.
- Frontend `VITE_*` values are build-time and public.

## 4. Release process (planned)

1. A PR runs CI (lint, format, unit/API tests, builds, browser smoke tests).
2. Merge to `main` → build artefacts → deploy to **staging** automatically (to be enabled after approval).
3. Smoke-test staging (health and readiness, e2e against the staging URL).
4. Manually approved promotion to production. The orchestrator gates traffic on `/api/v1/ready`.
5. Rollback = redeploy the previous artefact. Database migrations must be backward compatible (expand → migrate → contract).

**Phase 00 CI deliberately has no deploy job.**

## 5. Runtime operations

- **Probes:** liveness `/api/v1/health`, readiness `/api/v1/ready` (503 removes the instance from rotation).
- **Graceful shutdown:** `SIGTERM` → stop accepting connections → drain → close MongoDB → exit within `SHUTDOWN_TIMEOUT_MS` (10 s default). The platform's termination grace period must exceed this.
- **Scaling:** stateless API. Before running more than one instance, move rate limiting to a shared store (Redis) and run background jobs (reservation expiry) on a single scheduler.
- **Logs:** JSON to stdout → log aggregation. **Monitoring:** uptime checks, 5xx alerts, error tracking.
- **Backups:** Atlas continuous backup with point-in-time restore. Quarterly restore drill.

## 6. SEO strategy for a client-rendered storefront

A Vite SPA serves an almost-empty HTML shell, and client-side metadata alone is **not sufficient** for production e-commerce SEO (social crawlers don't run JS, and search engines render late or partially). Plan:

| Need                                                                     | Approach                                                                                                                                        |
| ------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Per-page `<title>`, description, canonical, Open Graph and Twitter cards | Generated server-side for crawlable routes (see the rendering decision below). Client-side updates as a fallback                                |
| Structured data                                                          | JSON-LD: `Organization` + `WebSite` (sitewide), `Product` + `Offer` (price in INR, availability), `BreadcrumbList`, `CollectionPage`/`ItemList` |
| Canonical URLs                                                           | One canonical per product (`/products/<slug>`). Filters and sort use `?` params with canonical → base listing. No hash routing                  |
| `robots.txt`                                                             | Disallow `/cart`, `/checkout`, `/account`, `/search?`, and the whole admin host. Point to the sitemap                                           |
| XML sitemap                                                              | Generated by the API or a build job from active products, categories, collections and content pages. Split by type. `lastmod` from `updatedAt`  |
| Unavailable products                                                     | Out of stock: keep 200 with `availability: OutOfStock`. Permanently removed: 301 to the closest category, or 410                                |
| Social previews                                                          | Server-rendered OG tags and 1200×630 images (Cloudinary transformations)                                                                        |

**Rendering decision (Phase 20, recommended earlier):** evaluate, in order of effort:

1. **Build-time prerendering** of static routes (home, categories, content pages) plus **edge or server metadata injection** for product pages: a small server or edge function that fills `<head>` from the API before serving `index.html`.
2. **Vite SSR** (React `renderToPipeableStream`) for the storefront only, if dynamic content needs full HTML.

Next.js stays excluded. Whichever option is chosen must keep the client a Vite + React app.

## 7. Performance plan

- Fonts: WOFF2 subsets, already self-hosted. Phase 01 adds `preload` for the latin Marcellus and Inter 400 faces, plus fallback metric overrides (`size-adjust`, `ascent-override`) against CLS.
- Images: Cloudinary `f_auto,q_auto` (AVIF/WebP), `srcset`/`sizes`, explicit `width`/`height` or `aspect-ratio`, `loading="lazy"` except the LCP image (`fetchpriority="high"`).
- JS: route-level code splitting (`lazy` routes). Keep the initial bundle under a budget set in Phase 01 (currently ≈ 102 kB gzip, mostly React and React Router). Tree-shake Lucide imports.
- Caching: hashed assets `Cache-Control: public, max-age=31536000, immutable`. `index.html` `no-cache`. API catalogue reads with short `max-age` + `ETag`.
- Animation: transform and opacity only, reduced-motion aware, GSAP loaded lazily only where used.
- Targets (production, measured on real devices and field data later): **LCP ≤ 2.5 s, INP ≤ 200 ms, CLS ≤ 0.1.** These cannot be validated against the Phase 00 foundation screens.

## 8. Pending decisions

Hosting provider(s) for static assets and the API · domain names · MongoDB Atlas tier and region (Mumbai recommended) · CDN · log, monitoring and error-tracking vendors · Redis provider · SSR versus prerender + metadata injection.
