import { describe, expect, it } from 'vitest';
import { loadHttpConfig, loadStdioConfig } from '../../src/config.js';

const base = {
  DATABASE_URL: 'postgres://shop_app:x@localhost/shop',
  SIGNING_SECRET: 'q7Lw2Zp9Rt4Xv8Bn3Mk6Jh1Gf5Ds0AeYc',
  STRIPE_SECRET_KEY: 'sk_test_abcdefghijklmnop1234',
  STRIPE_WEBHOOK_SECRET: 'whsec_abcdefghijklmnop1234',
};

/** The message of the error `load` throws, or '' if it does not throw. */
function problem(load: () => unknown): string {
  try {
    load();
    return '';
  } catch (error) {
    return (error as Error).message;
  }
}

describe('configuration', () => {
  it('loads with safe defaults', () => {
    expect(loadHttpConfig(base)).toMatchObject({
      HOST: '127.0.0.1',
      PORT: 3100,
      HOLD_MINUTES: 15,
      STRIPE_API_BASE: 'https://api.stripe.com',
      ALLOWED_ORIGINS: [],
      TRUST_PROXY_HOPS: 0,
      MAX_OPEN_CHECKOUTS_PER_CALLER: 3,
    });
  });

  it('treats an empty value as not set, so the default applies', () => {
    const config = loadHttpConfig({ ...base, PORT: '', HOLD_MINUTES: '', ALLOWED_ORIGINS: '', LOG_LEVEL: '' });
    expect(config).toMatchObject({ PORT: 3100, HOLD_MINUTES: 15, ALLOWED_ORIGINS: [], LOG_LEVEL: 'info' });
    expect(problem(() => loadHttpConfig({ ...base, SIGNING_SECRET: '' }))).toMatch(/SIGNING_SECRET/);
  });

  it('refuses live Stripe keys and placeholder or short secrets, naming the variable but never its value', () => {
    expect(problem(() => loadHttpConfig({ ...base, STRIPE_SECRET_KEY: 'sk_live_abcdefghijklmnop1234' }))).toMatch(
      /STRIPE_SECRET_KEY: must be a Stripe test-mode key/,
    );
    expect(
      problem(() => loadHttpConfig({ ...base, SIGNING_SECRET: 'change-me-change-me-change-me-change-me' })),
    ).toMatch(/SIGNING_SECRET: looks like a placeholder/);
    const short = problem(() => loadHttpConfig({ ...base, SIGNING_SECRET: 'tooshort-secret-value' }));
    expect(short).toMatch(/SIGNING_SECRET: must be at least 32 characters/);
    expect(short).not.toContain('tooshort-secret-value');
  });

  it('keeps holds between 5 and 30 minutes, inside the 30 minutes a Stripe session stays open', () => {
    expect(problem(() => loadHttpConfig({ ...base, HOLD_MINUTES: '4' }))).toMatch(/HOLD_MINUTES/);
    expect(problem(() => loadHttpConfig({ ...base, HOLD_MINUTES: '31' }))).toMatch(/HOLD_MINUTES/);
    expect(loadHttpConfig({ ...base, HOLD_MINUTES: '30' }).HOLD_MINUTES).toBe(30);
  });

  it('sends the Stripe key over plain http only to this machine or a Docker service', () => {
    for (const ok of [
      'http://localhost:12111',
      'http://127.0.0.1:12111',
      'http://mock-stripe:12111',
      'https://x.example',
    ]) {
      expect(problem(() => loadHttpConfig({ ...base, STRIPE_API_BASE: ok }))).toBe('');
    }
    expect(problem(() => loadHttpConfig({ ...base, STRIPE_API_BASE: 'http://stripe.example.com' }))).toMatch(
      /STRIPE_API_BASE: must use https/,
    );
    expect(problem(() => loadHttpConfig({ ...base, STRIPE_API_BASE: 'ftp://localhost' }))).toMatch(/STRIPE_API_BASE/);
    expect(problem(() => loadHttpConfig({ ...base, PUBLIC_URL: 'javascript:alert(1)' }))).toMatch(/PUBLIC_URL/);
  });

  it('takes allowed origins as exact origins only', () => {
    expect(
      loadHttpConfig({ ...base, ALLOWED_ORIGINS: 'https://shop.example, http://localhost:5173' }).ALLOWED_ORIGINS,
    ).toEqual(['https://shop.example', 'http://localhost:5173']);
    expect(problem(() => loadHttpConfig({ ...base, ALLOWED_ORIGINS: 'shop.example' }))).toMatch(/ALLOWED_ORIGINS/);
    expect(problem(() => loadHttpConfig({ ...base, ALLOWED_ORIGINS: 'https://shop.example/path' }))).toMatch(
      /ALLOWED_ORIGINS/,
    );
  });

  it('does not ask a stdio process for HTTP-only settings', () => {
    const { STRIPE_WEBHOOK_SECRET: _unused, ...stdio } = base;
    expect(loadStdioConfig(stdio)).toMatchObject({ HOLD_MINUTES: 15 });
    expect(problem(() => loadHttpConfig(stdio))).toMatch(/STRIPE_WEBHOOK_SECRET/);
  });
});
