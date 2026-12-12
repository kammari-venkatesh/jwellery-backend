import { z } from 'zod';

import { ApiError } from '../../utils/ApiError.js';

const appName = 'ayra-customer-google';
const invalidIdentity = () =>
  new ApiError(401, 'GOOGLE_TOKEN_INVALID', 'Google sign-in expired or could not be verified');
export const googleUnavailable = () =>
  new ApiError(503, 'GOOGLE_UNAVAILABLE', 'Google sign-in is currently unavailable');
export const googleDisabled = () =>
  new ApiError(403, 'GOOGLE_ACCOUNT_DISABLED', 'This account cannot sign in');
const emailInput = z.string().trim().max(254).toLowerCase().pipe(z.email());
const invalidTokenCodes = new Set([
  'auth/argument-error',
  'auth/id-token-expired',
  'auth/id-token-revoked',
  'auth/invalid-id-token',
  'auth/project-id-mismatch',
  'auth/user-not-found',
]);

function normalizePrivateKey(raw) {
  if (typeof raw !== 'string') return '';
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  return value.replaceAll('\\r\\n', '\n').replaceAll('\\n', '\n').replace(/\r\n?/g, '\n').trim();
}

export function firebaseCredentials(env = process.env) {
  const projectId = env.FIREBASE_PROJECT_ID?.trim();
  const clientEmail = env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = normalizePrivateKey(env.FIREBASE_PRIVATE_KEY);
  if (
    env.FIREBASE_AUTH_EMULATOR_HOST ||
    !projectId ||
    !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) ||
    !clientEmail ||
    /\s/.test(clientEmail) ||
    !clientEmail.includes('@') ||
    !clientEmail.endsWith('.iam.gserviceaccount.com') ||
    !privateKey.startsWith('-----BEGIN PRIVATE KEY-----\n') ||
    !privateKey.endsWith('\n-----END PRIVATE KEY-----')
  ) {
    throw googleUnavailable();
  }
  return { projectId, clientEmail, privateKey };
}

export function isFirebaseConfigured(env = process.env) {
  try {
    firebaseCredentials(env);
    return true;
  } catch {
    return false;
  }
}

async function loadFirebaseAuth(credentials) {
  const [{ cert, getApps, initializeApp }, { getAuth }] = await Promise.all([
    import('firebase-admin/app'),
    import('firebase-admin/auth'),
  ]);
  const existing = getApps().find((app) => app.name === appName);
  if (existing && existing.options.projectId !== credentials.projectId) throw googleUnavailable();
  return getAuth(
    existing ??
      initializeApp({ projectId: credentials.projectId, credential: cert(credentials) }, appName),
  );
}

export function createGoogleTokenVerifier({
  credentials = firebaseCredentials,
  initialize = loadFirebaseAuth,
  now = Date.now,
} = {}) {
  let auth;
  return async (idToken) => {
    let claims;
    let projectId;
    try {
      const config = credentials();
      projectId = config.projectId;
      auth ??= Promise.resolve(initialize(config)).catch(() => {
        auth = undefined;
        throw googleUnavailable();
      });
      claims = await (await auth).verifyIdToken(idToken, true);
    } catch (error) {
      if (error?.code === 'auth/user-disabled') throw googleDisabled();
      if (invalidTokenCodes.has(error?.code)) throw invalidIdentity();
      throw googleUnavailable();
    }

    const email = emailInput.safeParse(claims?.email);
    if (
      !claims ||
      claims.aud !== projectId ||
      claims.iss !== 'https://securetoken.google.com/' + projectId ||
      typeof claims.uid !== 'string' ||
      claims.uid !== claims.sub ||
      !claims.uid.trim() ||
      claims.uid.length > 128 ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp <= Math.floor(now() / 1000) ||
      claims.firebase?.sign_in_provider !== 'google.com' ||
      claims.email_verified !== true ||
      !email.success
    ) {
      throw invalidIdentity();
    }

    const name = typeof claims.name === 'string' ? claims.name.trim() : '';
    return { uid: claims.uid, email: email.data, fullName: name.slice(0, 100) || 'AYRA customer' };
  };
}

export const verifyGoogleToken = createGoogleTokenVerifier();
