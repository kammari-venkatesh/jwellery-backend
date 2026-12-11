import { createHmac, randomBytes, randomUUID } from 'node:crypto';

import request from 'supertest';
import { describe, expect, it } from 'vitest';

import {
  guestDigestFrom,
  commerceTotals,
  orderScope,
  requireSandbox,
} from '../services/commerce/orders.js';
import {
  createSandboxPaymentAdapter,
  createSandboxPolicy,
  sandboxPolicy,
} from '../services/commerce/sandbox.js';
import { addressPatch, checkoutInput, lineInput } from '../validation/commerce.js';
import { buildTestApp } from './helpers.js';

const address = {
  line1: 'Test Lane',
  line2: '',
  city: 'Pune',
  state: 'Maharashtra',
  pinCode: '411001',
  country: 'IN',
};
const checkout = {
  contact: {
    fullName: 'Fixture Customer',
    email: ' FIXTURE@EXAMPLE.TEST ',
    mobile: '098765 43210',
  },
  deliveryAddress: address,
  lines: [{ productId: 'p', variantId: 'v', quantity: 1 }],
};

describe('Phase 17 validation and boundaries', () => {
  it('normalizes Indian contact data and preserves an omitted address line in a PATCH', () => {
    const parsed = checkoutInput.parse(checkout);
    expect(parsed.contact).toEqual({
      fullName: 'Fixture Customer',
      email: 'fixture@example.test',
      mobile: '+919876543210',
    });
    expect(parsed.deliveryAddress.line2).toBeNull();
    expect(addressPatch.parse({ city: 'Mumbai' })).toEqual({ city: 'Mumbai' });
    expect(addressPatch.parse({ line2: null })).toEqual({ line2: null });
  });

  it.each([{ country: 'US' }, { pinCode: '011001' }, { pinCode: 411001 }, { state: 'Invalid' }])(
    'rejects invalid checkout delivery geography %j',
    (fields) => {
      expect(
        checkoutInput.safeParse({ ...checkout, deliveryAddress: { ...address, ...fields } })
          .success,
      ).toBe(false);
    },
  );

  it.each([0, -1, 1.5, 11, '2'])('rejects invalid line quantity %j', (quantity) => {
    expect(lineInput.safeParse({ productId: 'p', variantId: 'v', quantity }).success).toBe(false);
  });

  it('rejects client-supplied prices and duplicate checkout variants', () => {
    expect(
      checkoutInput.safeParse({ ...checkout, lines: [{ ...checkout.lines[0], unitPricePaise: 1 }] })
        .success,
    ).toBe(false);
    expect(
      checkoutInput.safeParse({ ...checkout, lines: [...checkout.lines, ...checkout.lines] })
        .success,
    ).toBe(false);
  });

  it('calculates only an explicit integer quote and rejects invalid discounts and overflow', () => {
    expect(commerceTotals(100, { shippingPaise: 20, taxPaise: 3, discountPaise: 5 })).toMatchObject(
      { payablePaise: 118, currency: 'INR' },
    );
    expect(() =>
      commerceTotals(10, { shippingPaise: 100, taxPaise: 0, discountPaise: 11 }),
    ).toThrow();
    expect(() =>
      commerceTotals(Number.MAX_SAFE_INTEGER, { shippingPaise: 1, taxPaise: 0, discountPaise: 0 }),
    ).toThrow();
  });

  it('requires a capability or authenticated owner and derives only a digest', () => {
    const bearer = randomBytes(32).toString('base64url');
    const digest = guestDigestFrom(bearer);
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(digest).not.toBe(bearer);
    expect(guestDigestFrom('public-order-id')).toBeUndefined();
    expect(() => orderScope({})).toThrow(expect.objectContaining({ status: 404 }));
  });

  it('requires an actual isolated database for the sandbox and rejects forged policies', () => {
    expect(sandboxPolicy({ nodeEnv: 'production' }, {})).toBeNull();
    expect(sandboxPolicy({ nodeEnv: 'test' }, {})).toBeNull();
    expect(() => requireSandbox({})).toThrow(expect.objectContaining({ status: 503 }));
    expect(() =>
      createSandboxPolicy({
        uri: 'mongodb://127.0.0.1:1/commerce_' + '0'.repeat(32) + '_test',
      }),
    ).toThrow(/direct loopback test database/);
  });

  it('verifies webhook bytes before accepting a provider payload', async () => {
    const signingKey = randomBytes(32);
    const adapter = createSandboxPaymentAdapter({ signingKey });
    const raw = Buffer.from(
      '{"eventId":"fixture-1","type":"paid","reference":"sandbox-fake","amountPaise":100,"currency":"INR"}',
    );
    const signature = createHmac('sha256', signingKey).update(raw).digest('hex');
    expect(adapter.verifyWebhook(raw, signature)).toMatchObject({ amountPaise: 100, type: 'paid' });
    expect(() => adapter.verifyWebhook(Buffer.concat([raw, Buffer.from(' ')]), signature)).toThrow(
      expect.objectContaining({ status: 401 }),
    );
    expect(await adapter.requestRefund()).toEqual({ status: 'unavailable' });
  });

  it('keeps existing probes available and fails closed for a sandbox webhook', async () => {
    const app = buildTestApp();
    await request(app).get('/api/v1/health').expect(200);
    await request(app).post('/api/v1/payments/webhooks/sandbox').send({}).expect(503);
    await request(app)
      .post('/api/v1/orders')
      .set('Origin', 'http://localhost:5173')
      .set('Idempotency-Key', 'test-order-key-1')
      .send({ quoteId: randomUUID() })
      .expect(503);
  });
});
