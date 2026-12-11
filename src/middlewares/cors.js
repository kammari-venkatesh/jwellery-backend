import { ERROR_CODES } from '../constants/api.js';
import cors from 'cors';

import { ApiError } from '../utils/ApiError.js';
import { ADMIN_SESSION_HEADER } from './authentication.js';

/**
 * Allows only the configured storefront and admin origins. Requests without an Origin header
 * (curl, health probes, server-to-server) are not browser cross-origin requests and pass through.
 */
export function corsMiddleware(allowedOrigins) {
  const allowList = new Set(allowedOrigins);

  return cors({
    origin(origin, callback) {
      if (!origin || allowList.has(origin)) {
        callback(null, true);
        return;
      }
      callback(new ApiError(403, ERROR_CODES.CORS_REJECTED, 'Origin not allowed'));
    },
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Request-Id',
      'Idempotency-Key',
      ADMIN_SESSION_HEADER,
    ],
    exposedHeaders: ['X-Request-Id'],
    maxAge: 600,
  });
}
