import { describeError } from './redact.js';

/**
 * Stops accepting connections, lets in-flight requests finish, closes the database,
 * then exits. A timer forces exit if shutdown hangs.
 */
export function createShutdownHandler({
  server,
  database,
  logger,
  timeoutMs,
  exit = process.exit,
}) {
  let shuttingDown = false;

  return async function shutdown(reason, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ reason }, 'Shutting down');

    const forceTimer = setTimeout(() => {
      logger.error({ timeoutMs }, 'Shutdown timed out; forcing exit');
      exit(1);
    }, timeoutMs);
    forceTimer.unref?.();

    let code = exitCode;
    try {
      try {
        await new Promise((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeIdleConnections?.();
        });
      } finally {
        await database.disconnect();
      }
      logger.info('Shutdown complete');
    } catch (error) {
      logger.error({ err: describeError(error) }, 'Error during shutdown');
      code = 1;
    } finally {
      clearTimeout(forceTimer);
    }
    exit(code);
  };
}

export function registerProcessHandlers({ shutdown, logger }) {
  process.once('SIGTERM', () => shutdown('SIGTERM'));
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (error) => {
    logger.fatal({ errorType: error?.constructor?.name }, 'Unhandled promise rejection');
    shutdown('unhandledRejection', 1);
  });
  process.on('uncaughtException', (error) => {
    logger.fatal({ errorType: error?.constructor?.name }, 'Uncaught exception');
    shutdown('uncaughtException', 1);
  });
}
