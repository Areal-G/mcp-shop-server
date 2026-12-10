import { describe, expect, it } from 'vitest';
import { Handles } from '../../src/platform/handles.js';

const handles = new Handles('unit-test-secret-9f8e7d6c5b4a39281706f5e4');
const ID = '7f3c1b2e-9a0d-4c5f-8e6a-1b2c3d4e5f60';

describe('cart and order handles', () => {
  it('round-trips an id and looks like cart_<hex>_<sig>', () => {
    const handle = handles.issue('cart', ID);
    expect(handle).toMatch(/^cart_[0-9a-f]{32}_[A-Za-z0-9_-]{22}$/);
    expect(handles.open('cart', handle)).toBe(ID);
    expect(handles.open('cart', `  ${handle} `)).toBe(ID);
  });

  it('refuses a handle of the other kind, another secret, or a changed id or signature', () => {
    const cart = handles.issue('cart', ID);
    const order = handles.issue('order', ID);
    expect(() => handles.open('order', cart)).toThrow(/order reference is not valid/);
    expect(() => handles.open('order', cart.replace('cart_', 'order_'))).toThrow();
    expect(() => handles.open('cart', order)).toThrow();
    expect(() => new Handles('another-secret-0123456789abcdefghij').open('cart', cart)).toThrow();
    const otherId = cart.replace(/_7f3c/, '_7f3d');
    expect(() => handles.open('cart', otherId)).toThrow();
    expect(() => handles.open('cart', `${cart.slice(0, -1)}${cart.endsWith('A') ? 'B' : 'A'}`)).toThrow();
    expect(() => handles.open('cart', 'cart_' + 'f'.repeat(32))).toThrow();
  });

  it('only issues handles for UUIDs', () => {
    expect(() => handles.issue('cart', '42')).toThrow();
  });
});
