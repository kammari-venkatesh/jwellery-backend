import { Router } from 'express';

import {
  readSessionCookie,
  requireAuthentication,
  sessionCookie,
} from '../../middlewares/authentication.js';
import { requireTrustedOrigin } from '../../middlewares/csrf.js';
import { apiRateLimiter } from '../../middlewares/rateLimiter.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { digestSecret } from '../../services/auth/secrets.js';
import { ApiError } from '../../utils/ApiError.js';
import { forbidden } from '../../utils/authErrors.js';
import { sendSuccess } from '../../utils/response.js';
import {
  emailInput,
  profileInput,
  registerInput,
  resetInput,
  signInInput,
  verifyInput,
} from '../../validation/auth.js';

const accepted = (req, res) => sendSuccess(req, res, { accepted: true }, { status: 202 });
const input = (res) => res.locals.input.body;

function identityData(user) {
  if (!user) return { customer: null };
  const { role, ...profile } = user;
  return role === 'admin' ? { administrator: profile } : { customer: profile };
}

export function createAuthRouter({ config, authService, authenticationReady }) {
  const router = Router();
  const trusted = requireTrustedOrigin(config.corsOrigins);

  if (!authService) {
    router.use(['/auth', '/me'], () => {
      throw ApiError.serviceUnavailable('Authentication is unavailable');
    });
    return router;
  }

  const requireWriteStorage = async (_req, _res, next) => {
    if (authenticationReady && !(await authenticationReady()))
      throw ApiError.serviceUnavailable('Authentication is unavailable');
    next();
  };
  const { sessions, challenges } = authService;
  const cookie = sessionCookie(config.isProduction);
  const isAdminOrigin = (req) => req.get('Origin') === config.auth.adminOrigin;
  const cookieSecret = (req) => readSessionCookie(req, cookie.name);
  const resolveIdentity = async (req) => {
    const identity = await sessions.resolve(cookieSecret(req));
    if (identity?.user.role === 'admin' && req.get('Origin') && !isAdminOrigin(req)) return null;
    return identity;
  };
  const authenticator = requireAuthentication(resolveIdentity);
  const replaceableSecret = async (req) => {
    const secret = cookieSecret(req);
    if (secret && !isAdminOrigin(req) && (await sessions.resolve(secret))?.user.role === 'admin') {
      throw forbidden();
    }
    return secret;
  };
  const throttle = apiRateLimiter({ ...config.auth.rateLimit, id: 'auth' });
  const identityThrottle = apiRateLimiter({
    ...config.auth.rateLimit,
    id: 'sign-in',
    keyGenerator: (_req, res) => digestSecret(input(res).email),
  });

  router.post(
    '/auth/register',
    trusted,
    throttle,
    validateRequest(registerInput),
    requireWriteStorage,
    async (req, res) => {
      await authService.register(input(res));
      accepted(req, res);
    },
  );

  router.post(
    '/auth/login',
    trusted,
    throttle,
    validateRequest(signInInput),
    identityThrottle,
    requireWriteStorage,
    async (req, res) => {
      const { user, session } = await authService.signIn(input(res), {
        previousSecret: await replaceableSecret(req),
        adminOrigin: isAdminOrigin(req),
      });
      res.cookie(cookie.name, session.secret, { ...cookie.options, maxAge: session.maxAge });
      sendSuccess(req, res, identityData(user));
    },
  );

  router.post('/auth/logout', trusted, async (req, res) => {
    await sessions.revoke(await replaceableSecret(req));
    res.clearCookie(cookie.name, cookie.options);
    sendSuccess(req, res, { signedOut: true });
  });

  for (const [path, kind] of [
    ['/auth/password-reset', 'recovery'],
    ['/auth/email-verification', 'verification'],
  ]) {
    router.post(
      path,
      trusted,
      throttle,
      validateRequest(emailInput),
      requireWriteStorage,
      async (req, res) => {
        await challenges.request(kind, input(res).email);
        accepted(req, res);
      },
    );
  }

  router.post(
    '/auth/password-reset/confirm',
    trusted,
    throttle,
    validateRequest(resetInput),
    requireWriteStorage,
    async (req, res) => {
      const { token, password } = input(res);
      await challenges.reset(token, password);
      sendSuccess(req, res, { passwordChanged: true });
    },
  );

  router.post(
    '/auth/email-verification/confirm',
    trusted,
    throttle,
    validateRequest(verifyInput),
    requireWriteStorage,
    async (req, res) => {
      const { token, password } = input(res);
      await challenges.verify(token, password);
      sendSuccess(req, res, { emailVerified: true });
    },
  );

  router.get('/auth/session', async (req, res) => {
    const auth = await resolveIdentity(req);
    sendSuccess(req, res, identityData(auth?.user));
  });
  router.get('/me', authenticator, (req, res) =>
    sendSuccess(req, res, identityData(req.auth.user)),
  );
  router.patch(
    '/me',
    trusted,
    authenticator,
    validateRequest(profileInput),
    requireWriteStorage,
    async (req, res) => {
      const user = await authService.updateProfile(req.auth, input(res));
      sendSuccess(req, res, identityData(user));
    },
  );
  return router;
}
