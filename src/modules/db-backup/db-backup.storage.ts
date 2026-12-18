/**
 * PHASE 09B — where database backups live on disk (Node built-ins only).
 *
 * Layout under the root (DB_BACKUP_DIR, else <BACKUP_DIR>/db-backup; never inside the legacy flat BACKUP_DIR files, so the
 * legacy daily/weekly retention can never see or delete these):
 *
 *   <root>/YYYY/MM/<id>/database.dump     finished backup (never overwritten, never modified after commit)
 *   <root>/YYYY/MM/<id>/manifest.json     metadata sidecar of that backup (no credentials)
 *   <root>/.jobs/<id>.json                job record: the source of truth for the lifecycle (QUEUED/RUNNING/COMPLETED/FAILED)
 *   <root>/.work/<id>/database.dump.partial   pg_dump output while it runs (removed on success and failure)
 *   <root>/.work/.lock                    one backup at a time (heartbeat-refreshed; stale after a crash)
 *   <root>/.incomplete/<id>/              an unfinalised file found after a crash; kept for an operator, never offered for download
 *
 * A backup appears under its final name only through an exclusive, no-overwrite commit of a fully written and fsynced file.
 * Backups are addressed ONLY by id; the id pattern is strict and every path is derived from it, so a request cannot name a path.
 */
import { createReadStream, promises as fs } from 'node:fs';
import type { ReadStream } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { BACKUP_ID_RE, DUMP_FILE_NAME, MANIFEST_FILE_NAME, canTransition, downloadFileName, isStale, isValidBackupId } from './db-backup.util';
import type { JobRecord } from './db-backup.util';
import { isChecksummed, normalizeIntegrity, notAvailable, sha256File } from '../../common/integrity/archive-integrity';
import { createHash } from 'node:crypto';
import { parseRoleSnapshot } from '../../common/restore-env/role-fidelity';
import type { RoleSnapshot } from '../../common/restore-env/role-fidelity';

export type StorageErrorKind = 'LOCKED' | 'NOT_FOUND' | 'UNAVAILABLE' | 'EXISTS' | 'BAD_TRANSITION' | 'UNREADABLE';
export class StorageError extends Error {
  readonly kind: StorageErrorKind;
  constructor(kind: StorageErrorKind, message: string) { super(message); this.kind = kind; this.name = 'StorageError'; }
}

const PARTIAL_NAME = `${DUMP_FILE_NAME}.partial`;
const WORK_STALE_MS = 24 * 60 * 60 * 1000;

export class DbBackupStorage {
  readonly root: string;
  constructor(root: string) { this.root = root; }

  // ---------------------------------------------------------------------------------- paths (always derived from a validated id)
  private id(id: string): string {
    if (!isValidBackupId(id)) throw new StorageError('NOT_FOUND', 'Backup not found');
    return id;
  }
  private parts(id: string): { y: string; m: string } {
    const mt = BACKUP_ID_RE.exec(this.id(id))!;
    return { y: mt[1], m: mt[2] };
  }
  /** Relative key of the folder that holds a finished backup. */
  keyOf(id: string): string { const { y, m } = this.parts(id); return `${y}/${m}/${id}`; }
  dirOf(id: string): string { return join(this.root, this.keyOf(id)); }
  dumpPathOf(id: string): string { return join(this.dirOf(id), DUMP_FILE_NAME); }
  manifestPathOf(id: string): string { return join(this.dirOf(id), MANIFEST_FILE_NAME); }
  jobPathOf(id: string): string { return join(this.root, '.jobs', `${this.id(id)}.json`); }
  workDirOf(id: string): string { return join(this.root, '.work', this.id(id)); }
  partialPathOf(id: string): string { return join(this.workDirOf(id), PARTIAL_NAME); }
  private lockPath(): string { return join(this.root, '.work', '.lock'); }

  // ---------------------------------------------------------------------------------- readiness
  async ensureWritable(): Promise<void> {
    try {
      await fs.mkdir(join(this.root, '.work'), { recursive: true, mode: 0o750 });
      await fs.mkdir(join(this.root, '.jobs'), { recursive: true, mode: 0o750 });
      const probe = join(this.root, '.work', `.probe-${randomBytes(4).toString('hex')}`);
      await fs.writeFile(probe, 'ok', { flag: 'wx' });
      await fs.unlink(probe);
    } catch (e: any) {
      throw new StorageError('UNAVAILABLE', `The database backup storage location is not writable (${e?.code ?? 'error'}).`);
    }
  }

  /** Free bytes on the backup volume, or null when the platform cannot tell. */
  async freeBytes(): Promise<number | null> {
    try {
      const s: any = await (fs as any).statfs(this.root);
      return Number(s.bavail) * Number(s.bsize);
    } catch { return null; }
  }

  /** Linux heuristic: a Docker volume / bind mount is its own device; the same device as "/" usually means the container's ephemeral layer. */
  async looksEphemeral(): Promise<boolean | null> {
    if (process.platform !== 'linux') return null;
    try {
      const [d, r] = await Promise.all([fs.stat(this.root), fs.stat('/')]);
      return d.dev === r.dev;
    } catch { return null; }
  }

  // ---------------------------------------------------------------------------------- lock (one backup at a time)
  async acquireLock(id: string, staleAfterMs: number, now: Date = new Date()): Promise<{ release: () => Promise<void>; touch: () => Promise<void> }> {
    await fs.mkdir(join(this.root, '.work'), { recursive: true, mode: 0o750 });
    const path = this.lockPath();
    const locked = () => new StorageError('LOCKED', 'A database backup is already queued or running. Wait for it to finish, then try again.');
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fh = await fs.open(path, 'wx', 0o600);
        try { await fh.writeFile(JSON.stringify({ id: this.id(id), startedAt: now.toISOString() })); } finally { await fh.close(); }
        let held = true;
        const stillOwned = async () => {
          try { const owner = JSON.parse(await fs.readFile(path, 'utf8')); return owner?.id === this.id(id); }
          catch { return false; }
        };
        return {
          // A delayed former owner must never refresh or remove a successor's lock after stale takeover.
          touch: async () => { if (held && await stillOwned()) { const t = new Date(); await fs.utimes(path, t, t).catch(() => undefined); } },
          release: async () => { if (!held) return; held = false; if (await stillOwned()) await fs.unlink(path).catch(() => undefined); },
        };
      } catch (e: any) {
        if (e?.code !== 'EEXIST') throw new StorageError('UNAVAILABLE', `Could not take the backup lock (${e?.code ?? 'error'}).`);
        const st = await fs.stat(path).catch(() => null);
        if (!st) continue; // vanished between open and stat: retry
        if (now.getTime() - st.mtimeMs > staleAfterMs) {
          // abandoned by a crashed process: move it aside atomically (only one racer can succeed), then retry the exclusive create
          const aside = `${path}.stale-${randomBytes(4).toString('hex')}`;
          if (await fs.rename(path, aside).then(() => true, () => false)) await fs.unlink(aside).catch(() => undefined);
          continue;
        }
        throw locked();
      }
    }
    throw locked();
  }

  async lockInfo(now: Date, staleAfterMs: number): Promise<{ held: boolean; stale: boolean }> {
    const st = await fs.stat(this.lockPath()).catch(() => null);
    if (!st) return { held: false, stale: false };
    return { held: true, stale: now.getTime() - st.mtimeMs > staleAfterMs };
  }

  // ---------------------------------------------------------------------------------- job records
  /** Creates the record exclusively: an existing id is never overwritten. */
  async createJob(rec: JobRecord): Promise<void> {
    const path = this.jobPathOf(rec.id);
    try {
      await fs.mkdir(join(this.root, '.jobs'), { recursive: true, mode: 0o750 });
      const fh = await fs.open(path, 'wx', 0o640);
      try { await fh.writeFile(JSON.stringify(rec, null, 2)); await fh.sync(); } finally { await fh.close(); }
    } catch (e: any) {
      if (e?.code === 'EEXIST') throw new StorageError('EXISTS', 'A backup with this id already exists');
      throw new StorageError('UNAVAILABLE', `Could not record the backup job (${e?.code ?? 'error'}).`);
    }
  }

  async readJob(id: string): Promise<JobRecord> {
    const path = this.jobPathOf(id);
    let text: string;
    try { text = await fs.readFile(path, 'utf8'); } catch (e: any) {
      if (e?.code === 'ENOENT') throw new StorageError('NOT_FOUND', 'Backup not found');
      throw new StorageError('UNREADABLE', 'The backup record could not be read.');
    }
    try {
      const rec = JSON.parse(text) as JobRecord;
      if (!rec || rec.id !== id || !['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED'].includes(rec.status)) throw new Error('shape');
      if (!['DAILY', 'WEEKLY', 'MANUAL'].includes(rec.scheduleType)) rec.scheduleType = 'MANUAL';
      rec.remoteBackup ??= null;
      rec.retention ??= null;
      // 09CA: records made before checksums existed ({checksum:false, verified:false}) read as NOT_AVAILABLE + NOT_VERIFIED, never as valid
      rec.integrity = normalizeIntegrity(rec.integrity, 'This backup was created before checksums were introduced (Phase 09CA).');
      return rec;
    } catch { throw new StorageError('UNREADABLE', 'The backup record could not be read.'); }
  }

  /** Reads password-free role evidence from the immutable backup manifest; legacy backups return null, never guessed evidence. */
  async readRoleSnapshot(id: string): Promise<RoleSnapshot | null> {
    const p = this.manifestPathOf(id);
    try {
      const st = await fs.lstat(p);
      if (!st.isFile() || st.isSymbolicLink() || st.size > 4 * 1024 * 1024) throw new Error('manifest');
      const m = JSON.parse(await fs.readFile(p, 'utf8'));
      if (!m || m.id !== id || m.status !== 'COMPLETED') throw new Error('manifest');
      const snapshot = parseRoleSnapshot(m.roleSnapshot);
      if (!snapshot || typeof m.roleSnapshotSha256 !== 'string') return null;
      if (snapshot.version === 2 && snapshot.database !== m.database) return null;
      const digest = createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
      return digest === m.roleSnapshotSha256 ? snapshot : null;
    } catch (e: any) {
      if (e?.code === 'ENOENT') return null;
      if (e instanceof StorageError) throw e;
      return null;
    }
  }

  /** Atomic replace of the (mutable) job record. Enforces the lifecycle: a terminal state can never be left. */
  async updateJob(id: string, patch: Partial<JobRecord>): Promise<JobRecord> {
    const cur = await this.readJob(id);
    if (patch.status && patch.status !== cur.status && !canTransition(cur.status, patch.status)) {
      throw new StorageError('BAD_TRANSITION', `A ${cur.status} backup cannot become ${patch.status}.`);
    }
    if (cur.status === 'COMPLETED' || cur.status === 'FAILED') {
      if (!patch.status || patch.status === cur.status) throw new StorageError('BAD_TRANSITION', `A ${cur.status} backup record is final.`);
    }
    const next: JobRecord = { ...cur, ...patch, id: cur.id };
    // a record may only claim "complete" together with COMPLETED
    next.complete = next.status === 'COMPLETED' && next.complete === true;
    // 09CA: a checksum can only belong to a backup that completed; a failed / unfinished one is never "checksummed"
    next.integrity = normalizeIntegrity(next.integrity);
    if (next.status !== 'COMPLETED' && isChecksummed(next.integrity)) next.integrity = notAvailable(next.status === 'FAILED' ? 'The backup failed; no checksum exists for it.' : 'No checksum yet: the backup has not finished.');
    if (next.status === 'COMPLETED' && isChecksummed(next.integrity) && next.integrity.checksum.bytes !== next.sizeBytes) throw new StorageError('UNREADABLE', 'The checksummed size does not match the stored backup size.');
    const path = this.jobPathOf(id);
    const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      const fh = await fs.open(tmp, 'wx', 0o640);
      try { await fh.writeFile(JSON.stringify(next, null, 2)); await fh.sync(); } finally { await fh.close(); }
      await fs.rename(tmp, path);
    } catch (e: any) {
      await fs.unlink(tmp).catch(() => undefined);
      throw new StorageError('UNAVAILABLE', `Could not update the backup record (${e?.code ?? 'error'}).`);
    }
    return next;
  }

  async heartbeat(id: string, now: Date): Promise<void> {
    const cur = await this.readJob(id);
    if (cur.status !== 'QUEUED' && cur.status !== 'RUNNING') return;
    const path = this.jobPathOf(id);
    const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
    await fs.writeFile(tmp, JSON.stringify({ ...cur, heartbeatAt: now.toISOString() }, null, 2), { mode: 0o640, flag: 'wx' });
    await fs.rename(tmp, path).catch(async () => { await fs.unlink(tmp).catch(() => undefined); });
  }

  /** Retention removes only the exact id-derived artifact directory; the job record remains as history. */
  async deleteLocalArtifacts(id: string): Promise<void> {
    const rec = await this.readJob(id);
    if (rec.status !== 'COMPLETED' || rec.complete !== true) throw new StorageError('BAD_TRANSITION', 'Only a completed backup can be removed by retention.');
    const target = this.dirOf(id);
    const st = await fs.lstat(target).catch((e: any) => e?.code === 'ENOENT' ? null : Promise.reject(e));
    if (!st) return;
    if (!st.isDirectory() || st.isSymbolicLink()) throw new StorageError('UNREADABLE', 'The backup artifact path is not a regular directory.');
    await fs.rm(target, { recursive: true, force: false });
  }

  async markRetention(id: string, patch: { localDeletedAt?: string; remoteDeletedAt?: string }): Promise<JobRecord> {
    const current = await this.readJob(id);
    if (current.status !== 'COMPLETED' || current.complete !== true) throw new StorageError('BAD_TRANSITION', 'Only a completed backup can have retention metadata.');
    const retention = {
      localDeletedAt: patch.localDeletedAt ?? current.retention?.localDeletedAt ?? null,
      remoteDeletedAt: patch.remoteDeletedAt ?? current.retention?.remoteDeletedAt ?? null,
    };
    const next = { ...current, retention };
    const path = this.jobPathOf(id); const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
    try { const fh = await fs.open(tmp, 'wx', 0o640); try { await fh.writeFile(JSON.stringify(next, null, 2)); await fh.sync(); } finally { await fh.close(); } await fs.rename(tmp, path); }
    catch (e: any) { await fs.unlink(tmp).catch(() => undefined); throw new StorageError('UNAVAILABLE', `Could not update backup retention history (${e?.code ?? 'error'}).`); }
    return next;
  }

  /** Newest first. Only strictly named files are read, so nothing outside the layout is ever listed. */
  async listJobs(page: number, limit: number): Promise<{ items: JobRecord[]; total: number; unreadable: number }> {
    const names = (await fs.readdir(join(this.root, '.jobs')).catch(() => [] as string[])).filter((n) => n.endsWith('.json') && isValidBackupId(n.slice(0, -5)));
    const all: JobRecord[] = [];
    let unreadable = 0;
    for (const n of names) {
      try { all.push(await this.readJob(n.slice(0, -5))); } catch { unreadable++; }
    }
    all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1));
    const take = Math.min(Math.max(Math.floor(limit) || 10, 1), 100);
    const p = Math.max(Math.floor(page) || 1, 1);
    return { items: all.slice((p - 1) * take, p * take), total: all.length, unreadable };
  }

  /** Size of the in-progress file (honest progress), or null. */
  async partialBytes(id: string): Promise<number | null> {
    const st = await fs.stat(this.partialPathOf(id)).catch(() => null);
    return st && st.isFile() ? st.size : null;
  }

  // ---------------------------------------------------------------------------------- finalisation
  /**
   * Publishes a finished dump: fsync, create the (new) backup folder, hard-link the dump to its final name (EEXIST instead of
   * replacing anything), write the manifest exclusively, then drop the temporary name. On any failure before the end the folder
   * created here is removed again, so no half-finalised backup is ever left under a final name.
   */
  async commit(id: string, tmpPath: string, manifest: unknown, expect?: { bytes: number; sha256: string }): Promise<{ key: string; bytes: number }> {
    const dir = this.dirOf(id);
    const final = this.dumpPathOf(id);
    const fh = await fs.open(tmpPath, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    const tmpIno = (await fs.stat(tmpPath)).ino;
    await fs.mkdir(join(dir, '..'), { recursive: true, mode: 0o750 });
    try { await fs.mkdir(dir, { mode: 0o750 }); } catch (e: any) {
      if (e?.code === 'EEXIST') throw new StorageError('EXISTS', 'A backup with this id already exists');
      throw new StorageError('UNAVAILABLE', `Could not create the backup folder (${e?.code ?? 'error'}).`);
    }
    try {
      try { await fs.link(tmpPath, final); } catch (e: any) {
        if (e?.code === 'EEXIST') throw new StorageError('EXISTS', 'A backup with this id already exists');
        // file systems without hard links: exclusive copy (still never overwrites)
        try { await fs.copyFile(tmpPath, final, 1 /* COPYFILE_EXCL */); } catch (e2: any) {
          if (e2?.code === 'EEXIST') throw new StorageError('EXISTS', 'A backup with this id already exists');
          throw e2;
        }
      }
      // 09CA: the checksum was taken from the temporary file; make sure the FINAL file carries exactly those bytes.
      if (expect) {
        const fin = await fs.stat(final);
        if (fin.size !== expect.bytes) throw new StorageError('UNREADABLE', 'The stored backup does not have the size that was checksummed.');
        if (fin.ino !== tmpIno) { // an exclusive copy was made instead of a hard link: hash the copy itself
          const h = await sha256File(final);
          if (h.sha256 !== expect.sha256 || h.bytes !== expect.bytes) throw new StorageError('UNREADABLE', 'The stored copy of the backup differs from the checksummed file.');
        }
      }
      const mh = await fs.open(this.manifestPathOf(id), 'wx', 0o640);
      try { await mh.writeFile(JSON.stringify(manifest, null, 2)); await mh.sync(); } finally { await mh.close(); }
      await fs.chmod(final, 0o440).catch(() => undefined);
      await fs.chmod(this.manifestPathOf(id), 0o440).catch(() => undefined);
      const dh = await fs.open(dir, 'r').catch(() => null);
      if (dh) { try { await dh.sync(); } catch { /* not supported everywhere */ } finally { await dh.close(); } }
    } catch (e) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined); // only the folder created above
      if (e instanceof StorageError) throw e;
      throw new StorageError('UNAVAILABLE', `Could not store the backup (${(e as any)?.code ?? 'error'}).`);
    }
    await fs.unlink(tmpPath).catch(() => undefined);
    const st = await fs.stat(final);
    return { key: this.keyOf(id), bytes: st.size };
  }

  async cleanup(id: string): Promise<void> {
    await fs.rm(this.workDirOf(id), { recursive: true, force: true }).catch(() => undefined);
  }

  /** Removes work folders left by crashed runs (older than 24 h). Never touches finished backups. */
  async sweepStaleWork(now: Date = new Date()): Promise<number> {
    const base = join(this.root, '.work');
    let removed = 0;
    for (const name of await fs.readdir(base).catch(() => [] as string[])) {
      if (!isValidBackupId(name)) continue;
      const st = await fs.stat(join(base, name)).catch(() => null);
      if (st && now.getTime() - st.mtimeMs > WORK_STALE_MS) { await fs.rm(join(base, name), { recursive: true, force: true }); removed++; }
    }
    return removed;
  }

  // ---------------------------------------------------------------------------------- crash recovery
  /**
   * Resolves jobs left QUEUED/RUNNING by a process that died (heartbeat older than the lease). A backup is promoted to COMPLETED
   * only when its sidecar manifest (written after the dump was committed) is intact and matches the file on disk; anything else
   * becomes FAILED and an unfinalised folder is moved to .incomplete so it can never be listed as a backup.
   */
  async recoverStale(now: Date, staleAfterMs: number): Promise<{ failed: string[]; completed: string[] }> {
    const out = { failed: [] as string[], completed: [] as string[] };
    const names = (await fs.readdir(join(this.root, '.jobs')).catch(() => [] as string[])).filter((n) => n.endsWith('.json') && isValidBackupId(n.slice(0, -5)));
    for (const n of names) {
      const id = n.slice(0, -5);
      let rec: JobRecord;
      try { rec = await this.readJob(id); } catch { continue; }
      if (!isStale(rec, now, staleAfterMs)) continue;
      const dirStat = await fs.stat(this.dirOf(id)).catch(() => null);
      let promoted = false;
      if (dirStat?.isDirectory()) {
        try {
          const man = JSON.parse(await fs.readFile(this.manifestPathOf(id), 'utf8'));
          const st = await fs.stat(this.dumpPathOf(id));
          if (man?.id === id && man?.status === 'COMPLETED' && man?.complete === true && st.isFile() && st.size > 0 && st.size === man.sizeBytes) {
            // adopt the manifest's checksum only when it is a well-formed GENERATED checksum for exactly this file size; otherwise none
            const mi = normalizeIntegrity(man.integrity);
            const integrity = isChecksummed(mi) && mi.checksum.bytes === st.size ? mi : notAvailable('The server restarted while this backup was being finalised; its checksum could not be confirmed.');
            await this.updateJob(id, { status: 'COMPLETED', complete: true, integrity, sizeBytes: st.size, completedAt: man.completedAt ?? now.toISOString(), toolVersion: man.toolVersion ?? rec.toolVersion, serverVersion: man.serverVersion ?? rec.serverVersion, databaseSizeBytes: man.databaseSizeBytes ?? rec.databaseSizeBytes, warnings: [...(rec.warnings ?? []), { code: 'RECOVERED_AFTER_RESTART', message: 'The server restarted while this backup was being finalised; the committed file and its manifest were found intact and the record was completed.' }] });
            out.completed.push(id); promoted = true;
          }
        } catch { /* fall through to failure */ }
        if (!promoted) {
          await fs.mkdir(join(this.root, '.incomplete'), { recursive: true, mode: 0o750 }).catch(() => undefined);
          await fs.rename(this.dirOf(id), join(this.root, '.incomplete', id)).catch(() => undefined);
        }
      }
      if (!promoted) {
        await this.updateJob(id, { status: 'FAILED', failedAt: now.toISOString(), failureCode: 'INTERRUPTED', failureMessage: 'The server stopped before this backup finished. Nothing was stored as a backup. Start a new backup.' }).catch(() => undefined);
        out.failed.push(id);
      }
      await this.cleanup(id);
    }
    return out;
  }

  // ---------------------------------------------------------------------------------- download
  /** Only a COMPLETED record whose committed file matches its recorded size and SHA-256 can be opened. */
  async openDownload(id: string): Promise<{ stream: ReadStream; bytes: number; fileName: string; record: JobRecord }> {
    const rec = await this.readJob(id);
    if (rec.status !== 'COMPLETED' || rec.complete !== true || rec.retention?.localDeletedAt) throw new StorageError('NOT_FOUND', 'Backup not available');
    const path = this.dumpPathOf(id);
    const st = await fs.lstat(path).catch(() => null);
    if (!st || !st.isFile() || st.isSymbolicLink()) throw new StorageError('NOT_FOUND', 'The backup file is no longer on disk');
    if (rec.sizeBytes !== null && st.size !== rec.sizeBytes) throw new StorageError('UNREADABLE', 'The backup file does not match its record (size differs). It was not offered for download.');
    if (!isChecksummed(rec.integrity)) throw new StorageError('UNREADABLE', 'The backup has no recorded SHA-256 checksum, so it was not offered for download.');
    const actual = await sha256File(path).catch(() => null);
    if (!actual || actual.bytes !== rec.integrity.checksum.bytes || actual.sha256 !== rec.integrity.checksum.value) {
      throw new StorageError('UNREADABLE', 'The backup file does not match its recorded SHA-256 checksum. It was not offered for download.');
    }
    const afterHash = await fs.lstat(path).catch(() => null);
    if (!afterHash || !afterHash.isFile() || afterHash.isSymbolicLink() || afterHash.dev !== st.dev || afterHash.ino !== st.ino || afterHash.size !== st.size) {
      throw new StorageError('UNREADABLE', 'The backup file changed during download verification. It was not offered for download.');
    }
    return { stream: createReadStream(path), bytes: st.size, fileName: downloadFileName(id), record: rec };
  }
}
