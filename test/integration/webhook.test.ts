import type { Client } from '@modelcontextprotocol/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { releaseOrder } from '../../src/shop/orders.js';
import { signPayload } from '../../src/stripe/signature.js';
import {
  call,
  cartWith,
  checkoutInChat,
  data,
  freshSku,
  startHarness,
  stock,
  STRIPE_WEBHOOK_SECRET,
  type Harness,
} from '../support/harness.js';

let h: Harness;
let client: Client;

// The teardown is registered only once the harness exists, and runs even if a later hook fails.
beforeAll(async () => {
  h = await startHarness();
  return () => h.close();
});
beforeAll(async () => {
  client = await h.connect();
});

interface OpenOrder {
  order_ref: string;
  number: string;
  payment_url: string;
  id: string;
  sessionId: string;
  cartId: string;
  sku: string;
}

/** A checkout of its own variant, so each test sees only its own stock. */
async function openOrder(quantity: number, options: { stock?: number; priceCents?: number } = {}): Promise<OpenOrder> {
  const sku = await freshSku(h, { stock: options.stock ?? 5, priceCents: options.priceCents ?? 20_000 });
  const cartId = await cartWith(client, [[sku, quantity]]);
  const order = data(await checkoutInChat(client, cartId, 'w@example.org')).order as OpenOrder;
  const { rows } = await h.db.query<{ id: string; checkout_session_id: string }>(
    'SELECT id, checkout_session_id FROM orders WHERE number = $1',
    [order.number],
  );
  return { ...order, id: rows[0]?.id ?? '', sessionId: rows[0]?.checkout_session_id ?? '', cartId, sku };
}

function post(body: string, signature?: string): Promise<Response> {
  return fetch(`${h.shopUrl}/webhooks/stripe`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(signature ? { 'stripe-signature': signature } : {}) },
    body,
  });
}

const now = (): number => Math.floor(Date.now() / 1000);
const eventId = (): string => `evt_test_${now()}${Math.random().toString(36).slice(2)}`;

function event(
  type: string,
  order: { id: string; sessionId: string },
  session: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    id: eventId(),
    object: 'event',
    type,
    created: now(),
    livemode: false,
    ...extra,
    data: {
      object: {
        id: order.sessionId,
        object: 'checkout.session',
        status: 'complete',
        payment_status: 'paid',
        currency: 'usd',
        client_reference_id: order.id,
        metadata: { order_id: order.id },
        payment_intent: 'pi_test_forged',
        ...session,
      },
    },
  });
}

const paidEvent = (order: { id: string; sessionId: string }, amount: number) =>
  event('checkout.session.completed', order, { amount_total: amount });

async function deliver(body: string): Promise<{ status: number; outcome?: string; error?: string }> {
  const response = await post(body, signPayload(body, STRIPE_WEBHOOK_SECRET, now()));
  return { status: response.status, ...((await response.json()) as { outcome?: string; error?: string }) };
}

async function status(orderRef: string): Promise<string> {
  return data(await call(client, 'order_status', { order_ref: orderRef })).order.status;
}

async function orderRow(id: string) {
  const { rows } = await h.db.query<{ status: string; refund_needed: boolean }>(
    'SELECT status, refund_needed FROM orders WHERE id = $1',
    [id],
  );
  return rows[0];
}

describe('Stripe webhook: what is accepted', () => {
  it('refuses events without a valid, recent signature and changes nothing', async () => {
    const order = await openOrder(1);
    const body = paidEvent(order, 20_000);
    const refused = [
      await post(body),
      await post(body, signPayload(body, 'whsec_wrongsecret0123456789', now())),
      await post(body, signPayload(body, STRIPE_WEBHOOK_SECRET, now() - 301)),
      await post(
        body.replace('"amount_total":20000', '"amount_total":20001'),
        signPayload(body, STRIPE_WEBHOOK_SECRET, now()),
      ),
    ];
    expect(refused.map((response) => response.status)).toEqual([400, 400, 400, 400]);
    for (const response of refused) expect(await response.json()).toEqual({ error: 'invalid_signature' });
    expect(await status(order.order_ref)).toBe('awaiting_payment');
  });

  it('refuses signed bodies that are not Stripe events, and live-mode events', async () => {
    const order = await openOrder(1);
    expect(await deliver('not json')).toMatchObject({ status: 400, error: 'invalid_json' });
    expect(await deliver('{"id":"evt_1","object":"event"}')).toMatchObject({ status: 400, error: 'not_an_event' });
    expect(
      await deliver(event('checkout.session.completed', order, { amount_total: 20_000 }, { livemode: true })),
    ).toMatchObject({ status: 400, error: 'livemode_not_accepted' });
    expect(await status(order.order_ref)).toBe('awaiting_payment');
  });

  it('refuses a body over 256 kB before reading it', async () => {
    const body = JSON.stringify({ padding: 'x'.repeat(300_000) });
    const response = await post(body, signPayload(body, STRIPE_WEBHOOK_SECRET, now()));
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'too_large' });
  });

  it('acknowledges event types it does not handle, once', async () => {
    const order = await openOrder(1);
    const body = event('customer.created', order);
    expect(await deliver(body)).toMatchObject({ status: 200, outcome: 'ignored' });
    expect(await deliver(body)).toMatchObject({ status: 200, outcome: 'duplicate' });
    expect(
      await deliver(
        event(
          'checkout.session.completed',
          { id: '00000000-0000-4000-8000-000000000000', sessionId: 'cs_test_x' },
          { amount_total: 1 },
        ),
      ),
    ).toMatchObject({ status: 200, outcome: 'ignored' });
  });
});

describe('Stripe webhook: payments', () => {
  it('applies a redelivered event once', async () => {
    const order = await openOrder(2);
    await h.pay(order.payment_url);
    const paid = h.mock.events.find(
      (item) => item.type === 'checkout.session.completed' && item.body.includes(order.sessionId),
    );
    if (!paid) throw new Error('no event');
    for (let i = 0; i < 3; i += 1) {
      await fetch(`${h.stripeUrl}/test/events/${paid.id}/resend`, { method: 'POST' });
    }
    await h.mock.idle();
    expect(paid.deliveries.map((delivery) => delivery.status)).toEqual([200, 200, 200, 200]);
    expect(await stock(h, order.sku)).toEqual({ onHand: 3, reserved: 0 });
    const { rows } = await h.db.query(`SELECT 1 FROM order_events WHERE order_id = $1 AND type = 'paid'`, [order.id]);
    expect(rows).toHaveLength(1);
  });

  it('answers the same event delivered concurrently with exactly one effect', async () => {
    const order = await openOrder(1);
    const body = paidEvent(order, 20_000);
    const signature = signPayload(body, STRIPE_WEBHOOK_SECRET, now());
    const responses = await Promise.all(Array.from({ length: 8 }, () => post(body, signature)));
    const outcomes = await Promise.all(
      responses.map(async (response) => ((await response.json()) as { outcome: string }).outcome),
    );
    expect(outcomes.filter((outcome) => outcome === 'paid')).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === 'duplicate')).toHaveLength(7);
    expect(await stock(h, order.sku)).toEqual({ onHand: 4, reserved: 0 });
  });

  it('cancels and flags a refund when the amount paid is not the order total', async () => {
    const order = await openOrder(1);
    expect(await deliver(paidEvent(order, 1))).toMatchObject({ outcome: 'amount_mismatch' });
    expect(await orderRow(order.id)).toEqual({ status: 'cancelled', refund_needed: true });
    expect(await stock(h, order.sku)).toEqual({ onHand: 5, reserved: 0 });
    // The runbook's refund query finds it, with the payment to refund.
    const { rows } = await h.db.query<{ type: string; payment_intent: string | null }>(
      `SELECT e.type, e.detail->>'payment_intent' AS payment_intent
         FROM orders o JOIN order_events e ON e.order_id = o.id
        WHERE o.id = $1 AND o.refund_needed AND e.type IN ('payment_after_close', 'amount_mismatch')`,
      [order.id],
    );
    expect(rows).toEqual([{ type: 'amount_mismatch', payment_intent: expect.stringMatching(/^pi_/) }]);
  });

  it('flags a refund for a payment on a session the order never handed out', async () => {
    const order = await openOrder(1);
    expect(
      await deliver(event('checkout.session.completed', { id: order.id, sessionId: 'cs_test_someoneelse' })),
    ).toMatchObject({ outcome: 'refund_needed' });
    expect(await orderRow(order.id)).toEqual({ status: 'awaiting_payment', refund_needed: true });
    // An unpaid event for a foreign session changes nothing.
    const other = await openOrder(1);
    expect(
      await deliver(
        event(
          'checkout.session.expired',
          { id: other.id, sessionId: 'cs_test_other' },
          {
            status: 'expired',
            payment_status: 'unpaid',
          },
        ),
      ),
    ).toMatchObject({ outcome: 'ignored' });
    expect(await orderRow(other.id)).toEqual({ status: 'awaiting_payment', refund_needed: false });
  });

  it('releases the hold when a delayed payment fails', async () => {
    const order = await openOrder(2);
    const body = event('checkout.session.async_payment_failed', order, { payment_status: 'unpaid' });
    expect(await deliver(body)).toMatchObject({ outcome: 'payment_failed' });
    expect(await status(order.order_ref)).toBe('cancelled');
    expect(await stock(h, order.sku)).toEqual({ onHand: 5, reserved: 0 });
    expect(await deliver(event('checkout.session.expired', order, { status: 'expired' }))).toMatchObject({
      outcome: 'already_settled',
    });
  });

  it('waits for a delayed payment that completed unpaid, then settles when it succeeds', async () => {
    const order = await openOrder(1);
    expect(await deliver(event('checkout.session.completed', order, { payment_status: 'unpaid' }))).toMatchObject({
      outcome: 'ignored',
    });
    expect(await status(order.order_ref)).toBe('awaiting_payment');
    expect(
      await deliver(event('checkout.session.async_payment_succeeded', order, { amount_total: 20_000 })),
    ).toMatchObject({ outcome: 'paid' });
    expect(await status(order.order_ref)).toBe('paid');
  });
});

describe('Stripe webhook: payments that arrive after the hold ended', () => {
  it('takes the stock again for a payment that arrives after the hold was released', async () => {
    const order = await openOrder(1);
    await releaseOrder(h.appDb, order.id, 'expired', { reason: 'test' });
    expect(await deliver(paidEvent(order, 20_000))).toMatchObject({ outcome: 'paid_after_close' });
    expect(await status(order.order_ref)).toBe('paid');
    expect(await stock(h, order.sku)).toEqual({ onHand: 4, reserved: 0 });
  });

  it('does the same after a cancel, and closes the cart again', async () => {
    const order = await openOrder(1);
    data(await call(client, 'cancel_checkout', { order_ref: order.order_ref }));
    await h.mock.idle();
    expect(data(await call(client, 'view_cart', { cart_id: order.cartId })).at_checkout).toBe(false);
    expect(await deliver(paidEvent(order, 20_000))).toMatchObject({ outcome: 'paid_after_close' });
    expect(await status(order.order_ref)).toBe('paid');
    const cart = data(await call(client, 'view_cart', { cart_id: order.cartId }));
    expect(cart.at_checkout).toBe(true);
  });

  it('records a refund to make when a late payment finds the stock gone', async () => {
    const order = await openOrder(2, { stock: 2 });
    await releaseOrder(h.appDb, order.id, 'expired', { reason: 'test' });
    // Someone else buys the last two.
    await h.db.query('UPDATE variants SET reserved = 2 WHERE sku = $1', [order.sku]);
    expect(await deliver(paidEvent(order, 40_000))).toMatchObject({ outcome: 'refund_needed' });
    expect(await orderRow(order.id)).toEqual({ status: 'expired', refund_needed: true });
    expect(await stock(h, order.sku)).toEqual({ onHand: 2, reserved: 2 });
    const { rows } = await h.db.query<{ detail: { refund_needed: boolean } }>(
      `SELECT detail FROM order_events WHERE order_id = $1 AND type = 'payment_after_close'`,
      [order.id],
    );
    expect(rows[0]?.detail.refund_needed).toBe(true);
  });
});
