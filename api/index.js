import { createApp } from '../src/app.js';
import { createDatabase } from '../src/config/database.js';
import { EnvValidationError, loadEnv } from '../src/config/env.js';
import { createStorageCheck } from '../src/config/storageReadiness.js';
import { API_BASE_PATH } from '../src/constants/api.js';
import { createAuthService } from '../src/services/auth/authService.js';
import { assertAuthenticationIndexes } from '../src/services/auth/indexes.js';
import { checkCatalogueWriteStorage } from '../src/services/catalogue/writeStorage.js';
import { checkCommerceStorage } from '../src/services/commerce/storage.js';
import { createLogger } from '../src/utils/logger.js';

function dispatchExpress(app, req, res) {
  if (typeof res?.once !== 'function') {
    return app(req, res);
  }
  if (res.writableEnded || res.destroyed) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      res.off?.('finish', finish);
      res.off?.('close', finish);
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    res.once('finish', finish);
    res.once('close', finish);
    try {
      app(req, res, (error) => {
        if (error) {
          if (!settled) {
            settled = true;
            cleanup();
            reject(error);
          }
          return;
        }
        finish();
      });
    } catch (error) {
      if (!settled) {
        settled = true;
        cleanup();
        reject(error);
      }
    }
  });
}

/**
 * Vercel Serverless adapter wrapping the Express application without `server.listen()` or
 * process-killing `process.exit(1)` calls on cold starts. Safe to import in unit tests.
 */
export function createServerlessHandler({ envSource } = {}) {
  let runtime;

  function initRuntime() {
    const config = loadEnv(envSource ?? process.env);
    const logger = createLogger(config);
    const database = createDatabase({
      ...config.database,
      serverSelectionTimeoutMS: Math.min(config.database.serverSelectionTimeoutMS, 3500),
      logger,
    });

    const authentication = createStorageCheck(database, async () => {
      await assertAuthenticationIndexes();
      return true;
    });
    const catalogueWrites = createStorageCheck(database, checkCatalogueWriteStorage);
    const commerceWrites = createStorageCheck(database, checkCommerceStorage);

    const buildApp = (authService) =>
      createApp({
        config,
        logger,
        authService,
        catalogueWrites,
        commerceWrites,
        writeReadinessCheck: async () => {
          const [authReady, catalogueReady, commerceReady] = await Promise.all([
            authentication(),
            catalogueWrites(),
            commerceWrites(),
          ]);
          return {
            authentication: authReady,
            catalogue: catalogueReady,
            commerceStorage: commerceReady,
          };
        },
        authenticationReady: authentication,
        readinessCheck: async () => ({ database: await database.checkHealth() }),
      });

    const limitedApp = buildApp();
    let readyApp;
    let pending;

    async function prepareStorage() {
      if (database.connectionGeneration === null) {
        try {
          await database.connect();
        } catch (error) {
          logger.error({ errorType: error.constructor.name }, 'MongoDB connection failed');
          return limitedApp;
        }
      }
      if (!readyApp && (await authentication())) {
        const { adminTotpKey, sessionTtlSeconds } = config.auth;
        readyApp = buildApp(
          createAuthService({
            logger,
            sessionTtlSeconds,
            adminTotpKey: adminTotpKey ? Buffer.from(adminTotpKey, 'base64url') : undefined,
          }),
        );
      }
      return readyApp ?? limitedApp;
    }

    return {
      getApp(req) {
        const path = req.url?.split('?', 1)[0].replace(/\/$/, '').toLowerCase();
        const isLiveness =
          (req.method === 'GET' || req.method === 'HEAD') && path === API_BASE_PATH + '/health';
        if (isLiveness) return readyApp ?? limitedApp;
        if (!database.isConfigured) return limitedApp;
        if (readyApp && database.connectionGeneration !== null) return readyApp;

        // One bootstrap or reconnect per warm worker, shared by overlapping invocations.
        pending ??= prepareStorage().finally(() => {
          pending = undefined;
        });
        return pending;
      },
    };
  }

  return async function handler(req, res) {
    try {
      runtime ??= initRuntime();
      const app = await runtime.getApp(req);
      await dispatchExpress(app, req, res);
    } catch (error) {
      if (res.headersSent || res.writableEnded || res.destroyed) {
        if (!res.writableEnded && !res.destroyed) res.destroy();
        return;
      }
      if (error instanceof EnvValidationError) {
        return res.status(503).json({
          success: false,
          error: {
            code: 'SERVICE_UNAVAILABLE',
            message: 'Service environment configuration is incomplete.',
            details: error.message
              .split('\n')
              .slice(1)
              .map((line) => line.replace(/^\s*-\s*/, '').trim())
              .filter(Boolean),
          },
        });
      }
      return res.status(503).json({
        success: false,
        error: {
          code: 'SERVICE_UNAVAILABLE',
          message: 'API service initialization failed.',
        },
      });
    }
  };
}

export default createServerlessHandler();
