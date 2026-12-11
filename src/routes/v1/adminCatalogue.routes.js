import { Router } from 'express';
import { z } from 'zod';

import {
  readSessionCookie,
  requireAuthentication,
  requireRole,
  sessionCookie,
} from '../../middlewares/authentication.js';
import { requireTrustedOrigin } from '../../middlewares/csrf.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { adjustStock, getStock, listStock } from '../../services/catalogue/inventory.js';
import {
  getAdminProduct,
  getAdminVariant,
  listAdminProducts,
  listAdminVariants,
  writeProduct,
  writeVariant,
} from '../../services/catalogue/products.js';
import { requireCatalogueDatabase } from '../../services/catalogue/shared.js';
import { getTaxonomy, listTaxonomy, writeTaxonomy } from '../../services/catalogue/taxonomy.js';
import { ApiError } from '../../utils/ApiError.js';
import { forbidden } from '../../utils/authErrors.js';
import { sendSuccess } from '../../utils/response.js';
import {
  adminPageInput,
  pathFields,
  productCreate,
  productPatch,
  readInput,
  stockAdjustment,
  taxonomyCreate,
  taxonomyPatch,
  variantCreate,
  variantPatch,
  writeInput,
} from '../../validation/catalogue.js';

const { id, slug, subcategory, variantId } = pathFields;
const idempotencyKey = z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/);
const paging = adminPageInput.shape.query;

function list(read) {
  return async (req, res) => {
    const { data, meta } = await read(res.locals.input);
    sendSuccess(req, res, data, { meta });
  };
}

function respond(key, read, status = 200) {
  return async (req, res) => {
    const value = await read(res.locals.input, req);
    sendSuccess(req, res, { [key]: value }, { status });
  };
}

export function createAdminCatalogueRouter({ config, authService, catalogueWrites }) {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  router.use(
    requireAuthentication(async (req) => {
      if (!authService) throw ApiError.serviceUnavailable('Authentication is unavailable');
      const cookie = sessionCookie(config.isProduction);
      return authService.sessions.resolve(readSessionCookie(req, cookie.name));
    }),
    requireRole('admin'),
    (req, _res, next) => {
      if (req.get('Origin') && req.get('Origin') !== config.auth.adminOrigin) throw forbidden();
      next();
    },
    requireCatalogueDatabase,
  );

  const origins = config.catalogue.mediaOrigins;
  const trusted = requireTrustedOrigin([config.auth.adminOrigin]);
  const mutating = async (req, res, next) => {
    if (!(typeof catalogueWrites === 'function' ? await catalogueWrites() : catalogueWrites))
      throw ApiError.serviceUnavailable('Catalogue writes require initialized replica-set storage');
    trusted(req, res, next);
  };

  router.get(
    '/products',
    validateRequest(adminPageInput),
    list(({ query }) => listAdminProducts(query, origins)),
  );
  router.get(
    '/products/:id',
    validateRequest(readInput({ id })),
    respond('product', ({ params }) => getAdminProduct(params.id, origins)),
  );
  router.post(
    '/products',
    mutating,
    validateRequest(writeInput({}, productCreate)),
    respond('product', ({ body }) => writeProduct(null, body, origins), 201),
  );
  router.patch(
    '/products/:id',
    mutating,
    validateRequest(writeInput({ id }, productPatch)),
    respond('product', ({ params, body }) => writeProduct(params.id, body, origins)),
  );

  router.get(
    '/products/:id/variants',
    validateRequest(readInput({ id }, paging)),
    list(({ query, params }) => listAdminVariants(params.id, query, origins)),
  );
  router.get(
    '/products/:id/variants/:variantId',
    validateRequest(readInput({ id, variantId })),
    respond('variant', ({ params }) => getAdminVariant(params.id, params.variantId, origins)),
  );
  router.post(
    '/products/:id/variants',
    mutating,
    validateRequest(writeInput({ id }, variantCreate)),
    respond('variant', ({ params, body }) => writeVariant(params.id, null, body, origins), 201),
  );
  router.patch(
    '/products/:id/variants/:variantId',
    mutating,
    validateRequest(writeInput({ id, variantId }, variantPatch)),
    respond('variant', ({ params, body }) =>
      writeVariant(params.id, params.variantId, body, origins),
    ),
  );

  for (const { path, kind, child } of [
    { path: '/categories', kind: 'category', child: false },
    { path: '/categories/:slug/subcategories', kind: 'category', child: true },
    { path: '/collections', kind: 'collection', child: false },
  ]) {
    const params = child ? { slug } : {};
    const detail = path + (child ? '/:subcategory' : '/:slug');
    const detailParams = child ? { slug, subcategory } : { slug };
    const scope = (value) => ({ admin: true, parentSlug: child ? value.slug : undefined });
    const recordSlug = (value) => (child ? value.subcategory : value.slug);
    const key = child ? 'subcategory' : kind;
    router.get(
      path,
      validateRequest(readInput(params, paging)),
      list(({ query, params }) => listTaxonomy(kind, query, origins, scope(params))),
    );
    router.get(
      detail,
      validateRequest(readInput(detailParams)),
      respond(key, ({ params }) => getTaxonomy(kind, recordSlug(params), origins, scope(params))),
    );
    router.post(
      path,
      mutating,
      validateRequest(writeInput(params, taxonomyCreate)),
      respond(key, ({ params, body }) => writeTaxonomy(kind, body, origins, scope(params)), 201),
    );
    router.patch(
      detail,
      mutating,
      validateRequest(writeInput(detailParams, taxonomyPatch)),
      respond(key, ({ params, body }) =>
        writeTaxonomy(kind, body, origins, { ...scope(params), slug: recordSlug(params) }),
      ),
    );
  }

  router.get(
    '/inventory',
    validateRequest(adminPageInput),
    list(({ query }) => listStock(query)),
  );
  router.get(
    '/inventory/:variantId',
    validateRequest(readInput({ variantId })),
    respond('inventory', ({ params }) => getStock(params.variantId)),
  );
  router.post(
    '/inventory/:variantId/adjustments',
    mutating,
    validateRequest(writeInput({ variantId }, stockAdjustment)),
    respond('inventory', ({ params, body }, req) =>
      adjustStock(
        params.variantId,
        body,
        req.auth.user.id,
        idempotencyKey.parse(req.get('Idempotency-Key')),
      ),
    ),
  );
  return router;
}
