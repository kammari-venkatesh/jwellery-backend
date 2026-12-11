import { raw, Router } from 'express';
import { z } from 'zod';

import {
  resolveSessionIdentity,
  requireAuthentication,
  requireRole,
} from '../../middlewares/authentication.js';
import { requireTrustedOrigin } from '../../middlewares/csrf.js';
import { apiRateLimiter } from '../../middlewares/rateLimiter.js';
import { validateRequest } from '../../middlewares/validateRequest.js';
import { requireCatalogueDatabase } from '../../services/catalogue/shared.js';
import { createCustomerCommerce } from '../../services/commerce/customer.js';
import { createOrders, guestDigestFrom } from '../../services/commerce/orders.js';
import { createPayments } from '../../services/commerce/payments.js';
import { sandboxPolicy } from '../../services/commerce/sandbox.js';
import { commerceUnavailable } from '../../services/commerce/storage.js';
import { ApiError } from '../../utils/ApiError.js';
import { forbidden } from '../../utils/authErrors.js';
import { sendSuccess } from '../../utils/response.js';
import { publicIdInput } from '../../validation/catalogue.js';
import {
  address,
  addressPatch,
  adminOrderPaging,
  checkoutInput,
  idempotencyKey,
  lineInput,
  mergeBagInput,
  mergeWishlistInput,
  orderInput,
  orderPaging,
  quantityInput,
  requestInput,
  shipmentInput,
  uuid,
} from '../../validation/commerce.js';

const input = (res) => res.locals.input;
const key = (req) => idempotencyKey.parse(req.get('Idempotency-Key'));
const actor = (req) => ({ customerId: req.auth.userId, auditId: req.auth.user.id });
const guest = (req) => ({
  guestDigest: guestDigestFrom(
    /^Bearer ([A-Za-z0-9_-]+)$/.exec(req.get('Authorization') ?? '')?.[1],
  ),
  auditId: 'guest',
});
const noStore = (_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
};
const result =
  (name, handler, status = 200) =>
  async (req, res) => {
    sendSuccess(req, res, { [name]: await handler(req, input(res)) }, { status });
  };
const listing = (handler) => async (req, res) => {
  const { data, meta } = await handler(req, input(res).query);
  sendSuccess(req, res, data, { meta });
};
const validate = (options) => validateRequest(requestInput(options));

function mountCustomer(router, { authenticate, trusted, ready, customer, orders }) {
  const routes = Router();
  routes.use(
    ['/cart', '/wishlist', '/addresses', '/orders'],
    noStore,
    authenticate,
    requireRole('customer'),
    requireCatalogueDatabase,
    ready,
  );

  routes.get(
    '/cart',
    result('cart', (req) => customer.getBag(req.auth.userId)),
  );
  routes.post(
    '/cart/items',
    trusted,
    validate({ body: lineInput }),
    result('cart', (req, { body }) => customer.addLine(req.auth.userId, body)),
  );
  routes.patch(
    '/cart/items/:variantId',
    trusted,
    validate({ params: { variantId: publicIdInput }, body: quantityInput }),
    result('cart', (req, { params, body }) =>
      customer.setQuantity(req.auth.userId, params.variantId, body.quantity),
    ),
  );
  routes.delete(
    '/cart/items/:variantId',
    trusted,
    validate({ params: { variantId: publicIdInput } }),
    result('cart', (req, { params }) => customer.removeLine(req.auth.userId, params.variantId)),
  );
  routes.delete(
    '/cart',
    trusted,
    validate(),
    result('cart', (req) => customer.removeLine(req.auth.userId)),
  );
  routes.post(
    '/cart/merge',
    trusted,
    validate({ body: mergeBagInput }),
    result('cart', (req, { body }) => customer.mergeBag(req.auth.userId, body.lines, key(req))),
  );

  routes.get(
    '/wishlist',
    result('wishlist', (req) => customer.getWishlist(req.auth.userId)),
  );
  for (const method of ['put', 'delete']) {
    routes[method](
      '/wishlist/items/:productId',
      trusted,
      validate({ params: { productId: publicIdInput } }),
      result('wishlist', (req, { params }) =>
        customer.setSaved(req.auth.userId, params.productId, method === 'put'),
      ),
    );
  }
  routes.post(
    '/wishlist/merge',
    trusted,
    validate({ body: mergeWishlistInput }),
    result('wishlist', (req, { body }) =>
      customer.mergeWishlist(req.auth.userId, body.productIds, key(req)),
    ),
  );

  routes.get('/addresses', async (req, res) =>
    sendSuccess(req, res, await customer.getAddresses(req.auth.userId)),
  );
  routes.post('/addresses', trusted, validate({ body: address }), async (req, res) => {
    sendSuccess(req, res, await customer.writeAddress(req.auth.userId, null, input(res).body), {
      status: 201,
    });
  });
  routes.patch(
    '/addresses/:id',
    trusted,
    validate({ params: { id: uuid }, body: addressPatch }),
    async (req, res) => {
      const { params, body } = input(res);
      sendSuccess(req, res, await customer.writeAddress(req.auth.userId, params.id, body));
    },
  );
  routes.delete('/addresses/:id', trusted, validate({ params: { id: uuid } }), async (req, res) => {
    sendSuccess(req, res, await customer.removeAddress(req.auth.userId, input(res).params.id));
  });

  routes.get(
    '/orders',
    validate({ query: orderPaging }),
    listing((req, query) => orders.list(query, actor(req))),
  );
  routes.get(
    '/orders/:id',
    validate({ params: { id: uuid } }),
    result('order', (req, { params }) => orders.detail(params.id, actor(req))),
  );

  router.use('/me', routes);
}

function mountAdmin(router, { authenticate, adminOrigin, ready, orders, payments }) {
  const routes = Router();
  const trusted = requireTrustedOrigin([adminOrigin]);
  routes.use(
    noStore,
    authenticate,
    requireRole('admin'),
    (req, _res, next) => {
      if (req.get('Origin') && req.get('Origin') !== adminOrigin) throw forbidden();
      next();
    },
    requireCatalogueDatabase,
    ready,
  );
  routes.get(
    '/',
    validate({ query: adminOrderPaging }),
    listing((_req, query) => orders.list(query, null, true)),
  );
  routes.post(
    '/reservations/expire',
    trusted,
    validate(),
    result('reservations', () => orders.expire()),
  );
  routes.get(
    '/:id',
    validate({ params: { id: uuid } }),
    result('order', (req, { params }) => orders.detail(params.id, actor(req), true)),
  );
  routes.post(
    '/:id/reconcile',
    trusted,
    validate({ params: { id: uuid } }),
    result('reconciliation', (req, { params }) => payments.reconcile(params.id, actor(req))),
  );
  routes.post(
    '/:id/fulfilment',
    trusted,
    validate({ params: { id: uuid }, body: shipmentInput }),
    result('order', (req, { params, body }) => orders.fulfil(params.id, body, actor(req))),
  );
  for (const [path, handler] of [
    ['cancellation', orders.cancel],
    ['refund-request', orders.requestRefund],
  ]) {
    routes.post(
      '/:id/' + path,
      trusted,
      validate({ params: { id: uuid } }),
      result('order', (req, { params }) => handler(params.id, actor(req), { admin: true })),
    );
  }
  router.use('/admin/orders', routes);
}

/** Called before express.json so signature verification sees the exact received bytes. */
export function mountPaymentWebhook(router, config, options) {
  router.post(
    '/payments/webhooks/:provider',
    noStore,
    raw({ type: 'application/json', limit: config.jsonBodyLimit, inflate: false }),
    validateRequest(
      z.object({ params: z.strictObject({ provider: z.string().regex(/^[a-z0-9-]{1,40}$/) }) }),
    ),
    options.webhookReady,
    async (req, res) => {
      const outcome = await options.payments.webhook(
        input(res).params.provider,
        req.body,
        req.get('X-Sandbox-Signature'),
      );
      sendSuccess(req, res, { event: outcome });
    },
  );
}

export function buildCommerceRoutes({
  config,
  authService,
  commerceWrites,
  commerceSandbox,
  commerceClock,
}) {
  const router = Router();
  const policy = commerceWrites ? sandboxPolicy(config, commerceSandbox) : null;
  const orders = createOrders({
    policy,
    now: commerceClock,
    mediaOrigins: config.catalogue.mediaOrigins,
  });
  const payments = createPayments({ policy, now: commerceClock });
  const customer = createCustomerCommerce(commerceClock, {
    mediaOrigins: config.catalogue.mediaOrigins,
  });
  const ready = async (_req, _res, next) => {
    if (!(typeof commerceWrites === 'function' ? await commerceWrites() : commerceWrites))
      throw commerceUnavailable();
    next();
  };
  const trusted = requireTrustedOrigin([config.corsOrigins[0]]);
  const resolveIdentity = (req) =>
    resolveSessionIdentity(req, config, authService?.sessions, 'customer');
  const authenticate = (role) =>
    requireAuthentication((req) => {
      if (!authService) throw ApiError.serviceUnavailable('Authentication is unavailable');
      return resolveSessionIdentity(req, config, authService.sessions, role);
    });
  const optionalActor = async (req) => {
    // A caller with an explicit guest capability accesses that guest order independently.
    const capability = guest(req);
    if (capability.guestDigest) return capability;
    const identity = await resolveIdentity(req);
    if (!identity) return capability;
    if (identity.user.role !== 'customer') throw forbidden();
    return { customerId: identity.userId, auditId: identity.user.id };
  };
  mountCustomer(router, {
    authenticate: authenticate('customer'),
    trusted,
    ready,
    customer,
    orders,
  });
  mountAdmin(router, {
    authenticate: authenticate('admin'),
    adminOrigin: config.auth.adminOrigin,
    ready,
    orders,
    payments,
  });

  router.post(
    '/checkout/validate',
    noStore,
    trusted,
    validate({ body: checkoutInput }),
    requireCatalogueDatabase,
    result('validation', (_req, { body }) => orders.validate(body)),
  );
  router.post(
    '/checkout/quote',
    noStore,
    trusted,
    validate({ body: checkoutInput }),
    requireCatalogueDatabase,
    result('quote', async (req, { body }) => orders.quote(body, await optionalActor(req))),
  );

  router.use('/orders', noStore, apiRateLimiter({ ...config.auth.rateLimit, id: 'guest-orders' }));
  router.post(
    '/orders',
    trusted,
    validate({ body: orderInput }),
    requireCatalogueDatabase,
    ready,
    result(
      'order',
      async (req, { body }) => orders.place(body, await optionalActor(req), key(req)),
      201,
    ),
  );
  router.get(
    '/orders/:id',
    validate({ params: { id: uuid } }),
    requireCatalogueDatabase,
    ready,
    result('order', (req, { params }) => orders.detail(params.id, guest(req))),
  );
  router.post(
    '/orders/:id/payment',
    trusted,
    validate({ params: { id: uuid } }),
    requireCatalogueDatabase,
    ready,
    result('payment', async (req, { params }) =>
      payments.initiate(params.id, await optionalActor(req)),
    ),
  );
  for (const [path, handler] of [
    ['cancellation', orders.cancel],
    ['refund-request', orders.requestRefund],
  ]) {
    router.post(
      '/orders/:id/' + path,
      trusted,
      validate({ params: { id: uuid } }),
      requireCatalogueDatabase,
      ready,
      result('order', async (req, { params }) => handler(params.id, await optionalActor(req))),
    );
  }
  return { router, payments, webhookReady: policy ? ready : (_req, _res, next) => next() };
}
