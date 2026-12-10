import type { Queryable } from '../db/pool.js';
import { notFound } from '../platform/errors.js';
import { cleanText } from '../platform/text.js';

export const CATEGORIES = ['tents', 'sleeping', 'packs', 'jackets', 'footwear', 'accessories'] as const;
export type Category = (typeof CATEGORIES)[number];

export interface VariantView {
  sku: string;
  label: string;
  priceCents: number;
  available: number;
}

export interface ProductSummary {
  slug: string;
  name: string;
  category: Category;
  fromPriceCents: number;
  available: number;
  variantCount: number;
}

export interface ProductDetail extends ProductSummary {
  description: string;
  variants: VariantView[];
}

export interface SearchInput {
  query?: string | undefined;
  category?: Category | undefined;
  maxPriceCents?: number | undefined;
  inStockOnly?: boolean | undefined;
  limit: number;
}

/**
 * Full-text search over name (weight A), category (B) and description (C). `websearch_to_tsquery` accepts what
 * people type ("rain jacket -insulated", quoted phrases) and never raises on odd input. With no query, products are
 * listed by category and name. Availability is on_hand - reserved: units held by open checkouts are not offered.
 */
export async function searchProducts(db: Queryable, input: SearchInput): Promise<ProductSummary[]> {
  const query = input.query === undefined ? '' : cleanText(input.query).slice(0, 200);
  const { rows } = await db.query<ProductSummary>(
    `WITH q AS (SELECT CASE WHEN $1 = '' THEN NULL ELSE websearch_to_tsquery('english', $1) END AS tsq)
     SELECT p.slug, p.name, p.category,
            min(v.price_cents)::int AS "fromPriceCents",
            sum(v.on_hand - v.reserved)::int AS available,
            count(*)::int AS "variantCount"
       FROM products p
       JOIN variants v ON v.product_id = p.id AND v.active
       CROSS JOIN q
      WHERE p.active
        AND (q.tsq IS NULL OR p.search @@ q.tsq)
        AND ($2::text IS NULL OR p.category = $2)
      GROUP BY p.id, q.tsq
     HAVING ($3::int IS NULL OR min(v.price_cents) <= $3)
        AND (NOT $4 OR sum(v.on_hand - v.reserved) > 0)
      ORDER BY CASE WHEN q.tsq IS NULL THEN 0 ELSE ts_rank_cd(p.search, q.tsq) END DESC, p.category, p.name
      LIMIT $5`,
    [query, input.category ?? null, input.maxPriceCents ?? null, input.inStockOnly ?? false, input.limit],
  );
  return rows;
}

export async function getProduct(db: Queryable, slug: string): Promise<ProductDetail> {
  const { rows } = await db.query<ProductDetail & { variants: VariantView[] }>(
    `SELECT p.slug, p.name, p.category, p.description,
            min(v.price_cents)::int AS "fromPriceCents",
            sum(v.on_hand - v.reserved)::int AS available,
            count(*)::int AS "variantCount",
            json_agg(json_build_object('sku', v.sku, 'label', v.label, 'priceCents', v.price_cents,
                                       'available', v.on_hand - v.reserved) ORDER BY v.price_cents, v.sku) AS variants
       FROM products p
       JOIN variants v ON v.product_id = p.id AND v.active
      WHERE p.slug = $1 AND p.active
      GROUP BY p.id`,
    [slug],
  );
  const row = rows[0];
  if (!row) throw notFound(`There is no product "${slug}". Find products with search_products.`, { slug });
  return row;
}
