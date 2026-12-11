import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/** Deterministic synthetic catalogue shared by the Phase 20A and 20A.1 benchmarks. */
export const moduleAt = (backend, file) => import(pathToFileURL(resolve(backend, 'src', file)));

export const clock = new Date('2025-02-01T00:00:00Z');
export const contact = {
  fullName: 'Synthetic Buyer',
  email: 'buyer@example.test',
  mobile: '9876543210',
};
export const deliveryAddress = {
  line1: 'Fixture Road',
  city: 'Pune',
  state: 'Maharashtra',
  pinCode: '411001',
  country: 'IN',
};
export const id = (i) => 'fixture-' + String(i).padStart(5, '0');
export const line = { productId: id(1), variantId: id(1) + '-0', quantity: 1 };

export async function seed(backend, mongoose, size, verify) {
  const ObjectId = mongoose.Types.ObjectId;
  const { catalogueModels, catalogueControlCollection } = await moduleAt(
    backend,
    'services/catalogue/writeStorage.js',
  );
  const { commerceModels } = await moduleAt(backend, 'services/commerce/storage.js');
  const { AuthSession } = await moduleAt(backend, 'models/AuthSession.js');
  const { User } = await moduleAt(backend, 'models/User.js');
  for (const model of [User, AuthSession, ...catalogueModels, ...commerceModels])
    await model.createIndexes();
  await mongoose.connection.db
    .collection(catalogueControlCollection)
    .insertOne({ _id: 'catalogue', revision: 0 });
  const db = mongoose.connection.db;
  const roots = Array.from({ length: 12 }, (_, j) => ({
    _id: new ObjectId(),
    slug: 'category-' + j,
    name: 'Category ' + j,
    status: 'active',
    parentId: null,
  }));
  const children = roots.map((root, j) => ({
    _id: new ObjectId(),
    slug: 'edit',
    name: 'Edit ' + j,
    status: 'active',
    parentId: root._id,
  }));
  const collections = Array.from({ length: 9 }, (_, j) => ({
    _id: new ObjectId(),
    slug: 'collection-' + j,
    name: 'Collection ' + j,
    status: 'active',
  }));
  await db.collection('categories').insertMany([...roots, ...children]);
  await db.collection('collections').insertMany(collections);
  for (let start = 0; start < size; start += 500) {
    const products = [],
      variants = [],
      inventory = [];
    for (let i = start; i < Math.min(start + 500, size); i++) {
      const product = {
        _id: new ObjectId(),
        publicId: id(i),
        slug: id(i),
        name: 'Pearl fixture ' + i,
        status: i % 13 === 0 ? 'draft' : i % 17 === 0 ? 'archived' : 'active',
        demonstration: i % 31 === 0,
        featured: i % 4 === 0,
        newArrival: i % 3 === 0,
        categoryId: roots[i % roots.length]._id,
        ...(i % 2 ? { subcategoryId: children[i % roots.length]._id } : {}),
        ...(i % 5 ? {} : { bestsellerRank: 1 + (i % 7) }),
        collectionIds: [
          collections[i % collections.length]._id,
          collections[(i + 1) % collections.length]._id,
        ],
        baseMaterial: i % 2 ? 'Brass' : 'Silver',
        createdAt: new Date(clock.valueOf() + i),
        occasions: [i % 2 ? 'evening' : 'everyday'],
        gifting: ['gifts'],
        images: [],
        discovery: {
          title: 'pearl fixture ' + i,
          description: 'handmade synthetic sample',
          stones: [i % 2 ? 'glass' : 'pearl'],
          material: i % 2 ? 'brass' : 'silver',
          tags: ['handmade'],
          finish: 'polished',
        },
      };
      products.push(product);
      for (let v = 0; v < 3; v++) {
        const variant = {
          _id: new ObjectId(),
          productId: product._id,
          publicId: id(i) + '-' + v,
          status: v === 2 && i % 3 === 0 ? 'archived' : 'active',
          optionKey: String(v),
          saleEnabled: v < 2,
          options: { size: String(v) },
          finishKey: ['matte', 'polished', ''][v],
          pricePaise: 1000 + (i % 40) * 100 + v * 500,
          currency: 'INR',
        };
        variants.push(variant);
        inventory.push({
          variantId: variant._id,
          availableStock: (i + v) % 4 ? 1000 : 0,
          reservedStock: 0,
        });
      }
    }
    await db.collection('products').insertMany(products);
    await db.collection('productvariants').insertMany(variants);
    await db.collection('inventories').insertMany(inventory);
  }
  const { createAuthService } = await moduleAt(backend, 'services/auth/authService.js');
  const { adminAccountKey } = await moduleAt(backend, 'services/auth/adminIdentity.js');
  const authService = createAuthService();
  const cookies = {};
  for (const role of ['admin', 'customer']) {
    const user = await User.create({
      role,
      email: role === 'admin' ? adminAccountKey(role) : role + '@example.test',
      fullName: 'Synthetic ' + role,
      emailVerifiedAt: clock,
      passwordHash: 'test-only-no-login',
    });
    cookies[role] =
      (role === 'admin' ? 'ayra_admin_session=' : 'ayra_session=') +
      (await authService.sessions.issue(user)).secret;
    if (role !== 'customer') continue;
    await db.collection('customercommerces').insertOne({
      customerId: user._id,
      revision: 1,
      lines: [line],
      wishlist: [{ productId: line.productId, addedAt: clock }],
      addresses: [],
    });
    const orders = Array.from({ length: Math.min(200, size) }, (_, i) => ({
      publicId: 'synthetic-order-' + i,
      quoteId: 'bench-quote-' + i,
      customerId: user._id,
      ownerKey: 'synthetic-customer',
      requestKey: 'benchmark-order-' + i,
      placedAt: clock,
      sandbox: true,
      orderState: 'cancelled',
      paymentState: 'failed',
      fulfilmentState: 'unfulfilled',
      refundState: 'none',
      contact,
      deliveryAddress,
      lines: [],
      reservation: { state: 'released' },
      totals: {
        merchandiseSubtotalPaise: 0,
        discountPaise: 0,
        shippingPaise: 0,
        taxPaise: 0,
        payablePaise: 0,
        currency: 'INR',
      },
    }));
    await db.collection('commerceorders').insertMany(orders);
  }
  assert.equal(await verify(), true);
  return { authService, cookies };
}
