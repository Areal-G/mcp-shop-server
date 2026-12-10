import { acceptedContent, inputRequired, inputResponse, type McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { callerHash } from '../../platform/caller.js';
import { AppError } from '../../platform/errors.js';
import { formatUsd } from '../../platform/money.js';
import { canonicalJson, sha256 } from '../../platform/signing.js';
import { attachPayment, cancelCheckout, getOrder, holdStock, planCheckout } from '../../shop/checkout.js';
import { callerKey, clientCanElicit, CONFIRM_WINDOW_MS, type CheckoutState, type ShopDeps } from '../deps.js';
import { registerShopTool, type ToolCall, type ToolReply } from '../runner.js';
import { CartRef, OrderOut, OrderRef } from '../schemas.js';
import { orderOut } from '../views.js';

// Ticked by default: pressing Accept is the yes; unticking it and accepting is a no.
const ConfirmAnswer = z.object({
  confirm: z.boolean().default(true).describe('Place this order and hold the stock'),
});

const StartOutput = z.object({
  status: z.enum(['awaiting_payment', 'needs_confirmation', 'not_confirmed']),
  summary: z.string(),
  confirmed_in: z
    .enum(['dialog', 'chat'])
    .nullable()
    .describe('dialog: the shopper said yes in their app; chat: the shopper said yes to the summary in the chat'),
  confirmation: z
    .string()
    .nullable()
    .describe('With needs_confirmation: pass back to start_checkout, unchanged, only after the shopper said yes'),
  order: OrderOut.nullable(),
});
type StartOutput = z.infer<typeof StartOutput>;

const StartInput = z.object({
  cart_id: CartRef,
  email: z.string().trim().max(254).describe('Where Stripe sends the receipt; ask the shopper for it'),
  confirmation: z
    .string()
    .max(2_000)
    .optional()
    .describe('Only from a needs_confirmation answer, after the shopper agreed to its summary'),
});

/** What a confirmation is bound to: the cart and the email, never the confirmation itself. */
const argsHash = (args: { cart_id: string; email: string }): string =>
  sha256(canonicalJson({ cart_id: args.cart_id, email: args.email }));

export function registerCheckoutTools(server: McpServer, deps: ShopDeps): void {
  registerShopTool(server, deps, {
    name: 'start_checkout',
    title: 'Start checkout',
    limit: 'checkout',
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      'Turn a cart into an order. The shopper must agree to the items and total first. If their app can show a ' +
      'question, it asks them. Otherwise this returns needs_confirmation with a summary and a confirmation: show ' +
      'the shopper the summary, and only if they say yes, call start_checkout again with the same cart_id, email ' +
      'and that confirmation. On yes, the stock is held for a short time (hold_expires_at) and a Stripe payment ' +
      'link is returned; give the shopper payment_url. The order is paid only when Stripe confirms the payment, so ' +
      "check order_status rather than asking. Never confirm on the shopper's behalf.",
    input: StartInput,
    output: StartOutput,
    run: (args, call) => startCheckout(args, call),
  });

  registerShopTool(server, deps, {
    name: 'order_status',
    title: 'Order status',
    limit: 'calls',
    annotations: { readOnlyHint: true, idempotentHint: true },
    description:
      'Where an order stands: awaiting_payment (with the payment link and when the hold ends), paid, expired (the ' +
      'hold ran out; the cart can be checked out again) or cancelled.',
    input: z.object({ order_ref: OrderRef }),
    output: z.object({ order: OrderOut }),
    async run(args) {
      const order = await getOrder(deps.db, deps.handles.open('order', args.order_ref));
      const text = {
        awaiting_payment: `Order ${order.number} is waiting for payment of ${formatUsd(order.totalCents)}.`,
        paid: `Order ${order.number} is paid. A receipt went to the shopper's email.`,
        expired: `Order ${order.number} expired unpaid; its stock was released. The cart can be checked out again.`,
        cancelled: `Order ${order.number} was cancelled; nothing was charged.`,
      }[order.status];
      return { type: 'ok', text, data: { order: orderOut(deps, order) } };
    },
  });

  registerShopTool(server, deps, {
    name: 'cancel_checkout',
    title: 'Cancel checkout',
    limit: 'calls',
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
    description:
      'Cancel an order that is still waiting for payment: the payment link stops working, the held stock is ' +
      'released and the cart can change again. Only when the shopper asks. A paid order cannot be cancelled here.',
    input: z.object({ order_ref: OrderRef }),
    output: z.object({ order: OrderOut }),
    async run(args) {
      const order = await cancelCheckout(deps.db, deps.stripe, deps.handles.open('order', args.order_ref), deps.logger);
      return {
        type: 'ok',
        text: `Order ${order.number} is cancelled and its stock released. The cart can be changed again.`,
        data: { order: orderOut(deps, order) },
      };
    },
  });
}

const notConfirmed = (summary: string, text: string): ToolReply<StartOutput> => ({
  type: 'ok',
  text,
  data: { status: 'not_confirmed', summary, confirmed_in: null, confirmation: null, order: null },
});

/** Checks a returned confirmation (dialog state or token) against this call and the cart as it is now. */
function checkState(state: CheckoutState, cartId: string, hash: string, fingerprint: string): void {
  if (state.cartId !== cartId || state.argsHash !== hash) {
    throw new AppError('not_confirmed', 'The confirmation does not match this checkout. Start again.');
  }
  if (Date.now() - state.issuedAt > CONFIRM_WINDOW_MS) {
    throw new AppError('not_confirmed', 'The confirmation expired. Call start_checkout again.');
  }
  // What the shopper said yes to must still be what would be bought.
  if (state.fingerprint !== fingerprint) {
    throw new AppError(
      'cart_changed',
      'The cart, its prices or its checkouts changed since the shopper was asked. Show them view_cart and ask again.',
    );
  }
}

async function startCheckout(args: z.infer<typeof StartInput>, call: ToolCall): Promise<ToolReply<StartOutput>> {
  const { deps, ctx } = call;
  const cartId = deps.handles.open('cart', args.cart_id);
  const plan = await planCheckout(deps.db, cartId, args.email);
  const hash = argsHash(args);
  const fresh: CheckoutState = { cartId, argsHash: hash, fingerprint: plan.fingerprint, issuedAt: Date.now() };

  // The shopper agreed in the chat to a summary this server issued.
  if (args.confirmation !== undefined) {
    let state: CheckoutState;
    try {
      state = await deps.confirmations.verify(args.confirmation, ctx);
    } catch {
      throw new AppError('not_confirmed', 'That confirmation is not valid or has expired. Call start_checkout again.');
    }
    checkState(state, cartId, hash, plan.fingerprint);
    return place(call, cartId, plan, 'chat');
  }

  // Second round of a dialog: the shopper answered.
  const state = ctx.mcpReq.requestState<CheckoutState>();
  if (state) {
    checkState(state, cartId, hash, plan.fingerprint);
    const accepted = acceptedContent(ctx.mcpReq.inputResponses, 'confirm', ConfirmAnswer);
    if (accepted?.confirm === true) return place(call, cartId, plan, 'dialog');
    if (inputResponse(ctx.mcpReq.inputResponses, 'confirm').kind === 'elicit') {
      return notConfirmed(plan.summary, 'The shopper did not confirm, so no order was placed and no stock was held.');
    }
    // No answer came back. Ask again if this client can; never place an order without one.
    if (!clientCanElicit(ctx, call.connectedCapabilities())) {
      return notConfirmed(plan.summary, 'No answer came back from the shopper, so no order was placed.');
    }
  }

  if (clientCanElicit(ctx, call.connectedCapabilities())) {
    return {
      type: 'input_required',
      result: inputRequired({
        inputRequests: {
          confirm: inputRequired.elicit({
            message: `Place this order? ${plan.summary} Stock is held for ${deps.holdMinutes} minutes while you pay.`,
            requestedSchema: ConfirmAnswer,
          }),
        },
        requestState: await deps.requestState.mint(fresh, ctx),
      }),
    };
  }

  // The app cannot ask, so the model must: nothing is held until it comes back with the shopper's yes.
  return {
    type: 'ok',
    text:
      `Ask the shopper to confirm this order: ${plan.summary} If they say yes, call start_checkout again with the ` +
      'same cart_id and email and the confirmation below. Nothing is held until then.',
    data: {
      status: 'needs_confirmation',
      summary: plan.summary,
      confirmed_in: null,
      confirmation: await deps.confirmations.mint(fresh, ctx),
      order: null,
    },
  };
}

async function place(
  call: ToolCall,
  cartId: string,
  plan: Awaited<ReturnType<typeof planCheckout>>,
  confirmedIn: 'dialog' | 'chat',
): Promise<ToolReply<StartOutput>> {
  const { deps } = call;
  const orderId = await holdStock(deps.db, cartId, plan, {
    holdMinutes: deps.holdMinutes,
    callerHash: callerHash(callerKey()),
    maxOpen: deps.limits.openCheckouts,
  });
  const ref = deps.handles.issue('order', orderId);
  const returnUrl = `${deps.publicUrl}/checkout/return?order_ref=${ref}`;
  const order = await attachPayment(
    deps.db,
    deps.stripe,
    orderId,
    { success: returnUrl, cancel: returnUrl },
    deps.logger,
  );
  if (order.status !== 'awaiting_payment' || !order.paymentUrl) {
    // Cancelled while the link was being made (attachPayment normally reports that itself).
    throw new AppError('order_closed', `Order ${order.number} is ${order.status}; nothing was charged.`);
  }
  return {
    type: 'ok',
    text:
      `Order ${order.number} is ready to pay: ${formatUsd(order.totalCents)}. The stock is held until ` +
      `${order.holdExpiresAt}. Give the shopper this link: ${order.paymentUrl}`,
    data: {
      status: 'awaiting_payment',
      summary: plan.summary,
      confirmed_in: confirmedIn,
      confirmation: null,
      order: orderOut(deps, order),
    },
  };
}
