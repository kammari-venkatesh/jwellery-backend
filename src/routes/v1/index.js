import { json, Router } from 'express';

import { apiRateLimiter } from '../../middlewares/rateLimiter.js';

import { createAdminCatalogueRouter } from './adminCatalogue.routes.js';
import { createCatalogueRouter } from './catalogue.routes.js';
import { createAuthRouter } from './auth.routes.js';
import { buildCommerceRoutes, mountPaymentWebhook } from './commerce.routes.js';
import { createHealthRouter } from './health.routes.js';

/** Version 1 API. Business resource routers are mounted here in later phases. */
export function createV1Router({
  config,
  readinessCheck,
  writeReadinessCheck,
  authenticationReady,
  authService,
  catalogueWrites,
  commerceWrites,
  commerceSandbox,
  commerceClock,
}) {
  const router = Router();

  // Probes are mounted before the limiter so orchestrators are never rate limited.
  router.use(createHealthRouter({ readinessCheck, writeReadinessCheck }));
  router.use(['/auth', '/me'], (_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  router.use(apiRateLimiter(config.rateLimit));
  const commerce = buildCommerceRoutes({
    config,
    authService,
    commerceWrites,
    commerceSandbox,
    commerceClock,
  });
  mountPaymentWebhook(router, config, commerce);
  router.use(json({ limit: config.jsonBodyLimit }));

  router.use(createAuthRouter({ config, authService, authenticationReady }));
  router.use(createCatalogueRouter(config.catalogue));
  router.use(commerce.router);
  router.use('/admin', createAdminCatalogueRouter({ config, authService, catalogueWrites }));

  return router;
}
