import { Router } from 'express';

import { createReadinessHandler, getHealth } from '../../controllers/health.controller.js';

export function createHealthRouter({ readinessCheck, writeReadinessCheck }) {
  const router = Router();

  // Probe responses must always be fresh.
  function fresh(_req, res, next) {
    res.set('Cache-Control', 'no-store');
    next();
  }

  router.get('/health', fresh, getHealth);
  router.get('/ready', fresh, createReadinessHandler(readinessCheck));

  router.get(
    '/ready/writes',
    fresh,
    createReadinessHandler(
      writeReadinessCheck ??
        (async () => ({ authentication: false, catalogue: false, commerceStorage: false })),
    ),
  );

  return router;
}
