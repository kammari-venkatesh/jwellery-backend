// Phase 20A.1 scalability benchmark. The app runs in its own child process so server memory
// excludes the load generator. See docs/BACKEND_PERFORMANCE_AUDIT.md for the method.
//
//   MONGODB_TEST_URI=mongodb://127.0.0.1:27471/bench_test \
//     node scripts/phase20a1-benchmark.mjs /path/to/phase20a/backend [sizes] [levels]
import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { availableParallelism, arch, cpus, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { MongoClient } from 'mongodb';
import pino from 'pino';

import { requireTestDatabaseUri } from '../src/config/testDatabase.js';
import { contact, deliveryAddress, id, line, moduleAt, seed } from './catalogue-fixture.mjs';

const admin = 'http://localhost:5174';
const client = 'http://localhost:5173';
export const browse =
  '/products?category=category-1&finish=matte&availability=in-stock&maxPricePaise=5000&pageSize=24';
export const search = '/search?q=pearl+fixture&categoryScope=category-1';
const paths = [
  browse,
  search,
  '/products/' + id(1),
  '/admin/products?status=active',
  '/admin/inventory',
  '/me/cart',
  '/checkout/validate',
  '/me/orders',
];
const mib = (bytes) => Math.round(bytes / 2 ** 20);

function summary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (p) => Number(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]?.toFixed(2));
  return {
    count: values.length,
    p50: at(0.5),
    p95: at(0.95),
    ...(values.length >= 100 ? { p99: at(0.99) } : {}),
  };
}

function sumKeys(value, key) {
  if (!value || typeof value !== 'object') return 0;
  return Object.entries(value).reduce(
    (total, [name, child]) =>
      total + (name === key && typeof child === 'number' ? child : sumKeys(child, key)),
    0,
  );
}

/* ---------------------------------- server child ---------------------------------- */

async function serve(backend, uri, size) {
  const mongoose = createRequire(resolve(backend, 'package.json'))('mongoose');
  await mongoose.connect(requireTestDatabaseUri(uri), {
    directConnection: true,
    autoIndex: false,
    autoCreate: false,
    maxPoolSize: 10,
    waitQueueTimeoutMS: 3000,
    serverSelectionTimeoutMS: 5000,
    monitorCommands: true,
  });
  // Server-side command failures by command and error code, for attributing 5xx responses.
  const unhandled = {};
  const count = (key) => {
    unhandled[key] = (unhandled[key] ?? 0) + 1;
  };
  const driver = mongoose.connection.getClient();
  driver.on('commandFailed', ({ commandName, failure }) =>
    count('db ' + commandName + ' ' + (failure?.codeName ?? failure?.code ?? failure?.name)),
  );
  driver.on('connectionCheckOutFailed', ({ reason }) => count('pool checkout ' + reason));
  const { createApp } = await moduleAt(backend, 'app.js');
  const { loadEnv } = await moduleAt(backend, 'config/env.js');
  const { checkCommerceStorage } = await moduleAt(backend, 'services/commerce/storage.js');
  const discovery = await moduleAt(backend, 'services/catalogue/discovery.js');
  const { productListInput, productSearchInput } = await moduleAt(
    backend,
    'validation/catalogue.js',
  );
  const { Product } = await moduleAt(backend, 'models/Product.js');
  const { authService, cookies } = await seed(backend, mongoose, size, checkCommerceStorage);
  const config = loadEnv({ NODE_ENV: 'test', RATE_LIMIT_MAX: '100000', LOG_LEVEL: 'silent' });
  const app = createApp({
    config,
    authService,
    // Unhandled 5xx errors are counted by type (the handler logs no message or stack).
    logger: pino(
      { level: 'error' },
      {
        write(line) {
          const { errorType, req } = JSON.parse(line);
          count('http ' + (errorType ?? 'response') + ' ' + (req?.method ?? ''));
        },
      },
    ),
    catalogueWrites: true,
    commerceWrites: true,
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let peakRss = process.memoryUsage.rss();
  setInterval(() => {
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
  }, 25).unref();
  const memory = () => {
    const usage = process.memoryUsage();
    return {
      rss: mib(usage.rss),
      heapUsed: mib(usage.heapUsed),
      heapTotal: mib(usage.heapTotal),
      external: mib(usage.external),
      arrayBuffers: mib(usage.arrayBuffers),
      peakRss: mib(peakRss),
    };
  };

  async function explainQuery(path) {
    const [route, qs] = path.split('?');
    const schema = route === '/search' ? productSearchInput : productListInput;
    const query = schema.parse({ query: Object.fromEntries(new URLSearchParams(qs)) }).query;
    const inline = discovery.loadPublicTaxonomy ? await discovery.loadPublicTaxonomy() : undefined;
    const { stages } = discovery.cataloguePipeline(query, inline);
    // A deadline failure is a result to report, not a reason to stop the run.
    const time = async (read, runs = 5) => {
      const values = [];
      const failures = {};
      for (let i = 0; i < runs; i++) {
        const start = performance.now();
        try {
          await read();
          values.push(performance.now() - start);
        } catch (error) {
          const name = error.codeName ?? error.code ?? error.name;
          failures[name] = (failures[name] ?? 0) + 1;
        }
      }
      values.sort((a, b) => a - b);
      return {
        medianMs: values.length ? Number(values[Math.floor(values.length / 2)].toFixed(1)) : null,
        failures,
      };
    };
    // The uncapped DB time shows the true cost; the service call runs with the 3.5 s deadline.
    const db = await time(() => Product.aggregate(stages).option({ maxTimeMS: 60_000 }));
    const service = await time(() => discovery.listProducts(query, ['https://media.example.test']));
    const explain = await Product.aggregate(stages)
      .option({ maxTimeMS: 60_000 })
      .explain('executionStats');
    return {
      dbMedianMs: db.medianMs,
      serviceMedianMs: service.medianMs,
      serviceFailures: service.failures,
      docsExamined: sumKeys(explain, 'totalDocsExamined'),
      keysExamined: sumKeys(explain, 'totalKeysExamined'),
      slotBasedEngine: JSON.stringify(explain).includes('EQ_LOOKUP'),
      collectionScans: JSON.stringify(explain).includes('COLLSCAN'),
      stages: (explain.stages ?? []).map((stage) => Object.keys(stage)[0]),
    };
  }

  process.on('message', async ({ type }) => {
    if (type === 'memory') process.send({ type, value: memory() });
    else if (type === 'unhandled') {
      process.send({ type, value: { ...unhandled } });
      for (const key of Object.keys(unhandled)) delete unhandled[key];
    } else if (type === 'gc') {
      globalThis.gc?.();
      await sleep(200);
      globalThis.gc?.();
      process.send({ type, value: memory() });
    } else if (type === 'reset-peak') {
      peakRss = process.memoryUsage.rss();
      process.send({ type, value: memory() });
    } else if (type === 'explain') {
      const value = {};
      for (const path of [browse, search]) value[path] = await explainQuery(path);
      process.send({ type, value });
    } else if (type === 'stop') {
      await new Promise((done) => server.close(done));
      await mongoose.connection.db.dropDatabase();
      await mongoose.disconnect();
      process.send({ type, value: true }, () => process.exit(0));
    }
  });
  process.send({ type: 'ready', port: server.address().port, cookies, memory: memory() });
}

/* -------------------------------- load generator ---------------------------------- */

async function startServer(backend, uri, size) {
  const child = fork(fileURLToPath(import.meta.url), ['--server', backend, uri, String(size)], {
    execArgv: ['--expose-gc'],
  });
  const pending = [];
  let ready;
  const started = new Promise((done, failed) => {
    ready = done;
    child.once('exit', (code) => failed(new Error('Server child exited ' + code)));
  });
  child.on('message', (message) => {
    if (message.type === 'ready') ready(message);
    else pending.shift()?.(message.value);
  });
  let exited = null;
  child.once('exit', (code) => {
    exited = new Error('Server child exited ' + code);
    for (const done of pending.splice(0)) done({ error: exited.message });
  });
  const ask = (type) =>
    exited
      ? Promise.reject(exited)
      : new Promise((done) => {
          pending.push(done);
          child.send({ type });
        });
  return { child, ask, ...(await started) };
}

async function mongodSnapshot(mongo) {
  const status = await mongo.db('admin').command({ serverStatus: 1 });
  let cpuSeconds;
  try {
    const [minutes, seconds] = execFileSync('ps', ['-o', 'time=', '-p', String(status.pid)])
      .toString()
      .trim()
      .split(':');
    cpuSeconds = Number(minutes) * 60 + Number(seconds);
  } catch {
    cpuSeconds = null;
  }
  return {
    cpuSeconds,
    residentMiB: status.mem.resident,
    scannedObjects: status.metrics.queryExecutor.scannedObjects,
    scannedKeys: status.metrics.queryExecutor.scanned,
    cacheMiB: mib(status.wiredTiger.cache['bytes currently in the cache']),
  };
}

async function activeAggregations(mongo, database) {
  const { inprog } = await mongo
    .db('admin')
    .command({ currentOp: 1, active: true, ns: { $regex: '^' + database + '\\.' } });
  return inprog.filter((op) => op.command?.aggregate).length;
}

async function scenario(backend, rootUri, size, label, levels) {
  const database = 'b' + randomUUID().replaceAll('-', '').slice(0, 20) + '_test';
  const uri = rootUri.replace(/\/[^/]+$/, '/' + database);
  const mongo = await MongoClient.connect(rootUri.replace(/\/[^/]+$/, '/?directConnection=true'));
  const server = await startServer(backend, uri, size);
  const url = 'http://127.0.0.1:' + server.port + '/api/v1';
  async function call(path, payload, key) {
    const isAdmin = path.startsWith('/admin/');
    const headers = { Origin: isAdmin ? admin : client };
    if (isAdmin || path.startsWith('/me/'))
      headers.Cookie = server.cookies[isAdmin ? 'admin' : 'customer'];
    if (payload) headers['Content-Type'] = 'application/json';
    if (key) headers['Idempotency-Key'] = key;
    const start = performance.now();
    try {
      const result = await fetch(url + path, {
        headers,
        signal: AbortSignal.timeout(15_000),
        ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
      });
      const text = await result.text();
      return { latency: performance.now() - start, status: result.status, bytes: text.length };
    } catch (error) {
      return { latency: performance.now() - start, status: error.name, bytes: 0 };
    }
  }
  const checkout = { contact, deliveryAddress, lines: [line] };
  async function workload(concurrency, samples, tag) {
    await server.ask('reset-peak');
    const before = await mongodSnapshot(mongo);
    const outcomes = [];
    const start = performance.now();
    await Promise.all(
      Array.from({ length: concurrency }, (_, worker) =>
        (async () => {
          for (let i = worker; i < samples; i += concurrency) {
            const update = concurrency > 1 && i % 9 === 8;
            const path = update
              ? '/admin/inventory/' + line.variantId + '/adjustments'
              : paths[i % paths.length];
            const body = update
              ? { delta: 1, reason: 'Synthetic benchmark adjustment' }
              : path === '/checkout/validate'
                ? checkout
                : undefined;
            const key = update ? [label, size, tag, concurrency, i].join('-') : undefined;
            outcomes.push({ ...(await call(path, body, key)), path });
          }
        })(),
      ),
    );
    const duration = performance.now() - start;
    const after = await mongodSnapshot(mongo);
    const memory = await server.ask('memory');
    const errors = outcomes.filter((row) => row.status !== 200);
    return {
      concurrency,
      samples,
      rps: Number(((samples * 1000) / duration).toFixed(2)),
      latency: summary(outcomes.map((row) => row.latency)),
      errorRate: Number((errors.length / samples).toFixed(4)),
      http503: errors.filter((row) => row.status === 503).length,
      failures: errors.reduce((counts, row) => {
        counts[row.status] = (counts[row.status] ?? 0) + 1;
        return counts;
      }, {}),
      server: memory,
      mongod: {
        cpuSeconds:
          before.cpuSeconds === null
            ? null
            : Number((after.cpuSeconds - before.cpuSeconds).toFixed(2)),
        residentMiB: after.residentMiB,
        cacheMiB: after.cacheMiB,
        docsExaminedPerRequest: Math.round(
          (after.scannedObjects - before.scannedObjects) / samples,
        ),
        keysExaminedPerRequest: Math.round((after.scannedKeys - before.scannedKeys) / samples),
      },
      lingeringAggregations: await activeAggregations(mongo, database),
      unhandledServerErrors: await server.ask('unhandled'),
      endpoints: Object.fromEntries(
        paths.concat('/admin/inventory/' + line.variantId + '/adjustments').flatMap((path) => {
          const rows = outcomes.filter((row) => row.path === path);
          if (!rows.length) return [];
          return [
            [
              path,
              {
                ...summary(rows.map((row) => row.latency)),
                meanBytes: Math.round(rows.reduce((n, row) => n + row.bytes, 0) / rows.length),
                failures: rows.filter((row) => row.status !== 200).length,
                http503: rows.filter((row) => row.status === 503).length,
                statuses: rows.reduce((counts, row) => {
                  counts[row.status] = (counts[row.status] ?? 0) + 1;
                  return counts;
                }, {}),
              },
            ],
          ];
        }),
      ),
    };
  }
  try {
    const startMemory = server.memory;
    const cold = await call(browse);
    const explain = await server.ask('explain');
    const workloads = [];
    for (const concurrency of levels) {
      workloads.push(
        await workload(concurrency, concurrency === 1 ? 24 : concurrency * 8, 'w' + concurrency),
      );
    }
    let sustained = null;
    if (size === 1000) {
      // Repeated 50-client rounds, then an idle period, to detect unbounded growth.
      const rounds = [];
      for (let round = 0; round < 4; round++) {
        const result = await workload(50, 400, 'sustained' + round);
        rounds.push({ round, rps: result.rps, p95: result.latency.p95, ...result.server });
      }
      await sleep(15_000);
      const idle = await server.ask('memory');
      const collected = await server.ask('gc');
      sustained = { rounds, afterIdle15s: idle, afterForcedGc: collected };
    }
    return {
      size,
      label,
      startMemory,
      cold: { latency: Number(cold.latency.toFixed(2)), status: cold.status },
      explain,
      workloads,
      sustained,
    };
  } finally {
    await server.ask('stop');
    await mongo.close();
  }
}

if (process.argv[2] === '--server') {
  const [backend, uri, size] = process.argv.slice(3);
  await serve(backend, uri, Number(size));
} else {
  const [baseline, sizes = '100,1000,5000,10000,20000', levels = '1,10,25,50'] =
    process.argv.slice(2);
  assert(
    baseline,
    'Usage: node scripts/phase20a1-benchmark.mjs /path/to/baseline [sizes] [levels]',
  );
  const candidate = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const uri = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
  const productCounts = sizes.split(',').map(Number);
  const concurrency = levels.split(',').map(Number);
  assert(productCounts.every((size) => Number.isInteger(size) && size > 0 && size <= 50_000));
  assert(concurrency.every((level) => [1, 10, 25, 50].includes(level)));
  process.stdout.write(
    JSON.stringify({
      hardware: {
        arch: arch(),
        cpu: cpus()[0]?.model,
        parallelism: availableParallelism(),
        ramBytes: totalmem(),
        node: process.version,
      },
    }) + '\n',
  );
  for (const size of productCounts) {
    for (const [label, directory] of [
      ['baseline', resolve(baseline)],
      ['candidate', candidate],
    ]) {
      const result = await scenario(directory, uri, size, label, concurrency);
      process.stdout.write(JSON.stringify(result) + '\n');
    }
  }
}
