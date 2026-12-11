import { createServer } from 'node:http';

import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../app.js';
import { createDatabase } from '../../config/database.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { createShutdownHandler } from '../../utils/gracefulShutdown.js';
import { silentLogger, testConfig } from '../helpers.js';

// Live tests require an explicitly configured isolated loopback MongoDB.
const uri = process.env.MONGODB_TEST_URI;

const options = {
  serverSelectionTimeoutMS: 3000,
  maxPoolSize: 5,
  directConnection: true,
  logger: silentLogger,
};

describe('MongoDB (live)', () => {
  let database;
  let app;

  beforeAll(async () => {
    requireTestDatabaseUri(uri);
    database = createDatabase({ ...options, uri });
    app = createApp({
      config: testConfig(),
      logger: silentLogger,
      readinessCheck: async () => ({ database: await database.checkHealth() }),
    });
    await database.connect();
  });

  afterAll(async () => {
    await mongoose.disconnect();
  });

  it('connects and readiness returns 200', async () => {
    expect(mongoose.connection.readyState).toBe(1);
    expect(mongoose.connection.name).toMatch(/_test$/);

    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(200);
    expect(response.body.data.checks).toEqual({ database: 'up' });
  });

  it('readiness returns 503 once the connection is gone', async () => {
    await database.disconnect();

    const response = await request(app).get('/api/v1/ready');

    expect(response.status).toBe(503);
    expect(response.body.error.details).toEqual([{ dependency: 'database', status: 'down' }]);
  });

  it('recovers to 200 after reconnecting', async () => {
    await database.connect();

    await request(app).get('/api/v1/ready').expect(200);
  });

  it('closes the HTTP server and the MongoDB connection on graceful shutdown', async () => {
    const server = createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const exit = vi.fn();
    const shutdown = createShutdownHandler({
      server,
      database,
      logger: silentLogger,
      timeoutMs: 5000,
      exit,
    });

    await shutdown('test');

    expect(exit).toHaveBeenCalledWith(0);
    expect(server.listening).toBe(false);
    expect(mongoose.connection.readyState).toBe(0);
  });
});

describe('MongoDB connection failure (live driver, unreachable server)', () => {
  it('rejects within the server selection timeout and reports unhealthy', async () => {
    requireTestDatabaseUri(uri);
    const unreachable = new mongoose.Mongoose();
    const database = createDatabase({
      ...options,
      serverSelectionTimeoutMS: 500,
      uri: 'mongodb://127.0.0.1:1/jewellery_test',
      mongooseInstance: unreachable,
    });

    const started = Date.now();
    await expect(database.connect()).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(5000);
    await expect(database.checkHealth()).resolves.toBe(false);
    await unreachable.disconnect();
  });
});
