import { randomUUID } from 'node:crypto';

import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../app.js';
import { AuthSession } from '../models/AuthSession.js';
import { User } from '../models/User.js';
import { createAuthService } from '../services/auth/authService.js';
import { googleUnavailable } from '../services/auth/firebaseGoogle.js';
import { googleIndexKeys, googleIndexOptions } from '../services/auth/googleIdentityIndex.js';
import { hashPassword } from '../services/auth/password.js';
import { silentLogger, testConfig } from './helpers.js';

const site = 'http://localhost:5173';
const adminSite = 'http://localhost:5174';
const password = 'disposable-fixture-password-15';

function createInMemoryAuthStore() {
  const users = [];
  const sessions = [];
  let hasGoogleIndex = true;

  const cloneUser = (record) => structuredClone(record);
  const selectResult = (record, projection = '') => {
    if (!record) return null;
    const copy = cloneUser(record);
    if (!projection.includes('+passwordHash')) delete copy.passwordHash;
    if (!projection.includes('+googleUid')) delete copy.googleUid;
    if (!projection.includes('+authVersion')) delete copy.authVersion;
    if (!projection.includes('+adminDevelopmentOnly')) delete copy.adminDevelopmentOnly;
    if (!projection.includes('+adminAllowsShortPassphrase')) delete copy.adminAllowsShortPassphrase;
    return copy;
  };
  const wrapQuery = (resolver) => {
    let projection = '';
    const query = {
      select(fields) {
        projection = typeof fields === 'string' ? fields : '';
        return query;
      },
      lean() {
        return resolver(projection);
      },
      then(onFulfilled, onRejected) {
        return Promise.resolve(resolver(projection)).then(onFulfilled, onRejected);
      },
    };
    return query;
  };

  vi.spyOn(User.collection, 'listIndexes').mockImplementation(() => ({
    toArray: async () =>
      hasGoogleIndex
        ? [
            {
              key: googleIndexKeys,
              unique: true,
              partialFilterExpression: googleIndexOptions.partialFilterExpression,
            },
          ]
        : [],
  }));

  vi.spyOn(User, 'findOne').mockImplementation((filter) =>
    wrapQuery(async (projection) => {
      const match = users.find((entry) =>
        Object.entries(filter).every(([key, value]) => entry[key] === value),
      );
      return selectResult(match, projection);
    }),
  );

  vi.spyOn(User, 'create').mockImplementation(async (doc) => {
    const emailConflict = users.some((entry) => entry.email === doc.email);
    const uidConflict = doc.googleUid && users.some((entry) => entry.googleUid === doc.googleUid);
    if (emailConflict || uidConflict) {
      throw Object.assign(new Error('E11000 duplicate key'), {
        code: 11000,
        keyPattern: uidConflict ? { googleUid: 1 } : { email: 1 },
      });
    }
    const created = {
      _id: randomUUID(),
      publicId: randomUUID(),
      authVersion: 0,
      role: 'customer',
      status: 'active',
      emailVerifiedAt: null,
      createdAt: new Date(),
      ...doc,
    };
    users.push(created);
    return cloneUser(created);
  });

  vi.spyOn(User, 'updateOne').mockImplementation(async (filter, update) => {
    const match = users.find((entry) => {
      for (const [key, value] of Object.entries(filter)) {
        if (key === 'googleUid' && typeof value === 'object' && value?.$exists === false) {
          if (entry.googleUid !== undefined) return false;
        } else if (entry[key] !== value) {
          return false;
        }
      }
      return true;
    });
    if (!match) return { matchedCount: 0, modifiedCount: 0 };
    if (update.$set?.googleUid) {
      const taken = users.some(
        (entry) => entry !== match && entry.googleUid === update.$set.googleUid,
      );
      if (taken)
        throw Object.assign(new Error('E11000'), { code: 11000, keyPattern: { googleUid: 1 } });
    }
    if (update.$set) Object.assign(match, update.$set);
    if (update.$inc) {
      for (const [key, amount] of Object.entries(update.$inc))
        match[key] = (match[key] ?? 0) + amount;
    }
    if (update.$unset) {
      for (const key of Object.keys(update.$unset)) delete match[key];
    }
    return { matchedCount: 1, modifiedCount: 1 };
  });

  vi.spyOn(User, 'findOneAndUpdate').mockImplementation((filter, update) =>
    wrapQuery(async () => {
      const match = users.find((entry) => {
        if (filter.role && entry.role !== filter.role) return false;
        if (filter.status && entry.status !== filter.status) return false;
        if (filter.email && entry.email !== filter.email) return false;
        if (filter.passwordHash && typeof entry.passwordHash !== 'string') return false;
        return true;
      });
      if (!match) return null;
      if (update.$set) Object.assign(match, update.$set);
      return cloneUser(match);
    }),
  );

  vi.spyOn(User, 'exists').mockImplementation(async (filter) =>
    users.some((entry) => Object.entries(filter).every(([key, value]) => entry[key] === value))
      ? { _id: 'exists' }
      : null,
  );

  vi.spyOn(AuthSession, 'create').mockImplementation(async (doc) => {
    sessions.push({ ...doc });
    return doc;
  });

  vi.spyOn(AuthSession, 'findOne').mockImplementation((filter) =>
    wrapQuery(async () => sessions.find((entry) => entry.digest === filter.digest) ?? null),
  );

  vi.spyOn(AuthSession, 'deleteOne').mockImplementation(async (filter) => {
    const index = sessions.findIndex((entry) => entry.digest === filter.digest);
    if (index >= 0) sessions.splice(index, 1);
    return { deletedCount: index >= 0 ? 1 : 0 };
  });

  return {
    users,
    sessions,
    setIndexPresent: (value) => {
      hasGoogleIndex = value;
    },
  };
}

describe('Google customer authentication HTTP contract (mocked storage)', () => {
  let store;
  let verifier;
  let deliver;
  let app;

  beforeEach(() => {
    store = createInMemoryAuthStore();
    deliver = vi.fn();
    verifier = vi.fn(async (token) => ({
      uid: `uid-${token}`,
      email: `${token}@fixture.example`,
      fullName: 'Google Fixture',
    }));
    const authService = createAuthService({ googleVerifier: verifier, deliver });
    app = createApp({
      config: { ...testConfig({ AUTH_RATE_LIMIT_MAX: '20' }), isProduction: true },
      logger: silentLogger,
      authenticationReady: async () => true,
      authService,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const post = (path, body, origin = site) =>
    request(app).post(path).set('Origin', origin).send(body);
  const cookieOf = (res) => res.headers['set-cookie'][0].split(';')[0];

  it('registers a new customer once under concurrency, issues a 24h HttpOnly Secure cookie, restores, and logs out', async () => {
    const [first, second] = await Promise.all([
      post('/api/v1/auth/google', { idToken: 'concurrent-user' }),
      post('/api/v1/auth/google', { idToken: 'concurrent-user' }),
    ]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(first.body.data.customer).toEqual(second.body.data.customer);
    expect(first.body.data.customer).toMatchObject({
      email: 'concurrent-user@fixture.example',
      emailVerified: true,
      fullName: 'Google Fixture',
    });
    expect(first.text).not.toContain('googleUid');
    expect(first.headers['set-cookie'][0]).toMatch(
      /^__Host-ayra_session=.*Max-Age=86400.*Path=\/.*HttpOnly.*Secure.*SameSite=Lax/,
    );
    expect(store.users).toHaveLength(1);
    expect(store.users[0].passwordHash).toBeUndefined();
    expect(store.users[0].role).toBe('customer');

    const cookie = cookieOf(first);
    await request(app).get('/api/v1/me').set('Cookie', cookie).expect(200);

    const adminIsolation = await request(app)
      .get('/api/v1/auth/session')
      .set('Cookie', cookie)
      .set('X-Ayra-Session', 'admin')
      .expect(200);
    expect(adminIsolation.body.data).toEqual({ customer: null });

    await request(app)
      .get('/api/v1/admin/products')
      .set('Cookie', cookie)
      .set('X-Ayra-Session', 'admin')
      .expect(401);

    await post('/api/v1/auth/logout', {}).set('Cookie', cookie).expect(200);
    await request(app).get('/api/v1/me').set('Cookie', cookie).expect(401);

    const returning = await post('/api/v1/auth/google', { idToken: 'concurrent-user' }).expect(200);
    expect(returning.body.data.customer.id).toBe(first.body.data.customer.id);
    expect(store.users).toHaveLength(1);
  });

  it('prevents silent email linking and requires authenticated password confirmation to link', async () => {
    const existing = await User.create({
      email: 'linked@fixture.example',
      fullName: 'Existing Customer',
      passwordHash: await hashPassword(password),
      emailVerifiedAt: new Date(),
    });

    const conflict = await post('/api/v1/auth/google', { idToken: 'linked' }).expect(409);
    expect(conflict.body.error.code).toBe('GOOGLE_LINK_REQUIRED');

    await post('/api/v1/auth/google/link', { idToken: 'linked', password }).expect(401);

    const signIn = await post('/api/v1/auth/login', {
      email: 'linked@fixture.example',
      password,
    }).expect(200);
    const cookie = cookieOf(signIn);

    await post('/api/v1/auth/google/link', { idToken: 'linked', password: 'wrong-password' })
      .set('Cookie', cookie)
      .expect(401);
    await post('/api/v1/auth/google/link', { idToken: 'different-email', password })
      .set('Cookie', cookie)
      .expect(409);

    await post('/api/v1/auth/google/link', { idToken: 'linked', password })
      .set('Cookie', cookie)
      .expect(200);
    await post('/api/v1/auth/google/link', { idToken: 'linked', password })
      .set('Cookie', cookie)
      .expect(200);

    const googleLogin = await post('/api/v1/auth/google', { idToken: 'linked' }).expect(200);
    expect(googleLogin.body.data.customer.id).toBe(existing.publicId);
    await post('/api/v1/auth/login', { email: 'linked@fixture.example', password }).expect(200);
  });

  it('keeps Google-only accounts out of password recovery, rejects disabled users, and enforces security guards', async () => {
    await post('/api/v1/auth/google', { idToken: 'google-only' }).expect(200);

    await post('/api/v1/auth/password-reset', { email: 'google-only@fixture.example' }).expect(202);
    expect(deliver).not.toHaveBeenCalled();

    store.users[0].status = 'disabled';
    const disabled = await post('/api/v1/auth/google', { idToken: 'google-only' }).expect(403);
    expect(disabled.body.error.code).toBe('GOOGLE_ACCOUNT_DISABLED');

    await post('/api/v1/auth/google', { idToken: 'google-only' }, adminSite).expect(403);
    await post('/api/v1/auth/google', { idToken: 'google-only' }, 'https://evil.example').expect(
      403,
    );
    await post('/api/v1/auth/google', { idToken: 'google-only' })
      .set('X-Ayra-Session', 'admin')
      .expect(403);
    await post('/api/v1/auth/google', { idToken: 'google-only', role: 'admin' }).expect(400);
    await post('/api/v1/auth/google', { idToken: '' }).expect(400);
  });

  it('returns 503 when the Google index or Firebase is unavailable without breaking password sign-in, and enforces rate limits', async () => {
    store.setIndexPresent(false);
    await post('/api/v1/auth/google', { idToken: 'no-index' }).expect(503);
    store.setIndexPresent(true);

    verifier.mockRejectedValueOnce(googleUnavailable());
    await post('/api/v1/auth/google', { idToken: 'outage' }).expect(503);

    await User.create({
      email: 'pw-user@fixture.example',
      fullName: 'Password User',
      passwordHash: await hashPassword(password),
      emailVerifiedAt: new Date(),
    });
    await post('/api/v1/auth/login', { email: 'pw-user@fixture.example', password }).expect(200);

    const tightApp = createApp({
      config: { ...testConfig({ AUTH_RATE_LIMIT_MAX: '2' }), isProduction: true },
      logger: silentLogger,
      authenticationReady: async () => true,
      authService: createAuthService({ googleVerifier: verifier, deliver }),
    });
    await request(tightApp)
      .post('/api/v1/auth/google')
      .set('Origin', site)
      .send({ idToken: 'r1' })
      .expect(200);
    await request(tightApp)
      .post('/api/v1/auth/google')
      .set('Origin', site)
      .send({ idToken: 'r2' })
      .expect(200);
    const limited = await request(tightApp)
      .post('/api/v1/auth/google')
      .set('Origin', site)
      .send({ idToken: 'r3' })
      .expect(429);
    expect(limited.body.error.code).toBe('RATE_LIMITED');
  });
});
