/**
 * PHASE 09A — where CSV archives live on disk (Node built-ins only).
 *
 * Layout under the archive root (no machine-specific path is hard-coded: CSV_ARCHIVE_DIR, else <BACKUP_DIR>/csv-archive, the same
 * BACKUP_DIR convention Phase 07 uses):
 *   <root>/YYYY/MM/CSVA-YYYYMMDD-XXXXXX.zip   finished archives (never overwritten, never modified after commit)
 *   <root>/.work/<code>/                       temporary files of a generation in progress (always removed)
 *   <root>/.work/.lock                         one generation at a time
 * A finished archive appears under its final name only by an atomic, no-overwrite commit of a fully written and fsynced file, so
 * a failed or interrupted run can never leave a half-written archive behind (leftovers live in .work and are swept when stale).
 * Archives are addressed ONLY by their code; the code pattern is strict, so a request can never name another path.
 */
import { createReadStream, promises as fs } from 'node:fs';
import type { ReadStream } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { readZipEntryFromFile } from './csv-archive.zip';
import { normalizeIntegrity } from '../../common/integrity/archive-integrity';
import type { IntegrityMeta } from '../../common/integrity/archive-integrity';

export const CODE_RE = /^CSVA-(\d{4})(\d{2})(\d{2})-([0-9A-F]{6})$/;
const LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const WORK_STALE_MS = 24 * 60 * 60 * 1000;

export class StorageError extends Error {
  readonly kind: 'LOCKED' | 'NOT_FOUND' | 'UNAVAILABLE' | 'EXISTS';
  constructor(kind: 'LOCKED' | 'NOT_FOUND' | 'UNAVAILABLE' | 'EXISTS', message: string) { super(message); this.kind = kind; }
}

export const isValidCode = (code: unknown): code is string => typeof code === 'string' && CODE_RE.test(code);

export function resolveRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.CSV_ARCHIVE_DIR?.trim() || join(env.BACKUP_DIR?.trim() || '/var/backups/bikubuy', 'csv-archive');
}

export interface ArchiveListItem { code: string; key: string; bytes: number; mtime: string; ctimeMs: number; manifest: any | null; readable: boolean; integrity: IntegrityMeta }

export class CsvArchiveStorage {
  readonly root: string;
  constructor(root: string) { this.root = root; }

  newCode(at: Date): string {
    const d = `${at.getUTCFullYear()}${String(at.getUTCMonth() + 1).padStart(2, '0')}${String(at.getUTCDate()).padStart(2, '0')}`;
    return `CSVA-${d}-${randomBytes(3).toString('hex').toUpperCase()}`;
  }
  /** The relative key of an archive, derived from its code alone (year and month are part of the code). */
  keyOf(code: string): string {
    const m = CODE_RE.exec(code);
    if (!m) throw new StorageError('NOT_FOUND', 'Archive not found');
    return `${m[1]}/${m[2]}/${code}.zip`;
  }
  pathOf(code: string): string { return join(this.root, this.keyOf(code)); }
  /** 09CA: the checksum record of an archive lives NEXT TO the ZIP (it cannot be inside it: that would be circular). */
  integrityPathOf(code: string): string { return join(this.root, this.keyOf(code).replace(/\.zip$/, '.integrity.json')); }
  workDir(code: string): string {
    if (!isValidCode(code)) throw new StorageError('NOT_FOUND', 'Archive not found');
    return join(this.root, '.work', code);
  }

  async ensureWritable(): Promise<void> {
    try {
      await fs.mkdir(join(this.root, '.work'), { recursive: true });
      const probe = join(this.root, '.work', `.probe-${randomBytes(4).toString('hex')}`);
      await fs.writeFile(probe, 'ok', { flag: 'wx' });
      await fs.unlink(probe);
    } catch (e: any) {
      throw new StorageError('UNAVAILABLE', `The archive storage location is not writable (${e?.code ?? 'error'})`);
    }
  }

  /** Free bytes on the archive volume, or null when the platform cannot tell. */
  async freeBytes(): Promise<number | null> {
    try {
      const s: any = await (fs as any).statfs(this.root);
      return Number(s.bavail) * Number(s.bsize);
    } catch { return null; }
  }

  async acquireLock(code: string, now: Date = new Date()): Promise<() => Promise<void>> {
    await fs.mkdir(join(this.root, '.work'), { recursive: true });
    const path = join(this.root, '.work', '.lock');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fh = await fs.open(path, 'wx', 0o600);
        await fh.writeFile(JSON.stringify({ code, pid: process.pid, startedAt: now.toISOString() }));
        await fh.close();
        return async () => { await fs.unlink(path).catch(() => undefined); };
      } catch (e: any) {
        if (e?.code !== 'EEXIST') throw new StorageError('UNAVAILABLE', `Could not take the archive lock (${e?.code ?? 'error'})`);
        const st = await fs.stat(path).catch(() => null);
        if (st && now.getTime() - st.mtimeMs > LOCK_STALE_MS) { await fs.unlink(path).catch(() => undefined); continue; } // abandoned by a crash
        throw new StorageError('LOCKED', 'Another CSV archive is being generated right now. Try again when it has finished.');
      }
    }
    throw new StorageError('LOCKED', 'Another CSV archive is being generated right now. Try again when it has finished.');
  }

  /** Removes work folders left by a crashed run (older than 24 h, never the one in progress). Returns how many were removed. */
  async sweepStaleWork(now: Date = new Date()): Promise<number> {
    const base = join(this.root, '.work');
    let removed = 0;
    for (const name of await fs.readdir(base).catch(() => [] as string[])) {
      if (!isValidCode(name)) continue;
      const st = await fs.stat(join(base, name)).catch(() => null);
      if (st && now.getTime() - st.mtimeMs > WORK_STALE_MS) { await fs.rm(join(base, name), { recursive: true, force: true }); removed++; }
    }
    return removed;
  }

  async exists(code: string): Promise<boolean> {
    return fs.stat(this.pathOf(code)).then((s) => s.isFile(), () => false);
  }

  /** Atomic, no-overwrite publication of a finished archive. */
  async commit(code: string, tmpPath: string): Promise<{ key: string; bytes: number }> {
    const key = this.keyOf(code);
    const final = join(this.root, key);
    await fs.mkdir(join(final, '..'), { recursive: true });
    const fh = await fs.open(tmpPath, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    try {
      await fs.link(tmpPath, final); // fails with EEXIST instead of replacing an existing archive
    } catch (e: any) {
      if (e?.code === 'EEXIST') throw new StorageError('EXISTS', 'An archive with this code already exists');
      // file systems without hard links: exclusive copy to the final name (still never overwrites)
      try { await fs.copyFile(tmpPath, final, 1 /* COPYFILE_EXCL */); } catch (e2: any) {
        if (e2?.code === 'EEXIST') throw new StorageError('EXISTS', 'An archive with this code already exists');
        throw new StorageError('UNAVAILABLE', `Could not store the archive (${e2?.code ?? 'error'})`);
      }
    }
    await fs.chmod(final, 0o440).catch(() => undefined);
    await fs.unlink(tmpPath).catch(() => undefined);
    const st = await fs.stat(final);
    return { key, bytes: st.size };
  }

  /** Exclusive, fsynced write of the checksum record. Never replaces an existing record. */
  async writeIntegrity(code: string, doc: unknown): Promise<void> {
    const path = this.integrityPathOf(code);
    const fh = await fs.open(path, 'wx', 0o440);
    try { await fh.writeFile(JSON.stringify(doc, null, 2) + '\n'); await fh.sync(); } finally { await fh.close(); }
  }

  /** Archive-level integrity. Anything missing, unreadable or malformed (all archives made before 09CA) is NOT_AVAILABLE + NOT_VERIFIED. */
  async readIntegrity(code: string): Promise<{ integrity: IntegrityMeta; manifestSha256: string | null; present: boolean }> {
    try {
      const doc = JSON.parse(await fs.readFile(this.integrityPathOf(code), 'utf8'));
      if (doc?.archiveCode !== code) throw new Error('code mismatch');
      return { integrity: normalizeIntegrity(doc.integrity), manifestSha256: typeof doc.manifestSha256 === 'string' ? doc.manifestSha256 : null, present: true };
    } catch { return { integrity: normalizeIntegrity(null), manifestSha256: null, present: false }; }
  }

  async cleanup(code: string): Promise<void> {
    await fs.rm(this.workDir(code), { recursive: true, force: true }).catch(() => undefined);
  }

  async readManifest(code: string): Promise<any> {
    const buf = await readZipEntryFromFile(this.pathOf(code), 'manifest.json');
    return JSON.parse(buf.toString('utf8'));
  }

  /** Newest first. Directory names are checked against strict patterns, so nothing outside the archive layout is ever listed. */
  async list(page: number, limit: number): Promise<{ items: ArchiveListItem[]; total: number }> {
    const codes: string[] = [];
    const years = (await fs.readdir(this.root).catch(() => [] as string[])).filter((n) => /^\d{4}$/.test(n)).sort().reverse();
    for (const y of years) {
      const months = (await fs.readdir(join(this.root, y)).catch(() => [] as string[])).filter((n) => /^\d{2}$/.test(n)).sort().reverse();
      for (const m of months) {
        const files = (await fs.readdir(join(this.root, y, m)).catch(() => [] as string[])).filter((n) => n.endsWith('.zip') && isValidCode(n.slice(0, -4))).sort().reverse();
        for (const f of files) codes.push(f.slice(0, -4));
      }
    }
    const take = Math.min(Math.max(limit, 1), 100);
    const slice = codes.slice((Math.max(page, 1) - 1) * take, Math.max(page, 1) * take);
    const items: ArchiveListItem[] = [];
    for (const code of slice) {
      const st = await fs.stat(this.pathOf(code)).catch(() => null);
      if (!st) continue;
      let manifest: any = null;
      try { manifest = await this.readManifest(code); } catch { manifest = null; }
      const { integrity } = await this.readIntegrity(code);
      items.push({ code, key: this.keyOf(code), bytes: st.size, mtime: st.mtime.toISOString(), ctimeMs: st.ctimeMs, manifest, readable: manifest !== null, integrity });
    }
    return { items, total: codes.length };
  }

  async openDownload(code: string): Promise<{ stream: ReadStream; bytes: number; fileName: string }> {
    const path = this.pathOf(code);
    const st = await fs.stat(path).catch(() => null);
    if (!st || !st.isFile()) throw new StorageError('NOT_FOUND', 'Archive not found');
    return { stream: createReadStream(path), bytes: st.size, fileName: `${code}.zip` };
  }
}
