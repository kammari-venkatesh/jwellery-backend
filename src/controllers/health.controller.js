import { SERVICE_NAME } from '../constants/index.js';
import { ApiError } from '../utils/ApiError.js';
import { sendSuccess } from '../utils/response.js';

/** Liveness: the HTTP process is up. Never touches dependencies. */
export function getHealth(req, res) {
  sendSuccess(req, res, { status: 'healthy', service: SERVICE_NAME });
}

/**
 * Readiness: every required dependency is usable. A failed or throwing check is reported
 * as "down" — readiness must never be a false positive.
 * @param {() => Promise<Record<string, boolean>>} readinessCheck
 */
export function createReadinessHandler(readinessCheck) {
  return async (req, res) => {
    let results;
    try {
      results = await readinessCheck();
    } catch (error) {
      req.log?.warn({ errorType: error?.constructor?.name }, 'Readiness check failed');
      results = { database: false };
    }

    const checks = Object.fromEntries(
      Object.entries(results).map(([name, ok]) => [name, ok === true ? 'up' : 'down']),
    );
    const isReady =
      Object.values(checks).length > 0 && Object.values(checks).every((s) => s === 'up');

    if (!isReady) {
      throw ApiError.serviceUnavailable(
        'Service is not ready',
        Object.entries(checks).map(([dependency, status]) => ({ dependency, status })),
      );
    }

    sendSuccess(req, res, { status: 'ready', service: SERVICE_NAME, checks });
  };
}
