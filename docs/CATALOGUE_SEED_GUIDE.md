# AYRA demonstration catalogue import mapping

The backend mapping includes all 24 storefront fixture product IDs and slugs and 154 existing Phase 10 variant IDs. [Fixture mapping](../seeds/storefront-demo-map.json)

## Safe preview

The mapping helper builds a deterministic plan and opens no database connection. Invoke it explicitly from `backend/` with a dedicated loopback development namespace. The value below is an example for a preview only.

```bash
node --input-type=module <<'JS'
import { demoCataloguePlan } from './src/services/catalogue/demoMapping.js';

const plan = demoCataloguePlan({
  nodeEnv: 'development',
  uri: 'mongodb://127.0.0.1:29433/ayra_demo_0123456789abcdef0123456789abcdef_test',
});
process.stdout.write(JSON.stringify(plan, null, 2));
JS
```

The helper rejects production, remote hosts, implicit database names, credentials, URI options and any name outside `ayra_demo_<32 lowercase hex digits>_test`. There is no executable database seed or automatic import.

## Reviewed manual import

1. Start a disposable local replica set with a fresh data directory and a unique demo namespace. Create the Phase 16 indexes there. Check that the target is empty or contains only the same demo records.
2. Create draft category roots by scoped slug, children by parent and slug, and collections by slug. Use insert-only operations and look up their database IDs before creating product refs.
3. Insert products by public ID and variants by their mapped public ID and persisted product reference. Check pre-existing records for the same demo flag, slug and ownership, then skip the existing records. Stop on a conflicting non-demo record. Preserve immutable identifiers and do not upsert mutable fields into existing records.
4. Leave demo products in draft and all variants in draft with sales disabled. No stock rows are needed. The public API excludes demonstration products even if a raw write changes their status.

Prices in the source are already whole paise. The mapping verifies safe integer values and copies them without multiplying or converting. It keeps stable historical fixture IDs even when their spelling contains former presentation terms. Illustrative tone and size option labels serve only as draft editor inputs. The mapping omits demo SKUs, images, descriptions with precious-metal or gemstone claims, material and plating fields, stone specifications, certification, stock flags, comparison prices and all physical quantities. Do not publish them or use the demonstration prices as real prices. Production catalogue records require actual supplier or owner-approved data and an independent import process.
