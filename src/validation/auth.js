import { z } from 'zod';

import { adminUsernamePattern } from '../services/auth/adminIdentity.js';
import { isSafePasswordInput } from '../services/auth/password.js';
import { TOKEN_PATTERN } from '../services/auth/secrets.js';

const email = z.string().trim().max(254).toLowerCase().pipe(z.email());
const fullName = z.string().trim().min(1).max(100);
const password = z
  .string()
  .refine(isSafePasswordInput, 'Enter a password of at most 128 characters');
const newPassword = password.refine(
  (value) => [...value].length >= 15,
  'Use at least 15 characters',
);
const idToken = z.string().min(1).max(8192);
const token = z.string().regex(TOKEN_PATTERN, 'Invalid link token');
const mobile = z
  .string()
  .max(24)
  .transform((value) =>
    value.replace(/[\s()-]/g, '').replace(/^(\+91|0091|91(?=\d{10}$)|0(?=\d{10}$))/, ''),
  )
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number'))
  .transform((value) => '+91' + value);

const body = (fields) => z.object({ body: z.strictObject(fields) });

export const googleSignInInput = body({ idToken });
export const googleLinkInput = body({ idToken, password });
export const registerInput = body({ email, fullName, password: newPassword });
export const signInInput = body({
  email,
  password,
  mfaCode: z
    .string()
    .regex(/^\d{6}$/)
    .optional(),
});
const adminUsername = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    adminUsernamePattern,
    'Use 3–32 letters, numbers, dots, underscores or hyphens, starting with a letter or number',
  );
export const adminSignInInput = body({ username: adminUsername, password });
export const adminProvisionInput = body({ username: adminUsername, fullName, password });
export const emailInput = body({ email });
export const resetInput = body({ token, password: newPassword });
export const verifyInput = body({ token, password });
export const profileInput = z.object({
  body: z
    .strictObject({ fullName: fullName.optional(), mobile: mobile.nullable().optional() })
    .refine((value) => Object.keys(value).length > 0, 'Provide at least one profile field'),
});
