import { randomBytes } from 'node:crypto';

import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { createApp } from '../app.js';
import { loadEnv } from '../config/env.js';
import { requireOwner, requireRole } from '../middlewares/authentication.js';
import { errorHandler } from '../middlewares/errorHandler.js';
import { matchingAdminStep, sealAdminTotp, totpCode } from '../services/auth/adminMfa.js';
import { hashPassword, verifyPassword } from '../services/auth/password.js';
import { profileInput, registerInput, signInInput } from '../validation/auth.js';
import { silentLogger, testConfig } from './helpers.js';

describe('authentication primitives', () => {
  it('hashes the exact password with a different salt for each account', async () => {
    const password = '  Long unicode password 🔒  ';
    const [first, second] = await Promise.all([hashPassword(password), hashPassword(password)]);
    expect(first).not.toEqual(second);
    expect(first).toMatch(/^scrypt-v1\$[a-f0-9]{32}\$[a-f0-9]{128}$/);
    expect(first).not.toContain(password);
    await expect(verifyPassword(password, first)).resolves.toBe(true);
    await expect(verifyPassword(password.trim(), first)).resolves.toBe(false);
    await expect(verifyPassword(password, undefined)).resolves.toBe(false);
  });

  it('bounds passwords without applying creation rules to existing credentials', () => {
    expect(
      signInInput.safeParse({ body: { email: 'customer@example.test', password: 'short' } })
        .success,
    ).toBe(true);
    for (const password of [
      'short',
      'x'.repeat(14),
      'x'.repeat(129),
      'Valid text' + String.fromCharCode(0xd800),
    ]) {
      expect(
        registerInput.safeParse({
          body: { email: 'customer@example.test', fullName: 'Test', password },
        }).success,
      ).toBe(false);
    }
  });

  it('normalizes explicit editable fields and rejects role and verified email changes', () => {
    expect(
      profileInput.parse({ body: { fullName: ' Test ', mobile: '098765 43210' } }).body,
    ).toEqual({ fullName: 'Test', mobile: '+919876543210' });
    expect(profileInput.safeParse({ body: { email: 'another@example.test' } }).success).toBe(false);
    expect(profileInput.safeParse({ body: { role: 'admin' } }).success).toBe(false);
  });

  it('matches an RFC TOTP vector and binds encrypted enrollment to one account', () => {
    const seed = Buffer.from('12345678901234567890');
    const key = randomBytes(32);
    expect(totpCode(seed, 1)).toBe('287082');
    const envelope = sealAdminTotp(seed, key, 'account');
    expect(
      matchingAdminStep({ envelope, key, publicId: 'account', code: '287082', now: 59_000 }),
    ).toBe(1);
    expect(
      matchingAdminStep({ envelope, key, publicId: 'other', code: '287082', now: 59_000 }),
    ).toBeNull();
    expect(
      matchingAdminStep({ envelope, key, publicId: 'account', code: '287082', now: 120_000 }),
    ).toBeNull();
  });

  it('validates authentication configuration without echoing an invalid key', () => {
    const key = randomBytes(32).toString('base64url');
    expect(loadEnv({ AUTH_ADMIN_TOTP_KEY: key }).auth.adminTotpKey).toBe(key);
    expect(() => loadEnv({ AUTH_ADMIN_TOTP_KEY: 'bad-private-test-key' })).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining('bad-private-test-key') }),
    );
    expect(() => loadEnv({ AUTH_RATE_LIMIT_MAX: '0' })).toThrow(/AUTH_RATE_LIMIT_MAX/);
  });

  it('validates customer and administrator lifetimes independently', () => {
    expect(loadEnv({}).auth.sessionTtlSeconds).toEqual({ customer: 86_400, admin: 14_400 });
    expect(loadEnv({ AUTH_ADMIN_SESSION_TTL_SECONDS: '900' }).auth.sessionTtlSeconds).toEqual({
      customer: 86_400,
      admin: 900,
    });
    expect(loadEnv({ AUTH_CUSTOMER_SESSION_TTL_SECONDS: '3600' }).auth.sessionTtlSeconds).toEqual({
      customer: 3600,
      admin: 14_400,
    });
    expect(() => loadEnv({ AUTH_CUSTOMER_SESSION_TTL_SECONDS: '299' })).toThrow(
      /AUTH_CUSTOMER_SESSION_TTL_SECONDS/,
    );
    expect(() => loadEnv({ AUTH_ADMIN_SESSION_TTL_SECONDS: '86401' })).toThrow(
      /AUTH_ADMIN_SESSION_TTL_SECONDS/,
    );
    expect(() => loadEnv({ AUTH_ADMIN_SESSION_TTL_SECONDS: '900.5' })).toThrow(
      /AUTH_ADMIN_SESSION_TTL_SECONDS/,
    );
  });

  it('keeps probes available when authentication storage is unavailable', async () => {
    const app = createApp({ config: testConfig(), logger: silentLogger });
    await request(app).get('/api/v1/health').expect(200);
    await request(app).get('/api/v1/me').expect('Cache-Control', 'no-store').expect(503);
  });
});

describe('authorization policies', () => {
  const app = express();
  app.use((req, _res, next) => {
    // Simulate identities established by trusted auth middleware.
    if (req.get('X-Test-Role'))
      req.auth = { user: { id: 'signed-in-id', role: req.get('X-Test-Role') } };
    next();
  });
  app.get('/admin', requireRole('admin'), (_req, res) => res.sendStatus(200));
  app.get(
    '/owned',
    requireOwner(() => 'signed-in-id'),
    (_req, res) => res.sendStatus(200),
  );
  app.get(
    '/other',
    requireOwner(() => 'separate-account'),
    (_req, res) => res.sendStatus(200),
  );
  app.use(errorHandler());

  it('requires sign-in and restricts admin routes to the administrator role', async () => {
    await request(app).get('/admin').expect(401);
    await request(app).get('/admin').set('X-Test-Role', 'customer').expect(403);
    await request(app).get('/admin').set('X-Test-Role', 'admin').expect(200);
  });

  it('limits resources to the stored owner and never provides an implicit admin bypass', async () => {
    await request(app).get('/owned').expect(401);
    await request(app).get('/owned').set('X-Test-Role', 'customer').expect(200);
    await request(app).get('/other').set('X-Test-Role', 'customer').expect(404);
    await request(app).get('/other').set('X-Test-Role', 'admin').expect(404);
  });
});
