import { createHash } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';

/**
 * Who is calling, for rate limits and the open-checkout cap. Shoppers do not sign in, so this is the client's
 * network address: an IPv4 address as is, an IPv6 address by its /64 (one home or one server gets a whole /64, so
 * a single /128 would let one machine look like billions of callers), or 'stdio' for a local process.
 */
export function callerFromIp(ip: string | undefined): string {
  if (!ip) return 'ip:unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped?.[1]) return `ip:${mapped[1]}`;
  if (isIPv4(ip)) return `ip:${ip}`;
  if (isIPv6(ip)) return `ip6:${expandIPv6(ip).slice(0, 4).join(':')}::/64`;
  return 'ip:unknown';
}

/** The eight 16-bit groups of an IPv6 address, as lower-case hex without leading zeros. */
function expandIPv6(ip: string): string[] {
  const address = ip.split('%')[0] ?? ip;
  const [head = '', tail] = address.split('::');
  const groups = (part: string): string[] => (part ? part.split(':') : []);
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const missing = 8 - left.length - right.length;
  return [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right].map((group) =>
    Number.parseInt(group, 16).toString(16),
  );
}

/** What is stored with an order: a hash of the caller key, never the address itself. */
export function callerHash(caller: string): string {
  return createHash('sha256').update(caller).digest('hex').slice(0, 32);
}
