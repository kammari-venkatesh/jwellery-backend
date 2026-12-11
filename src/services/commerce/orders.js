import { randomUUID } from 'node:crypto';

import mongoose from 'mongoose';

import { CheckoutQuote } from '../../models/CheckoutQuote.js';
import { CommerceOrder } from '../../models/CommerceOrder.js';
import { ApiError } from '../../utils/ApiError.js';
import { digestSecret, newSecret, TOKEN_PATTERN } from '../auth/secrets.js';
import { validateCartLines } from '../catalogue/cartValidation.js';
import { pagedRows } from '../catalogue/shared.js';
import { catalogueControlCollection } from '../catalogue/writeStorage.js';
import { commerceLineDetails } from './lineDetails.js';
import { reserveInventory, settleReservation } from './reservations.js';
import { activeSandboxPolicy } from './sandbox.js';
import { commerceConflict, commerceTransaction, commerceUnavailable } from './storage.js';

export function requireSandbox(policy) {
  const active = activeSandboxPolicy(policy);
  if (!active) throw commerceUnavailable('Commercial order and payment policies are unavailable');
  return active;
}

export function orderScope(actor) {
  if (actor?.customerId) return { customerId: actor.customerId };
  if (actor?.guestDigest) return { guestDigest: actor.guestDigest };
  throw ApiError.notFound('Order or quote not found');
}

const scopeKey = (actor) =>
  actor.customerId ? 'customer:' + actor.customerId : 'guest:' + actor.guestDigest;
export const guestDigestFrom = (secret) =>
  TOKEN_PATTERN.test(secret ?? '') ? digestSecret(secret) : undefined;
const newId = () => randomUUID();

export function eventAudit(order, event, actor, at) {
  order.audit = [...order.audit.slice(-31), { event, actor, at }];
}

export function commerceTotals(subtotal, policy) {
  const payable =
    BigInt(subtotal) +
    BigInt(policy.shippingPaise) +
    BigInt(policy.taxPaise) -
    BigInt(policy.discountPaise);
  if (
    policy.discountPaise > subtotal ||
    payable < 0n ||
    payable > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw commerceConflict('Quote totals exceed the valid range');
  }
  return {
    merchandiseSubtotalPaise: subtotal,
    shippingPaise: policy.shippingPaise,
    taxPaise: policy.taxPaise,
    discountPaise: policy.discountPaise,
    payablePaise: Number(payable),
    currency: 'INR',
  };
}

function lineFingerprint(lines, totals) {
  return digestSecret(
    JSON.stringify({
      lines: lines.map(({ productId, variantId, quantity, unitPricePaise }) => [
        productId,
        variantId,
        quantity,
        unitPricePaise,
      ]),
      charges: [totals.shippingPaise, totals.taxPaise, totals.discountPaise, totals.payablePaise],
    }),
  );
}

function withoutRef(line) {
  const row = line.toObject?.() ?? line;
  const { variantRef: _inventoryReference, ...dto } = row;
  return dto;
}

function moneyDto(money) {
  return {
    merchandiseSubtotalPaise: money.merchandiseSubtotalPaise,
    shippingPaise: money.shippingPaise,
    taxPaise: money.taxPaise,
    discountPaise: money.discountPaise,
    payablePaise: money.payablePaise,
    currency: money.currency,
  };
}

const summary = (order) => ({
  id: order.publicId,
  placedAt: order.placedAt,
  orderState: order.orderState,
  paymentState: order.paymentState,
  fulfilmentState: order.fulfilmentState,
  refundState: order.refundState,
  totals: moneyDto(order.totals),
  sandbox: order.sandbox,
});

export function orderDetail(order, { guest = false, admin = false } = {}) {
  const data = {
    ...summary(order),
    lines: order.lines.map(withoutRef),
    shipment: order.shipment ?? null,
  };
  if (!guest) {
    data.contact = order.contact;
    data.deliveryAddress = order.deliveryAddress;
  }
  if (admin) {
    data.reservation = order.reservation;
    data.paymentProvider = order.paymentProvider ?? null;
    data.paymentReference = order.paymentReference ?? null;
    data.reconciliationRequired = order.reconciliationRequired;
    data.reconciliationReason = order.reconciliationReason ?? null;
    data.audit = order.audit;
  }
  return data;
}

export async function findOrder(id, actor, { admin = false, session } = {}) {
  const order = await CommerceOrder.findOne({
    publicId: id,
    ...(admin ? {} : orderScope(actor)),
  }).session(session ?? null);
  if (!order) throw ApiError.notFound('Order not found');
  return order;
}

const listFields = {
  _id: 0,
  publicId: 1,
  placedAt: 1,
  orderState: 1,
  paymentState: 1,
  fulfilmentState: 1,
  refundState: 1,
  totals: 1,
  sandbox: 1,
  'reservation.state': 1,
  reconciliationRequired: 1,
};

export function createOrders({ now = Date.now, policy, mediaOrigins = [] } = {}) {
  async function checkout(input) {
    return validateCartLines(input.lines, {
      includeSnapshots: true,
      displayAccess: 'public',
      mediaOrigins,
    });
  }

  function incompleteQuote(validation) {
    const { snapshots: _snapshots, ...result } = validation;
    return {
      ...result,
      lines: commerceLineDetails(result.lines),
      version: 1,
      status: validation.valid ? 'incomplete' : 'invalid',
      quoteId: null,
      expiresAt: null,
      totals: {
        merchandiseSubtotalPaise: validation.merchandiseSubtotalPaise,
        shippingPaise: null,
        taxPaise: null,
        discountPaise: null,
        payablePaise: null,
        currency: 'INR',
      },
      blockers: validation.valid
        ? ['SHIPPING_POLICY_PENDING', 'TAX_POLICY_PENDING', 'PAYMENT_PROVIDER_UNAVAILABLE']
        : ['CART_INVALID'],
    };
  }

  function ensureOption(input) {
    if (input.deliveryOptionId && input.deliveryOptionId !== 'sandbox-delivery') {
      throw commerceConflict('The delivery option is unavailable');
    }
  }

  return {
    async validate(input) {
      const validation = await validateCartLines(input.lines, {
        displayAccess: 'public',
        mediaOrigins,
      });
      return { ...validation, lines: commerceLineDetails(validation.lines) };
    },

    async quote(input, actor) {
      const validation = await checkout(input);
      const rules = activeSandboxPolicy(policy);
      if (!rules || !validation.valid) return incompleteQuote(validation);
      ensureOption(input);
      const at = now();
      const guestToken = actor?.customerId ? undefined : newSecret();
      const scope = actor?.customerId
        ? orderScope(actor)
        : { guestDigest: digestSecret(guestToken) };
      const totals = commerceTotals(validation.merchandiseSubtotalPaise, rules);
      const expiresAt = new Date(at + rules.quoteTtlMs);
      const quote = await CheckoutQuote.create({
        publicId: newId(),
        ...scope,
        lines: validation.snapshots,
        contact: input.contact,
        deliveryAddress: input.deliveryAddress,
        totals,
        fingerprint: lineFingerprint(validation.snapshots, totals),
        expiresAt,
        sandbox: true,
      });
      return {
        version: 1,
        status: 'payable',
        quoteId: quote.publicId,
        expiresAt,
        totals,
        guestToken,
        lines: commerceLineDetails(validation.lines),
        currency: 'INR',
        valid: true,
        blockers: [],
        sandbox: true,
      };
    },

    async place({ quoteId }, actor, requestKey) {
      const rules = requireSandbox(policy);
      const owner = orderScope(actor);
      const ownerKey = scopeKey(actor);
      return commerceTransaction(async (session) => {
        const existing = await CommerceOrder.findOne({ ownerKey, requestKey }).session(session);
        if (existing) {
          if (existing.quoteId !== quoteId)
            throw commerceConflict('Idempotency key already belongs to a different order request');
          return { id: existing.publicId, placedAt: existing.placedAt, sandbox: true };
        }

        // Take the Phase 16 metadata write lock before recalculating the price and stock.
        const lock = await mongoose.connection.db
          .collection(catalogueControlCollection)
          .updateOne({ _id: 'catalogue' }, { $inc: { revision: 1 } }, { session });
        if (lock.matchedCount !== 1)
          throw commerceUnavailable('Catalogue write storage is unavailable');
        const quote = await CheckoutQuote.findOne({
          publicId: quoteId,
          ...owner,
          sandbox: true,
        }).session(session);
        if (!quote) throw ApiError.notFound('Quote not found');
        if (quote.consumedAt || quote.expiresAt.getTime() <= now())
          throw commerceConflict('Quote is expired or has already been used');

        const lines = quote.lines.map(({ productId, variantId, quantity }) => ({
          productId,
          variantId,
          quantity,
        }));
        const current = await validateCartLines(lines, {
          session,
          includeSnapshots: true,
          mediaOrigins,
        });
        const totals = commerceTotals(current.merchandiseSubtotalPaise, rules);
        if (!current.valid || lineFingerprint(current.snapshots, totals) !== quote.fingerprint) {
          throw commerceConflict('The quote changed. Request a new quote');
        }
        const at = new Date(now());
        if (at >= quote.expiresAt) throw commerceConflict('Quote expired during order validation');
        await reserveInventory(current.snapshots, at, session);
        if (now() >= quote.expiresAt.getTime())
          throw commerceConflict('Quote expired during inventory reservation');
        const order = new CommerceOrder({
          ...owner,
          publicId: newId(),
          quoteId,
          ownerKey,
          requestKey,
          sandbox: true,
          placedAt: at,
          lines: current.snapshots,
          contact: quote.contact.toObject(),
          deliveryAddress: quote.deliveryAddress.toObject(),
          totals,
          reservation: {
            id: newId(),
            expiresAt: new Date(at.getTime() + rules.reservationTtlMs),
            changedAt: at,
          },
        });
        eventAudit(order, 'placed', actor.customerId ? 'customer' : 'guest', at);
        await order.save({ session });
        quote.consumedAt = at;
        await quote.save({ session });
        return { id: order.publicId, placedAt: order.placedAt, sandbox: true };
      });
    },

    async list(query, actor, admin = false) {
      const match = admin ? {} : orderScope(actor);
      if (admin) {
        for (const field of [
          'orderState',
          'paymentState',
          'fulfilmentState',
          'reconciliationRequired',
        ]) {
          if (query[field] !== undefined) match[field] = query[field];
        }
        if (query.reservationState) match['reservation.state'] = query.reservationState;
        if (query.id) match.publicId = query.id;
      }
      const { rows, meta } = await pagedRows(
        CommerceOrder,
        [{ $match: match }, { $project: listFields }],
        { placedAt: -1, publicId: 1 },
        query,
      );
      return {
        meta,
        data: {
          items: rows.map((order) => ({
            ...summary(order),
            ...(admin
              ? {
                  reconciliationRequired: order.reconciliationRequired,
                  reservationState: order.reservation.state,
                }
              : {}),
          })),
        },
      };
    },

    async detail(id, actor, admin = false) {
      return orderDetail(await findOrder(id, actor, { admin }), {
        admin,
        guest: !admin && !actor.customerId,
      });
    },

    async expire() {
      requireSandbox(policy);
      const stale = await CommerceOrder.find({
        'reservation.state': 'held',
        'reservation.expiresAt': mongoose.trusted({ $lte: new Date(now()) }),
      })
        .select('publicId')
        .sort({ 'reservation.expiresAt': 1, publicId: 1 })
        .limit(50)
        .lean();
      let expired = 0;
      const failed = [];
      for (const { publicId } of stale) {
        try {
          const released = await commerceTransaction(async (session) => {
            const order = await findOrder(publicId, null, { admin: true, session });
            const at = new Date(now());
            if (order.reservation.state !== 'held' || order.reservation.expiresAt > at)
              return false;
            await settleReservation(order, 'release', at, session);
            if (order.orderState === 'awaiting_payment') order.orderState = 'expired';
            eventAudit(order, 'reservation-expired', 'expiry-worker', at);
            await order.save({ session });
            return true;
          });
          if (released) expired += 1;
        } catch {
          failed.push(publicId);
        }
      }
      return { examined: stale.length, expired, failed };
    },

    async cancel(id, actor, { admin = false } = {}) {
      requireSandbox(policy);
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin, session });
        if (order.orderState !== 'cancelled') {
          if (
            !['awaiting_payment', 'expired'].includes(order.orderState) ||
            !['pending', 'failed'].includes(order.paymentState) ||
            order.fulfilmentState !== 'unfulfilled' ||
            order.reconciliationRequired
          )
            throw commerceConflict('Order cannot be cancelled in its current state');
          const at = new Date(now());
          await settleReservation(order, 'release', at, session);
          order.orderState = 'cancelled';
          eventAudit(order, 'cancelled', actor.auditId, at);
          await order.save({ session });
        }
        return orderDetail(order, { guest: !admin && !actor.customerId, admin });
      });
    },

    async requestRefund(id, actor, { admin = false } = {}) {
      requireSandbox(policy);
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin, session });
        if (order.refundState !== 'requested') {
          if (
            order.orderState !== 'confirmed' ||
            order.paymentState !== 'paid' ||
            order.fulfilmentState !== 'unfulfilled' ||
            order.reservation.state !== 'committed' ||
            order.reconciliationRequired
          )
            throw commerceConflict('Order is not eligible for a sandbox refund request');
          order.refundState = 'requested';
          eventAudit(order, 'refund-requested', actor.auditId, new Date(now()));
          await order.save({ session });
        }
        return orderDetail(order, { guest: !admin && !actor.customerId, admin });
      });
    },

    async fulfil(id, input, actor) {
      requireSandbox(policy);
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, actor, { admin: true, session });
        if (
          order.orderState !== 'confirmed' ||
          order.paymentState !== 'paid' ||
          order.reservation.state !== 'committed' ||
          order.refundState !== 'none' ||
          order.reconciliationRequired
        ) {
          throw commerceConflict('Order cannot be fulfilled');
        }
        const next = { prepare: 'processing', ship: 'shipped', deliver: 'delivered' }[input.action];
        const prior = { prepare: 'unfulfilled', ship: 'processing', deliver: 'shipped' }[
          input.action
        ];
        if (order.fulfilmentState === next) {
          if (
            input.action === 'ship' &&
            (order.shipment.carrierReference !== input.carrierReference ||
              order.shipment.trackingReference !== input.trackingReference)
          ) {
            throw commerceConflict('Shipment references are already fixed');
          }
          return orderDetail(order, { admin: true });
        }
        if (order.fulfilmentState !== prior)
          throw commerceConflict('Invalid fulfilment transition');
        const at = new Date(now());
        if (input.action === 'prepare') order.shipment = { preparedAt: at };
        if (input.action === 'ship')
          order.shipment.set({
            carrierReference: input.carrierReference,
            trackingReference: input.trackingReference,
            shippedAt: at,
          });
        if (input.action === 'deliver') order.shipment.deliveredAt = at;
        order.fulfilmentState = next;
        eventAudit(order, 'fulfilment-' + next, actor.auditId, at);
        await order.save({ session });
        return orderDetail(order, { admin: true });
      });
    },
  };
}
