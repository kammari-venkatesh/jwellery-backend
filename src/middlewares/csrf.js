import { ApiError } from '../utils/ApiError.js';

export function requireTrustedOrigin(origins) {
  const trusted = new Set(origins);
  return (req, _res, next) => {
    if (!trusted.has(req.get('Origin'))) {
      throw new ApiError(403, 'CSRF_REJECTED', 'A trusted request origin is required');
    }
    next();
  };
}
