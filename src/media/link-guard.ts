import { isIPv4, isIPv6 } from 'node:net';

function isPrivateIPv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIPv6(raw: string): boolean {
  const ip = raw.replace(/^\[|\]$/g, '').toLowerCase();
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true;
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/u.exec(ip);
  if (mapped) return isPrivateIPv4(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(ip);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16);
    const lo = parseInt(mappedHex[2], 16);
    const v4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
    return isPrivateIPv4(v4);
  }
  return false;
}

export function isPublicHttpUrl(url: URL): boolean {
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return false;
  const host = url.hostname.toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return false;
  const bare = host.replace(/^\[|\]$/g, '');
  if (isIPv4(bare)) return !isPrivateIPv4(bare);
  if (isIPv6(bare)) return !isPrivateIPv6(bare);
  return true;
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
