import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Category } from '../shop/catalog.js';
import { inTransaction, type Db } from './pool.js';

/**
 * The demo catalogue: an outdoor-gear shop with a few dozen variants. Stock levels are chosen so the interesting
 * cases exist from the start: plenty, a handful, exactly three (the concurrency demo) and none.
 */

interface SeedVariant {
  sku: string;
  label: string;
  price: number;
  stock: number;
}

interface SeedProduct {
  slug: string;
  name: string;
  category: Category;
  description: string;
  variants: SeedVariant[];
}

export const CATALOGUE: SeedProduct[] = [
  {
    slug: 'trailhead-2p-tent',
    name: 'Trailhead 2P Tent',
    category: 'tents',
    description:
      'Two-person, three-season backpacking tent. 1.9 kg packed, two doors and two vestibules, freestanding ' +
      'aluminium frame, 1500 mm waterproof fly with taped seams.',
    variants: [
      {
        sku: 'TENT-TRAIL2-GRN',
        label: 'Forest green',
        price: 289_00,
        stock: 3,
      },
      {
        sku: 'TENT-TRAIL2-ORG',
        label: 'Ember orange',
        price: 289_00,
        stock: 12,
      },
    ],
  },
  {
    slug: 'summit-ul-1p-tent',
    name: 'Summit UL 1P Tent',
    category: 'tents',
    description:
      'Ultralight one-person shelter pitched with trekking poles. 890 g, single wall, mesh inner for warm nights.',
    variants: [{ sku: 'TENT-SUMUL1-GRY', label: 'Slate grey', price: 349_00, stock: 6 }],
  },
  {
    slug: 'basecamp-4p-tent',
    name: 'Basecamp 4P Family Tent',
    category: 'tents',
    description: 'Four-person car-camping tent with standing headroom, a front porch and a dark-room inner for kids.',
    variants: [{ sku: 'TENT-BASE4-BLU', label: 'Lake blue', price: 459_00, stock: 0 }],
  },
  {
    slug: 'alpine-down-bag',
    name: 'Alpine -7°C Down Sleeping Bag',
    category: 'sleeping',
    description:
      'Mummy bag with 650-fill responsibly sourced down, rated comfort -1°C, limit -7°C. Draft collar and a ' +
      'two-way zip. Packs to the size of a loaf of bread.',
    variants: [
      {
        sku: 'BAG-ALP-REG',
        label: 'Regular (fits to 183 cm)',
        price: 319_00,
        stock: 9,
      },
      {
        sku: 'BAG-ALP-LONG',
        label: 'Long (fits to 198 cm)',
        price: 339_00,
        stock: 4,
      },
    ],
  },
  {
    slug: 'meadow-synthetic-bag',
    name: 'Meadow 4°C Synthetic Sleeping Bag',
    category: 'sleeping',
    description: 'Summer bag with synthetic insulation that stays warm when damp. Unzips fully into a quilt.',
    variants: [{ sku: 'BAG-MEAD-REG', label: 'Regular', price: 99_00, stock: 25 }],
  },
  {
    slug: 'cloudrest-pad',
    name: 'CloudRest Insulated Sleeping Pad',
    category: 'sleeping',
    description: 'Inflatable pad, 7.5 cm thick, R-value 4.2 for three-season use. Quiet fabric, pump sack included.',
    variants: [
      {
        sku: 'PAD-CLOUD-REG',
        label: 'Regular, 183 × 51 cm',
        price: 149_00,
        stock: 14,
      },
      {
        sku: 'PAD-CLOUD-WIDE',
        label: 'Wide long, 196 × 64 cm',
        price: 179_00,
        stock: 5,
      },
    ],
  },
  {
    slug: 'ridgeline-45-pack',
    name: 'Ridgeline 45 L Backpack',
    category: 'packs',
    description:
      'Framed pack for multi-day trips. Adjustable torso, hip-belt pockets, a rain cover in the lid and a ' +
      'hydration sleeve.',
    variants: [
      { sku: 'PACK-RL45-SM', label: 'S/M torso', price: 219_00, stock: 8 },
      { sku: 'PACK-RL45-ML', label: 'M/L torso', price: 219_00, stock: 11 },
    ],
  },
  {
    slug: 'daytripper-22-pack',
    name: 'Daytripper 22 L Daypack',
    category: 'packs',
    description: 'Light daypack with a ventilated back panel, a sternum strap with whistle and two stretch pockets.',
    variants: [
      { sku: 'PACK-DT22-BLK', label: 'Black', price: 79_00, stock: 30 },
      { sku: 'PACK-DT22-TEA', label: 'Teal', price: 79_00, stock: 2 },
    ],
  },
  {
    slug: 'stormfront-rain-jacket',
    name: 'Stormfront Rain Jacket',
    category: 'jackets',
    description:
      'Three-layer waterproof breathable shell with pit zips and a helmet-compatible hood. Not insulated: layer ' +
      'underneath for cold weather.',
    variants: [
      { sku: 'JKT-STORM-M-S', label: "Men's S", price: 229_00, stock: 4 },
      { sku: 'JKT-STORM-M-M', label: "Men's M", price: 229_00, stock: 7 },
      { sku: 'JKT-STORM-M-L', label: "Men's L", price: 229_00, stock: 0 },
      { sku: 'JKT-STORM-W-S', label: "Women's S", price: 229_00, stock: 5 },
      { sku: 'JKT-STORM-W-M', label: "Women's M", price: 229_00, stock: 6 },
    ],
  },
  {
    slug: 'emberline-insulated-jacket',
    name: 'Emberline Insulated Jacket',
    category: 'jackets',
    description:
      'Warm synthetic puffy for camp and belays. Packs into its own pocket. Water-resistant, not waterproof.',
    variants: [
      { sku: 'JKT-EMBER-M', label: 'M', price: 189_00, stock: 10 },
      { sku: 'JKT-EMBER-L', label: 'L', price: 189_00, stock: 3 },
    ],
  },
  {
    slug: 'switchback-hiking-boot',
    name: 'Switchback Waterproof Hiking Boot',
    category: 'footwear',
    description: 'Mid-height leather boot with a waterproof membrane and a lugged rubber sole. Half sizes available.',
    variants: [
      { sku: 'BOOT-SWB-9', label: 'US 9', price: 179_00, stock: 3 },
      { sku: 'BOOT-SWB-10', label: 'US 10', price: 179_00, stock: 6 },
      { sku: 'BOOT-SWB-11', label: 'US 11', price: 179_00, stock: 2 },
    ],
  },
  {
    slug: 'scree-trail-runner',
    name: 'Scree Trail Runner',
    category: 'footwear',
    description: 'Light trail shoe with a rock plate and a 4 mm drop, for fast hiking and running on rough paths.',
    variants: [
      { sku: 'SHOE-SCREE-9', label: 'US 9', price: 139_00, stock: 8 },
      { sku: 'SHOE-SCREE-10', label: 'US 10', price: 139_00, stock: 8 },
    ],
  },
  {
    slug: 'trekking-poles',
    name: 'Carbon Trekking Poles (pair)',
    category: 'accessories',
    description: 'Three-section carbon poles with cork grips and flick locks. 480 g per pair.',
    variants: [{ sku: 'POLE-CARB-PR', label: 'Pair', price: 129_00, stock: 15 }],
  },
  {
    slug: 'headlamp-400',
    name: 'Beacon 400 Headlamp',
    category: 'accessories',
    description: 'USB-C rechargeable headlamp, 400 lumens, red night mode and a lock-out switch for your pack.',
    variants: [{ sku: 'LAMP-BCN400', label: 'Black', price: 49_95, stock: 40 }],
  },
  {
    slug: 'water-filter',
    name: 'Clearstream Squeeze Water Filter',
    category: 'accessories',
    description: 'Hollow-fibre filter that removes bacteria and protozoa. Screws onto most bottles. 85 g.',
    variants: [{ sku: 'FILT-CLEAR', label: 'With 1 L pouch', price: 39_00, stock: 50 }],
  },
];

export async function seed(db: Db): Promise<{ products: number; variants: number }> {
  return inTransaction(db, async (client) => {
    let variants = 0;
    for (const product of CATALOGUE) {
      const { rows } = await client.query<{ id: number }>(
        `INSERT INTO products (slug, name, category, description) VALUES ($1, $2, $3, $4)
         ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name, category = EXCLUDED.category,
                                          description = EXCLUDED.description
         RETURNING id`,
        [product.slug, product.name, product.category, product.description],
      );
      const productId = rows[0]?.id;
      for (const variant of product.variants) {
        // Existing variants keep their stock and price: a re-seed must not undo sales or price changes.
        const inserted = await client.query(
          `INSERT INTO variants (sku, product_id, label, price_cents, on_hand) VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (sku) DO NOTHING`,
          [variant.sku, productId, variant.label, variant.price, variant.stock],
        );
        variants += inserted.rowCount ?? 0;
      }
    }
    return { products: CATALOGUE.length, variants };
  });
}

// `node dist/db/seed.js [--if-empty]`, as the database owner.
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const { createPool } = await import('./pool.js');
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const db = createPool(url);
  try {
    const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM products');
    if (process.argv.includes('--if-empty') && (rows[0]?.n ?? 0) > 0) {
      console.error('Catalogue already has products; not seeding.');
    } else {
      const result = await seed(db);
      console.error(`Seeded ${result.products} products, ${result.variants} new variants.`);
    }
  } finally {
    await db.end();
  }
}
