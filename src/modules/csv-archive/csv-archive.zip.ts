/**
 * PHASE 09A — streaming ZIP writer / partial reader for CSV archives (Node built-ins only, no dependency).
 *
 * The Phase 07 writer (offload.zip.ts) builds a package entirely in memory, which is right for <=500 orders but not for an archive
 * of tens of thousands. This writer streams each file from disk through raw deflate into the output file, so memory stays flat
 * whatever the archive size. Entries use a data descriptor (flag bit 3) because size and CRC are only known after streaming.
 * Scope matches Phase 07: single disk, deflate or stored, UTF-8 names, NO zip64 (an archive over 4 GiB is refused with a clear
 * message), NO encryption. `unzip -t` and the strict Phase 07 reader (`readZip`) both accept the result.
 */
import { createReadStream, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createDeflateRaw, deflateRawSync, inflateRawSync } from 'node:zlib';
import { crc32, isSafeZipName, ZipError } from '../order-offloading/offload.zip';

export { ZipError };
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_DESCRIPTOR = 0x08074b50;
const U32_MAX = 0xffffffff;
const FLAGS = 0x0808; // bit 3 = data descriptor, bit 11 = UTF-8 names

function dosDateTime(d: Date): { time: number; date: number } {
  const y = Math.min(2107, Math.max(1980, d.getUTCFullYear()));
  return { time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2), date: ((y - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate() };
}

interface CentralRecord { name: Buffer; crc: number; csize: number; usize: number; offset: number; method: number }

export class ZipFileWriter {
  private fh: FileHandle | null = null;
  private offset = 0;
  private readonly central: CentralRecord[] = [];
  private readonly names = new Set<string>();
  private readonly when: Date;
  private readonly path: string;
  constructor(path: string, when: Date) { this.path = path; this.when = when; }

  async open(): Promise<void> { this.fh = await fs.open(this.path, 'wx', 0o600); }

  private async write(b: Buffer): Promise<void> {
    if (!this.fh) throw new ZipError('archive file is not open');
    let done = 0;
    while (done < b.length) { const { bytesWritten } = await this.fh.write(b, done, b.length - done, this.offset + done); done += bytesWritten; }
    this.offset += b.length;
    if (this.offset >= U32_MAX - 1024 * 1024) throw new ZipError('the archive exceeds the supported size of 4 GiB; choose a smaller selection');
  }

  private header(name: Buffer): Buffer {
    const { time, date } = dosDateTime(this.when);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(SIG_LOCAL, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(FLAGS, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12); lh.writeUInt16LE(name.length, 26);
    return Buffer.concat([lh, name]);
  }

  private checkName(name: string): Buffer {
    if (!isSafeZipName(name)) throw new ZipError(`unsafe entry name "${name}"`);
    if (this.names.has(name)) throw new ZipError(`duplicate entry name "${name}"`);
    this.names.add(name);
    return Buffer.from(name, 'utf8');
  }

  async finishEntry(name: Buffer, offset: number, crc: number, csize: number, usize: number): Promise<void> {
    if (csize >= U32_MAX || usize >= U32_MAX) throw new ZipError('a file in the archive exceeds 4 GiB; choose a smaller selection');
    const dd = Buffer.alloc(16);
    dd.writeUInt32LE(SIG_DESCRIPTOR, 0); dd.writeUInt32LE(crc, 4); dd.writeUInt32LE(csize, 8); dd.writeUInt32LE(usize, 12);
    await this.write(dd);
    this.central.push({ name, crc, csize, usize, offset, method: 8 });
  }

  /** Streams a file from disk into the archive; memory use is one read buffer plus the deflate window. */
  async addFile(name: string, sourcePath: string): Promise<{ bytes: number }> {
    const nameBuf = this.checkName(name);
    const offset = this.offset;
    await this.write(this.header(nameBuf));
    let crc = 0; let usize = 0; let csize = 0;
    const deflate = createDeflateRaw({ level: 6 });
    const pending: Buffer[] = [];
    deflate.on('data', (c: Buffer) => pending.push(c));
    const flush = async () => { while (pending.length) { const c = pending.shift()!; csize += c.length; await this.write(c); } };
    const failed = new Promise<never>((_, rej) => deflate.once('error', rej));
    const run = (async () => {
      for await (const chunk of createReadStream(sourcePath, { highWaterMark: 256 * 1024 })) {
        const b = chunk as Buffer;
        crc = crc32(b, crc); usize += b.length;
        if (!deflate.write(b)) await new Promise<void>((r) => deflate.once('drain', () => r()));
        await flush();
      }
      const ended = new Promise<void>((r) => deflate.once('end', () => r()));
      deflate.end();
      await ended; // 'end' fires only after the last compressed byte was emitted
      await flush();
    })();
    await Promise.race([run, failed]);
    await this.finishEntry(nameBuf, offset, crc, csize, usize);
    return { bytes: usize };
  }

  async addBuffer(name: string, data: Buffer | string): Promise<{ bytes: number }> {
    const raw = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    const nameBuf = this.checkName(name);
    const offset = this.offset;
    await this.write(this.header(nameBuf));
    const body = deflateRawSync(raw, { level: 6 });
    await this.write(body);
    await this.finishEntry(nameBuf, offset, crc32(raw), body.length, raw.length);
    return { bytes: raw.length };
  }

  /** Writes the central directory, fsyncs and closes. Returns the archive size. */
  async finish(): Promise<{ bytes: number; entries: number }> {
    const cdStart = this.offset;
    const parts: Buffer[] = [];
    const { time, date } = dosDateTime(this.when);
    for (const r of this.central) {
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(SIG_CENTRAL, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(FLAGS, 8); ch.writeUInt16LE(r.method, 10);
      ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14); ch.writeUInt32LE(r.crc, 16); ch.writeUInt32LE(r.csize, 20); ch.writeUInt32LE(r.usize, 24);
      ch.writeUInt16LE(r.name.length, 28); ch.writeUInt32LE(r.offset, 42);
      parts.push(ch, r.name);
    }
    const cd = Buffer.concat(parts);
    await this.write(cd);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(SIG_EOCD, 0); eocd.writeUInt16LE(this.central.length, 8); eocd.writeUInt16LE(this.central.length, 10);
    eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(cdStart, 16);
    await this.write(eocd);
    await this.fh!.sync();
    await this.fh!.close();
    this.fh = null;
    return { bytes: this.offset, entries: this.central.length };
  }

  async abort(): Promise<void> { if (this.fh) { await this.fh.close().catch(() => undefined); this.fh = null; } }
}

/**
 * Reads ONE entry of a ZIP on disk without loading the whole file: only the end record, the central directory and that entry's
 * bytes are read. Used to list archives (their manifest) cheaply. Verifies the entry's CRC-32 and size.
 */
export async function readZipEntryFromFile(path: string, entryName: string, maxBytes = 4 * 1024 * 1024): Promise<Buffer> {
  const fh = await fs.open(path, 'r');
  try {
    const size = (await fh.stat()).size;
    if (size < 22) throw new ZipError('file is too small to be a ZIP archive');
    const tailLen = Math.min(size, 22 + 0xffff);
    const tail = Buffer.alloc(tailLen);
    await fh.read(tail, 0, tailLen, size - tailLen);
    let e = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === SIG_EOCD) { e = i; break; }
    if (e < 0) throw new ZipError('ZIP end-of-central-directory record not found');
    const count = tail.readUInt16LE(e + 10); const cdSize = tail.readUInt32LE(e + 12); const cdOffset = tail.readUInt32LE(e + 16);
    if (cdOffset + cdSize > size || cdSize > 8 * 1024 * 1024) throw new ZipError('central directory is out of range');
    const cd = Buffer.alloc(cdSize);
    await fh.read(cd, 0, cdSize, cdOffset);
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > cd.length || cd.readUInt32LE(p) !== SIG_CENTRAL) throw new ZipError('corrupt central directory');
      const method = cd.readUInt16LE(p + 10); const crc = cd.readUInt32LE(p + 16); const csize = cd.readUInt32LE(p + 20); const usize = cd.readUInt32LE(p + 24);
      const nl = cd.readUInt16LE(p + 28); const xl = cd.readUInt16LE(p + 30); const cl = cd.readUInt16LE(p + 32); const lho = cd.readUInt32LE(p + 42);
      const name = cd.subarray(p + 46, p + 46 + nl).toString('utf8');
      p += 46 + nl + xl + cl;
      if (name !== entryName) continue;
      if (usize > maxBytes) throw new ZipError(`entry "${name}" is larger than ${maxBytes} bytes`);
      const lh = Buffer.alloc(30);
      await fh.read(lh, 0, 30, lho);
      if (lh.readUInt32LE(0) !== SIG_LOCAL) throw new ZipError('bad local header');
      const dataStart = lho + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
      if (dataStart + csize > cdOffset) throw new ZipError('entry data is out of range');
      const body = Buffer.alloc(csize);
      await fh.read(body, 0, csize, dataStart);
      const data = method === 0 ? body : inflateRawSync(body, { maxOutputLength: maxBytes });
      if (data.length !== usize || crc32(data) !== crc) throw new ZipError(`entry "${name}" failed its size / CRC-32 check`);
      return data;
    }
    throw new ZipError(`entry "${entryName}" not found`);
  } finally {
    await fh.close();
  }
}
