import type { Client } from '@modelcontextprotocol/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { sweepExpired } from '../../src/shop/checkout.js';
import {
  call,
  cartWith,
  checkoutInChat,
  data,
  endHold,
  freshSku,
  sessionOf,
  startHarness,
  stock,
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

async function openOrder(quantity = 1) {
  const sku = await freshSku(h, { stock: 4 });
  const cartId = await cartWith(client, [[sku, quantity]]);
  const order = data(await checkoutInChat(client, cartId, 's@example.org')).order as {
    order_ref: string;
    number: string;
    payment_url: string;
  };
  return { ...order, sku, cartId, session: sessionOf(h, order.payment_url) };
}

const sweep = () => sweepExpired(h.appDb, h.deps.stripe, h.logger);
const statusOf = async (orderRef: string): Promise<string> =>
  data(await call(client, 'order_status', { order_ref: orderRef })).order.status;

async function sweepState(number: string) {
  const { rows } = await h.db.query<{ attempts: number; later: boolean }>(
    'SELECT sweep_attempts AS attempts, next_sweep_at > now() AS later FROM orders WHERE number = $1',
    [number],
  );
  return rows[0];
}

describe('expiry sweep', () => {
  it('leaves holds that have not run out alone', async () => {
    const order = await openOrder();
    expect(await sweep()).toBe(0);
    expect(await statusOf(order.order_ref)).toBe('awaiting_payment');
    expect(await sweepState(order.number)).toEqual({ attempts: 0, later: true });
  });

  it('expires the payment link at Stripe, then releases the stock and reopens the cart', async () => {
    const order = await openOrder(2);
    expect(await stock(h, order.sku)).toEqual({ onHand: 4, reserved: 2 });
    await endHold(h, order.number);

    // Ending the session makes Stripe send an expired event too; whichever of the two comes first releases it.
    await sweep();
    await h.mock.idle();
    expect(order.session.status).toBe('expired');
    expect(await statusOf(order.order_ref)).toBe('expired');
    expect(await stock(h, order.sku)).toEqual({ onHand: 4, reserved: 0 });
    // The cart can be checked out again.
    expect(data(await checkoutInChat(client, order.cartId, 's@example.org')).status).toBe('awaiting_payment');
  });

  it('settles from Stripe a payment whose webhook never came', async () => {
    const order = await openOrder();
    Object.assign(order.session, { status: 'complete', payment_status: 'paid', payment_intent: 'pi_test_lost' });
    await endHold(h, order.number);

    expect(await sweep()).toBe(0);
    expect(await statusOf(order.order_ref)).toBe('paid');
    expect(await stock(h, order.sku)).toEqual({ onHand: 3, reserved: 0 });
  });

  it('releases an order whose session Stripe does not know', async () => {
    const order = await openOrder();
    h.mock.sessions.delete(order.session.id);
    await endHold(h, order.number);

    expect(await sweep()).toBe(1);
    expect(await statusOf(order.order_ref)).toBe('expired');
    const { rows } = await h.db.query<{ detail: { session?: string } }>(
      `SELECT e.detail FROM order_events e JOIN orders o ON o.id = e.order_id
        WHERE o.number = $1 AND e.type = 'expired'`,
      [order.number],
    );
    expect(rows[0]?.detail.session).toBe('missing_at_stripe');
  });

  it('releases an order that never got a payment link', async () => {
    const order = await openOrder();
    await h.db.query('UPDATE orders SET checkout_session_id = NULL, payment_url = NULL WHERE number = $1', [
      order.number,
    ]);
    await endHold(h, order.number);
    expect(await sweep()).toBe(1);
    expect(await statusOf(order.order_ref)).toBe('expired');
    expect(await stock(h, order.sku)).toEqual({ onHand: 4, reserved: 0 });
  });

  it('puts an order whose payment is still processing at the back of the queue, without blocking others', async () => {
    const processing = await openOrder();
    Object.assign(processing.session, { status: 'complete', payment_status: 'unpaid' });
    const plain = await openOrder();
    await endHold(h, processing.number);
    await endHold(h, plain.number);

    await sweep();
    await h.mock.idle();
    expect(await statusOf(plain.order_ref)).toBe('expired');
    expect(await statusOf(processing.order_ref)).toBe('awaiting_payment');
    expect(await sweepState(processing.number)).toEqual({ attempts: 1, later: true });
    // Not picked up again until its backoff ends.
    expect(await sweep()).toBe(0);
    expect(await sweepState(processing.number)).toEqual({ attempts: 1, later: true });
  });

  it('keeps going when Stripe fails, and retries the order later', async () => {
    const order = await openOrder();
    await endHold(h, order.number);
    await fetch(`${h.stripeUrl}/test/faults`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"status":503,"count":3}',
    });
    expect(await sweep()).toBe(0);
    expect(await statusOf(order.order_ref)).toBe('awaiting_payment');
    expect(await sweepState(order.number)).toEqual({ attempts: 1, later: true });

    await endHold(h, order.number);
    await sweep();
    await h.mock.idle();
    expect(await statusOf(order.order_ref)).toBe('expired');
  });

  it('lets two sweepers (and Stripe’s events) run at once without releasing anything twice', async () => {
    const orders = await Promise.all(Array.from({ length: 6 }, () => openOrder()));
    for (const order of orders) await endHold(h, order.number);
    await Promise.all([sweep(), sweep()]);
    await h.mock.idle();
    for (const order of orders) expect(await stock(h, order.sku)).toEqual({ onHand: 4, reserved: 0 });
    const { rows } = await h.db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM order_events e JOIN orders o ON o.id = e.order_id
        WHERE o.number = ANY($1) AND e.type = 'expired'`,
      [orders.map((order) => order.number)],
    );
    expect(rows[0]?.n).toBe(6);
  });
});
