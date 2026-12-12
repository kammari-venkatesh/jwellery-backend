import { describe, expect, it, vi } from 'vitest';

import {
  createGoogleTokenVerifier,
  firebaseCredentials,
  isFirebaseConfigured,
} from '../services/auth/firebaseGoogle.js';

const now = 1_700_000_000_000;
const projectId = 'ayra-test-project';
const token = 'mock-identity-token';
const claims = {
  uid: 'fixture-uid',
  sub: 'fixture-uid',
  exp: now / 1000 + 60,
  aud: projectId,
  iss: 'https://securetoken.google.com/' + projectId,
  firebase: { sign_in_provider: 'google.com' },
  email_verified: true,
  email: 'FIXTURE@example.test',
  name: 'Fixture Customer',
};

function verifier(result = claims) {
  const verifyIdToken = vi.fn().mockResolvedValue(result);
  const initialize = vi.fn().mockResolvedValue({ verifyIdToken });
  const verify = createGoogleTokenVerifier({
    credentials: () => ({ projectId }),
    initialize,
    now: () => now,
  });
  return { verify, initialize, verifyIdToken };
}

describe('Firebase Google verification', () => {
  it('initializes once across concurrent requests and checks revocation on each', async () => {
    const { verify, initialize, verifyIdToken } = verifier();
    const values = await Promise.all([verify(token), verify(token)]);
    expect(initialize).toHaveBeenCalledTimes(1);
    expect(verifyIdToken.mock.calls).toEqual([
      [token, true],
      [token, true],
    ]);
    expect(values).toEqual(
      Array(2).fill({
        uid: 'fixture-uid',
        email: 'fixture@example.test',
        fullName: 'Fixture Customer',
      }),
    );
  });

  it('recovers if initialization fails once without caching the failure', async () => {
    const verifyIdToken = vi.fn().mockResolvedValue(claims);
    const initialize = vi
      .fn()
      .mockRejectedValueOnce(new Error('transient init failure'))
      .mockResolvedValueOnce({ verifyIdToken });
    const verify = createGoogleTokenVerifier({
      credentials: () => ({ projectId }),
      initialize,
      now: () => now,
    });
    await expect(verify(token)).rejects.toMatchObject({ status: 503, code: 'GOOGLE_UNAVAILABLE' });
    await expect(verify(token)).resolves.toMatchObject({ uid: 'fixture-uid' });
    expect(initialize).toHaveBeenCalledTimes(2);
  });

  it('defaults fullName to AYRA customer when the claim is empty', async () => {
    const { verify } = verifier({ ...claims, name: '   ' });
    await expect(verify(token)).resolves.toMatchObject({ fullName: 'AYRA customer' });
  });

  it.each([
    { aud: 'different-project' },
    { iss: 'https://example.test' },
    { exp: now / 1000 },
    { uid: '', sub: '' },
    { uid: 'x'.repeat(129), sub: 'x'.repeat(129) },
    { sub: 'different-uid' },
    { firebase: { sign_in_provider: 'password' } },
    { email_verified: false },
    { email: 'invalid' },
  ])('rejects mismatched or incomplete verified claims %j', async (changes) => {
    await expect(verifier({ ...claims, ...changes }).verify(token)).rejects.toMatchObject({
      status: 401,
      code: 'GOOGLE_TOKEN_INVALID',
    });
  });

  it.each([
    ['auth/argument-error', 401, 'GOOGLE_TOKEN_INVALID'],
    ['auth/invalid-id-token', 401, 'GOOGLE_TOKEN_INVALID'],
    ['auth/id-token-expired', 401, 'GOOGLE_TOKEN_INVALID'],
    ['auth/id-token-revoked', 401, 'GOOGLE_TOKEN_INVALID'],
    ['auth/project-id-mismatch', 401, 'GOOGLE_TOKEN_INVALID'],
    ['auth/user-not-found', 401, 'GOOGLE_TOKEN_INVALID'],
    ['auth/user-disabled', 403, 'GOOGLE_ACCOUNT_DISABLED'],
    ['auth/internal-error', 503, 'GOOGLE_UNAVAILABLE'],
  ])('sanitizes %s from the SDK', async (code, status, expected) => {
    const { verify, verifyIdToken } = verifier();
    verifyIdToken.mockRejectedValue(Object.assign(new Error('private provider details'), { code }));
    await expect(verify(token)).rejects.toMatchObject({ status, code: expected });
    await expect(verify(token)).rejects.not.toThrow('private provider details');
  });

  it('accepts escaped, quoted, and actual PEM line breaks and rejects missing settings or emulation', () => {
    const privateKey = ['-----BEGIN PRIVATE KEY-----', 'fixture', '-----END PRIVATE KEY-----'].join(
      '\n',
    );
    const env = {
      FIREBASE_PROJECT_ID: projectId,
      FIREBASE_CLIENT_EMAIL: 'fixture@fixture.iam.gserviceaccount.com',
      FIREBASE_PRIVATE_KEY: privateKey,
    };
    expect(isFirebaseConfigured(env)).toBe(true);
    expect(firebaseCredentials(env).privateKey).toBe(privateKey);
    expect(
      firebaseCredentials({ ...env, FIREBASE_PRIVATE_KEY: privateKey.replaceAll('\n', '\\n') })
        .privateKey,
    ).toBe(privateKey);
    expect(
      firebaseCredentials({
        ...env,
        FIREBASE_PRIVATE_KEY: `"${privateKey.replaceAll('\n', '\\n')}"`,
      }).privateKey,
    ).toBe(privateKey);
    expect(isFirebaseConfigured({})).toBe(false);
    expect(() => firebaseCredentials({})).toThrow('unavailable');
    expect(() =>
      firebaseCredentials({ ...env, FIREBASE_AUTH_EMULATOR_HOST: 'localhost:9099' }),
    ).toThrow('unavailable');
  });
});
