import { request as httpRequest } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, describe, expect, it } from 'vitest';
import { signPayload } from '../../src/stripe/signature.js';

/**
 * Runs against the docker-compose stack: the built image, Postgres, and the mock Stripe sending real signed
 * webhooks over the compose network. Needs E2E_MCP_URL and E2E_STRIPE_URL (see .github/workflows/ci.yml); skipped
 * without them locally, and a failure in CI. Each run buys one unit of whatever has the most stock, so it can run
 * many times against one stack.
 */
const mcpUrl = process.env.E2E_MCP_URL ?? '';
const stripeUrl = process.env.E2E_STRIPE_URL ?? '';
const configured = Boolean(mcpUrl && stripeUrl);
if (!configured && process.env.CI) throw new Error('E2E_MCP_URL and E2E_STRIPE_URL must be set in CI');

const clients: Client[] = [];
async function connect(answer?: 'accept' | 'decline'): Promise<Client> {
  const client = new Client(
    { name: 'e2e', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' }, ...(answer ? { capabilities: { elicitation: { form: {} } } } : {}) },
  );
  if (answer) {
    client.setRequestHandler('elicitation/create', () =>
      answer === 'accept' ? { action: 'accept', content: { confirm: true } } : { action: 'decline' },
    );
  }
  await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
  clients.push(client);
  return client;
}

afterAll(async () => {
  await Promise.allSettled(clients.map((client) => client.close()));
});

const structured = (result: unknown): Record<string, any> => {
  const { structuredContent, isError, content } = result as {
    structuredContent?: Record<string, any>;
    isError?: boolean;
    content?: { text?: string }[];
  };
  if (isError || !structuredContent) throw new Error(`tool failed: ${content?.[0]?.text ?? 'no content'}`);
  return structuredContent;
};

async function cartWith(client: Client, sku: string, quantity: number): Promise<string> {
  const cart = structured(await client.callTool({ name: 'add_to_cart', arguments: { sku, quantity } }));
  return cart.cart_id as string;
}

/** The in-stock variant with the most units left, so repeated runs do not empty a shelf. */
async function plentiful(client: Client): Promise<string> {
  const { products } = structured(
    await client.callTool({ name: 'search_products', arguments: { in_stock_only: true, limit: 20 } }),
  );
  let best = { sku: '', available: -1 };
  for (const product of products as { slug: string }[]) {
    const { product: detail } = structured(
      await client.callTool({ name: 'get_product', arguments: { slug: product.slug } }),
    );
    for (const variant of detail.variants as { sku: string; available: number }[]) {
      if (variant.available > best.available) best = variant;
    }
  }
  if (best.available < 3) throw new Error('the demo catalogue is nearly sold out; recreate the stack');
  return best.sku;
}

async function waitForStatus(client: Client, orderRef: string, status: string): Promise<Record<string, any>> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const order = structured(await client.callTool({ name: 'order_status', arguments: { order_ref: orderRef } }));
    if (order.order.status === status || Date.now() > deadline) return order.order as Record<string, any>;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

describe.skipIf(!configured)('docker compose stack', () => {
  it('answers health checks and refuses unknown hosts', async () => {
    const health = await fetch(new URL('/readyz', mcpUrl));
    expect(health.status).toBe(200);
    // fetch will not send a made-up Host header, so this one goes through node:http.
    const rebinding = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        mcpUrl,
        { method: 'POST', headers: { host: 'evil.example', 'content-type': 'application/json' } },
        (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        },
      );
      request.on('error', reject);
      request.end('{}');
    });
    expect(rebinding).toBe(403);
  });

  it('sells end to end: search, cart, confirm in a dialog, pay, webhook, paid', async () => {
    const shopper = await connect('accept');
    const found = structured(
      await shopper.callTool({ name: 'search_products', arguments: { query: 'water filter', in_stock_only: true } }),
    );
    expect(found.products[0].slug).toBe('water-filter');

    const cartId = await cartWith(shopper, await plentiful(shopper), 1);
    const cart = structured(await shopper.callTool({ name: 'view_cart', arguments: { cart_id: cartId } }));
    const started = structured(
      await shopper.callTool({ name: 'start_checkout', arguments: { cart_id: cartId, email: 'e2e@example.com' } }),
    );
    expect(started.status).toBe('awaiting_payment');
    expect(started.confirmed_in).toBe('dialog');
    const paymentUrl = new URL(started.order.payment_url as string);
    expect(paymentUrl.pathname).toMatch(/^\/pay\/cs_/);

    // The shopper pays on the (mock) Stripe page; Stripe tells the shop by a signed webhook.
    const sessionId = paymentUrl.pathname.split('/').pop() ?? '';
    const paid = await fetch(new URL(`/test/sessions/${sessionId}/pay`, stripeUrl), { method: 'POST' });
    expect(paid.status).toBe(200);
    const order = await waitForStatus(shopper, started.order.order_ref as string, 'paid');
    expect(order.status).toBe('paid');
    expect(order.paid_at).not.toBeNull();
    expect(order.total_usd).toBe(cart.total_usd);
  });

  it('holds nothing when the shopper says no, and asks in the chat when the client has no dialogs', async () => {
    const doubtful = await connect('decline');
    const sku = await plentiful(doubtful);
    const declined = structured(
      await doubtful.callTool({
        name: 'start_checkout',
        arguments: { cart_id: await cartWith(doubtful, sku, 1), email: 'e2e@example.com' },
      }),
    );
    expect(declined.status).toBe('not_confirmed');
    expect(declined.order).toBeNull();

    const plain = await connect();
    const cartId = await cartWith(plain, sku, 1);
    const args = { cart_id: cartId, email: 'e2e@example.com' };
    const asked = structured(await plain.callTool({ name: 'start_checkout', arguments: args }));
    expect(asked.status).toBe('needs_confirmation');
    expect(asked.order).toBeNull();
    const started = structured(
      await plain.callTool({ name: 'start_checkout', arguments: { ...args, confirmation: asked.confirmation } }),
    );
    expect(started.confirmed_in).toBe('chat');
    const cancelled = structured(
      await plain.callTool({ name: 'cancel_checkout', arguments: { order_ref: started.order.order_ref } }),
    );
    expect(cancelled.order.status).toBe('cancelled');
  });

  it('refuses webhooks that are not signed with the shared secret', async () => {
    // A complete, well-formed event: only the signature is wrong, so only the signature check can refuse it.
    const body = JSON.stringify({
      id: 'evt_forged0001',
      object: 'event',
      type: 'checkout.session.completed',
      created: Math.floor(Date.now() / 1000),
      livemode: false,
      data: {
        object: {
          id: 'cs_test_forged',
          object: 'checkout.session',
          status: 'complete',
          payment_status: 'paid',
          amount_total: 100,
          currency: 'usd',
          metadata: { order_id: '00000000-0000-4000-8000-000000000000' },
        },
      },
    });
    const forged = await fetch(new URL('/webhooks/stripe', mcpUrl), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'stripe-signature': signPayload(body, 'whsec_not0the0real0secret0abc', Math.floor(Date.now() / 1000)),
      },
      body,
    });
    expect(forged.status).toBe(400);
    expect(await forged.json()).toEqual({ error: 'invalid_signature' });
  });
});
