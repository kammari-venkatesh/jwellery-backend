import { pinoHttp } from 'pino-http';

/** One structured log line per request, correlated by request ID. Logs no headers or bodies. */
export function requestLogger(logger) {
  return pinoHttp({
    logger,
    genReqId: (req) => req.id,
    customLogLevel: (_req, res, error) => {
      if (error || res.statusCode >= 500) return 'error';
      if (res.statusCode >= 400) return 'warn';
      return 'info';
    },
    // pino-http attaches a synthetic "failed with status code" error to 5xx lines; drop it.
    // The error handler logs unexpected errors with the request ID.
    customSuccessObject: (req, _res, value) => ({ ...value, route: req.route?.path }),
    customErrorObject: (req, _res, _error, value) => ({
      route: req.route?.path,
      req: value.req,
      res: value.res,
      responseTime: value.responseTime,
    }),
    serializers: {
      req: (req) => ({ id: req.id, method: req.method }),
      res: (res) => ({ statusCode: res.statusCode }),
    },
  });
}
