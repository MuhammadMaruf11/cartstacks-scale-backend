/**
 * PHASE 09CB — read-only ZIP inspector for CSV archive verification (Node built-ins only, no dependency).
 *
 * Every entry is decompressed as a STREAM straight into a CRC-32 and a SHA-256 hasher and a byte counter; nothing is written to disk
 * (so there is no extraction path to abuse) and memory stays flat: one read buffer plus the inflate window, plus the few bytes an entry
 * the caller asked to keep (the manifest, capped). Limits bound entries, per-entry size, total size and the compression ratio, so a
 * decompression bomb is refused before it is inflated.
 *
 * Two kinds of finding:
 *   - STRUCTURAL problems (no/garbled end record, bad central directory, unsafe or duplicate names, unsupported features, overlapping or
 *     out-of-range data, symlink entries) make the archive unusable: inspectZip throws a ZipInspectError.
 *   - ENTRY problems (data that does not inflate, wrong size, wrong CRC-32) are collected per entry so the report names every damaged file.
 * Supported scope matches the 09A writer: single disk, stored/deflate, UTF-8 names, no zip64, no encryption.
 */
import { createHash } from 'node:crypto';
import { Readable, pipeline } from 'node:stream';
import { createInflateRaw } from 'node:zlib';
import type { FileHandle } from 'node:fs/promises';
import { crc32, isSafeZipName } from '../order-offloading/offload.zip';
import { AbortedError, readRange, throwIfAborted } from '../../common/integrity/safe-file';
import type { FailureCode } from '../../common/integrity/archive-verification';

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOCATOR = 0x07064b50;
const U32_MAX = 0xffffffff;
const U16_MAX = 0xffff;

export interface ZipLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  /** uncompressed / compressed size above which an entry is refused (decompression bomb guard) */
  maxRatio: number;
  maxCentralDirectoryBytes: number;
  /** how many bytes of an entry to keep in memory (0 = none). An entry larger than this is hashed but not kept. */
  keep: (name: string) => number;
}
export const DEFAULT_ZIP_LIMITS: Omit<ZipLimits, 'keep'> = { maxEntries: 1000, maxEntryBytes: 2 * 1024 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024 * 1024, maxRatio: 2000, maxCentralDirectoryBytes: 4 * 1024 * 1024 };

export class ZipInspectError extends Error {
  readonly code: FailureCode;
  constructor(code: FailureCode, message: string) { super(message); this.code = code; this.name = 'ZipInspectError'; }
}
export interface EntryProblem { name: string; code: FailureCode; message: string }
export interface InspectedEntry {
  name: string;
  method: number;
  compressedBytes: number;
  uncompressedBytes: number;
  declaredCrc32: number;
  /** actual values; null when the entry could not be read to its end */
  actualCrc32: number | null;
  actualBytes: number;
  sha256: string | null;
  data: Buffer | null;
  ok: boolean;
}
export interface ZipInspection { entries: InspectedEntry[]; problems: EntryProblem[]; totalUncompressedBytes: number; centralDirectoryBytes: number }

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });
const CONTROL = /[\u0000-\u001F\u007F]/;

/** A safe entry name: a plain relative path of UTF-8 text, no control characters, no drive letter, no "..", no backslash, no empty segment. */
export function zipNameProblem(name: string): string | null {
  if (!isSafeZipName(name)) return 'an entry name is not a safe relative path (absolute path, "..", backslash, empty segment or too long)';
  if (CONTROL.test(name)) return 'an entry name contains control characters';
  if (/^[A-Za-z]:/.test(name)) return 'an entry name starts with a drive letter';
  return null;
}
const shown = (n: string): string => n.replace(CONTROL, '?').slice(0, 80);

async function readExact(fh: FileHandle, length: number, position: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let off = 0;
  while (off < length) {
    const { bytesRead } = await fh.read(buf, off, length - off, position + off);
    if (bytesRead === 0) throw new ZipInspectError('ZIP_INVALID', 'The archive ends before all of its data (it may be truncated).');
    off += bytesRead;
  }
  return buf;
}

interface Central { name: string; nameBytes: Buffer; method: number; crc: number; csize: number; usize: number; lho: number; flags: number }

export async function inspectZip(fh: FileHandle, size: number, limits: ZipLimits, signal?: AbortSignal): Promise<ZipInspection> {
  if (size < 22) throw new ZipInspectError('ZIP_INVALID', 'The file is too small to be a ZIP archive.');
  // ---- end of central directory (exact: no trailing bytes after it, so appended garbage is not silently accepted)
  const tailLen = Math.min(size, 22 + U16_MAX);
  const tail = await readExact(fh, tailLen, size - tailLen);
  let e = -1;
  for (let i = tailLen - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === SIG_EOCD && i + 22 + tail.readUInt16LE(i + 20) === tailLen) { e = i; break; }
  }
  if (e < 0) throw new ZipInspectError('ZIP_INVALID', 'The ZIP end-of-central-directory record was not found (the archive is truncated, damaged or has extra data appended).');
  const eocdAbs = size - tailLen + e;
  const diskNo = tail.readUInt16LE(e + 4); const cdDisk = tail.readUInt16LE(e + 6);
  const countDisk = tail.readUInt16LE(e + 8); const count = tail.readUInt16LE(e + 10);
  const cdSize = tail.readUInt32LE(e + 12); const cdOffset = tail.readUInt32LE(e + 16);
  if (e >= 20 && tail.readUInt32LE(e - 20) === SIG_EOCD64_LOCATOR) throw new ZipInspectError('ZIP_UNSUPPORTED', 'ZIP64 archives are not supported.');
  if (count === U16_MAX || cdSize === U32_MAX || cdOffset === U32_MAX) throw new ZipInspectError('ZIP_UNSUPPORTED', 'ZIP64 archives are not supported.');
  if (diskNo !== 0 || cdDisk !== 0 || countDisk !== count) throw new ZipInspectError('ZIP_UNSUPPORTED', 'Multi-disk ZIP archives are not supported.');
  if (count === 0) throw new ZipInspectError('ZIP_INVALID', 'The archive contains no entries.');
  if (count > limits.maxEntries) throw new ZipInspectError('ZIP_LIMIT_EXCEEDED', `The archive has more entries than the verification limit (${limits.maxEntries}).`);
  if (cdSize > limits.maxCentralDirectoryBytes) throw new ZipInspectError('ZIP_LIMIT_EXCEEDED', 'The central directory is larger than the verification limit.');
  if (cdOffset + cdSize > eocdAbs || cdSize < count * 46) throw new ZipInspectError('ZIP_INVALID', 'The central directory is outside the archive or too small for its entries.');
  const cd = await readExact(fh, cdSize, cdOffset);

  // ---- central directory
  const list: Central[] = [];
  const seen = new Set<string>();
  let p = 0; let total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) throw new ZipInspectError('ZIP_INVALID', 'The central directory is damaged.');
    const madeBy = cd.readUInt16LE(p + 4); const flags = cd.readUInt16LE(p + 8); const method = cd.readUInt16LE(p + 10);
    const crc = cd.readUInt32LE(p + 16); const csize = cd.readUInt32LE(p + 20); const usize = cd.readUInt32LE(p + 24);
    const nl = cd.readUInt16LE(p + 28); const xl = cd.readUInt16LE(p + 30); const cl = cd.readUInt16LE(p + 32);
    const diskStart = cd.readUInt16LE(p + 34); const ext = cd.readUInt32LE(p + 38); const lho = cd.readUInt32LE(p + 42);
    if (p + 46 + nl + xl + cl > cd.length) throw new ZipInspectError('ZIP_INVALID', 'The central directory is damaged.');
    const nameBytes = Buffer.from(cd.subarray(p + 46, p + 46 + nl));
    p += 46 + nl + xl + cl;
    let name: string;
    try { name = strictUtf8.decode(nameBytes); } catch { throw new ZipInspectError('ZIP_UNSAFE_ENTRY_NAME', 'An entry name is not valid UTF-8.'); }
    const bad = zipNameProblem(name);
    if (bad) throw new ZipInspectError('ZIP_UNSAFE_ENTRY_NAME', `Unsafe entry "${shown(name)}": ${bad}.`);
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ZipInspectError('ZIP_DUPLICATE_ENTRY', `Duplicate entry name "${shown(name)}" (names are compared without regard to case).`);
    seen.add(key);
    if (flags & 0x0041) throw new ZipInspectError('ZIP_UNSUPPORTED', `Entry "${shown(name)}" is encrypted, which is not supported.`);
    if (method !== 0 && method !== 8) throw new ZipInspectError('ZIP_UNSUPPORTED', `Entry "${shown(name)}" uses an unsupported compression method.`);
    if (csize === U32_MAX || usize === U32_MAX || lho === U32_MAX || diskStart !== 0) throw new ZipInspectError('ZIP_UNSUPPORTED', `Entry "${shown(name)}" needs ZIP64 or a multi-disk layout, which is not supported.`);
    if ((madeBy >> 8) === 3 && ((ext >>> 16) & 0o170000) === 0o120000) throw new ZipInspectError('ZIP_UNSAFE_ENTRY', `Entry "${shown(name)}" is a symbolic link.`);
    if (usize > limits.maxEntryBytes) throw new ZipInspectError('ZIP_LIMIT_EXCEEDED', `Entry "${shown(name)}" is larger than the verification limit.`);
    total += usize;
    if (total > limits.maxTotalBytes) throw new ZipInspectError('ZIP_LIMIT_EXCEEDED', 'The uncompressed size of the archive is larger than the verification limit.');
    if (method === 0 && csize !== usize) throw new ZipInspectError('ZIP_INVALID', `Entry "${shown(name)}" is stored but its sizes differ.`);
    if (method === 8 && usize > 0 && (csize === 0 || usize / csize > limits.maxRatio)) throw new ZipInspectError('ZIP_LIMIT_EXCEEDED', `Entry "${shown(name)}" has a compression ratio above the verification limit.`);
    if (lho + 30 > cdOffset) throw new ZipInspectError('ZIP_INVALID', `Entry "${shown(name)}" points outside the archive.`);
    list.push({ name, nameBytes, method, crc, csize, usize, lho, flags });
  }
  if (p !== cd.length) throw new ZipInspectError('ZIP_INVALID', 'The central directory has unexpected trailing data.');

  // ---- local headers: consistent with the central directory, data inside the archive, no overlap
  const located: Array<Central & { dataStart: number; dataEnd: number }> = [];
  for (const c of list) {
    throwIfAborted(signal);
    const lh = await readExact(fh, 30, c.lho);
    if (lh.readUInt32LE(0) !== SIG_LOCAL) throw new ZipInspectError('ZIP_INVALID', `Entry "${shown(c.name)}" has a damaged local header.`);
    if (lh.readUInt16LE(6) & 0x0001) throw new ZipInspectError('ZIP_UNSUPPORTED', `Entry "${shown(c.name)}" is encrypted, which is not supported.`);
    const nl = lh.readUInt16LE(26); const xl = lh.readUInt16LE(28);
    if (nl !== c.nameBytes.length || !(await readExact(fh, nl, c.lho + 30)).equals(c.nameBytes)) throw new ZipInspectError('ZIP_INVALID', `The local header of entry "${shown(c.name)}" does not match the central directory.`);
    const dataStart = c.lho + 30 + nl + xl;
    const dataEnd = dataStart + c.csize;
    if (dataEnd > cdOffset) throw new ZipInspectError('ZIP_INVALID', `The data of entry "${shown(c.name)}" extends past the end of the archive (truncated or damaged).`);
    located.push({ ...c, dataStart, dataEnd });
  }
  const byOffset = [...located].sort((a, b) => a.lho - b.lho);
  for (let i = 1; i < byOffset.length; i++) if (byOffset[i].lho < byOffset[i - 1].dataEnd) throw new ZipInspectError('ZIP_INVALID', 'Two entries overlap inside the archive.');

  // ---- entry data, in file order, streamed
  const entries: InspectedEntry[] = [];
  const problems: EntryProblem[] = [];
  const problem = (name: string, code: FailureCode, message: string) => { if (problems.length < 50) problems.push({ name, code, message }); };
  for (const c of byOffset) {
    throwIfAborted(signal);
    const keepMax = Math.max(0, limits.keep(c.name));
    const r = await streamEntry(fh, c, keepMax, signal);
    const entry: InspectedEntry = { name: c.name, method: c.method, compressedBytes: c.csize, uncompressedBytes: c.usize, declaredCrc32: c.crc, actualCrc32: r.crc, actualBytes: r.bytes, sha256: r.sha256, data: r.data, ok: false };
    if (r.error) problem(c.name, 'ZIP_ENTRY_CORRUPT', `Entry "${shown(c.name)}": ${r.error}`);
    else if (r.bytes !== c.usize) problem(c.name, 'ZIP_ENTRY_CORRUPT', `Entry "${shown(c.name)}" has ${r.bytes} bytes but the archive declares ${c.usize}.`);
    else if (r.crc !== c.crc) problem(c.name, 'ZIP_ENTRY_CORRUPT', `Entry "${shown(c.name)}" failed its CRC-32 check (the data was modified or damaged).`);
    else entry.ok = true;
    entries.push(entry);
  }
  return { entries, problems, totalUncompressedBytes: total, centralDirectoryBytes: cdSize };
}

async function streamEntry(fh: FileHandle, c: { name: string; method: number; csize: number; usize: number; dataStart: number; dataEnd: number }, keepMax: number, signal?: AbortSignal): Promise<{ crc: number | null; bytes: number; sha256: string | null; data: Buffer | null; error: string | null }> {
  const sha = createHash('sha256');
  let crc = 0; let bytes = 0;
  const keep: Buffer[] = [];
  let kept = 0; let overflow = false;
  if (c.csize === 0) {
    return { crc: c.method === 0 ? 0 : null, bytes: 0, sha256: c.method === 0 ? sha.digest('hex') : null, data: c.method === 0 && keepMax >= 0 ? Buffer.alloc(0) : null, error: c.method === 8 && c.usize > 0 ? 'has no data' : null };
  }
  const raw = readRange(fh, c.dataStart, c.dataEnd, { chunk: 256 * 1024, signal });
  const src = c.method === 8 ? Readable.from(raw, { objectMode: false }) : null;
  const out: AsyncIterable<Buffer> & { destroy: (e?: Error) => unknown } = c.method === 8 ? pipeline(src as Readable, createInflateRaw(), () => undefined) as any : { [Symbol.asyncIterator]: () => raw, destroy: () => raw.return(undefined) } as any;
  try {
    for await (const chunk of out) {
      throwIfAborted(signal);
      const b = chunk as Buffer;
      bytes += b.length;
      if (bytes > c.usize) { out.destroy(); return { crc: null, bytes, sha256: null, data: null, error: `contains more data than the ${c.usize} bytes the archive declares` }; }
      crc = crc32(b, crc);
      sha.update(b);
      if (keepMax > 0 && !overflow) { if (kept + b.length <= keepMax) { keep.push(Buffer.from(b)); kept += b.length; } else { overflow = true; keep.length = 0; } }
    }
  } catch (e: any) {
    out.destroy();
    if (e instanceof AbortedError || signal?.aborted) throw new AbortedError();
    return { crc: null, bytes, sha256: null, data: null, error: c.method === 8 ? 'the compressed data is damaged or truncated and cannot be decompressed' : 'the data could not be read completely' };
  }
  out.destroy();
  return { crc, bytes, sha256: sha.digest('hex'), data: keepMax > 0 && !overflow ? Buffer.concat(keep) : null, error: null };
}
