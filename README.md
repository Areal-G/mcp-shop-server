# mcp-shop-server

An [MCP](https://modelcontextprotocol.io) server for an online shop. An AI assistant connected to it can search the
catalogue, fill a cart, and check the shopper out with a Stripe payment link, but only after the shopper agrees to
the items and the total. The order becomes paid when Stripe says so, never because someone in the chat says so.

It is built around the parts of e-commerce that go wrong under load and at the edges:

- **No order without the shopper's yes.** Clients that can show a dialog ask the shopper ("Place this order? 1 ×
  Beacon 400 Headlamp (Black)… Total $98.90 including $9.95 shipping. Receipt to sam@example.com."). Clients that
  cannot get `needs_confirmation` and a signed token: the assistant asks in the chat and comes back with it. Either
  yes is bound to that cart, that email and that exact total, and expires in 10 minutes.
- **Stock is never oversold.** Checkout reserves every line in one transaction with a conditional update; twenty
  shoppers racing for the last three tents get three orders and seventeen "out of stock". Holds end on their own, and
  one caller can hold at most three unpaid checkouts.
- **Paid means Stripe said so.** Only a signed, recent webhook for the order's own session, with the right amount,
  marks an order paid, once, however often Stripe redelivers it. If the webhook is lost, the expiry sweep asks Stripe.
- **Every awkward payment has an answer.** Paid a second before cancelling, paid after the hold ran out, paid the
  wrong amount, Stripe down mid-checkout: each has a defined outcome and a test, and money that cannot become an order
  is flagged for refund.
- **Built to run more than one copy.** Stateless MCP (protocol 2026-07-28), limits and locks in Postgres, a sweep that
  instances share, graceful shutdown with a readiness drain.

![A scripted session over HTTP: search, a cart, checkout confirmed in a dialog, payment by signed webhook, a checkout confirmed in the chat and cancelled, six shoppers racing for three tents](docs/img/demo-session.png)

A made-up shop (Ridgeline Outfitters, outdoor gear) with a mock of Stripe's API in the repository, so it costs
nothing to run and needs no Stripe account. Pointing it at real Stripe test mode is two settings
([docs/runbook.md](docs/runbook.md#real-stripe-test-mode)).

## Run it in 2 minutes

Needs Docker. From the repository folder:

```sh
sh scripts/init-env.sh             # writes .env with random local secrets
docker compose up -d --build --wait
```

This starts Postgres, a one-off `migrate` step (schema, the limited `shop_app` role, the demo catalogue), the mock
Stripe on `http://localhost:12111` and the MCP server on `http://localhost:3100/mcp`.

See it work with the scripted session from the screenshot (needs Node 22+ and `npm ci`):

```sh
npm run demo
```

### Connect Claude Code

```sh
claude mcp add --transport http shop http://localhost:3100/mcp
```

Then ask, for example: "I need a warm sleeping bag for autumn camping, under $350", "Add a headlamp too" and "Check
me out, receipt to me@example.com". The checkout link opens the mock Stripe page; press Pay and ask whether the
order is paid.

### Connect Claude Desktop (stdio)

With the stack running, add this to `claude_desktop_config.json`, with the values from `.env` in place of the
capitals. Payments still arrive through the running HTTP server's webhook; this process sweeps expired holds too.

```json
{
  "mcpServers": {
    "shop": {
      "command": "docker",
      "args": [
        "run",
        "-i",
        "--rm",
        "--network",
        "mcp-shop_default",
        "-e",
        "DATABASE_URL=postgres://shop_app:APP_DB_PASSWORD@postgres:5432/shop",
        "-e",
        "SIGNING_SECRET=SIGNING_SECRET",
        "-e",
        "STRIPE_SECRET_KEY=STRIPE_SECRET_KEY",
        "-e",
        "STRIPE_API_BASE=http://mock-stripe:12111",
        "mcp-shop:local",
        "node",
        "dist/main-stdio.js"
      ]
    }
  }
}
```

## What it offers

| Tool               | What it does                                                                          |
| ------------------ | ------------------------------------------------------------------------------------- |
| `search_products`  | Words (with `-exclusions`), category, a price limit, in stock only; live availability |
| `get_product`      | Sizes and colours with SKUs, prices and what is available right now                   |
| `add_to_cart`      | Starts a cart (returns a signed `cart_id`) or adds to one; checks stock               |
| `update_cart_item` | Changes a quantity; 0 removes the line                                                |
| `view_cart`        | Lines, shipping ($9.95, free from $150), total, and the open order while checking out |
| `start_checkout`   | The shopper confirms, the stock is held, a Stripe payment link comes back             |
| `order_status`     | awaiting payment (with the link and when the hold ends), paid, expired or cancelled   |
| `cancel_checkout`  | Ends the payment link at Stripe first, then gives the stock back and reopens the cart |

Also a resource, `shop://policies/shipping-and-returns`. The tools carry MCP annotations (read-only, destructive,
idempotent, open-world), and every result has structured content with an output schema.

## Design decisions

**The shopper confirms, not the model.** Nothing is held on the first `start_checkout`. With MCP's 2026 protocol the
question goes out as an `input_required` result and the pending call travels in `requestState`, sealed by the server
and bound to the cart and email, so a client (or anything in between) that swaps the receipt address on the second
round is refused. Clients without dialogs, including every 2025-era client, get a signed confirmation token instead
and must come back with it. The yes is good for one checkout: a cart, price or email change, or a cancel in between,
turns it into `cart_changed`. A checkout counts once against the rate limit, however many rounds it takes.

**Stock in one statement, locks in one order.** `holdStock` reserves every line with `UPDATE … WHERE on_hand -
reserved >= quantity` in one transaction, and a partial unique index allows one open checkout per cart. Every path
that touches an order locks the order, then its cart, then the variants in SKU order, so a cancel, a webhook and the
sweep can run at the same instant without deadlocks; the tests count Postgres's deadlocks to prove it.

**End the payment link before giving the stock back.** An expired Stripe session cannot be paid, so the shop expires
it first and releases the stock only then. If Stripe says the session is no longer open, the shop looks: paid means
settle the order instead, processing means keep the hold. The sweep backs off per order (30 s doubling to an hour),
so one stuck order never blocks the rest, and several instances share the work with `SKIP LOCKED`.

**Webhooks are applied exactly once.** The event id is inserted in the same transaction as its effect, after the
order row is locked, so eight copies of one event delivered at once produce one `paid` and seven `duplicate`. Events
must be signed (constant-time comparison), at most five minutes old, test-mode, and for the order's own session.

**A database that keeps the books honest.** Integer cents, `CHECK` constraints for stock and totals, and a runtime
role (`shop_app`) that cannot change prices, delete orders, rewrite an order's email or amount, or alter the schema.
The integration tests run the server as `shop_app`.

**Errors a model can act on.** `[out_of_stock] Not enough stock for: TENT-TRAIL2-GRN (0 left). Change the quantities
with update_cart_item and try again.` followed by a JSON line for programs.

More in [docs/architecture.md](docs/architecture.md); operating it in [docs/runbook.md](docs/runbook.md).

## Measured

**Latency** on a laptop (12 cores, Docker Desktop), against the Docker stack over HTTP: rate limit, handle check, the
query, and for checkout the stock hold, the Checkout Session at the mock Stripe API over HTTP and the cancel. 300
sequential calls per tool after a warm-up (`npm run bench`, with the limits raised as its header says):

| Tool                                    |     p50 |     p95 |     p99 |
| --------------------------------------- | ------: | ------: | ------: |
| `search_products`                       |  7.2 ms | 13.0 ms | 23.3 ms |
| `get_product`                           |  6.6 ms | 11.6 ms | 23.4 ms |
| `view_cart`                             |  6.5 ms | 10.3 ms | 22.8 ms |
| `update_cart_item`                      |  8.9 ms | 18.6 ms | 29.5 ms |
| `start_checkout` ×2 + `cancel_checkout` | 40.5 ms | 59.5 ms | 64.6 ms |

The last row is a whole checkout confirmed in the chat and cancelled: four round trips to the shop and two to Stripe.
Against real Stripe, its network time dominates.

**Tests:** 35 unit, 62 integration (each file on a fresh Postgres database, the server running as `shop_app`, the mock
Stripe in-process), 4 end-to-end against the Docker stack. Among them: twenty shoppers racing for three tents, one
cart checked out five times at once, opposite lock orders with a deadlock count, a webhook delivered eight times at
once, a payment arriving after a cancel, after the hold ran out, and after the stock was sold to someone else, the
shopper paying a second before cancelling, Stripe failing mid-checkout and mid-cancel, a lost webhook found by the
sweep, a processing payment that must not block other expiries, two sweepers at once, a confirmation replayed after a
cancel or for another email, an answer coming back after the window, and `74.99 * 100` not being 7499 in floating
point.

## Running the tests

```sh
npm ci
npm run lint && npm run typecheck && npm test
docker run -d --name shop-test-pg -p 127.0.0.1:55434:5432 -e POSTGRES_USER=shop \
  -e POSTGRES_PASSWORD=local-test postgres:17-alpine
TEST_DATABASE_URL=postgres://shop:local-test@127.0.0.1:55434/postgres npm run test:integration
```

Integration tests need a throwaway Postgres: they create a database per file and refuse to run against one that holds
a `shop` database. The end-to-end tests run against the compose stack; `.github/workflows/ci.yml` has the commands.

![All suites passing: lint, types, unit, integration and end-to-end](docs/img/test-run.png)

## Layout

```
src/
  mcp/            server, tools (catalogue, checkout), the wrapper every call goes through, schemas
  shop/           catalogue, carts, checkout (plan, hold, pay, cancel, sweep), order state changes, housekeeping
  stripe/         API client (retries, idempotency keys), webhook handling, signature checks
  platform/       signed handles, callers, rate limits, money, errors
  http/app.ts     Express: /mcp, /webhooks/stripe, /checkout/return, health, Origin check, per-address limit
  mock-stripe/    the Stripe stand-in: Checkout Sessions, pay page, signed webhooks with retries
  db/             pool, migrator, demo catalogue
  main-http.ts    HTTP entry point (graceful shutdown)
  main-stdio.ts   stdio entry point for local clients
db/migrations/    schema and the shop_app role
test/             unit, integration (real Postgres), e2e (the Docker stack)
scripts/          init-env.sh, demo.ts, bench.ts
```

Built with the MCP TypeScript SDK 2.5, Node 24, Express 5, Postgres 17, node-postgres, zod and pino.
