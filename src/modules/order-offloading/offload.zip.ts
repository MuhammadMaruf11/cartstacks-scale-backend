// Minimal, dependency-free ZIP writer + reader for order-offloading packages (PHASE 11EH).
//
// Why hand-written: the project has no zip library and a package is a handful of small text files, so Node's built-in
// zlib (raw deflate) is enough. Scope is deliberately narrow: single-disk archives, stored (0) or deflated (8) entries,
// UTF-8 names, NO zip64 (a package is capped far below 4 GiB), NO encryption. The reader is strict because packages are
// verified before any source data is removed: bad CRC, size mismatch, duplicate or unsafe names, unsupported features and
// oversize entries all throw ZipError instead of being tolerated.
import { deflateRawSync, inflateRawSync } from 'node:zlib';

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const U32_MAX = 0xffffffff;
const FLAG_ENCRYPTED = 0x0001;
const FLAG_UTF8 = 0x0800;

export const ZIP_LIMITS = {
  maxEntries: 20_000,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
} as const;

let CRC_TABLE: Uint32Array | null = null;
export function crc32(buf: Uint8Array, seed = 0): number {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  let c = ~seed >>> 0;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

function dosDateTime(d: Date): { time: number; date: number } {
  const y = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((y - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

/** A name is safe when it is a plain relative path: no leading slash, no "..", no backslash, no NUL, not empty. */
export function isSafeZipName(name: string): boolean {
  if (!name || name.length > 240) return false;
  if (name.startsWith('/') || name.includes('\\') || name.includes('\0')) return false;
  return !name.split('/').some((seg) => seg === '..' || seg === '.' || seg === '');
}

export interface ZipInputEntry {
  name: string;
  data: Buffer | string;
}

/** Builds a ZIP archive in memory. Entry order is preserved; names must be unique and safe. */
export function createZip(entries: ZipInputEntry[], when: Date = new Date()): Buffer {
  const { time, date } = dosDateTime(when);
  const seen = new Set<string>();
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  let total = 0;

  for (const e of entries) {
    if (!isSafeZipName(e.name)) throw new ZipError(`unsafe entry name "${e.name}"`);
    if (seen.has(e.name)) throw new ZipError(`duplicate entry name "${e.name}"`);
    seen.add(e.name);
    const raw = typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data;
    if (raw.length > ZIP_LIMITS.maxEntryBytes) throw new ZipError(`entry "${e.name}" is too large`);
    total += raw.length;
    if (total > ZIP_LIMITS.maxTotalBytes) throw new ZipError('package is too large');
    const deflated = deflateRawSync(raw, { level: 6 });
    const useDeflate = deflated.length < raw.length;
    const body = useDeflate ? deflated : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);
    const name = Buffer.from(e.name, 'utf8');

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(SIG_LOCAL, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(FLAG_UTF8, 6);
    lh.writeUInt16LE(method, 8);
    lh.writeUInt16LE(time, 10);
    lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(name.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, name, body);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(SIG_CENTRAL, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(FLAG_UTF8, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt16LE(time, 12);
    ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);

    offset += lh.length + name.length + body.length;
    if (offset >= U32_MAX) throw new ZipError('package exceeds the supported size (no zip64)');
  }

  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(SIG_EOCD, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

export interface ZipEntryInfo {
  name: string;
  size: number;
  compressedSize: number;
  crc32: number;
}

/**
 * Reads and VALIDATES a ZIP: every entry is inflated and its CRC-32 and size are checked before it is returned.
 * Returns name -> content. Throws ZipError on anything unexpected.
 */
export function readZip(buf: Buffer, limits: Partial<typeof ZIP_LIMITS> = {}): Map<string, Buffer> {
  const lim = { ...ZIP_LIMITS, ...limits };
  if (buf.length < 22) throw new ZipError('file is too small to be a ZIP archive');
  let eocd = -1;
  const lowest = Math.max(0, buf.length - 22 - 0xffff);
  for (let i = buf.length - 22; i >= lowest; i--) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ZipError('ZIP end-of-central-directory record not found');
  const diskNo = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (diskNo !== 0 || cdDisk !== 0) throw new ZipError('multi-disk archives are not supported');
  if (count === 0xffff || cdSize === U32_MAX || cdOffset === U32_MAX) throw new ZipError('zip64 archives are not supported');
  if (count > lim.maxEntries) throw new ZipError('too many entries');
  if (cdOffset + cdSize > eocd) throw new ZipError('central directory is out of range');

  const out = new Map<string, Buffer>();
  let total = 0;
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== SIG_CENTRAL) throw new ZipError('corrupt central directory');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const lhOffset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & FLAG_ENCRYPTED) throw new ZipError(`entry "${name}" is encrypted`);
    if (csize === U32_MAX || usize === U32_MAX || lhOffset === U32_MAX) throw new ZipError('zip64 entries are not supported');
    if (method !== 0 && method !== 8) throw new ZipError(`entry "${name}" uses an unsupported compression method`);
    if (!isSafeZipName(name)) throw new ZipError(`unsafe entry name "${name}"`);
    if (out.has(name)) throw new ZipError(`duplicate entry "${name}"`);
    if (usize > lim.maxEntryBytes) throw new ZipError(`entry "${name}" is too large`);
    total += usize;
    if (total > lim.maxTotalBytes) throw new ZipError('archive is too large when unpacked');

    if (lhOffset + 30 > buf.length || buf.readUInt32LE(lhOffset) !== SIG_LOCAL) throw new ZipError(`entry "${name}" has a bad local header`);
    const dataStart = lhOffset + 30 + buf.readUInt16LE(lhOffset + 26) + buf.readUInt16LE(lhOffset + 28);
    if (dataStart + csize > cdOffset) throw new ZipError(`entry "${name}" data is out of range`);
    const body = buf.subarray(dataStart, dataStart + csize);
    let data: Buffer;
    try {
      data = method === 0 ? Buffer.from(body) : inflateRawSync(body, { maxOutputLength: lim.maxEntryBytes });
    } catch {
      throw new ZipError(`entry "${name}" could not be decompressed`);
    }
    if (data.length !== usize) throw new ZipError(`entry "${name}" size does not match its header`);
    if (crc32(data) !== crc) throw new ZipError(`entry "${name}" failed its CRC-32 check`);
    out.set(name, data);
  }
  return out;
}
