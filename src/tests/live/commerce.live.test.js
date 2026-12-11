import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../app.js';
import { createDatabase } from '../../config/database.js';
import { loadEnv } from '../../config/env.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { AuthSession } from '../../models/AuthSession.js';
import { Category } from '../../models/Category.js';
import { CheckoutQuote } from '../../models/CheckoutQuote.js';
import { CommerceOrder } from '../../models/CommerceOrder.js';
import { CustomerCommerce } from '../../models/CustomerCommerce.js';
import { Inventory } from '../../models/Inventory.js';
import { PaymentEvent } from '../../models/PaymentEvent.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { User } from '../../models/User.js';
import { adminAccountKey } from '../../services/auth/adminIdentity.js';
import { createAuthService } from '../../services/auth/authService.js';
import { hashPassword } from '../../services/auth/password.js';
import {
  catalogueControlCollection,
  catalogueModels,
} from '../../services/catalogue/writeStorage.js';
import {
  createSandboxPaymentAdapter,
  createSandboxPolicy,
} from '../../services/commerce/sandbox.js';
import { checkCommerceStorage, commerceModels } from '../../services/commerce/storage.js';
import { silentLogger, testConfig } from '../helpers.js';

const shop = 'http://localhost:5173';
const adminOrigin = 'http://localhost:5174';
const api = '/api/v1';
const mediaOrigin = 'https://media.example.test';
const photo = {
  url: mediaOrigin + '/jewellery.webp',
  alt: 'A test jewellery piece',
  role: 'primary',
};
const delivery = {
  line1: 'Fixture Private Lane',
  line2: 'Private Suite',
  city: 'Pune',
  state: 'Maharashtra',
  pinCode: '411001',
  country: 'IN',
};
const contact = {
  fullName: 'Private Fixture',
  email: 'isolated-shopper@example.test',
  mobile: '9876543210',
};
const signingKey = randomBytes(32);
const makeKey = () => randomUUID();

describe('Phase 17 commerce using an isolated replica set', () => {
  let db;
  let app;
  let initialReady;
  let config;
  let authService;
  let policy;
  let root;
  let itemNumber = 0;
  let clock = Date.now();
  const cookies = {};
  const providerEvents = new Map();

  function get(path, { cookies: cookie, token, target = app } = {}) {
    let call = request(target).get(api + path);
    if (cookie) call = call.set('Cookie', cookie);
    if (token) call = call.set('Authorization', 'Bearer ' + token);
    return call;
  }

  function send(
    method,
    path,
    body,
    { cookies: cookie, token, key, origin = shop, target = app } = {},
  ) {
    const client = request(target);
    let call = client[method](api + path).set('Origin', origin);
    if (cookie) call = call.set('Cookie', cookie);
    if (token) call = call.set('Authorization', 'Bearer ' + token);
    if (key) call = call.set('Idempotency-Key', key);
    if (body !== undefined) call = call.send(body);
    return call;
  }

  function provider(event, signature) {
    const raw = JSON.stringify(event);
    return request(app)
      .post(api + '/payments/webhooks/sandbox')
      .type('json')
      .set(
        'X-Sandbox-Signature',
        signature ?? createHmac('sha256', signingKey).update(raw).digest('hex'),
      )
      .send(raw);
  }

  async function inventory(amount, pricePaise = 1000) {
    itemNumber += 1;
    const productId = 'commerce-product-' + itemNumber;
    const variantId = 'opaque-' + randomUUID();
    const product = await Product.create({
      publicId: productId,
      slug: productId,
      name: 'Fixture Original',
      description: 'Isolated synthetic data',
      categoryId: root._id,
      status: 'active',
    });
    const variant = await ProductVariant.create({
      publicId: variantId,
      productId: product._id,
      pricePaise,
      status: 'active',
      saleEnabled: true,
      options: { finish: 'matte' },
    });
    const stock = await Inventory.create({ variantId: variant._id, availableStock: amount });
    return {
      line: { productId, variantId, quantity: 1 },
      productId: product._id,
      variantRef: variant._id,
      stockId: stock._id,
    };
  }

  const checkout = (lines) => ({ contact, deliveryAddress: delivery, lines });
  const quote = async (lines, cookie) =>
    (
      await send('post', '/checkout/quote', checkout(lines), {
        cookies: cookie,
      }).expect(200)
    ).body.data.quote;
  const place = (snapshot, cookie, key = makeKey()) =>
    send(
      'post',
      '/orders',
      { quoteId: snapshot.quoteId },
      {
        cookies: cookie,
        token: snapshot.guestToken,
        key,
      },
    );
  const balance = (item) =>
    Inventory.findById(item.stockId).select('availableStock reservedStock').lean();

  async function payable(item, cookie = cookies.alice) {
    const snapshot = await quote([item.line], cookie);
    const placement = await place(snapshot, cookie).expect(201);
    const id = placement.body.data.order.id;
    const payment = await send('post', '/orders/' + id + '/payment', undefined, {
      cookies: cookie,
      token: snapshot.guestToken,
    }).expect(200);
    return { snapshot, id, reference: payment.body.data.payment.reference };
  }

  const paidEvent = (flow, fields = {}) => ({
    eventId: randomUUID(),
    type: 'paid',
    reference: flow.reference,
    amountPaise: flow.snapshot.totals.payablePaise,
    currency: 'INR',
    ...fields,
  });
  const admin = (path, body) =>
    send('post', '/admin/orders' + path, body, { cookies: cookies.admin, origin: adminOrigin });

  beforeAll(async () => {
    const target = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = requireTestDatabaseUri(
      target.replace(/[^/]+$/, 'commerce_' + randomUUID().replaceAll('-', '') + '_test'),
    );
    db = createDatabase({
      uri,
      directConnection: true,
      logger: silentLogger,
      serverSelectionTimeoutMS: 4000,
      maxPoolSize: 10,
    });
    await db.connect();
    initialReady = await checkCommerceStorage().catch(() => false);
    for (const Model of [...catalogueModels, ...commerceModels, User, AuthSession])
      await Model.createIndexes();
    await mongoose.connection.db
      .collection(catalogueControlCollection)
      .insertOne({ _id: 'catalogue', revision: 0 });
    const ready = await checkCommerceStorage();
    if (!ready)
      throw new Error('Phase 17 live tests require a disposable replica set with declared indexes');

    config = testConfig({ AUTH_RATE_LIMIT_MAX: '100', CATALOGUE_MEDIA_ORIGINS: mediaOrigin });
    authService = createAuthService();
    for (const name of ['alice', 'bob', 'admin']) {
      const account = await User.create({
        email: name === 'admin' ? adminAccountKey(name) : name + '@isolated.example.test',
        fullName: name,
        role: name === 'admin' ? name : 'customer',
        emailVerifiedAt: new Date(),
        passwordHash: 'test-only-no-login',
      });
      const session = await authService.sessions.issue(account);
      cookies[name] = (name === 'admin' ? 'ayra_admin_session=' : 'ayra_session=') + session.secret;
    }
    root = await Category.create({ name: 'Fixtures', slug: 'fixtures', status: 'active' });
    const adapter = createSandboxPaymentAdapter({
      signingKey,
      lookupEvent: async (reference) => providerEvents.get(reference) ?? null,
    });
    policy = createSandboxPolicy({
      uri,
      adapter,
      quoteTtlMs: 60_000,
      reservationTtlMs: 120_000,
      shippingPaise: 20,
      taxPaise: 30,
      discountPaise: 0,
    });
    app = createApp({
      config,
      logger: silentLogger,
      authService,
      commerceWrites: ready,
      commerceSandbox: policy,
      commerceClock: () => clock,
    });
  });

  afterAll(async () => db?.disconnect());

  it('requires explicit commerce indexes in a fresh isolated database', () => {
    expect(initialReady).toBe(false);
    expect(mongoose.connection.name).toMatch(/^commerce_[a-f0-9]{32}_test$/);
  });

  it('persists variant-specific bag mutations with authoritative prices and owner-only access', async () => {
    const item = await inventory(6);
    await get('/me/cart').expect(401);
    await get('/me/cart', { cookies: cookies.admin }).expect(401);
    await send(
      'post',
      '/me/cart/items',
      { ...item.line, pricePaise: 1 },
      { cookies: cookies.alice },
    ).expect(400);
    await send('post', '/me/cart/items', item.line, {
      cookies: cookies.alice,
      origin: adminOrigin,
    }).expect(403);
    const added = await send('post', '/me/cart/items', item.line, {
      cookies: cookies.alice,
    }).expect(200);
    expect(added.body.data.cart.lines[0]).toMatchObject({ unitPricePaise: 1000, quantity: 1 });
    await send('post', '/me/cart/items', item.line, { cookies: cookies.alice }).expect(200);
    const changed = await send(
      'patch',
      '/me/cart/items/' + item.line.variantId,
      { quantity: 4 },
      { cookies: cookies.alice },
    ).expect(200);
    expect(changed.body.data.cart.merchandiseSubtotalPaise).toBe(4000);
    expect(
      (await get('/me/cart', { cookies: cookies.bob }).expect(200)).body.data.cart.lines,
    ).toEqual([]);
    expect(await balance(item)).toMatchObject({ availableStock: 6, reservedStock: 0 });
    await Inventory.updateOne({ _id: item.stockId }, { availableStock: 0 });
    const stale = await get('/me/cart', { cookies: cookies.alice }).expect(200);
    expect(stale.body.data.cart.lines[0].status).toBe('unavailable');
    await send('delete', '/me/cart/items/' + item.line.variantId, undefined, {
      cookies: cookies.alice,
    }).expect(200);
    await send('delete', '/me/cart', undefined, { cookies: cookies.alice }).expect(200);
  });

  it('merges and limits matching guests, ignores unrelated items and replays the same key once', async () => {
    const existing = await inventory(10);
    const merged = await inventory(3);
    await send('post', '/me/cart/items', existing.line, { cookies: cookies.alice }).expect(200);
    const body = {
      lines: [
        { ...merged.line, quantity: 2 },
        { ...merged.line, quantity: 2 },
        { productId: 'unrelated-product', variantId: 'unrelated-variant', quantity: 1 },
      ],
    };
    const key = makeKey();
    const submit = () => send('post', '/me/cart/merge', body, { cookies: cookies.alice, key });
    const [first, duplicate] = await Promise.all([submit(), submit()]);
    expect(first.status).toBe(200);
    expect(duplicate.status).toBe(200);
    expect(first.body.data.cart).toEqual(duplicate.body.data.cart);
    expect(first.body.data.cart.acknowledgements).toContainEqual(
      expect.objectContaining({
        variantId: merged.line.variantId,
        requestedQuantity: 4,
        acceptedQuantity: 3,
        status: 'adjusted',
        reason: 'stock-limit',
      }),
    );
    expect(first.body.data.cart.lines).toHaveLength(2);
    await send(
      'post',
      '/me/cart/merge',
      { lines: [...body.lines].reverse() },
      { cookies: cookies.alice, key },
    ).expect(200);
    await send(
      'post',
      '/me/cart/merge',
      { lines: [merged.line] },
      { cookies: cookies.alice, key },
    ).expect(409);
    const other = await send(
      'post',
      '/me/cart/merge',
      { lines: [merged.line] },
      { cookies: cookies.bob, key },
    ).expect(200);
    expect(other.body.data.cart.lines).toHaveLength(1);
    expect(await balance(merged)).toMatchObject({ availableStock: 3, reservedStock: 0 });
  });

  it('serializes distinct bag merges and rejects conflicting variant relationships', async () => {
    const item = await inventory(8);
    const merge = (lines) =>
      send('post', '/me/cart/merge', { lines }, { cookies: cookies.alice, key: makeKey() });
    await Promise.all([
      merge([{ ...item.line, quantity: 3 }]).expect(200),
      merge([{ ...item.line, quantity: 3 }]).expect(200),
    ]);
    const mismatched = await merge([
      item.line,
      { ...item.line, productId: 'wrong-product' },
    ]).expect(200);
    expect(mismatched.body.data.cart.acknowledgements[0]).toMatchObject({
      acceptedQuantity: 0,
      reason: 'variant-product-mismatch',
    });
    const state = await get('/me/cart', { cookies: cookies.alice }).expect(200);
    expect(
      state.body.data.cart.lines.find(({ variantId }) => variantId === item.line.variantId)
        .quantity,
    ).toBe(6);
  });

  it('deduplicates wishlist by product and reports archived products without draft metadata', async () => {
    const item = await inventory(0);
    const path = '/me/wishlist/items/' + item.line.productId;
    await send('put', path, undefined, { cookies: cookies.alice }).expect(200);
    const key = makeKey();
    const body = { productIds: [item.line.productId, 'unknown-public-id', item.line.productId] };
    const submit = () => send('post', '/me/wishlist/merge', body, { cookies: cookies.alice, key });
    const [first, second] = await Promise.all([submit(), submit()]);
    expect(first.status).toBe(200);
    expect(first.body.data.wishlist).toEqual(second.body.data.wishlist);
    expect(first.body.data.wishlist.items).toHaveLength(1);
    expect(first.body.data.wishlist.items[0].status).toBe('sold-out');
    expect(first.body.data.wishlist.acknowledgements).toContainEqual(
      expect.objectContaining({ productId: 'unknown-public-id', status: 'rejected' }),
    );
    await Product.updateOne({ _id: item.productId }, { status: 'archived' });
    const list = await get('/me/wishlist', { cookies: cookies.alice }).expect(200);
    expect(list.body.data.wishlist.items[0]).toMatchObject({ status: 'archived', product: null });
    await send('delete', path, undefined, { cookies: cookies.alice }).expect(200);
  });

  it('creates private checkout-aligned addresses and applies owner-only default changes', async () => {
    const fields = { ...delivery, fullName: contact.fullName, mobile: contact.mobile };
    const one = await send('post', '/me/addresses', fields, { cookies: cookies.alice }).expect(201);
    const first = one.body.data.addresses[0];
    expect(first).toMatchObject({ mobile: '+919876543210', pinCode: '411001', isDefault: true });
    const two = await send(
      'post',
      '/me/addresses',
      { ...fields, line1: 'Second private address', isDefault: true },
      { cookies: cookies.alice },
    ).expect(201);
    const second = two.body.data.addresses.find(({ id }) => id !== first.id);
    expect(second.isDefault).toBe(true);
    await send(
      'patch',
      '/me/addresses/' + first.id,
      { city: 'Mumbai' },
      { cookies: cookies.bob },
    ).expect(404);
    const edited = await send(
      'patch',
      '/me/addresses/' + first.id,
      { city: 'Mumbai' },
      { cookies: cookies.alice },
    ).expect(200);
    expect(edited.body.data.addresses[0]).toMatchObject({ city: 'Mumbai', line2: 'Private Suite' });
    const deleted = await send('delete', '/me/addresses/' + second.id, undefined, {
      cookies: cookies.alice,
    }).expect(200);
    expect(deleted.body.data.addresses[0].isDefault).toBe(true);
    expect(
      (await get('/me/addresses', { cookies: cookies.bob }).expect(200)).body.data.addresses,
    ).toEqual([]);
  });

  it('validates guest checkout and fails closed in production even with an injected sandbox policy', async () => {
    const item = await inventory(200);
    const production = loadEnv({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
      CLIENT_ORIGIN: 'https://store.example.test',
      ADMIN_ORIGIN: 'https://admin.example.test',
    });
    const target = createApp({
      config: production,
      logger: silentLogger,
      authService,
      commerceWrites: true,
      commerceSandbox: policy,
    });
    const publicRequest = { target, origin: 'https://store.example.test' };
    const response = await send(
      'post',
      '/checkout/quote',
      checkout([item.line]),
      publicRequest,
    ).expect(200);
    expect(response.body.data.quote).toMatchObject({
      status: 'incomplete',
      lines: [expect.objectContaining({ availableQuantity: 10 })],
      quoteId: null,
      expiresAt: null,
      totals: {
        merchandiseSubtotalPaise: 1000,
        shippingPaise: null,
        taxPaise: null,
        discountPaise: null,
        payablePaise: null,
      },
      blockers: expect.arrayContaining(['PAYMENT_PROVIDER_UNAVAILABLE']),
    });
    await send(
      'post',
      '/checkout/validate',
      checkout([{ ...item.line, productId: 'wrong-product' }]),
      publicRequest,
    )
      .expect(200)
      .expect(({ body }) => expect(body.data.validation.lines[0].status).toBe('removed'));
    await send(
      'post',
      '/orders',
      { quoteId: randomUUID() },
      { ...publicRequest, key: makeKey() },
    ).expect(503);
    await send('post', '/orders/' + randomUUID() + '/payment', undefined, publicRequest).expect(
      503,
    );
    await send('post', '/payments/webhooks/sandbox', {}, publicRequest).expect(503);

    const adminRequest = {
      target,
      origin: 'https://admin.example.test',
      cookies: '__Host-' + cookies.admin,
    };
    const orderId = randomUUID();
    for (const action of ['cancellation', 'refund-request']) {
      await send('post', '/orders/' + orderId + '/' + action, undefined, publicRequest).expect(503);
      await send('post', '/admin/orders/' + orderId + '/' + action, undefined, adminRequest).expect(
        503,
      );
    }
    await send(
      'post',
      '/admin/orders/' + orderId + '/fulfilment',
      {
        action: 'ship',
        carrierReference: 'fixture-carrier',
        trackingReference: 'fixture-tracking',
      },
      adminRequest,
    ).expect(503);
    await send('post', '/admin/orders/' + orderId + '/reconcile', undefined, adminRequest).expect(
      503,
    );
    expect(await CheckoutQuote.countDocuments()).toBe(0);
    expect(await CommerceOrder.countDocuments()).toBe(0);
    expect(await PaymentEvent.countDocuments()).toBe(0);
    expect(await balance(item)).toMatchObject({ availableStock: 200, reservedStock: 0 });
  });

  it('rejects expired quotes, stale prices and another customer’s quote', async () => {
    const item = await inventory(4);
    const expired = await quote([item.line], cookies.alice);
    clock += 61_000;
    await place(expired, cookies.alice).expect(409);
    const priced = await quote([item.line], cookies.alice);
    await place(priced, cookies.bob).expect(404);
    await ProductVariant.updateOne({ _id: item.variantRef }, { pricePaise: 1200 });
    await place(priced, cookies.alice).expect(409);
    expect(await balance(item)).toMatchObject({ availableStock: 4, reservedStock: 0 });
  });

  it('creates one order and reservation for concurrent retries and preserves historical snapshots', async () => {
    const item = await inventory(4);
    const snapshot = await quote([item.line], cookies.alice);
    const key = makeKey();
    const [first, replay] = await Promise.all([
      place(snapshot, cookies.alice, key),
      place(snapshot, cookies.alice, key),
    ]);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(first.body.data.order).toEqual(replay.body.data.order);
    const id = first.body.data.order.id;
    expect(await balance(item)).toMatchObject({ availableStock: 3, reservedStock: 1 });
    const alternate = await quote([item.line], cookies.alice);
    await place(alternate, cookies.alice, key).expect(409);
    await place(snapshot, cookies.alice).expect(409);
    await Product.updateOne({ _id: item.productId }, { name: 'Changed after purchase attempt' });
    await ProductVariant.updateOne({ _id: item.variantRef }, { pricePaise: 5000 });
    const detail = await get('/me/orders/' + id, { cookies: cookies.alice }).expect(200);
    expect(detail.body.data.order.lines[0]).toMatchObject({
      productName: 'Fixture Original',
      unitPricePaise: 1000,
    });
    await get('/me/orders/' + id, { cookies: cookies.bob }).expect(404);
    await get('/admin/orders?id=' + id, { cookies: cookies.bob }).expect(401);
    const adminList = await get('/admin/orders?id=' + id, { cookies: cookies.admin }).expect(200);
    expect(adminList.body.meta.totalItems).toBe(1);
    expect(adminList.text).not.toContain(contact.email);
  });

  it('prevents overselling and rolls back all lines if a reservation cannot complete', async () => {
    const item = await inventory(1);
    const first = await quote([item.line], cookies.alice);
    const second = await quote([item.line], cookies.bob);
    const attempts = await Promise.all([place(first, cookies.alice), place(second, cookies.bob)]);
    expect(attempts.map(({ status }) => status).sort()).toEqual([201, 409]);
    expect(await balance(item)).toMatchObject({ availableStock: 0, reservedStock: 1 });
    const healthy = await inventory(2);
    const corrupt = await inventory(2);
    const lineA = healthy.line.variantId < corrupt.line.variantId ? healthy : corrupt;
    const lineB = lineA === healthy ? corrupt : healthy;
    // Model a legacy balance inconsistency on the second variant, past what catalogue reads can see.
    await Inventory.updateOne({ _id: lineB.stockId }, { reservedStock: Number.MAX_SAFE_INTEGER });
    const multi = await quote([lineA.line, lineB.line], cookies.alice);
    await place(multi, cookies.alice).expect(409);
    expect(await balance(lineA)).toMatchObject({ availableStock: 2, reservedStock: 0 });
    expect(await CommerceOrder.exists({ quoteId: multi.quoteId })).toBeNull();
    expect((await CheckoutQuote.findOne({ publicId: multi.quoteId })).consumedAt).toBeUndefined();
  });

  it('requires the guest capability, stores only its digest, and never links by email', async () => {
    const item = await inventory(3);
    const guestCheckout = await quote([item.line]);
    const guestToken = guestCheckout.guestToken;
    expect(guestToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await send(
      'post',
      '/orders',
      { quoteId: guestCheckout.quoteId },
      { cookies: cookies.alice, key: makeKey() },
    ).expect(404);
    const placement = await place(guestCheckout).expect(201);
    const id = placement.body.data.order.id;
    await get('/orders/' + id).expect(404);
    await get('/orders/' + id, { token: randomBytes(32).toString('base64url') }).expect(404);
    await get('/me/orders/' + id, { cookies: cookies.alice }).expect(404);
    const authorized = await get('/orders/' + id, { token: guestToken }).expect(200);
    expect(authorized.text).not.toMatch(
      /contact|deliveryAddress|guestDigest|variantRef|Fixture Private Lane/,
    );
    const stored = await CommerceOrder.findOne({ publicId: id }).select('+guestDigest').lean();
    expect(stored.guestDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(stored.guestDigest).not.toBe(guestToken);
    expect(stored.customerId).toBeUndefined();
  });

  it('releases reservations on cancel and expiry exactly once', async () => {
    const cancelled = await inventory(3);
    const cancelQuote = await quote([cancelled.line], cookies.alice);
    const id = (await place(cancelQuote, cookies.alice).expect(201)).body.data.order.id;
    const path = '/orders/' + id + '/cancellation';
    await send('post', path, undefined, { cookies: cookies.bob }).expect(404);
    for (let i = 0; i < 2; i++)
      await send('post', path, undefined, { cookies: cookies.alice }).expect(200);
    expect(await balance(cancelled)).toMatchObject({ availableStock: 3, reservedStock: 0 });

    const expiring = await inventory(2);
    const expiringQuote = await quote([expiring.line], cookies.alice);
    const expiryId = (await place(expiringQuote, cookies.alice).expect(201)).body.data.order.id;
    clock += 121_000;
    await Promise.all([
      admin('/reservations/expire').expect(200),
      admin('/reservations/expire').expect(200),
    ]);
    const expired = await get('/admin/orders/' + expiryId, { cookies: cookies.admin }).expect(200);
    expect(expired.body.data.order).toMatchObject({
      orderState: 'expired',
      reservation: { state: 'released' },
    });
    expect(await balance(expiring)).toMatchObject({ availableStock: 2, reservedStock: 0 });
  });

  it('rejects invalid signatures and handles duplicate and out-of-order payment events', async () => {
    const item = await inventory(3);
    const payment = await payable(item);
    await provider(paidEvent(payment), '0'.repeat(64)).expect(401);
    const failed = paidEvent(payment, { type: 'failed' });
    await provider(failed).expect(200);
    const paid = paidEvent(payment);
    const [initial, repeated] = await Promise.all([provider(paid), provider(paid)]);
    expect(initial.status).toBe(200);
    expect(repeated.status).toBe(200);
    expect([initial, repeated].map(({ body }) => body.data.event.duplicate).sort()).toEqual([
      false,
      true,
    ]);
    await provider({ ...paid, amountPaise: paid.amountPaise + 1 }).expect(409);
    await provider(paidEvent(payment, { type: 'failed' })).expect(200);
    const order = await get('/admin/orders/' + payment.id, { cookies: cookies.admin }).expect(200);
    expect(order.body.data.order).toMatchObject({
      orderState: 'confirmed',
      paymentState: 'paid',
      reservation: { state: 'committed' },
    });
    expect(await balance(item)).toMatchObject({ availableStock: 2, reservedStock: 0 });
    expect(await PaymentEvent.countDocuments({ eventId: paid.eventId })).toBe(1);
  });

  it('records unknown or unmatched events and flags amount/currency mismatches and late payments', async () => {
    const wrong = await inventory(3);
    const flow = await payable(wrong);
    await provider(paidEvent(flow, { type: 'metadata' }))
      .expect(200)
      .expect(({ body }) => expect(body.data.event.outcome).toBe('ignored'));
    await provider(paidEvent(flow, { reference: 'unknown-reference' }))
      .expect(200)
      .expect(({ body }) => expect(body.data.event.outcome).toBe('unmatched'));
    await provider(paidEvent(flow, { amountPaise: 1, currency: 'USD' }))
      .expect(200)
      .expect(({ body }) => expect(body.data.event.outcome).toBe('reconciliation'));
    expect(await balance(wrong)).toMatchObject({ availableStock: 2, reservedStock: 1 });
    const lateItem = await inventory(2);
    const late = await payable(lateItem);
    clock += 121_000;
    await provider(paidEvent(late))
      .expect(200)
      .expect(({ body }) => expect(body.data.event.outcome).toBe('reconciliation'));
    const order = await get('/admin/orders/' + late.id, { cookies: cookies.admin }).expect(200);
    expect(order.body.data.order).toMatchObject({
      orderState: 'expired',
      reconciliationRequired: true,
      paymentState: 'reconciliation_required',
    });
    expect(await balance(lateItem)).toMatchObject({ availableStock: 2, reservedStock: 0 });
  });

  it('reconciles through the adapter lookup with the same idempotent event processor', async () => {
    const item = await inventory(4);
    const flow = await payable(item);
    await admin('/' + flow.id + '/reconcile')
      .expect(200)
      .expect(({ body }) => expect(body.data.reconciliation.outcome).toBe('unavailable'));
    providerEvents.set(flow.reference, paidEvent(flow));
    await admin('/' + flow.id + '/reconcile')
      .expect(200)
      .expect(({ body }) =>
        expect(body.data.reconciliation).toEqual({ outcome: 'applied', duplicate: false }),
      );
    await admin('/' + flow.id + '/reconcile')
      .expect(200)
      .expect(({ body }) => expect(body.data.reconciliation.duplicate).toBe(true));
    expect(await balance(item)).toMatchObject({ availableStock: 3, reservedStock: 0 });
  });

  it('guards fulfilment and refund actions and never restocks committed orders automatically', async () => {
    const item = await inventory(2);
    const shipped = await payable(item);
    await admin('/' + shipped.id + '/fulfilment', { action: 'prepare' }).expect(409);
    await provider(paidEvent(shipped)).expect(200);
    await admin('/' + shipped.id + '/fulfilment', { action: 'deliver' }).expect(409);
    await admin('/' + shipped.id + '/fulfilment', { action: 'prepare' }).expect(200);
    await admin('/' + shipped.id + '/fulfilment', {
      action: 'ship',
      carrierReference: 'fixture-carrier',
      trackingReference: 'fixture-ref',
    }).expect(200);
    await admin('/' + shipped.id + '/fulfilment', {
      action: 'ship',
      carrierReference: 'fixture-carrier',
      trackingReference: 'altered-ref',
    }).expect(409);
    await admin('/' + shipped.id + '/fulfilment', { action: 'deliver' }).expect(200);
    await send('post', '/orders/' + shipped.id + '/refund-request', undefined, {
      cookies: cookies.alice,
    }).expect(409);

    const unshippedItem = await inventory(2);
    const unshipped = await payable(unshippedItem);
    await send('post', '/orders/' + unshipped.id + '/refund-request', undefined, {
      cookies: cookies.alice,
    }).expect(409);
    await provider(paidEvent(unshipped)).expect(200);
    await send('post', '/orders/' + unshipped.id + '/cancellation', undefined, {
      cookies: cookies.alice,
    }).expect(409);
    for (let i = 0; i < 2; i++) {
      await send('post', '/orders/' + unshipped.id + '/refund-request', undefined, {
        cookies: cookies.alice,
      })
        .expect(200)
        .expect(({ body }) => expect(body.data.order.refundState).toBe('requested'));
    }
    await admin('/' + unshipped.id + '/fulfilment', { action: 'prepare' }).expect(409);
    expect(await balance(unshippedItem)).toMatchObject({ availableStock: 1, reservedStock: 0 });
  });

  async function displayCustomer() {
    const password = 'isolated display fixture password';
    const user = await User.create({
      email: 'display-' + randomUUID() + '@example.test',
      fullName: 'Display Tester',
      passwordHash: await hashPassword(password),
      emailVerifiedAt: new Date(),
    });
    const credentials = { email: user.email, password };
    const signIn = async () =>
      (await send('post', '/auth/login', credentials).expect(200)).headers['set-cookie'][0].split(
        ';',
      )[0];
    return { user, signIn };
  }

  async function saveDisplayItem(item, cookie) {
    await send('post', '/me/cart/items', item.line, { cookies: cookie }).expect(200);
    const path = '/me/wishlist/items/' + item.line.productId;
    await send('put', path, undefined, { cookies: cookie }).expect(200);
    await send('put', path, undefined, { cookies: cookie }).expect(200);
  }

  it('resolves an existing bag on a new device and keeps two variants and one wishlist entry', async () => {
    const { user, signIn } = await displayCustomer();
    const firstDevice = await signIn();
    const first = await inventory(13, 129950);
    const product = await Product.findById(first.productId);
    product.set({
      name: 'Celeste Earrings',
      slug: 'celeste-earrings',
      images: [photo],
      publishedAt: new Date(),
    });
    await product.save();
    const second = await ProductVariant.create({
      publicId: 'commerce-display-second-variant',
      productId: first.productId,
      pricePaise: 140075,
      status: 'active',
      saleEnabled: true,
      sku: 'NOT-A-DISPLAY-LABEL',
      options: {
        finish: 'polished',
        size: '2',
        lengthMm: 40,
        other: [{ name: 'stone-tone', value: 'blue' }],
      },
    });
    await Inventory.create({ variantId: second._id, availableStock: 4 });
    await saveDisplayItem(first, firstDevice);
    const secondLine = { ...first.line, variantId: second.publicId };
    const mutation = await send('post', '/me/cart/items', secondLine, {
      cookies: firstDevice,
    }).expect(200);
    expect(mutation.body.data.cart.lines[1]).not.toHaveProperty('display');
    const stored = await CustomerCommerce.collection.findOne({ customerId: user._id });
    expect(stored.lines).toEqual([first.line, secondLine]);
    expect(stored.wishlist).toHaveLength(1);
    expect(Object.keys(stored.wishlist[0]).sort()).toEqual(['addedAt', 'productId']);

    const secondDevice = await signIn();
    expect(secondDevice).not.toBe(firstDevice);
    const { body, headers } = await get('/me/cart', { cookies: secondDevice }).expect(200);
    const display = { name: 'Celeste Earrings', slug: 'celeste-earrings', image: photo };
    expect(headers['cache-control']).toBe('no-store');
    expect(body.data.cart).toEqual({
      revision: stored.revision,
      valid: true,
      currency: 'INR',
      merchandiseSubtotalPaise: 270025,
      limits: { lineQuantity: 10, lineCount: 50 },
      lines: [
        {
          ...first.line,
          status: 'available',
          unitPricePaise: 129950,
          availableQuantity: 10,
          display,
          variantDescription: 'matte',
        },
        {
          ...secondLine,
          status: 'available',
          unitPricePaise: 140075,
          availableQuantity: 4,
          display,
          variantDescription: 'polished · Size 2 · 40 mm · stone tone: blue',
        },
      ],
    });
    const saved = await get('/me/wishlist', { cookies: secondDevice }).expect(200);
    expect(saved.body.data.wishlist.items).toEqual([
      {
        productId: first.line.productId,
        addedAt: expect.any(String),
        status: 'available',
        product: { id: first.line.productId, slug: display.slug, name: display.name },
        display,
      },
    ]);
    await get('/me/cart').expect(401);
    const otherBag = await get('/me/cart', { cookies: cookies.bob }).expect(200);
    const otherWishlist = await get('/me/wishlist', { cookies: cookies.bob }).expect(200);
    expect(
      otherBag.body.data.cart.lines.some(({ productId }) => productId === first.line.productId),
    ).toBe(false);
    expect(
      otherWishlist.body.data.wishlist.items.some(
        ({ productId }) => productId === first.line.productId,
      ),
    ).toBe(false);
    await send(
      'patch',
      '/me/cart/items/' + first.line.variantId,
      { quantity: 2 },
      { cookies: cookies.bob },
    ).expect(404);
  });

  it('shows an owned formerly published name and clears links and images for hidden or missing items', async () => {
    const { signIn } = await displayCustomer();
    const cookie = await signIn();
    const item = await inventory(3);
    await Product.updateOne({ _id: item.productId }, { publishedAt: new Date(), images: [photo] });
    await saveDisplayItem(item, cookie);
    const owned = async () => {
      const cart = await get('/me/cart', { cookies: cookie }).expect(200);
      const wishlist = await get('/me/wishlist', { cookies: cookie }).expect(200);
      return [cart.body.data.cart.lines[0], wishlist.body.data.wishlist.items[0]];
    };

    await ProductVariant.updateOne({ _id: item.variantRef }, { saleEnabled: false });
    let [line, saved] = await owned();
    expect(line).toMatchObject({
      status: 'unavailable',
      unitPricePaise: null,
      variantDescription: 'matte',
      display: { name: 'Fixture Original', slug: item.line.productId, image: photo },
    });
    expect(saved).toMatchObject({ status: 'sold-out', display: line.display });

    await Product.updateOne({ _id: item.productId }, { status: 'archived' });
    [line, saved] = await owned();
    const nameOnly = { name: 'Fixture Original', slug: null, image: null };
    expect(line).toMatchObject({
      status: 'unavailable',
      unitPricePaise: null,
      display: nameOnly,
      variantDescription: null,
    });
    expect(saved).toMatchObject({ status: 'archived', product: null, display: nameOnly });

    await Product.updateOne({ _id: item.productId }, { $unset: { publishedAt: 1 } });
    expect((await owned()).map(({ display }) => display)).toEqual([null, null]);

    // Simulate inaccurate persisted data without granting it public visibility.
    await Product.updateOne(
      { _id: item.productId },
      { status: 'draft', publishedAt: new Date(), name: 'Private draft' },
    );
    [line, saved] = await owned();
    expect(line).toMatchObject({ status: 'unavailable', display: null, variantDescription: null });
    expect(saved).toMatchObject({ status: 'unavailable', product: null, display: null });

    await Product.deleteOne({ _id: item.productId });
    [line, saved] = await owned();
    expect(line).toMatchObject({
      productId: item.line.productId,
      variantId: item.line.variantId,
      status: 'removed',
      display: null,
      variantDescription: null,
    });
    expect(saved).toMatchObject({
      productId: item.line.productId,
      status: 'removed',
      product: null,
      display: null,
    });
  });

  it('enriches read-only checkout using current paise without exposing hidden or mismatched catalogue data', async () => {
    const item = await inventory(4, 125050);
    const hidden = await inventory(6);
    await Product.updateOne(
      { _id: hidden.productId },
      { status: 'archived', publishedAt: new Date(), name: 'Private archived label' },
    );
    await Product.collection.updateOne(
      { _id: item.productId },
      {
        $set: {
          images: [
            { ...photo, url: 'https://unapproved.example.test/no.webp' },
            { ...photo, url: mediaOrigin + '/no.webp?token=private' },
            { ...photo, url: mediaOrigin + '/detail.webp', role: 'detail' },
            { ...photo, internalTag: 'private-metadata' },
          ],
        },
      },
    );
    const wrongVariant = await inventory(3);
    const productionLike = createApp({
      config,
      authService,
      logger: silentLogger,
      commerceWrites: true,
    });
    const results = async (path, lines, cookie) =>
      (
        await send('post', path, checkout(lines), {
          target: productionLike,
          cookies: cookie,
        }).expect(200)
      ).body.data;
    const two = { ...item.line, quantity: 2 };
    const validation = (await results('/checkout/validate', [two])).validation;
    expect(validation).toMatchObject({
      valid: true,
      merchandiseSubtotalPaise: 250100,
      currency: 'INR',
    });
    expect(validation.lines).toEqual([
      {
        ...two,
        status: 'available',
        unitPricePaise: 125050,
        availableQuantity: 4,
        display: { name: 'Fixture Original', slug: item.line.productId, image: photo },
        variantDescription: 'matte',
      },
    ]);
    await ProductVariant.updateOne({ _id: item.variantRef }, { pricePaise: 125099 });
    const quoteCount = await CheckoutQuote.countDocuments();
    const before = await balance(item);
    const quote = (await results('/checkout/quote', [two], cookies.alice)).quote;
    expect(quote).toMatchObject({
      status: 'incomplete',
      quoteId: null,
      totals: {
        merchandiseSubtotalPaise: 250198,
        payablePaise: null,
        currency: 'INR',
      },
      lines: [{ ...validation.lines[0], unitPricePaise: 125099 }],
    });
    const mixed = [two, hidden.line, { ...wrongVariant.line, productId: 'missing-product' }];
    const authQuote = (await results('/checkout/quote', mixed, cookies.alice)).quote;
    expect(authQuote.lines[1]).toMatchObject({
      status: 'unavailable',
      display: null,
      variantDescription: null,
    });
    expect(authQuote.lines[2]).toMatchObject({
      status: 'removed',
      display: null,
      variantDescription: null,
    });
    const mismatch = (
      await results('/checkout/validate', [
        { ...wrongVariant.line, productId: item.line.productId },
      ])
    ).validation;
    expect(mismatch.lines[0]).toMatchObject({
      status: 'removed',
      display: null,
      variantDescription: null,
    });
    await Product.collection.updateOne(
      { _id: item.productId },
      {
        $set: {
          images: [
            { ...photo, url: 'https://unapproved.example.test/no.webp' },
            { ...photo, url: mediaOrigin + '/no.webp#private' },
          ],
        },
      },
    );
    const rejectMedia = (await results('/checkout/validate', [two])).validation;
    expect(rejectMedia.lines[0].display).toEqual({
      name: 'Fixture Original',
      slug: item.line.productId,
      image: null,
    });
    expect(await CheckoutQuote.countDocuments()).toBe(quoteCount);
    expect(await balance(item)).toEqual(before);
    await send(
      'post',
      '/orders',
      { quoteId: makeKey() },
      {
        cookies: cookies.alice,
        target: productionLike,
        key: makeKey(),
      },
    ).expect(503);
  });

  it('keeps live query counts constant through the supported bag, wishlist and checkout sizes', async () => {
    const { user, signIn } = await displayCustomer();
    const cookie = await signIn();
    const products = Array.from({ length: 200 }, (_, i) => ({
      _id: new mongoose.Types.ObjectId(),
      publicId: 'display-query-fixture-' + i,
      slug: 'display-query-fixture-' + i,
      name: 'A synthetic item ' + i,
      status: 'active',
      categoryId: root._id,
      images: [photo],
    }));
    const variants = products.map(({ _id, publicId }) => ({
      _id: new mongoose.Types.ObjectId(),
      publicId: publicId + '-variant',
      productId: _id,
      status: 'active',
      saleEnabled: true,
      pricePaise: 10025,
      currency: 'INR',
      optionKey: 'matte',
      options: { finish: 'matte' },
    }));
    await Product.collection.insertMany(products);
    await ProductVariant.collection.insertMany(variants);
    await Inventory.collection.insertMany(
      variants.map(({ _id }) => ({ variantId: _id, availableStock: 1, reservedStock: 0 })),
    );
    const lines = products.slice(0, 50).map(({ publicId }, i) => ({
      productId: publicId,
      variantId: variants[i].publicId,
      quantity: 1,
    }));
    const wishlist = products.map(({ publicId }) => ({ productId: publicId, addedAt: new Date() }));
    const changes = [];
    const displayApp = createApp({
      config,
      authService,
      logger: silentLogger,
      commerceWrites: true,
    });
    for (const [lineCount, wishCount] of [
      [1, 1],
      [50, 200],
    ]) {
      await CustomerCommerce.collection.updateOne(
        { customerId: user._id },
        {
          $set: {
            lines: lines.slice(0, lineCount),
            wishlist: wishlist.slice(0, wishCount),
            addresses: [],
            revision: 1,
          },
        },
        { upsert: true },
      );
      const requests = [
        ['cart', () => get('/me/cart', { cookies: cookie }), 'lines', lineCount, 7],
        ['wishlist', () => get('/me/wishlist', { cookies: cookie }), 'items', wishCount, 4],
        [
          'validation',
          () => send('post', '/checkout/validate', checkout(lines.slice(0, lineCount))),
          'lines',
          lineCount,
          4,
        ],
        [
          'quote',
          () =>
            send('post', '/checkout/quote', checkout(lines.slice(0, lineCount)), {
              target: displayApp,
            }),
          'lines',
          lineCount,
          4,
        ],
      ];
      for (const [resource, run, field, count, expected] of requests) {
        const commands = [];
        const previous = mongoose.get('debug');
        mongoose.set('debug', (collection, operation) =>
          commands.push(collection + '.' + operation),
        );
        let response;
        try {
          response = await run().expect(200);
        } finally {
          mongoose.set('debug', previous ?? false);
        }
        expect(commands, resource).toHaveLength(expected);
        expect(new Set(commands).size, resource).toBe(expected);
        const envelope = response.body;
        const data = envelope.data[resource];
        expect(data[field]).toHaveLength(count);
        expect(data[field].every((row) => row.display.image.url === photo.url)).toBe(true);
        const size = Buffer.byteLength(JSON.stringify(envelope));
        data[field] = data[field].map(
          ({ display: _display, variantDescription: _description, ...legacy }) => legacy,
        );
        changes.push({
          resource,
          count,
          operations: commands.length,
          extraBytes: size - Buffer.byteLength(JSON.stringify(envelope)),
        });
      }
    }
    process.stdout.write('COMMERCE_DISPLAY_IO ' + JSON.stringify(changes) + '\n');
  });

  it('omits checkout PII and capabilities from request logs and limits guest lookups', async () => {
    const lines = [];
    const target = createApp({
      config: testConfig({ AUTH_RATE_LIMIT_MAX: '1' }),
      logger: pino({}, { write: (line) => lines.push(line) }),
      authService,
      commerceWrites: true,
      commerceSandbox: policy,
      commerceClock: () => clock,
    });
    const item = await inventory(2);
    const response = await send('post', '/checkout/quote', checkout([item.line]), {
      target,
    }).expect(200);
    const token = response.body.data.quote.guestToken;
    const unknown = '/orders/' + randomUUID();
    await get(unknown, { target, token }).expect(404);
    await get(unknown + '?private=' + token, { target, token }).expect(429);
    expect(lines.join('')).not.toContain(token);
    expect(lines.join('')).not.toContain(contact.email);
    expect(lines.join('')).not.toContain(delivery.line1);
  });
});
