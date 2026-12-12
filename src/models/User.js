import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';

export const USER_ROLES = Object.freeze(['customer', 'admin']);
export const USER_STATUSES = Object.freeze(['active', 'disabled', 'suspended']);

const challenge = new mongoose.Schema(
  {
    digest: { type: String, required: true, match: /^[a-f0-9]{64}$/ },
    issuedAt: { type: Date, required: true },
    expiresAt: { type: Date, required: true },
  },
  { _id: false, strict: 'throw' },
);

function redact(_document, value) {
  for (const field of [
    'passwordHash',
    'googleUid',
    'authVersion',
    'recovery',
    'verification',
    'adminMfaSecret',
    'adminMfaLastStep',
    'adminDevelopmentOnly',
    'adminAllowsShortPassphrase',
  ])
    delete value[field];
  return value;
}

const userSchema = new mongoose.Schema(
  {
    publicId: { type: String, default: randomUUID, immutable: true, required: true, unique: true },
    email: {
      type: String,
      required: true,
      trim: true,
      lowercase: true,
      maxlength: 254,
      unique: true,
    },
    fullName: { type: String, required: true, trim: true, maxlength: 100 },
    mobile: { type: String, match: /^\+91[6-9]\d{9}$/ },
    passwordHash: {
      type: String,
      required() {
        return this.role !== 'customer' || !this.googleUid;
      },
      select: false,
      maxlength: 256,
    },
    googleUid: { type: String, select: false, minlength: 1, maxlength: 128 },
    role: { type: String, required: true, enum: USER_ROLES, default: 'customer' },
    status: { type: String, required: true, enum: USER_STATUSES, default: 'active' },
    emailVerifiedAt: { type: Date, default: null },
    authVersion: {
      type: Number,
      default: 0,
      required: true,
      min: 0,
      validate: Number.isSafeInteger,
      select: false,
    },
    recovery: { type: challenge, select: false },
    verification: { type: challenge, select: false },
    adminMfaSecret: { type: String, select: false },
    adminMfaLastStep: { type: Number, select: false },
    adminDevelopmentOnly: { type: Boolean, select: false, immutable: true },
    adminAllowsShortPassphrase: { type: Boolean, select: false },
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

for (const field of ['recovery.digest', 'verification.digest']) {
  userSchema.index(
    { [field]: 1 },
    {
      unique: true,
      partialFilterExpression: { [field]: { $type: 'string' } },
    },
  );
}

export const User = mongoose.model('User', userSchema);
