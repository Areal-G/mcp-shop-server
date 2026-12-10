import type * as z from 'zod';
import { toDollars } from '../platform/money.js';
import type { CartView } from '../shop/cart.js';
import type { OrderView } from '../shop/checkout.js';
import type { ShopDeps } from './deps.js';
import type { CartOut, OrderOut } from './schemas.js';

/** Internal records → what the model sees: handles instead of ids, dollars instead of cents, snake_case. */

export function cartOut(deps: ShopDeps, cart: CartView): z.infer<typeof CartOut> {
  return {
    cart_id: deps.handles.issue('cart', cart.id),
    lines: cart.lines.map((line) => ({
      sku: line.sku,
      product: line.productName,
      variant: line.variantLabel,
      unit_price_usd: toDollars(line.unitPriceCents),
      quantity: line.quantity,
      line_total_usd: toDollars(line.lineTotalCents),
      available: line.available,
    })),
    item_count: cart.itemCount,
    subtotal_usd: toDollars(cart.subtotalCents),
    shipping_usd: toDollars(cart.shippingCents),
    total_usd: toDollars(cart.totalCents),
    at_checkout: cart.checkedOut,
    open_order_ref: cart.openOrderId ? deps.handles.issue('order', cart.openOrderId) : null,
    expires_at: cart.expiresAt,
  };
}

export function orderOut(deps: ShopDeps, order: OrderView): z.infer<typeof OrderOut> {
  return {
    order_ref: deps.handles.issue('order', order.id),
    number: order.number,
    status: order.status,
    lines: order.lines.map((line) => ({
      sku: line.sku,
      product: line.productName,
      variant: line.variantLabel,
      unit_price_usd: toDollars(line.unitPriceCents),
      quantity: line.quantity,
    })),
    subtotal_usd: toDollars(order.subtotalCents),
    shipping_usd: toDollars(order.shippingCents),
    total_usd: toDollars(order.totalCents),
    payment_url: order.paymentUrl,
    hold_expires_at: order.holdExpiresAt,
    paid_at: order.paidAt,
  };
}
