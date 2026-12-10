import { inTransaction, onlyRow, type Db, type Queryable } from '../db/pool.js';
import type { Logger } from '../logger.js';
import { AppError, checkoutOpen, invalidInput, notFound, pgCode, PG } from '../platform/errors.js';
import { formatUsd } from '../platform/money.js';
import { canonicalJson, sha256 } from '../platform/signing.js';
import { StripeError, type CheckoutSession, type StripeClient } from '../stripe/client.js';
import { MAX_UNITS, viewCart, type CartView } from './cart.js';
import { addEvent, CURRENCY, lockOrder, lockVariants, releaseOrder, settleLocked, type OrderStatus } from './orders.js';

/**
 * Checkout in three steps, each safe to retry:
 *
 *  1. plan:  read the cart and check every line is in stock. Nothing is held yet; this is what the shopper confirms.
 *  2. hold:  one transaction moves each line's quantity from available to reserved with a conditional UPDATE
 *            (`... WHERE on_hand - reserved >= quantity`), creates the order and closes the cart. If any line no
 *            longer fits, the whole transaction rolls back: an order holds all of its stock or none of it.
 *  3. pay:   ask Stripe for a Checkout Session for exactly the held lines and prices. If that fails, the hold is
 *            released at once rather than left to time out.
 *
 * The hold lasts HOLD_MINUTES (15 by default, 30 at most). Payment is final only when Stripe says so: through the
 * signed webhook (stripe/webhook.ts), or, if that never arrives, when the expiry sweep asks Stripe (sweepExpired).
 */

/**
 * How long a Stripe session stays payable. Stripe's minimum is 30 minutes, which is longer than any hold
 * (HOLD_MINUTES is at most 30), so the shop always ends the session itself when the hold ends.
 */
export const SESSION_MINUTES = 31;

export interface CheckoutPlan {
  cart: CartView;
  email: string;
  /** Hash of what the shopper is shown (lines, prices, email) and of the cart's checkout count. */
  fingerprint: string;
  summary: string;
}

export interface OrderView {
  id: string;
  number: string;
  status: OrderStatus;
  email: string;
  lines: {
    sku: string;
    productName: string;
    variantLabel: string;
    unitPriceCents: number;
    quantity: number;
  }[];
  subtotalCents: number;
  shippingCents: number;
  totalCents: number;
  holdExpiresAt: string;
  paymentUrl: string | null;
  createdAt: string;
  paidAt: string | null;
  closedAt: string | null;
}

/**
 * Printable ASCII only. Invisible or right-to-left characters would let the confirmation show the shopper a
 * different address from the one the receipt goes to.
 */
const EMAIL =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

export function normaliseEmail(email: string): string {
  const clean = email.trim().toLowerCase();
  if (clean.length > 254 || !EMAIL.test(clean)) throw invalidInput('That email address does not look right.');
  return clean;
}

export async function planCheckout(db: Queryable, cartId: string, email: string): Promise<CheckoutPlan> {
  const cart = await viewCart(db, cartId);
  if (cart.checkedOut) throw checkoutOpen();
  if (cart.lines.length === 0) throw invalidInput('The cart is empty. Add items with add_to_cart first.');
  if (cart.itemCount > MAX_UNITS) throw invalidInput(`A cart holds at most ${MAX_UNITS} units in all.`);
  const short = cart.lines.filter((line) => line.quantity > line.available);
  if (short.length > 0) throw outOfStock(short.map((line) => ({ sku: line.sku, available: line.available })));

  const normalised = normaliseEmail(email);
  const items = cart.lines.map((line) => `${line.quantity} × ${line.productName} (${line.variantLabel})`).join(', ');
  return {
    cart,
    email: normalised,
    fingerprint: fingerprintOf(cart, normalised),
    summary:
      `${items}. Total ${formatUsd(cart.totalCents)}` +
      (cart.shippingCents > 0 ? ` including ${formatUsd(cart.shippingCents)} shipping` : ' with free shipping') +
      `. Receipt to ${normalised}.`,
  };
}

/** The checkout count makes a confirmation good for one checkout: after a cancel, the same yes no longer matches. */
function fingerprintOf(cart: CartView, email: string): string {
  return sha256(
    canonicalJson({
      email,
      lines: cart.lines.map((line) => [line.sku, line.quantity, line.unitPriceCents]),
      total: cart.totalCents,
      checkouts: cart.checkouts,
    }),
  );
}

function outOfStock(short: { sku: string; available: number }[]): AppError {
  const list = short.map((item) => `${item.sku} (${item.available} left)`).join(', ');
  return new AppError(
    'out_of_stock',
    `Not enough stock for: ${list}. Change the quantities with update_cart_item and try again.`,
    { items: short },
  );
}

/**
 * Step 2. Locks the cart row (so one cart cannot be checked out twice at once), then the variant rows in SKU order
 * (lockVariants), reserves every line in one statement, then checks the caller's open-checkout count. Any failure
 * rolls the whole transaction back.
 */
export async function holdStock(
  db: Db,
  cartId: string,
  plan: Pick<CheckoutPlan, 'email' | 'fingerprint'>,
  options: { holdMinutes: number; callerHash: string; maxOpen: number },
): Promise<string> {
  try {
    return await inTransaction(db, async (client) => {
      const cart = onlyRow(
        await client.query<{ checked_out_at: Date | null }>(
          'SELECT checked_out_at FROM carts WHERE id = $1 FOR UPDATE',
          [cartId],
        ),
      );
      if (cart.checked_out_at) throw checkoutOpen();
      const current = await viewCart(client, cartId);
      if (current.lines.length === 0 || fingerprintOf(current, plan.email) !== plan.fingerprint) {
        throw new AppError(
          'cart_changed',
          'The cart or its prices changed since the shopper confirmed. Show them the new total with view_cart.',
        );
      }

      const skus = current.lines.map((line) => line.sku);
      const quantities = current.lines.map((line) => line.quantity);
      await lockVariants(client, skus);
      const { rows: reserved } = await client.query<{ sku: string }>(
        `UPDATE variants v SET reserved = v.reserved + l.quantity
           FROM unnest($1::text[], $2::int[]) AS l(sku, quantity), products p
          WHERE v.sku = l.sku AND p.id = v.product_id AND v.active AND p.active
            AND v.on_hand - v.reserved >= l.quantity
         RETURNING v.sku`,
        [skus, quantities],
      );
      if (reserved.length !== skus.length) {
        // Any shortfall undoes every reservation above: the transaction rolls back.
        const got = new Set(reserved.map((row) => row.sku));
        const { rows: left } = await client.query<{ sku: string; available: number }>(
          `SELECT v.sku, CASE WHEN v.active AND p.active THEN v.on_hand - v.reserved ELSE 0 END AS available
             FROM variants v JOIN products p ON p.id = v.product_id WHERE v.sku = ANY($1::text[])`,
          [skus.filter((sku) => !got.has(sku))],
        );
        throw outOfStock(left);
      }

      // After the stock (so a shopper who lost the race hears "out of stock"): the caller's open checkouts. The
      // advisory lock serialises one caller's checkouts, so two at once cannot both pass the count.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7))', [options.callerHash]);
      const { rows: open } = await client.query<{ open: number }>(
        `SELECT count(*)::int AS open FROM orders WHERE caller_hash = $1 AND status = 'awaiting_payment'`,
        [options.callerHash],
      );
      if ((open[0]?.open ?? 0) >= options.maxOpen) {
        throw new AppError(
          'too_many_checkouts',
          `There are already ${options.maxOpen} unpaid checkouts open from here. Pay for or cancel one first ` +
            '(cancel_checkout), or wait for its hold to end.',
          { max: options.maxOpen },
        );
      }

      const order = onlyRow(
        await client.query<{ id: string }>(
          `INSERT INTO orders (cart_id, email, caller_hash, subtotal_cents, shipping_cents, total_cents,
                               hold_expires_at, next_sweep_at)
           VALUES ($1, $2, $3, $4, $5, $6, now() + make_interval(mins => $7), now() + make_interval(mins => $7))
           RETURNING id`,
          [
            cartId,
            plan.email,
            options.callerHash,
            current.subtotalCents,
            current.shippingCents,
            current.totalCents,
            options.holdMinutes,
          ],
        ),
      );
      await client.query(
        `INSERT INTO order_items (order_id, sku, product_name, variant_label, unit_price_cents, quantity)
         SELECT $1, l.sku, l.product_name, l.variant_label, l.unit_price_cents, l.quantity
           FROM unnest($2::text[], $3::text[], $4::text[], $5::int[], $6::int[])
                AS l(sku, product_name, variant_label, unit_price_cents, quantity)`,
        [
          order.id,
          skus,
          current.lines.map((line) => line.productName),
          current.lines.map((line) => line.variantLabel),
          current.lines.map((line) => line.unitPriceCents),
          quantities,
        ],
      );
      // The cart now belongs to an order: it must outlive the order's hold.
      await client.query(
        `UPDATE carts SET checked_out_at = now(), updated_at = now(),
                          expires_at = greatest(expires_at, now() + interval '7 days')
          WHERE id = $1`,
        [cartId],
      );
      await addEvent(client, order.id, 'created', { hold_minutes: options.holdMinutes });
      return order.id;
    });
  } catch (error) {
    // The partial unique index allows one open checkout per cart; a concurrent twin of this call lands here.
    if (pgCode(error) === PG.uniqueViolation) throw checkoutOpen();
    throw error;
  }
}

/** What the shopper and the operator are told when Stripe refuses or cannot be reached. */
function paymentError(error: unknown, logger: Logger, orderId: string): AppError {
  if (error instanceof StripeError && error.status === 400 && error.param === 'customer_email') {
    logger.info({ orderId }, 'Stripe refused the email address');
    return invalidInput('The payment provider did not accept that email address. Ask the shopper for another one.');
  }
  if (error instanceof StripeError && error.transient) {
    logger.warn({ orderId, stripeStatus: error.status, stripeCode: error.stripeCode }, 'Stripe unavailable');
    return new AppError(
      'payment_unavailable',
      'The payment provider could not be reached, so nothing was held or charged. Try again in a minute.',
    );
  }
  // A refused key, a wrong API version, a bug: retrying will not help, and the operator must know.
  logger.error(
    {
      orderId,
      stripeStatus: error instanceof StripeError ? error.status : undefined,
      stripeCode: error instanceof StripeError ? error.stripeCode : undefined,
      errorType: error instanceof Error ? error.name : typeof error,
    },
    'Stripe refused to create a Checkout Session; check STRIPE_SECRET_KEY and STRIPE_API_BASE',
  );
  return new AppError(
    'payment_unavailable',
    "The shop's payment setup has a problem, so nothing was held or charged. Try again later.",
  );
}

/** Step 3. Creates the Stripe session for a held order and stores its payment link. */
export async function attachPayment(
  db: Db,
  stripe: StripeClient,
  orderId: string,
  urls: { success: string; cancel: string },
  logger: Logger,
): Promise<OrderView> {
  const order = await getOrder(db, orderId);
  let session: CheckoutSession;
  try {
    session = await stripe.createCheckoutSession({
      orderId: order.id,
      orderNumber: order.number,
      email: order.email,
      lines: order.lines.map((line) => ({
        name: line.productName,
        description: line.variantLabel,
        unitAmountCents: line.unitPriceCents,
        quantity: line.quantity,
      })),
      shippingCents: order.shippingCents,
      expiresAt: Math.floor(Date.now() / 1000) + SESSION_MINUTES * 60,
      successUrl: urls.success,
      cancelUrl: urls.cancel,
    });
  } catch (error) {
    await releaseOrder(db, orderId, 'cancelled', { reason: 'payment_unavailable' });
    throw paymentError(error, logger, orderId);
  }
  if (session.amount_total !== order.totalCents || session.currency !== CURRENCY || !session.url) {
    // Should never happen; if it does, do not hand the shopper a link for the wrong amount.
    logger.error({ orderId, session: session.id }, 'Stripe session does not match the order');
    await closeSessionQuietly(stripe, session.id, logger);
    await releaseOrder(db, orderId, 'cancelled', { reason: 'session_mismatch' });
    throw new AppError('payment_unavailable', 'The payment link could not be prepared. Nothing was charged.');
  }
  const attached = await inTransaction(db, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE orders SET checkout_session_id = $2, payment_url = $3
        WHERE id = $1 AND status = 'awaiting_payment' AND (checkout_session_id IS NULL OR checkout_session_id = $2)`,
      [orderId, session.id, session.url],
    );
    if (rowCount === 1) await addEvent(client, orderId, 'payment_link_created', { session: session.id });
    return rowCount === 1;
  });
  if (!attached) {
    // The order was cancelled while the session was being created: that session must not stay payable.
    await closeSessionQuietly(stripe, session.id, logger);
    throw new AppError(
      'order_closed',
      `Order ${order.number} was cancelled while its payment link was being prepared. Nothing was charged.`,
    );
  }
  return getOrder(db, orderId);
}

async function closeSessionQuietly(stripe: StripeClient, sessionId: string, logger: Logger): Promise<void> {
  try {
    await stripe.expireCheckoutSession(sessionId);
  } catch (error) {
    // The sweep cannot reach a session the order does not record; Stripe ends it after SESSION_MINUTES, and a
    // payment for it would arrive as payment_after_close (refund_needed).
    logger.error(
      { session: sessionId, stripeStatus: error instanceof StripeError ? error.status : undefined },
      'could not expire a Stripe session that must not be paid',
    );
  }
}

/** What Stripe says about a session once the shop has tried to end it. */
type Closure =
  { state: 'closed'; missing: boolean } | { state: 'paid'; session: CheckoutSession } | { state: 'processing' };

/**
 * Ends a session at Stripe and reports its final state. Stripe only expires open sessions, and an expired session
 * cannot be paid, so 'closed' means no payment can arrive for it. 'paid' means the shopper paid first. A session
 * Stripe does not know (404: another account's key, or the mock restarted) can never be paid either.
 */
async function closeAtStripe(stripe: StripeClient, sessionId: string): Promise<Closure> {
  try {
    await stripe.expireCheckoutSession(sessionId);
    return { state: 'closed', missing: false };
  } catch (error) {
    if (error instanceof StripeError && error.status === 404) return { state: 'closed', missing: true };
    // Any other refusal is checked against the session itself, never assumed to mean "already closed".
    if (!(error instanceof StripeError) || error.status !== 400) throw error;
  }
  let session: CheckoutSession;
  try {
    session = await stripe.retrieveCheckoutSession(sessionId);
  } catch (error) {
    if (error instanceof StripeError && error.status === 404) return { state: 'closed', missing: true };
    throw error;
  }
  if (session.status === 'expired') return { state: 'closed', missing: false };
  if (session.status === 'complete') {
    return session.payment_status === 'paid' ? { state: 'paid', session } : { state: 'processing' };
  }
  throw new Error(`Stripe refused to expire session ${sessionId}, which is still open`);
}

/** Records a payment found by asking Stripe (the webhook for it is late or lost). */
async function settleFromStripe(db: Db, orderId: string, session: CheckoutSession, via: string): Promise<string> {
  return inTransaction(db, async (client) => {
    const order = await lockOrder(client, orderId);
    if (!order || order.checkout_session_id !== session.id) return 'ignored';
    return settleLocked(client, order, session, { via, session: session.id });
  });
}

/** The shopper changed their mind: end the payment link at Stripe first, so it cannot be paid, then release. */
export async function cancelCheckout(
  db: Db,
  stripe: StripeClient,
  orderId: string,
  logger: Logger,
): Promise<OrderView> {
  const order = await getOrder(db, orderId);
  if (order.status === 'paid') {
    throw new AppError('already_paid', `Order ${order.number} is paid, so it cannot be cancelled here.`);
  }
  if (order.status !== 'awaiting_payment') {
    throw new AppError('order_closed', `Order ${order.number} is already ${order.status}; nothing to cancel.`, {
      status: order.status,
    });
  }
  // From here on, whichever path releases the hold (this one, the webhook, the sweep) records it as cancelled.
  await inTransaction(db, async (client) => {
    const { rowCount } = await client.query(
      `UPDATE orders SET cancel_requested_at = now()
        WHERE id = $1 AND status = 'awaiting_payment' AND cancel_requested_at IS NULL`,
      [orderId],
    );
    if (rowCount === 1) await addEvent(client, orderId, 'cancel_requested');
  });

  const sessionId = await sessionIdOf(db, orderId);
  if (sessionId) {
    let closure: Closure;
    try {
      closure = await closeAtStripe(stripe, sessionId);
    } catch (error) {
      logger.warn({ orderId, stripeStatus: error instanceof StripeError ? error.status : undefined }, 'cancel failed');
      throw new AppError(
        'payment_unavailable',
        `The payment provider could not be reached to stop the payment link, so order ${order.number} is still ` +
          'open. Try cancel_checkout again in a minute.',
      );
    }
    if (closure.state === 'paid') {
      await settleFromStripe(db, orderId, closure.session, 'cancel');
      throw new AppError('already_paid', `Order ${order.number} was paid a moment ago, so it was not cancelled.`);
    }
    if (closure.state === 'processing') {
      throw new AppError(
        'already_paid',
        `The payment for order ${order.number} is being processed; it cannot be cancelled.`,
      );
    }
  }
  // No session yet (a checkout still being set up): attachPayment sees the order closed and ends its session.
  await releaseOrder(db, orderId, 'cancelled', { reason: 'shopper' });
  return getOrder(db, orderId);
}

/**
 * Runs every SWEEP_INTERVAL_MS. Finds holds that ran out, ends their Stripe sessions and gives the stock back.
 *
 * Each order is claimed by pushing its next_sweep_at forward first (SKIP LOCKED, so several instances share the
 * work), with a backoff that doubles up to an hour. An order Stripe cannot settle yet therefore goes to the back
 * of the queue instead of blocking newer ones, and one failing order does not stop the rest. A payment whose
 * webhook never came is found here too: Stripe reports the session paid, and the order is settled from that.
 */
export async function sweepExpired(db: Db, stripe: StripeClient, logger: Logger, batch = 50): Promise<number> {
  const { rows } = await db.query<{ id: string; checkout_session_id: string | null; sweep_attempts: number }>(
    `UPDATE orders o
        SET sweep_attempts = o.sweep_attempts + 1,
            next_sweep_at = now() + least(interval '1 hour', interval '30 seconds' * power(2, least(o.sweep_attempts, 7)))
      WHERE o.id IN (SELECT id FROM orders
                      WHERE status = 'awaiting_payment' AND next_sweep_at <= now()
                      ORDER BY next_sweep_at LIMIT $1
                      FOR UPDATE SKIP LOCKED)
      RETURNING o.id, o.checkout_session_id, o.sweep_attempts`,
    [batch],
  );
  let released = 0;
  for (const order of rows) {
    try {
      const closure: Closure = order.checkout_session_id
        ? await closeAtStripe(stripe, order.checkout_session_id)
        : { state: 'closed', missing: false };
      if (closure.state === 'closed') {
        const detail = closure.missing
          ? { reason: 'hold_timeout', session: 'missing_at_stripe' }
          : { reason: 'hold_timeout' };
        if (await releaseOrder(db, order.id, 'expired', detail)) released += 1;
      } else if (closure.state === 'paid') {
        const outcome = await settleFromStripe(db, order.id, closure.session, 'sweep');
        logger.info({ orderId: order.id, outcome }, 'hold ran out but Stripe reports it paid; settled from Stripe');
      } else {
        logger.info({ orderId: order.id }, 'hold ran out while a payment is processing; will look again');
      }
    } catch (error) {
      // Logged loudly once, then quietly: the backoff keeps retrying for as long as it takes.
      const fields = {
        orderId: order.id,
        attempts: order.sweep_attempts,
        stripeStatus: error instanceof StripeError ? error.status : undefined,
        err: error instanceof StripeError ? undefined : error,
      };
      if (order.sweep_attempts === 5) logger.error(fields, 'an expired hold still cannot be released; check Stripe');
      else logger.warn(fields, 'could not release an expired hold; will retry');
    }
  }
  return released;
}

interface OrderRow {
  id: string;
  number: string;
  status: OrderStatus;
  email: string;
  subtotal_cents: number;
  shipping_cents: number;
  total_cents: number;
  hold_expires_at: Date;
  payment_url: string | null;
  created_at: Date;
  paid_at: Date | null;
  closed_at: Date | null;
  lines: OrderView['lines'];
}

export async function getOrder(db: Queryable, orderId: string): Promise<OrderView> {
  const { rows } = await db.query<OrderRow>(
    `SELECT o.id, o.number, o.status, o.email, o.subtotal_cents, o.shipping_cents, o.total_cents,
            o.hold_expires_at, o.payment_url, o.created_at, o.paid_at, o.closed_at,
            (SELECT json_agg(json_build_object('sku', i.sku, 'productName', i.product_name,
                                               'variantLabel', i.variant_label,
                                               'unitPriceCents', i.unit_price_cents, 'quantity', i.quantity)
                             ORDER BY i.sku)
               FROM order_items i WHERE i.order_id = o.id) AS lines
       FROM orders o WHERE o.id = $1`,
    [orderId],
  );
  const row = rows[0];
  if (!row) throw notFound('There is no such order. start_checkout returns an order_ref.');
  const iso = (date: Date | null): string | null => date?.toISOString().replace(/\.\d{3}Z$/, 'Z') ?? null;
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    email: row.email,
    lines: row.lines,
    subtotalCents: row.subtotal_cents,
    shippingCents: row.shipping_cents,
    totalCents: row.total_cents,
    holdExpiresAt: iso(row.hold_expires_at) ?? '',
    // A link is only useful while the order can still be paid.
    paymentUrl: row.status === 'awaiting_payment' ? row.payment_url : null,
    createdAt: iso(row.created_at) ?? '',
    paidAt: iso(row.paid_at),
    closedAt: iso(row.closed_at),
  };
}

async function sessionIdOf(db: Queryable, orderId: string): Promise<string | null> {
  const { rows } = await db.query<{ checkout_session_id: string | null }>(
    'SELECT checkout_session_id FROM orders WHERE id = $1',
    [orderId],
  );
  return rows[0]?.checkout_session_id ?? null;
}
