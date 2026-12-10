import * as z from 'zod';
import { inTransaction, type Db } from '../db/pool.js';
import type { Logger } from '../logger.js';
import { addEvent, lockOrder, releaseLocked, settleLocked, type SettleOutcome } from '../shop/orders.js';
import { verifySignature } from './signature.js';

/**
 * POST /webhooks/stripe. How an order normally becomes paid: the event must carry a valid Stripe signature over
 * the raw body, be recent, and name an order whose Checkout Session it is. Each event id is recorded in the same
 * transaction as its effect, so a redelivered event (Stripe retries until it gets a 2xx) changes nothing twice,
 * and a crash between the effect and the record cannot happen.
 */

/** The fields the handler reads, checked before anything trusts them (the signature proves origin, not shape). */
const EventShape = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9_]+$/),
  object: z.literal('event'),
  type: z.string().max(100),
  created: z.number().int(),
  livemode: z.boolean(),
  data: z.object({
    object: z.looseObject({
      id: z.string().max(255),
      status: z.string().optional(),
      payment_status: z.string().optional(),
      amount_total: z.number().int().nullable().optional(),
      currency: z.string().nullable().optional(),
      client_reference_id: z.string().nullable().optional(),
      metadata: z.record(z.string(), z.string()).default({}),
      payment_intent: z.string().nullable().optional(),
    }),
  }),
});

export type StripeEvent = z.infer<typeof EventShape>;
type EventSession = StripeEvent['data']['object'];

export type WebhookOutcome = SettleOutcome | 'payment_failed' | 'expired' | 'duplicate' | 'ignored';

export interface WebhookResponse {
  status: number;
  body: Record<string, unknown>;
}

const PAID = new Set(['checkout.session.completed', 'checkout.session.async_payment_succeeded']);
const CLOSED = new Set(['checkout.session.expired', 'checkout.session.async_payment_failed']);

export async function handleWebhook(
  db: Db,
  logger: Logger,
  secret: string,
  rawBody: Buffer,
  signatureHeader: string | undefined,
): Promise<WebhookResponse> {
  const payload = rawBody.toString('utf8');
  const check = verifySignature(payload, signatureHeader, secret);
  if (!check.ok) {
    logger.warn({ reason: check.reason }, 'webhook refused');
    return { status: 400, body: { error: 'invalid_signature' } };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    logger.warn('webhook body is not JSON');
    return { status: 400, body: { error: 'invalid_json' } };
  }
  const shape = EventShape.safeParse(parsed);
  if (!shape.success) {
    logger.warn({ issues: shape.error.issues.map((issue) => issue.path.join('.')) }, 'webhook is not a valid event');
    return { status: 400, body: { error: 'not_an_event' } };
  }
  const event = shape.data;
  // Test-mode only (config refuses live keys); a live event here means a misrouted endpoint.
  if (event.livemode) {
    logger.error({ eventId: event.id }, 'live-mode event refused');
    return { status: 400, body: { error: 'livemode_not_accepted' } };
  }

  const outcome = await applyEvent(db, logger, event);
  logger.info({ eventId: event.id, type: event.type, outcome }, 'webhook processed');
  // Every outcome is acknowledged with 200: retrying would not change any of them. Errors throw and become 500,
  // which makes Stripe retry later.
  return { status: 200, body: { received: true, outcome } };
}

export async function applyEvent(db: Db, logger: Logger, event: StripeEvent): Promise<WebhookOutcome> {
  return inTransaction(db, async (client) => {
    const session = event.data.object;
    const handled = PAID.has(event.type) || CLOSED.has(event.type);
    const orderId = handled ? orderIdOf(session) : null;
    // The order first, then the event record: the same lock order as every other path into an order.
    const order = orderId ? await lockOrder(client, orderId) : undefined;

    const recorded = await client.query(
      `INSERT INTO stripe_events (id, type, order_id) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`,
      [event.id, event.type, order?.id ?? null],
    );
    if (recorded.rowCount === 0) return 'duplicate';
    if (!order) {
      if (orderId) logger.warn({ eventId: event.id }, 'webhook for an unknown order');
      return 'ignored';
    }

    if (order.checkout_session_id !== session.id) {
      // A session this order never handed out (its link was never stored, or it belongs to another order).
      if (PAID.has(event.type) && session.payment_status === 'paid') {
        logger.error({ eventId: event.id, orderId: order.id }, 'payment for a session the order does not own');
        await addEvent(client, order.id, 'payment_after_close', {
          event: event.id,
          session: session.id,
          reason: 'unknown_session',
          payment_intent: session.payment_intent ?? null,
          refund_needed: true,
        });
        await client.query('UPDATE orders SET refund_needed = true WHERE id = $1', [order.id]);
        return 'refund_needed';
      }
      logger.warn({ eventId: event.id, orderId: order.id }, 'webhook session does not belong to the order');
      return 'ignored';
    }

    if (event.type === 'checkout.session.expired') {
      const closed = await releaseLocked(client, order, 'expired', { reason: 'stripe_expired', event: event.id });
      return closed ? 'expired' : 'already_settled';
    }
    if (event.type === 'checkout.session.async_payment_failed') {
      const closed = await releaseLocked(client, order, 'cancelled', { reason: 'payment_failed', event: event.id });
      return closed ? 'payment_failed' : 'already_settled';
    }
    // completed with a card is paid at once; a delayed method completes unpaid and succeeds or fails later.
    if (session.payment_status !== 'paid') return 'ignored';
    return settleLocked(client, order, session, { event: event.id });
  });
}

function orderIdOf(session: EventSession): string | null {
  const id = session.metadata.order_id ?? session.client_reference_id ?? null;
  return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
}
