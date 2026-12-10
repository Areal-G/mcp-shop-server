import type { Queryable } from '../db/pool.js';

/** Rows deleted per statement, so one housekeeping run never holds long locks. */
const BATCH = 1_000;

/**
 * Old rate-limit windows and abandoned carts. Orders, order events and Stripe event ids are kept: they are the
 * shop's records (and the event ids are what makes webhook redelivery safe). Returns the number of carts removed.
 */
export async function purgeOld(db: Queryable): Promise<number> {
  await db.query(`DELETE FROM rate_limit_windows WHERE window_start < now() - interval '10 minutes'`);
  let removed = 0;
  for (;;) {
    const { rowCount } = await db.query(
      `DELETE FROM carts WHERE id IN (
         SELECT c.id FROM carts c
          WHERE c.expires_at < now() AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.cart_id = c.id)
          LIMIT $1)`,
      [BATCH],
    );
    removed += rowCount ?? 0;
    if ((rowCount ?? 0) < BATCH) return removed;
  }
}
