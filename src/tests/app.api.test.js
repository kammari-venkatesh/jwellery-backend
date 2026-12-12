import { createRequire } from 'node:module';

import { ERROR_CODES } from '../constants/api.js';
import express from 'express';
import pino from 'pino';
import mongoose from 'mongoose';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { errorHandler } from '../middlewares/errorHandler.js';
import { requestId } from '../middlewares/requestId.js';

import { buildTestApp, silentLogger } from './helpers.js';

describe('production mode', () => {
  it('returns no stack traces or internal messages', async () => {
    const app = createApp({
      config: loadEnv({
        NODE_ENV: 'production',
        LOG_LEVEL: 'silent',
        MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
        CLIENT_ORIGIN: 'https://www.example.com',
        ADMIN_ORIGIN: 'https://admin.example.com',
      }),
      logger: silentLogger,
    });

    const response = await request(app)
      .post('/api/v1/health')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(response.status).toBe(400);
    expect(Object.keys(response.body.error)).toEqual(['code', 'message', 'details']);
    expect(response.text).not.toMatch(/stack|SyntaxError|at .*\.js/);
  });
});

describe('unknown routes', () => {
  it.each(['/api/v1/does-not-exist', '/api/v2/health', '/'])(
    'returns a consistent 404 for %s',
    async (path) => {
      const response = await request(buildTestApp()).get(path);

      expect(response.status).toBe(404);
      expect(response.body).toEqual({
        success: false,
        error: {
          code: 'NOT_FOUND',
          message: 'The requested resource was not found',
          details: [],
        },
        requestId: expect.any(String),
      });
    },
  );
});

describe('request identifiers', () => {
  it('reuses a safe incoming X-Request-Id', async () => {
    const response = await request(buildTestApp())
      .get('/api/v1/health')
      .set('X-Request-Id', 'trace-abc-123456');

    expect(response.headers['x-request-id']).toBe('trace-abc-123456');
    expect(response.body.requestId).toBe('trace-abc-123456');
  });

  it('replaces an unsafe incoming X-Request-Id', async () => {
    const response = await request(buildTestApp())
      .get('/api/v1/health')
      .set('X-Request-Id', '<script>alert(1)</script>');

    expect(response.body.requestId).not.toContain('<script>');
    expect(response.headers['x-request-id']).toBe(response.body.requestId);
  });

  it('is present on error responses', async () => {
    const response = await request(buildTestApp()).get('/missing');
    expect(response.body.requestId).toBe(response.headers['x-request-id']);
  });
});

describe('CORS', () => {
  it('allows the configured storefront origin', async () => {
    const response = await request(buildTestApp())
      .get('/api/v1/health')
      .set('Origin', 'http://localhost:5173');

    expect(response.status).toBe(200);
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:5173');
    expect(response.headers['access-control-allow-credentials']).toBe('true');
  });

  it('allows the configured admin origin on preflight', async () => {
    const response = await request(buildTestApp())
      .options('/api/v1/health')
      .set('Origin', 'http://localhost:5174')
      .set('Access-Control-Request-Method', 'GET');

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe('http://localhost:5174');
  });

  it('rejects other origins with 403 and no CORS headers', async () => {
    const response = await request(buildTestApp())
      .get('/api/v1/health')
      .set('Origin', 'https://evil.example');

    expect(response.status).toBe(403);
    expect(response.headers['access-control-allow-origin']).toBeUndefined();
    expect(response.body.error.code).toBe('CORS_REJECTED');
  });

  it('allows requests without an Origin header (probes, server-to-server)', async () => {
    await request(buildTestApp()).get('/api/v1/health').expect(200);
  });
});

describe('security headers', () => {
  it('sets Helmet headers and hides the framework', async () => {
    const response = await request(buildTestApp()).get('/api/v1/health');

    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['content-security-policy']).toBeDefined();
    expect(response.headers['x-powered-by']).toBeUndefined();
  });
});

describe('request bodies', () => {
  it('rejects malformed JSON with 400 INVALID_JSON', async () => {
    const response = await request(buildTestApp())
      .post('/api/v1/health')
      .set('Content-Type', 'application/json')
      .send('{"broken":');

    expect(response.status).toBe(400);
    expect(response.body.error.code).toBe('INVALID_JSON');
  });

  it('rejects bodies over the configured limit with 413', async () => {
    const app = buildTestApp({ env: { JSON_BODY_LIMIT: '1kb' } });

    const response = await request(app)
      .post('/api/v1/health')
      .send({ payload: 'x'.repeat(2048) });

    expect(response.status).toBe(413);
    expect(response.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });
});

describe('rate limiting', () => {
  it('returns 429 once the limit is exceeded but never limits probes', async () => {
    const app = buildTestApp({ env: { RATE_LIMIT_MAX: '2' } });

    await request(app).get('/api/v1/anything').expect(404);
    await request(app).get('/api/v1/anything').expect(404);
    const limited = await request(app).get('/api/v1/anything');

    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
    await request(app).get('/api/v1/health').expect(200);
  });
});

describe('error handler', () => {
  function appThatThrows(error, log = silentLogger) {
    const app = express();
    app.use(requestId());
    app.use((req, _res, next) => {
      req.log = log;
      next();
    });
    app.get('/boom', () => {
      throw error;
    });
    app.use(errorHandler());
    return app;
  }

  it('hides internal details of unexpected errors', async () => {
    const error = new Error('connection to 10.0.0.5 failed with password hunter2');

    const response = await request(appThatThrows(error)).get('/boom');

    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      success: false,
      error: {
        code: ERROR_CODES.INTERNAL_ERROR,
        message: 'An unexpected error occurred',
        details: [],
      },
      requestId: expect.any(String),
    });
    expect(response.text).not.toContain('hunter2');
    expect(response.text).not.toContain('stack');
  });

  it('redacts connection-string credentials from the server-side error log', async () => {
    const lines = [];
    const log = pino({ level: 'error' }, { write: (line) => lines.push(line) });
    const error = new Error('failed: mongodb+srv://shop:s3cret@cluster0.example.net/app');

    await request(appThatThrows(error, log)).get('/boom').expect(500);

    expect(lines.join('')).toContain('Unhandled error');
    expect(lines.join('')).not.toContain('s3cret');
  });

  it.each(['MongoNetworkError', 'MongoNotConnectedError', 'MongoTopologyClosedError'])(
    'maps %s to a sanitized service-unavailable envelope',
    async (name) => {
      const failure = new mongoose.mongo[name]('fixture infrastructure secret');
      const lines = [];
      const log = pino({ level: 'error' }, { write: (line) => lines.push(line) });
      const response = await request(appThatThrows(failure, log)).get('/boom').expect(503);
      expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
      expect(response.text + lines.join('')).not.toContain('fixture infrastructure secret');
    },
  );

  it('maps a real driver pool wait-queue timeout to 503 instead of 500', async () => {
    // Phase 20A.1: the driver names this error 'MongoWaitQueueTimeoutError', which the
    // handler previously missed, so pool saturation surfaced as HTTP 500.
    const { WaitQueueTimeoutError } = createRequire(import.meta.url)('mongodb/lib/cmap/errors.js');
    const failure = new WaitQueueTimeoutError('fixture pool detail', '127.0.0.1:1');
    expect(failure).toBeInstanceOf(mongoose.mongo.MongoDriverError);
    const lines = [];
    const log = pino({ level: 'error' }, { write: (line) => lines.push(line) });
    const response = await request(appThatThrows(failure, log)).get('/boom').expect(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(response.text + lines.join('')).not.toContain('fixture pool detail');
  });

  it('maps validation errors to 400 with field details', async () => {
    const { z } = await import('zod');
    const result = z.object({ email: z.email() }).safeParse({ email: 'nope' });

    const response = await request(appThatThrows(result.error)).get('/boom');

    expect(response.status).toBe(400);
    expect(response.body.error).toMatchObject({
      code: 'VALIDATION_ERROR',
      details: [{ path: 'email', message: expect.any(String) }],
    });
  });
});

describe('transport errors and request log privacy', () => {
  it('keeps caller-controlled path and query data out of logs and handles malformed percent encodings', async () => {
    const lines = [];
    const logger = pino({}, { write: (line) => lines.push(JSON.parse(line)) });
    const app = createApp({ config: loadEnv({}), logger });

    const malformed = await request(app).get(
      '/api/v1/products/private-marker%ZZ?key=private-query',
    );
    expect(malformed.status).toBe(400);
    expect(malformed.body.error.code).toBe('VALIDATION_ERROR');
    await request(app).get('/api/v1/products/private-marker').expect(503);
    await request(app).get('/api/v1/health?key=private-query').expect(200);

    expect(lines).toContainEqual(expect.objectContaining({ route: '/products/:slug' }));
    expect(lines).toContainEqual(expect.objectContaining({ route: '/health' }));
    expect(JSON.stringify(lines)).not.toMatch(/private-marker|private-query/);
  });

  it('ignores forwarded addresses unless the proxy is configured as trusted', async () => {
    const app = buildTestApp({ env: { RATE_LIMIT_MAX: '1' } });
    await request(app).get('/api/v1/anything').set('X-Forwarded-For', '192.0.2.3').expect(404);
    await request(app).get('/api/v1/anything').set('X-Forwarded-For', '192.0.2.4').expect(429);
  });
});
