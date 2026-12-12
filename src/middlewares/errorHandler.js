import mongoose from 'mongoose';
import { ERROR_CODES } from '../constants/api.js';
import { ZodError } from 'zod';

import { ApiError } from '../utils/ApiError.js';

function toApiError(error) {
  if (error instanceof ApiError) return error;

  if (error instanceof ZodError) {
    return new ApiError(
      400,
      ERROR_CODES.VALIDATION_ERROR,
      'Invalid request data',
      error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.code === 'unrecognized_keys' ? 'Unexpected fields' : issue.message,
      })),
    );
  }

  if (error instanceof URIError && error.status === 400) {
    return new ApiError(400, ERROR_CODES.VALIDATION_ERROR, 'Invalid request path encoding');
  }

  const {
    MongoDriverError,
    MongoNetworkError,
    MongoNotConnectedError,
    MongoOperationTimeoutError,
    MongoServerError,
    MongoServerSelectionError,
    MongoTopologyClosedError,
  } = mongoose.mongo;
  if (
    error instanceof MongoNetworkError ||
    error instanceof MongoNotConnectedError ||
    error instanceof MongoTopologyClosedError ||
    error instanceof MongoOperationTimeoutError ||
    error instanceof MongoServerSelectionError ||
    // The driver's pool wait-queue timeout reports its name as 'MongoWaitQueueTimeoutError'.
    (error instanceof MongoDriverError &&
      ['MongoWaitQueueTimeoutError', 'WaitQueueTimeoutError'].includes(error.name)) ||
    (error instanceof MongoServerError && error.code === 50)
  ) {
    return ApiError.serviceUnavailable('Database request was unavailable');
  }

  // Errors raised by express.json() (body-parser).
  if (error?.type === 'entity.parse.failed') {
    return new ApiError(400, ERROR_CODES.INVALID_JSON, 'Request body contains invalid JSON');
  }
  if (error?.type === 'entity.too.large') {
    return new ApiError(413, ERROR_CODES.PAYLOAD_TOO_LARGE, 'Request body is too large');
  }

  if (['charset.unsupported', 'encoding.unsupported'].includes(error?.type)) {
    return new ApiError(415, ERROR_CODES.INVALID_JSON, 'Unsupported JSON encoding');
  }
  if (['request.size.invalid', 'request.aborted'].includes(error?.type)) {
    return new ApiError(400, ERROR_CODES.INVALID_JSON, 'Invalid JSON request body');
  }

  return new ApiError(500, ERROR_CODES.INTERNAL_ERROR, 'An unexpected error occurred');
}

/**
 * Final error handler: always responds with the standard error envelope.
 * Unexpected errors are logged without their messages or stacks, which can contain private data.
 */
export function errorHandler() {
  return (error, req, res, next) => {
    const apiError = toApiError(error);

    // Expected ApiErrors are covered by the request log line.
    if (!(error instanceof ApiError) && apiError.status >= 500) {
      req.log?.error({ requestId: req.id, errorType: error?.constructor?.name }, 'Unhandled error');
    }

    if (res.headersSent) {
      return next(new Error('Response interrupted'));
    }

    res.status(apiError.status).json({
      success: false,
      error: {
        code: apiError.code,
        message: apiError.message,
        details: apiError.details,
      },
      requestId: req.id,
    });
  };
}
