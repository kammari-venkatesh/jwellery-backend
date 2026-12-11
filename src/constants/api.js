/**
 * API contract constants owned by the backend.
 *
 * The frontend keeps the same values in frontend/shared/constants/api.js (used by the API
 * client). Both projects are installed and deployed independently, so the values are
 * duplicated deliberately; frontend/shared/tests/apiContractParity.test.js fails if they drift
 * while both folders are present. Change both together (see docs/API_CONTRACTS.md).
 */
export const API_VERSION = 'v1';
export const API_BASE_PATH = `/api/${API_VERSION}`;
export const REQUEST_ID_HEADER = 'X-Request-Id';

/** Machine-readable error codes returned in `error.code`. */
export const ERROR_CODES = Object.freeze({
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  INVALID_JSON: 'INVALID_JSON',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  NOT_FOUND: 'NOT_FOUND',
  RATE_LIMITED: 'RATE_LIMITED',
  CORS_REJECTED: 'CORS_REJECTED',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
  NETWORK_ERROR: 'NETWORK_ERROR',
  INVALID_RESPONSE: 'INVALID_RESPONSE',
});
