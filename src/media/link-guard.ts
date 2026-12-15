import { lookup as dnsLookup } from 'node:dns/promises';
import { isIPv4, isIPv6 } from 'node:net';

export interface LookupAddress {
  address: string;
  family?: number;
}

export type HostLookup = (hostname: string) => Promise<readonly LookupAddress[]>;

export interface ResolvedPublicUrl {
  url: URL;
  addresses: readonly string[];
}

const defaultLookup: HostLookup = hostname => dnsLookup(hostname, {all: true, verbatim: true});

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function parseIPv6Groups(raw: string): Uint16Array | undefined {
  let ip = raw.replace(/^\[|\]$/g, '').toLowerCase();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (!ip) return undefined;

  const halves = ip.split('::');
  if (halves.length > 2) return undefined;

  const parseSegment = (segment: string, allowEmbeddedV4: boolean): number[] | undefined => {
    if (!segment) return [];
    const tokens = segment.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (allowEmbeddedV4 && i === tokens.length - 1 && token.includes('.')) {
        if (!isIPv4(token)) return undefined;
        const octets = token.split('.').map(Number);
        out.push(((octets[0] << 8) | octets[1]) & 0xffff);
        out.push(((octets[2] << 8) | octets[3]) & 0xffff);
        continue;
      }
      if (!/^[0-9a-f]{1,4}$/u.test(token)) return undefined;
      out.push(parseInt(token, 16));
    }
    return out;
  };

  const left = parseSegment(halves[0], halves.length === 1);
  if (!left) return undefined;

  if (halves.length === 1) {
    if (left.length !== 8) return undefined;
    return Uint16Array.from(left);
  }

  const right = parseSegment(halves[1], true);
  if (!right) return undefined;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return undefined;

  const groups = new Uint16Array(8);
  for (let i = 0; i < left.length; i++) groups[i] = left[i];
  for (let i = 0; i < right.length; i++) groups[left.length + missing + i] = right[i];
  return groups;
}

function ipv4FromGroups(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function isPrivateIPv6(raw: string): boolean {
  const groups = parseIPv6Groups(raw);
  if (!groups) return true;
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups;

  // ::/96 — unspecified (::), loopback (::1), and deprecated IPv4-compatible (::a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) return true;
  // ::ffff:0:0/96 — IPv4-mapped IPv6
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    return isPrivateIPv4(ipv4FromGroups(g6, g7));
  }
  // ::ffff:0:0:0/96 — IPv4-translated (RFC 2765)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true;
  // 64:ff9b::/96 (NAT64 well-known) and 64:ff9b:1::/48 (NAT64 local-use)
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 1)) return true;
  // 100::/64 — discard-only (RFC 6666)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // 2001::/32 (Teredo) and 2001:db8::/32 (documentation)
  if (g0 === 0x2001 && (g1 === 0x0000 || g1 === 0x0db8)) return true;
  // 2002::/16 — 6to4
  if (g0 === 0x2002) return true;
  // fc00::/7 — Unique Local Address
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 — Link-Local
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // fec0::/10 — Deprecated Site-Local
  if ((g0 & 0xffc0) === 0xfec0) return true;
  // ff00::/8 — Multicast
  if ((g0 & 0xff00) === 0xff00) return true;

  return false;
}

export function isPrivateIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, '');
  if (isIPv4(bare)) return isPrivateIPv4(bare);
  if (isIPv6(bare)) return isPrivateIPv6(bare);
  return true;
}

export function isPublicHttpUrl(url: URL): boolean {
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  const bare = host.replace(/^\[|\]$/g, '');
  if (!bare) return false;
  if (isIPv4(bare)) return !isPrivateIPv4(bare);
  if (isIPv6(bare)) return !isPrivateIPv6(bare);
  const normalized = bare.replace(/\.+$/u, '');
  if (!normalized || !normalized.includes('.')) return false;
  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    normalized.endsWith('.home.arpa')
  ) {
    return false;
  }
  return true;
}

export async function resolvePublicHttpUrl(
  url: URL,
  options?: {lookup?: HostLookup},
): Promise<ResolvedPublicUrl | undefined> {
  if (!isPublicHttpUrl(url)) return undefined;
  const bare = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIPv4(bare) || isIPv6(bare)) {
    return {url, addresses: [bare]};
  }
  const lookup = options?.lookup ?? defaultLookup;
  let records: readonly LookupAddress[];
  try {
    records = await lookup(bare);
  } catch {
    return undefined;
  }
  if (records.length === 0) return undefined;
  const addresses: string[] = [];
  for (const record of records) {
    if (!record.address || isPrivateIp(record.address)) return undefined;
    addresses.push(record.address);
  }
  return {url, addresses};
}

export function isDomainAllowed(hostname: string, allowlist: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host) return false;
  for (const rawPattern of allowlist) {
    const pattern = rawPattern.trim().toLowerCase().replace(/\.$/, '');
    if (!pattern || pattern === '*') continue;
    if (pattern.startsWith('*.')) {
      const domain = pattern.slice(2);
      if (domain && host.endsWith('.' + domain)) return true;
    } else if (host === pattern || host.endsWith('.' + pattern)) {
      return true;
    }
  }
  return false;
}

export function canReadLink(rawUrl: string, audience: 'owner' | 'group', allowlist: readonly string[]): URL | undefined {
  const url = URL.parse(rawUrl);
  if (!url || !isPublicHttpUrl(url)) return undefined;
  if (audience === 'owner') return url;
  return isDomainAllowed(url.hostname, allowlist) ? url : undefined;
}

export async function canReadLinkResolved(
  rawUrl: string,
  audience: 'owner' | 'group',
  allowlist: readonly string[],
  options?: {lookup?: HostLookup},
): Promise<ResolvedPublicUrl | undefined> {
  const url = canReadLink(rawUrl, audience, allowlist);
  if (!url) return undefined;
  return resolvePublicHttpUrl(url, options);
}
