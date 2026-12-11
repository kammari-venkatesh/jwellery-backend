import { DEFAULT_SESSION_TTL_SECONDS } from '../../constants/index.js';
import { AuthSession } from '../../models/AuthSession.js';
import { User } from '../../models/User.js';
import { adminUsername } from './adminIdentity.js';
import { digestSecret, newSecret, TOKEN_PATTERN } from './secrets.js';

export function publicUser(user) {
  return {
    id: user.publicId,
    fullName: user.fullName,
    ...(user.role === 'admin' ? { username: adminUsername(user.email) } : { email: user.email }),
    mobile: user.mobile ?? null,
    role: user.role,
    emailVerified: Boolean(user.emailVerifiedAt),
    createdAt: user.createdAt,
  };
}

export function createSessions({
  now,
  allowLocalAdmin,
  sessionTtlSeconds = DEFAULT_SESSION_TTL_SECONDS,
}) {
  return {
    async issue(user) {
      const secret = newSecret();
      const maxAge = sessionTtlSeconds[user.role] * 1000;
      await AuthSession.create({
        digest: digestSecret(secret),
        userId: user._id,
        role: user.role,
        authVersion: user.authVersion,
        expiresAt: new Date(now() + maxAge),
      });
      return { secret, maxAge };
    },

    async resolve(secret) {
      if (!TOKEN_PATTERN.test(secret ?? '')) return null;
      const session = await AuthSession.findOne({ digest: digestSecret(secret) })
        .select('userId role expiresAt +authVersion')
        .lean();
      if (!session || session.expiresAt.getTime() <= now()) return null;
      const user = await User.findOne({
        _id: session.userId,
        role: session.role,
        status: 'active',
        authVersion: session.authVersion,
      })
        .select(
          'publicId fullName email mobile role emailVerifiedAt createdAt +adminDevelopmentOnly',
        )
        .lean();
      if (!user) return null;
      if (user.role === 'admin') {
        if (!adminUsername(user.email) || (user.adminDevelopmentOnly && !allowLocalAdmin))
          return null;
      } else if (!user.emailVerifiedAt) {
        return null;
      }
      return { userId: user._id, authVersion: session.authVersion, user: publicUser(user) };
    },

    async revoke(secret) {
      if (TOKEN_PATTERN.test(secret ?? '')) {
        await AuthSession.deleteOne({ digest: digestSecret(secret) });
      }
    },
  };
}
