import { describe, expect, it } from 'vitest';
import { scrubEmails, serializeError } from '../../src/logger.js';
import { callerFromIp, callerHash } from '../../src/platform/caller.js';
import { normaliseEmail } from '../../src/shop/checkout.js';

describe('who is calling', () => {
  it('keys IPv4 by address and IPv6 by its /64', () => {
    expect(callerFromIp('203.0.113.7')).toBe('ip:203.0.113.7');
    expect(callerFromIp('::ffff:203.0.113.7')).toBe('ip:203.0.113.7');
    const a = callerFromIp('2001:db8:1:2:aaaa:bbbb:cccc:dddd');
    expect(a).toBe('ip6:2001:db8:1:2::/64');
    // Every address in the same /64, however written, is one caller.
    expect(callerFromIp('2001:0db8:0001:0002::1')).toBe(a);
    expect(callerFromIp('2001:db8:1:3::1')).not.toBe(a);
    expect(callerFromIp('::1')).toBe('ip6:0:0:0:0::/64');
    expect(callerFromIp(undefined)).toBe('ip:unknown');
    expect(callerFromIp('not an address')).toBe('ip:unknown');
  });

  it('stores a hash of the caller, never the address', () => {
    expect(callerHash('ip:203.0.113.7')).toMatch(/^[0-9a-f]{32}$/);
    expect(callerHash('ip:203.0.113.7')).not.toBe(callerHash('ip:203.0.113.8'));
  });
});

describe('email addresses', () => {
  it('normalises case and spaces', () => {
    expect(normaliseEmail('  Sam@Example.ORG ')).toBe('sam@example.org');
  });

  it('refuses invisible, right-to-left and non-ASCII characters that could disguise the address', () => {
    for (const bad of [
      'sam@exa​mple.org', // zero-width space
      'sam@example.org‮gro.live', // right-to-left override
      'sam@exаmple.org', // Cyrillic а
      'sam@@example.org',
      'sam@example',
      `${'a'.repeat(250)}@example.org`,
    ]) {
      expect(() => normaliseEmail(bad)).toThrow(/does not look right/);
    }
  });
});

describe('logging', () => {
  it('hides email addresses in error messages', () => {
    expect(scrubEmails('Failing row contains (sam@example.org, 12)')).toBe('Failing row contains ([email], 12)');
  });

  it('keeps an error’s type, code, message and cause, and drops Postgres detail fields', () => {
    const cause = new Error('connect ECONNREFUSED');
    const error = Object.assign(new Error('insert failed for sam@example.org', { cause }), {
      code: '23514',
      detail: 'Failing row contains (sam@example.org)',
      where: 'SQL statement',
    });
    const serialized = serializeError(error);
    expect(serialized).toMatchObject({
      type: 'Error',
      code: '23514',
      message: 'insert failed for [email]',
      cause: { message: 'connect ECONNREFUSED' },
    });
    expect(JSON.stringify(serialized)).not.toContain('sam@example.org');
    expect(serialized).not.toHaveProperty('detail');
    expect(serialized).not.toHaveProperty('where');
  });
});
