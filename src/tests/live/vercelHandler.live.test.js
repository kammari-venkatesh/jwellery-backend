import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { createServerlessHandler } from '../../../api/index.js';
import {
  provisionAdministrator,
  rotateAdministratorPassword,
} from '../../../scripts/provision-admin.mjs';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { AuthSession } from '../../models/AuthSession.js';
import { Category } from '../../models/Category.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { StockAdjustment } from '../../models/StockAdjustment.js';
import { User } from '../../models/User.js';
import { adminAccountKey } from '../../services/auth/adminIdentity.js';
import { createAuthService } from '../../services/auth/authService.js';
import { hashPassword } from '../../services/auth/password.js';
import { digestSecret } from '../../services/auth/secrets.js';
import {
  catalogueControlCollection,
  catalogueModels,
} from '../../services/catalogue/writeStorage.js';
import { commerceModels } from '../../services/commerce/storage.js';

const clientOrigin = 'https://shop.example.test';
const adminOrigin = 'https://admin.example.test';
const password = 'isolated Vercel fixture passphrase';
const customerEmail = 'customer-vercel@example.test';
const adminUsername = 'admin-vercel';

function getCookie(response, name = '__Host-ayra_session') {
  const [header] = response.headers['set-cookie'];
  expect(header.startsWith(name + '=')).toBe(true);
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
    await User.create({
      email: adminAccountKey(adminUsername),
      role: 'admin',
      fullName: 'Admin Fixture',
      passwordHash,
    });

    await mongoose.disconnect();
    handler = createServerlessHandler({
      envSource: {
        NODE_ENV: 'production',
        MONGODB_URI: uri,
        CLIENT_ORIGIN: clientOrigin,
        ADMIN_ORIGIN: adminOrigin,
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
    expect(mongoose.connection.db.databaseName).toBe(new URL(uri).pathname.slice(1));
    expect(mongoose.connection.db.databaseName).not.toBe('test');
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

  it('requires admin origin, commits one inventory adjustment for concurrent replays, and blocks commerce', async () => {
    const signIn = (origin) =>
      request(handler)
        .post('/api/v1/auth/login')
        .set('Origin', origin)
        .set('X-Ayra-Session', 'admin');
    await signIn(clientOrigin).send({ username: adminUsername, password }).expect(401);
    const login = await signIn(adminOrigin).send({ username: adminUsername, password }).expect(200);
    const cookie = getCookie(login, '__Host-ayra_admin_session');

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

  it('isolates customer and admin sessions on one production origin', async () => {
    const username = 'admin-unified-vercel';
    await User.create({
      email: adminAccountKey(username),
      role: 'admin',
      fullName: 'Unified Admin Fixture',
      passwordHash: await hashPassword(password),
    });

    const unified = createServerlessHandler({
      envSource: {
        NODE_ENV: 'production',
        MONGODB_URI: uri,
        CLIENT_ORIGIN: clientOrigin,
        ADMIN_ORIGIN: clientOrigin,
        LOG_LEVEL: 'silent',
      },
    });
    const login = () => request(unified).post('/api/v1/auth/login').set('Origin', clientOrigin);
    const markAdmin = (call) => call.set('X-Ayra-Session', 'admin');
    await login().send({ username, password }).expect(400);
    await markAdmin(login()).send({ email: customerEmail, password }).expect(400);
    await markAdmin(login())
      .send({ username, password: 'incorrect fixture passphrase' })
      .expect(401);
    await markAdmin(login()).send({ username: 'missing-operator', password }).expect(401);

    const customerLogin = await login().send({ email: customerEmail, password }).expect(200);
    const adminLogin = await markAdmin(login())
      .send({ username: username.toUpperCase(), password })
      .expect(200);
    const customerCookie = getCookie(customerLogin);
    const adminCookieName = '__Host-ayra_admin_session';
    const adminCookie = getCookie(adminLogin, adminCookieName);
    expect(customerLogin.headers['set-cookie'][0]).toContain('Max-Age=86400');
    expect(adminLogin.headers['set-cookie'][0]).toContain('Max-Age=14400');
    const both = customerCookie + '; ' + adminCookie;
    const session = (cookie = both) =>
      request(unified).get('/api/v1/auth/session').set('Cookie', cookie);
    expect((await session().expect(200)).body.data.customer.email).toBe(customerEmail);
    expect((await markAdmin(session()).expect(200)).body.data.administrator.username).toBe(
      username,
    );
    expect((await markAdmin(session(customerCookie)).expect(200)).body.data.customer).toBeNull();

    const inventory = '/api/v1/admin/inventory/' + variant.publicId;
    const withBoth = (call) => call.set('Origin', clientOrigin).set('Cookie', both);
    await request(unified).get('/api/v1/products/vercel-fixture-ring').expect(200);
    for (const path of ['/api/v1/admin/products', inventory]) {
      await markAdmin(request(unified).get(path).set('Cookie', customerCookie)).expect(401);
      await request(unified).get(path).set('Cookie', both).expect(200);
    }
    const initial = await withBoth(request(unified).get(inventory)).expect(200);
    const adjustmentKey = randomUUID();
    const adjust = () =>
      withBoth(request(unified).post(inventory + '/adjustments'))
        .set('Idempotency-Key', adjustmentKey)
        .send({ delta: 1, reason: 'Unified origin fixture adjustment' });
    const [adjusted, replay] = await Promise.all([adjust().expect(200), adjust().expect(200)]);
    expect(adjusted.body.data).toEqual(replay.body.data);
    expect(adjusted.body.data.inventory.availableStock).toBe(
      initial.body.data.inventory.availableStock + 1,
    );
    expect(await StockAdjustment.countDocuments({ requestKey: adjustmentKey })).toBe(1);

    const cart = '/api/v1/me/cart';
    const wishlist = '/api/v1/me/wishlist';
    const line = { productId: 'vercel-fixture-ring', variantId: variant.publicId, quantity: 2 };
    await request(unified).get(cart).set('Cookie', adminCookie).expect(401);
    const added = await withBoth(request(unified).post(cart + '/items'))
      .send(line)
      .expect(200);
    expect(added.body.data.cart.lines).toEqual([expect.objectContaining(line)]);
    const saved = await withBoth(
      request(unified).put(wishlist + '/items/' + line.productId),
    ).expect(200);
    expect(saved.body.data.wishlist.items).toEqual([
      expect.objectContaining({ productId: line.productId }),
    ]);
    const quote = await withBoth(request(unified).post('/api/v1/checkout/quote'))
      .send({
        lines: [line],
        contact: { fullName: 'Customer Fixture', mobile: '9876543210', email: customerEmail },
        deliveryAddress: {
          line1: 'Fixture Street',
          city: 'Mumbai',
          state: 'Maharashtra',
          pinCode: '400001',
          country: 'IN',
        },
      })
      .expect(200);
    expect(quote.body.data.quote.totals).toMatchObject({
      merchandiseSubtotalPaise: 250198,
      payablePaise: null,
    });
    await withBoth(request(unified).post('/api/v1/orders'))
      .set('Idempotency-Key', randomUUID())
      .send({ quoteId: randomUUID() })
      .expect(503);

    const logout = (cookie = both) =>
      request(unified).post('/api/v1/auth/logout').set('Cookie', cookie);
    await markAdmin(logout()).expect(403);
    await markAdmin(logout()).set('Origin', 'https://other.example.test').expect(403);
    const wrongRoleCookie =
      '__Host-ayra_session=' + adminCookie.slice(adminCookie.indexOf('=') + 1);
    await logout(wrongRoleCookie).set('Origin', clientOrigin).expect(200);
    expect((await markAdmin(session()).expect(200)).body.data.administrator.username).toBe(
      username,
    );

    const customerSecret = customerCookie.slice(customerCookie.indexOf('=') + 1);
    await AuthSession.collection.updateOne(
      { digest: digestSecret(customerSecret) },
      { $set: { expiresAt: new Date(0) } },
    );
    expect((await session().expect(200)).body.data.customer).toBeNull();
    expect((await markAdmin(session()).expect(200)).body.data.administrator.username).toBe(
      username,
    );

    const replacement = getCookie(
      await login().send({ email: customerEmail, password }).expect(200),
    );
    const cleared = await markAdmin(logout()).set('Origin', clientOrigin).expect(200);
    expect(getCookie(cleared, adminCookieName)).toBe(adminCookieName + '=');
    expect((await markAdmin(session()).expect(200)).body.data.customer).toBeNull();
    expect((await session(replacement).expect(200)).body.data.customer.email).toBe(customerEmail);
    const customerLogout = await logout(replacement).set('Origin', clientOrigin).expect(200);
    expect(getCookie(customerLogout)).toBe('__Host-ayra_session=');
    expect((await session(replacement).expect(200)).body.data.customer).toBeNull();
  });

  it('provisions a username once and authenticates without TOTP or verified email', async () => {
    const username = 'provisioned-admin';
    const args = {
      uri,
      dbName: mongoose.connection.db.databaseName,
      username,
      fullName: 'Provisioned Admin',
      password,
    };
    const provisioned = await provisionAdministrator(args);
    expect(provisioned).toMatchObject({ role: 'admin', username });
    const stored = await User.findOne({ email: adminAccountKey(username) })
      .select('+passwordHash +adminMfaSecret')
      .lean();
    expect(stored.emailVerifiedAt).toBeNull();
    expect(stored.adminMfaSecret).toBeUndefined();
    expect(stored.passwordHash).toMatch(/^scrypt-v1\$/);
    expect(stored.passwordHash).not.toBe(password);
    await expect(
      provisionAdministrator({
        ...args,
        username: username.toUpperCase(),
        fullName: 'Duplicate Admin',
      }),
    ).rejects.toThrow(/already exists/);
    const login = await request(handler)
      .post('/api/v1/auth/login')
      .set('Origin', adminOrigin)
      .set('X-Ayra-Session', 'admin')
      .send({ username, password })
      .expect(200);
    expect(login.body.data.administrator).toMatchObject({ username, emailVerified: false });
    expect(login.body.data.administrator).not.toHaveProperty('email');
    getCookie(login, '__Host-ayra_admin_session');
  });

  it('rotates only the selected administrator password and revokes existing admin sessions', async () => {
    const username = 'admin-rotation-fixture';
    const dbName = mongoose.connection.db.databaseName;
    const replacement = 'fresh isolated rotation passphrase';
    await provisionAdministrator({ uri, dbName, username, fullName: 'Rotation Fixture', password });

    const login = (passphrase) =>
      request(handler)
        .post('/api/v1/auth/login')
        .set('Origin', adminOrigin)
        .set('X-Ayra-Session', 'admin')
        .send({ username, password: passphrase });
    const customerLogin = await request(handler)
      .post('/api/v1/auth/login')
      .set('Origin', clientOrigin)
      .send({ email: customerEmail, password })
      .expect(200);
    const oldAdmin = getCookie(await login(password).expect(200), '__Host-ayra_admin_session');
    const customer = getCookie(customerLogin);
    await request(handler).get('/api/v1/admin/products').set('Cookie', oldAdmin).expect(200);
    await expect(
      rotateAdministratorPassword({ uri, dbName, username, password: 'too-short' }),
    ).rejects.toThrow(/15–128/);

    await expect(
      rotateAdministratorPassword({
        uri,
        dbName,
        username: username.toUpperCase(),
        password: replacement,
      }),
    ).resolves.toMatchObject({ username });
    await request(handler).get('/api/v1/admin/products').set('Cookie', oldAdmin).expect(401);
    const customerSession = await request(handler)
      .get('/api/v1/auth/session')
      .set('Cookie', customer)
      .expect(200);
    expect(customerSession.body.data.customer.email).toBe(customerEmail);
    await login(password).expect(401);
    await login(replacement).expect(200);
    await expect(
      rotateAdministratorPassword({
        uri,
        dbName,
        username: 'absent-rotation-fixture',
        password: replacement,
      }),
    ).rejects.toThrow(/No administrator/);
    expect(await User.exists({ email: adminAccountKey('absent-rotation-fixture') })).toBeNull();
  });

  it('keeps local-only administrators and short passwords out of production', async () => {
    const username = 'local-fixture';
    const shortPassword = 'short-test';
    const passwordHash = await hashPassword(shortPassword);
    const localAccount = await User.create({
      email: adminAccountKey(username),
      role: 'admin',
      fullName: 'Local Fixture',
      passwordHash,
      adminDevelopmentOnly: true,
    });
    const localAuth = createAuthService({ allowLocalAdmin: true });
    const local = await localAuth.signIn(
      { username, password: shortPassword },
      { adminOrigin: true, expectedRole: 'admin' },
    );
    expect(local.user.username).toBe(username);
    expect(await localAuth.sessions.resolve(local.session.secret)).toMatchObject({
      user: { username },
    });

    const signIn = (name) =>
      request(handler)
        .post('/api/v1/auth/login')
        .set('Origin', adminOrigin)
        .set('X-Ayra-Session', 'admin')
        .send({ username: name, password: shortPassword })
        .expect(401);
    await signIn(username);
    await User.create({
      email: adminAccountKey('weak-imported'),
      role: 'admin',
      fullName: 'Imported Fixture',
      passwordHash,
    });
    await signIn('weak-imported');

    const session = await localAuth.sessions.issue(localAccount);
    await request(handler)
      .get('/api/v1/admin/products')
      .set('Cookie', '__Host-ayra_admin_session=' + session.secret)
      .expect(401);
  });

  it('limits admin sign-in attempts even when the username changes', async () => {
    const limited = createServerlessHandler({
      envSource: {
        NODE_ENV: 'production',
        MONGODB_URI: uri,
        CLIENT_ORIGIN: clientOrigin,
        ADMIN_ORIGIN: adminOrigin,
        AUTH_RATE_LIMIT_MAX: '2',
        LOG_LEVEL: 'silent',
      },
    });
    const signIn = (username) =>
      request(limited)
        .post('/api/v1/auth/login')
        .set('Origin', adminOrigin)
        .set('X-Ayra-Session', 'admin')
        .send({ username, password });
    await signIn('unknown-admin').expect(401);
    await signIn('UNKNOWN-ADMIN').expect(401);
    await signIn('different-admin').expect(429);
  });
});
