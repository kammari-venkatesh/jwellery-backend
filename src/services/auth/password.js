import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

import { ApiError } from '../../utils/ApiError.js';

const derive = promisify(scrypt);
const work = { N: 2 ** 16, r: 8, p: 2, maxmem: 80 * 1024 ** 2 };
const algorithm = 'scrypt-v1';
const saltSize = 16;
const keySize = 64;
const dummySalt = randomBytes(saltSize);
const dummyKey = Buffer.alloc(keySize);
let activeDerivations = 0;

export function isSafePasswordInput(value) {
  return (
    typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= 256 &&
    value.isWellFormed() &&
    [...value].length <= 128
  );
}

async function deriveKey(password, salt) {
  if (!isSafePasswordInput(password)) throw new TypeError('Invalid password input');
  if (activeDerivations >= 2)
    throw ApiError.serviceUnavailable('Authentication is busy. Try again.');
  activeDerivations += 1;
  try {
    return await derive(password, salt, keySize, work);
  } finally {
    activeDerivations -= 1;
  }
}

export async function hashPassword(password) {
  const salt = randomBytes(saltSize);
  const key = await deriveKey(password, salt);
  return [algorithm, salt.toString('hex'), key.toString('hex')].join('$');
}

export async function verifyPassword(password, storedHash) {
  const match = /^scrypt-v1\$([a-f0-9]{32})\$([a-f0-9]{128})$/.exec(storedHash ?? '');
  const salt = match ? Buffer.from(match[1], 'hex') : dummySalt;
  const expected = match ? Buffer.from(match[2], 'hex') : dummyKey;
  const actual = await deriveKey(password, salt);
  return timingSafeEqual(actual, expected) && Boolean(match);
}
