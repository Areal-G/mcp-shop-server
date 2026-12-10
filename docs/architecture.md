# Architecture

## Pieces

```
 MCP client ──HTTP /mcp──▶ shop-mcp (Node, Express 5, MCP TS SDK 2.5) ──SQL as shop_app──▶ Postgres 17
 (Claude, …)                 │   ▲                                                         ▲
                             │   └── POST /webhooks/stripe (signed) ◀── Stripe / mock-stripe │
                             └── Checkout Sessions API ──────────────▶ Stripe / mock-stripe  │
 shopper's browser ── pay page ──▶ Stripe / mock-stripe            migrate (owner, runs once)┘
```

- **shop-mcp** serves `/mcp` (stateless MCP, protocol 2026-07-28, with 2025-era clients served statelessly too),
  `/webhooks/stripe`, `/checkout/return`, `/healthz` and `/readyz` on one port. It keeps no session state, so any
  number of instances can run behind a load balancer; everything shared lives in Postgres.
- **mock-stripe** stands in for `api.stripe.com`: Checkout Sessions (create, retrieve, expire, with Stripe's
  idempotency rules and its 30-minute minimum), a pay page, and webhooks signed exactly like Stripe's
  (`Stripe-Signature: t=…,v1=…`), retried on failure. Pointing `STRIPE_API_BASE` at Stripe test mode replaces it.
- **migrate** runs the SQL migrations as the database owner, sets the `shop_app` password and loads the demo catalogue
  once. The server itself never connects as the owner.

## The order lifecycle

```
                 start_checkout (shopper said yes)
  cart ───────────────────────────────────────────▶ awaiting_payment ──webhook: completed/async succeeded──▶ paid
   ▲                    stock: available → reserved        │   │
   │                                                       │   └── cancel_checkout ─────────────▶ cancelled
   └──────── cart reopens, stock back on sale ◀────────────┴────── hold ran out (sweep) ────────▶ expired
                                                                   async payment failed ────────▶ cancelled
```

1. **Plan** (`planCheckout`): read the cart, check every line is in stock, build the summary the shopper agrees to
   and a fingerprint of it (lines, prices, total, email, and how many checkouts the cart has had).
2. **Confirm.** Nothing is held before the shopper says yes:
   - A client that can show dialogs gets an MCP elicitation ("Place this order? … Total $468.00 with free shipping.
     Receipt to sam@example.org."). The pending call travels in `requestState`, sealed with a key derived from
     `SIGNING_SECRET` and bound to the cart and email of the request, so it cannot be replayed for another cart or
     with the receipt address swapped.
   - A client that cannot (including every 2025-era client, which the stateless legacy mode never asks) gets
     `needs_confirmation`: the summary and a signed confirmation token, with instructions to ask the shopper in the
     chat and call again with the token. The token is bound the same way and expires after 10 minutes.
   - Either way the fingerprint must still match on the way back: a cart, price or email change, or a cancel in
     between (the checkout count changes), turns the old yes into `cart_changed`.
3. **Hold** (`holdStock`, one transaction): lock the cart, lock the variants in SKU order, reserve every line with one
   conditional `UPDATE … WHERE on_hand - reserved >= quantity`, check the caller's open-checkout cap under an advisory
   lock, insert the order and its lines, close the cart. If any line no longer fits, or the cap is reached, the whole
   transaction rolls back. A partial unique index allows one open checkout per cart.
4. **Pay** (`attachPayment`): create a Stripe Checkout Session for exactly the held lines with the idempotency key
   `checkout-<order id>`, check the amount and currency Stripe returned, store the link. If Stripe refuses or cannot be
   reached the hold is released at once; if the order was cancelled meanwhile, the new session is expired.
5. **Settle.** The order becomes paid only on a signed webhook (`checkout.session.completed` with `payment_status:
paid`, or `async_payment_succeeded`) whose session is the order's own and whose amount and currency match. Stock
   moves from reserved to sold. If the webhook never arrives, the expiry sweep finds the payment when it asks Stripe.

### Releasing a hold

Three paths can end a hold and they may run at the same moment: the shopper's cancel, Stripe's `expired` or
`async_payment_failed` event, and the expiry sweep. Each locks the order row (then its cart, then the variants in SKU
order: the same order `holdStock` uses, so they cannot deadlock) and changes it only if it is still
`awaiting_payment`. A cancel first records `cancel_requested_at`, so whichever path actually releases records the
order as `cancelled`, not `expired`.

The shop always ends the Stripe session **before** giving the stock back. Stripe expires only open sessions, and an
expired session cannot be paid, so once the expire call succeeds no payment can arrive. If it fails because the
session is no longer open, the shop retrieves it: `complete` and paid means the shopper paid first, and the order is
settled instead; `complete` and unpaid means a delayed payment is processing, and the hold stays.

### Payments that do not fit

| Case                                                  | Outcome                                                                      |
| ----------------------------------------------------- | ---------------------------------------------------------------------------- |
| Amount or currency differs from the order             | order `cancelled`, stock released, `refund_needed`                           |
| Payment for a session the order never handed out      | order unchanged, `refund_needed`                                             |
| Payment after the hold ended, stock still there       | stock taken again, order `paid` (`paid_after_close`), cart closed again      |
| Payment after the hold ended, stock sold to others    | order stays closed, `refund_needed` (`payment_after_close` event)            |
| Same event delivered twice, or eight times at once    | applied once; the event id is recorded in the same transaction as its effect |
| Event without a valid signature, older than 5 minutes | `400`, nothing changes                                                       |
| Live-mode event                                       | `400`: the server only accepts test-mode keys                                |

`refund_needed` is a flag on the order for a person to act on (the runbook has the query); the server never moves
money back by itself.

## The expiry sweep

Every 30 seconds each process claims up to 50 orders whose `next_sweep_at` has passed (`FOR UPDATE SKIP LOCKED`, so
instances share the work) and pushes each one's `next_sweep_at` forward first: 30 s, doubling per attempt, at most an
hour. An order Stripe cannot settle yet (a processing payment, Stripe down) therefore goes to the back of the queue
instead of blocking newer ones. The fifth failed attempt on one order is logged as an error.

## Who may call

Shoppers do not sign in; a shop is public. What protects a cart is its **handle**: `cart_<uuid hex>_<HMAC>`, with a
separate derived key per kind, so ids cannot be guessed or walked and a cart handle never opens an order.

Limits are per **caller**: the client address (IPv4 as is, IPv6 by its /64, so one machine cannot become billions of
callers) or `stdio` for a local process. In Postgres, shared by all instances:

- `RATE_LIMIT_CALLS_PER_MINUTE` (120) for every tool call;
- `RATE_LIMIT_CHECKOUTS_PER_MINUTE` (10) for checkouts started (a confirmation's second round is not counted again);
- `MAX_OPEN_CHECKOUTS_PER_CALLER` (3) unpaid checkouts at once, so one caller cannot hold the shelf empty.

And in memory, per instance, before any work: `RATE_LIMIT_HTTP_PER_MINUTE` (600) requests per address. Orders store a
hash of the caller, never the address.

On the HTTP side, the SDK's Host check stops DNS rebinding, and any request carrying an `Origin` header is refused
unless that exact origin (scheme, host and port) is in `ALLOWED_ORIGINS`, which is empty by default: MCP clients are
not web pages.

## The database

- Money is integer cents everywhere; dollars only at the edges. Prices in tool input are rounded to the cent.
- `CHECK` constraints keep the books straight whatever the code does: `reserved <= on_hand`, `total = subtotal +
shipping`, paid orders have `paid_at`, closed orders have `closed_at`, the next sweep is never before the hold ends.
- `shop_app` can read the catalogue, keep carts, place orders and update only the order columns that change state. It
  cannot change prices or products, delete orders, edit an order's email or amounts, read past Stripe events (beyond
  the id needed to skip a duplicate), create temporary tables or alter the schema. The integration tests run the server
  as `shop_app`, so a missing grant fails them.
- Housekeeping removes abandoned carts (never ones that became orders) and old rate-limit windows, in batches.
  Orders, their events and Stripe event ids are kept.

## Logs

JSON on stderr (stdout belongs to the stdio transport), one line per HTTP request with its request id. Logs never
contain tool arguments, emails, handles or payment links. Errors keep their type, message, code, stack and cause;
emails inside them are masked, and Postgres's `detail` (which quotes the failing row) is dropped.
