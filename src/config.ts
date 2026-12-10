import * as z from 'zod';

const csv = z.string().transform((value) =>
  value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean),
);

/** Values copied from an example file must never reach production. */
const PLACEHOLDER = /change[-_ ]?me|replace[-_ ]?me|example|placeholder|^x+$/i;
const Secret = z
  .string()
  .min(32, 'must be at least 32 characters')
  .refine(
    (value) => !PLACEHOLDER.test(value) && new Set(value).size >= 12,
    'looks like a placeholder; use a random value',
  );

const HttpUrl = z.url({ protocol: /^https?$/, error: 'must be an http:// or https:// URL' });

/**
 * Plain http only to this machine or to a Docker service name (no dot, like mock-stripe): anything else would send
 * the secret key across a network unencrypted.
 */
const StripeBase = HttpUrl.refine((value) => {
  const url = new URL(value);
  return (
    url.protocol === 'https:' ||
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    !url.hostname.includes('.')
  );
}, 'must use https:// unless it is localhost or a Docker service name');

const Origin = z
  .string()
  .refine(
    (value) => URL.canParse(value) && new URL(value).origin === value,
    'must be an origin like https://example.com',
  );

const Common = z.object({
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  /** The runtime database role (shop_app); migrations run separately as the owner. */
  DATABASE_URL: z.string().min(1),
  /** Signs cart and order handles and pending confirmations. The same on every instance. */
  SIGNING_SECRET: Secret,
  /** Stripe's API, or the mock in this repository (docker compose sets http://mock-stripe:12111). */
  STRIPE_API_BASE: StripeBase.default('https://api.stripe.com'),
  /** Test-mode keys only: this is a demo, and a live key would take real money. */
  STRIPE_SECRET_KEY: z.string().regex(/^sk_test_[A-Za-z0-9]{16,}$/, 'must be a Stripe test-mode key (sk_test_...)'),
  /** Where the shopper lands after paying or giving up (the order is looked up by its handle in the URL). */
  PUBLIC_URL: HttpUrl.default('http://localhost:3100'),
  /** How long stock is held for a checkout. At most 30: Stripe keeps a session open at least 30 minutes. */
  HOLD_MINUTES: z.coerce.number().int().min(5).max(30).default(15),
  /** Tool calls per minute per caller (client address, or the local process). */
  RATE_LIMIT_CALLS_PER_MINUTE: z.coerce.number().int().positive().default(120),
  /** Checkouts started per minute per caller. */
  RATE_LIMIT_CHECKOUTS_PER_MINUTE: z.coerce.number().int().positive().default(10),
  /** Unpaid checkouts one caller may have open at once: one caller cannot hold the whole stock. */
  MAX_OPEN_CHECKOUTS_PER_CALLER: z.coerce.number().int().positive().default(3),
});

const HttpEnv = Common.extend({
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(1).max(65_535).default(3100),
  /** Host names the server answers to (DNS rebinding protection). */
  ALLOWED_HOSTS: csv.default(['localhost', '127.0.0.1']),
  /**
   * Full browser origins (scheme, host and port) allowed to call /mcp. Empty by default: MCP clients are not web
   * pages, so any request a browser marks with an Origin header is refused. Requests without one are not affected.
   */
  ALLOWED_ORIGINS: csv.pipe(z.array(Origin)).default([]),
  /** Signs the webhooks Stripe sends to /webhooks/stripe. */
  STRIPE_WEBHOOK_SECRET: z.string().regex(/^whsec_[A-Za-z0-9]{16,}$/, 'must look like whsec_...'),
  /**
   * Behind reverse proxies, how many of them add X-Forwarded-For. Rate limits key on the client address, so too
   * low puts every client in one bucket and too high lets clients choose their own address.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).default(0),
  /** Every HTTP request per minute per client address, in memory per instance (tool calls also have their own). */
  RATE_LIMIT_HTTP_PER_MINUTE: z.coerce.number().int().positive().default(600),
  /** After SIGTERM, how long /readyz says "not ready" before the server stops taking connections. */
  DRAIN_DELAY_MS: z.coerce.number().int().min(0).max(30_000).default(2_000),
});

export type HttpConfig = z.infer<typeof HttpEnv>;
export type StdioConfig = z.infer<typeof Common>;
export type LogLevel = StdioConfig['LOG_LEVEL'];

export function loadHttpConfig(env: NodeJS.ProcessEnv = process.env): HttpConfig {
  return parse(HttpEnv, env);
}

export function loadStdioConfig(env: NodeJS.ProcessEnv = process.env): StdioConfig {
  return parse(Common, env);
}

function parse<T extends z.ZodType>(schema: T, env: NodeJS.ProcessEnv): z.infer<T> {
  // An empty value (a copied .env.example) means "not set", so the default applies.
  const set = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined && value !== ''));
  const result = schema.safeParse(set);
  if (!result.success) {
    // Name the variables, never their values: some are secrets.
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n  ${problems.join('\n  ')}`);
  }
  return result.data;
}
