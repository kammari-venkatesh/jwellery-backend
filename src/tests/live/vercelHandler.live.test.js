import { randomBytes, randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createServerlessHandler } from '../../../api/index.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { AuthSession } from '../../models/AuthSession.js';
import { Category } from '../../models/Category.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { StockAdjustment } from '../../models/StockAdjustment.js';
import { User } from '../../models/User.js';
import { sealAdminTotp, totpCode } from '../../services/auth/adminMfa.js';
import { hashPassword } from '../../services/auth/password.js';
import {
  catalogueControlCollection,
  catalogueModels,
} from '../../services/catalogue/writeStorage.js';
import { commerceModels } from '../../services/commerce/storage.js';

const clientOrigin = 'https://shop.example.test';
const adminOrigin = 'https://admin.example.test';
const password = 'isolated Vercel fixture passphrase';
const adminKey = randomBytes(32);
const adminSeed = randomBytes(20);
const customerEmail = 'customer-vercel@example.test';
const adminEmail = 'admin-vercel@example.test';

function getCookie(response) {
  const [header] = response.headers['set-cookie'];
  expect(header).toMatch(/^__Host-ayra_session=/);
  expect(header).toMatch(/; Path=\//);
  expect(header).toContain('; Secure');
  expect(header).toContain('; HttpOnly');
  expect(header).toContain('; SameSite=Lax');
  expect(header).not.toMatch(/; Domain=/i);
  return header.split(';', 1)[0];
}

describe('Vercel adapter with an isolated MongoDB replica set', () => {
  let uri;
  let handler;
  let client;
  let variant;

  beforeAll(async () => {
    const base = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    uri = requireTestDatabaseUri(
      base.replace(/[^/]+$/, 'vercel_' + randomUUID().replaceAll('-', '') + '_test'),
    );
    await mongoose.connect(uri, { directConnection: true, autoIndex: false, autoCreate: false });
    for (const model of [User, AuthSession, ...catalogueModels, ...commerceModels])
      await model.createIndexes();

    await mongoose.connection.db
      .collection(catalogueControlCollection)
      .insertOne({ _id: 'catalogue', revision: 0 });
    const category = await Category.create({ name: 'Rings', slug: 'rings', status: 'active' });
    const product = await Product.create({
      publicId: 'vercel-fixture-ring',
      slug: 'vercel-fixture-ring',
      name: 'Synthetic Vercel Ring',
      description: 'Isolated fixture',
      categoryId: category._id,
      status: 'active',
      publishedAt: new Date(),
    });
    variant = await ProductVariant.create({
      publicId: 'vercel-fixture-matte',
      productId: product._id,
      status: 'active',
      saleEnabled: true,
      pricePaise: 125099,
      options: { finish: 'matte' },
    });
    await Inventory.create({ variantId: variant._id, availableStock: 5 });

    const passwordHash = await hashPassword(password);
    await User.create({
      email: customerEmail,
      fullName: 'Customer Fixture',
      passwordHash,
      emailVerifiedAt: new Date(),
    });
    const admin = new User({
      email: adminEmail,
      role: 'admin',
      fullName: 'Admin Fixture',
      passwordHash,
      emailVerifiedAt: new Date(),
    });
    admin.adminMfaSecret = sealAdminTotp(adminSeed, adminKey, admin.publicId);
    await admin.save();

    await mongoose.disconnect();
    handler = createServerlessHandler({
      envSource: {
        NODE_ENV: 'production',
        MONGODB_URI: uri,
        CLIENT_ORIGIN: clientOrigin,
        ADMIN_ORIGIN: adminOrigin,
        AUTH_ADMIN_TOTP_KEY: adminKey.toString('base64url'),
        LOG_LEVEL: 'silent',
        MONGODB_MAX_POOL_SIZE: '4',
      },
    });
  });

  afterAll(async () => {
    if (mongoose.connection.db?.databaseName === new URL(uri).pathname.slice(1))
      await mongoose.connection.db.dropDatabase();
    await mongoose.disconnect();
  });

  it('keeps liveness independent and shares one connection, app and auth index check across cold requests', async () => {
    const connect = vi.spyOn(mongoose, 'connect');
    const authIndexes = vi.spyOn(User.collection, 'listIndexes');
    await request(handler).get('/api/v1/health?probe=cold').expect(200);
    await request(handler).head('/api/v1/health/').expect(200);
    expect(connect).not.toHaveBeenCalled();
    expect(mongoose.connection.readyState).toBe(0);

    const coldStart = performance.now();
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => request(handler).get('/api/v1/ready').expect(200)),
    );
    const coldMs = performance.now() - coldStart;
    expect(responses.every(({ body }) => body.data.checks.database === 'up')).toBe(true);
    client = mongoose.connection.getClient();
    expect(client.options.maxPoolSize).toBe(4);
    expect(client.options.minPoolSize).toBe(0);
    expect(client.options.waitQueueTimeoutMS).toBe(3000);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(authIndexes).toHaveBeenCalledTimes(1);

    const capabilities = await request(handler).get('/api/v1/ready/writes').expect(200);
    expect(capabilities.body.data.checks).toEqual({
      authentication: 'up',
      catalogue: 'up',
      commerceStorage: 'up',
    });
    const warmStart = performance.now();
    const pages = await Promise.all(
      Array.from({ length: 8 }, () =>
        request(handler).get('/api/v1/products?pageSize=2').expect(200),
      ),
    );
    expect(pages.every(({ body }) => body.meta.totalItems === 1)).toBe(true);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(authIndexes).toHaveBeenCalledTimes(1);
    expect(mongoose.connection.getClient()).toBe(client);
    process.stdout.write(
      'VERCEL_ADAPTER_LOCAL ' +
        JSON.stringify({
          coldReadyBatchMs: Number(coldMs.toFixed(1)),
          warmCatalogueBatchMs: Number((performance.now() - warmStart).toFixed(1)),
          concurrency: 8,
          connections: connect.mock.calls.length,
          poolMax: client.options.maxPoolSize,
        }) +
        '\n',
    );
  });

  it('persists and revokes secure customer sessions across a reconnect and enforces CSRF', async () => {
    const login = await request(handler)
      .post('/api/v1/auth/login')
      .set('Origin', clientOrigin)
      .send({ email: customerEmail, password })
      .expect(200);
    const cookie = getCookie(login);
    expect(login.headers['cache-control']).toBe('no-store');

    const session = () => request(handler).get('/api/v1/auth/session').set('Cookie', cookie);
    expect((await session().expect(200)).body.data.customer.email).toBe(customerEmail);
    const logout = () => request(handler).post('/api/v1/auth/logout').set('Cookie', cookie);
    expect((await logout().expect(403)).body.error.code).toBe('CSRF_REJECTED');
    expect(
      (await logout().set('Origin', 'https://untrusted.example.test').expect(403)).body.error.code,
    ).toBe('CORS_REJECTED');

    const previousClient = mongoose.connection.getClient();
    await mongoose.disconnect();
    await request(handler).get('/api/v1/health').expect(200);
    expect(mongoose.connection.readyState).toBe(0);
    const recovered = await session().expect(200);
    expect(recovered.body.data.customer.email).toBe(customerEmail);
    expect(mongoose.connection.getClient()).not.toBe(previousClient);

    const cleared = await logout().set('Origin', clientOrigin).expect(200);
    expect(getCookie(cleared)).toBe('__Host-ayra_session=');
    expect((await session().expect(200)).body.data.customer).toBeNull();
    await request(handler).get('/api/v1/me/cart').set('Cookie', cookie).expect(401);
  });

  it('requires admin origin and TOTP, commits one inventory adjustment for concurrent replays, and blocks commerce', async () => {
    const signIn = (origin) => request(handler).post('/api/v1/auth/login').set('Origin', origin);
    await signIn(adminOrigin).send({ email: adminEmail, password }).expect(401);
    const mfaCode = totpCode(adminSeed, Math.floor(Date.now() / 30000));
    await signIn(clientOrigin).send({ email: adminEmail, password, mfaCode }).expect(401);
    const login = await signIn(adminOrigin)
      .send({ email: adminEmail, password, mfaCode })
      .expect(200);
    const cookie = getCookie(login);

    const inventory = '/api/v1/admin/inventory/' + variant.publicId;
    await request(handler)
      .get(inventory)
      .set('Origin', clientOrigin)
      .set('Cookie', cookie)
      .expect(403);
    const current = await request(handler)
      .get(inventory)
      .set('Origin', adminOrigin)
      .set('Cookie', cookie)
      .expect(200);
    expect(current.body.data.inventory.availableStock).toBe(5);

    const key = randomUUID();
    const adjust = (delta) =>
      request(handler)
        .post(inventory + '/adjustments')
        .set('Origin', adminOrigin)
        .set('Cookie', cookie)
        .set('Idempotency-Key', key)
        .send({ delta, reason: 'Serverless fixture adjustment' });

    const [first, replay] = await Promise.all([adjust(2).expect(200), adjust(2).expect(200)]);
    expect(first.body.data).toEqual(replay.body.data);
    expect(first.body.data.inventory.availableStock).toBe(7);
    await adjust(3).expect(409);
    expect(await StockAdjustment.countDocuments({ requestKey: key })).toBe(1);
    expect((await Inventory.findOne({ variantId: variant._id })).availableStock).toBe(7);

    await request(handler)
      .post('/api/v1/orders')
      .set('Origin', clientOrigin)
      .set('Idempotency-Key', randomUUID())
      .send({ quoteId: randomUUID() })
      .expect(503);
    await request(handler)
      .post('/api/v1/admin/orders/reservations/expire')
      .set('Origin', adminOrigin)
      .set('Cookie', cookie)
      .expect(503);
  });
});
