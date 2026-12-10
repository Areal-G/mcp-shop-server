/** Money is integer cents everywhere inside; dollars only at the edges (tool output, Stripe's display). */

export const SHIPPING_CENTS = 995;
export const FREE_SHIPPING_FROM_CENTS = 15_000;

export function shippingFor(subtotalCents: number): number {
  return subtotalCents >= FREE_SHIPPING_FROM_CENTS || subtotalCents === 0 ? 0 : SHIPPING_CENTS;
}

/** 12345 -> 123.45 (exact: cents are integers, the division is only for display). */
export const toDollars = (cents: number): number => Math.round(cents) / 100;

const formatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
});
export const formatUsd = (cents: number): string => formatter.format(cents / 100);

/**
 * 74.99 -> 7499. Rounds to the nearest cent: binary floating point stores 74.99 as 74.98999..., so multiplying and
 * truncating would lose a cent.
 */
export const dollarsToCents = (dollars: number): number => Math.round(dollars * 100);
