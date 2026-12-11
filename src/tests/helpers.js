import pino from 'pino';

import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';

export const silentLogger = pino({ level: 'silent' });

export function testConfig(overrides = {}) {
  return loadEnv({ NODE_ENV: 'test', LOG_LEVEL: 'silent', ...overrides });
}

/** Builds the app with a controllable readiness check — no real database involved. */
export function buildTestApp({ env, readinessCheck } = {}) {
  return createApp({ config: testConfig(env), logger: silentLogger, readinessCheck });
}
