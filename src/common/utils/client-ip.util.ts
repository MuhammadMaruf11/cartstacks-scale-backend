import { isIP } from 'net';

// Real client IP for the request. Express resolves `req.ip` using the app's `trust proxy`
// setting (TRUST_PROXY in main.ts), so X-Forwarded-For is only honoured when the operator
// declared a proxy in front. We never read forwarded headers ourselves.
export function getClientIp(req: { ip?: string; socket?: { remoteAddress?: string } }): string | null {
  let ip = (req.ip || req.socket?.remoteAddress || '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7); // IPv4-mapped IPv6
  return isIP(ip) ? ip : null;
}

// Privacy-preserving form that is still useful to an admin: IPv4 -> a.b.c.0, IPv6 -> first 3 hextets.
export function maskIp(ip: string): string {
  if (isIP(ip) === 4) return ip.split('.').slice(0, 3).join('.') + '.0';
  const parts = ip.split(':').filter((p, i, a) => !(p === '' && a[i - 1] === ''));
  return parts.slice(0, 3).join(':') + '::';
}

// Private / loopback / link-local addresses cannot be geolocated.
export function isPublicIp(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 169 && b === 254) return false;
    if (a === 100 && b >= 64 && b <= 127) return false;
    return true;
  }
  const l = ip.toLowerCase();
  return !(l === '::1' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80'));
}
