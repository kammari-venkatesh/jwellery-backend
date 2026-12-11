import { createHash, randomBytes } from 'node:crypto';

export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
export const newSecret = () => randomBytes(32).toString('base64url');
export const digestSecret = (value) => createHash('sha256').update(value).digest('hex');
