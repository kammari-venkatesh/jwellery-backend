import pino from 'pino';

import { SERVICE_NAME } from '../constants/index.js';

/** Paths that must never reach the logs, even if a future caller logs a whole object. */
export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.password',
  '*.token',
  'idToken',
  '*.idToken',
  'req.body.idToken',
  '*.accessToken',
  '*.refreshToken',
  '*.secret',
  '*.cardNumber',
  '*.cvv',
];

/** Structured JSON logger. Pipe through `pino-pretty` locally if human-readable output is wanted. */
export function createLogger({ logLevel, nodeEnv }) {
  return pino({
    level: logLevel,
    base: { service: SERVICE_NAME, env: nodeEnv },
    timestamp: pino.stdTimeFunctions.isoTime,
    redact: { paths: REDACTED_PATHS, censor: '[REDACTED]' },
  });
}
