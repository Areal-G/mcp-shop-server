import { describe, expect, it } from 'vitest';
import { signPayload, verifySignature } from '../../src/stripe/signature.js';

const SECRET = 'whsec_unit0123456789abcdef';
const BODY = '{"id":"evt_1","object":"event"}';
const T = 1_800_000_000;

describe('Stripe webhook signatures', () => {
  it('accepts a signature made with the secret over the exact body and time', () => {
    expect(verifySignature(BODY, signPayload(BODY, SECRET, T), SECRET, { now: T + 10 })).toEqual({ ok: true });
  });

  it('accepts any of several v1 signatures (secret rotation)', () => {
    const good = signPayload(BODY, SECRET, T).split(',')[1];
    const header = `t=${T},v1=${'0'.repeat(64)},${good ?? ''}`;
    expect(verifySignature(BODY, header, SECRET, { now: T })).toEqual({ ok: true });
  });

  it.each([
    ['no header', undefined, 'missing Stripe-Signature header'],
    ['no timestamp', 'v1=' + 'a'.repeat(64), 'no timestamp in Stripe-Signature'],
    ['no v1', `t=${T},v0=abc`, 'no v1 signature in Stripe-Signature'],
    ['another secret', signPayload(BODY, 'whsec_other0123456789abcdef', T), 'signature does not match'],
    ['another body', signPayload(`${BODY} `, SECRET, T), 'signature does not match'],
    ['a moved timestamp', signPayload(BODY, SECRET, T).replace(`t=${T}`, `t=${T + 1}`), 'signature does not match'],
  ])('refuses %s', (_name, header, reason) => {
    expect(verifySignature(BODY, header, SECRET, { now: T })).toEqual({ ok: false, reason });
  });

  it('refuses events older or newer than the tolerance', () => {
    const header = signPayload(BODY, SECRET, T);
    expect(verifySignature(BODY, header, SECRET, { now: T + 301 }).ok).toBe(false);
    expect(verifySignature(BODY, header, SECRET, { now: T - 301 }).ok).toBe(false);
    expect(verifySignature(BODY, header, SECRET, { now: T + 300 }).ok).toBe(true);
  });
});
