import { ERROR_CODES } from '../constants/api.js';

/** Operational error that maps directly onto the standard API error response. */
export class ApiError extends Error {
  constructor(status, code, message, details = []) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  static notFound(message = 'The requested resource was not found') {
    return new ApiError(404, ERROR_CODES.NOT_FOUND, message);
  }

  static serviceUnavailable(message = 'Service is not ready', details = []) {
    return new ApiError(503, ERROR_CODES.SERVICE_UNAVAILABLE, message, details);
  }
}
