# Runbook

## Start, stop, reset

```sh
sh scripts/init-env.sh                 # once: .env with random local secrets (never overwrites a value)
docker compose up -d --build --wait    # Postgres, migrate (exits), mock-stripe, shop-mcp
docker compose logs -f shop-mcp        # JSON logs, one line per request
docker compose down                    # stop, keep the data
docker compose down -v                 # stop and delete the database (fresh catalogue next time)
```

`docker compose up` reruns `migrate`: migrations are tracked and applied once each under an advisory lock, and the
catalogue is loaded only into an empty database.

## Health

| Endpoint   | Meaning                                                                          |
| ---------- | -------------------------------------------------------------------------------- |
| `/healthz` | The process answers. Docker's healthcheck uses it.                               |
| `/readyz`  | The database answers and the process is not shutting down. Use it to route load. |

On `SIGTERM` the server reports not ready for `DRAIN_DELAY_MS` (2 s), stops taking connections, lets requests in flight
finish, closes the MCP handler, waits for a running sweep, then closes the pool. It exits on its own within 15 s;
compose gives it 20.

## Refunds to make

The server never moves money back. When a payment cannot become a paid order (wrong amount, a session the order did
not hand out, or stock sold to someone else after the hold ended) the order gets `refund_needed = true` and a
`payment_after_close` or `amount_mismatch` event with the Stripe payment intent. As the database owner:

```sql
SELECT o.number, o.status, o.total_cents, o.created_at, e.type, e.detail->>'payment_intent' AS payment_intent
  FROM orders o JOIN order_events e ON e.order_id = o.id
 WHERE o.refund_needed AND e.type IN ('payment_after_close', 'amount_mismatch')
 ORDER BY o.created_at;
```

Refund each payment intent in the Stripe dashboard, then clear the flag:
`UPDATE orders SET refund_needed = false WHERE number = 'RO-…';`

## Holds that will not end

The sweep logs `an expired hold still cannot be released; check Stripe` at error level on the fifth failed attempt
for one order, then keeps retrying with a backoff of up to an hour. To see what is waiting:

```sql
SELECT number, hold_expires_at, sweep_attempts, next_sweep_at, checkout_session_id
  FROM orders WHERE status = 'awaiting_payment' AND hold_expires_at < now() ORDER BY hold_expires_at;
```

Usual causes: Stripe unreachable (`stripeStatus` 0 or 5xx in the warnings), a wrong `STRIPE_SECRET_KEY` (401), or a
delayed payment method still processing (logged at info; the order settles when Stripe sends the result). To make the
sweep look again now: `UPDATE orders SET next_sweep_at = hold_expires_at WHERE number = 'RO-…';`

## Common log lines

| Message                                                   | What to do                                                                 |
| --------------------------------------------------------- | -------------------------------------------------------------------------- |
| `Stripe refused to create a Checkout Session; check …`    | Key or `STRIPE_API_BASE` wrong; shoppers see "payment setup has a problem" |
| `Stripe unavailable`                                      | Transient; already retried 3 times; the shopper was told to try again      |
| `could not expire a Stripe session that must not be paid` | Watch for a `payment_after_close` on that order (refund it)                |
| `payment for a session the order does not own`            | Order flagged `refund_needed`                                              |
| `live-mode event refused`                                 | A live Stripe endpoint points here; this server takes test mode only       |
| `webhook refused` (`reason`)                              | Wrong `STRIPE_WEBHOOK_SECRET`, a replay older than 5 minutes, or a forgery |
| `bad request`                                             | A client sent malformed or oversized JSON; nothing to do                   |

## Limits

All per caller (client address; IPv6 by /64). Raise them with the environment variables in `.env.example`.

| Variable                          | Default | When it bites                                          |
| --------------------------------- | ------: | ------------------------------------------------------ |
| `RATE_LIMIT_CALLS_PER_MINUTE`     |     120 | `rate_limited` on any tool, with `retry_after_seconds` |
| `RATE_LIMIT_CHECKOUTS_PER_MINUTE` |      10 | `rate_limited` on a new `start_checkout`               |
| `MAX_OPEN_CHECKOUTS_PER_CALLER`   |       3 | `too_many_checkouts`; paying or cancelling frees one   |
| `RATE_LIMIT_HTTP_PER_MINUTE`      |     600 | HTTP 429 before any work (per instance, in memory)     |
| `HOLD_MINUTES`                    |      15 | How long stock is held; 5 to 30                        |

Behind a reverse proxy, set `TRUST_PROXY_HOPS` to the number of proxies that add `X-Forwarded-For`, or every client
shares one address and one set of limits. Many shoppers behind one office NAT also share them.

## Browser clients

`ALLOWED_ORIGINS` is empty, so any request with an `Origin` header is refused with 403. To let a web app call `/mcp`,
list its exact origins: `ALLOWED_ORIGINS=https://shop.example,http://localhost:5173`. Also add its host name to
`ALLOWED_HOSTS` if it reaches the server under a new name.

## Real Stripe test mode

1. Put your `sk_test_…` key in `STRIPE_SECRET_KEY` and set `STRIPE_API_BASE=https://api.stripe.com` for `shop-mcp`.
2. `stripe listen --forward-to localhost:3100/webhooks/stripe` and put the `whsec_…` it prints in
   `STRIPE_WEBHOOK_SECRET`.
3. `PUBLIC_URL` must be where a shopper's browser can reach the server, for the return page.

Live keys are refused at start-up on purpose.

## Secrets

Rotating `SIGNING_SECRET` invalidates every cart and order handle and every pending confirmation: shoppers start new
carts, and orders can still be found by number in the database. `APP_DB_PASSWORD` is applied to `shop_app` by `migrate`
on every `up`. Never commit `.env`; `init-env.sh` creates it readable by you only.
