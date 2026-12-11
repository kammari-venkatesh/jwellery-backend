import { API_BASE_PATH } from './constants/api.js';
import express from 'express';
import helmet from 'helmet';

import { corsMiddleware } from './middlewares/cors.js';
import { errorHandler } from './middlewares/errorHandler.js';
import { notFound } from './middlewares/notFound.js';
import { requestId } from './middlewares/requestId.js';
import { requestLogger } from './middlewares/requestLogger.js';
import { createV1Router } from './routes/v1/index.js';

/** Without an injected check the service reports itself as not ready (never a false positive). */
const notConfiguredReadinessCheck = async () => ({ database: false });

/**
 * Builds the Express application without listening, so tests can drive it with Supertest.
 * @param {{ config: object, logger: import('pino').Logger, readinessCheck?: () => Promise<Record<string, boolean>>, authService?: ReturnType<import('./services/auth/authService.js').createAuthService> }} deps
 */
export function createApp({
  config,
  logger,
  readinessCheck = notConfiguredReadinessCheck,
  writeReadinessCheck,
  authenticationReady,
  authService,
  catalogueWrites = false,
  commerceWrites = false,
  commerceSandbox,
  commerceClock,
}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.set('query parser', 'simple');

  app.use(requestId());
  app.use(requestLogger(logger));
  app.use(helmet());
  app.use(corsMiddleware(config.corsOrigins));

  app.use(
    API_BASE_PATH,
    createV1Router({
      config,
      readinessCheck,
      writeReadinessCheck,
      authenticationReady,
      authService,
      catalogueWrites,
      commerceWrites,
      commerceSandbox,
      commerceClock,
    }),
  );

  app.use(notFound);
  app.use(errorHandler());

  return app;
}
