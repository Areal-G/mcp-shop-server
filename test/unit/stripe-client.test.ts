import { describe, expect, it } from 'vitest';
import { createStripeClient, StripeError, STRIPE_API_VERSION } from '../../src/stripe/client.js';

const SESSION = {
  id: 'cs_test_1',
  object: 'checkout.session',
  status: 'open',
  payment_status: 'unpaid',
  amount_total: 1000,
  currency: 'usd',
  url: 'https://pay.example/cs_test_1',
  client_reference_id: null,
  metadata: {},
  payment_intent: null,
  expires_at: 2_000_000_000,
};

type Reply = Response | Error;

/** A fetch that answers from a script and records every request it was given. */
function scripted(replies: Reply[]) {
  const requests: { url: string; init: RequestInit }[] = [];
  const fetchStub = ((url: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: url instanceof Request ? url.url : url.toString(), init: init ?? {} });
    const reply = replies.shift();
    if (!reply) return Promise.reject(new Error('no more scripted replies'));
    if (reply instanceof Error) return Promise.reject(reply);
    return Promise.resolve(reply);
  }) as typeof fetch;
  return { fetchStub, requests };
}

const ok = (body: unknown = SESSION) => new Response(JSON.stringify(body), { status: 200 });
const fail = (status: number, body: unknown = { error: { type: 'api_error', message: 'x' } }, headers = {}) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers });

function client(replies: Reply[]) {
  const { fetchStub, requests } = scripted(replies);
  const stripe = createStripeClient({
    apiBase: 'http://stripe.test/',
    secretKey: 'sk_test_unit0123456789abcdef',
    retryBaseMs: 1,
    fetch: fetchStub,
  });
  return { stripe, requests };
}

const input = {
  orderId: 'b3c0d3a0-0000-4000-8000-000000000001',
  orderNumber: 'RO-10001',
  email: 'a@example.org',
  lines: [{ name: 'Tent', description: 'Green', unitAmountCents: 1000, quantity: 1 }],
  shippingCents: 0,
  expiresAt: 2_000_000_000,
  successUrl: 'http://localhost/return',
  cancelUrl: 'http://localhost/return',
};

const header = (init: RequestInit, name: string): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.[name];

describe('Stripe client', () => {
  it('retries a create after a dropped connection with the same idempotency key', async () => {
    const { stripe, requests } = client([new TypeError('socket hang up'), fail(503), ok()]);
    expect((await stripe.createCheckoutSession(input)).id).toBe('cs_test_1');
    expect(requests).toHaveLength(3);
    const keys = requests.map((request) => header(request.init, 'Idempotency-Key'));
    expect(new Set(keys)).toEqual(new Set([`checkout-${input.orderId}`]));
    expect(header(requests[0]?.init ?? {}, 'Stripe-Version')).toBe(STRIPE_API_VERSION);
    expect(requests[0]?.url).toBe('http://stripe.test/v1/checkout/sessions');
  });

  it('gives up after three attempts and reports a transient failure', async () => {
    const { stripe, requests } = client([fail(500), fail(502, '<html>Bad gateway</html>'), fail(429)]);
    const error = await stripe.createCheckoutSession(input).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(StripeError);
    expect(error).toMatchObject({ status: 429, transient: true });
    expect(requests).toHaveLength(3);
  });

  it('keeps the status of a non-JSON error body', async () => {
    const { stripe } = client([fail(502, '<html>Bad gateway</html>'), fail(502, 'nope'), fail(502, '')]);
    await expect(stripe.retrieveCheckoutSession('cs_test_1')).rejects.toMatchObject({
      status: 502,
      message: 'Stripe answered 502',
    });
  });

  it('does not retry what retrying cannot fix', async () => {
    const refused = { error: { type: 'invalid_request_error', param: 'customer_email', message: 'Invalid email' } };
    const { stripe, requests } = client([fail(400, refused)]);
    await expect(stripe.createCheckoutSession(input)).rejects.toMatchObject({
      status: 400,
      param: 'customer_email',
      transient: false,
    });
    expect(requests).toHaveLength(1);
  });

  it('follows Stripe-Should-Retry over the status code', async () => {
    const noRetry = client([fail(503, { error: { type: 'api_error' } }, { 'stripe-should-retry': 'false' })]);
    await expect(noRetry.stripe.createCheckoutSession(input)).rejects.toMatchObject({ status: 503 });
    expect(noRetry.requests).toHaveLength(1);

    const retry = client([
      fail(409, { error: { type: 'idempotency_error' } }, { 'stripe-should-retry': 'true' }),
      ok(),
    ]);
    expect((await retry.stripe.createCheckoutSession(input)).id).toBe('cs_test_1');
  });

  it('retries an expire (safe to repeat: an expired session stays expired) without an idempotency key', async () => {
    const { stripe, requests } = client([fail(500), ok({ ...SESSION, status: 'expired' })]);
    expect((await stripe.expireCheckoutSession('cs_test_1')).status).toBe('expired');
    expect(requests.map((request) => header(request.init, 'Idempotency-Key'))).toEqual([undefined, undefined]);
  });

  it('refuses a success answer that is not a Checkout Session', async () => {
    const { stripe, requests } = client([ok({ id: 'not a session' })]);
    await expect(stripe.retrieveCheckoutSession('cs_test_1')).rejects.toMatchObject({
      message: 'Stripe answered with an unexpected body',
    });
    expect(requests).toHaveLength(1);
  });
});
