import { randomBytes, randomUUID } from 'node:crypto';

import mongoose from 'mongoose';
import pino from 'pino';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../../app.js';
import { createDatabase } from '../../config/database.js';
import { loadEnv } from '../../config/env.js';
import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { AuthSession } from '../../models/AuthSession.js';
import { User } from '../../models/User.js';
import { adminAccountKey } from '../../services/auth/adminIdentity.js';
import { consumeAdminTotp, sealAdminTotp, totpCode } from '../../services/auth/adminMfa.js';
import { createAuthService } from '../../services/auth/authService.js';
import { assertAuthenticationIndexes } from '../../services/auth/indexes.js';
import { hashPassword } from '../../services/auth/password.js';
import { digestSecret } from '../../services/auth/secrets.js';
import { silentLogger, testConfig } from '../helpers.js';

const origin = 'http://localhost:5173';
const password = 'fixture-password 123';
const replacementPassword = 'updated-fixture passphrase 345';
const minute = 60_000;
const api = '/api/v1';
const accepted = { accepted: true };
const verified = () => ({ emailVerifiedAt: new Date() });

describe('authentication against disposable MongoDB', () => {
  let database;
  let authService;
  let app;
  let passwordHash;
  let timestamp = Date.now();
  let initialMissingIndexes;
  const inbox = [];
  const adminTotpKey = randomBytes(32);

  function post(path, body, target = app, site = origin) {
    const pending = request(target)
      .post(api + path)
      .set('Origin', site);
    return body === undefined ? pending : pending.send(body);
  }

  function user(email, attributes = {}) {
    return User.create({ email, fullName: 'Fixture User', passwordHash, ...attributes });
  }

  async function signIn(email, extra, target, site) {
    return post('/auth/login', { email, password, ...extra }, target, site);
  }

  function cookie(response) {
    return response.headers['set-cookie'][0].split(';', 1)[0];
  }

  function lastToken(email, kind) {
    return inbox.findLast((message) => message.email === email && message.kind === kind).token;
  }

  beforeAll(async () => {
    const input = requireTestDatabaseUri(process.env.MONGODB_TEST_URI);
    const uri = input.replace(/[^/]+$/, 'auth_' + randomUUID().replaceAll('-', '') + '_test');
    database = createDatabase({
      uri: requireTestDatabaseUri(uri),
      directConnection: true,
      serverSelectionTimeoutMS: 3000,
      maxPoolSize: 5,
      logger: silentLogger,
    });
    await database.connect();
    initialMissingIndexes = await assertAuthenticationIndexes().then(
      () => false,
      () => true,
    );
    await User.createIndexes();
    await AuthSession.createIndexes();
    passwordHash = await hashPassword(password);
    authService = createAuthService({
      now: () => timestamp,
      logger: silentLogger,
      deliver: (message) => inbox.push(message),
    });
    app = createApp({
      config: testConfig({ AUTH_RATE_LIMIT_MAX: '100' }),
      logger: silentLogger,
      authService,
    });
  });

  afterAll(async () => {
    await database?.disconnect();
  });

  it('requires explicitly built unique indexes and a session TTL index', async () => {
    expect(initialMissingIndexes).toBe(true);
    await expect(assertAuthenticationIndexes()).resolves.toBeUndefined();
    expect(mongoose.connection.name).toMatch(/^auth_[a-f0-9]{32}_test$/);
    const indexes = await AuthSession.listIndexes();
    expect(indexes).toContainEqual(
      expect.objectContaining({ key: { expiresAt: 1 }, expireAfterSeconds: 0 }),
    );
    await user('unique@example.test');
    await expect(user('UNIQUE@example.test')).rejects.toMatchObject({
      code: 11000,
      keyPattern: { email: 1 },
    });
  });

  it('registers once with a generic response, no session, and no permission fields', async () => {
    const email = 'registered@example.test';
    const valid = {
      fullName: '  Frontend Fixture  ',
      email: ' REGISTERED@example.test ',
      password,
    };
    const first = await post('/auth/register', valid).expect(202);
    const duplicate = await post('/auth/register', { ...valid, fullName: 'Duplicate' }).expect(202);
    expect(first.body.data).toEqual(accepted);
    expect(duplicate.body.data).toEqual(first.body.data);
    expect(first.headers['set-cookie']).toBeUndefined();
    expect(first.headers['cache-control']).toBe('no-store');
    const [stored] = await User.find({ email });
    expect(await User.countDocuments({ email })).toBe(1);
    expect(stored).toMatchObject({
      fullName: 'Frontend Fixture',
      role: 'customer',
      status: 'active',
      emailVerifiedAt: null,
    });
    expect(stored.passwordHash).toBeUndefined();
    expect(stored.verification).toBeUndefined();
    expect(inbox.filter((entry) => entry.email === email)).toHaveLength(1);
  });

  it('rejects invalid bodies, query operators and registration mass assignment', async () => {
    const details = { email: 'reject@example.test', fullName: 'Fixture', password };
    const response = await post('/auth/register', {
      ...details,
      role: 'admin',
      status: 'active',
      emailVerifiedAt: new Date(),
      'private-payload-key': true,
    }).expect(400);
    expect(response.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });
    expect(response.text).not.toContain('private-payload-key');
    await post('/auth/register', { ...details, password: 'short' }).expect(400);
    await post('/auth/login', { email: { $ne: null }, password }).expect(400);
    await request(app)
      .post(api + '/auth/register')
      .set('Origin', origin)
      .type('json')
      .send('{')
      .expect(400);
    expect(await User.countDocuments({ email: details.email })).toBe(0);
  });

  it('requires unexpired single-use verification and the matching account password', async () => {
    const email = 'verify@example.test';
    await post('/auth/register', { email, fullName: 'Test', password }).expect(202);
    await signIn(email).then((response) => expect(response.status).toBe(401));
    const token = lastToken(email, 'verification');
    const internal = await User.findOne({ email }).select('+verification +passwordHash');
    expect(internal.verification.digest).toBe(digestSecret(token));
    expect(JSON.stringify(internal)).not.toMatch(/passwordHash|verification|authVersion/);
    expect(internal.toObject()).not.toHaveProperty('passwordHash');

    await post('/auth/email-verification/confirm', { token, password: 'different' }).expect(400);
    await post('/auth/email-verification/confirm', { token, password }).expect(200);
    await post('/auth/email-verification/confirm', { token, password }).expect(400);
    expect((await User.findOne({ email })).emailVerifiedAt).toBeInstanceOf(Date);
  });

  it('reissues verification after cooldown and rejects the older and expired tokens', async () => {
    const email = 'resend@example.test';
    await user(email);
    await post('/auth/email-verification', { email }).expect(202);
    const old = lastToken(email, 'verification');
    await post('/auth/email-verification', { email }).expect(202);
    expect(lastToken(email, 'verification')).toBe(old);
    timestamp += 2 * minute;
    await post('/auth/email-verification', { email }).expect(202);
    const latest = lastToken(email, 'verification');
    expect(latest).not.toBe(old);
    await post('/auth/email-verification/confirm', { token: old, password }).expect(400);
    timestamp += 61 * minute;
    await post('/auth/email-verification/confirm', { token: latest, password }).expect(400);
  });

  it('returns the same invalid credentials for unknown, wrong, suspended and disabled', async () => {
    await user('suspended@example.test', { ...verified(), status: 'suspended' });
    await user('disabled@example.test', { ...verified(), status: 'disabled' });
    const wrongPassword = await signIn('disabled@example.test', { password: 'wrong' });
    for (const email of [
      'unknown@example.test',
      'suspended@example.test',
      'disabled@example.test',
    ]) {
      const response = await signIn(email);
      expect(response.status).toBe(401);
      expect(response.body.error).toEqual(wrongPassword.body.error);
      expect(response.headers['set-cookie']).toBeUndefined();
    }
  });

  it('returns only the public profile and invalidates a prior browser session after sign-in', async () => {
    const email = 'sign-in@example.test';
    await user(email, verified());
    const response = await signIn(email).then((result) => result);
    expect(response.status).toBe(200);
    expect(response.headers['set-cookie'][0]).toMatch(
      /Max-Age=86400.*Path=\/.*HttpOnly.*SameSite=Lax/,
    );
    const first = cookie(response);
    await request(app)
      .get(api + '/auth/session')
      .expect(200)
      .expect(({ body }) => expect(body.data).toEqual({ customer: null }));
    await request(app)
      .get(api + '/auth/session')
      .set('Cookie', first)
      .expect(200)
      .expect(({ body }) => expect(body.data.customer).toEqual(response.body.data.customer));
    expect(response.body.data.customer).toEqual({
      id: expect.any(String),
      email,
      emailVerified: true,
      createdAt: expect.any(String),
      fullName: 'Fixture User',
      mobile: null,
    });
    const stored = await AuthSession.findOne({ digest: digestSecret(first.split('=')[1]) }).select(
      '+digest',
    );
    expect(stored.digest).toHaveLength(64);
    expect(JSON.stringify(stored)).not.toContain(stored.digest);
    await request(app)
      .get(api + '/me')
      .set('Cookie', first)
      .expect(200);
    const second = await post('/auth/login', { email, password }).set('Cookie', first).expect(200);
    await request(app)
      .get(api + '/me')
      .set('Cookie', first)
      .expect(401);
    await request(app)
      .get(api + '/me')
      .set('Cookie', cookie(second))
      .expect(200);
  });

  it('does not accept revoked, expired, disabled or duplicated session cookies', async () => {
    const email = 'expiry@example.test';
    const account = await user(email, verified());
    const first = await signIn(email);
    const second = await signIn(email);
    await request(app)
      .get(api + '/me')
      .set('Cookie', cookie(first) + '; ' + cookie(second))
      .expect(401);
    await AuthSession.deleteOne({ digest: digestSecret(cookie(first).split('=')[1]) });
    await request(app)
      .get(api + '/me')
      .set('Cookie', cookie(first))
      .expect(401);

    const expiring = await signIn(email);
    timestamp += 25 * 60 * minute;
    expect(
      await AuthSession.exists({ digest: digestSecret(cookie(expiring).split('=')[1]) }),
    ).toBeTruthy();
    await request(app)
      .get(api + '/me')
      .set('Cookie', cookie(expiring))
      .expect(401);

    const fresh = await signIn(email);
    await User.updateOne({ _id: account._id }, { status: 'disabled' });
    await request(app)
      .get(api + '/me')
      .set('Cookie', cookie(fresh))
      .expect(401);
  });

  it('rejects absent and null origins, restricts CORS, and revokes on trusted logout', async () => {
    const email = 'logout@example.test';
    await user(email, verified());
    const session = cookie(await signIn(email));
    await request(app)
      .post(api + '/auth/logout')
      .set('Cookie', session)
      .expect(403)
      .expect(({ body }) => expect(body.error.code).toBe('CSRF_REJECTED'));
    await post('/auth/logout', undefined, app, 'null').set('Cookie', session).expect(403);
    await post('/auth/logout', undefined, app, 'https://other.example.test')
      .set('Cookie', session)
      .expect(403);
    await request(app)
      .options(api + '/auth/logout')
      .set('Origin', origin)
      .set('Access-Control-Request-Method', 'POST')
      .expect('Access-Control-Allow-Origin', origin)
      .expect('Access-Control-Allow-Credentials', 'true')
      .expect(204);
    await request(app)
      .get(api + '/me')
      .set('Cookie', session)
      .expect(200);
    await post('/auth/logout')
      .set('Cookie', session)
      .expect(200)
      .expect(({ headers }) =>
        expect(headers['set-cookie'][0]).toMatch(/ayra_session=;.*HttpOnly.*SameSite=Lax/),
      );
    await request(app)
      .get(api + '/me')
      .set('Cookie', session)
      .expect(401);
    await post('/auth/logout').expect(200);
  });

  it('updates only the session owner’s allowed profile fields', async () => {
    const email = 'profile@example.test';
    await user(email, verified());
    const other = await user('other-profile@example.test', verified());
    const signedIn = cookie(await signIn(email));
    await request(app)
      .get(api + '/me')
      .expect(401);
    await request(app)
      .patch(api + '/me')
      .set('Origin', origin)
      .set('Cookie', signedIn)
      .send({ id: other.publicId, role: 'admin' })
      .expect(400);
    await request(app)
      .patch(api + '/me')
      .set('Origin', origin)
      .set('Cookie', signedIn)
      .send({ fullName: 'Updated', mobile: '+91 98765 43210' })
      .expect(200)
      .expect(({ body }) =>
        expect(body.data.customer).toMatchObject({
          fullName: 'Updated',
          mobile: '+919876543210',
          email,
        }),
      );
    expect((await User.findById(other._id)).fullName).toBe('Fixture User');
    await request(app)
      .patch(api + '/me')
      .set('Origin', origin)
      .set('Cookie', signedIn)
      .send({ mobile: null })
      .expect(200)
      .expect(({ body }) => expect(body.data.customer.mobile).toBeNull());
  });

  it('issues secure host-only production cookies and rate-limits repeated sign-in', async () => {
    const email = 'production-cookie@example.test';
    await user(email, verified());
    const httpsOrigin = 'https://shop.ayra.example';
    const config = loadEnv({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
      CLIENT_ORIGIN: httpsOrigin,
      ADMIN_ORIGIN: 'https://admin.ayra.example',
      AUTH_RATE_LIMIT_MAX: '1',
    });
    const target = createApp({ config, authService, logger: silentLogger });
    const response = await signIn(email, {}, target, httpsOrigin);
    expect(response.status).toBe(200);
    expect(response.headers['set-cookie'][0]).toMatch(
      /^__Host-ayra_session=.*Path=\/.*HttpOnly.*Secure.*SameSite=Lax/,
    );
    expect(response.headers['set-cookie'][0]).not.toMatch(/Domain=/i);
    const limited = await signIn(email, {}, target, httpsOrigin);
    expect(limited.status).toBe(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });

  it('uses neutral recovery responses and rejects an expired or concurrently reused token', async () => {
    const email = 'recovery@example.test';
    await user(email, verified());
    const original = cookie(await signIn(email));
    const absent = await post('/auth/password-reset', { email: 'missing@example.test' }).expect(
      202,
    );
    const existing = await post('/auth/password-reset', { email }).expect(202);
    expect(absent.body.data).toEqual(existing.body.data);
    expect(existing.text).not.toContain(lastToken(email, 'recovery'));
    const expired = lastToken(email, 'recovery');
    timestamp += 21 * minute;
    await post('/auth/password-reset/confirm', {
      token: expired,
      password: replacementPassword,
    }).expect(400);

    await post('/auth/password-reset', { email }).expect(202);
    const token = lastToken(email, 'recovery');
    const confirm = () =>
      post('/auth/password-reset/confirm', { token, password: replacementPassword });
    const [first, second] = await Promise.all([confirm(), confirm()]);
    expect([first.status, second.status].sort()).toEqual([200, 400]);
    await request(app)
      .get(api + '/me')
      .set('Cookie', original)
      .expect(401);
    expect((await signIn(email)).status).toBe(401);
    expect((await signIn(email, { password: replacementPassword })).status).toBe(200);
  });

  it('does not deliver or claim recovery or verification when no adapter is configured', async () => {
    const email = 'provider-missing@example.test';
    const target = createApp({
      config: testConfig(),
      logger: silentLogger,
      authService: createAuthService(),
    });
    await post('/auth/register', { email, fullName: 'Test', password }, target).expect(202);
    await post('/auth/password-reset', { email }, target).expect(202);
    const account = await User.findOne({ email }).select('+recovery +verification');
    expect(account.emailVerifiedAt).toBeNull();
    expect(account.recovery).toBeUndefined();
    expect(account.verification).toBeUndefined();
  });

  it('enforces the admin origin and role for password-only login without verified email', async () => {
    const username = 'administrator-fixture';
    const adminSite = 'http://localhost:5174';
    await user(adminAccountKey(username), { role: 'admin' });
    const adminLogin = (site) =>
      post('/auth/login', { username, password }, app, site).set('X-Ayra-Session', 'admin');
    await adminLogin(origin).expect(401);
    const signedIn = await adminLogin(adminSite).expect(200);
    expect(signedIn.headers['set-cookie'][0]).toMatch(/^ayra_admin_session=.*Max-Age=14400/);
    expect(signedIn.body.data.administrator).toMatchObject({ username, emailVerified: false });
    expect(signedIn.body.data.administrator).not.toHaveProperty('email');
    const token = cookie(signedIn);
    const adminProfile = () =>
      request(app)
        .get(api + '/me')
        .set('X-Ayra-Session', 'admin')
        .set('Cookie', token);
    await adminProfile().set('Origin', origin).expect(401);
    await adminProfile().expect(200);
    await post('/auth/logout').set('X-Ayra-Session', 'admin').set('Cookie', token).expect(403);
    await post('/auth/logout', undefined, app, adminSite)
      .set('X-Ayra-Session', 'admin')
      .set('Cookie', token)
      .expect(200);
    await adminProfile().expect(401);

    await post('/auth/register', { username, password, fullName: 'No public admin' }).expect(400);
    await post('/auth/password-reset', { email: adminAccountKey(username) }).expect(400);
    expect(inbox.some((message) => message.email === adminAccountKey(username))).toBe(false);
  });

  it('keeps dormant TOTP verification replay-safe and legacy email accounts outside the new flow', async () => {
    const email = 'legacy-administrator@example.test';
    const seed = randomBytes(20);
    const enrollment = await user(email, { ...verified(), role: 'admin' });
    enrollment.adminMfaSecret = sealAdminTotp(seed, adminTotpKey, enrollment.publicId);
    await enrollment.save();
    const mfaCode = totpCode(seed, Math.floor(timestamp / 30_000));
    expect((await signIn(email, { mfaCode }, app, 'http://localhost:5174')).status).toBe(401);
    const options = { user: enrollment, key: adminTotpKey, code: mfaCode, now: timestamp };
    const attempts = await Promise.all([consumeAdminTotp(options), consumeAdminTotp(options)]);
    expect(attempts.sort()).toEqual([false, true]);
    await post('/auth/password-reset', { email }).expect(202);
    expect(inbox.some((message) => message.email === email)).toBe(false);
  });

  it('uses each configured role lifetime for both the cookie and the enforced database expiry', async () => {
    const config = testConfig({
      AUTH_CUSTOMER_SESSION_TTL_SECONDS: '900',
      AUTH_ADMIN_SESSION_TTL_SECONDS: '600',
    });
    let clock = Date.now();
    const service = createAuthService({
      now: () => clock,
      sessionTtlSeconds: config.auth.sessionTtlSeconds,
    });
    const target = createApp({ config, logger: silentLogger, authService: service });
    const customerEmail = 'custom-ttl-customer@example.test';
    const adminUsername = 'custom-ttl-admin';
    await user(customerEmail, verified());
    await user(adminAccountKey(adminUsername), { role: 'admin' });

    const customerResponse = await signIn(customerEmail, {}, target);
    const adminResponse = await post(
      '/auth/login',
      { username: adminUsername, password },
      target,
      config.auth.adminOrigin,
    ).set('X-Ayra-Session', 'admin');
    for (const [response, seconds] of [
      [customerResponse, 900],
      [adminResponse, 600],
    ]) {
      expect(response.status).toBe(200);
      expect(response.headers['set-cookie'][0]).toContain('Max-Age=' + seconds + ';');
      const digest = digestSecret(cookie(response).split('=')[1]);
      const stored = await AuthSession.findOne({ digest });
      expect(stored.expiresAt.getTime()).toBe(clock + seconds * 1000);
    }

    clock += 600_000;
    await request(target)
      .get(api + '/me')
      .set('X-Ayra-Session', 'admin')
      .set('Cookie', cookie(adminResponse))
      .expect(401);
    await request(target)
      .get(api + '/me')
      .set('Cookie', cookie(customerResponse))
      .expect(200);
    clock += 300_000;
    await request(target)
      .get(api + '/me')
      .set('Cookie', cookie(customerResponse))
      .expect(401);
  });

  it('redacts bodies, credentials, cookie values and recovery query values from logs', async () => {
    const captured = [];
    const logger = pino({}, { write: (line) => captured.push(line) });
    const target = createApp({ config: testConfig(), logger, authService });
    await post(
      '/auth/login?token=private-query-token',
      {
        email: 'private-email@example.test',
        password: 'private-password',
      },
      target,
    )
      .set('Cookie', 'ayra_session=private-cookie')
      .expect(401);
    expect(captured.join('')).toContain('/auth/login');
    expect(captured.join('')).not.toMatch(
      /private-query-token|private-email|private-password|private-cookie/,
    );
  });
});
