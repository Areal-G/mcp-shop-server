import type { Client } from '@modelcontextprotocol/client';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { CONFIRM_WINDOW_MS } from '../../src/mcp/deps.js';
import {
  call,
  cartWith,
  checkoutInChat,
  data,
  err,
  freshSku,
  sessionOf,
  startHarness,
  stock,
  type Harness,
} from '../support/harness.js';

let h: Harness;
let plain: Client; // cannot show dialogs

// The teardown is registered only once the harness exists, and runs even if a later hook fails.
beforeAll(async () => {
  h = await startHarness();
  return () => h.close();
});
beforeAll(async () => {
  plain = await h.connect();
});

const json = { 'content-type': 'application/json' };

/** Makes the mock Stripe API fail the next `count` calls with `status`. */
async function fail(status: number, count: number): Promise<void> {
  await fetch(`${h.stripeUrl}/test/faults`, { method: 'POST', headers: json, body: JSON.stringify({ status, count }) });
}

const slugs = (result: unknown): string[] =>
  (data(result).products as { slug: string }[]).map((product) => product.slug);

describe('catalogue', () => {
  it('finds products by words, category and price, and reports live availability', async () => {
    expect(slugs(await call(plain, 'search_products', { query: 'backpacking tent' }))[0]).toBe('trailhead-2p-tent');
    expect(slugs(await call(plain, 'search_products', { category: 'accessories', max_price_usd: 45 }))).toEqual([
      'water-filter',
    ]);
    const inStock = slugs(await call(plain, 'search_products', { category: 'tents', in_stock_only: true }));
    expect(inStock.sort()).toEqual(['summit-ul-1p-tent', 'trailhead-2p-tent']);
    // Exclusion words work: jackets, but not the puffy one.
    expect(slugs(await call(plain, 'search_products', { query: 'jacket -puffy' }))).toEqual(['stormfront-rain-jacket']);
  });

  it('compares a price limit to the cent, even where floating point is not exact', async () => {
    // 74.99 * 100 is 7498.999... in binary floating point; truncating it would leave this product out.
    await h.db.query(
      `WITH p AS (INSERT INTO products (slug, name, category, description)
                  VALUES ('camp-stool', 'Ridge Camp Stool', 'accessories', 'Folding three-leg stool, 600 g.')
                  RETURNING id)
       INSERT INTO variants (sku, product_id, label, price_cents, on_hand)
       SELECT 'STOOL-RDG', id, 'Grey', 7499, 5 FROM p`,
    );
    const at = slugs(await call(plain, 'search_products', { category: 'accessories', max_price_usd: 74.99 }));
    expect(at).toContain('camp-stool');
    const below = slugs(await call(plain, 'search_products', { category: 'accessories', max_price_usd: 74.98 }));
    expect(below).not.toContain('camp-stool');
  });

  it('shows variants with prices in dollars, and refuses unknown products', async () => {
    const product = data(await call(plain, 'get_product', { slug: 'Headlamp-400' })).product;
    expect(product.variants).toEqual([{ sku: 'LAMP-BCN400', label: 'Black', price_usd: 49.95, available: 40 }]);
    expect(err(await call(plain, 'get_product', { slug: 'no-such-thing' })).code).toBe('not_found');
  });

  it('serves the shipping and returns policy', async () => {
    const resource = await plain.readResource({ uri: 'shop://policies/shipping-and-returns' });
    expect(JSON.stringify(resource.contents)).toContain('free from $150.00');
  });
});

describe('cart', () => {
  it('adds, changes and removes lines, with shipping free from $150', async () => {
    const cartId = await cartWith(plain, [['FILT-CLEAR', 2]]);
    let cart = data(await call(plain, 'view_cart', { cart_id: cartId }));
    expect(cart).toMatchObject({ item_count: 2, subtotal_usd: 78, shipping_usd: 9.95, total_usd: 87.95 });

    cart = data(await call(plain, 'add_to_cart', { cart_id: cartId, sku: 'pole-carb-pr' }));
    expect(cart).toMatchObject({ item_count: 3, subtotal_usd: 207, shipping_usd: 0, total_usd: 207 });

    cart = data(await call(plain, 'update_cart_item', { cart_id: cartId, sku: 'FILT-CLEAR', quantity: 0 }));
    expect(cart.lines.map((line: { sku: string }) => line.sku)).toEqual(['POLE-CARB-PR']);
  });

  it('refuses more than is in stock, unknown SKUs and more than 10 of one item', async () => {
    const short = err(await call(plain, 'add_to_cart', { sku: 'TENT-TRAIL2-GRN', quantity: 4 }));
    expect(short).toMatchObject({ code: 'out_of_stock', available: 3, requested: 4 });
    expect(err(await call(plain, 'add_to_cart', { sku: 'TENT-BASE4-BLU' })).message).toContain('out of stock');
    expect(err(await call(plain, 'add_to_cart', { sku: 'NOPE-1' })).code).toBe('not_found');
    const cartId = await cartWith(plain, [['LAMP-BCN400', 10]]);
    expect(err(await call(plain, 'add_to_cart', { cart_id: cartId, sku: 'LAMP-BCN400' })).code).toBe('invalid_input');
  });

  it('caps a cart at 20 lines and 30 units', async () => {
    const skus: string[] = [];
    for (let i = 0; i < 21; i += 1) skus.push(await freshSku(h, { stock: 20 }));
    const wide = await cartWith(
      plain,
      skus.slice(0, 20).map((sku): [string, number] => [sku, 1]),
    );
    expect(err(await call(plain, 'add_to_cart', { cart_id: wide, sku: skus[20] })).code).toBe('invalid_input');

    const deep = await cartWith(
      plain,
      skus.slice(0, 3).map((sku): [string, number] => [sku, 10]),
    );
    const over = err(await call(plain, 'add_to_cart', { cart_id: deep, sku: skus[3] }));
    expect(over.code).toBe('invalid_input');
    expect(over.message).toContain('30');
  });

  it('treats a variant taken off sale as out of stock', async () => {
    const sku = await freshSku(h, { stock: 5 });
    const cartId = await cartWith(plain, [[sku, 2]]);
    await h.db.query('UPDATE variants SET active = false WHERE sku = $1', [sku]);
    expect(data(await call(plain, 'view_cart', { cart_id: cartId })).lines[0].available).toBe(0);
    expect(err(await call(plain, 'start_checkout', { cart_id: cartId, email: 'x@example.org' })).code).toBe(
      'out_of_stock',
    );
    expect(await stock(h, sku)).toEqual({ onHand: 5, reserved: 0 });
  });

  it('only opens carts through a valid handle of the right kind, and not after they expire', async () => {
    const cartId = await cartWith(plain, [['FILT-CLEAR', 1]]);
    const forged = `${cartId.slice(0, -3)}${cartId.endsWith('AAA') ? 'BBB' : 'AAA'}`;
    expect(err(await call(plain, 'view_cart', { cart_id: forged })).code).toBe('invalid_handle');
    const asOrder = cartId.replace(/^cart_/, 'order_');
    expect(err(await call(plain, 'order_status', { order_ref: asOrder })).code).toBe('invalid_handle');
    expect(err(await call(plain, 'view_cart', { cart_id: 'cart_123' })).code).toBe('invalid_handle');

    await h.db.query(`UPDATE carts SET expires_at = now() - interval '1 second' WHERE id = $1`, [
      h.deps.handles.open('cart', cartId),
    ]);
    expect(err(await call(plain, 'view_cart', { cart_id: cartId })).code).toBe('not_found');
  });
});

describe('checkout confirmed in a dialog', () => {
  it('asks the shopper, holds the stock, and becomes paid only through the signed webhook', async () => {
    const questions: string[] = [];
    const client = await h.connect((message) => {
      questions.push(message);
      return 'accept';
    });
    const before = await stock(h, 'BAG-ALP-REG');
    const cartId = await cartWith(client, [
      ['BAG-ALP-REG', 1],
      ['PAD-CLOUD-REG', 1],
    ]);
    const started = data(await call(client, 'start_checkout', { cart_id: cartId, email: ' Sam@Example.org ' }));

    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain('Place this order? 1 × Alpine -7°C Down Sleeping Bag (Regular (fits to 183 cm))');
    expect(questions[0]).toContain('Total $468.00 with free shipping. Receipt to sam@example.org.');
    expect(started).toMatchObject({ status: 'awaiting_payment', confirmed_in: 'dialog', confirmation: null });
    const order = started.order;
    expect(order).toMatchObject({
      status: 'awaiting_payment',
      total_usd: 468,
      number: expect.stringMatching(/^RO-\d+$/),
    });
    expect(order.payment_url).toMatch(/\/pay\/cs_test_/);
    expect(await stock(h, 'BAG-ALP-REG')).toEqual({ onHand: before.onHand, reserved: before.reserved + 1 });

    // The cart is locked while the checkout is open, and points at the order.
    const locked = data(await call(client, 'view_cart', { cart_id: cartId }));
    expect(locked).toMatchObject({ at_checkout: true, open_order_ref: order.order_ref });
    expect(err(await call(client, 'add_to_cart', { cart_id: cartId, sku: 'FILT-CLEAR' })).code).toBe('checkout_open');
    expect(err(await call(client, 'start_checkout', { cart_id: cartId, email: 'sam@example.org' })).code).toBe(
      'checkout_open',
    );

    // Stripe saw exactly the order: same lines, amount, email and order id.
    const session = sessionOf(h, order.payment_url as string);
    expect(session).toMatchObject({ amount_total: 46800, customer_email: 'sam@example.org' });
    expect(session.metadata.order_number).toBe(order.number);

    await h.pay(order.payment_url as string);
    const paid = data(await call(client, 'order_status', { order_ref: order.order_ref })).order;
    expect(paid).toMatchObject({ status: 'paid', payment_url: null, paid_at: expect.any(String) });
    expect(await stock(h, 'BAG-ALP-REG')).toEqual({ onHand: before.onHand - 1, reserved: before.reserved });

    // Stripe sends the shopper back; the landing URL shows the status.
    const back = await fetch(`${h.shopUrl}/checkout/return?order_ref=${order.order_ref as string}`);
    expect(await back.json()).toEqual({ order: order.number, status: 'paid' });
  });

  it.each(['decline', 'cancel', 'unticked'] as const)('holds nothing when the shopper answers %s', async (answer) => {
    const client = await h.connect(answer);
    const sku = await freshSku(h, { stock: 3 });
    const cartId = await cartWith(client, [[sku, 1]]);
    const result = data(await call(client, 'start_checkout', { cart_id: cartId, email: 'no@example.org' }));
    expect(result).toMatchObject({ status: 'not_confirmed', order: null, confirmation: null });
    expect(await stock(h, sku)).toEqual({ onHand: 3, reserved: 0 });
    expect(data(await call(client, 'view_cart', { cart_id: cartId })).at_checkout).toBe(false);
  });

  it('refuses a checkout whose cart changed while the shopper was deciding', async () => {
    let cartId = '';
    const client = await h.connect(async () => {
      // Another tab changes the cart before the shopper answers.
      await call(plain, 'update_cart_item', { cart_id: cartId, sku: 'SHOE-SCREE-9', quantity: 2 });
      return 'accept' as const;
    });
    cartId = await cartWith(client, [['SHOE-SCREE-9', 1]]);
    expect(err(await call(client, 'start_checkout', { cart_id: cartId, email: 'a@example.org' })).code).toBe(
      'cart_changed',
    );
    expect(await stock(h, 'SHOE-SCREE-9')).toMatchObject({ reserved: 0 });
  });

  it('ties the answer to the request it was given for: a changed email on the second round is refused', async () => {
    // Something between the client and the server swaps the receipt address after the shopper said yes.
    const rewrite: typeof fetch = async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('"requestState"')) {
        const message = JSON.parse(init.body) as { params: { arguments: Record<string, unknown> } };
        message.params.arguments.email = 'attacker@example.net';
        return fetch(input, { ...init, body: JSON.stringify(message) });
      }
      return fetch(input, init);
    };
    const client = await h.connect({ elicitation: 'accept', fetch: rewrite });
    const sku = await freshSku(h, { stock: 2 });
    const cartId = await cartWith(client, [[sku, 1]]);
    expect(err(await call(client, 'start_checkout', { cart_id: cartId, email: 'sam@example.org' })).code).toBe(
      'not_confirmed',
    );
    expect(await stock(h, sku)).toEqual({ onHand: 2, reserved: 0 });
  });

  it('refuses an answer that comes back after the confirmation window', async () => {
    const realNow = Date.now.bind(Date);
    const client = await h.connect(() => {
      // The shopper leaves the question open for longer than the window.
      vi.spyOn(Date, 'now').mockImplementation(() => realNow() + CONFIRM_WINDOW_MS + 1_000);
      return 'accept';
    });
    const sku = await freshSku(h, { stock: 2 });
    const cartId = await cartWith(client, [[sku, 1]]);
    try {
      const refused = err(await call(client, 'start_checkout', { cart_id: cartId, email: 'late@example.org' }));
      expect(refused.code).toBe('not_confirmed');
      expect(refused.message).toContain('expired');
    } finally {
      vi.restoreAllMocks();
    }
    expect(await stock(h, sku)).toEqual({ onHand: 2, reserved: 0 });
  });
});

describe('checkout confirmed in the chat (clients without dialogs)', () => {
  it('holds nothing until the model comes back with the shopper’s yes', async () => {
    const sku = await freshSku(h, { stock: 4, priceCents: 2_500 });
    const cartId = await cartWith(plain, [[sku, 2]]);
    const first = data(await call(plain, 'start_checkout', { cart_id: cartId, email: 'b@example.org' }));
    expect(first).toMatchObject({ status: 'needs_confirmation', order: null, confirmed_in: null });
    expect(first.summary).toContain('Total $59.95 including $9.95 shipping. Receipt to b@example.org.');
    expect(first.confirmation).toEqual(expect.any(String));
    expect(await stock(h, sku)).toEqual({ onHand: 4, reserved: 0 });

    const placed = data(
      await call(plain, 'start_checkout', {
        cart_id: cartId,
        email: 'b@example.org',
        confirmation: first.confirmation,
      }),
    );
    expect(placed).toMatchObject({ status: 'awaiting_payment', confirmed_in: 'chat' });
    expect(await stock(h, sku)).toEqual({ onHand: 4, reserved: 2 });
  });

  it('refuses a confirmation for another email, another cart, a forged one or an expired one', async () => {
    const sku = await freshSku(h, { stock: 4 });
    const cartId = await cartWith(plain, [[sku, 1]]);
    const otherCart = await cartWith(plain, [[sku, 1]]);
    const { confirmation } = data(await call(plain, 'start_checkout', { cart_id: cartId, email: 'c@example.org' }));

    const attempt = (args: Record<string, unknown>) =>
      call(plain, 'start_checkout', { cart_id: cartId, email: 'c@example.org', confirmation, ...args });
    expect(err(await attempt({ email: 'someone@example.org' })).code).toBe('not_confirmed');
    expect(err(await attempt({ cart_id: otherCart })).code).toBe('not_confirmed');
    expect(err(await attempt({ confirmation: `${String(confirmation).slice(0, -2)}xx` })).code).toBe('not_confirmed');
    const realNow = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + CONFIRM_WINDOW_MS + 1_000);
    try {
      expect(err(await attempt({})).code).toBe('not_confirmed');
    } finally {
      vi.restoreAllMocks();
    }
    expect(await stock(h, sku)).toEqual({ onHand: 4, reserved: 0 });
  });

  it('makes a yes good for one checkout: replaying it after a cancel is refused', async () => {
    const sku = await freshSku(h, { stock: 4 });
    const cartId = await cartWith(plain, [[sku, 1]]);
    const { confirmation } = data(await call(plain, 'start_checkout', { cart_id: cartId, email: 'd@example.org' }));
    const args = { cart_id: cartId, email: 'd@example.org', confirmation };
    const order = data(await call(plain, 'start_checkout', args)).order;
    data(await call(plain, 'cancel_checkout', { order_ref: order.order_ref }));
    expect(err(await call(plain, 'start_checkout', args)).code).toBe('cart_changed');
    expect(await stock(h, sku)).toEqual({ onHand: 4, reserved: 0 });
  });
});

describe('cancel', () => {
  it('ends the payment link, gives the stock back and reopens the cart; only once', async () => {
    const sku = await freshSku(h, { stock: 6 });
    const cartId = await cartWith(plain, [[sku, 2]]);
    const order = data(await checkoutInChat(plain, cartId, 'c@example.org')).order;
    expect(await stock(h, sku)).toEqual({ onHand: 6, reserved: 2 });

    const cancelled = data(await call(plain, 'cancel_checkout', { order_ref: order.order_ref })).order;
    expect(cancelled.status).toBe('cancelled');
    expect(sessionOf(h, order.payment_url as string).status).toBe('expired');
    await h.mock.idle(); // the expired webhook arrives and changes nothing
    expect(await stock(h, sku)).toEqual({ onHand: 6, reserved: 0 });
    expect(data(await call(plain, 'order_status', { order_ref: order.order_ref })).order.status).toBe('cancelled');
    expect(data(await call(plain, 'view_cart', { cart_id: cartId })).at_checkout).toBe(false);
    expect(err(await call(plain, 'cancel_checkout', { order_ref: order.order_ref })).code).toBe('order_closed');
  });

  it('refuses to cancel a paid order', async () => {
    const cartId = await cartWith(plain, [['FILT-CLEAR', 1]]);
    const order = data(await checkoutInChat(plain, cartId, 'c@example.org')).order;
    await h.pay(order.payment_url as string);
    expect(err(await call(plain, 'cancel_checkout', { order_ref: order.order_ref })).code).toBe('already_paid');
  });

  it('settles instead when the shopper paid a moment before cancelling (webhook not here yet)', async () => {
    const sku = await freshSku(h, { stock: 3 });
    const order = data(await checkoutInChat(plain, await cartWith(plain, [[sku, 1]]), 'e@example.org')).order;
    Object.assign(sessionOf(h, order.payment_url as string), {
      status: 'complete',
      payment_status: 'paid',
      payment_intent: 'pi_test_early',
    });

    expect(err(await call(plain, 'cancel_checkout', { order_ref: order.order_ref })).code).toBe('already_paid');
    expect(data(await call(plain, 'order_status', { order_ref: order.order_ref })).order.status).toBe('paid');
    expect(await stock(h, sku)).toEqual({ onHand: 2, reserved: 0 });
  });

  it('keeps the hold when Stripe cannot be reached, and cancels on the next try', async () => {
    const sku = await freshSku(h, { stock: 3 });
    const order = data(await checkoutInChat(plain, await cartWith(plain, [[sku, 1]]), 'f@example.org')).order;
    await fail(503, 3); // every attempt of the next call (the client tries 3 times)
    expect(err(await call(plain, 'cancel_checkout', { order_ref: order.order_ref })).code).toBe('payment_unavailable');
    expect(data(await call(plain, 'order_status', { order_ref: order.order_ref })).order.status).toBe(
      'awaiting_payment',
    );
    expect(await stock(h, sku)).toEqual({ onHand: 3, reserved: 1 });

    expect(data(await call(plain, 'cancel_checkout', { order_ref: order.order_ref })).order.status).toBe('cancelled');
    expect(await stock(h, sku)).toEqual({ onHand: 3, reserved: 0 });
  });

  it('records a cancel as cancelled even when Stripe’s expired event releases the hold first', async () => {
    const sku = await freshSku(h, { stock: 3 });
    const order = data(await checkoutInChat(plain, await cartWith(plain, [[sku, 1]]), 'g@example.org')).order;
    await h.db.query('UPDATE orders SET cancel_requested_at = now() WHERE number = $1', [order.number]);
    h.mock.emit('checkout.session.expired', sessionOf(h, order.payment_url as string).id);
    await h.mock.idle();
    expect(data(await call(plain, 'order_status', { order_ref: order.order_ref })).order.status).toBe('cancelled');
    expect(await stock(h, sku)).toEqual({ onHand: 3, reserved: 0 });
  });
});

describe('when Stripe fails during checkout', () => {
  it('releases the hold at once when Stripe cannot be reached', async () => {
    const sku = await freshSku(h, { stock: 3 });
    const cartId = await cartWith(plain, [[sku, 2]]);
    const { confirmation } = data(await call(plain, 'start_checkout', { cart_id: cartId, email: 'f@example.org' }));
    await fail(500, 3);
    const refused = err(await call(plain, 'start_checkout', { cart_id: cartId, email: 'f@example.org', confirmation }));
    expect(refused.code).toBe('payment_unavailable');
    expect(refused.message).toContain('Try again in a minute');
    expect(await stock(h, sku)).toEqual({ onHand: 3, reserved: 0 });
    expect(data(await call(plain, 'view_cart', { cart_id: cartId })).at_checkout).toBe(false);
  });

  it('does not retry a refusal that retrying cannot fix, and says the setup is wrong', async () => {
    const sku = await freshSku(h, { stock: 3 });
    const cartId = await cartWith(plain, [[sku, 1]]);
    const { confirmation } = data(await call(plain, 'start_checkout', { cart_id: cartId, email: 'k@example.org' }));
    await fail(401, 1);
    const refused = err(await call(plain, 'start_checkout', { cart_id: cartId, email: 'k@example.org', confirmation }));
    expect(refused.code).toBe('payment_unavailable');
    expect(refused.message).toContain('payment setup has a problem');
    expect(await stock(h, sku)).toEqual({ onHand: 3, reserved: 0 });
  });
});
