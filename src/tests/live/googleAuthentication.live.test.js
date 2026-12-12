import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { prepareGoogleIdentity } from '../../../scripts/prepare-google-identity.mjs';
import { createApp } from '../../app.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { AuthSession } from '../../models/AuthSession.js';
import { User } from '../../models/User.js';
import { createAuthService } from '../../services/auth/authService.js';
import { googleUnavailable } from '../../services/auth/firebaseGoogle.js';
import { hashPassword } from '../../services/auth/password.js';
import { digestSecret, newSecret } from '../../services/auth/secrets.js';
import { silentLogger, testConfig } from '../helpers.js';

const site = 'http://localhost:5173';
const password = 'disposable-fixture password';
const endpoint = '/api/v1/auth/google';
const payload = (id) => ({ idToken: id });
const userEmail = (id) => id + '@fixture.example';
const sessionCookie = (response) => response.headers['set-cookie'][0].split(';')[0];

describe('Google sessions and explicit linking', () => {
  let app;
  let authService;
  const delivery = vi.fn();
  const verifier = vi.fn(async (uid) => ({
    uid,
    email: userEmail(uid),
    fullName: 'Google Fixture',
  }));
  const post = (path, body, origin = site) =>
    request(app).post(path).set('Origin', origin).send(body);
  const existingAccount = async (id) =>
    User.create({
      email: userEmail(id),
      fullName: 'AYRA Fixture',
      passwordHash: await hashPassword(password),
      emailVerifiedAt: new Date(),
    });

  beforeAll(async () => {
    const base = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = requireTestDatabaseUri(
      base.replace(/[^/]+$/, 'google_' + randomUUID().replaceAll('-', '') + '_test'),
    );
    await mongoose.connect(uri, { directConnection: true, autoIndex: false, autoCreate: false });
    await User.createIndexes();
    await AuthSession.createIndexes();
    authService = createAuthService({ googleVerifier: verifier, deliver: delivery });
    app = createApp({
      config: { ...testConfig({ AUTH_RATE_LIMIT_MAX: '100' }), isProduction: true },
      logger: silentLogger,
      authService,
    });
    await post(endpoint, payload('missing-index')).expect(503);
    expect(await User.exists({ email: userEmail('missing-index') })).toBeNull();
    await prepareGoogleIdentity(User.collection, '--apply');
  });

  afterAll(async () => {
    if (mongoose.connection.name?.startsWith('google_')) await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('requires the separate index for Google and verifies an idempotent migration', async () => {
    // Use a separate collection so this case can examine the missing-index state independently.
    const collection = mongoose.connection.db.collection('google_migration_fixture');
    await collection.insertOne({ email: 'migration@fixture.example', role: 'customer' });
    await collection.createIndex({ email: 1 }, { unique: true });
    const getRecord = () => collection.findOne({ email: 'migration@fixture.example' });
    const listIndexes = () => collection.listIndexes().toArray();
    const before = await getRecord();
    const indexes = await listIndexes();
    await expect(prepareGoogleIdentity(collection, '--invalid')).rejects.toThrow(
      'Invalid index preparation action',
    );
    const initial = await prepareGoogleIdentity(collection, '--plan');
    expect(initial).toBe('pending');
    await expect(prepareGoogleIdentity(collection, '--verify')).rejects.toThrow('missing');
    expect(await listIndexes()).toEqual(indexes);
    await expect(prepareGoogleIdentity(collection, '--apply')).resolves.toBe('present');
    await expect(prepareGoogleIdentity(collection, '--verify')).resolves.toBe('present');
    await expect(prepareGoogleIdentity(collection, '--apply')).resolves.toBe('present');
    expect(await getRecord()).toEqual(before);
    const after = await listIndexes();
    expect(after).toHaveLength(indexes.length + 1);
    expect(after.filter(({ name }) => name !== 'unique_google_customer_uid')).toEqual(indexes);
  });

  it('registers once under concurrency, issues a secure 24-hour customer cookie, restores and logs out', async () => {
    const id = 'new-google';
    const [first, concurrent] = await Promise.all([
      post(endpoint, payload(id)),
      post(endpoint, payload(id)),
    ]);
    expect(first.status).toBe(200);
    expect(concurrent.status).toBe(200);
    expect(first.body.data.customer).toEqual(concurrent.body.data.customer);
    expect(first.body.data.customer).toMatchObject({ emailVerified: true });
    expect(first.text).not.toContain('googleUid');
    expect(first.headers['set-cookie'][0]).toMatch(/Max-Age=86400.*HttpOnly.*Secure.*SameSite=Lax/);
    const records = await User.find({ email: userEmail(id) })
      .select('+passwordHash +googleUid')
      .lean();
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ googleUid: id, role: 'customer' });
    expect(records[0].passwordHash).toBeUndefined();
    await expect(
      User.create({
        email: userEmail('different-email-with-same-uid'),
        fullName: 'Duplicate UID Fixture',
        googleUid: id,
      }),
    ).rejects.toMatchObject({ code: 11000, keyPattern: { googleUid: 1 } });

    const cookie = sessionCookie(first);
    await request(app).get('/api/v1/me').set('Cookie', cookie).expect(200);
    const isolated = await request(app)
      .get('/api/v1/auth/session')
      .set('Cookie', cookie)
      .set('X-Ayra-Session', 'admin')
      .expect(200);
    expect(isolated.body.data).toEqual({ customer: null });
    const returning = await post(endpoint, payload(id)).set('Cookie', cookie).expect(200);
    expect(returning.body.data.customer.id).toBe(first.body.data.customer.id);
    await request(app).get('/api/v1/me').set('Cookie', cookie).expect(401);
    const replacementCookie = sessionCookie(returning);
    await request(app).get('/api/v1/me').set('Cookie', replacementCookie).expect(200);
    await post('/api/v1/auth/logout', {}).set('Cookie', replacementCookie).expect(200);
    await request(app).get('/api/v1/me').set('Cookie', replacementCookie).expect(401);
  });

  it('requires the existing session and password before linking, preserving customer identity', async () => {
    const id = 'existing';
    const existing = await existingAccount(id);
    await post(endpoint, payload(id)).expect(409);
    await post(endpoint + '/link', { ...payload(id), password }).expect(401);
    const login = await post('/api/v1/auth/login', { email: userEmail(id), password }).expect(200);
    const cookie = sessionCookie(login);
    const link = (token, secret) =>
      post(endpoint + '/link', { ...payload(token), password: secret }).set('Cookie', cookie);
    await link(id, 'incorrect').expect(401);
    await link('other', password).expect(409);
    await link(id, password).expect(200);
    await link(id, password).expect(200);
    const linked = await post(endpoint, payload(id)).expect(200);
    expect(linked.body.data.customer.id).toBe(existing.publicId);
    await post('/api/v1/auth/login', { email: userEmail(id), password }).expect(200);
  });

  it('keeps Google-only accounts out of recovery, rejects disabled users, and preserves origin and body guards', async () => {
    const id = 'google-only';
    await post(endpoint, payload(id)).expect(200);
    delivery.mockClear();
    await post('/api/v1/auth/password-reset', { email: userEmail(id) }).expect(202);
    expect(delivery).not.toHaveBeenCalled();
    // A matching legacy recovery challenge still cannot set an initial password.
    const token = newSecret();
    await User.updateOne(
      { email: userEmail(id) },
      {
        $set: {
          recovery: {
            digest: digestSecret(token),
            issuedAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
          },
        },
      },
    );
    await post('/api/v1/auth/password-reset/confirm', { token, password }).expect(400);
    const record = await User.findOne({ email: userEmail(id) })
      .select('+passwordHash')
      .lean();
    expect(record.passwordHash).toBeUndefined();
    await User.updateOne({ email: userEmail(id) }, { $set: { status: 'disabled' } });
    await post(endpoint, payload(id)).expect(403);
    await post(endpoint, payload(id), 'https://other.example').expect(403);
    await post(endpoint, payload(id)).set('X-Ayra-Session', 'admin').expect(403);
    await post(endpoint, { ...payload(id), role: 'admin' }).expect(400);
  });

  it('keeps an existing administrator email and session isolated from Google', async () => {
    const id = 'administrator-email';
    const administrator = await User.create({
      role: 'admin',
      email: userEmail(id),
      fullName: 'Administrator Fixture',
      passwordHash: await hashPassword(password),
    });
    await post(endpoint, payload(id)).expect(409);
    const username = 'phase24-operator';
    const operator = await User.create({
      role: 'admin',
      email: 'admin:' + username,
      fullName: 'Administrator Session Fixture',
      passwordHash: await hashPassword(password),
    });
    const session = await authService.sessions.issue(operator);
    const adminCookie = '__Host-ayra_admin_session=' + session.secret;
    const adminSession = await request(app)
      .get('/api/v1/auth/session')
      .set('Cookie', adminCookie)
      .set('X-Ayra-Session', 'admin')
      .expect(200);
    expect(adminSession.body.data.administrator.username).toBe(username);
    await post(endpoint + '/link', { ...payload(id), password })
      .set('Cookie', adminCookie)
      .set('X-Ayra-Session', 'admin')
      .expect(403);
    await post(endpoint + '/link', { ...payload(id), password })
      .set('Cookie', adminCookie)
      .expect(401);
    const record = await User.findById(administrator._id).select('+googleUid').lean();
    expect(record.googleUid).toBeUndefined();
  });

  it('keeps password sign-in operational when Firebase is unavailable', async () => {
    verifier.mockRejectedValueOnce(googleUnavailable());
    await post(endpoint, payload('outage')).expect(503);
    await existingAccount('password-still-works');
    await post('/api/v1/auth/login', { email: userEmail('password-still-works'), password }).expect(
      200,
    );
  });
});
