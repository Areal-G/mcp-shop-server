/**
 * Measures tool-call latency against the running stack (docker compose up), end to end over HTTP: rate limit,
 * handle check, the query, and for checkout the stock hold, the Checkout Session at the (mock) Stripe API and the
 * release. The default limits would stop it, so start the server with higher ones first:
 *   RATE_LIMIT_CALLS_PER_MINUTE=100000 RATE_LIMIT_CHECKOUTS_PER_MINUTE=100000 RATE_LIMIT_HTTP_PER_MINUTE=100000 \
 *     LOG_LEVEL=warn docker compose up -d shop-mcp
 *   npm run bench [-- calls-per-tool]
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const MCP_URL = process.env.SHOP_MCP_URL ?? 'http://localhost:3100/mcp';
const perTool = Number(process.argv[2] ?? 200);
if (!Number.isInteger(perTool) || perTool < 10 || perTool > 10_000) {
  process.stderr.write('Usage: npm run bench [-- calls-per-tool], with calls-per-tool from 10 to 10000\n');
  process.exit(2);
}
const client = new Client({ name: 'shop-bench', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)));

type Result = { structuredContent?: Record<string, unknown>; isError?: boolean; content?: { text?: string }[] };
const run = async (name: string, args: Record<string, unknown>): Promise<Result> => {
  const result = (await client.callTool({ name, arguments: args })) as Result;
  if (result.isError) throw new Error(`${name} failed: ${result.content?.[0]?.text ?? ''}`);
  return result;
};

const cartId = (await run('add_to_cart', { sku: 'LAMP-BCN400', quantity: 1 })).structuredContent?.cart_id as string;
let quantity = 1;
const cases: [string, () => Promise<unknown>][] = [
  ['search_products', () => run('search_products', { query: 'tent', limit: 10 })],
  ['get_product', () => run('get_product', { slug: 'trailhead-2p-tent' })],
  ['view_cart', () => run('view_cart', { cart_id: cartId })],
  [
    'update_cart_item',
    () => {
      quantity = quantity === 1 ? 2 : 1;
      return run('update_cart_item', { cart_id: cartId, sku: 'LAMP-BCN400', quantity });
    },
  ],
  [
    // The shopper's yes in the chat (this client shows no dialogs), the hold and the Stripe session, the cancel.
    'checkout+cancel',
    async () => {
      const args = { cart_id: cartId, email: 'bench@example.com' };
      const asked = await run('start_checkout', args);
      const started = await run('start_checkout', { ...args, confirmation: asked.structuredContent?.confirmation });
      const orderRef = (started.structuredContent?.order as { order_ref: string }).order_ref;
      await run('cancel_checkout', { order_ref: orderRef });
    },
  ],
];

const percentile = (sorted: number[], p: number): number =>
  sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))] ?? 0;

process.stdout.write(`${perTool} sequential calls per tool, after 10 warm-up calls\n\n`);
process.stdout.write(`${'tool'.padEnd(18)}${'p50'.padStart(9)}${'p95'.padStart(9)}${'p99'.padStart(9)}\n`);
for (const [name, once] of cases) {
  for (let i = 0; i < 10; i += 1) await once();
  const times: number[] = [];
  for (let i = 0; i < perTool; i += 1) {
    const started = performance.now();
    await once();
    times.push(performance.now() - started);
  }
  times.sort((a, b) => a - b);
  const ms = (value: number) => `${value.toFixed(1)} ms`.padStart(9);
  process.stdout.write(
    `${name.padEnd(18)}${ms(percentile(times, 0.5))}${ms(percentile(times, 0.95))}${ms(percentile(times, 0.99))}\n`,
  );
}
await client.close();
