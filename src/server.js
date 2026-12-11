import { createServer } from 'node:http';

import { createApp } from './app.js';
import { createDatabase } from './config/database.js';
import { createStorageCheck } from './config/storageReadiness.js';
import { loadEnv } from './config/env.js';
import { isLocalAdminDatabase } from './services/auth/adminIdentity.js';
import { createAuthService } from './services/auth/authService.js';
import { assertAuthenticationIndexes } from './services/auth/indexes.js';
import { checkCommerceStorage } from './services/commerce/storage.js';
import { checkCatalogueWriteStorage } from './services/catalogue/writeStorage.js';
import { createShutdownHandler, registerProcessHandlers } from './utils/gracefulShutdown.js';
import { createLogger } from './utils/logger.js';
import { describeError } from './utils/redact.js';

async function start() {
  let config;
  try {
    config = loadEnv();
  } catch (error) {
    // The logger depends on validated config, so this is the one place we write directly.
    console.error(error.message);
    process.exit(1);
  }

  const logger = createLogger(config);
  const database = createDatabase({
    ...config.database,
    logger,
  });

  let connected = false;
  try {
    connected = await database.connect();
  } catch (error) {
    logger.error({ errorType: error.constructor.name }, 'Initial MongoDB connection failed');
    if (config.isProduction) {
      // Fail fast: the orchestrator restarts the instance.
      process.exit(1);
    }
    logger.warn('Continuing without a database in non-production mode (readiness will be 503)');
  }

  let authService;
  if (connected) {
    try {
      await assertAuthenticationIndexes();
      const { sessionTtlSeconds } = config.auth;
      authService = createAuthService({
        logger,
        sessionTtlSeconds,
        allowLocalAdmin:
          config.nodeEnv === 'development' &&
          isLocalAdminDatabase(config.database.uri, config.database.dbName),
      });
    } catch {
      logger.error(
        'Required authentication indexes are unavailable. Apply the reviewed index migration.',
      );
      if (config.isProduction) {
        await database.disconnect();
        process.exit(1);
      }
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
    return { authentication: authReady, catalogue: catalogueReady, commerceStorage: commerceReady };
  };
  if (connected) {
    const ready = await writeReadinessCheck();
    if (!ready.catalogue)
      logger.warn('Catalogue writes require the reviewed index migration and replica-set storage');
    if (!ready.commerceStorage)
      logger.warn('Commerce writes require reviewed indexes and replica-set storage');
  }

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

  const server = createServer(
    { headersTimeout: 15000, requestTimeout: 30000, connectionsCheckingInterval: 1000 },
    app,
  );
  server.listen(config.port, () => {
    logger.info({ port: config.port, env: config.nodeEnv }, 'API listening');
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      logger.fatal(
        { port: config.port },
        `Port ${config.port} is already in use by another process. Stop that process or set PORT ` +
          '(and API_PROXY_TARGET for the Vite apps). On macOS, port 5000 is used by AirPlay Receiver.',
      );
    } else {
      logger.fatal({ err: describeError(error) }, 'HTTP server failed to start');
    }
    process.exit(1);
  });

  const shutdown = createShutdownHandler({
    server,
    database,
    logger,
    timeoutMs: config.shutdownTimeoutMs,
  });
  registerProcessHandlers({ shutdown, logger });
}

start();
