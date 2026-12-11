import { ApiError } from '../utils/ApiError.js';
import { forbidden, unauthorized } from '../utils/authErrors.js';
import { TOKEN_PATTERN } from '../services/auth/secrets.js';

export const ADMIN_SESSION_HEADER = 'X-Ayra-Session';

export function sessionCookie(isProduction, role) {
  return {
    name:
      (isProduction ? '__Host-' : '') + (role === 'admin' ? 'ayra_admin_session' : 'ayra_session'),
    options: { httpOnly: true, secure: isProduction, sameSite: 'lax', path: '/' },
  };
}

export function readSessionCookie(req, name) {
  const cookies = (req.get('Cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(name + '='));
  if (cookies.length !== 1) return undefined;
  const value = cookies[0].slice(name.length + 1);
  return TOKEN_PATTERN.test(value) ? value : undefined;
}

/** Dedicated route namespaces choose the cookie and verify the persisted role. */
export async function resolveSessionIdentity(req, config, sessions, role) {
  const scopedRole = config.auth.unifiedOrigin ? role : undefined;
  const cookie = sessionCookie(config.isProduction, scopedRole);
  const identity = await sessions?.resolve(readSessionCookie(req, cookie.name));
  return scopedRole && identity?.user.role !== scopedRole ? null : identity;
}

export function requireAuthentication(resolveIdentity) {
  return async (req, _res, next) => {
    const auth = await resolveIdentity(req);
    if (!auth) throw unauthorized();
    req.auth = auth;
    next();
  };
}

export function requireRole(role) {
  return (req, _res, next) => {
    if (!req.auth) throw unauthorized();
    if (req.auth.user.role !== role) throw forbidden();
    next();
  };
}

/** resolveOwner must return the owner ID from an authoritative resource, never from the form. */
export function requireOwner(resolveOwner) {
  return async (req, _res, next) => {
    if (!req.auth) throw unauthorized();
    if (req.auth.user.id !== (await resolveOwner(req))) throw ApiError.notFound();
    next();
  };
}
