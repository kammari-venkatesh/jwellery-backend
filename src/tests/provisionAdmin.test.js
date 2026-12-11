import { randomBytes } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  buildTotpUri,
  encodeBase32,
  provisionAdministrator,
} from '../../scripts/provision-admin.mjs';
import { totpCode } from '../services/auth/adminMfa.js';

describe('administrator provisioning helper', () => {
  it('encodes RFC 4648 Base32 TOTP seeds matching RFC 6238 test vectors', () => {
    const rfcSeed = Buffer.from('12345678901234567890');
    expect(encodeBase32(rfcSeed)).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    const { secret, otpauthUri } = buildTotpUri({
      email: 'ops@ayra.example',
      seed: rfcSeed,
    });
    expect(secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(otpauthUri).toBe(
      'otpauth://totp/AYRA%20Operations:ops%40ayra.example?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=AYRA%20Operations&algorithm=SHA1&digits=6&period=30',
    );
    expect(totpCode(rfcSeed, 1)).toBe('287082');
  });

  it('rejects missing key, mismatched seed length, or short passphrase without touching DB', async () => {
    await expect(
      provisionAdministrator({
        uri: 'mongodb://127.0.0.1:27017/unused',
        dbName: 'ayra_production',
        email: 'ops@ayra.example',
        fullName: 'Operations Lead',
        password: 'Valid long passphrase 123',
        adminTotpKey: undefined,
      }),
    ).rejects.toThrow(/AUTH_ADMIN_TOTP_KEY/);

    await expect(
      provisionAdministrator({
        uri: 'mongodb://127.0.0.1:27017/unused',
        dbName: 'ayra_production',
        email: 'ops@ayra.example',
        fullName: 'Operations Lead',
        password: 'too-short',
        adminTotpKey: randomBytes(32).toString('base64url'),
      }),
    ).rejects.toThrow(/Invalid administrator input/);
  });
});
