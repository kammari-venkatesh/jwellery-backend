import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import mongoose from 'mongoose';

import { User } from '../../models/User.js';

const stepMs = 30_000;
const codePattern = /^\d{6}$/;

// Operator tooling can encrypt a privately enrolled 20-byte TOTP seed before a reviewed write.
export function sealAdminTotp(seed, key, publicId) {
  if (seed.length !== 20) throw new TypeError('TOTP seed must contain 20 bytes');
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(Buffer.from(publicId));
  const ciphertext = Buffer.concat([cipher.update(seed), cipher.final()]);
  return [nonce, ciphertext, cipher.getAuthTag()]
    .map((part) => part.toString('base64url'))
    .join('.');
}

function openAdminTotp(envelope, key, publicId) {
  const [nonce, ciphertext, tag] = envelope
    .split('.')
    .map((part) => Buffer.from(part, 'base64url'));
  if (nonce?.length !== 12 || ciphertext?.length !== 20 || tag?.length !== 16) return null;
  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(Buffer.from(publicId));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function totpCode(seed, step) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac('sha1', seed).update(counter).digest();
  const offset = hash.at(-1) & 0x0f;
  return String((hash.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

export function matchingAdminStep({ code, key, envelope, publicId, now }) {
  if (!key || !envelope || !codePattern.test(code ?? '')) return null;
  let seed;
  try {
    seed = openAdminTotp(envelope, key, publicId);
  } catch {
    return null;
  }
  if (!seed) return null;

  const current = Math.floor(now / stepMs);
  let matched = null;
  for (const step of [current - 1, current, current + 1]) {
    if (step >= 0 && timingSafeEqual(Buffer.from(totpCode(seed, step)), Buffer.from(code))) {
      matched = step;
    }
  }
  seed.fill(0);
  return matched;
}

/** Dormant second-factor verifier for future enrollment, including atomic replay protection. */
export async function consumeAdminTotp({ user, code, key, now }) {
  const step = matchingAdminStep({
    code,
    key,
    envelope: user.adminMfaSecret,
    publicId: user.publicId,
    now,
  });
  if (step === null) return false;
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
  return result.modifiedCount === 1;
}
