import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import mongoose from 'mongoose';

import { resolveDatabaseSelection } from '../src/config/databaseSelection.js';
import { loadEnv } from '../src/config/env.js';
import { User } from '../src/models/User.js';
import {
  adminAccountKey,
  isLocalAdminDatabase,
  isStrongAdminPassword,
} from '../src/services/auth/adminIdentity.js';
import { assertAuthenticationIndexes } from '../src/services/auth/indexes.js';
import { hashPassword } from '../src/services/auth/password.js';
import { adminProvisionInput, adminSignInInput } from '../src/validation/auth.js';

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

function validateDatabaseTarget({ uri, dbName, nodeEnv }) {
  if (!uri || !dbName) throw new Error('Explicit database name and MONGODB_URI are required.');
  if (resolveDatabaseSelection({ nodeEnv, uri, dbName }).issues.length) {
    throw new Error('Database target must match the configured MongoDB database.');
  }
}

async function withAdministratorDatabase({ uri, dbName }, operation) {
  const shouldDisconnect = mongoose.connection.readyState === 0;
  if (shouldDisconnect) {
    try {
      await mongoose.connect(uri, {
        dbName,
        autoIndex: false,
        autoCreate: false,
        serverSelectionTimeoutMS: 5000,
      });
    } catch {
      throw new Error('Could not connect to the selected MongoDB database.');
    }
  }

  try {
    const { db } = mongoose.connection;
    if (db.databaseName !== dbName) {
      throw new Error('Connected database does not match --database.');
    }
    const hello = await db.admin().command({ hello: 1 }, { timeoutMS: 2000 });
    if (!hello.setName || !hello.isWritablePrimary) {
      throw new Error('A writable replica-set primary is required.');
    }
    await assertAuthenticationIndexes();
    return await operation();
  } finally {
    if (shouldDisconnect) await mongoose.disconnect();
  }
}

function validateAdministratorPassword({
  uri,
  dbName,
  nodeEnv,
  localDevelopment,
  allowShortPassphrase,
  password,
}) {
  if (localDevelopment) {
    if (nodeEnv !== 'development' || !isLocalAdminDatabase(uri, dbName)) {
      throw new Error(
        'Local-development administrators require the loopback ayra_admin_dev database and NODE_ENV=development.',
      );
    }
    return;
  }
  const minimumLength = allowShortPassphrase ? 8 : 15;
  if (!isStrongAdminPassword(password, minimumLength)) {
    throw new Error(`Use an administrator passphrase of ${minimumLength}–128 characters.`);
  }
}

/** Provisions a username account using an explicit database and prepared auth indexes. */
export async function provisionAdministrator({
  uri,
  dbName,
  username,
  fullName,
  password,
  localDevelopment = false,
  allowShortPassphrase = false,
  nodeEnv = 'production',
}) {
  validateDatabaseTarget({ uri, dbName, nodeEnv });
  const parsed = adminProvisionInput.safeParse({ body: { username, fullName, password } });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`Invalid administrator input (${first.path.join('.')}): ${first.message}`);
  }
  validateAdministratorPassword({
    uri,
    dbName,
    nodeEnv,
    localDevelopment,
    allowShortPassphrase,
    password,
  });
  const { username: normalizedUsername, fullName: normalizedName } = parsed.data.body;
  const accountKey = adminAccountKey(normalizedUsername);
  return withAdministratorDatabase({ uri, dbName }, async () => {
    if (await User.exists({ email: accountKey })) {
      throw new Error('An administrator with that username already exists.');
    }

    const passwordHash = await hashPassword(password);
    try {
      const created = await User.create({
        email: accountKey,
        fullName: normalizedName,
        passwordHash,
        role: 'admin',
        ...(localDevelopment ? { adminDevelopmentOnly: true } : {}),
        ...(allowShortPassphrase && !localDevelopment ? { adminAllowsShortPassphrase: true } : {}),
      });
      return { publicId: created.publicId, username: normalizedUsername, role: created.role };
    } catch (error) {
      if (error?.code === 11000 && error.keyPattern?.email === 1) {
        throw new Error('An administrator with that username already exists.', { cause: error });
      }
      throw error;
    }
  });
}

/** Replaces a single administrator's password and revokes existing sessions atomically. */
export async function rotateAdministratorPassword({
  uri,
  dbName,
  username,
  password,
  localDevelopment = false,
  allowShortPassphrase = false,
  nodeEnv = 'production',
}) {
  validateDatabaseTarget({ uri, dbName, nodeEnv });
  const parsed = adminSignInInput.safeParse({ body: { username, password } });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`Invalid administrator input (${first.path.join('.')}): ${first.message}`);
  }
  validateAdministratorPassword({
    uri,
    dbName,
    nodeEnv,
    localDevelopment,
    allowShortPassphrase,
    password,
  });
  const normalizedUsername = parsed.data.body.username;
  return withAdministratorDatabase({ uri, dbName }, async () => {
    const passwordHash = await hashPassword(password);
    const result = await User.findOneAndUpdate(
      {
        email: adminAccountKey(normalizedUsername),
        role: 'admin',
        adminDevelopmentOnly: localDevelopment ? true : mongoose.trusted({ $ne: true }),
      },
      {
        $set: {
          passwordHash,
          adminAllowsShortPassphrase: allowShortPassphrase && !localDevelopment,
        },
        $inc: { authVersion: 1 },
      },
      { returnDocument: 'after', runValidators: true },
    ).select('publicId');
    if (!result)
      throw new Error('No administrator with that username exists in the selected account type.');
    return { publicId: result.publicId, username: normalizedUsername };
  });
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
        username: { type: 'string' },
        name: { type: 'string' },
        'local-development': { type: 'boolean' },
        'rotate-password': { type: 'boolean' },
        'allow-short-passphrase': { type: 'boolean' },
      },
    });
    const config = loadEnv();
    const passphrase = await readHiddenPassphrase(
      values['local-development']
        ? 'Enter local-development administrator password: '
        : 'Enter administrator passphrase: ',
    );
    const confirm = await readHiddenPassphrase('Confirm administrator passphrase: ');
    if (passphrase !== confirm) {
      throw new Error('Passphrases do not match.');
    }
    const rotate = values['rotate-password'];
    const operation = rotate ? rotateAdministratorPassword : provisionAdministrator;
    const account = await operation({
      uri: config.database.uri,
      dbName: values.database,
      username: values.username,
      fullName: values.name,
      password: passphrase,
      localDevelopment: values['local-development'],
      allowShortPassphrase: values['allow-short-passphrase'],
      nodeEnv: config.nodeEnv,
    });
    process.stdout.write(
      `Administrator ${rotate ? 'password rotated' : 'provisioned'}: ${account.username} (publicId=${account.publicId})\n`,
    );
  } catch (error) {
    process.stderr.write(
      `${error?.constructor === Error || error instanceof TypeError ? error.message : 'Administrator provisioning failed'}\n`,
    );
    process.exitCode = 1;
  }
}
