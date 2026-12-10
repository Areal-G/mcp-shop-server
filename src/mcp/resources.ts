import type { McpServer } from '@modelcontextprotocol/server';
import { formatUsd, FREE_SHIPPING_FROM_CENTS, SHIPPING_CENTS } from '../platform/money.js';

export const POLICIES = `# Shipping and returns

- Shipping in the contiguous US: ${formatUsd(SHIPPING_CENTS)} per order, free from ${formatUsd(FREE_SHIPPING_FROM_CENTS)}.
- Orders ship within 2 business days of payment.
- Returns: unused items within 30 days, in original packaging. Refunds go to the original payment method.
- Stock is held for a shopper for a short time once checkout starts. If the hold runs out before payment, the items
  go back on sale and the shopper can check out again.
`;

export function registerResources(server: McpServer): void {
  server.registerResource(
    'policies',
    'shop://policies/shipping-and-returns',
    {
      title: 'Shipping and returns',
      description: 'Shipping prices, delivery times and the return policy',
      mimeType: 'text/markdown',
    },
    (uri) => ({
      contents: [{ uri: uri.href, mimeType: 'text/markdown', text: POLICIES }],
    }),
  );
}
