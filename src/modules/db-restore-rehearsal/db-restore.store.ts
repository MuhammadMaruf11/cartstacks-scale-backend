/**
 * PHASE 09DBA — file-based storage of restore runs (Node built-ins only; same style as the 09B job storage and the 09CB verification store).
 *
 *   <root>/runs/<runId>.json   one record per run (see RestoreRunRecord): safe metadata only — ids, states, codes, durations, sanitised diagnostics.
 *                              No credential, no connection string, no host, no file-system path.
 *   <root>/lock                one restore at a time (mtime = heartbeat; stale after a crash)
 *   <root>/work/<runId>/       private temporary folder of a run (mode 0700, always removed)
 *
 * `<root>` is `<backup root>/.restore-rehearsal`. It is a SIBLING of the 09B `.jobs`, `.work`, `.verification` folders and the dated backup folders;
 * nothing here ever writes into a backup folder, and the 09B code never lists this folder. Every write is exclusive (`wx`) or an atomic
 * temp-file + rename, and all changes to one run are serialised in-process so a heartbeat can never overwrite a status change.
 */
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { RUN_ID_RE, assertConsistentRecord, canTransition, isActiveStatus, isValidRestoreRunId, RESTORE_CONTRACT_VERSION, RESTORE_PHASE, RESTORE_STATUSES } from './db-restore.types';
import type { RestoreRunRecord } from './db-restore.types';

export type RestoreStoreErrorKind = 'LOCKED' | 'NOT_FOUND' | 'UNAVAILABLE' | 'EXISTS' | 'BAD_TRANSITION' | 'UNREADABLE';
export class RestoreStoreError extends Error {
  readonly kind: RestoreStoreErrorKind;
  readonly existingRunId: string | null;
  constructor(kind: RestoreStoreErrorKind, message: string, existingRunId: string | null = null) { super(message); this.kind = kind; this.existingRunId = existingRunId; this.name = 'RestoreStoreError'; }
}

const MAX_JSON_BYTES = 1024 * 1024;
export type Mutate = (cur: RestoreRunRecord) => RestoreRunRecord;

export class RestoreRunStore {
  readonly root: string;
  private readonly chains = new Map<string, Promise<unknown>>();
  constructor(root: string) { this.root = root; }

  private runPath(runId: string): string { if (!isValidRestoreRunId(runId)) throw new RestoreStoreError('NOT_FOUND', 'Restore run not found'); return join(this.root, 'runs', `${runId}.json`); }
  private lockPath(): string { return join(this.root, 'lock'); }
  workDirOf(runId: string): string { if (!isValidRestoreRunId(runId)) throw new RestoreStoreError('NOT_FOUND', 'Restore run not found'); return join(this.root, 'work', runId); }

  async ensure(): Promise<void> {
    try { for (const d of ['runs', 'work']) await fs.mkdir(join(this.root, d), { recursive: true, mode: 0o750 }); }
    catch (e: any) { throw new RestoreStoreError('UNAVAILABLE', `The restore rehearsal storage location is not writable (${e?.code ?? 'error'}).`); }
  }

  // ------------------------------------------------------------------------------------------ lock (one restore at a time)
  async acquireLock(runId: string, staleAfterMs: number, now: Date = new Date()): Promise<{ touch: () => Promise<void>; release: () => Promise<void> }> {
    const path = this.lockPath();
    await fs.mkdir(this.root, { recursive: true, mode: 0o750 }).catch(() => undefined);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fh = await fs.open(path, 'wx', 0o600);
        try { await fh.writeFile(JSON.stringify({ runId, startedAt: now.toISOString() })); } finally { await fh.close(); }
        let held = true;
        return {
          touch: async () => { if (held) { const t = new Date(); await fs.utimes(path, t, t).catch(() => undefined); } },
          release: async () => { if (!held) return; held = false; await fs.unlink(path).catch(() => undefined); },
        };
      } catch (e: any) {
        if (e?.code !== 'EEXIST') throw new RestoreStoreError('UNAVAILABLE', `Could not take the restore lock (${e?.code ?? 'error'}).`);
        const st = await fs.stat(path).catch(() => null);
        if (!st) continue;
        if (now.getTime() - st.mtimeMs > staleAfterMs) {
          const aside = `${path}.stale-${randomBytes(4).toString('hex')}`;
          if (await fs.rename(path, aside).then(() => true, () => false)) await fs.unlink(aside).catch(() => undefined);
          continue;
        }
        let existing: string | null = null;
        try { const j = JSON.parse(await fs.readFile(path, 'utf8')); existing = isValidRestoreRunId(j?.runId) ? j.runId : null; } catch { existing = null; }
        throw new RestoreStoreError('LOCKED', 'A restore rehearsal is already queued or running. Wait for it to finish.', existing);
      }
    }
    throw new RestoreStoreError('LOCKED', 'A restore rehearsal is already queued or running. Wait for it to finish.');
  }

  // ------------------------------------------------------------------------------------------ records
  async createRun(rec: RestoreRunRecord): Promise<void> {
    assertConsistentRecord(rec);
    const path = this.runPath(rec.runId);
    try {
      await fs.mkdir(join(this.root, 'runs'), { recursive: true, mode: 0o750 });
      const fh = await fs.open(path, 'wx', 0o640);
      try { await fh.writeFile(JSON.stringify(rec, null, 2)); await fh.sync(); } finally { await fh.close(); }
    } catch (e: any) {
      if (e?.code === 'EEXIST') throw new RestoreStoreError('EXISTS', 'A restore run with this id already exists');
      throw new RestoreStoreError('UNAVAILABLE', `Could not record the restore run (${e?.code ?? 'error'}).`);
    }
  }

  async readRun(runId: string): Promise<RestoreRunRecord> {
    const path = this.runPath(runId);
    let text: string;
    try {
      const st = await fs.stat(path);
      if (st.size > MAX_JSON_BYTES) throw new RestoreStoreError('UNREADABLE', 'The restore run record could not be read.');
      text = await fs.readFile(path, 'utf8');
    } catch (e: any) {
      if (e instanceof RestoreStoreError) throw e;
      if (e?.code === 'ENOENT') throw new RestoreStoreError('NOT_FOUND', 'Restore run not found');
      throw new RestoreStoreError('UNREADABLE', 'The restore run record could not be read.');
    }
    try {
      const r = JSON.parse(text) as RestoreRunRecord;
      if (!r || r.runId !== runId || r.contractVersion !== RESTORE_CONTRACT_VERSION || r.phase !== RESTORE_PHASE || !RESTORE_STATUSES.includes(r.status)) throw new Error('shape');
      assertConsistentRecord(r);
      return r;
    } catch { throw new RestoreStoreError('UNREADABLE', 'The restore run record could not be read.'); }
  }

  private serial<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(runId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.chains.set(runId, tail);
    void tail.then(() => { if (this.chains.get(runId) === tail) this.chains.delete(runId); });
    return next;
  }

  /**
   * Atomic read-modify-write of one run. Enforces: immutable identity fields, the lifecycle (canTransition), a write-once execution outcome,
   * a write-once scratch name, and the consistency guard (a COMPLETED record must carry the evidence of a normal exit).
   */
  update(runId: string, mutate: Mutate): Promise<RestoreRunRecord> {
    return this.serial(runId, async () => {
      const cur = await this.readRun(runId);
      const next = mutate(structuredClone(cur));
      if (next.runId !== cur.runId || next.backupId !== cur.backupId || next.requestedBy !== cur.requestedBy || next.createdAt !== cur.createdAt || next.retainDatabase !== cur.retainDatabase) throw new RestoreStoreError('BAD_TRANSITION', 'Immutable fields of a restore run cannot change.');
      if (next.status !== cur.status && !canTransition(cur.status, next.status)) throw new RestoreStoreError('BAD_TRANSITION', `A ${cur.status} restore run cannot become ${next.status}.`);
      if (cur.executionOutcome !== null && next.executionOutcome !== cur.executionOutcome) throw new RestoreStoreError('BAD_TRANSITION', 'The outcome of an execution never changes.');
      if (cur.scratch.name !== null && next.scratch.name !== cur.scratch.name) throw new RestoreStoreError('BAD_TRANSITION', 'The scratch database of a run never changes.');
      if (cur.status === 'CLEANED') throw new RestoreStoreError('BAD_TRANSITION', 'A cleaned restore run is final.');
      try { assertConsistentRecord(next); } catch { throw new RestoreStoreError('BAD_TRANSITION', 'The change would make the restore record inconsistent.'); }
      await this.writeAtomic(runId, next);
      return next;
    });
  }

  async heartbeat(runId: string, now: Date): Promise<void> {
    await this.serial(runId, async () => {
      const cur = await this.readRun(runId);
      if (!isActiveStatus(cur.status)) return;
      await this.writeAtomic(runId, { ...cur, heartbeatAt: now.toISOString() });
    }).catch(() => undefined);
  }

  private async writeAtomic(runId: string, rec: RestoreRunRecord): Promise<void> {
    const path = this.runPath(runId);
    const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      const fh = await fs.open(tmp, 'wx', 0o640);
      try { await fh.writeFile(JSON.stringify(rec, null, 2)); await fh.sync(); } finally { await fh.close(); }
      await fs.rename(tmp, path);
    } catch (e: any) {
      await fs.unlink(tmp).catch(() => undefined);
      throw new RestoreStoreError('UNAVAILABLE', `Could not update the restore run record (${e?.code ?? 'error'}).`);
    }
  }

  /** Newest first. Only strictly named files are read. */
  async listRuns(page: number, limit: number): Promise<{ items: RestoreRunRecord[]; total: number; unreadable: number }> {
    const names = (await fs.readdir(join(this.root, 'runs')).catch(() => [] as string[])).filter((n) => n.endsWith('.json') && RUN_ID_RE.test(n.slice(0, -5)));
    const all: RestoreRunRecord[] = []; let unreadable = 0;
    for (const n of names) { try { all.push(await this.readRun(n.slice(0, -5))); } catch { unreadable++; } }
    all.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.runId < b.runId ? 1 : -1));
    const take = Math.min(Math.max(Math.floor(limit) || 10, 1), 100); const p = Math.max(Math.floor(page) || 1, 1);
    return { items: all.slice((p - 1) * take, p * take), total: all.length, unreadable };
  }

  // ------------------------------------------------------------------------------------------ work folders
  async makeWorkDir(runId: string): Promise<string> {
    const dir = this.workDirOf(runId);
    try { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); await fs.chmod(dir, 0o700).catch(() => undefined); } catch (e: any) { throw new RestoreStoreError('UNAVAILABLE', `Could not create the private work folder (${e?.code ?? 'error'}).`); }
    return dir;
  }
  async removeWorkDir(runId: string): Promise<void> { await fs.rm(this.workDirOf(runId), { recursive: true, force: true }).catch(() => undefined); }
  /** Removes work folders of runs that are not active in this process (left by a crash). */
  async sweepWork(isActive: (runId: string) => boolean): Promise<number> {
    let n = 0;
    for (const name of await fs.readdir(join(this.root, 'work')).catch(() => [] as string[])) {
      if (!isValidRestoreRunId(name) || isActive(name)) continue;
      await fs.rm(join(this.root, 'work', name), { recursive: true, force: true }).catch(() => undefined); n++;
    }
    return n;
  }

  // ------------------------------------------------------------------------------------------ crash recovery
  /**
   * A QUEUED/RUNNING run whose heartbeat is older than the lease and that is not active in THIS process belongs to a process that died. It is
   * recorded INTERRUPTED — never COMPLETED, whatever pg_restore may have achieved. If a scratch database may exist (CREATING/PRESENT) the run
   * moves on to CLEANUP_PENDING: the harness instance that created that database is gone, so a new instance will (rightly) refuse to drop it.
   */
  async recoverStale(now: Date, staleAfterMs: number, isActive: (runId: string) => boolean): Promise<RestoreRunRecord[]> {
    const out: RestoreRunRecord[] = [];
    const names = (await fs.readdir(join(this.root, 'runs')).catch(() => [] as string[])).filter((n) => n.endsWith('.json') && RUN_ID_RE.test(n.slice(0, -5)));
    for (const n of names) {
      const runId = n.slice(0, -5);
      if (isActive(runId)) continue;
      let rec: RestoreRunRecord;
      try { rec = await this.readRun(runId); } catch { continue; }
      if (!isActiveStatus(rec.status)) continue;
      const hb = Date.parse(rec.heartbeatAt);
      if (Number.isFinite(hb) && now.getTime() - hb <= staleAfterMs) continue;
      try {
        let next = await this.update(runId, (r) => ({ ...r, status: 'INTERRUPTED', executionOutcome: 'INTERRUPTED', stage: 'FINISHED', finishedAt: now.toISOString(), failureCode: null, failureMessage: null, interruptedReason: 'The server stopped while this restore rehearsal was running. It did not finish and is NOT a success. Start a new one.' }));
        if (next.scratch.state === 'CREATING' || next.scratch.state === 'PRESENT') {
          next = await this.update(runId, (r) => ({ ...r, status: 'CLEANUP_PENDING', stage: 'CLEANUP', cleanup: { ...r.cleanup, lastErrorCode: 'OWNER_INSTANCE_LOST', lastErrorMessage: 'The restore environment instance that created the scratch database is gone. The database can only be removed by resetting the disposable server (docker compose … down -v).' } }));
        }
        out.push(next);
      } catch { /* left as is: it will be retried at the next recovery */ }
    }
    return out;
  }
}
