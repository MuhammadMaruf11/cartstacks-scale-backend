import { isAllowedLogoUrl } from './invoice-business.util';

// PHASE 12C-A-F2 - fetches the business logo for the PDF. PDFKit embeds PNG / JPEG only, so a Cloudinary URL is asked for a
// bounded PNG (f_png,w_600 - also converts WebP / SVG uploads). Safety: https + allow-listed host only (SSRF), no redirects,
// 4 s timeout, 2 MB cap ENFORCED WHILE STREAMING (12CF-Final: the download stops at the cap; Content-Length is never trusted), magic-byte check. ANY failure returns null: an invoice must never fail because the logo is missing.

export interface LogoImage {
  buffer: Buffer;
  width: number;
  height: number;
}

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 4000;
const TTL_MS = 10 * 60 * 1000;
const cache = new Map<string, { at: number; value: LogoImage | null }>();

/** Cloudinary delivery URL -> bounded PNG. Other hosts are fetched as they are. */
export function logoFetchUrl(url: string, width = 600): string {
  try {
    const u = new URL(url);
    if (u.hostname === 'res.cloudinary.com' && /\/image\/upload\//.test(u.pathname) && !/\/image\/upload\/[^/]*(?:f_|w_)/.test(u.pathname)) {
      u.pathname = u.pathname.replace('/image/upload/', `/image/upload/f_png,w_${width},c_limit/`);
    }
    return u.toString();
  } catch {
    return url;
  }
}

/** Width / height from the PNG IHDR or the first JPEG SOF marker; null when the bytes are neither. */
export function imageSize(b: Buffer): { width: number; height: number; type: 'png' | 'jpeg' } | null {
  if (b.length > 24 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20), type: 'png' };
  }
  if (b.length > 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7), type: 'jpeg' };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return null;
}

export class LogoTooLargeError extends Error {
  constructor() {
    super('logo exceeds the size limit');
    this.name = 'LogoTooLargeError';
  }
}

/**
 * 12CF-Final: reads a response body while counting bytes and stops AS SOON AS the limit is passed (the stream is cancelled, the rest is
 * never downloaded or held in memory). A declared Content-Length above the limit is refused before reading anything; a missing,
 * zero or WRONG Content-Length is not trusted - the real count decides. Throws LogoTooLargeError.
 */
export async function readBodyLimited(
  res: { headers: { get(name: string): string | null }; body: ReadableStream<Uint8Array> | null },
  maxBytes: number = MAX_BYTES,
): Promise<Buffer> {
  const declared = Number(res.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw new LogoTooLargeError();
  }
  if (!res.body) throw new Error('response has no body');
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined); // stop the download now
        throw new LogoTooLargeError();
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    reader.releaseLock?.();
  }
  return Buffer.concat(chunks, total);
}

type FetchLike = (url: string, init: { redirect: 'error'; signal: AbortSignal }) => Promise<{
  ok: boolean;
  headers: { get(name: string): string | null };
  body: ReadableStream<Uint8Array> | null;
}>;

export async function loadLogo(
  url: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
  width = 600,
  fetchImpl: FetchLike = fetch as unknown as FetchLike, // test seam
): Promise<LogoImage | null> {
  if (!url || !isAllowedLogoUrl(url, env)) return null; // https + host allow-list (SSRF) are checked BEFORE any request
  const cacheKey = width === 600 ? url : `${url}|w${width}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < (hit.value ? TTL_MS : 30_000)) return hit.value;
  let value: LogoImage | null = null;
  try {
    const res = await fetchImpl(logoFetchUrl(url, width), { redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (res.ok) {
      const buf = await readBodyLimited(res, MAX_BYTES);
      const size = imageSize(buf);
      if (size && size.width > 0 && size.height > 0 && size.width <= 8000 && size.height <= 8000) value = { buffer: buf, width: size.width, height: size.height };
    }
  } catch {
    value = null; // too large, not an image, timeout, redirect, network: never fails the invoice
  }
  if (cache.size >= 20) cache.delete(cache.keys().next().value as string);
  cache.set(cacheKey, { at: Date.now(), value });
  return value;
}

/** Test helper: forget cached logos. */
export function clearLogoCache(): void {
  cache.clear();
}
