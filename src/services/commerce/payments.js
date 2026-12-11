import { CommerceOrder } from '../../models/CommerceOrder.js';
import { PaymentEvent } from '../../models/PaymentEvent.js';
import { ApiError } from '../../utils/ApiError.js';
import { digestSecret } from '../auth/secrets.js';
import { eventAudit, findOrder, requireSandbox } from './orders.js';
import { settleReservation } from './reservations.js';
import { commerceConflict, commerceTransaction } from './storage.js';

function canInitiate(order, now) {
  if (
    order.orderState !== 'awaiting_payment' ||
    !['pending', 'failed'].includes(order.paymentState) ||
    order.reservation.state !== 'held' ||
    order.reservation.expiresAt.getTime() <= now ||
    order.reconciliationRequired
  ) {
    throw commerceConflict('Payment cannot be initiated for this order');
  }
}

function reconcileFlag(order, reason, at, actor) {
  if (order.paymentState !== 'paid') order.paymentState = 'reconciliation_required';
  if (!order.reconciliationRequired || order.reconciliationReason !== reason) {
    eventAudit(order, reason, actor, at);
  }
  order.reconciliationRequired = true;
  order.reconciliationReason = reason;
}

async function applyProviderEvent(order, event, at, session, actor) {
  if (event.type === 'failed') {
    if (order.orderState === 'awaiting_payment' && order.paymentState === 'pending') {
      order.paymentState = 'failed';
      eventAudit(order, 'payment-failed', actor, at);
      await order.save({ session });
      return 'applied';
    }
    return 'ignored';
  }
  if (event.type !== 'paid') return 'ignored';

  if (event.amountPaise !== order.totals.payablePaise || event.currency !== order.totals.currency) {
    reconcileFlag(order, 'payment-amount-or-currency-mismatch', at, actor);
    await order.save({ session });
    return 'reconciliation';
  }
  if (order.paymentState === 'paid') return 'ignored';
  if (
    order.orderState !== 'awaiting_payment' ||
    order.reservation.state !== 'held' ||
    order.reservation.expiresAt <= at
  ) {
    if (order.orderState === 'awaiting_payment') {
      await settleReservation(order, 'release', at, session);
      order.orderState = 'expired';
    }
    reconcileFlag(order, 'payment-after-reservation', at, actor);
    await order.save({ session });
    return 'reconciliation';
  }
  if (order.reconciliationRequired) return 'reconciliation';

  await settleReservation(order, 'commit', at, session);
  order.orderState = 'confirmed';
  order.paymentState = 'paid';
  eventAudit(order, 'payment-confirmed', actor, at);
  await order.save({ session });
  return 'applied';
}

export function createPayments({ policy, now = Date.now } = {}) {
  async function recordEvent(adapter, event, operator) {
    const provider = adapter.provider;
    const fingerprint = digestSecret(JSON.stringify(event));
    return commerceTransaction(async (session) => {
      const receipt = await PaymentEvent.findOne({ provider, eventId: event.eventId }).session(
        session,
      );
      if (receipt && receipt.fingerprint !== fingerprint) {
        throw commerceConflict('Payment event identifier already has a different payload');
      }
      if (receipt && receipt.outcome !== 'unmatched')
        return { outcome: receipt.outcome, duplicate: true };

      const order = await CommerceOrder.findOne({
        paymentProvider: provider,
        paymentReference: event.reference,
        sandbox: true,
      }).session(session);
      if (receipt && !order) return { outcome: receipt.outcome, duplicate: true };
      const actor = operator ? 'admin:' + operator : 'provider:' + provider;
      const outcome = order
        ? await applyProviderEvent(order, event, new Date(now()), session, actor)
        : 'unmatched';
      const row =
        receipt ??
        new PaymentEvent({
          provider,
          eventId: event.eventId,
          fingerprint,
          reference: event.reference,
          type: event.type,
        });
      row.outcome = outcome;
      await row.save({ session });
      return { outcome, duplicate: false };
    });
  }

  return {
    async initiate(id, owner) {
      const { adapter } = requireSandbox(policy);
      const initial = await findOrder(id, owner);
      canInitiate(initial, now());
      if (initial.paymentReference)
        return {
          provider: initial.paymentProvider,
          reference: initial.paymentReference,
          sandbox: true,
        };
      // Adapter initiation must use the public order ID as its provider idempotency key.
      // It is never placed inside the MongoDB transaction retry callback.
      const created = await adapter.initiate({
        id,
        amountPaise: initial.totals.payablePaise,
        currency: initial.totals.currency,
      });
      return commerceTransaction(async (session) => {
        const order = await findOrder(id, owner, { session });
        canInitiate(order, now());
        if (!order.paymentReference) {
          order.paymentProvider = adapter.provider;
          order.paymentReference = created.reference;
          eventAudit(order, 'payment-initiated', owner.auditId, new Date(now()));
          await order.save({ session });
        }
        return {
          provider: order.paymentProvider,
          reference: order.paymentReference,
          sandbox: true,
        };
      });
    },

    async webhook(provider, raw, signature) {
      const { adapter } = requireSandbox(policy);
      if (provider !== adapter.provider) throw ApiError.notFound('Payment adapter not found');
      return recordEvent(adapter, adapter.verifyWebhook(raw, signature));
    },

    async reconcile(id, admin) {
      const { adapter } = requireSandbox(policy);
      const order = await findOrder(id, admin, { admin: true });
      if (order.paymentProvider !== adapter.provider || !order.paymentReference) {
        throw commerceConflict('Order has no matching payment reference');
      }
      const event = await adapter.lookup(order.paymentReference);
      if (!event) return { outcome: 'unavailable', duplicate: false };
      if (event.reference !== order.paymentReference)
        throw commerceConflict('Provider lookup returned a different payment reference');
      return recordEvent(adapter, event, admin.auditId);
    },
  };
}
