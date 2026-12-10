-- The server connects as shop_app. It can read the catalogue, keep carts, place orders and move stock between
-- on_hand and reserved. It cannot change products or prices, delete orders, read Stripe event records, create an
-- order that is already paid (it may only fill in the columns a new order needs), or alter the schema.
-- Created NOLOGIN; deployment gives it a password (scripts/init-env.sh + the migrate step).
DO $$
BEGIN
  CREATE ROLE shop_app NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN
  NULL;
END
$$;

-- No temporary tables for PUBLIC in this database.
DO $$
BEGIN
  EXECUTE format('REVOKE TEMPORARY ON DATABASE %I FROM PUBLIC', current_database());
END
$$;

GRANT USAGE ON SCHEMA public TO shop_app;
GRANT SELECT ON products, variants TO shop_app;
GRANT UPDATE (on_hand, reserved) ON variants TO shop_app;
GRANT SELECT, INSERT, DELETE ON carts TO shop_app;
GRANT UPDATE (updated_at, expires_at, checked_out_at) ON carts TO shop_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cart_items TO shop_app;
GRANT SELECT ON orders TO shop_app;
-- status, paid_at, closed_at and refund_needed keep their defaults on insert: a new order always awaits payment.
GRANT INSERT (cart_id, email, caller_hash, subtotal_cents, shipping_cents, total_cents, hold_expires_at, next_sweep_at)
  ON orders TO shop_app;
GRANT UPDATE (status, paid_at, closed_at, checkout_session_id, payment_url, payment_intent_id, cancel_requested_at,
              refund_needed, next_sweep_at, sweep_attempts)
  ON orders TO shop_app;
GRANT SELECT, INSERT ON order_items TO shop_app;
GRANT INSERT ON order_events, stripe_events TO shop_app;
-- ON CONFLICT (id) DO NOTHING has to read the conflicting id: that column only, nothing else of past events.
GRANT SELECT (id) ON stripe_events TO shop_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_windows TO shop_app;
GRANT USAGE ON SEQUENCE order_number_seq, order_events_id_seq TO shop_app;
