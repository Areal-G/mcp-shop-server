import type { Client } from '@modelcontextprotocol/client';
import { beforeAll, describe, expect, it } from 'vitest';
import { call, data, err, startHarness, stock, type Harness } from '../support/harness.js';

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

/** The shopper's yes for each cart, collected one by one (nothing is held yet). */
async function confirmations(carts: string[], email: (i: number) => string): Promise<string[]> {
  const tokens: string[] = [];
  for (const [i, cartId] of carts.entries()) {
    tokens.push(
      data(await call(client, 'start_checkout', { cart_id: cartId, email: email(i) })).confirmation as string,
    );
  }
  return tokens;
}

async function deadlocks(): Promise<number> {
  const { rows } = await h.db.query<{ n: number }>(
    'SELECT deadlocks::int AS n FROM pg_stat_database WHERE datname = current_database()',
  );
  return rows[0]?.n ?? 0;
}

const SKU = 'TENT-TRAIL2-GRN'; // 3 in stock

describe('stock under contention', () => {
  it('20 shoppers check out the last 3 tents at the same moment: exactly 3 get one', async () => {
    expect(await stock(h, SKU)).toEqual({ onHand: 3, reserved: 0 });
    const carts: string[] = [];
    for (let i = 0; i < 20; i += 1) {
      carts.push(data(await client.callTool({ name: 'add_to_cart', arguments: { sku: SKU } })).cart_id as string);
    }

    const email = (i: number) => `shopper${i}@example.org`;
    const tokens = await confirmations(carts, email);
    expect(await stock(h, SKU)).toEqual({ onHand: 3, reserved: 0 });
    const results = await Promise.all(
      carts.map((cartId, i) =>
        call(client, 'start_checkout', { cart_id: cartId, email: email(i), confirmation: tokens[i] }),
      ),
    );
    const won = results.filter((result) => !result.isError);
    const lost = results.filter((result) => result.isError).map((result) => err(result));
    expect(won).toHaveLength(3);
    expect(lost).toHaveLength(17);
    expect(new Set(lost.map((refusal) => refusal.code))).toEqual(new Set(['out_of_stock']));
    expect(await stock(h, SKU)).toEqual({ onHand: 3, reserved: 3 });

    // Everyone who got one pays; the shelf is empty and nothing is left reserved.
    for (const result of won) await h.pay(data(result).order.payment_url as string);
    expect(await stock(h, SKU)).toEqual({ onHand: 0, reserved: 0 });
    const { rows } = await h.db.query<{ status: string; n: number }>(
      `SELECT status, count(*)::int AS n FROM orders o JOIN order_items i ON i.order_id = o.id
        WHERE i.sku = $1 GROUP BY status`,
      [SKU],
    );
    expect(rows).toEqual([{ status: 'paid', n: 3 }]);
  });

  it('one cart checked out five times at once opens one order', async () => {
    const cartId = data(await client.callTool({ name: 'add_to_cart', arguments: { sku: 'LAMP-BCN400', quantity: 3 } }))
      .cart_id as string;
    const [confirmation] = await confirmations([cartId], () => 'twin@example.org');
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        call(client, 'start_checkout', { cart_id: cartId, email: 'twin@example.org', confirmation }),
      ),
    );
    expect(results.filter((result) => !result.isError)).toHaveLength(1);
    expect(results.filter((result) => result.isError).map((result) => err(result).code)).toEqual(
      Array(4).fill('checkout_open'),
    );
    expect(await stock(h, 'LAMP-BCN400')).toMatchObject({ reserved: 3 });
  });

  it('checkouts that share items in opposite orders never deadlock', async () => {
    const pairs = await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        const first = i % 2 === 0 ? 'BAG-MEAD-REG' : 'PACK-DT22-BLK';
        const second = i % 2 === 0 ? 'PACK-DT22-BLK' : 'BAG-MEAD-REG';
        const cart = data(await client.callTool({ name: 'add_to_cart', arguments: { sku: first } })).cart_id as string;
        await client.callTool({ name: 'add_to_cart', arguments: { cart_id: cart, sku: second } });
        return cart;
      }),
    );
    const tokens = await confirmations(pairs, () => 'pair@example.org');
    const before = await deadlocks();
    const results = await Promise.all(
      pairs.map((cartId, i) =>
        call(client, 'start_checkout', { cart_id: cartId, email: 'pair@example.org', confirmation: tokens[i] }),
      ),
    );
    expect(results.every((result) => !result.isError)).toBe(true);
    expect(await stock(h, 'BAG-MEAD-REG')).toMatchObject({ reserved: 10 });
    expect(await stock(h, 'PACK-DT22-BLK')).toMatchObject({ reserved: 10 });

    // Releasing them all at once (cancel, the way the sweep and webhooks release) takes the same locks.
    const orders = results.map((result) => data(result).order.order_ref as string);
    const cancelled = await Promise.all(orders.map((ref) => call(client, 'cancel_checkout', { order_ref: ref })));
    expect(cancelled.every((result) => !result.isError)).toBe(true);
    await h.mock.idle();
    expect(await stock(h, 'BAG-MEAD-REG')).toMatchObject({ reserved: 0 });
    // Postgres resolves a deadlock by killing one side; a retry could hide that, so count them.
    expect(await deadlocks()).toBe(before);
  });
});
