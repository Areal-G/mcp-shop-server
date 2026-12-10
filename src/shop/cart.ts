import type { Queryable } from '../db/pool.js';
import { AppError, checkoutOpen, invalidInput, notFound } from '../platform/errors.js';
import { shippingFor } from '../platform/money.js';

/** Of one item, per cart. */
export const MAX_QUANTITY = 10;
/** Different items per cart. */
export const MAX_LINES = 20;
/** Units per cart, all items together: one checkout cannot hold a large share of the stock. */
export const MAX_UNITS = 30;

export interface CartLine {
  sku: string;
  productName: string;
  variantLabel: string;
  unitPriceCents: number;
  quantity: number;
  lineTotalCents: number;
  /** Units that can be bought now; 0 for an item the shop stopped selling. */
  available: number;
}

export interface CartView {
  id: string;
  lines: CartLine[];
  itemCount: number;
  subtotalCents: number;
  shippingCents: number;
  totalCents: number;
  /** Set once a checkout started from this cart: it can no longer change. */
  checkedOut: boolean;
  /** The order waiting for payment, when a checkout is open. */
  openOrderId: string | null;
  /** How many checkouts this cart has started; part of what a shopper confirms, so a yes is good for one. */
  checkouts: number;
  expiresAt: string;
}

interface CartRow {
  id: string;
  checked_out_at: Date | null;
  expires_at: Date;
}

/** The cart, locked for the rest of the transaction when `forUpdate`; refuses carts that expired. */
async function openCart(db: Queryable, cartId: string, forUpdate: boolean): Promise<CartRow> {
  // Expiry is judged by the database clock, the same clock that set it.
  const { rows } = await db.query<CartRow>(
    `SELECT id, checked_out_at, expires_at FROM carts WHERE id = $1 AND expires_at > now()${forUpdate ? ' FOR UPDATE' : ''}`,
    [cartId],
  );
  const cart = rows[0];
  if (!cart) throw notFound('That cart no longer exists (carts last 7 days). Start a new one with add_to_cart.');
  return cart;
}

export async function createCart(db: Queryable): Promise<string> {
  const { rows } = await db.query<{ id: string }>('INSERT INTO carts DEFAULT VALUES RETURNING id');
  const row = rows[0];
  if (!row) throw new Error('INSERT ... RETURNING gave no row');
  return row.id;
}

/**
 * Sets a line's quantity (0 removes it). Adding does not hold stock, it only checks there is enough right now:
 * stock is held by start_checkout. The cart row is locked so two edits of the same cart apply one after the other.
 */
export async function setLine(
  db: Queryable,
  cartId: string,
  sku: string,
  quantity: number,
  mode: 'add' | 'set',
): Promise<void> {
  const cart = await openCart(db, cartId, true);
  if (cart.checked_out_at) throw checkoutOpen();

  const { rows: lines } = await db.query<{ sku: string; quantity: number }>(
    'SELECT sku, quantity FROM cart_items WHERE cart_id = $1',
    [cartId],
  );
  const current = lines.find((line) => line.sku === sku)?.quantity ?? 0;
  const target = mode === 'add' ? current + quantity : quantity;

  if (target === 0) {
    await db.query('DELETE FROM cart_items WHERE cart_id = $1 AND sku = $2', [cartId, sku]);
  } else {
    const { rows: variants } = await db.query<{ available: number; label: string; name: string }>(
      `SELECT v.on_hand - v.reserved AS available, v.label, p.name
         FROM variants v JOIN products p ON p.id = v.product_id
        WHERE v.sku = $1 AND v.active AND p.active`,
      [sku],
    );
    const variant = variants[0];
    if (!variant) throw notFound(`There is no item with SKU ${sku}. get_product lists each product's SKUs.`, { sku });
    if (target > MAX_QUANTITY) {
      throw invalidInput(`At most ${MAX_QUANTITY} of one item per order.`, { sku, max: MAX_QUANTITY });
    }
    const units = lines.reduce((sum, line) => sum + (line.sku === sku ? 0 : line.quantity), 0) + target;
    if (units > MAX_UNITS) {
      throw invalidInput(`A cart holds at most ${MAX_UNITS} units in all.`, { max: MAX_UNITS });
    }
    if (current === 0 && lines.length >= MAX_LINES) {
      throw invalidInput(`A cart holds at most ${MAX_LINES} different items.`, { max: MAX_LINES });
    }
    if (target > variant.available) {
      throw new AppError(
        'out_of_stock',
        variant.available === 0
          ? `${variant.name} (${variant.label}) is out of stock.`
          : `Only ${variant.available} of ${variant.name} (${variant.label}) left.`,
        { sku, available: variant.available, requested: target },
      );
    }
    await db.query(
      `INSERT INTO cart_items (cart_id, sku, quantity) VALUES ($1, $2, $3)
       ON CONFLICT (cart_id, sku) DO UPDATE SET quantity = EXCLUDED.quantity`,
      [cartId, sku, target],
    );
  }
  await db.query(`UPDATE carts SET updated_at = now(), expires_at = now() + interval '7 days' WHERE id = $1`, [cartId]);
}

export async function viewCart(db: Queryable, cartId: string): Promise<CartView> {
  const cart = await openCart(db, cartId, false);
  const { rows: lines } = await db.query<CartLine>(
    `SELECT ci.sku, p.name AS "productName", v.label AS "variantLabel", v.price_cents AS "unitPriceCents",
            ci.quantity, v.price_cents * ci.quantity AS "lineTotalCents",
            CASE WHEN v.active AND p.active THEN v.on_hand - v.reserved ELSE 0 END AS available
       FROM cart_items ci
       JOIN variants v ON v.sku = ci.sku
       JOIN products p ON p.id = v.product_id
      WHERE ci.cart_id = $1
      ORDER BY ci.added_at, ci.sku`,
    [cartId],
  );
  const { rows: orders } = await db.query<{ open_id: string | null; checkouts: number }>(
    `SELECT (array_agg(id) FILTER (WHERE status = 'awaiting_payment'))[1] AS open_id, count(*)::int AS checkouts
       FROM orders WHERE cart_id = $1`,
    [cartId],
  );
  const subtotalCents = lines.reduce((sum, line) => sum + line.lineTotalCents, 0);
  const shippingCents = shippingFor(subtotalCents);
  return {
    id: cart.id,
    lines,
    itemCount: lines.reduce((sum, line) => sum + line.quantity, 0),
    subtotalCents,
    shippingCents,
    totalCents: subtotalCents + shippingCents,
    checkedOut: cart.checked_out_at !== null,
    openOrderId: orders[0]?.open_id ?? null,
    checkouts: orders[0]?.checkouts ?? 0,
    expiresAt: cart.expires_at.toISOString(),
  };
}
