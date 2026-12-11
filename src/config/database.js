import mongoose from 'mongoose';

const READY_STATE_CONNECTED = 1;
const DEFAULT_PING_TIMEOUT_MS = 2000;

// Reject unknown filter fields rather than risk broadening a query. Only use server-built filters.
mongoose.set('strictQuery', 'throw');
mongoose.set('sanitizeFilter', true);

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Database ping timed out')), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Owns the MongoDB connection lifecycle. The connection string is never logged.
 * `mongooseInstance` is injectable so lifecycle and readiness logic can be unit tested.
 */
export function createDatabase({
  uri,
  dbName,
  serverSelectionTimeoutMS,
  maxPoolSize,
  autoIndex = false,
  directConnection = false,
  logger,
  mongooseInstance = mongoose,
}) {
  const { connection } = mongooseInstance;
  let listenersAttached = false;
  let pendingConnection;
  let generation = 0;

  function attachListeners() {
    if (listenersAttached) return;
    listenersAttached = true;
    connection.on('connected', () =>
      dbName ? logger.info({ dbName }, 'MongoDB connected') : logger.info('MongoDB connected'),
    );
    connection.on('disconnected', () => {
      generation++;
      logger.warn('MongoDB disconnected');
    });
    connection.on('reconnected', () => logger.info('MongoDB reconnected'));
    connection.on('error', (error) =>
      logger.error({ errorType: error.constructor.name }, 'MongoDB error'),
    );
  }

  return {
    isConfigured: Boolean(uri),
    dbName: dbName ?? null,
    get connectionGeneration() {
      return connection.readyState === READY_STATE_CONNECTED ? generation : null;
    },

    /** Resolves true when connected, false when no URI is configured; rejects on failure. */
    async connect() {
      if (!uri) {
        logger.warn('MONGODB_URI is not set: running without a database (readiness will be 503)');
        return false;
      }
      if (pendingConnection) return pendingConnection;
      if (connection.readyState === READY_STATE_CONNECTED) {
        if (dbName && connection.db?.databaseName && connection.db.databaseName !== dbName) {
          await mongooseInstance.disconnect().catch(() => {});
          throw new Error(
            `Connected database "${connection.db.databaseName}" does not match configured database "${dbName}"`,
          );
        }
        return true;
      }

      attachListeners();
      pendingConnection = mongooseInstance
        .connect(uri, {
          ...(dbName ? { dbName } : {}),
          serverSelectionTimeoutMS,
          connectTimeoutMS: serverSelectionTimeoutMS,
          maxPoolSize,
          minPoolSize: 0,
          waitQueueTimeoutMS: 3000,
          socketTimeoutMS: 15000,
          autoIndex,
          autoCreate: false,
          directConnection,
        })
        .then(async () => {
          if (dbName && connection.db?.databaseName && connection.db.databaseName !== dbName) {
            await mongooseInstance.disconnect().catch(() => {});
            throw new Error(
              `Connected database "${connection.db.databaseName}" does not match configured database "${dbName}"`,
            );
          }
          return true;
        })
        .finally(() => {
          pendingConnection = undefined;
        });
      return pendingConnection;
    },

    async disconnect() {
      await pendingConnection?.catch(() => {});
      if (connection.readyState !== 0) {
        await mongooseInstance.disconnect();
        logger.info('MongoDB connection closed');
      }
    },

    /** True only if connected AND the server answers a ping within the timeout. */
    async checkHealth({ timeoutMs = DEFAULT_PING_TIMEOUT_MS } = {}) {
      if (connection.readyState !== READY_STATE_CONNECTED || !connection.db) return false;
      try {
        await withTimeout(connection.db.admin().ping({ timeoutMS: timeoutMs }), timeoutMs);
        return true;
      } catch {
        return false;
      }
    },
  };
}
