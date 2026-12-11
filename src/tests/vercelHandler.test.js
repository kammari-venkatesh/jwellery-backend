import { describe, expect, it } from 'vitest';

import { createServerlessHandler } from '../../api/index.js';

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    },
  };
  return res;
}

describe('Vercel serverless API handler (api/index.js)', () => {
  it('returns sanitized 503 JSON instead of crashing when production env is incomplete', async () => {
    const handler = createServerlessHandler({ envSource: { NODE_ENV: 'production' } });
    const res = mockRes();

    await handler({ method: 'GET', url: '/api/v1/health', headers: {} }, res);

    expect(res.statusCode).toBe(503);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(res.body.error.details.some((line) => line.includes('MONGODB_URI'))).toBe(true);
  });
});
