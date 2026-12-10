import * as z from 'zod';
import { CURRENCY } from '../shop/orders.js';

/**
 * The few Stripe Checkout calls the shop makes, over plain fetch in Stripe's wire format (form-encoded requests,
 * JSON responses, Idempotency-Key header). Docker Compose points it at the mock in src/mock-stripe; with
 * STRIPE_API_BASE=https://api.stripe.com and a test key the same code talks to Stripe's test mode.
 */

/** The API version every request asks for, so response shapes do not follow the account's default. */
export const STRIPE_API_VERSION = '2025-03-31.basil';

export interface CheckoutLine {
  name: string;
  description: string;
  unitAmountCents: number;
  quantity: number;
}

export interface CreateSessionInput {
  orderId: string;
  orderNumber: string;
  email: string;
  lines: CheckoutLine[];
  shippingCents: number;
  /** Unix seconds. Stripe accepts 30 minutes to 24 hours from now; see SESSION_MINUTES in shop/checkout.ts. */
  expiresAt: number;
  successUrl: string;
  cancelUrl: string;
}

/** The fields the shop reads from a session, checked at runtime like the webhook's events. */
const Session = z.looseObject({
  id: z.string().regex(/^cs_[A-Za-z0-9_]+$/),
  object: z.literal('checkout.session'),
  status: z.enum(['open', 'complete', 'expired']),
  payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
  url: z.string().nullable(),
  amount_total: z.number().int().nullable(),
  currency: z.string().nullable(),
  client_reference_id: z.string().nullable(),
  metadata: z.record(z.string(), z.string()).default({}),
  payment_intent: z.string().nullable(),
  expires_at: z.number().int(),
});
export type CheckoutSession = z.infer<typeof Session>;

export class StripeError extends Error {
  constructor(
    /** HTTP status; 0 when no answer arrived (network failure or timeout). */
    readonly status: number,
    readonly type: string,
    readonly stripeCode: string | undefined,
    message: string,
    readonly param?: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'StripeError';
  }

  /** Worth trying again later: no answer, a conflict, a rate limit or a failure on Stripe's side. */
  get transient(): boolean {
    return this.status === 0 || this.status === 409 || this.status === 429 || this.status >= 500;
  }
}

export interface StripeClient {
  createCheckoutSession(input: CreateSessionInput): Promise<CheckoutSession>;
  retrieveCheckoutSession(id: string): Promise<CheckoutSession>;
  expireCheckoutSession(id: string): Promise<CheckoutSession>;
}

export interface StripeClientOptions {
  apiBase: string;
  secretKey: string;
  /** Per attempt. */
  timeoutMs?: number;
  /** Attempts for calls that are safe to repeat (GETs, and POSTs with an idempotency key). */
  maxAttempts?: number;
  /** First backoff; doubles each attempt, with jitter. */
  retryBaseMs?: number;
  fetch?: typeof fetch;
}

/** Stripe's bracket notation: {line_items: [{price_data: {...}}]} -> line_items[0][price_data][...]=... */
export function formEncode(value: unknown, prefix = '', out = new URLSearchParams()): URLSearchParams {
  if (value === undefined || value === null) return out;
  if (Array.isArray(value)) {
    value.forEach((item, index) => formEncode(item, `${prefix}[${index}]`, out));
  } else if (typeof value === 'object') {
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      formEncode(item, prefix ? `${prefix}[${key}]` : key, out);
    }
  } else if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    out.append(prefix, String(value));
  }
  return out;
}

const ErrorBody = z.object({
  error: z.looseObject({
    type: z.string().optional(),
    code: z.string().optional(),
    param: z.string().optional(),
    message: z.string().optional(),
  }),
});

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

type Attempt = { session: CheckoutSession } | { error: StripeError; retry: boolean };

export function createStripeClient(options: StripeClientOptions): StripeClient {
  const base = options.apiBase.replace(/\/+$/, '');
  const doFetch = options.fetch ?? fetch;
  const maxAttempts = options.maxAttempts ?? 3;
  const retryBaseMs = options.retryBaseMs ?? 250;

  /** One HTTP exchange. Never throws: any failure comes back with whether a retry could help. */
  async function once(
    method: 'GET' | 'POST',
    path: string,
    headers: Record<string, string>,
    body: string | undefined,
  ): Promise<Attempt> {
    let response: Response;
    let text: string;
    try {
      response = await doFetch(`${base}${path}`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });
      text = await response.text();
    } catch (error) {
      return {
        error: new StripeError(0, 'api_connection_error', undefined, 'No answer from Stripe', undefined, {
          cause: error,
        }),
        retry: true,
      };
    }
    // Error bodies from a proxy in front of Stripe may be HTML: the status is kept either way.
    const json = parseJson(text);
    if (!response.ok) {
      const parsed = ErrorBody.safeParse(json);
      const detail = parsed.success ? parsed.data.error : {};
      const error = new StripeError(
        response.status,
        detail.type ?? 'api_error',
        detail.code,
        detail.message ?? `Stripe answered ${response.status}`,
        detail.param,
      );
      // Stripe says explicitly when a retry can or cannot help; that wins over the status code.
      const should = response.headers.get('stripe-should-retry');
      return { error, retry: should === null ? error.transient : should === 'true' };
    }
    const session = Session.safeParse(json);
    if (!session.success) {
      return {
        error: new StripeError(response.status, 'api_error', undefined, 'Stripe answered with an unexpected body'),
        retry: false,
      };
    }
    return { session: session.data };
  }

  async function request(
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
    idempotencyKey?: string,
    safeToRepeat = false,
  ): Promise<CheckoutSession> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${options.secretKey}`,
      'Stripe-Version': STRIPE_API_VERSION,
    };
    if (body !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    // The same key on every attempt, so a POST whose answer was lost is never applied twice.
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    const encoded = body === undefined ? undefined : formEncode(body).toString();
    const attempts = method === 'GET' || idempotencyKey || safeToRepeat ? maxAttempts : 1;
    for (let attempt = 1; ; attempt += 1) {
      const result = await once(method, path, headers, encoded);
      if ('session' in result) return result.session;
      if (!result.retry || attempt >= attempts) throw result.error;
      const delay = retryBaseMs * 2 ** (attempt - 1);
      await new Promise((resolve) => setTimeout(resolve, delay / 2 + Math.random() * delay));
    }
  }

  return {
    createCheckoutSession(input) {
      return request(
        'POST',
        '/v1/checkout/sessions',
        {
          mode: 'payment',
          // Cards only: delayed methods (bank debits) would settle days after the hold ended.
          payment_method_types: ['card'],
          customer_email: input.email,
          client_reference_id: input.orderId,
          metadata: {
            order_id: input.orderId,
            order_number: input.orderNumber,
          },
          expires_at: input.expiresAt,
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
          line_items: [
            ...input.lines.map((line) => ({
              quantity: line.quantity,
              price_data: {
                currency: CURRENCY,
                unit_amount: line.unitAmountCents,
                product_data: {
                  name: line.name,
                  description: line.description,
                },
              },
            })),
            ...(input.shippingCents > 0
              ? [
                  {
                    quantity: 1,
                    price_data: {
                      currency: CURRENCY,
                      unit_amount: input.shippingCents,
                      product_data: { name: 'Shipping' },
                    },
                  },
                ]
              : []),
          ],
        },
        // One order, one session: a retried call returns the session created the first time.
        `checkout-${input.orderId}`,
      );
    },
    retrieveCheckoutSession: (id) => request('GET', `/v1/checkout/sessions/${encodeURIComponent(id)}`),
    // Safe to repeat without an idempotency key: a second expire is refused as "not open", which callers handle. A
    // fixed key would make Stripe replay a first failure for 24 hours.
    expireCheckoutSession: (id) =>
      request('POST', `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`, {}, undefined, true),
  };
}
