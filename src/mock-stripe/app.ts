import { randomBytes } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { STRIPE_API_VERSION, type CheckoutSession } from '../stripe/client.js';
import { signPayload } from '../stripe/signature.js';

/**
 * A stand-in for the parts of Stripe the shop uses, so the whole flow runs offline and in CI with no account:
 *
 *   POST /v1/checkout/sessions            create (form-encoded, Idempotency-Key honoured like Stripe)
 *   GET  /v1/checkout/sessions/:id        retrieve
 *   POST /v1/checkout/sessions/:id/expire expire (open sessions only, like Stripe)
 *
 * and, outside Stripe's API, what a test or a demo needs to play the shopper and Stripe's delivery system:
 *
 *   GET  /pay/:id                         the hosted payment page (a single "Pay" button)
 *   POST /test/sessions/:id/pay           pay the session: it completes and a signed webhook is sent
 *   POST /test/events/:id/resend          deliver an event again (Stripe does this on any non-2xx)
 *   GET  /test/events                     every event and its delivery attempts
 *   POST /test/faults                     make the next N API calls fail ({status, count}), to test retries
 *
 * Wire formats follow Stripe's: errors are {error: {type, code, message}}, events carry the session in
 * data.object, and webhooks are signed with `Stripe-Signature: t=...,v1=...`.
 */

export interface MockStripeOptions {
  secretKey: string;
  webhookSecret: string;
  /** Where webhooks are delivered (the shop's /webhooks/stripe). */
  webhookUrl: string;
  /** The address shoppers open (payment pages). */
  publicUrl: string;
  /** Backoff between delivery attempts; Stripe uses hours, tests use milliseconds. */
  retryDelaysMs?: number[];
  log?: (level: 'info' | 'error', message: string) => void;
  /** Sessions, events and idempotency keys kept in memory; the oldest go first. */
  maxStored?: number;
}

interface StoredSession extends CheckoutSession {
  success_url: string;
  cancel_url: string;
  customer_email: string | null;
  line_items: { description: string; quantity: number; amount_total: number }[];
}

interface Delivery {
  at: string;
  status: number | null;
  error?: string;
}

interface StoredEvent {
  id: string;
  type: string;
  body: string;
  deliveries: Delivery[];
}

export interface MockStripe {
  app: Express;
  sessions: Map<string, StoredSession>;
  events: StoredEvent[];
  /** Sends an event for a session, as Stripe would (tests use it for events the pay page never causes). */
  emit: (type: string, sessionId: string) => StoredEvent;
  /** Resolves when every delivery in flight has finished (tests wait on it). */
  idle: () => Promise<void>;
  /** Stops retries and the expiry timer. */
  close: () => void;
}

/** A line item as express.urlencoded parses Stripe's bracket notation: every leaf is a string. */
interface FormLine {
  quantity?: string;
  price_data?: { unit_amount?: string; currency?: string; product_data?: { name?: string } };
}

const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
/** Stripe-style ids: a prefix, then letters and digits only. */
const id = (prefix: string): string =>
  `${prefix}_test_${[...randomBytes(24)].map((byte) => ALPHANUMERIC[byte % ALPHANUMERIC.length]).join('')}`;
const now = (): number => Math.floor(Date.now() / 1000);

class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
    readonly code?: string,
    readonly param?: string,
  ) {
    super(message);
  }
}

export function createMockStripe(options: MockStripeOptions): MockStripe {
  const sessions = new Map<string, StoredSession>();
  const events: StoredEvent[] = [];
  const idempotency = new Map<string, { fingerprint: string; status: number; body: unknown }>();
  const inFlight = new Set<Promise<void>>();
  const timers = new Set<NodeJS.Timeout>();
  const delays = options.retryDelaysMs ?? [1_000, 5_000, 30_000];
  const log = options.log ?? (() => undefined);
  const maxStored = options.maxStored ?? 10_000;
  const faults = { status: 0, count: 0 };
  let closed = false;

  /** Keeps a long-running demo container's memory flat: past the cap, the oldest entries are dropped. */
  function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
    map.set(key, value);
    while (map.size > maxStored) {
      const oldest = map.keys().next();
      if (oldest.done) break;
      map.delete(oldest.value);
    }
  }

  const app = express();
  app.disable('x-powered-by');
  app.get('/healthz', (_req: Request, res: Response) => {
    res.json({ ok: true });
  });
  // Stripe's API takes form-encoded bodies with bracket notation (line_items[0][price_data][unit_amount]).
  app.use('/v1', express.urlencoded({ extended: true, limit: '64kb' }));

  app.use('/v1', (req: Request, _res: Response, next: NextFunction) => {
    if (req.headers.authorization !== `Bearer ${options.secretKey}`) {
      next(new ApiError(401, 'invalid_request_error', 'Invalid API Key provided.'));
      return;
    }
    if (faults.count > 0) {
      faults.count -= 1;
      next(new ApiError(faults.status, 'api_error', `Injected failure (${faults.status}).`));
      return;
    }
    next();
  });

  /** Stripe replays the first response for a reused key, and refuses the key with different parameters. */
  const withIdempotency =
    (handler: (req: Request) => { status: number; body: unknown }) => (req: Request, res: Response) => {
      const key = req.header('idempotency-key');
      const fingerprint = `${req.method} ${req.path} ${JSON.stringify(req.body)}`;
      if (key) {
        const prior = idempotency.get(key);
        if (prior) {
          if (prior.fingerprint !== fingerprint) {
            throw new ApiError(
              400,
              'idempotency_error',
              'Keys for idempotent requests can only be used with the same parameters they were first used with.',
            );
          }
          res.status(prior.status).set('Idempotent-Replayed', 'true').json(prior.body);
          return;
        }
      }
      const result = handler(req);
      if (key) remember(idempotency, key, { fingerprint, ...result });
      res.status(result.status).json(result.body);
    };

  app.post(
    '/v1/checkout/sessions',
    withIdempotency((req) => {
      const body = req.body as Record<string, unknown>;
      if (body.mode !== 'payment')
        throw new ApiError(400, 'invalid_request_error', 'Only mode=payment is supported.', undefined, 'mode');
      const lines = Array.isArray(body.line_items) ? (body.line_items as FormLine[]) : [];
      if (lines.length === 0 || lines.length > 100) {
        throw new ApiError(
          400,
          'invalid_request_error',
          'line_items must have 1 to 100 entries.',
          undefined,
          'line_items',
        );
      }
      const items = lines.map((line, index) => {
        const quantity = Number(line.quantity);
        const amount = Number(line.price_data?.unit_amount);
        const currency = line.price_data?.currency ?? '';
        const name = line.price_data?.product_data?.name ?? '';
        if (
          !Number.isInteger(quantity) ||
          quantity < 1 ||
          !Number.isInteger(amount) ||
          amount < 1 ||
          currency !== 'usd' ||
          !name
        ) {
          throw new ApiError(
            400,
            'invalid_request_error',
            `Invalid line item ${index}.`,
            undefined,
            `line_items[${index}]`,
          );
        }
        return { description: name, quantity, amount_total: amount * quantity };
      });
      const expiresAt = body.expires_at === undefined ? now() + 24 * 3600 : Number(body.expires_at);
      // Stripe's rule: 30 minutes to 24 hours from creation.
      if (!Number.isInteger(expiresAt) || expiresAt < now() + 30 * 60 - 5 || expiresAt > now() + 24 * 3600) {
        throw new ApiError(
          400,
          'invalid_request_error',
          'The `expires_at` timestamp must be between 30 minutes and 24 hours from Checkout Session creation.',
          undefined,
          'expires_at',
        );
      }
      for (const url of ['success_url', 'cancel_url']) {
        const value = body[url];
        if (typeof value !== 'string' || !/^https?:\/\//.test(value)) {
          throw new ApiError(400, 'invalid_request_error', `Invalid URL: ${url}`, undefined, url);
        }
      }
      const sessionId = id('cs');
      const metadata = (body.metadata ?? {}) as Record<string, string>;
      const session: StoredSession = {
        id: sessionId,
        object: 'checkout.session',
        status: 'open',
        payment_status: 'unpaid',
        url: `${options.publicUrl.replace(/\/$/, '')}/pay/${sessionId}`,
        amount_total: items.reduce((sum, item) => sum + item.amount_total, 0),
        currency: 'usd',
        client_reference_id: typeof body.client_reference_id === 'string' ? body.client_reference_id : null,
        metadata,
        payment_intent: null,
        expires_at: expiresAt,
        success_url: body.success_url as string,
        cancel_url: body.cancel_url as string,
        customer_email: typeof body.customer_email === 'string' ? body.customer_email : null,
        line_items: items,
      };
      remember(sessions, sessionId, session);
      scheduleExpiry(session);
      log('info', `created ${sessionId} for ${session.amount_total} cents`);
      return { status: 200, body: publicView(session) };
    }),
  );

  app.get('/v1/checkout/sessions/:id', (req: Request, res: Response) => {
    res.json(publicView(find(String(req.params.id))));
  });

  app.post(
    '/v1/checkout/sessions/:id/expire',
    withIdempotency((req) => {
      const session = find(String(req.params.id));
      if (session.status !== 'open') {
        throw new ApiError(
          400,
          'invalid_request_error',
          'Only Checkout Sessions with a status in ["open"] can be expired.',
          'checkout_session_not_open',
        );
      }
      expire(session);
      return { status: 200, body: publicView(session) };
    }),
  );

  // The hosted payment page. Not Stripe's design: just enough for a person to pay a test session.
  app.get('/pay/:id', (req: Request, res: Response) => {
    const session = sessions.get(String(req.params.id));
    if (!session) {
      res.status(404).type('text/plain').send('No such payment page.');
      return;
    }
    const total = ((session.amount_total ?? 0) / 100).toFixed(2);
    const body =
      session.status === 'open'
        ? `<p>Test payment of $${total}. No card is needed and nothing is charged.</p>
           <form method="post" action="/test/sessions/${session.id}/pay?redirect=1"><button>Pay $${total}</button></form>`
        : `<p>This payment page is ${session.status === 'complete' ? 'paid' : 'expired'}.</p>`;
    res
      .type('html')
      .set('Content-Security-Policy', "default-src 'none'; form-action 'self'")
      .send(`<!doctype html><meta charset="utf-8"><title>Test checkout</title>${body}`);
  });

  app.post('/test/sessions/:id/pay', (req: Request, res: Response) => {
    const session = find(String(req.params.id));
    if (session.status !== 'open')
      throw new ApiError(400, 'invalid_request_error', `This session is ${session.status}.`);
    session.status = 'complete';
    session.payment_status = 'paid';
    session.payment_intent = id('pi');
    clearExpiry(session.id);
    const event = emit('checkout.session.completed', session);
    log('info', `paid ${session.id}`);
    if (req.query.redirect === '1') res.redirect(303, session.success_url);
    else res.json({ session: publicView(session), event: event.id });
  });

  app.post('/test/events/:id/resend', (req: Request, res: Response) => {
    const event = events.find((item) => item.id === req.params.id);
    if (!event) throw new ApiError(404, 'invalid_request_error', 'No such event.');
    track(deliver(event, 0, false));
    res.json({ resent: event.id });
  });

  app.post('/test/faults', express.json(), (req: Request, res: Response) => {
    const body = (req.body ?? {}) as { status?: unknown; count?: unknown };
    faults.status = typeof body.status === 'number' ? body.status : 500;
    faults.count = typeof body.count === 'number' ? body.count : 1;
    res.json(faults);
  });

  app.get('/test/events', (_req: Request, res: Response) => {
    res.json(
      events.map((event) => ({
        id: event.id,
        type: event.type,
        deliveries: event.deliveries,
      })),
    );
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (!(error instanceof ApiError))
      log('error', error instanceof Error ? (error.stack ?? error.message) : String(error));
    const apiError =
      error instanceof ApiError ? error : new ApiError(500, 'api_error', 'An unexpected error occurred.');
    res.status(apiError.status).json({
      error: {
        type: apiError.type,
        code: apiError.code,
        param: apiError.param,
        message: apiError.message,
      },
    });
  });

  function find(sessionId: string): StoredSession {
    const session = sessions.get(sessionId);
    if (!session) {
      throw new ApiError(404, 'invalid_request_error', `No such checkout.session: '${sessionId}'`, 'resource_missing');
    }
    return session;
  }

  function expire(session: StoredSession): void {
    session.status = 'expired';
    session.url = null;
    clearExpiry(session.id);
    emit('checkout.session.expired', session);
    log('info', `expired ${session.id}`);
  }

  const expiryTimers = new Map<string, NodeJS.Timeout>();
  function scheduleExpiry(session: StoredSession): void {
    const timer = setTimeout(
      () => {
        if (session.status === 'open') expire(session);
      },
      Math.max(0, session.expires_at * 1000 - Date.now()),
    );
    timer.unref();
    expiryTimers.set(session.id, timer);
  }
  function clearExpiry(sessionId: string): void {
    clearTimeout(expiryTimers.get(sessionId));
    expiryTimers.delete(sessionId);
  }

  function emit(type: string, session: StoredSession): StoredEvent {
    const eventId = id('evt');
    const body = JSON.stringify({
      id: eventId,
      object: 'event',
      api_version: STRIPE_API_VERSION,
      created: now(),
      livemode: false,
      type,
      data: { object: publicView(session) },
    });
    const event: StoredEvent = {
      id: eventId,
      type,
      body,
      deliveries: [],
    };
    events.push(event);
    if (events.length > maxStored) events.shift();
    track(deliver(event, 0, true));
    return event;
  }

  function track(work: Promise<void>): void {
    inFlight.add(work);
    void work.finally(() => inFlight.delete(work));
  }

  /** Sends one event; on a non-2xx or no answer, tries again after the next delay (when `retry`). */
  async function deliver(event: StoredEvent, attempt: number, retry: boolean): Promise<void> {
    if (closed) return;
    const delivery: Delivery = { at: new Date().toISOString(), status: null };
    event.deliveries.push(delivery);
    try {
      const response = await fetch(options.webhookUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'stripe-signature': signPayload(event.body, options.webhookSecret, now()),
          'user-agent': 'Stripe/1.0 (+https://stripe.com/docs/webhooks)',
        },
        body: event.body,
        signal: AbortSignal.timeout(10_000),
      });
      delivery.status = response.status;
      await response.arrayBuffer();
      if (response.ok) return;
    } catch (error) {
      delivery.error = error instanceof Error ? error.message : String(error);
    }
    const delay = delays[attempt];
    if (!retry || delay === undefined) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        timers.delete(timer);
        resolve();
      }, delay);
      timers.add(timer);
    });
    await deliver(event, attempt + 1, true);
  }

  return {
    app,
    sessions,
    events,
    emit: (type, sessionId) => emit(type, find(sessionId)),
    async idle() {
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    },
    close() {
      closed = true;
      for (const timer of [...timers, ...expiryTimers.values()]) clearTimeout(timer);
    },
  };
}

/** What Stripe returns for a session: the stored line items stay inside the mock. */
function publicView(session: StoredSession): CheckoutSession & { customer_email: string | null; success_url: string } {
  return {
    id: session.id,
    object: session.object,
    status: session.status,
    payment_status: session.payment_status,
    url: session.url,
    amount_total: session.amount_total,
    currency: session.currency,
    client_reference_id: session.client_reference_id,
    metadata: session.metadata,
    payment_intent: session.payment_intent,
    expires_at: session.expires_at,
    customer_email: session.customer_email,
    success_url: session.success_url,
  };
}
