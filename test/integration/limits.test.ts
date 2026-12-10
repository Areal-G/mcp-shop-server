import { afterEach, describe, expect, it } from 'vitest';
import { call, cartWith, checkoutInChat, data, err, freshSku, startHarness, type Harness } from '../support/harness.js';

let h: Harness | undefined;
afterEach(async () => {
  await h?.close();
  h = undefined;
});

describe('limits per caller', () => {
  it('counts a checkout once, however many rounds its confirmation takes', async () => {
    h = await startHarness({ checkoutsPerMinute: 1 });
    const harness = h;
    const dialog = await harness.connect('accept');
    const sku = await freshSku(harness, { stock: 10 });
    // One checkout in a dialog (two requests) fits a limit of one per minute...
    const first = data(
      await call(dialog, 'start_checkout', { cart_id: await cartWith(dialog, [[sku, 1]]), email: 'a@example.org' }),
    );
    expect(first.status).toBe('awaiting_payment');
    // ...and the next one does not.
    const second = err(
      await call(dialog, 'start_checkout', { cart_id: await cartWith(dialog, [[sku, 1]]), email: 'a@example.org' }),
    );
    expect(second.code).toBe('rate_limited');
  });

  it('counts a chat-confirmed checkout once too', async () => {
    h = await startHarness({ checkoutsPerMinute: 1 });
    const plain = await h.connect();
    const sku = await freshSku(h, { stock: 10 });
    expect(data(await checkoutInChat(plain, await cartWith(plain, [[sku, 1]]), 'b@example.org')).status).toBe(
      'awaiting_payment',
    );
    const next = await cartWith(plain, [[sku, 1]]);
    expect(err(await call(plain, 'start_checkout', { cart_id: next, email: 'b@example.org' })).code).toBe(
      'rate_limited',
    );
  });

  it('limits every tool call', async () => {
    h = await startHarness({ callsPerMinute: 3 });
    const plain = await h.connect();
    for (let i = 0; i < 3; i += 1) data(await call(plain, 'get_product', { slug: 'headlamp-400' }));
    const limited = err(await call(plain, 'get_product', { slug: 'headlamp-400' }));
    expect(limited).toMatchObject({ code: 'rate_limited' });
  });

  it('caps the unpaid checkouts one caller can hold at once', async () => {
    h = await startHarness({ openCheckouts: 3 });
    const plain = await h.connect();
    const sku = await freshSku(h, { stock: 10 });
    const refs: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      refs.push(data(await checkoutInChat(plain, await cartWith(plain, [[sku, 1]]), 'c@example.org')).order.order_ref);
    }
    const fourth = await cartWith(plain, [[sku, 1]]);
    const refused = await checkoutInChat(plain, fourth, 'c@example.org');
    expect(err(refused)).toMatchObject({ code: 'too_many_checkouts', max: 3 });
    // Paying or cancelling one frees a place.
    data(await call(plain, 'cancel_checkout', { order_ref: refs[0] }));
    expect(data(await checkoutInChat(plain, fourth, 'c@example.org')).status).toBe('awaiting_payment');
  });

  it('limits HTTP requests per address, before any work is done', async () => {
    h = await startHarness({ httpRequestsPerMinute: 5 });
    const statuses: number[] = [];
    for (let i = 0; i < 7; i += 1) {
      statuses.push((await fetch(`${h.shopUrl}/checkout/return?order_ref=x`)).status);
    }
    expect(statuses).toEqual([404, 404, 404, 404, 404, 429, 429]);
    // Health checks are never limited.
    expect((await fetch(`${h.shopUrl}/healthz`)).status).toBe(200);
  });
});

describe('HTTP edges', () => {
  it('refuses a browser request from an origin that is not allowed', async () => {
    h = await startHarness();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
    for (const origin of ['http://localhost:9999', 'https://evil.example', 'null']) {
      const response = await fetch(h.mcpUrl, { method: 'POST', headers: { ...headers, origin }, body });
      expect(response.status).toBe(403);
    }
  });

  it('answers the return page only for a valid order handle', async () => {
    h = await startHarness();
    const plain = await h.connect();
    const cartId = await cartWith(plain, [['FILT-CLEAR', 1]]);
    expect((await fetch(`${h.shopUrl}/checkout/return?order_ref=${cartId}`)).status).toBe(404);
    expect((await fetch(`${h.shopUrl}/checkout/return?order_ref=order_forged`)).status).toBe(404);
    expect((await fetch(`${h.shopUrl}/checkout/return`)).status).toBe(404);
  });

  it('reports ready, and not ready while draining', async () => {
    h = await startHarness();
    expect(await (await fetch(`${h.shopUrl}/readyz`)).json()).toEqual({ status: 'ready' });
    h.startDraining();
    const draining = await fetch(`${h.shopUrl}/readyz`);
    expect(draining.status).toBe(503);
    expect((await fetch(`${h.shopUrl}/healthz`)).status).toBe(200);
  });

  it('answers malformed JSON with 400, not 500', async () => {
    h = await startHarness();
    const response = await fetch(h.mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: '{"jsonrpc":',
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
  });
});
