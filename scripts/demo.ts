/**
 * A scripted session against the running stack (docker compose up), printed the way a person would see it: a
 * shopper fills a cart, confirms the order in their app, pays on the (mock) Stripe page and the webhook marks the
 * order paid; a shopper whose app has no dialogs confirms in the chat instead; then six shoppers race for the last
 * trail tents. Run with: npm run demo (on a fresh stack: it starts 8 checkouts, near the default 10 a minute)
 * SHOP_MCP_URL and STRIPE_URL default to the compose ports on localhost.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const MCP_URL = process.env.SHOP_MCP_URL ?? 'http://localhost:3100/mcp';
const STRIPE_URL = process.env.STRIPE_URL ?? 'http://localhost:12111';

const color = process.stdout.isTTY || process.env.FORCE_COLOR ? (code: number) => `\u001B[${code}m` : () => '';
const dim = (text: string) => `${color(2)}${text}${color(0)}`;
const bold = (text: string) => `${color(1)}${text}${color(0)}`;
const green = (text: string) => `${color(32)}${text}${color(0)}`;
const red = (text: string) => `${color(31)}${text}${color(0)}`;
const cyan = (text: string) => `${color(36)}${text}${color(0)}`;
const say = (line = '') => {
  process.stdout.write(`${line}\n`);
};

type Result = { structuredContent?: Record<string, unknown>; isError?: boolean; content?: { text?: string }[] };

async function connect(onConfirm?: (question: string) => boolean): Promise<Client> {
  const client = new Client(
    { name: 'shop-demo', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' }, ...(onConfirm ? { capabilities: { elicitation: { form: {} } } } : {}) },
  );
  if (onConfirm) {
    client.setRequestHandler('elicitation/create', (request) => {
      const question = 'message' in request.params ? request.params.message : '';
      return onConfirm(question) ? { action: 'accept', content: { confirm: true } } : { action: 'decline' };
    });
  }
  await client.connect(new StreamableHTTPClientTransport(new URL(MCP_URL)));
  return client;
}

/** The first line of a tool's text; the rest is a JSON copy of the result for models. */
const firstLine = (result: Result): string => (result.content?.[0]?.text ?? '').split('\n')[0] ?? '';

async function call(client: Client, name: string, args: Record<string, unknown>, quiet = false): Promise<Result> {
  // A confirmation is a long signed token: show its start only.
  const shown =
    typeof args.confirmation === 'string' ? { ...args, confirmation: `${args.confirmation.slice(0, 12)}…` } : args;
  if (!quiet) say(`${cyan(`assistant ▸ ${name}`)} ${dim(JSON.stringify(shown))}`);
  const result = (await client.callTool({ name, arguments: args })) as Result;
  if (!quiet) say(result.isError ? red(`  ✗ ${firstLine(result)}`) : green(`  ✓ ${firstLine(result)}`));
  return result;
}

const fail = (error: unknown): never => {
  process.stderr.write(`demo failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.stderr.write(`Is the stack running? docker compose up -d --wait (MCP at ${MCP_URL})\n`);
  process.exit(1);
};
process.on('unhandledRejection', fail);
process.on('uncaughtException', fail);

const sam = await connect((question) => {
  say(`  ${bold('Sam’s app asks:')} ${question}`);
  say(`  ${bold('Sam:')} Yes`);
  return true;
});

say(bold('1. Sam wants a headlamp and a water filter for a trip'));
await call(sam, 'search_products', { query: 'headlamp', limit: 3 });
const cartId = (await call(sam, 'add_to_cart', { sku: 'LAMP-BCN400', quantity: 1 })).structuredContent
  ?.cart_id as string;
await call(sam, 'add_to_cart', { cart_id: cartId, sku: 'FILT-CLEAR', quantity: 1 });
say();

say(bold('2. Checkout: the app asks Sam first, then the stock is held while Sam pays'));
const started =
  (await call(sam, 'start_checkout', { cart_id: cartId, email: 'sam@example.com' })).structuredContent ?? {};
const order = started.order as { order_ref: string; number: string; payment_url: string; hold_expires_at: string };
say(dim(`     ${order.number}: pay at ${order.payment_url}`));
say(dim(`     stock held until ${order.hold_expires_at.slice(11, 16)} UTC`));
say();

say(bold('3. Sam pays on the Stripe page; Stripe tells the shop with a signed webhook'));
const sessionId = new URL(order.payment_url).pathname.split('/').pop() ?? '';
await fetch(new URL(`/test/sessions/${sessionId}/pay`, STRIPE_URL), { method: 'POST' });
say(dim('     (test payment made on the mock Stripe page)'));
for (let i = 0; i < 40; i += 1) {
  const latest = (await call(sam, 'order_status', { order_ref: order.order_ref }, true)).structuredContent?.order as
    { status: string } | undefined;
  const status = latest?.status;
  if (status === 'paid') break;
  await new Promise((resolve) => setTimeout(resolve, 250));
}
await call(sam, 'order_status', { order_ref: order.order_ref });
say();

say(bold('4. Alex’s app cannot show a dialog, so the assistant asks in the chat'));
const alex = await connect();
const alexCart = (await call(alex, 'add_to_cart', { sku: 'BAG-MEAD-REG', quantity: 1 })).structuredContent
  ?.cart_id as string;
const asked = (await call(alex, 'start_checkout', { cart_id: alexCart, email: 'alex@example.com' })).structuredContent;
say(`  ${bold('assistant to Alex:')} ${String(asked?.summary)} Shall I place it?`);
say(`  ${bold('Alex:')} Yes`);
const alexOrder = (
  await call(alex, 'start_checkout', {
    cart_id: alexCart,
    email: 'alex@example.com',
    confirmation: asked?.confirmation,
  })
).structuredContent?.order as { order_ref: string };
await call(alex, 'cancel_checkout', { order_ref: alexOrder.order_ref });
say(dim('     (Alex changed their mind: the payment link is ended and the sleeping bag is back on sale)'));
say();

say(bold('5. Six shoppers check out the green trail tent at the same moment'));
const product = (await call(sam, 'get_product', { slug: 'trailhead-2p-tent' }, true)).structuredContent?.product as {
  variants: { sku: string; available: number }[];
};
const tent = product.variants.find((variant) => variant.sku === 'TENT-TRAIL2-GRN');
say(dim(`     TENT-TRAIL2-GRN: ${tent?.available ?? 0} available`));
const shoppers = await Promise.all(Array.from({ length: 6 }, () => connect(() => true)));
const carts = await Promise.all(
  shoppers.map(
    async (client) =>
      (await call(client, 'add_to_cart', { sku: 'TENT-TRAIL2-GRN', quantity: 1 }, true)).structuredContent
        ?.cart_id as string,
  ),
);
const results = await Promise.all(
  shoppers.map((client, i) =>
    call(client, 'start_checkout', { cart_id: carts[i], email: `shopper${i + 1}@example.com` }, true),
  ),
);
results.forEach((result, i) => {
  say(`  shopper ${i + 1}: ${result.isError ? red(`✗ ${firstLine(result)}`) : green(`✓ ${firstLine(result)}`)}`);
});
// Give the tents back, so the demo can run again.
await Promise.all(
  results.map(async (result, i) => {
    const ref = (result.structuredContent?.order as { order_ref?: string } | null | undefined)?.order_ref;
    const client = shoppers[i];
    if (ref && client) await call(client, 'cancel_checkout', { order_ref: ref }, true);
  }),
);
say(dim('     (the held tents were released again afterwards)'));

await Promise.allSettled([sam, alex, ...shoppers].map((client) => client.close()));
