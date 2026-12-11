import { randomBytes, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import mongoose from 'mongoose';

import { loadEnv } from '../src/config/env.js';
import { User } from '../src/models/User.js';
import { sealAdminTotp } from '../src/services/auth/adminMfa.js';
import { assertAuthenticationIndexes } from '../src/services/auth/indexes.js';
import { hashPassword } from '../src/services/auth/password.js';
import { registerInput } from '../src/validation/auth.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Encodes a raw TOTP seed buffer to unpadded RFC 4648 Base32 for authenticator apps. */
export function encodeBase32(bytes) {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

/** Builds a standard `otpauth://` provisioning URI without touching or writing logs. */
export function buildTotpUri({ issuer = 'AYRA Operations', email, seed }) {
  const secret = encodeBase32(seed);
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(email)}`;
  return {
    secret,
    otpauthUri: `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`,
  };
}

/**
 * Provisions an active, email-verified, TOTP-enrolled administrator account using an explicit
 * database target and pre-prepared authentication indexes.
 */
export async function provisionAdministrator({
  uri,
  dbName,
  email,
  fullName,
  password,
  adminTotpKey,
  issuer = 'AYRA Operations',
  seed = randomBytes(20),
}) {
  if (!uri || !dbName) throw new Error('Explicit database name and MONGODB_URI are required.');
  if (!adminTotpKey) {
    throw new Error('AUTH_ADMIN_TOTP_KEY (32-byte base64url) is required before provisioning.');
  }
  const keyBuffer = Buffer.from(adminTotpKey, 'base64url');
  if (keyBuffer.length !== 32) {
    throw new Error('AUTH_ADMIN_TOTP_KEY must decode to 32 bytes.');
  }
  if (!(seed instanceof Uint8Array) || seed.length !== 20) {
    throw new Error('TOTP seed must be 20 bytes.');
  }

  const parsed = registerInput.safeParse({ body: { email, fullName, password } });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(
      `Invalid administrator input (${first?.path?.join('.') || 'body'}): ${first?.message || 'check email, name and 15-128 char passphrase'}`,
    );
  }
  const normalized = parsed.data.body;

  const shouldDisconnect = mongoose.connection.readyState === 0;
  if (shouldDisconnect) {
    await mongoose.connect(uri, {
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 5000,
    });
  }

  try {
    const { db } = mongoose.connection;
    if (db.databaseName !== dbName) {
      throw new Error(
        `Connected database "${db.databaseName}" does not match --database "${dbName}".`,
      );
    }
    const hello = await db.admin().command({ hello: 1 }, { timeoutMS: 2000 });
    if (!hello.setName || !hello.isWritablePrimary) {
      throw new Error('A writable replica-set primary is required.');
    }
    await assertAuthenticationIndexes();

    const existing = await User.exists({ email: normalized.email });
    if (existing) {
      throw new Error('An account with that email already exists; refusing silent escalation.');
    }

    const publicId = randomUUID();
    const passwordHash = await hashPassword(normalized.password);
    const adminMfaSecret = sealAdminTotp(Buffer.from(seed), keyBuffer, publicId);

    const created = await User.create({
      publicId,
      email: normalized.email,
      fullName: normalized.fullName,
      passwordHash,
      role: 'admin',
      status: 'active',
      emailVerifiedAt: new Date(),
      adminMfaSecret,
    });

    const { secret, otpauthUri } = buildTotpUri({
      issuer,
      email: normalized.email,
      seed,
    });
    return {
      publicId: created.publicId,
      email: created.email,
      fullName: created.fullName,
      role: created.role,
      manualSecret: secret,
      otpauthUri,
    };
  } finally {
    keyBuffer.fill(0);
    if (shouldDisconnect) {
      await mongoose.disconnect();
    }
  }
}

async function readHiddenPassphrase(promptText) {
  if (!process.stdin.isTTY) {
    throw new Error('Interactive TTY is required to read administrator passphrase without echo.');
  }
  process.stdout.write(promptText);
  return new Promise((resolve, reject) => {
    let value = '';
    const wasRaw = process.stdin.isRaw;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');

    const cleanup = () => {
      process.stdin.removeListener('data', onData);
      process.stdin.setRawMode(Boolean(wasRaw));
      process.stdin.pause();
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stdout.write('\n');
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          reject(new Error('Provisioning cancelled.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    process.stdin.on('data', onData);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.some((arg) => arg === '--password' || arg.startsWith('--password='))) {
      throw new Error(
        'Passing --password on the command line is forbidden; use interactive input.',
      );
    }
    const { values } = parseArgs({
      options: {
        database: { type: 'string' },
        email: { type: 'string' },
        name: { type: 'string' },
      },
    });
    const config = loadEnv();
    const passphrase = await readHiddenPassphrase(
      'Enter administrator passphrase (15-128 chars): ',
    );
    const confirm = await readHiddenPassphrase('Confirm administrator passphrase: ');
    if (passphrase !== confirm) {
      throw new Error('Passphrases do not match.');
    }
    const enrolled = await provisionAdministrator({
      uri: config.database.uri,
      dbName: values.database,
      email: values.email,
      fullName: values.name,
      password: passphrase,
      adminTotpKey: config.auth.adminTotpKey,
    });
    process.stdout.write(
      [
        `Administrator provisioned: ${enrolled.email} (publicId=${enrolled.publicId})`,
        `Authenticator manual secret (display once, never log): ${enrolled.manualSecret}`,
        `otpauth URI: ${enrolled.otpauthUri}`,
        'Clear your terminal scrollback after saving this secret in your authenticator app.',
        '',
      ].join('\n'),
    );
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : 'Provisioning failed'}\n`);
    process.exitCode = 1;
  }
}
