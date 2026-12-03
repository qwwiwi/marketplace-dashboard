// Client address buckets for every rate limit (REST API, MCP, device login and OAuth endpoints
// of the web): one IPv4 address, or one IPv6 /64 – a single client usually holds a whole /64.
// The journal keeps the exact address; only the limiters use buckets.
import { isIPv4, isIPv6 } from 'node:net';

interface V6 {
  groups: string[];
  hex: number[];
}

/** The eight 16-bit groups of an IPv6 address (any spelling), or null for anything else. */
function v6Groups(ip: string): V6 | null {
  if (!isIPv6(ip)) return null;
  const width = (g: string[]): number => g.reduce((n, x) => n + (x.includes('.') ? 2 : 1), 0);
  const [head = '', tail] = ip.split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array<string>(Math.max(0, 8 - width(h) - width(t))).fill('0'), ...t];
  return { groups, hex: groups.map((g) => Number.parseInt(g, 16)) };
}

/** IPv4-mapped IPv6 (::ffff:a.b.c.d in any spelling) as the IPv4 address; null otherwise. */
function mappedV4(g: V6): string | null {
  if (!(g.hex.slice(0, 5).every((n) => n === 0) && g.hex[5] === 0xffff)) return null;
  const last = g.groups[g.groups.length - 1] ?? '';
  if (last.includes('.')) return last;
  const [hi = 0, lo = 0] = g.hex.slice(6);
  return [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
}

const clean = (raw: string): string => raw.trim().split('%')[0] ?? '';

/**
 * Limiter bucket of an address: an IPv4 address as is (IPv4-mapped IPv6 too), an IPv6
 * address by its /64 – one client usually holds a whole /64.
 */
export function addressBucket(raw: string): string {
  const ip = clean(raw);
  const g = v6Groups(ip);
  if (!g) return ip.slice(0, 64);
  return mappedV4(g) ?? `${g.hex.slice(0, 4).map((n) => n.toString(16)).join(':')}::/64`;
}

/**
 * The wider network of an address, for a second, looser limit (device login starts): IPv4 /24,
 * IPv6 /48 – one site usually gets a whole /48. Anything else – the string itself, cut.
 */
export function addressWide(raw: string): string {
  const ip = clean(raw);
  const g = v6Groups(ip);
  const v4 = g ? mappedV4(g) : isIPv4(ip) ? ip : null;
  if (v4) return `${v4.split('.').slice(0, 3).join('.')}.0/24`;
  if (!g) return ip.slice(0, 64);
  return `${g.hex.slice(0, 3).map((n) => n.toString(16)).join(':')}::/48`;
}
