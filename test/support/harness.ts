import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createApp } from '../../src/http/app.js';
import { createLogger } from '../../src/logger.js';
import { createDeps } from '../../src/mcp/deps.js';
import { createMockStripe } from '../../src/mock-stripe/app.js';
import { createStripeClient, type StripeClient } from '../../src/stripe/client.js';
import { createTestDatabase } from './database.js';

export const SIGNING_SECRET = 'test-signing-secret-7d2e9a4c1b8f3e6a0d5c9b2e';
export const STRIPE_SECRET_KEY = 'sk_test_harness0123456789abcdef';
export const STRIPE_WEBHOOK_SECRET = 'whsec_harness0123456789abcdef';

/** 'unticked' accepts the dialog with the confirm box cleared. */
export type Answer = 'accept' | 'unticked' | 'decline' | 'cancel';
export type Elicitation = Answer | ((message: string) => Answer | Promise<Answer>);

export interface HarnessOptions {
  callsPerMinute?: number;
  checkoutsPerMinute?: number;
  openCheckouts?: number;
  httpRequestsPerMinute?: number;
  holdMinutes?: number;
  /** Wraps the real Stripe client (pointed at the mock), e.g. to make one call fail. */
  stripe?: (real: StripeClient) => StripeClient;
}

export interface ConnectOptions {
  /** The client can show a dialog, and answers it this way. */
  elicitation?: Elicitation;
  /** Declared elicitation capability, when it should differ from what `elicitation` implies. */
  capabilities?: Record<string, unknown>;
  /** Sees (and may change) every HTTP request the client sends. */
  fetch?: typeof fetch;
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
}

/**
 * The real shop (Express, MCP handler, webhook endpoint) and the mock Stripe, each on a random local port, wired to
 * each other like the compose stack, over a fresh Postgres database. The shop connects as shop_app, so a missing
 * grant fails the tests.
 */
export async function startHarness(options: HarnessOptions = {}) {
  const database = await createTestDatabase();
  const logger = createLogger((process.env.TEST_LOG_LEVEL as 'debug' | undefined) ?? 'silent');
  const shopServer = createServer();
  const stripeServer = createServer();
  const shopPort = await listen(shopServer);
  const stripePort = await listen(stripeServer);
  const shopUrl = `http://localhost:${shopPort}`;
  const stripeUrl = `http://127.0.0.1:${stripePort}`;

  const mock = createMockStripe({
    secretKey: STRIPE_SECRET_KEY,
    webhookSecret: STRIPE_WEBHOOK_SECRET,
    webhookUrl: `${shopUrl}/webhooks/stripe`,
    publicUrl: stripeUrl,
    retryDelaysMs: [50, 100],
  });
  stripeServer.on('request', mock.app);

  const realStripe = createStripeClient({ apiBase: stripeUrl, secretKey: STRIPE_SECRET_KEY, retryBaseMs: 5 });
  const deps = createDeps({
    db: database.appDb,
    logger,
    stripe: options.stripe ? options.stripe(realStripe) : realStripe,
    signingSecret: SIGNING_SECRET,
    holdMinutes: options.holdMinutes ?? 15,
    publicUrl: shopUrl,
    callsPerMinute: options.callsPerMinute ?? 100_000,
    checkoutsPerMinute: options.checkoutsPerMinute ?? 100_000,
    openCheckouts: options.openCheckouts ?? 1_000,
  });
  const { app, close, startDraining } = createApp({
    host: '127.0.0.1',
    allowedHosts: ['localhost', '127.0.0.1'],
    allowedOrigins: [],
    trustProxyHops: 0,
    httpRequestsPerMinute: options.httpRequestsPerMinute ?? 100_000,
    webhookSecret: STRIPE_WEBHOOK_SECRET,
    deps,
    db: database.appDb,
    logger,
  });
  shopServer.on('request', app);

  const clients: Client[] = [];
  const mcpUrl = new URL(`${shopUrl}/mcp`);

  /** An MCP client. With an elicitation answer it can show the checkout question and answers it that way. */
  async function connect(how: Elicitation | ConnectOptions = {}): Promise<Client> {
    const opts: ConnectOptions = typeof how === 'object' ? how : { elicitation: how };
    const elicitation = opts.elicitation;
    const capabilities = opts.capabilities ?? (elicitation ? { elicitation: { form: {} } } : undefined);
    const client = new Client(
      { name: 'test-client', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' }, ...(capabilities ? { capabilities } : {}) },
    );
    if (elicitation) {
      client.setRequestHandler('elicitation/create', async (request) => {
        const message = 'message' in request.params ? request.params.message : '';
        const action = typeof elicitation === 'function' ? await elicitation(message) : elicitation;
        if (action === 'accept') return { action, content: { confirm: true } };
        if (action === 'unticked') return { action: 'accept' as const, content: { confirm: false } };
        return { action };
      });
    }
    await client.connect(new StreamableHTTPClientTransport(mcpUrl, opts.fetch ? { fetch: opts.fetch } : {}));
    clients.push(client);
    return client;
  }

  /** Plays the shopper on Stripe's payment page; resolves once the webhook was delivered. */
  async function pay(paymentUrl: string): Promise<void> {
    const sessionId = paymentUrl.split('/').pop() ?? '';
    const response = await fetch(`${stripeUrl}/test/sessions/${sessionId}/pay`, { method: 'POST' });
    if (!response.ok) throw new Error(`pay failed: ${response.status} ${await response.text()}`);
    await mock.idle();
  }

  return {
    shopUrl,
    stripeUrl,
    mcpUrl,
    deps,
    mock,
    logger,
    realStripe,
    /** Owner connection, for setup and inspection. */
    db: database.db,
    appDb: database.appDb,
    connect,
    pay,
    startDraining,
    async close() {
      await Promise.allSettled(clients.map((client) => client.close()));
      mock.close();
      await close();
      await closeServer(shopServer);
      await closeServer(stripeServer);
      await database.drop();
    },
  };
}

export type Harness = Awaited<ReturnType<typeof startHarness>>;

/** structuredContent of a successful tool result, typed loosely for assertions. */
export function data(result: unknown): Record<string, any> {
  const { structuredContent, isError, content } = result as {
    structuredContent?: Record<string, any>;
    isError?: boolean;
    content?: { text?: string }[];
  };
  if (isError || !structuredContent) throw new Error(`Expected a successful result, got: ${content?.[0]?.text}`);
  return structuredContent;
}

/** The code, message and details of a tool error ("[code] message" then a JSON line). */
export function err(result: unknown): { code: string; message: string } & Record<string, any> {
  const { isError, content } = result as { isError?: boolean; content?: { text?: string }[] };
  if (!isError) throw new Error(`Expected a tool error, got: ${JSON.stringify(result)}`);
  const text = content?.[0]?.text ?? '';
  const newline = text.lastIndexOf('\n');
  const match = /^\[(\w+)\] ([\s\S]*)$/.exec(text.slice(0, newline));
  if (!match) throw new Error(`Malformed tool error: ${text}`);
  const details = (JSON.parse(text.slice(newline + 1)) as { error: Record<string, unknown> }).error;
  return { ...details, code: match[1] ?? '', message: match[2] ?? '' };
}

export const call = (client: Client, name: string, args: Record<string, unknown> = {}) =>
  client.callTool({ name, arguments: args });

/** A new cart with these lines; returns its cart_id. */
export async function cartWith(client: Client, lines: [sku: string, quantity: number][]): Promise<string> {
  let cartId: string | undefined;
  for (const [sku, quantity] of lines) {
    const cart = data(await call(client, 'add_to_cart', { ...(cartId ? { cart_id: cartId } : {}), sku, quantity }));
    cartId = cart.cart_id as string;
  }
  if (!cartId) throw new Error('no lines');
  return cartId;
}

/**
 * Checks out from a client that cannot show dialogs, the way a model must: the first call returns
 * needs_confirmation, the shopper says yes in the chat, the second call carries the confirmation back.
 */
export async function checkoutInChat(client: Client, cartId: string, email: string): Promise<unknown> {
  const first = data(await call(client, 'start_checkout', { cart_id: cartId, email }));
  if (first.status !== 'needs_confirmation') throw new Error(`expected needs_confirmation, got ${first.status}`);
  return call(client, 'start_checkout', { cart_id: cartId, email, confirmation: first.confirmation });
}

/** Stock of one SKU, read as the owner. */
export async function stock(h: Harness, sku: string): Promise<{ onHand: number; reserved: number }> {
  const { rows } = await h.db.query<{ on_hand: number; reserved: number }>(
    'SELECT on_hand, reserved FROM variants WHERE sku = $1',
    [sku],
  );
  const row = rows[0];
  if (!row) throw new Error(`no variant ${sku}`);
  return { onHand: row.on_hand, reserved: row.reserved };
}

/** A variant of its own for one test (so tests never share stock), as the owner. Returns its SKU. */
export async function freshSku(h: Harness, options: { stock: number; priceCents?: number }): Promise<string> {
  const sku = `TEST-${Math.random().toString(36).slice(2, 10).toUpperCase()}`;
  await h.db.query(
    `INSERT INTO variants (sku, product_id, label, price_cents, on_hand)
     VALUES ($1, (SELECT id FROM products WHERE slug = 'water-filter'), 'Test', $2, $3)`,
    [sku, options.priceCents ?? 2_000, options.stock],
  );
  return sku;
}

/** Makes an order's hold end now (as the owner), so the sweep picks it up. */
export async function endHold(h: Harness, orderNumber: string): Promise<void> {
  await h.db.query(
    `UPDATE orders SET hold_expires_at = now() - interval '1 second', next_sweep_at = now() - interval '1 second'
      WHERE number = $1`,
    [orderNumber],
  );
}

/** The mock's session behind a payment link. */
export function sessionOf(h: Harness, paymentUrl: string) {
  const session = h.mock.sessions.get(paymentUrl.split('/').pop() ?? '');
  if (!session) throw new Error(`no session for ${paymentUrl}`);
  return session;
}
