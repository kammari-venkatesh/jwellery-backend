import mongoose from 'mongoose';

import { User } from '../../models/User.js';
import { ApiError } from '../../utils/ApiError.js';
import { forbidden, invalidCredentials } from '../../utils/authErrors.js';
import { googleDisabled, verifyGoogleToken } from './firebaseGoogle.js';
import { requireGoogleIndex } from './googleIdentityIndex.js';
import { verifyPassword } from './password.js';
import { publicUser } from './sessions.js';

const duplicate = (error) => error?.code === 11000;
const linkingRequired = () =>
  new ApiError(409, 'GOOGLE_LINK_REQUIRED', 'Sign in to your AYRA account before linking Google');
const linkConflict = () =>
  new ApiError(
    409,
    'GOOGLE_LINK_CONFLICT',
    'This Google identity cannot be linked to this account',
  );

export function createGoogleIdentity({ sessions, now, verify = verifyGoogleToken }) {
  const find = (uid) =>
    User.findOne({ googleUid: uid, role: 'customer' }).select('+authVersion').lean();

  return {
    async signIn(idToken, previousSecret) {
      const identity = await verify(idToken);
      await requireGoogleIndex();
      let user = await find(identity.uid);
      if (!user) {
        try {
          user = await User.create({
            role: 'customer',
            status: 'active',
            email: identity.email,
            emailVerifiedAt: new Date(now()),
            fullName: identity.fullName,
            googleUid: identity.uid,
          });
        } catch (error) {
          if (!duplicate(error)) throw error;
          user = await find(identity.uid);
          if (!user) throw linkingRequired();
        }
      }
      if (user.status !== 'active') throw googleDisabled();
      if (user.email !== identity.email || !user.emailVerifiedAt) throw linkConflict();
      await sessions.revoke(previousSecret);
      return { user: publicUser(user), session: await sessions.issue(user) };
    },

    async link({ userId, authVersion, user: owner }, { idToken, password }) {
      if (owner.role !== 'customer') throw forbidden();
      const filter = { _id: userId, authVersion, role: 'customer', status: 'active' };
      const user = await User.findOne(filter).select('+passwordHash +googleUid').lean();
      const validPassword = await verifyPassword(password, user?.passwordHash);
      if (!user || !validPassword) throw invalidCredentials();

      const identity = await verify(idToken);
      await requireGoogleIndex();
      if (!user.emailVerifiedAt || user.email !== identity.email) throw linkConflict();
      if (user.googleUid === identity.uid) return;
      if (user.googleUid) throw linkConflict();

      try {
        const result = await User.updateOne(
          { ...filter, googleUid: mongoose.trusted({ $exists: false }) },
          { $set: { googleUid: identity.uid } },
          { runValidators: true },
        );
        if (result.matchedCount === 0) {
          const linked = await User.exists({ ...filter, googleUid: identity.uid });
          if (!linked) throw linkConflict();
        }
      } catch (error) {
        if (duplicate(error)) throw linkConflict();
        throw error;
      }
    },
  };
}
