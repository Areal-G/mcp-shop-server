-- Ridgeline Outfitters: catalogue, carts, orders with stock holds, Stripe webhook bookkeeping.
-- Money is integer cents (USD). Times are timestamptz.

CREATE TABLE products (
  id          serial PRIMARY KEY,
  slug        text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  name        text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  category    text NOT NULL CHECK (category IN ('tents', 'sleeping', 'packs', 'jackets', 'footwear', 'accessories')),
  description text NOT NULL CHECK (length(description) BETWEEN 10 AND 2000),
  active      boolean NOT NULL DEFAULT true,
  search      tsvector GENERATED ALWAYS AS (
                setweight(to_tsvector('english', name), 'A') ||
                setweight(to_tsvector('english', category), 'B') ||
                setweight(to_tsvector('english', description), 'C')) STORED
);
CREATE INDEX products_search ON products USING gin (search);

-- A variant is what is bought: one size and colour of a product, with its own price and stock.
-- available = on_hand - reserved. reserved counts units held by orders awaiting payment.
CREATE TABLE variants (
  sku         text PRIMARY KEY CHECK (sku ~ '^[A-Z0-9]+(-[A-Z0-9]+)*$'),
  product_id  int NOT NULL REFERENCES products (id),
  label       text NOT NULL CHECK (length(label) BETWEEN 1 AND 60),
  price_cents int NOT NULL CHECK (price_cents BETWEEN 1 AND 10000000),
  on_hand     int NOT NULL CHECK (on_hand >= 0),
  reserved    int NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  active      boolean NOT NULL DEFAULT true,
  CONSTRAINT reserved_within_stock CHECK (reserved <= on_hand)
);
CREATE INDEX variants_product ON variants (product_id);

-- Carts are anonymous. Whoever holds a cart's signed handle owns it (see src/platform/handles.ts).
CREATE TABLE carts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL DEFAULT now() + interval '7 days',
  checked_out_at timestamptz
);
CREATE INDEX carts_expires ON carts (expires_at);

CREATE TABLE cart_items (
  cart_id  uuid NOT NULL REFERENCES carts (id) ON DELETE CASCADE,
  sku      text NOT NULL REFERENCES variants (sku),
  quantity int NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cart_id, sku)
);

CREATE TYPE order_status AS ENUM ('awaiting_payment', 'paid', 'expired', 'cancelled');
CREATE SEQUENCE order_number_seq START 10001;

CREATE TABLE orders (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  number              text NOT NULL UNIQUE DEFAULT 'RO-' || nextval('order_number_seq'),
  cart_id             uuid NOT NULL REFERENCES carts (id),
  email               text NOT NULL CHECK (length(email) <= 254 AND email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  -- Who placed it, as a hash of the rate-limit key (never the address itself): caps open checkouts per caller.
  caller_hash         text NOT NULL CHECK (caller_hash ~ '^[0-9a-f]{32}$'),
  status              order_status NOT NULL DEFAULT 'awaiting_payment',
  subtotal_cents      int NOT NULL CHECK (subtotal_cents > 0),
  shipping_cents      int NOT NULL CHECK (shipping_cents >= 0),
  total_cents         int NOT NULL,
  hold_expires_at     timestamptz NOT NULL,
  checkout_session_id text UNIQUE CHECK (checkout_session_id ~ '^cs_'),
  payment_url         text,
  payment_intent_id   text,
  -- The shopper asked to cancel; whichever path releases the hold records it as cancelled, not expired.
  cancel_requested_at timestamptz,
  -- Money was taken that the shop could not turn into a paid order (amount mismatch, stock gone): refund it.
  refund_needed       boolean NOT NULL DEFAULT false,
  -- The expiry sweep: when to look at this order next, and how often it has tried (stuck orders back off).
  next_sweep_at       timestamptz NOT NULL,
  sweep_attempts      int NOT NULL DEFAULT 0 CHECK (sweep_attempts >= 0),
  created_at          timestamptz NOT NULL DEFAULT now(),
  paid_at             timestamptz,
  closed_at           timestamptz,
  CONSTRAINT total_adds_up CHECK (total_cents = subtotal_cents + shipping_cents),
  CONSTRAINT paid_has_time CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CONSTRAINT closed_has_time CHECK ((status IN ('expired', 'cancelled')) = (closed_at IS NOT NULL)),
  CONSTRAINT sweep_after_hold CHECK (next_sweep_at >= hold_expires_at)
);
-- At most one checkout waiting for payment per cart: a second start_checkout cannot hold the stock twice.
CREATE UNIQUE INDEX one_open_checkout_per_cart ON orders (cart_id) WHERE status = 'awaiting_payment';
CREATE INDEX orders_cart ON orders (cart_id);
CREATE INDEX orders_to_sweep ON orders (next_sweep_at) WHERE status = 'awaiting_payment';
CREATE INDEX orders_open_by_caller ON orders (caller_hash) WHERE status = 'awaiting_payment';
CREATE INDEX orders_refund_needed ON orders (created_at) WHERE refund_needed;

-- What was bought, at the price shown when the checkout started.
CREATE TABLE order_items (
  order_id         uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  sku              text NOT NULL REFERENCES variants (sku),
  product_name     text NOT NULL,
  variant_label    text NOT NULL,
  unit_price_cents int NOT NULL CHECK (unit_price_cents > 0),
  quantity         int NOT NULL CHECK (quantity BETWEEN 1 AND 10),
  PRIMARY KEY (order_id, sku)
);

CREATE TABLE order_events (
  id       bigserial PRIMARY KEY,
  order_id uuid NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  at       timestamptz NOT NULL DEFAULT now(),
  type     text NOT NULL CHECK (type IN ('created', 'payment_link_created', 'cancel_requested', 'paid', 'expired',
                                         'cancelled', 'payment_after_close', 'amount_mismatch')),
  detail   jsonb NOT NULL DEFAULT '{}'
);
CREATE INDEX order_events_order ON order_events (order_id, id);

-- Every Stripe event id processed, so a redelivered webhook changes nothing the second time.
CREATE TABLE stripe_events (
  id          text PRIMARY KEY CHECK (id ~ '^evt_'),
  type        text NOT NULL,
  order_id    uuid REFERENCES orders (id),
  received_at timestamptz NOT NULL DEFAULT now()
);

-- Fixed one-minute windows, shared by every server instance.
CREATE TABLE rate_limit_windows (
  caller       text NOT NULL,
  bucket       text NOT NULL,
  window_start timestamptz NOT NULL,
  hits         int NOT NULL,
  PRIMARY KEY (caller, bucket, window_start)
);
