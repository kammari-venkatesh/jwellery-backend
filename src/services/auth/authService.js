import mongoose from 'mongoose';

import { User } from '../../models/User.js';
import { invalidCredentials, unauthorized } from '../../utils/authErrors.js';
import { matchingAdminStep } from './adminMfa.js';
import { createChallenges } from './challenges.js';
import { hashPassword, verifyPassword } from './password.js';
import { createSessions, publicUser } from './sessions.js';

export function createAuthService({
  now = Date.now,
  adminTotpKey,
  sessionTtlSeconds,
  deliver,
  logger,
} = {}) {
  const sessions = createSessions({ now, adminTotpKey, sessionTtlSeconds });
  const challenges = createChallenges({ now, deliver, logger });

  return {
    sessions,
    challenges,

    async register({ fullName, email, password }) {
      const passwordHash = await hashPassword(password);
      try {
        await User.create({ fullName, email, passwordHash, role: 'customer', status: 'active' });
      } catch (error) {
        if (error?.code !== 11000 || error?.keyPattern?.email !== 1) throw error;
      }
      await challenges.request('verification', email);
    },

    async signIn({ email, password, mfaCode }, { previousSecret, adminOrigin, expectedRole } = {}) {
      const user = await User.findOne({ email })
        .select('+passwordHash +authVersion +adminMfaSecret')
        .lean();
      const validPassword = await verifyPassword(password, user?.passwordHash);
      if (
        !user ||
        !validPassword ||
        user.status !== 'active' ||
        !user.emailVerifiedAt ||
        (expectedRole && user.role !== expectedRole)
      ) {
        throw invalidCredentials();
      }

      if (user.role === 'admin') {
        if (!adminOrigin) throw invalidCredentials();
        const step = matchingAdminStep({
          code: mfaCode,
          key: adminTotpKey,
          envelope: user.adminMfaSecret,
          publicId: user.publicId,
          now: now(),
        });
        if (step === null) throw invalidCredentials();
        const result = await User.updateOne(
          {
            _id: user._id,
            role: 'admin',
            status: 'active',
            authVersion: user.authVersion,
            $or: [
              { adminMfaLastStep: mongoose.trusted({ $exists: false }) },
              { adminMfaLastStep: mongoose.trusted({ $lt: step }) },
            ],
          },
          { $set: { adminMfaLastStep: step } },
        );
        if (result.modifiedCount !== 1) throw invalidCredentials();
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
