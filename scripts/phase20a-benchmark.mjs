import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { availableParallelism, arch, cpus, totalmem } from 'node:os';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import pino from 'pino';

import { requireTestDatabaseUri } from '../src/config/testDatabase.js';
import { contact, deliveryAddress, id, line, moduleAt, seed } from './catalogue-fixture.mjs';

const admin = 'http://localhost:5174';
const client = 'http://localhost:5173';
const browse =
  '/products?category=category-1&finish=matte&availability=in-stock&maxPricePaise=5000&pageSize=24';
const paths = [
  browse,
  '/search?q=pearl+fixture&categoryScope=category-1',
  '/products/' + id(1),
  '/admin/products?status=active',
  '/admin/inventory',
  '/me/cart',
  '/checkout/validate',
  '/me/orders',
];
const equivalence = [
  '/products',
  '/products/' + id(1),
  browse,
  '/products?finish=matte',
  '/products?availability=out-of-stock',
  '/products?maxPricePaise=1250',
  '/products?sort=bestselling&pageSize=7&page=3',
  '/products?view=bestsellers',
  '/products?view=new-arrivals&collection=collection-1',
  '/products?categoryScope=category-1&subcategoryScope=edit&collection=collection-2',
  '/products?finish=matte&availability=out-of-stock&material=brass&stone=glass&sort=price-desc',
  '/products?categoryScope=does-not-exist',
  '/products?excludeProductId=' + id(1) + '&sort=price-asc',
  '/search?q=pearl+fixture&finish=polished&sort=relevance',
  '/search?q=nonexistent',
];

function elapsedSummary(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (p) => Number(sorted[Math.ceil(p * sorted.length) - 1]?.toFixed(2));
  return {
    count: values.length,
    p50: percentile(0.5),
    p95: percentile(0.95),
    ...(values.length >= 100 ? { p99: percentile(0.99) } : {}),
  };
}

function stageStats(explain) {
  return (
    explain.stages?.map((stage) => {
      const { queryPlanner, executionStats } = stage.$cursor ?? {};
      return {
        stage: Object.keys(stage)[0],
        returned: stage.nReturned ?? executionStats?.nReturned,
        ms: executionStats?.executionTimeMillis ?? stage.executionTimeMillisEstimate,
        docs: executionStats?.totalDocsExamined ?? stage.totalDocsExamined,
        keys: executionStats?.totalKeysExamined ?? stage.totalKeysExamined,
        index: queryPlanner?.winningPlan?.inputStage?.indexName ?? stage.indexesUsed,
      };
    }) ?? []
  );
}

async function scenario(backend, rootUri, size, runName, maximum) {
  const mongoose = createRequire(resolve(backend, 'package.json'))('mongoose');
  const uri = rootUri.replace(/\/[^/]+$/, '/bench_' + randomUUID().replaceAll('-', '') + '_test');
  await mongoose.connect(requireTestDatabaseUri(uri), {
    directConnection: true,
    monitorCommands: true,
    autoIndex: false,
    autoCreate: false,
    maxPoolSize: 10,
    waitQueueTimeoutMS: 3000,
    serverSelectionTimeoutMS: 5000,
  });
  const db = mongoose.connection.db;
  try {
    const { createApp } = await moduleAt(backend, 'app.js');
    const { loadEnv } = await moduleAt(backend, 'config/env.js');
    const { checkCommerceStorage } = await moduleAt(backend, 'services/commerce/storage.js');
    const { cataloguePipeline } = await moduleAt(backend, 'services/catalogue/discovery.js');
    const { productListInput } = await moduleAt(backend, 'validation/catalogue.js');
    const { Product } = await moduleAt(backend, 'models/Product.js');
    const { authService, cookies } = await seed(backend, mongoose, size, checkCommerceStorage);
    const driver = mongoose.connection.getClient();
    let commands = 0,
      checkoutFailures = 0,
      checkoutMs = 0,
      checkedOut = 0,
      peakPool = 0;
    driver.on('commandStarted', () => commands++);
    driver.on('connectionCheckOutFailed', () => checkoutFailures++);
    driver.on('connectionCheckedOut', (event) => {
      checkoutMs += event.durationMS;
      peakPool = Math.max(++checkedOut, peakPool);
    });
    driver.on('connectionCheckedIn', () => checkedOut--);

    const config = loadEnv({ NODE_ENV: 'test', RATE_LIMIT_MAX: '100000', LOG_LEVEL: 'silent' });
    const app = createApp({
      config,
      authService,
      logger: pino({ level: 'silent' }),
      catalogueWrites: true,
      commerceWrites: true,
    });
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/api/v1';
    async function call(path, payload, key) {
      const isAdmin = path.startsWith('/admin/');
      const headers = { Origin: isAdmin ? admin : client };
      if (isAdmin || path.startsWith('/me/'))
        headers.Cookie = cookies[isAdmin ? 'admin' : 'customer'];
      if (payload) headers['Content-Type'] = 'application/json';
      if (key) headers['Idempotency-Key'] = key;
      const start = performance.now();
      const result = await fetch(url + path, {
        headers,
        signal: AbortSignal.timeout(12000),
        ...(payload ? { method: 'POST', body: JSON.stringify(payload) } : {}),
      });
      const text = await result.text();
      const { requestId: _requestId, ...body } = JSON.parse(text);
      return {
        latency: performance.now() - start,
        status: result.status,
        bytes: Buffer.byteLength(text),
        body,
      };
    }
    try {
      const cold = await call(browse);
      const fixtureResults =
        size <= 1000
          ? await Promise.all(
              equivalence.map(async (path) => {
                const result = await call(path);
                assert.equal(result.status, 200, path);
                return result.body;
              }),
            )
          : [];
      const query = productListInput.parse({
        query: Object.fromEntries(new URLSearchParams(browse.split('?')[1])),
      }).query;
      const exposure =
        size <= 5000
          ? stageStats(
              await Product.aggregate(cataloguePipeline(query).stages).explain('executionStats'),
            )
          : [];
      const version = (await db.admin().command({ buildInfo: 1 })).version;
      const workloads = [];
      const checkout = { contact, deliveryAddress, lines: [line] };
      for (const concurrency of [1, 10, 25, 50].filter((level) => level <= maximum)) {
        const selected = concurrency === 1 && size > 5000 ? [browse, paths[1]] : paths;
        const samples =
          concurrency === 1 ? selected.length * (size >= 5000 ? 3 : 8) : concurrency * 8;
        const outcomes = [];
        const start = performance.now();
        const startCpu = process.cpuUsage();
        const startRss = process.memoryUsage.rss();
        let peakRss = startRss;
        const memory = setInterval(() => {
          peakRss = Math.max(peakRss, process.memoryUsage.rss());
        }, 50);
        const initialCommands = commands,
          initialFailures = checkoutFailures,
          initialWait = checkoutMs;
        peakPool = checkedOut;
        try {
          await Promise.all(
            Array.from({ length: concurrency }, (_, worker) =>
              (async () => {
                for (let i = worker; i < samples; i += concurrency) {
                  const update = concurrency > 1 && i % 9 === 8;
                  const path = update
                    ? '/admin/inventory/' + line.variantId + '/adjustments'
                    : selected[i % selected.length];
                  const body = update
                    ? { delta: 1, reason: 'Synthetic benchmark adjustment' }
                    : path === '/checkout/validate'
                      ? checkout
                      : undefined;
                  let result;
                  try {
                    result = await call(
                      path,
                      body,
                      update
                        ? 'bench-' + runName + '-' + size + '-' + concurrency + '-' + i
                        : undefined,
                    );
                  } catch (error) {
                    result = { status: error.name, bytes: 0, latency: 12000 };
                  }
                  outcomes.push({ ...result, body: undefined, path });
                }
              })(),
            ),
          );
        } finally {
          clearInterval(memory);
        }
        const endRss = process.memoryUsage.rss();
        const duration = performance.now() - start;
        const cpu = process.cpuUsage(startCpu);
        workloads.push({
          concurrency,
          samples,
          rps: Number(((samples * 1000) / duration).toFixed(2)),
          latency: elapsedSummary(outcomes.map((row) => row.latency)),
          failures: outcomes
            .filter((row) => row.status !== 200)
            .reduce((counts, row) => {
              counts[row.status] = (counts[row.status] ?? 0) + 1;
              return counts;
            }, {}),
          dbCommandsPerRequest: Number(((commands - initialCommands) / samples).toFixed(2)),
          poolCheckoutFailures: checkoutFailures - initialFailures,
          poolCheckoutMs: checkoutMs - initialWait,
          peakPool,
          startRss,
          endRss,
          peakRss: Math.max(peakRss, endRss),
          appCpuMs: (cpu.user + cpu.system) / 1000,
          endpoints: Object.fromEntries(
            [...new Set(outcomes.map(({ path }) => path))].map((path) => {
              const rows = outcomes.filter((row) => row.path === path);
              return [
                path,
                {
                  ...elapsedSummary(rows.map((row) => row.latency)),
                  meanBytes: Math.round(rows.reduce((n, row) => n + row.bytes, 0) / rows.length),
                  failures: rows.filter((row) => row.status !== 200).length,
                },
              ];
            }),
          ),
        });
      }
      return {
        size,
        version,
        cold: { latency: cold.latency, status: cold.status },
        fixtureResults,
        explain: exposure,
        workloads,
      };
    } finally {
      await new Promise((done) => server.close(done));
    }
  } finally {
    await db.dropDatabase();
    await mongoose.disconnect();
  }
}

if (process.argv[2] === '--worker') {
  const [backend, uri, size, runName, maximum] = process.argv.slice(3);
  process.send(await scenario(backend, uri, Number(size), runName, Number(maximum)), () =>
    process.disconnect(),
  );
} else {
  const [baseline, sizes = '100,1000,5000,20000', levels = '50'] = process.argv.slice(2);
  assert(
    baseline,
    'Usage: node scripts/phase20a-benchmark.mjs /path/to/baseline-backend [sizes] [maxConcurrency]',
  );
  const candidate = resolve(fileURLToPath(new URL('..', import.meta.url)));
  const uri = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
  const productCounts = sizes.split(',').map(Number);
  assert(productCounts.every((size) => [100, 1000, 5000, 20000].includes(size)));
  assert([1, 10, 25, 50].includes(Number(levels)));
  const run = (directory, size, label) =>
    new Promise((done, failed) => {
      const child = fork(fileURLToPath(import.meta.url), [
        '--worker',
        resolve(directory),
        uri,
        size,
        label,
        size === 1000 ? levels : '1',
      ]);
      let result;
      child.on('message', (value) => {
        result = value;
      });
      child.once('error', failed);
      child.once('exit', (code) =>
        result && code === 0 ? done(result) : failed(new Error('Benchmark worker failed')),
      );
    });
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
    const old = await run(baseline, size, 'baseline');
    const next = await run(candidate, size, 'candidate');
    assert.deepEqual(
      next.fixtureResults,
      old.fixtureResults,
      'Catalogue API contract differs from the baseline',
    );
    const compared = old.fixtureResults.length;
    delete old.fixtureResults;
    delete next.fixtureResults;
    process.stdout.write(JSON.stringify({ size, compared, baseline: old, candidate: next }) + '\n');
  }
}
