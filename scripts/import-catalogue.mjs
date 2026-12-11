import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import mongoose from 'mongoose';

import { loadEnv } from '../src/config/env.js';
import { Category } from '../src/models/Category.js';
import { Collection } from '../src/models/Collection.js';
import { Inventory } from '../src/models/Inventory.js';
import { Product } from '../src/models/Product.js';
import { ProductVariant } from '../src/models/ProductVariant.js';
import { MAX_VARIANTS } from '../src/services/catalogue/shared.js';
import {
  catalogueControlCollection,
  catalogueTransaction,
  checkCatalogueWriteStorage,
} from '../src/services/catalogue/writeStorage.js';
import { parseMediaUrl } from '../src/utils/mediaUrl.js';
import { productCreate, taxonomyCreate, variantCreate } from '../src/validation/catalogue.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_SEED_PATH = resolve(__dirname, '../seeds/ayra-catalogue-proposal.json');
const DEFAULT_MEDIA_ORIGIN = 'https://jwellery-frontend-azure.vercel.app';
const DEFAULT_MEDIA_PREFIX = '/media/catalogue';
const PUBLIC_MEDIA_ROOT = resolve(__dirname, '../../frontend/client/public/media/catalogue');

const FORBIDDEN_CLAIMS = [
  { label: 'karat/gold purity', regex: /\b(?:14k|18k|22k|24k|karat|carat)\b/i },
  { label: 'carat weight', regex: /\b\d+(?:\.\d+)?\s*ct\b/i },
  { label: 'real diamond claim', regex: /\bdiamonds?\b/i },
  { label: 'platinum claim', regex: /\bplatinum\b/i },
  { label: 'sterling silver claim', regex: /\bsterling(?:\s+silver)?\b/i },
  { label: 'vermeil claim', regex: /\bvermeil\b/i },
  { label: 'natural pearl claim', regex: /\b(?:freshwater|akoya|natural)\s+pearls?\b/i },
  {
    label: 'solid/precious gold phrasing',
    regex: /\b(?:solid|real|yellow|rose|white|champagne|recycled)\s+gold\b/i,
  },
];

function findClaimViolations(product) {
  const fields = [
    ['name', product.name],
    ['description', product.description],
    ['tags', (product.tags ?? []).join(' ')],
    ...(product.images ?? []).map((img, i) => [`images[${i}].alt`, img.alt]),
  ];
  const violations = [];
  for (const [field, text] of fields) {
    if (!text) continue;
    for (const rule of FORBIDDEN_CLAIMS) {
      if (rule.regex.test(text)) {
        violations.push(`${product.id}.${field} matches ${rule.label}`);
      }
    }
  }
  return violations;
}

function normalizeMediaOrigin(origin) {
  const url = parseMediaUrl(`${origin}/check.webp`);
  if (!url || url.origin !== origin) {
    throw new Error(`Invalid --media-origin "${origin}". Expected bare https://host[:port]`);
  }
  return origin;
}

function buildImageRefs(images, mediaOrigin, mediaPrefix) {
  return (images ?? []).map((img) => ({
    url: `${mediaOrigin}${mediaPrefix}/${img.fileName}`,
    alt: img.alt,
    role: img.role ?? 'other',
  }));
}

function normalizeVariantOptionKey(options) {
  const { finish, size, lengthMm, other } = options ?? {};
  const otherOptions = (other ?? []).map(({ name, value }) => [name, value]);
  otherOptions.sort(([a], [b]) => a.localeCompare(b, 'en'));
  return JSON.stringify([finish, size, lengthMm, otherOptions]);
}

function validateSeedBundle(seed, { mediaOrigin, mediaPrefix, publish, checkLocalAssets }) {
  const errors = [];
  const warnings = [];
  const categoryMap = new Map();
  const subcategoryMap = new Map();
  const collectionMap = new Map();

  for (const cat of seed.categories ?? []) {
    if (categoryMap.has(cat.slug)) {
      errors.push(`Duplicate root category slug: ${cat.slug}`);
      continue;
    }
    const parsedCat = taxonomyCreate.safeParse({
      slug: cat.slug,
      name: cat.name,
      description: cat.description,
      sortOrder: cat.sortOrder ?? 0,
    });
    if (!parsedCat.success) {
      errors.push(`Category ${cat.slug}: ${parsedCat.error.issues[0].message}`);
    }
    const subSet = new Set();
    for (const sub of cat.subcategories ?? []) {
      if (subSet.has(sub.slug)) {
        errors.push(`Duplicate subcategory slug ${cat.slug}/${sub.slug}`);
        continue;
      }
      subSet.add(sub.slug);
      const parsedSub = taxonomyCreate.safeParse({
        slug: sub.slug,
        name: sub.name,
        description: sub.description,
        sortOrder: sub.sortOrder ?? 0,
      });
      if (!parsedSub.success) {
        errors.push(`Subcategory ${cat.slug}/${sub.slug}: ${parsedSub.error.issues[0].message}`);
      }
    }
    categoryMap.set(cat.slug, cat);
    subcategoryMap.set(cat.slug, subSet);
  }

  for (const col of seed.collections ?? []) {
    if (collectionMap.has(col.slug)) {
      errors.push(`Duplicate collection slug: ${col.slug}`);
      continue;
    }
    const parsedCol = taxonomyCreate.safeParse({
      slug: col.slug,
      name: col.name,
      description: col.description,
      sortOrder: col.sortOrder ?? 0,
    });
    if (!parsedCol.success) {
      errors.push(`Collection ${col.slug}: ${parsedCol.error.issues[0].message}`);
    }
    collectionMap.set(col.slug, col);
  }

  const seenProductIds = new Set();
  const seenProductSlugs = new Set();
  const seenVariantIds = new Set();
  const seenSkus = new Set();
  let totalVariants = 0;

  for (const prod of seed.products ?? []) {
    if (seenProductIds.has(prod.id)) errors.push(`Duplicate product id: ${prod.id}`);
    seenProductIds.add(prod.id);
    if (seenProductSlugs.has(prod.slug)) errors.push(`Duplicate product slug: ${prod.slug}`);
    seenProductSlugs.add(prod.slug);

    if (!categoryMap.has(prod.category)) {
      errors.push(`Product ${prod.id}: unknown category "${prod.category}"`);
    }
    if (prod.subcategory && !subcategoryMap.get(prod.category)?.has(prod.subcategory)) {
      errors.push(
        `Product ${prod.id}: unknown subcategory "${prod.subcategory}" under "${prod.category}"`,
      );
    }
    for (const colSlug of prod.collections ?? []) {
      if (!collectionMap.has(colSlug)) {
        errors.push(`Product ${prod.id}: unknown collection "${colSlug}"`);
      }
    }

    const imageRefs = buildImageRefs(prod.images, mediaOrigin, mediaPrefix);
    for (const img of prod.images ?? []) {
      if (checkLocalAssets) {
        const publicFile = resolve(PUBLIC_MEDIA_ROOT, img.fileName);
        if (!existsSync(publicFile)) {
          errors.push(
            `Product ${prod.id}: missing staged public media /media/catalogue/${img.fileName}`,
          );
        }
      }
    }
    if (publish && !imageRefs.some((img) => img.role === 'primary')) {
      if (imageRefs.length === 0) {
        warnings.push(
          `Product ${prod.id}: no approved image; storefront uses labelled placeholder`,
        );
      } else {
        errors.push(`Product ${prod.id}: primary image is required when images are provided`);
      }
    }
    if (imageRefs.filter((img) => img.role === 'primary').length > 1) {
      errors.push(`Product ${prod.id}: at most one primary image allowed`);
    }

    const claimErrors = findClaimViolations(prod);
    errors.push(...claimErrors);

    if (prod.specificationsVerified) {
      warnings.push(`Product ${prod.id}: specificationsVerified is true`);
    }

    const parsedProd = productCreate.safeParse({
      id: prod.id,
      slug: prod.slug,
      name: prod.name,
      description: prod.description,
      category: prod.category,
      subcategory: prod.subcategory ?? null,
      collections: prod.collections ?? [],
      tags: prod.tags ?? [],
      occasions: prod.occasions ?? [],
      gifting: prod.gifting ?? [],
      baseMaterial: prod.baseMaterial ?? null,
      finish: prod.finish ?? null,
      plating: prod.plating ?? null,
      decorativeStones: prod.decorativeStones ?? [],
      specificationsVerified: Boolean(prod.specificationsVerified),
      images: imageRefs,
      featured: Boolean(prod.featured),
      newArrival: Boolean(prod.newArrival),
      bestsellerRank: prod.bestsellerRank ?? null,
    });
    if (!parsedProd.success) {
      errors.push(`Product ${prod.id} schema: ${parsedProd.error.issues[0].message}`);
    }

    if (!prod.variants?.length || prod.variants.length > MAX_VARIANTS) {
      errors.push(
        `Product ${prod.id}: must have between 1 and ${MAX_VARIANTS} variants (found ${prod.variants?.length ?? 0})`,
      );
      continue;
    }

    const optionKeys = new Set();
    for (const variant of prod.variants) {
      totalVariants++;
      if (seenVariantIds.has(variant.id)) {
        errors.push(`Duplicate variant id: ${variant.id}`);
      }
      seenVariantIds.add(variant.id);

      if (variant.sku) {
        if (seenSkus.has(variant.sku)) errors.push(`Duplicate SKU: ${variant.sku}`);
        seenSkus.add(variant.sku);
      }

      if (variant.saleEnabled !== false) {
        errors.push(`Variant ${variant.id}: saleEnabled must be false in preview import`);
      }

      const optionKey = normalizeVariantOptionKey(variant.options);
      if (optionKeys.has(optionKey)) {
        errors.push(`Product ${prod.id}: duplicate variant option combination ${optionKey}`);
      }
      optionKeys.add(optionKey);

      const parsedVar = variantCreate.safeParse({
        id: variant.id,
        sku: variant.sku ?? null,
        options: variant.options ?? {},
        pricePaise: variant.pricePaise,
        currency: variant.currency ?? 'INR',
      });
      if (!parsedVar.success) {
        errors.push(`Variant ${variant.id} schema: ${parsedVar.error.issues[0].message}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    counts: {
      categories: categoryMap.size,
      subcategories: [...subcategoryMap.values()].reduce((s, set) => s + set.size, 0),
      collections: collectionMap.size,
      products: seed.products?.length ?? 0,
      variants: totalVariants,
    },
  };
}

async function inspectExistingRecords(seed) {
  const existingRoots = await Category.find({ parentId: null }).lean();
  const rootBySlug = new Map(existingRoots.map((r) => [r.slug, r]));
  const existingChildren = await Category.find({ parentId: { $ne: null } }).lean();
  const childByKey = new Map(existingChildren.map((c) => [`${String(c.parentId)}:${c.slug}`, c]));
  const existingCols = await Collection.find({}).lean();
  const colBySlug = new Map(existingCols.map((c) => [c.slug, c]));
  const existingProducts = await Product.find({}).lean();
  const prodById = new Map(existingProducts.map((p) => [p.publicId, p]));
  const prodBySlug = new Map(existingProducts.map((p) => [p.slug, p]));
  const existingVariants = await ProductVariant.find({}).select('+optionKey').lean();
  const varById = new Map(existingVariants.map((v) => [v.publicId, v]));
  const varBySku = new Map(existingVariants.filter((v) => v.sku).map((v) => [v.sku, v]));

  const plan = {
    categories: { insert: 0, skip: 0 },
    subcategories: { insert: 0, skip: 0 },
    collections: { insert: 0, skip: 0 },
    products: { insert: 0, skip: 0 },
    variants: { insert: 0, skip: 0 },
    inventories: { insert: 0, skip: 0 },
    conflicts: [],
  };

  for (const cat of seed.categories) {
    const existingRoot = rootBySlug.get(cat.slug);
    if (existingRoot) plan.categories.skip++;
    else plan.categories.insert++;
    for (const sub of cat.subcategories) {
      if (existingRoot && childByKey.has(`${String(existingRoot._id)}:${sub.slug}`)) {
        plan.subcategories.skip++;
      } else {
        plan.subcategories.insert++;
      }
    }
  }

  for (const col of seed.collections) {
    if (colBySlug.has(col.slug)) plan.collections.skip++;
    else plan.collections.insert++;
  }

  for (const prod of seed.products) {
    const byId = prodById.get(prod.id);
    const bySlug = prodBySlug.get(prod.slug);
    if (bySlug && (!byId || String(bySlug._id) !== String(byId._id))) {
      plan.conflicts.push(`Slug "${prod.slug}" already belongs to ${bySlug.publicId}`);
      continue;
    }
    if (byId) {
      if (byId.slug !== prod.slug) {
        plan.conflicts.push(
          `Existing product ${prod.id} has slug "${byId.slug}" != "${prod.slug}"`,
        );
        continue;
      }
      plan.products.skip++;
    } else {
      plan.products.insert++;
    }

    for (const v of prod.variants) {
      const existingVar = varById.get(v.id);
      const existingSku = v.sku ? varBySku.get(v.sku) : null;
      if (existingSku && (!existingVar || String(existingSku._id) !== String(existingVar._id))) {
        plan.conflicts.push(`SKU "${v.sku}" already belongs to ${existingSku.publicId}`);
        continue;
      }
      if (existingVar) {
        if (byId && !existingVar.productId.equals(byId._id)) {
          plan.conflicts.push(`Variant ${v.id} belongs to a different product`);
          continue;
        }
        plan.variants.skip++;
        const hasInv = await Inventory.exists({ variantId: existingVar._id });
        if (hasInv) plan.inventories.skip++;
        else plan.inventories.insert++;
      } else {
        plan.variants.insert++;
        plan.inventories.insert++;
      }
    }
  }

  return plan;
}

async function applyImport(seed, { mediaOrigin, mediaPrefix, targetStatus, demonstration }) {
  const summary = {
    categoriesInserted: 0,
    subcategoriesInserted: 0,
    collectionsInserted: 0,
    productsInserted: 0,
    variantsInserted: 0,
    inventoriesInserted: 0,
    skippedExisting: 0,
  };

  await catalogueTransaction(async (session) => {
    const rootDocs = new Map();
    const subDocs = new Map();
    const colDocs = new Map();

    for (const cat of seed.categories) {
      let root = await Category.findOne({ slug: cat.slug, parentId: null }).session(session);
      if (!root) {
        root = new Category({
          slug: cat.slug,
          name: cat.name,
          description: cat.description,
          parentId: null,
          status: targetStatus,
          sortOrder: cat.sortOrder ?? 0,
        });
        await root.save({ session });
        summary.categoriesInserted++;
      } else {
        summary.skippedExisting++;
      }
      rootDocs.set(cat.slug, root);

      for (const sub of cat.subcategories) {
        let child = await Category.findOne({ slug: sub.slug, parentId: root._id }).session(session);
        if (!child) {
          child = new Category({
            slug: sub.slug,
            name: sub.name,
            description: sub.description,
            parentId: root._id,
            status: targetStatus,
            sortOrder: sub.sortOrder ?? 0,
          });
          await child.save({ session });
          summary.subcategoriesInserted++;
        } else {
          summary.skippedExisting++;
        }
        subDocs.set(`${cat.slug}:${sub.slug}`, child);
      }
    }

    for (const col of seed.collections) {
      let doc = await Collection.findOne({ slug: col.slug }).session(session);
      if (!doc) {
        doc = new Collection({
          slug: col.slug,
          name: col.name,
          description: col.description,
          status: targetStatus,
          sortOrder: col.sortOrder ?? 0,
        });
        await doc.save({ session });
        summary.collectionsInserted++;
      } else {
        summary.skippedExisting++;
      }
      colDocs.set(col.slug, doc);
    }

    for (const prod of seed.products) {
      const root = rootDocs.get(prod.category);
      const child = prod.subcategory ? subDocs.get(`${prod.category}:${prod.subcategory}`) : null;
      const collectionIds = (prod.collections ?? []).map((s) => colDocs.get(s)._id);
      const imageRefs = buildImageRefs(prod.images, mediaOrigin, mediaPrefix);

      let productDoc = await Product.findOne({ publicId: prod.id }).session(session);
      if (!productDoc) {
        const slugTaken = await Product.findOne({ slug: prod.slug }).session(session);
        if (slugTaken) {
          throw new Error(`Conflict: slug "${prod.slug}" already used by ${slugTaken.publicId}`);
        }
        productDoc = new Product({
          publicId: prod.id,
          slug: prod.slug,
          name: prod.name,
          description: prod.description,
          categoryId: root._id,
          ...(child ? { subcategoryId: child._id } : {}),
          collectionIds,
          tags: prod.tags ?? [],
          occasions: prod.occasions ?? [],
          gifting: prod.gifting ?? [],
          finish: prod.finish ?? undefined,
          decorativeStones: [],
          specificationsVerified: false,
          images: imageRefs,
          status: targetStatus,
          featured: Boolean(prod.featured),
          newArrival: Boolean(prod.newArrival),
          ...(prod.bestsellerRank ? { bestsellerRank: prod.bestsellerRank } : {}),
          ...(targetStatus === 'active' ? { publishedAt: new Date() } : {}),
          demonstration,
        });
        await productDoc.save({ session });
        summary.productsInserted++;
      } else {
        if (productDoc.slug !== prod.slug) {
          throw new Error(`Conflict: existing product ${prod.id} has slug "${productDoc.slug}"`);
        }
        summary.skippedExisting++;
      }

      for (const variant of prod.variants) {
        let variantDoc = await ProductVariant.findOne({ publicId: variant.id }).session(session);
        if (!variantDoc) {
          variantDoc = new ProductVariant({
            publicId: variant.id,
            productId: productDoc._id,
            sku: variant.sku ?? undefined,
            options: variant.options ?? {},
            pricePaise: variant.pricePaise,
            currency: 'INR',
            saleEnabled: false,
            status: targetStatus,
          });
          await variantDoc.save({ session });
          summary.variantsInserted++;
        } else {
          if (!variantDoc.productId.equals(productDoc._id)) {
            throw new Error(`Conflict: variant ${variant.id} belongs to a different product`);
          }
          summary.skippedExisting++;
        }

        const invExists = await Inventory.exists({ variantId: variantDoc._id }).session(session);
        if (!invExists) {
          const invDoc = new Inventory({
            variantId: variantDoc._id,
            availableStock: 0,
            reservedStock: 0,
          });
          await invDoc.save({ session });
          summary.inventoriesInserted++;
        }
      }
    }

    await mongoose.connection.db
      .collection(catalogueControlCollection)
      .updateOne(
        { _id: 'catalogue' },
        { $setOnInsert: { revision: 0 } },
        { upsert: true, session },
      );
  });

  return summary;
}

export async function runImportCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      seed: { type: 'string', default: DEFAULT_SEED_PATH },
      'media-origin': { type: 'string', default: DEFAULT_MEDIA_ORIGIN },
      'media-prefix': { type: 'string', default: DEFAULT_MEDIA_PREFIX },
      database: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      apply: { type: 'boolean', default: false },
      'check-db': { type: 'boolean', default: false },
      mode: { type: 'string', default: 'draft' },
      'confirm-owner-approval': { type: 'boolean', default: false },
      demonstration: { type: 'boolean', default: false },
    },
  });

  if (values['dry-run'] && values.apply) {
    throw new Error('Specify either --dry-run or --apply, not both');
  }
  if (!['draft', 'publish'].includes(values.mode)) {
    throw new Error('Expected --mode draft or --mode publish');
  }
  if (values.mode === 'publish' && !values['confirm-owner-approval']) {
    throw new Error('Refusing publish mode without explicit --confirm-owner-approval flag');
  }
  if (values.mode === 'publish' && values.demonstration) {
    throw new Error('Demonstration records cannot be published publicly');
  }

  const isApply = Boolean(values.apply);
  const targetStatus = values.mode === 'publish' ? 'active' : 'draft';
  const mediaOrigin = normalizeMediaOrigin(values['media-origin']);
  const seed = JSON.parse(readFileSync(resolve(values.seed), 'utf8'));

  const validation = validateSeedBundle(seed, {
    mediaOrigin,
    mediaPrefix: values['media-prefix'],
    publish: values.mode === 'publish',
    checkLocalAssets: true,
  });

  if (!validation.ok) {
    process.stderr.write(`Validation failed (${validation.errors.length} errors):\n`);
    for (const err of validation.errors) process.stderr.write(`  - ${err}\n`);
    process.exitCode = 1;
    return;
  }

  let dbPlan = null;
  let applySummary = null;

  if (isApply || values['check-db']) {
    const config = loadEnv();
    const expectedDb = values.database || config.database.dbName;
    if (!config.database.uri || !expectedDb) {
      throw new Error('MONGODB_URI and --database <name> are required for DB inspection/apply');
    }
    const uri = config.database.uri;
    await mongoose.connect(uri, {
      dbName: expectedDb,
      autoIndex: false,
      autoCreate: false,
      serverSelectionTimeoutMS: 5000,
    });
    try {
      if (mongoose.connection.db.databaseName !== expectedDb) {
        throw new Error(
          `Connected DB "${mongoose.connection.db.databaseName}" !== "${expectedDb}"`,
        );
      }
      const writeStorageOk = await checkCatalogueWriteStorage();
      if (!writeStorageOk) {
        throw new Error(
          'Catalogue write storage is not initialized; run prepare-storage.mjs --apply first',
        );
      }
      if (
        isApply &&
        values.mode === 'publish' &&
        !config.catalogue.mediaOrigins.includes(mediaOrigin)
      ) {
        process.stdout.write(
          `WARNING: local CATALOGUE_MEDIA_ORIGINS does not include ${mediaOrigin}\n`,
        );
      }

      dbPlan = await inspectExistingRecords(seed);
      if (dbPlan.conflicts.length > 0) {
        throw new Error(`Duplicate/conflict check failed:\n  - ${dbPlan.conflicts.join('\n  - ')}`);
      }

      if (isApply) {
        applySummary = await applyImport(seed, {
          mediaOrigin,
          mediaPrefix: values['media-prefix'],
          targetStatus,
          demonstration: Boolean(values.demonstration),
        });
      }
    } finally {
      await mongoose.disconnect();
    }
  }

  process.stdout.write(
    JSON.stringify(
      {
        mode: isApply ? 'apply' : 'dry-run',
        targetStatus,
        demonstration: Boolean(values.demonstration),
        mediaOrigin,
        validation,
        dbPlan,
        applySummary,
      },
      null,
      2,
    ) + '\n',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runImportCli().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Import failed'}\n`);
    process.exitCode = 1;
  });
}
