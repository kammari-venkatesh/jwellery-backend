import mongoose from 'mongoose';

import { USER_ROLES } from './User.js';

function redact(_document, value) {
  delete value.digest;
  delete value.authVersion;
  return value;
}

const sessionSchema = new mongoose.Schema(
  {
    digest: {
      type: String,
      required: true,
      immutable: true,
      select: false,
      unique: true,
      match: /^[a-f0-9]{64}$/,
    },
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, immutable: true },
    role: { type: String, enum: USER_ROLES, required: true, immutable: true },
    authVersion: { type: Number, required: true, min: 0, select: false, immutable: true },
    expiresAt: { type: Date, required: true, immutable: true },
  },
  {
    timestamps: true,
    strict: 'throw',
    autoIndex: false,
    autoCreate: false,
    bufferCommands: false,
    toJSON: { transform: redact },
    toObject: { transform: redact },
  },
);

sessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
sessionSchema.index({ userId: 1 });

export const AuthSession = mongoose.model('AuthSession', sessionSchema);
