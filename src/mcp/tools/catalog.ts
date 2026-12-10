import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { inTransaction } from '../../db/pool.js';
import {
  dollarsToCents,
  formatUsd,
  FREE_SHIPPING_FROM_CENTS,
  SHIPPING_CENTS,
  toDollars,
} from '../../platform/money.js';
import { createCart, MAX_QUANTITY, setLine, viewCart } from '../../shop/cart.js';
import { getProduct, searchProducts } from '../../shop/catalog.js';
import type { ShopDeps } from '../deps.js';
import { registerShopTool } from '../runner.js';
import { CartOut, CartRef, Category, Quantity, Sku, Usd } from '../schemas.js';
import { cartOut } from '../views.js';

const READ = { readOnlyHint: true, idempotentHint: true } as const;
const CART_WRITE = { readOnlyHint: false, destructiveHint: false } as const;

export function registerCatalogTools(server: McpServer, deps: ShopDeps): void {
  registerShopTool(server, deps, {
    name: 'search_products',
    title: 'Search products',
    limit: 'calls',
    annotations: READ,
    description:
      'Find gear by words ("2 person tent", "waterproof jacket -insulated"), category and price. With no query, ' +
      "lists the catalogue. Returns each product's slug, lowest price and units available; use get_product for " +
      'sizes, colours and SKUs.',
    input: z.object({
      query: z.string().max(200).optional(),
      category: Category.optional(),
      max_price_usd: z.number().positive().max(100_000).optional().describe('Only products starting at or below this'),
      in_stock_only: z.boolean().default(false),
      limit: z.number().int().min(1).max(25).default(10),
    }),
    output: z.object({
      products: z.array(
        z.object({
          slug: z.string(),
          name: z.string(),
          category: Category,
          from_price_usd: Usd,
          available: z.number().int(),
          variant_count: z.number().int(),
        }),
      ),
    }),
    async run(args) {
      const products = await searchProducts(deps.db, {
        query: args.query,
        category: args.category,
        maxPriceCents: args.max_price_usd === undefined ? undefined : dollarsToCents(args.max_price_usd),
        inStockOnly: args.in_stock_only,
        limit: args.limit,
      });
      return {
        type: 'ok',
        text: products.length === 0 ? 'No products match.' : `${products.length} product(s) found.`,
        data: {
          products: products.map((product) => ({
            slug: product.slug,
            name: product.name,
            category: product.category,
            from_price_usd: toDollars(product.fromPriceCents),
            available: product.available,
            variant_count: product.variantCount,
          })),
        },
      };
    },
  });

  registerShopTool(server, deps, {
    name: 'get_product',
    title: 'Get product',
    limit: 'calls',
    annotations: READ,
    description:
      'One product with its description and every variant (size or colour): SKU, price and units available now. ' +
      'Add a variant to the cart with add_to_cart and its SKU.',
    input: z.object({
      slug: z.string().trim().toLowerCase().max(80).describe('From search_products'),
    }),
    output: z.object({
      product: z.object({
        slug: z.string(),
        name: z.string(),
        category: Category,
        description: z.string(),
        variants: z.array(
          z.object({
            sku: z.string(),
            label: z.string(),
            price_usd: Usd,
            available: z.number().int(),
          }),
        ),
      }),
    }),
    async run(args) {
      const product = await getProduct(deps.db, args.slug);
      return {
        type: 'ok',
        text: `${product.name}: ${product.variants.length} variant(s), from ${formatUsd(product.fromPriceCents)}.`,
        data: {
          product: {
            slug: product.slug,
            name: product.name,
            category: product.category,
            description: product.description,
            variants: product.variants.map((variant) => ({
              sku: variant.sku,
              label: variant.label,
              price_usd: toDollars(variant.priceCents),
              available: variant.available,
            })),
          },
        },
      };
    },
  });

  registerShopTool(server, deps, {
    name: 'add_to_cart',
    title: 'Add to cart',
    limit: 'calls',
    annotations: { ...CART_WRITE, idempotentHint: false },
    description:
      'Add units of a SKU to a cart. Leave out cart_id to start a new cart, then keep using the cart_id this ' +
      'returns: it is the only way back to the cart. Adding checks stock but does not hold it; start_checkout ' +
      'holds it.',
    input: z.object({
      cart_id: CartRef.optional(),
      sku: Sku,
      quantity: Quantity.default(1),
    }),
    output: CartOut,
    async run(args) {
      const cartId = await inTransaction(deps.db, async (client) => {
        const id = args.cart_id ? deps.handles.open('cart', args.cart_id) : await createCart(client);
        await setLine(client, id, args.sku, args.quantity, 'add');
        return id;
      });
      const cart = await viewCart(deps.db, cartId);
      return {
        type: 'ok',
        text: `Added ${args.quantity} × ${args.sku}. The cart has ${cart.itemCount} item(s), ${formatUsd(cart.totalCents)} in all.`,
        data: cartOut(deps, cart),
      };
    },
  });

  registerShopTool(server, deps, {
    name: 'update_cart_item',
    title: 'Change cart quantity',
    limit: 'calls',
    annotations: { ...CART_WRITE, idempotentHint: true },
    description: 'Set how many of a SKU the cart holds; 0 removes it.',
    input: z.object({
      cart_id: CartRef,
      sku: Sku,
      quantity: z.number().int().min(0).max(MAX_QUANTITY),
    }),
    output: CartOut,
    async run(args) {
      const cartId = deps.handles.open('cart', args.cart_id);
      await inTransaction(deps.db, (client) => setLine(client, cartId, args.sku, args.quantity, 'set'));
      const cart = await viewCart(deps.db, cartId);
      return {
        type: 'ok',
        text:
          args.quantity === 0
            ? `Removed ${args.sku}. ${cart.itemCount} item(s) left.`
            : `${args.sku} is now ${args.quantity}. Total ${formatUsd(cart.totalCents)}.`,
        data: cartOut(deps, cart),
      };
    },
  });

  registerShopTool(server, deps, {
    name: 'view_cart',
    title: 'View cart',
    limit: 'calls',
    annotations: READ,
    description:
      `The cart with current prices, stock, shipping and total. Shipping is ${formatUsd(SHIPPING_CENTS)}, free from ` +
      `${formatUsd(FREE_SHIPPING_FROM_CENTS)}. While a checkout is open the cart is locked and open_order_ref names ` +
      'the order.',
    input: z.object({ cart_id: CartRef }),
    output: CartOut,
    async run(args) {
      const cart = await viewCart(deps.db, deps.handles.open('cart', args.cart_id));
      return {
        type: 'ok',
        text:
          cart.lines.length === 0 ? 'The cart is empty.' : `${cart.itemCount} item(s), ${formatUsd(cart.totalCents)}.`,
        data: cartOut(deps, cart),
      };
    },
  });
}
