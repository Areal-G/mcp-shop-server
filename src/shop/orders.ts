import type pg from 'pg';
import { inTransaction, type Db, type Queryable } from '../db/pool.js';

/**
 * The state changes every path into an order shares: releasing a hold, settling a payment, the audit trail. The
 * webhook, the expiry sweep and a shopper's cancel all call these with the order row locked (lockOrder), so they
 * can run at the same moment and each change happens once.
 *
 * Lock order, everywhere: the order row, then its cart, then the variant rows in SKU order (lockVariants). holdStock
 * takes the same path without the order (the cart, then the variants). Transactions that take their locks in the
 * same order cannot deadlock.
 */

export type OrderStatus = 'awaiting_payment' | 'paid' | 'expired' | 'cancelled';

export type OrderEvent =
  | 'created'
  | 'payment_link_created'
  | 'cancel_requested'
  | 'paid'
  | 'expired'
  | 'cancelled'
  | 'payment_after_close'
  | 'amount_mismatch';

export interface LockedOrder {
  id: string;
  cart_id: string;
  status: OrderStatus;
  total_cents: number;
  checkout_session_id: string | null;
  cancel_requested_at: Date | null;
}

/** The parts of a Stripe Checkout Session that settle an order (from a signed event or a retrieve call). */
export interface PaidSession {
  id: string;
  payment_status?: string | undefined;
  amount_total?: number | null | undefined;
  currency?: string | null | undefined;
  payment_intent?: string | null | undefined;
}

export type SettleOutcome = 'paid' | 'paid_after_close' | 'refund_needed' | 'amount_mismatch' | 'already_settled';

/** Stripe's currency code for every amount in this shop. */
export const CURRENCY = 'usd';

export async function addEvent(
  db: Queryable,
  orderId: string,
  type: OrderEvent,
  detail: Record<string, unknown> = {},
): Promise<void> {
  await db.query('INSERT INTO order_events (order_id, type, detail) VALUES ($1, $2, $3)', [orderId, type, detail]);
}

/** Locks the order and its cart, in that order. */
export async function lockOrder(client: pg.PoolClient, orderId: string): Promise<LockedOrder | undefined> {
  const { rows } = await client.query<LockedOrder>(
    `SELECT o.id, o.cart_id, o.status, o.total_cents, o.checkout_session_id, o.cancel_requested_at
       FROM orders o JOIN carts c ON c.id = o.cart_id
      WHERE o.id = $1
        FOR UPDATE OF o, c`,
    [orderId],
  );
  return rows[0];
}

/**
 * Locks the variant rows in byte order of their SKUs. `COLLATE "C"` makes the database sort exactly as JavaScript
 * compares the (ASCII) SKUs, whatever the database's default collation; ORDER BY before FOR UPDATE locks the rows
 * in that order.
 */
export async function lockVariants(client: pg.PoolClient, skus: string[]): Promise<void> {
  await client.query('SELECT sku FROM variants WHERE sku = ANY($1::text[]) ORDER BY sku COLLATE "C" FOR UPDATE', [
    skus,
  ]);
}

async function itemsOf(client: pg.PoolClient, orderId: string): Promise<{ sku: string; quantity: number }[]> {
  const { rows } = await client.query<{ sku: string; quantity: number }>(
    'SELECT sku, quantity FROM order_items WHERE order_id = $1 ORDER BY sku COLLATE "C"',
    [orderId],
  );
  return rows;
}

/**
 * Ends an order that is still awaiting payment and gives its stock back. Returns the status it was closed with, or
 * null when the order had already moved on (paid, or released by another path first). An order the shopper asked
 * to cancel is recorded as cancelled even when the hold ran out or Stripe expired the session first.
 */
export async function releaseLocked(
  client: pg.PoolClient,
  order: LockedOrder,
  to: 'expired' | 'cancelled',
  detail: Record<string, unknown>,
): Promise<'expired' | 'cancelled' | null> {
  if (order.status !== 'awaiting_payment') return null;
  const status = order.cancel_requested_at ? 'cancelled' : to;
  await client.query('UPDATE orders SET status = $2, closed_at = now() WHERE id = $1', [order.id, status]);
  // The cart can be edited and checked out again.
  await client.query('UPDATE carts SET checked_out_at = NULL, updated_at = now() WHERE id = $1', [order.cart_id]);
  const items = await itemsOf(client, order.id);
  await lockVariants(
    client,
    items.map((item) => item.sku),
  );
  await client.query(
    `UPDATE variants v SET reserved = v.reserved - i.quantity
       FROM order_items i WHERE i.order_id = $1 AND v.sku = i.sku`,
    [order.id],
  );
  await addEvent(client, order.id, status, detail);
  order.status = status;
  return status;
}

/** releaseLocked in its own transaction. */
export async function releaseOrder(
  db: Db,
  orderId: string,
  to: 'expired' | 'cancelled',
  detail: Record<string, unknown>,
): Promise<'expired' | 'cancelled' | null> {
  return inTransaction(db, async (client) => {
    const order = await lockOrder(client, orderId);
    return order ? releaseLocked(client, order, to, detail) : null;
  });
}

/**
 * A payment Stripe reports as made for this order's session. The caller has checked that the session is this
 * order's and that it is paid. Every outcome leaves a record; none loses money silently:
 *
 *   paid               the hold becomes a sale (units leave on_hand and reserved together)
 *   paid_after_close   the hold had been released, but the stock was still there: taken again, order paid
 *   refund_needed      the hold had been released and the stock is gone: flagged for a refund
 *   amount_mismatch    Stripe charged a different amount: hold released, flagged for a refund
 */
export async function settleLocked(
  client: pg.PoolClient,
  order: LockedOrder,
  session: PaidSession,
  source: Record<string, unknown>,
): Promise<SettleOutcome> {
  if (order.status === 'paid') return 'already_settled';
  if (session.amount_total !== order.total_cents || session.currency !== CURRENCY) {
    await addEvent(client, order.id, 'amount_mismatch', {
      ...source,
      expected: order.total_cents,
      received: session.amount_total ?? null,
      currency: session.currency ?? null,
      payment_intent: session.payment_intent ?? null,
      refund_needed: true,
    });
    await releaseLocked(client, order, 'cancelled', { ...source, reason: 'amount_mismatch' });
    await flagRefund(client, order.id);
    return 'amount_mismatch';
  }
  const items = await itemsOf(client, order.id);
  await lockVariants(
    client,
    items.map((item) => item.sku),
  );

  if (order.status === 'awaiting_payment') {
    // The held units leave the shelf: out of on_hand and out of reserved together.
    await client.query(
      `UPDATE variants v SET on_hand = v.on_hand - i.quantity, reserved = v.reserved - i.quantity
         FROM order_items i WHERE i.order_id = $1 AND v.sku = i.sku`,
      [order.id],
    );
    await markPaid(client, order, session, source, false);
    return 'paid';
  }

  // Paid after the hold was released (a payment that raced the expiry or a cancel). Take the stock again if all of
  // it is still there; otherwise undo the partial retake and flag the payment for a refund.
  await client.query('SAVEPOINT retake');
  const taken = await client.query(
    `UPDATE variants v SET on_hand = v.on_hand - i.quantity
       FROM order_items i
      WHERE i.order_id = $1 AND v.sku = i.sku AND v.on_hand - v.reserved >= i.quantity`,
    [order.id],
  );
  if (taken.rowCount === items.length) {
    await client.query('RELEASE SAVEPOINT retake');
    await markPaid(client, order, session, source, true);
    // The cart was reopened when the hold was released; it is bought now, so it must not be checked out again.
    await client.query('UPDATE carts SET checked_out_at = now(), updated_at = now() WHERE id = $1', [order.cart_id]);
    return 'paid_after_close';
  }
  await client.query('ROLLBACK TO SAVEPOINT retake');
  await addEvent(client, order.id, 'payment_after_close', {
    ...source,
    payment_intent: session.payment_intent ?? null,
    refund_needed: true,
  });
  await flagRefund(client, order.id);
  return 'refund_needed';
}

async function flagRefund(client: pg.PoolClient, orderId: string): Promise<void> {
  await client.query('UPDATE orders SET refund_needed = true WHERE id = $1', [orderId]);
}

async function markPaid(
  client: pg.PoolClient,
  order: LockedOrder,
  session: PaidSession,
  source: Record<string, unknown>,
  afterClose: boolean,
): Promise<void> {
  await client.query(
    `UPDATE orders SET status = 'paid', paid_at = now(), closed_at = NULL, payment_intent_id = $2 WHERE id = $1`,
    [order.id, session.payment_intent ?? null],
  );
  await addEvent(client, order.id, 'paid', { ...source, after_close: afterClose });
  order.status = 'paid';
}
