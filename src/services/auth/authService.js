import { User } from '../../models/User.js';
import { invalidCredentials, unauthorized } from '../../utils/authErrors.js';
import { adminAccountKey, isStrongAdminPassword } from './adminIdentity.js';
import { createChallenges } from './challenges.js';
import { createGoogleIdentity } from './googleIdentity.js';
import { hashPassword, verifyPassword } from './password.js';
import { createSessions, publicUser } from './sessions.js';

export function createAuthService({
  now = Date.now,
  allowLocalAdmin = false,
  sessionTtlSeconds,
  deliver,
  logger,
  googleVerifier,
} = {}) {
  const sessions = createSessions({ now, allowLocalAdmin, sessionTtlSeconds });
  const challenges = createChallenges({ now, deliver, logger });

  return {
    sessions,
    challenges,
    google: createGoogleIdentity({ sessions, now, verify: googleVerifier }),

    async register({ fullName, email, password }) {
      const passwordHash = await hashPassword(password);
      try {
        await User.create({ fullName, email, passwordHash, role: 'customer', status: 'active' });
      } catch (error) {
        if (error?.code !== 11000 || error?.keyPattern?.email !== 1) throw error;
      }
      await challenges.request('verification', email);
    },

    async signIn({ email, username, password }, { previousSecret, adminOrigin, expectedRole }) {
      const admin = expectedRole === 'admin';
      const role = admin ? 'admin' : 'customer';
      const accountKey = admin ? adminAccountKey(username) : email;
      const user = await User.findOne({ email: accountKey, role })
        .select('+passwordHash +authVersion +adminDevelopmentOnly +adminAllowsShortPassphrase')
        .lean();
      const validPassword = await verifyPassword(password, user?.passwordHash);
      if (!user || !validPassword || user.status !== 'active') throw invalidCredentials();
      if (admin) {
        const validPolicy = user.adminDevelopmentOnly
          ? allowLocalAdmin
          : isStrongAdminPassword(password, user.adminAllowsShortPassphrase === true ? 8 : 15);
        if (!adminOrigin || !validPolicy) throw invalidCredentials();
      } else if (!user.emailVerifiedAt) {
        throw invalidCredentials();
      }

      await sessions.revoke(previousSecret);
      const session = await sessions.issue(user);
      return { user: publicUser(user), session };
    },

    async updateProfile({ userId, authVersion, user }, { fullName, mobile }) {
      const changes = {};
      const fields = {};
      if (fullName !== undefined) fields.fullName = fullName;
      if (mobile) fields.mobile = mobile;
      if (Object.keys(fields).length) changes.$set = fields;
      if (mobile === null) changes.$unset = { mobile: '' };
      const updated = await User.findOneAndUpdate(
        {
          _id: userId,
          authVersion,
          role: user.role,
          status: 'active',
        },
        changes,
        { returnDocument: 'after', runValidators: true },
      ).lean();
      if (!updated) throw unauthorized();
      return publicUser(updated);
    },
  };
}
