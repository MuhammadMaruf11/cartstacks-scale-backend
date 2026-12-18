/**
 * PHASE 09CB — read-only file access for verification (Node built-ins only).
 *
 * Verification must never modify an archive and must never be tricked into reading something else: files are opened read-only with
 * O_NOFOLLOW (a symlink is refused), must be regular files, and are hashed in 1 MiB chunks (constant memory) with an AbortSignal so a
 * timeout or shutdown stops the read immediately. Errors map to the 09CA IntegrityError kinds and never carry a path.
 */
import { constants, promises as fs } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { IntegrityError, mapFsError } from './archive-integrity';

export interface OpenedFile { fh: FileHandle; size: number; mtimeMs: number; ctimeMs: number; ino: number }

/** Opens a regular file read-only without following symlinks. Throws IntegrityError (MISSING / UNREADABLE / NOT_A_FILE / READ_FAILED). */
export async function openRegularFile(path: string): Promise<OpenedFile> {
  let fh: FileHandle;
  try { fh = await fs.open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (e: any) {
    if (e?.code === 'ELOOP') throw new IntegrityError('NOT_A_FILE', 'The path is a symbolic link, not a regular file.');
    throw mapFsError(e);
  }
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new IntegrityError('NOT_A_FILE', 'The path is not a regular file.');
    return { fh, size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, ino: st.ino };
  } catch (e) { await fh.close().catch(() => undefined); throw e instanceof IntegrityError ? e : mapFsError(e as NodeJS.ErrnoException); }
}

export class AbortedError extends Error { constructor() { super('aborted'); this.name = 'AbortedError'; } }
export const throwIfAborted = (signal?: AbortSignal): void => { if (signal?.aborted) throw new AbortedError(); };

/**
 * Reads a byte range of an open handle in chunks (async generator; no stream is attached to the handle, so aborting or failing a read
 * can never close the handle that later steps still use). `end` is exclusive; Infinity reads to end of file. A short read inside a
 * finite range means the file is shorter than expected (truncated) and is reported as a read failure.
 */
export async function* readRange(fh: FileHandle, start: number, end: number, o: { chunk?: number; signal?: AbortSignal } = {}): AsyncGenerator<Buffer, void, undefined> {
  const chunk = o.chunk ?? 1024 * 1024;
  let pos = start;
  while (pos < end) {
    throwIfAborted(o.signal);
    const want = Number.isFinite(end) ? Math.min(chunk, end - pos) : chunk;
    const buf = Buffer.allocUnsafe(want);
    let got = 0;
    try { got = (await fh.read(buf, 0, want, pos)).bytesRead; } catch (e) { throw mapFsError(e as NodeJS.ErrnoException); }
    if (got === 0) { if (Number.isFinite(end)) throw new IntegrityError('READ_FAILED', 'The file ends before the expected data (it may be truncated).'); return; }
    pos += got;
    yield got === want ? buf : buf.subarray(0, got);
  }
}

/** SHA-256 of a whole open file, streamed in 1 MiB chunks. Rejects with AbortedError on abort, IntegrityError on a read error; never returns a partial hash. */
export async function sha256Handle(fh: FileHandle, o: { signal?: AbortSignal; highWaterMark?: number } = {}): Promise<{ sha256: string; bytes: number }> {
  const h = createHash('sha256');
  let bytes = 0;
  for await (const b of readRange(fh, 0, Infinity, { chunk: o.highWaterMark, signal: o.signal })) { bytes += b.length; h.update(b); }
  throwIfAborted(o.signal);
  return { sha256: h.digest('hex'), bytes };
}

/** True when the path still is the same regular file with the same size, mtime and inode as when it was opened. */
export async function stillSameFile(path: string, before: { size: number; mtimeMs: number; ino: number; ctimeMs?: number }): Promise<boolean> {
  const st = await fs.lstat(path).catch(() => null);
  return !!st && st.isFile() && st.size === before.size && st.mtimeMs === before.mtimeMs && st.ino === before.ino && (before.ctimeMs === undefined || st.ctimeMs === before.ctimeMs);
}

/** Reads a small regular file (an integrity record, a manifest sidecar) with a hard size cap and no symlink following. */
export async function readSmallFile(path: string, maxBytes: number): Promise<Buffer> {
  const f = await openRegularFile(path);
  try {
    if (f.size > maxBytes) throw new IntegrityError('INVALID', 'The file is larger than expected.');
    const buf = Buffer.alloc(f.size);
    let off = 0;
    while (off < buf.length) { const { bytesRead } = await f.fh.read(buf, off, buf.length - off, off); if (bytesRead === 0) break; off += bytesRead; }
    return buf.subarray(0, off);
  } finally { await f.fh.close().catch(() => undefined); }
}
