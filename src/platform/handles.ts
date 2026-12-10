import { deriveKey, hmac, safeEqual, base64url } from './signing.js';
import { AppError } from './errors.js';

/**
 * Carts and orders belong to whoever holds their handle, like a claim ticket: shoppers do not sign in. A handle is
 * the record's UUID plus an HMAC of it, so ids cannot be guessed or walked, and one kind cannot pass for another
 * (each kind has its own derived key).
 *
 *   cart_7f3c1b2e9a0d4c5f8e6a1b2c3d4e5f60_Q2xh...   (prefix, 32 hex digits, 22 base64url characters)
 */
export type HandleKind = 'cart' | 'order';

const PATTERN = /^(cart|order)_([0-9a-f]{32})_([A-Za-z0-9_-]{22})$/;

export class Handles {
  private readonly keys: Record<HandleKind, Buffer>;

  constructor(secret: string) {
    this.keys = {
      cart: deriveKey(secret, 'cart'),
      order: deriveKey(secret, 'order'),
    };
  }

  issue(kind: HandleKind, id: string): string {
    const hex = id.replace(/-/g, '').toLowerCase();
    if (!/^[0-9a-f]{32}$/.test(hex)) throw new Error(`Not a UUID: ${id}`);
    return `${kind}_${hex}_${this.signature(kind, hex)}`;
  }

  /** The UUID behind a handle of this kind, or an error the model can act on. */
  open(kind: HandleKind, handle: string): string {
    const match = PATTERN.exec(handle.trim());
    if (match?.[1] !== kind || !match[2] || !match[3]) throw invalidHandle(kind);
    const expected = Buffer.from(this.signature(kind, match[2]));
    if (!safeEqual(Buffer.from(match[3]), expected)) throw invalidHandle(kind);
    const hex = match[2];
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  private signature(kind: HandleKind, hex: string): string {
    return base64url.encode(hmac(this.keys[kind], hex)).slice(0, 22);
  }
}

function invalidHandle(kind: HandleKind): AppError {
  const where = kind === 'cart' ? 'add_to_cart returns a cart_id' : 'start_checkout returns an order_ref';
  return new AppError('invalid_handle', `That ${kind} reference is not valid. Copy it exactly: ${where}.`);
}
