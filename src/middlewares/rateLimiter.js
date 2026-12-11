import { ERROR_CODES } from '../constants/api.js';
import { rateLimit } from 'express-rate-limit';

import { ApiError } from '../utils/ApiError.js';

/**
 * Baseline per-IP limiter for the API. In-memory store: correct for a single instance only.
 * A shared store (e.g. Redis) is required before running more than one instance.
 */
export function apiRateLimiter({ windowMs, max, id, keyGenerator }) {
  return rateLimit({
    windowMs,
    limit: max,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    ...(id ? { identifier: id } : {}),
    ...(keyGenerator ? { keyGenerator } : {}),
    handler: (_req, _res, next) => {
      next(
        new ApiError(429, ERROR_CODES.RATE_LIMITED, 'Too many requests, please try again later'),
      );
    },
  });
}
