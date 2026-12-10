/**
 * Errors a tool can return to the model. Each has a stable `code` the model (or a client) can branch on and a
 * message written for the person reading the chat, ending with what to do next. Anything that is not an AppError
 * is a bug: the runner logs it and the model only sees "internal error" with the request id.
 */
export type ErrorCode =
  | 'not_found'
  | 'invalid_input'
  | 'invalid_handle'
  | 'out_of_stock'
  | 'cart_changed'
  /** The cart has an order waiting for payment, so it cannot change or start another checkout. */
  | 'checkout_open'
  /** The caller already has as many unpaid checkouts open as it may. */
  | 'too_many_checkouts'
  | 'not_confirmed'
  /** The order is no longer waiting for payment (expired, cancelled), so it cannot be cancelled. */
  | 'order_closed'
  /** The shopper paid (or a payment is being processed), so the order cannot be cancelled here. */
  | 'already_paid'
  | 'payment_unavailable'
  | 'rate_limited';

export class AppError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'AppError';
  }
}

export const notFound = (message: string, details: Record<string, unknown> = {}): AppError =>
  new AppError('not_found', message, details);

export const invalidInput = (message: string, details: Record<string, unknown> = {}): AppError =>
  new AppError('invalid_input', message, details);

export const checkoutOpen = (): AppError =>
  new AppError(
    'checkout_open',
    'This cart has a checkout waiting for payment, so it cannot change. view_cart shows its order_ref; ' +
      'cancel_checkout reopens the cart.',
  );

/** Postgres error codes this service maps to user-facing errors. */
export const PG = {
  uniqueViolation: '23505',
} as const;

export function pgCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}
