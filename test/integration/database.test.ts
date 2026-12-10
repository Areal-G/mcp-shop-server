import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { purgeOld } from '../../src/shop/housekeeping.js';
import { createTestDatabase, type TestDatabase } from '../support/database.js';

let database: TestDatabase;

beforeAll(async () => {
  database = await createTestDatabase();
});
afterAll(async () => {
  await database.drop();
});

const refused = async (sql: string): Promise<string> => {
  try {
    await database.appDb.query(sql);
    return 'allowed';
  } catch (error) {
    return (error as { code?: string }).code ?? 'error';
  }
};

describe('the runtime role (shop_app)', () => {
  it('cannot change prices or products, delete orders, rewrite payments or alter the schema', async () => {
    expect(await refused(`UPDATE variants SET price_cents = 1`)).toBe('42501');
    expect(await refused(`UPDATE products SET name = 'x'`)).toBe('42501');
    expect(await refused(`DELETE FROM orders`)).toBe('42501');
    expect(await refused(`UPDATE orders SET total_cents = 1`)).toBe('42501');
    expect(await refused(`DELETE FROM stripe_events`)).toBe('42501');
    expect(await refused(`DROP TABLE carts`)).toBe('42501');
    expect(await refused(`UPDATE orders SET email = 'x@example.org'`)).toBe('42501');
    expect(await refused(`CREATE TEMP TABLE t (x int)`)).toBe('42501');
  });

  it('can run housekeeping: old carts go, carts that became orders stay', async () => {
    const { rows } = await database.db.query<{ id: string }>(
      `INSERT INTO carts (expires_at) VALUES (now() - interval '1 day'), (now() - interval '1 day') RETURNING id`,
    );
    const [abandoned, ordered] = rows.map((row) => row.id);
    await database.db.query(
      `INSERT INTO orders (cart_id, email, caller_hash, subtotal_cents, shipping_cents, total_cents, hold_expires_at,
                           next_sweep_at, status, closed_at)
       VALUES ($1, 'a@example.org', repeat('a', 32), 100, 0, 100, now(), now(), 'expired', now())`,
      [ordered],
    );
    expect(await purgeOld(database.appDb)).toBe(1);
    const { rows: left } = await database.db.query<{ id: string }>('SELECT id FROM carts WHERE id = ANY($1)', [
      [abandoned, ordered],
    ]);
    expect(left.map((row) => row.id)).toEqual([ordered]);
  });

  it('cannot push stock below zero or reserve more than is on hand (the database refuses)', async () => {
    expect(await refused(`UPDATE variants SET reserved = on_hand + 1 WHERE sku = 'FILT-CLEAR'`)).toBe('23514');
    expect(await refused(`UPDATE variants SET on_hand = -1 WHERE sku = 'FILT-CLEAR'`)).toBe('23514');
  });
});
