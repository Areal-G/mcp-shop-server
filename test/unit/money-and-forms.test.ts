import { describe, expect, it } from 'vitest';
import { dollarsToCents, formatUsd, shippingFor, toDollars } from '../../src/platform/money.js';
import { formEncode } from '../../src/stripe/client.js';

describe('money', () => {
  it('charges $9.95 shipping below $150 and none from $150 or on an empty cart', () => {
    expect(shippingFor(14_999)).toBe(995);
    expect(shippingFor(15_000)).toBe(0);
    expect(shippingFor(0)).toBe(0);
  });

  it('converts between cents and dollars without drift', () => {
    expect(toDollars(4995)).toBe(49.95);
    expect(dollarsToCents(0.1 + 0.2)).toBe(30);
    expect(dollarsToCents(289)).toBe(28_900);
    // 74.99 * 100 is 7498.999... in floating point: rounding, not truncating, gives the cent the shopper typed.
    expect(dollarsToCents(74.99)).toBe(7499);
    expect(dollarsToCents(0.29)).toBe(29);
    expect(formatUsd(46_800)).toBe('$468.00');
  });
});

describe("Stripe's form encoding", () => {
  it('uses bracket notation for nested objects and arrays, and skips undefined', () => {
    const encoded = formEncode({
      mode: 'payment',
      line_items: [{ quantity: 2, price_data: { currency: 'usd', unit_amount: 995 } }],
      metadata: { order_id: 'abc' },
      skipped: undefined,
    }).toString();
    expect(decodeURIComponent(encoded)).toBe(
      'mode=payment&line_items[0][quantity]=2&line_items[0][price_data][currency]=usd' +
        '&line_items[0][price_data][unit_amount]=995&metadata[order_id]=abc',
    );
  });
});
