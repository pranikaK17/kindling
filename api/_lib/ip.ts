import { isIP, isIPv4 } from 'node:net';

/**
 * IP classification for the SSRF guard (§9.3).
 *
 * Pure and dependency-free so it can be exhaustively tested. Every bypass of an
 * SSRF filter in the wild comes down to an address family or notation the
 * filter did not consider, so this module is written to be read as a checklist
 * rather than to be clever.
 */

// ─── IPv4 ────────────────────────────────────────────────────────────────────

/** Dotted-quad to a 32-bit unsigned integer. Rejects anything non-canonical. */
export function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;

  let value = 0;
  for (const part of parts) {
    // Reject octal ("0177.0.0.1") and any non-decimal notation outright rather
    // than trying to normalise it. `Number.parseInt` would happily accept
    // "0177" as 177, while the OS resolver reads it as octal 127 — a classic
    // parser-differential bypass.
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

interface Cidr {
  base: number;
  bits: number;
  label: string;
}

const cidr = (block: string, label: string): Cidr => {
  const [addr, prefix] = block.split('/');
  const base = addr ? ipv4ToInt(addr) : null;
  if (base === null || prefix === undefined) throw new Error(`Bad CIDR: ${block}`);
  return { base, bits: Number(prefix), label };
};

/**
 * Every IPv4 range a public scraper must never connect to.
 *
 * The one that matters most in practice is 169.254.0.0/16 — it contains
 * 169.254.169.254, the cloud instance metadata endpoint, which is the payload
 * of essentially every real-world SSRF exploitation of a URL fetcher.
 */
const BLOCKED_V4: readonly Cidr[] = [
  cidr('0.0.0.0/8', 'this-network'),
  cidr('10.0.0.0/8', 'private'),
  cidr('100.64.0.0/10', 'carrier-grade NAT'),
  cidr('127.0.0.0/8', 'loopback'),
  cidr('169.254.0.0/16', 'link-local (cloud metadata)'),
  cidr('172.16.0.0/12', 'private'),
  cidr('192.0.0.0/24', 'IETF protocol assignments'),
  cidr('192.0.2.0/24', 'documentation'),
  cidr('192.88.99.0/24', '6to4 relay anycast'),
  cidr('192.168.0.0/16', 'private'),
  cidr('198.18.0.0/15', 'benchmarking'),
  cidr('198.51.100.0/24', 'documentation'),
  cidr('203.0.113.0/24', 'documentation'),
  cidr('224.0.0.0/4', 'multicast'),
  cidr('240.0.0.0/4', 'reserved'),
  cidr('255.255.255.255/32', 'broadcast'),
];

function inCidr(value: number, { base, bits }: Cidr): boolean {
  if (bits === 0) return true;
  // `>>> 0` keeps the mask unsigned; `<<` on 32 bits would overflow to signed.
  const mask = (0xffffffff << (32 - bits)) >>> 0;
  return (value & mask) >>> 0 === (base & mask) >>> 0;
}

// ─── IPv6 ────────────────────────────────────────────────────────────────────

/** Expand to eight 16-bit groups, resolving `::` and any trailing IPv4 tail. */
export function ipv6Groups(ip: string): number[] | null {
  let text = ip.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  // Drop a zone index ("fe80::1%eth0"), which is not part of the address.
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);

  // A trailing dotted-quad ("::ffff:127.0.0.1") becomes two hex groups.
  const v4Tail = /:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (v4Tail?.[1]) {
    const v4 = ipv4ToInt(v4Tail[1]);
    if (v4 === null) return null;
    const hi = (v4 >>> 16).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    text = `${text.slice(0, v4Tail.index)}:${hi}:${lo}`;
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;

  const toGroups = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  const head = toGroups(halves[0] ?? '');
  const tail = halves.length === 2 ? toGroups(halves[1] ?? '') : [];
  if (head === null || tail === null) return null;

  if (halves.length === 1) return head.length === 8 ? head : null;

  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...new Array<number>(fill).fill(0), ...tail];
}

/**
 * Unwrap an IPv6 address that actually carries an IPv4 one.
 *
 * ::ffff:169.254.169.254 must be judged by IPv4 rules, or the metadata
 * endpoint is reachable through a notation the v4 filter never sees. The same
 * applies to NAT64 (64:ff9b::/96) and 6to4 (2002::/16), both of which embed a
 * routable v4 address.
 */
export function embeddedIpv4(groups: readonly number[]): number | null {
  const g = (i: number): number => groups[i] ?? 0;
  const join = (hi: number, lo: number): number => (((hi << 16) | lo) >>> 0) as number;

  // ::ffff:0:0/96 — IPv4-mapped
  if (g(0) === 0 && g(1) === 0 && g(2) === 0 && g(3) === 0 && g(4) === 0 && g(5) === 0xffff) {
    return join(g(6), g(7));
  }
  // ::/96 — IPv4-compatible (deprecated but still parsed by resolvers)
  if (g(0) === 0 && g(1) === 0 && g(2) === 0 && g(3) === 0 && g(4) === 0 && g(5) === 0) {
    const v4 = join(g(6), g(7));
    return v4 === 0 || v4 === 1 ? null : v4; // :: and ::1 are handled as v6
  }
  // 64:ff9b::/96 — NAT64
  if (g(0) === 0x64 && g(1) === 0xff9b && g(2) === 0 && g(3) === 0 && g(4) === 0 && g(5) === 0) {
    return join(g(6), g(7));
  }
  // 2002::/16 — 6to4, address embedded in groups 1–2
  if (g(0) === 0x2002) return join(g(1), g(2));

  return null;
}

// ─── Public API ──────────────────────────────────────────────────────────────

export interface Verdict {
  allowed: boolean;
  reason: string;
}

const deny = (reason: string): Verdict => ({ allowed: false, reason });
const allow: Verdict = { allowed: true, reason: 'public' };

/**
 * The single decision point: may we open a connection to this address?
 *
 * Default-deny — an address we cannot parse is rejected rather than passed
 * through, because "unparseable to us" and "unparseable to the OS resolver" are
 * not the same set.
 */
export function classifyIp(ip: string): Verdict {
  const family = isIP(ip);
  if (family === 0) return deny('unparseable address');

  if (family === 4 || isIPv4(ip)) {
    const value = ipv4ToInt(ip);
    if (value === null) return deny('non-canonical IPv4 notation');
    const hit = BLOCKED_V4.find((block) => inCidr(value, block));
    return hit ? deny(`blocked IPv4 range (${hit.label})`) : allow;
  }

  const groups = ipv6Groups(ip);
  if (groups === null) return deny('unparseable IPv6');

  // Check any embedded IPv4 against the v4 rules before the v6 rules.
  const v4 = embeddedIpv4(groups);
  if (v4 !== null) {
    const hit = BLOCKED_V4.find((block) => inCidr(v4, block));
    return hit ? deny(`blocked IPv4 range via IPv6 embedding (${hit.label})`) : allow;
  }

  const [g0] = groups;
  const first = g0 ?? 0;

  if (groups.every((g) => g === 0)) return deny('unspecified address');
  if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return deny('IPv6 loopback');
  if ((first & 0xfe00) === 0xfc00) return deny('IPv6 unique-local (fc00::/7)');
  if ((first & 0xffc0) === 0xfe80) return deny('IPv6 link-local (fe80::/10)');
  if ((first & 0xff00) === 0xff00) return deny('IPv6 multicast');
  if (first === 0x0100 && (groups[1] ?? 0) === 0) return deny('IPv6 discard prefix');
  if (first === 0x2001 && (groups[1] ?? 0) === 0x0db8) return deny('IPv6 documentation');

  return allow;
}
