import mongoose from 'mongoose';

import { User } from '../../models/User.js';
import { invalidChallenge } from '../../utils/authErrors.js';
import { hashPassword, verifyPassword } from './password.js';
import { digestSecret, newSecret } from './secrets.js';

const minute = 60_000;
const lifetime = { recovery: 20 * minute, verification: 60 * minute };
const customer = { role: 'customer', status: 'active' };
const emailState = {
  verification: { emailVerifiedAt: null },
  recovery: { passwordHash: mongoose.trusted({ $type: 'string' }) },
};

export function createChallenges({ now, deliver, logger }) {
  function tokenFilter(kind, token) {
    return {
      ...customer,
      ...emailState[kind],
      [kind + '.digest']: digestSecret(token),
      [kind + '.expiresAt']: mongoose.trusted({ $gt: new Date(now()) }),
    };
  }

  return {
    async request(kind, email) {
      if (!deliver) return;
      const token = newSecret();
      const timestamp = now();
      const challenge = {
        digest: digestSecret(token),
        issuedAt: new Date(timestamp),
        expiresAt: new Date(timestamp + lifetime[kind]),
      };
      const user = await User.findOneAndUpdate(
        {
          ...customer,
          ...emailState[kind],
          email,
          $or: [
            { [kind]: mongoose.trusted({ $exists: false }) },
            { [kind + '.issuedAt']: mongoose.trusted({ $lte: new Date(timestamp - minute) }) },
          ],
        },
        { $set: { [kind]: challenge } },
        { returnDocument: 'after', runValidators: true },
      )
        .select('email')
        .lean();

      if (user) {
        void Promise.resolve()
          .then(() => deliver({ kind, email: user.email, token, expiresAt: challenge.expiresAt }))
          .catch(() => logger?.warn('Authentication message delivery failed'));
      }
    },

    async reset(token, password) {
      // Hash before the atomic write. One matching, unexpired challenge can change the password.
      const passwordHash = await hashPassword(password);
      const result = await User.updateOne(
        tokenFilter('recovery', token),
        {
          $set: { passwordHash },
          $inc: { authVersion: 1 },
          $unset: { recovery: '', verification: '' },
        },
        { runValidators: true },
      );
      if (result.modifiedCount !== 1) throw invalidChallenge();
    },

    async verify(token, password) {
      const user = await User.findOne(tokenFilter('verification', token))
        .select('+passwordHash +authVersion')
        .lean();
      const validPassword = await verifyPassword(password, user?.passwordHash);
      if (!user || !validPassword) throw invalidChallenge();

      const result = await User.updateOne(
        {
          ...tokenFilter('verification', token),
          _id: user._id,
          authVersion: user.authVersion,
        },
        {
          $set: { emailVerifiedAt: new Date(now()) },
          $unset: { verification: '' },
        },
      );
      if (result.modifiedCount !== 1) throw invalidChallenge();
    },
  };
}
