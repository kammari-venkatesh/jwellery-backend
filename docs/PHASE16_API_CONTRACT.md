# AYRA Phase 16 API contract

**Implemented Phase 16 contract for storefront and admin review.** Every endpoint below is relative to `/api/v1`. Use the existing `{ success, data, meta?, requestId }` and error envelopes. Authentication endpoints and cookies retain the Phase 15 contract.

## Public reads

| Method and path                       | Request                       | Response data                                            |
| ------------------------------------- | ----------------------------- | -------------------------------------------------------- |
| `GET /products`                       | Listing query below           | `{ items, facets }`                                      |
| `GET /search`                         | Same query, with nonempty `q` | Same listing data, defaults to relevance                 |
| `GET /products/:slug`                 | Canonical slug                | `{ product }` with detail and configured active variants |
| `GET /categories`                     | Pagination                    | `{ items }` of active root categories                    |
| `GET /categories/:slug`               | Root slug                     | `{ category }`                                           |
| `GET /categories/:slug/subcategories` | Root slug and pagination      | `{ items }` of active children                           |
| `GET /collections`                    | Pagination                    | `{ items }` of active collections                        |
| `GET /collections/:slug`              | Collection slug               | `{ collection }`                                         |

Use `/products?categoryScope=rings`, `subcategoryScope=bands`, or `collectionScope=signature` to lock route scope independently of selectable facets. Use `view=new-arrivals` or `view=bestsellers` for the curated views. A related-products shelf can request the current product's category with `excludeProductId` and a short page. An editorial bestseller rank comes from explicitly ranked products and carries no sales claim. The backend labels applicable result metadata with `rankingSource: "editorial"`. The curated `view=bestsellers` includes only ranked products. The default curated order and `sort=bestselling` put positive ranks in ascending order with public ID as the stable tie-breaker. A bestseller sort without the curated-view filter includes unranked products after ranked products in public-ID order. Legacy null values and absent ranks both count as unranked. An explicitly requested alternate sort can change the order of the curated view. A related shelf is category-based and makes no personalization claim.

Listing groups accept up to eight distinct values via repeated parameters or comma-separated values. Supported groups are `category`, `subcategory`, `collection`, `finish`, verified `material`, verified `stone`, `availability` (`in-stock`, `out-of-stock`), `occasion`, `gifting` and `tag`. Price uses inclusive `minPricePaise` and `maxPricePaise`. Groups combine with AND, values within one group combine with OR, and finish, price and availability criteria must match the same active variant. Facets count products once per value, retain the locked scope and search, and apply all groups except their own. Values include `{ value, label, count }` and the top 100 per group are returned. Availability facets describe matching active variants, so a mixed-stock product can count under both statuses. Empty values mean no filter. Search uses accent-folded, case-insensitive literal token matching across names, taxonomy, tags, descriptions and supported attributes. Sort values are `featured`, `newest`, `price-asc`, `price-desc`, `bestselling` and `relevance` (requires `q`).

Pagination returns `meta { page, pageSize, totalItems, totalPages, hasNextPage }`. Defaults are page 1 and 12 products. Bounds are 50 pages and 48 items per page. The exact count is computed before slicing, using the same filter and visibility rules. Public ID breaks listing sort ties. `totalPages` describes the full match count. `hasNextPage` honors the requestable page window.

Cards return `id`, `slug`, `name`, `category`, `subcategory`, `collections`, `image`, `priceFromPaise`, `priceToPaise`, `currency`, `availability`, `variantCount` and `featured`. Details add description, approved image references, tags, verified composition where available, separate finish, and `variants`. Each variant has `id`, `productId`, optional `sku`, `options { finish?, size?, lengthMm?, other }`, `pricePaise`, `currency`, `availability` and `images`. Identifiers are opaque strings. Membership comes from the stored product reference. Prices are authoritative non-negative safe integers in INR paise. Publication and stock are independent. An active product can be shown sold out. Missing stock or disabled sales never make a variant orderable. No MongoDB IDs, reservation quantities or audit notes are public. Examples of identifier spelling never establish a membership rule.

## Administrator management

All admin routes require a valid administrator session. Browser reads reject other origins. Writes require the exact configured admin Origin and the existing JSON and rate-limit controls. Administrative responses are not cached.

| Resource      | Methods and paths                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------------------- |
| Products      | `GET/POST /admin/products`, `GET/PATCH /admin/products/:id`                                                      |
| Variants      | `GET/POST /admin/products/:id/variants`, `GET/PATCH /admin/products/:id/variants/:variantId`                     |
| Categories    | `GET/POST /admin/categories`, `GET/PATCH /admin/categories/:slug`                                                |
| Subcategories | `GET/POST /admin/categories/:slug/subcategories`, `GET/PATCH /admin/categories/:slug/subcategories/:subcategory` |
| Collections   | `GET/POST /admin/collections`, `GET/PATCH /admin/collections/:slug`                                              |
| Inventory     | `GET /admin/inventory`, `GET /admin/inventory/:variantId`, `POST /admin/inventory/:variantId/adjustments`        |

Create requests use explicit field allowlists and start in draft. Product write fields include slug, name, description, category and subcategory slugs, collection slugs, tags, finish, verified specification fields, image references and editorial flags. Variant writes accept option values, optional SKU, INR paise, image references, and a sale-enabled flag on updates. Taxonomy writes accept slug, name, description, images and display order. PATCH uses `status: active|archived` for transitions. Published slugs stay stable. Archive is terminal. There are no hard-delete endpoints. Product publication requires valid active taxonomy, at least one active configured variant and one approved primary product image. Demonstration records stay unpublished. HTTPS media references use an operator-approved origin list, with alternative text and explicit primary role. The API will not fetch those URLs.

Inventory adjusts available units with `{ delta, reason }` and a required `Idempotency-Key` header. Delta is a nonzero safe integer. Responses include available, reserved, safe total, status, timestamp and last adjustment with administrator ID. Reserved units are untouched. Negative or overflowing results fail atomically. Repeating an identical adjustment with the same key replays its recorded result. Receipt retention and scope are in the [inventory architecture](INVENTORY_API_ARCHITECTURE.md). Product and variant IDs never come from inventory payloads.

Product and variant IDs may be omitted on creation to generate an opaque public UUID. To clear a nullable field such as subcategory or SKU, send JSON `null`. The optional `bestsellerRank` accepts a positive safe integer starting at 1. On create, omission and explicit `null` both create an unranked product. On PATCH, omission preserves the existing rank and explicit `null` clears it. MongoDB stores an unassigned rank as an absent field. Admin product detail and mutation responses return `bestsellerRank: null` for unassigned products. Admin list summaries and public product DTOs omit the numeric rank. Invalid values, including zero, negatives and fractions, return `400 VALIDATION_ERROR` with `body.bestsellerRank` field details. Updating `options` replaces the complete configured combination. Archiving a published variant requires another active variant or archiving its product first. Draft and archived products and variants remain visible in admin pages. Use the inventory endpoint to retrieve stock for a variant.

Expected errors include `400 VALIDATION_ERROR`, `401 UNAUTHENTICATED`, `403 FORBIDDEN` or `CSRF_REJECTED`, `404 NOT_FOUND`, `409 CATALOGUE_CONFLICT`, `409 STOCK_CONFLICT`, and `503 SERVICE_UNAVAILABLE`. Resource-specific codes use the existing shared envelope. Cart validation is an internal read service for Phase 17, with no orders, stock holds or payment operations.

## Example requests and responses

The examples use synthetic IDs and prices. An exact filtered listing can request:

```http
GET /api/v1/products?categoryScope=bands&finish=matte&finish=polished&minPricePaise=100&page=1&pageSize=12
```

```json
{
  "success": true,
  "data": {
    "items": [
      {
        "id": "synthetic-band",
        "slug": "synthetic-band",
        "name": "Fixture Band",
        "featured": false,
        "category": { "slug": "bands", "name": "Bands" },
        "subcategory": null,
        "collections": [],
        "image": null,
        "priceFromPaise": 100,
        "priceToPaise": 200,
        "currency": "INR",
        "availability": "in-stock",
        "variantCount": 2
      }
    ],
    "facets": { "finish": [{ "value": "matte", "label": "matte", "count": 1 }] }
  },
  "meta": { "page": 1, "pageSize": 12, "totalItems": 1, "totalPages": 1, "hasNextPage": false },
  "requestId": "example-request"
}
```

The response above shows one facet group for brevity. Empty groups return arrays. Admin product and variant creation can begin with these payloads:

```json
{
  "slug": "review-draft",
  "name": "Review draft",
  "description": "Draft description",
  "category": "bands"
}
```

```json
{
  "id": "opaque-preview-variant",
  "options": { "finish": "matte" },
  "pricePaise": 100,
  "currency": "INR"
}
```

Creation returns 201 and the resulting resource inside `data.product` or `data.variant`. Lifecycle errors use the shared envelope:

```json
{
  "success": false,
  "error": {
    "code": "CATALOGUE_CONFLICT",
    "message": "Published products require a primary image",
    "details": []
  },
  "requestId": "example-request"
}
```
