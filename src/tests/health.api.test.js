import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { buildTestApp } from './helpers.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('GET /api/v1/health', () => {
  it('returns 200 with the documented contract', async () => {
    const response = await request(buildTestApp()).get('/api/v1/health');

    expect(response.status).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      success: true,
      data: { status: 'healthy', service: 'jewellery-api' },
      requestId: expect.stringMatching(UUID),
    });
    expect(response.headers['x-request-id']).toBe(response.body.requestId);
  });

  it('does not depend on the database', async () => {
    const readinessCheck = vi.fn();
    await request(buildTestApp({ readinessCheck })).get('/api/v1/health').expect(200);
    expect(readinessCheck).not.toHaveBeenCalled();
  });
});

describe('GET /api/v1/ready', () => {
  it('returns 200 when the database is available', async () => {
    const app = buildTestApp({ readinessCheck: async () => ({ database: true }) });

    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      success: true,
      data: { status: 'ready', checks: { database: 'up' } },
    });
  });

  it('returns 503 when the database is unavailable', async () => {
    const app = buildTestApp({ readinessCheck: async () => ({ database: false }) });

    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(503);
    expect(response.body).toEqual({
      success: false,
      error: {
        code: 'SERVICE_UNAVAILABLE',
        message: 'Service is not ready',
        details: [{ dependency: 'database', status: 'down' }],
      },
      requestId: expect.any(String),
    });
  });

  it('returns 503 (not 500 or 200) when the check itself throws', async () => {
    const app = buildTestApp({
      readinessCheck: async () => {
        throw new Error('mongodb://user:pass@host exploded');
      },
    });

    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(503);
    expect(JSON.stringify(response.body)).not.toContain('pass@host');
  });

  it('reports not ready when no readiness check is wired in', async () => {
    await request(buildTestApp()).get('/api/v1/ready').expect(503);
  });
});
