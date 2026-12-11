import { createHmac, timingSafeEqual } from 'node:crypto';

import mongoose from 'mongoose';

import { requireTestDatabaseUri } from '../../config/testDatabase.js';
import { paymentEventInput } from '../../validation/commerce.js';
import { ApiError } from '../../utils/ApiError.js';

const policies = new WeakMap();
const testNamespace = /^commerce_[a-f0-9]{32}_test$/;

/** Deliberately unavailable from the running server or any environment variable. */
export function createSandboxPolicy({
  uri,
  quoteTtlMs,
  reservationTtlMs,
  shippingPaise,
  taxPaise,
  discountPaise,
  adapter,
}) {
  const target = new URL(requireTestDatabaseUri(uri));
  const database = target.pathname.slice(1);
  const client = mongoose.connection.client?.options;
  const [host] = client?.hosts ?? [];
  if (
    process.env.NODE_ENV !== 'test' ||
    !testNamespace.test(database) ||
    mongoose.connection.name !== database ||
    !client?.directConnection ||
    client.hosts.length !== 1 ||
    host.host !== target.hostname.replace(/^\[|\]$/g, '') ||
    host.port !== Number(target.port || 27017)
  )
    throw new Error('Sandbox commerce needs its own direct loopback test database');
  for (const duration of [quoteTtlMs, reservationTtlMs]) {
    if (!Number.isSafeInteger(duration) || duration < 1 || duration > 86_400_000)
      throw new Error('Explicit sandbox expiry required');
  }
  for (const amount of [shippingPaise, taxPaise, discountPaise]) {
    if (!Number.isSafeInteger(amount) || amount < 0)
      throw new Error('Explicit sandbox amounts required');
  }
  if (!adapters.has(adapter)) throw new Error('Use the isolated sandbox payment adapter');
  const policy = Object.freeze({
    quoteTtlMs,
    reservationTtlMs,
    shippingPaise,
    taxPaise,
    discountPaise,
    adapter,
  });
  policies.set(policy, { client: mongoose.connection.client, database });
  return policy;
}

export function activeSandboxPolicy(value) {
  const binding = policies.get(value);
  return binding &&
    process.env.NODE_ENV === 'test' &&
    mongoose.connection.readyState === 1 &&
    binding.client === mongoose.connection.client &&
    binding.database === mongoose.connection.name
    ? value
    : null;
}

export function sandboxPolicy(config, value) {
  return config.nodeEnv === 'test' ? activeSandboxPolicy(value) : null;
}

const adapters = new WeakSet();

export function createSandboxPaymentAdapter({ signingKey, lookupEvent = async () => null }) {
  if (process.env.NODE_ENV !== 'test' || !Buffer.isBuffer(signingKey) || signingKey.length < 32) {
    throw new Error('Sandbox payment signing requires a test-only secret');
  }
  const key = Buffer.from(signingKey);
  const adapter = Object.freeze({
    provider: 'sandbox',
    async initiate({ id }) {
      return { reference: 'sandbox-' + id };
    },
    async lookup(reference) {
      const event = await lookupEvent(reference);
      return event === null ? null : paymentEventInput.parse(event);
    },
    verifyWebhook(raw, header) {
      if (!Buffer.isBuffer(raw) || typeof header !== 'string' || !/^[a-f0-9]{64}$/.test(header)) {
        throw new ApiError(401, 'INVALID_WEBHOOK', 'Payment event authentication failed');
      }
      const expected = createHmac('sha256', key).update(raw).digest();
      if (!timingSafeEqual(expected, Buffer.from(header, 'hex'))) {
        throw new ApiError(401, 'INVALID_WEBHOOK', 'Payment event authentication failed');
      }
      let data;
      try {
        data = JSON.parse(raw.toString('utf8'));
      } catch {
        throw new ApiError(400, 'INVALID_JSON', 'Payment event is not valid JSON');
      }
      return paymentEventInput.parse(data);
    },
    async requestRefund() {
      return { status: 'unavailable' };
    },
  });
  adapters.add(adapter);
  return adapter;
}
