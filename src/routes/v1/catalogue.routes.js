import { Router } from 'express';

import { validateRequest } from '../../middlewares/validateRequest.js';
import { getProductBySlug, listProducts } from '../../services/catalogue/discovery.js';
import { requireCatalogueDatabase } from '../../services/catalogue/shared.js';
import { getTaxonomy, listTaxonomy } from '../../services/catalogue/taxonomy.js';
import { sendSuccess } from '../../utils/response.js';
import {
  pageInput,
  pathFields,
  productListInput,
  productSearchInput,
  readInput,
} from '../../validation/catalogue.js';

const { slug } = pathFields;

export function createCatalogueRouter({ mediaOrigins }) {
  const router = Router();
  for (const [path, schema] of [
    ['/products', productListInput],
    ['/search', productSearchInput],
  ]) {
    router.get(path, validateRequest(schema), requireCatalogueDatabase, async (req, res) => {
      const { data, meta } = await listProducts(res.locals.input.query, mediaOrigins);
      sendSuccess(req, res, data, { meta });
    });
  }

  router.get(
    '/products/:slug',
    validateRequest(readInput({ slug })),
    requireCatalogueDatabase,
    async (req, res) => {
      const product = await getProductBySlug(res.locals.input.params.slug, mediaOrigins);
      sendSuccess(req, res, { product });
    },
  );

  for (const [plural, kind] of [
    ['categories', 'category'],
    ['collections', 'collection'],
  ]) {
    router.get(
      '/' + plural,
      validateRequest(pageInput),
      requireCatalogueDatabase,
      async (req, res) => {
        const { data, meta } = await listTaxonomy(kind, res.locals.input.query, mediaOrigins);
        sendSuccess(req, res, data, { meta });
      },
    );
    router.get(
      '/' + plural + '/:slug',
      validateRequest(readInput({ slug })),
      requireCatalogueDatabase,
      async (req, res) => {
        const row = await getTaxonomy(kind, res.locals.input.params.slug, mediaOrigins);
        sendSuccess(req, res, { [kind]: row });
      },
    );
  }

  router.get(
    '/categories/:slug/subcategories',
    validateRequest(readInput({ slug }, pageInput.shape.query)),
    requireCatalogueDatabase,
    async (req, res) => {
      const { params, query } = res.locals.input;
      const { data, meta } = await listTaxonomy('category', query, mediaOrigins, {
        parentSlug: params.slug,
      });
      sendSuccess(req, res, data, { meta });
    },
  );
  return router;
}
