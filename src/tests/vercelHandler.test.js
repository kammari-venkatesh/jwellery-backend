import { createServer } from 'node:http';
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

async function invokeOverHttp(handler, path) {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    return {
      status: response.status,
      body: await response.json(),
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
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

  it.each([
    'mongodb+srv://admin:TopSecret999@cluster0.example.net/?retryWrites=true',
    'mongodb+srv://admin:TopSecret999@cluster0.example.net/test?retryWrites=true',
  ])(
    'fails closed with 503 without leaking credentials when production MONGODB_URI omits a DB or targets test (%s)',
    async (uri) => {
      const handler = createServerlessHandler({
        envSource: {
          NODE_ENV: 'production',
          MONGODB_URI: uri,
          CLIENT_ORIGIN: 'https://jwellery-frontend-azure.vercel.app',
          ADMIN_ORIGIN: 'https://jwellery-frontend-azure.vercel.app',
        },
      });
      const res = mockRes();

      await handler({ method: 'GET', url: '/api/v1/ready', headers: {} }, res);

      expect(res.statusCode).toBe(503);
      expect(res.body.success).toBe(false);
      expect(res.body.error.code).toBe('SERVICE_UNAVAILABLE');
      const serialized = JSON.stringify(res.body);
      expect(serialized).not.toContain('TopSecret999');
      expect(serialized).not.toContain('admin:');
    },
  );

  it('does not dispatch Express after the client disconnects during initialization', async () => {
    const handler = createServerlessHandler({
      envSource: { NODE_ENV: 'development', LOG_LEVEL: 'silent' },
    });
    const response = {
      ...mockRes(),
      destroyed: true,
      once() {
        throw new Error('Response listeners should not be attached after socket closure');
      },
    };
    await expect(
      handler({ method: 'GET', url: '/api/v1/health', headers: {} }, response),
    ).resolves.toBeUndefined();
    expect(response.body).toBeUndefined();
  });

  it('awaits synchronous and async Express responses over HTTP without dropping requests', async () => {
    const handler = createServerlessHandler({
      envSource: {
        NODE_ENV: 'development',
        CLIENT_ORIGIN: 'http://localhost:5173',
        ADMIN_ORIGIN: 'http://localhost:5174',
      },
    });

    const health = await invokeOverHttp(handler, '/api/v1/health');
    expect(health.status).toBe(200);
    expect(health.body.success).toBe(true);
    expect(health.body.data.status).toBe('healthy');

    const ready = await invokeOverHttp(handler, '/api/v1/ready');
    expect(ready.status).toBe(503);
    expect(ready.body.success).toBe(false);

    const root = await invokeOverHttp(handler, '/');
    expect(root.status).toBe(404);
    expect(root.body.success).toBe(false);
    expect(root.body.error.code).toBe('NOT_FOUND');
  });
});
