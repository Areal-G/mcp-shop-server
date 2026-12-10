import * as z from 'zod';
import { CATEGORIES } from '../shop/catalog.js';
import { MAX_QUANTITY } from '../shop/cart.js';

export const CartRef = z
  .string()
  .trim()
  .max(80)
  .describe('The cart_id returned by add_to_cart (starts with "cart_"). Copy it exactly.');
export const OrderRef = z
  .string()
  .trim()
  .max(80)
  .describe('The order_ref returned by start_checkout (starts with "order_"). Copy it exactly.');
export const Sku = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]+(-[A-Z0-9]+)*$/, 'SKUs look like TENT-TRAIL2-GRN')
  .max(40)
  .describe('A variant SKU from get_product');
export const Category = z.enum(CATEGORIES);
export const Quantity = z.number().int().min(1).max(MAX_QUANTITY);
export const Usd = z.number().describe('US dollars');

export const CartLineOut = z.object({
  sku: z.string(),
  product: z.string(),
  variant: z.string(),
  unit_price_usd: Usd,
  quantity: z.number().int(),
  line_total_usd: Usd,
  available: z.number().int().describe('Units that can still be bought right now'),
});

export const CartOut = z.object({
  cart_id: z.string(),
  lines: z.array(CartLineOut),
  item_count: z.number().int(),
  subtotal_usd: Usd,
  shipping_usd: Usd,
  total_usd: Usd,
  at_checkout: z.boolean().describe('True while a checkout is open: the cart cannot change'),
  open_order_ref: z.string().nullable(),
  expires_at: z.string(),
});

export const OrderOut = z.object({
  order_ref: z.string(),
  number: z.string().describe('Order number to quote to the shop, like RO-10001'),
  status: z.enum(['awaiting_payment', 'paid', 'expired', 'cancelled']),
  lines: z.array(
    z.object({
      sku: z.string(),
      product: z.string(),
      variant: z.string(),
      unit_price_usd: Usd,
      quantity: z.number().int(),
    }),
  ),
  subtotal_usd: Usd,
  shipping_usd: Usd,
  total_usd: Usd,
  payment_url: z.string().nullable().describe('Stripe payment page; only while awaiting payment'),
  hold_expires_at: z.string().describe('Stock is held for the shopper until this time (UTC)'),
  paid_at: z.string().nullable(),
});
