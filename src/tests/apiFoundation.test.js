import express from 'express';
import pino from 'pino';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createApp } from '../app.js';
import { errorHandler } from '../middlewares/errorHandler.js';
import { requestId } from '../middlewares/requestId.js';
import { validateRequest } from '../middlewares/validateRequest.js';
import { sendSuccess } from '../utils/response.js';
import { paginationQuery, pageWindow } from '../validation/pagination.js';
import { buildTestApp, testConfig } from './helpers.js';

describe('API foundations', () => {
  const app = express();
  app.use(requestId());
  app.get('/list', validateRequest(z.object({ query: paginationQuery.strict() })), (req, res) => {
    const page = res.locals.input.query;
    sendSuccess(req, res, [], { meta: { ...page, window: pageWindow(page) } });
  });
  app.use(errorHandler());

  it('validates, bounds and defaults list pagination', async () => {
    const initial = await request(app).get('/list').expect(200);
    expect(initial.body.meta).toEqual({ page: 1, pageSize: 12, window: { skip: 0, limit: 13 } });
    const next = await request(app).get('/list?page=3&pageSize=20').expect(200);
    expect(next.body.meta.window).toEqual({ skip: 40, limit: 21 });
  });

  it.each(['page=0', 'page=51', 'page=1e1', 'page=1&page=2', 'pageSize=49', 'pageSize=-2'])(
    'rejects malformed pagination %s',
    async (query) => {
      const response = await request(app)
        .get('/list?' + query)
        .expect(400);
      expect(response.body.error.code).toBe('VALIDATION_ERROR');
    },
  );

  it('rate-limits bad JSON requests before parsing them', async () => {
    const limited = buildTestApp({ env: { RATE_LIMIT_MAX: '1' } });
    await request(limited).post('/api/v1/unknown').type('json').send('{').expect(400);
    await request(limited).post('/api/v1/unknown').type('json').send('{').expect(429);
    await request(limited).get('/api/v1/health').expect(200);
  });

  it('maps unsupported JSON encodings to a sanitized 415', async () => {
    const response = await request(buildTestApp())
      .post('/api/v1/unknown')
      .set('Content-Type', 'application/json; charset=iso-8859-1')
      .send('{}')
      .expect(415);
    expect(response.body.error.code).toBe('INVALID_JSON');
  });

  it('omits query values, authorization and unexpected readiness errors from log lines', async () => {
    const lines = [];
    const logger = pino({}, { write: (line) => lines.push(line) });
    const loggingApp = createApp({
      config: testConfig(),
      logger,
      readinessCheck: async () => {
        throw new Error('private-readiness-message');
      },
    });
    await request(loggingApp)
      .get('/api/v1/ready?email=private-query')
      .set('Authorization', 'Bearer private-header')
      .set('X-Request-Id', 'example-request')
      .expect(503);
    const output = lines.join('');
    expect(output).toContain('example-request');
    expect(output).not.toMatch(/private-readiness-message|private-query|private-header/);
  });
});
