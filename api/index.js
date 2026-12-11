import mongoose from 'mongoose';

import { createApp } from '../src/app.js';
import { createDatabase } from '../src/config/database.js';
import { EnvValidationError, loadEnv } from '../src/config/env.js';
import { createStorageCheck } from '../src/config/storageReadiness.js';
import { createAuthService } from '../src/services/auth/authService.js';
import { assertAuthenticationIndexes } from '../src/services/auth/indexes.js';
import { checkCatalogueWriteStorage } from '../src/services/catalogue/writeStorage.js';
import { checkCommerceStorage } from '../src/services/commerce/storage.js';
import { createLogger } from '../src/utils/logger.js';

function dispatchExpress(app, req, res) {
  if (typeof res?.once !== 'function') {
    return app(req, res);
  }
  if (res.writableEnded) {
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
  let runtime = null;
  let connectPromise = null;

  async function initRuntime() {
    const config = loadEnv(envSource ?? process.env);
    const logger = createLogger(config);
    const database = createDatabase({
      ...config.database,
      serverSelectionTimeoutMS: Math.min(config.database.serverSelectionTimeoutMS ?? 5000, 3500),
      logger,
    });

    const ensureConnected = async () => {
      if (mongoose.connection.readyState === 1) return true;
      if (!database.isConfigured) return false;
      if (!connectPromise) {
        connectPromise = database
          .connect()
          .catch((error) => {
            logger.error({ errorType: error.constructor.name }, 'MongoDB connection failed');
            return false;
          })
          .finally(() => {
            connectPromise = null;
          });
      }
      return connectPromise;
    };

    const connected = await ensureConnected();
    let authService;
    if (connected) {
      try {
        await assertAuthenticationIndexes();
        const { adminTotpKey, sessionTtlSeconds } = config.auth;
        authService = createAuthService({
          logger,
          sessionTtlSeconds,
          adminTotpKey: adminTotpKey ? Buffer.from(adminTotpKey, 'base64url') : undefined,
        });
      } catch {
        logger.warn(
          'Authentication indexes unavailable on startup; /auth and /admin routes stay 503 until prepared',
        );
      }
    }

    const authentication = createStorageCheck(database, async () => {
      if (!authService) return false;
      await assertAuthenticationIndexes();
      return true;
    });
    const catalogueWrites = createStorageCheck(database, checkCatalogueWriteStorage);
    const commerceWrites = createStorageCheck(database, checkCommerceStorage);

    const writeReadinessCheck = async () => {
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
    };

    const app = createApp({
      config,
      logger,
      authService,
      catalogueWrites,
      commerceWrites,
      writeReadinessCheck,
      authenticationReady: authentication,
      readinessCheck: async () => ({ database: await database.checkHealth() }),
    });

    return {
      app,
      config,
      hasAuthService: Boolean(authService),
      ensureConnected,
    };
  }

  return async function handler(req, res) {
    try {
      if (!runtime) {
        runtime = await initRuntime();
      } else {
        const connected = await runtime.ensureConnected();
        // If database/indexes were prepared after an earlier cold start without authService, rebuild once.
        if (connected && !runtime.hasAuthService) {
          try {
            await assertAuthenticationIndexes();
            runtime = await initRuntime();
          } catch {
            // Keep serving non-auth endpoints cleanly while /auth remains 503.
          }
        }
      }
      await dispatchExpress(runtime.app, req, res);
    } catch (error) {
      runtime = null;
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
