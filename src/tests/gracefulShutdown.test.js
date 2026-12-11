import { describe, expect, it, vi } from 'vitest';

import { createShutdownHandler } from '../utils/gracefulShutdown.js';

import { silentLogger } from './helpers.js';

function fakeServer(closeError) {
  return { close: vi.fn((callback) => callback(closeError)), closeIdleConnections: vi.fn() };
}

describe('graceful shutdown', () => {
  it('closes the HTTP server, then the database, then exits 0', async () => {
    const order = [];
    const server = fakeServer();
    server.close.mockImplementation((callback) => {
      order.push('server');
      callback();
    });
    const database = { disconnect: vi.fn(async () => order.push('database')) };
    const exit = vi.fn();

    const shutdown = createShutdownHandler({
      server,
      database,
      logger: silentLogger,
      timeoutMs: 1000,
      exit,
    });
    await shutdown('SIGTERM');

    expect(order).toEqual(['server', 'database']);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('runs only once even if signalled repeatedly', async () => {
    const server = fakeServer();
    const database = { disconnect: vi.fn(async () => {}) };
    const exit = vi.fn();
    const shutdown = createShutdownHandler({
      server,
      database,
      logger: silentLogger,
      timeoutMs: 1000,
      exit,
    });

    await Promise.all([shutdown('SIGTERM'), shutdown('SIGINT')]);

    expect(server.close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });

  it('exits 1 when closing fails', async () => {
    const exit = vi.fn();
    const shutdown = createShutdownHandler({
      server: fakeServer(new Error('close failed')),
      database: { disconnect: vi.fn() },
      logger: silentLogger,
      timeoutMs: 1000,
      exit,
    });

    await shutdown('SIGTERM');

    expect(exit).toHaveBeenCalledWith(1);
  });
});
