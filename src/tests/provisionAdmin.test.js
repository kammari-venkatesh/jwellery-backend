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

  it('rejects a weak passphrase and refuses local-development mode outside loopback', async () => {
    const config = {
      uri: 'mongodb+srv://fixture.example.test/ayra_production',
      dbName: 'ayra_production',
      username: 'ops.fixture',
      fullName: 'Operations Lead',
      password: 'too-short',
    };
    await expect(provisionAdministrator(config)).rejects.toThrow(/15–128 characters/);
    await expect(provisionAdministrator({ ...config, localDevelopment: true })).rejects.toThrow(
      /loopback/,
    );
    await expect(
      provisionAdministrator({
        ...config,
        nodeEnv: 'development',
        localDevelopment: true,
      }),
    ).rejects.toThrow(/loopback/);
    await expect(
      provisionAdministrator({
        ...config,
        dbName: 'wrong-database',
      }),
    ).rejects.toThrow(/target must match/);
  });
});
