import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import { createStorageCheck } from '../config/storageReadiness.js';
import { silentLogger, testConfig } from './helpers.js';

describe('transactional storage readiness', () => {
  it('shares checks and refreshes expired positive and negative results', async () => {
    const database = { connectionGeneration: 1 };
    const verify = vi
      .fn()
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new Error('index unavailable'))
      .mockResolvedValue(true);
    let time = 0;
    const check = createStorageCheck(database, verify, { ttlMs: 10, now: () => time });
    expect(await Promise.all([check(), check()])).toEqual([true, true]);
    expect(verify).toHaveBeenCalledTimes(1);

    time = 10;
    expect(await Promise.all([check(), check()])).toEqual([false, false]);
    expect(verify).toHaveBeenCalledTimes(2);

    time = 20;
    expect(await check()).toBe(true);
  });

  it('discards in-flight and cached checks on disconnect and uses the new connection', async () => {
    const database = { connectionGeneration: 1 };
    const pending = Promise.withResolvers();
    const verify = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(true);
    const check = createStorageCheck(database, verify);
    const first = check();
    database.connectionGeneration = null;
    expect(await check()).toBe(false);
    database.connectionGeneration = 2;
    expect(await check()).toBe(true);
    pending.resolve(true);
    expect(await first).toBe(false);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('preserves the connectivity probe and independently reports unavailable write storage', async () => {
    const app = createApp({
      config: testConfig(),
      logger: silentLogger,
      readinessCheck: async () => ({ database: true }),
      writeReadinessCheck: async () => ({
        authentication: true,
        catalogue: false,
        commerceStorage: false,
      }),
    });
    const connectivity = await request(app).get('/api/v1/ready').expect(200);
    expect(connectivity.body.data.checks).toEqual({ database: 'up' });
    const writes = await request(app).get('/api/v1/ready/writes').expect(503);
    expect(writes.headers['cache-control']).toBe('no-store');
    expect(writes.body.error.details).toEqual([
      { dependency: 'authentication', status: 'up' },
      { dependency: 'catalogue', status: 'down' },
      { dependency: 'commerceStorage', status: 'down' },
    ]);
  });
  it('blocks credentials mutations before reaching the authentication service', async () => {
    const register = vi.fn();
    const app = createApp({
      config: testConfig(),
      logger: silentLogger,
      authenticationReady: async () => false,
      authService: { register },
    });
    const response = await request(app)
      .post('/api/v1/auth/register')
      .set('Origin', 'http://localhost:5173')
      .send({
        fullName: 'Fixture Name',
        email: 'fixture@example.test',
        password: 'my-test-passphrase-123',
      })
      .expect(503);
    expect(response.body.error.code).toBe('SERVICE_UNAVAILABLE');
    expect(register).not.toHaveBeenCalled();
  });
});
