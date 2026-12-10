import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

/**
 * One secret (SIGNING_SECRET) feeds several signatures. Each use gets its own derived key, so a value signed for
 * one purpose can never be accepted for another.
 */
export type KeyPurpose = 'cart' | 'order' | 'request-state/start_checkout' | 'confirmation/start_checkout';

export function deriveKey(secret: string, purpose: KeyPurpose): Buffer {
  return createHmac('sha256', secret).update(`mcp-shop-server/${purpose}/v1`).digest();
}

export function hmac(key: Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

export function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

export const base64url = {
  encode: (data: Buffer | string): string => Buffer.from(data).toString('base64url'),
};

/** JSON with object keys sorted at every level, so equal values always serialise to the same string. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => [key, sortKeys(item)]),
    );
  }
  return value;
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}
