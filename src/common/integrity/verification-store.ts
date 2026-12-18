/**
 * PHASE 09CB — file-based storage for verification runs (Node built-ins only; same style as the 09A/09B job storage).
 *
 * Everything lives under ONE directory the caller chooses (`<archive root>/.verification`), so CSV archives and database backups keep
 * separate stores. Nothing here ever touches an archive file. Layout:
 *   runs/<runId>.json     one record per run (mutable until it reaches COMPLETED / INTERRUPTED, then final)
 *   latest/<targetId>.json  last verdict (VERIFIED / VERIFICATION_FAILED) of the target + a short history of runs
 *   locks/<targetId>.lock   exclusive: one run per archive at a time (mtime = heartbeat; stale after a crash)
 *   work/<runId>/           private temporary folder of one run (mode 0700, always removed)
 * Every write is exclusive (`wx`) or an atomic temp-file + rename. Ids are validated against strict patterns before any path is built.
 */
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { RUN_OUTCOMES, RUN_STATUSES, VERIFICATION_CONTRACT_VERSION, deriveVerification, overlayVerification, parseStoredResult } from './archive-verification';
import type { FailureCode, FileFingerprint, RunOutcome, RunStatus, VerificationResult, VerificationTargetKind } from './archive-verification';
import type { IntegrityMeta } from './archive-integrity';

export const RUN_ID_RE = /^VRF-(\d{4})(\d{2})(\d{2})-([0-9A-F]{8})$/;
export const TARGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{5,39}$/;
export const isValidRunId = (v: unknown): v is string => typeof v === 'string' && v.length === 21 && RUN_ID_RE.test(v);
export const isValidTargetId = (v: unknown): v is string => typeof v === 'string' && TARGET_ID_RE.test(v);

export function newRunId(at: Date, rnd: (n: number) => Buffer = randomBytes): string {
  const d = `${at.getUTCFullYear()}${String(at.getUTCMonth() + 1).padStart(2, '0')}${String(at.getUTCDate()).padStart(2, '0')}`;
  return `VRF-${d}-${rnd(4).toString('hex').toUpperCase()}`;
}

export type StoreErrorKind = 'LOCKED' | 'NOT_FOUND' | 'UNAVAILABLE' | 'EXISTS' | 'BAD_TRANSITION' | 'UNREADABLE';
export class VerificationStoreError extends Error {
  readonly kind: StoreErrorKind;
  /** LOCKED: the run that currently holds the archive, so a caller can poll it */
  readonly existingRunId: string | null;
  constructor(kind: StoreErrorKind, message: string, existingRunId: string | null = null) { super(message); this.kind = kind; this.existingRunId = existingRunId; this.name = 'VerificationStoreError'; }
}

export interface RunRecord {
  contractVersion: number;
  runId: string;
  kind: VerificationTargetKind;
  targetId: string;
  status: RunStatus;
  requestedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  heartbeatAt: string;
  finishedAt: string | null;
  /** set only when COMPLETED */
  outcome: RunOutcome | null;
  failureCode: FailureCode | null;
  failureMessage: string | null;
  /** INTERRUPTED only: why (the server stopped, or this process was shut down) */
  interruptedReason: string | null;
  /** the full result of a COMPLETED run */
  result: VerificationResult | null;
}

const TERMINAL: readonly RunStatus[] = ['COMPLETED', 'INTERRUPTED'];
export const isTerminal = (s: RunStatus): boolean => TERMINAL.includes(s);
export function canTransition(from: RunStatus, to: RunStatus): boolean {
  if (from === 'QUEUED') return to === 'RUNNING' || to === 'INTERRUPTED' || to === 'COMPLETED';
  if (from === 'RUNNING') return to === 'COMPLETED' || to === 'INTERRUPTED';
  return false;
}

export function newRunRecord(i: { runId: string; kind: VerificationTargetKind; targetId: string; requestedBy: string | null; now: Date }): RunRecord {
  const t = i.now.toISOString();
  return { contractVersion: VERIFICATION_CONTRACT_VERSION, runId: i.runId, kind: i.kind, targetId: i.targetId, status: 'QUEUED', requestedBy: i.requestedBy, createdAt: t, startedAt: null, heartbeatAt: t, finishedAt: null, outcome: null, failureCode: null, failureMessage: null, interruptedReason: null, result: null };
}

export interface HistoryEntry { runId: string; outcome: RunOutcome; verifiedAt: string; failureCode: FailureCode | null }
export interface LatestDoc { latest: VerificationResult | null; history: HistoryEntry[]; unreadable: boolean }
const HISTORY_MAX = 20;
const MAX_JSON_BYTES = 1024 * 1024;

export class VerificationStore {
  readonly root: string;
  constructor(root: string) { this.root = root; }

  private runPath(runId: string): string { if (!isValidRunId(runId)) throw new VerificationStoreError('NOT_FOUND', 'Verification run not found'); return join(this.root, 'runs', `${runId}.json`); }
  private latestPath(id: string): string { if (!isValidTargetId(id)) throw new VerificationStoreError('NOT_FOUND', 'Archive not found'); return join(this.root, 'latest', `${id}.json`); }
  private lockPath(id: string): string { if (!isValidTargetId(id)) throw new VerificationStoreError('NOT_FOUND', 'Archive not found'); return join(this.root, 'locks', `${id}.lock`); }
  workDirOf(runId: string): string { if (!isValidRunId(runId)) throw new VerificationStoreError('NOT_FOUND', 'Verification run not found'); return join(this.root, 'work', runId); }

  async ensure(): Promise<void> {
    try { for (const d of ['runs', 'latest', 'locks', 'work']) await fs.mkdir(join(this.root, d), { recursive: true, mode: 0o750 }); }
    catch (e: any) { throw new VerificationStoreError('UNAVAILABLE', `The verification storage location is not writable (${e?.code ?? 'error'}).`); }
  }

  // ------------------------------------------------------------------------------------------ per-archive lock
  /** Exclusive per-archive lock. An abandoned lock (heartbeat older than `staleAfterMs`) is moved aside atomically and retried. */
  async acquireLock(targetId: string, runId: string, staleAfterMs: number, now: Date = new Date()): Promise<{ touch: () => Promise<void>; release: () => Promise<void> }> {
    const path = this.lockPath(targetId);
    await fs.mkdir(join(this.root, 'locks'), { recursive: true, mode: 0o750 }).catch(() => undefined);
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
        if (e?.code !== 'EEXIST') throw new VerificationStoreError('UNAVAILABLE', `Could not take the verification lock (${e?.code ?? 'error'}).`);
        const st = await fs.stat(path).catch(() => null);
        if (!st) continue; // vanished between open and stat
        if (now.getTime() - st.mtimeMs > staleAfterMs) {
          const aside = `${path}.stale-${randomBytes(4).toString('hex')}`;
          if (await fs.rename(path, aside).then(() => true, () => false)) await fs.unlink(aside).catch(() => undefined);
          continue;
        }
        let existing: string | null = null;
        try { const j = JSON.parse(await fs.readFile(path, 'utf8')); existing = isValidRunId(j?.runId) ? j.runId : null; } catch { existing = null; }
        throw new VerificationStoreError('LOCKED', 'This archive is already being verified. Wait for that run to finish.', existing);
      }
    }
    throw new VerificationStoreError('LOCKED', 'This archive is already being verified. Wait for that run to finish.');
  }

  async lockInfo(targetId: string, now: Date, staleAfterMs: number): Promise<{ held: boolean; stale: boolean; runId: string | null }> {
    const path = this.lockPath(targetId);
    const st = await fs.stat(path).catch(() => null);
    if (!st) return { held: false, stale: false, runId: null };
    let runId: string | null = null;
    try { const j = JSON.parse(await fs.readFile(path, 'utf8')); runId = isValidRunId(j?.runId) ? j.runId : null; } catch { runId = null; }
    return { held: true, stale: now.getTime() - st.mtimeMs > staleAfterMs, runId };
  }

  // ------------------------------------------------------------------------------------------ run records
  private async atomicWrite(path: string, data: unknown, mode = 0o640): Promise<void> {
    const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      const fh = await fs.open(tmp, 'wx', mode);
      try { await fh.writeFile(JSON.stringify(data, null, 2)); await fh.sync(); } finally { await fh.close(); }
      await fs.rename(tmp, path);
    } catch (e: any) {
      await fs.unlink(tmp).catch(() => undefined);
      throw new VerificationStoreError('UNAVAILABLE', `Could not write the verification record (${e?.code ?? 'error'}).`);
    }
  }

  async createRun(rec: RunRecord): Promise<void> {
    const path = this.runPath(rec.runId);
    try {
      await fs.mkdir(join(this.root, 'runs'), { recursive: true, mode: 0o750 });
      const fh = await fs.open(path, 'wx', 0o640);
      try { await fh.writeFile(JSON.stringify(rec, null, 2)); await fh.sync(); } finally { await fh.close(); }
    } catch (e: any) {
      if (e?.code === 'EEXIST') throw new VerificationStoreError('EXISTS', 'A verification run with this id already exists');
      throw new VerificationStoreError('UNAVAILABLE', `Could not record the verification run (${e?.code ?? 'error'}).`);
    }
  }

  async readRun(runId: string): Promise<RunRecord> {
    const path = this.runPath(runId);
    let text: string;
    try {
      const st = await fs.stat(path);
      if (!st.isFile() || st.size > 4 * MAX_JSON_BYTES) throw new VerificationStoreError('UNREADABLE', 'The verification record could not be read.');
      text = await fs.readFile(path, 'utf8');
    } catch (e: any) {
      if (e instanceof VerificationStoreError) throw e;
      if (e?.code === 'ENOENT') throw new VerificationStoreError('NOT_FOUND', 'Verification run not found');
      throw new VerificationStoreError('UNREADABLE', 'The verification record could not be read.');
    }
    try {
      const r = JSON.parse(text);
      if (!r || r.runId !== runId || !RUN_STATUSES.includes(r.status) || !isValidTargetId(r.targetId) || (r.kind !== 'CSV_ARCHIVE' && r.kind !== 'DB_BACKUP')) throw new Error('shape');
      const result = r.result ? parseStoredResult(r.result) : null;
      return {
        contractVersion: VERIFICATION_CONTRACT_VERSION, runId, kind: r.kind, targetId: r.targetId, status: r.status, requestedBy: typeof r.requestedBy === 'string' ? r.requestedBy : null,
        createdAt: String(r.createdAt), startedAt: r.startedAt ?? null, heartbeatAt: String(r.heartbeatAt ?? r.createdAt), finishedAt: r.finishedAt ?? null,
        outcome: RUN_OUTCOMES.includes(r.outcome) && r.status === 'COMPLETED' ? r.outcome : null, failureCode: typeof r.failureCode === 'string' ? r.failureCode : null,
        failureMessage: typeof r.failureMessage === 'string' ? r.failureMessage.slice(0, 600) : null, interruptedReason: typeof r.interruptedReason === 'string' ? r.interruptedReason.slice(0, 200) : null, result,
      };
    } catch { throw new VerificationStoreError('UNREADABLE', 'The verification record could not be read.'); }
  }

  /** Atomic replace. A terminal run (COMPLETED / INTERRUPTED) is final and can never be changed or revived. */
  async updateRun(runId: string, patch: Partial<RunRecord>): Promise<RunRecord> {
    const cur = await this.readRun(runId);
    if (isTerminal(cur.status)) throw new VerificationStoreError('BAD_TRANSITION', `A ${cur.status} verification run is final.`);
    if (patch.status && patch.status !== cur.status && !canTransition(cur.status, patch.status)) throw new VerificationStoreError('BAD_TRANSITION', `A ${cur.status} run cannot become ${patch.status}.`);
    const next: RunRecord = { ...cur, ...patch, runId: cur.runId, targetId: cur.targetId, kind: cur.kind };
    if (next.status !== 'COMPLETED') { next.outcome = null; next.result = null; }
    await this.atomicWrite(this.runPath(runId), next);
    return next;
  }

  async heartbeat(runId: string, now: Date): Promise<void> {
    const cur = await this.readRun(runId).catch(() => null);
    if (!cur || isTerminal(cur.status)) return;
    await this.atomicWrite(this.runPath(runId), { ...cur, heartbeatAt: now.toISOString() }).catch(() => undefined);
  }

  // ------------------------------------------------------------------------------------------ latest verdict
  async readLatest(targetId: string): Promise<LatestDoc> {
    const path = this.latestPath(targetId);
    let text: string;
    try {
      const st = await fs.stat(path);
      if (!st.isFile() || st.size > MAX_JSON_BYTES) return { latest: null, history: [], unreadable: true };
      text = await fs.readFile(path, 'utf8');
    } catch (e: any) { return { latest: null, history: [], unreadable: e?.code !== 'ENOENT' }; }
    try {
      const d = JSON.parse(text);
      const latest = d?.latest ? parseStoredResult(d.latest) : null;
      if (d?.latest && !latest) return { latest: null, history: [], unreadable: true };
      const history: HistoryEntry[] = Array.isArray(d?.history) ? d.history.filter((h: any) => h && isValidRunId(h.runId) && RUN_OUTCOMES.includes(h.outcome) && typeof h.verifiedAt === 'string').slice(0, HISTORY_MAX).map((h: any) => ({ runId: h.runId, outcome: h.outcome, verifiedAt: h.verifiedAt, failureCode: typeof h.failureCode === 'string' ? h.failureCode : null })) : [];
      return { latest, history, unreadable: false };
    } catch { return { latest: null, history: [], unreadable: true }; }
  }

  /**
   * Records a finished run. VERIFIED and VERIFICATION_FAILED become the new "latest" verdict; a NOT_AVAILABLE run (nothing to verify
   * against) only joins the history and never replaces an earlier verdict, so a stored failure cannot be washed out by it.
   */
  async recordResult(result: VerificationResult): Promise<void> {
    const prev = await this.readLatest(result.targetId);
    const entry: HistoryEntry = { runId: result.runId, outcome: result.outcome, verifiedAt: result.verifiedAt, failureCode: result.failureCode };
    const doc = {
      contractVersion: VERIFICATION_CONTRACT_VERSION,
      latest: result.outcome === 'NOT_AVAILABLE' ? prev.latest : result,
      history: [entry, ...prev.history].slice(0, HISTORY_MAX),
    };
    await fs.mkdir(join(this.root, 'latest'), { recursive: true, mode: 0o750 }).catch(() => undefined);
    await this.atomicWrite(this.latestPath(result.targetId), doc);
  }

  // ------------------------------------------------------------------------------------------ work folders
  /** Creates the run's private temporary folder (0700). */
  async makeWorkDir(runId: string): Promise<string> {
    const dir = this.workDirOf(runId);
    try { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); } catch (e: any) { throw new VerificationStoreError('UNAVAILABLE', `Could not create a temporary folder (${e?.code ?? 'error'}).`); }
    return dir;
  }
  async removeWorkDir(runId: string): Promise<void> { await fs.rm(this.workDirOf(runId), { recursive: true, force: true }).catch(() => undefined); }

  /** Removes work folders that do not belong to a run still in progress in this process. Returns how many were removed. */
  async sweepWork(isActive: (runId: string) => boolean): Promise<number> {
    let removed = 0;
    for (const name of await fs.readdir(join(this.root, 'work')).catch(() => [] as string[])) {
      if (!isValidRunId(name) || isActive(name)) continue;
      await fs.rm(join(this.root, 'work', name), { recursive: true, force: true }).catch(() => undefined);
      removed++;
    }
    return removed;
  }

  // ------------------------------------------------------------------------------------------ crash recovery
  /**
   * Marks runs left QUEUED/RUNNING by a process that died as INTERRUPTED (honest: no verdict is invented, the archive's earlier
   * verdict is untouched), removes their temporary folders and any lock they left behind.
   */
  async recoverStale(now: Date, staleAfterMs: number, isActive: (runId: string) => boolean = () => false): Promise<RunRecord[]> {
    const out: RunRecord[] = [];
    for (const n of await fs.readdir(join(this.root, 'runs')).catch(() => [] as string[])) {
      if (!n.endsWith('.json') || !isValidRunId(n.slice(0, -5))) continue;
      const runId = n.slice(0, -5);
      if (isActive(runId)) continue;
      let rec: RunRecord;
      try { rec = await this.readRun(runId); } catch { continue; }
      if (isTerminal(rec.status)) continue;
      if (now.getTime() - Date.parse(rec.heartbeatAt) <= staleAfterMs) continue;
      try {
        const done = await this.updateRun(runId, { status: 'INTERRUPTED', finishedAt: now.toISOString(), interruptedReason: 'The server stopped before this verification finished. No verdict was recorded; verify the archive again.' });
        out.push(done);
      } catch { continue; }
      await this.removeWorkDir(runId);
      const lock = await this.lockInfo(rec.targetId, now, staleAfterMs).catch(() => null);
      if (lock && lock.held && (lock.runId === runId || lock.stale)) await fs.unlink(this.lockPath(rec.targetId)).catch(() => undefined);
    }
    return out;
  }
}

/** The view of a run returned by the API. No result internals beyond what the contract defines; no paths. */
export function publicRun(r: RunRecord) {
  return {
    runId: r.runId, kind: r.kind, targetId: r.targetId, status: r.status, requestedBy: r.requestedBy, createdAt: r.createdAt, startedAt: r.startedAt, finishedAt: r.finishedAt,
    outcome: r.outcome, failureCode: r.failureCode, failureMessage: r.failureMessage, interruptedReason: r.interruptedReason, result: r.result,
  };
}

/**
 * What to show next to an archive: its 09CA integrity block with the derived 09CB verification state laid over it. Read-only; a
 * stored VERIFIED is never trusted on its own (see deriveVerification). `file` is the archive as it is now (null when unreadable).
 */
export async function effectiveFor(store: VerificationStore, targetId: string, integrity: IntegrityMeta, file: FileFingerprint | null) {
  const doc = await store.readLatest(targetId).catch(() => ({ latest: null, history: [] as HistoryEntry[], unreadable: true }));
  const verification = deriveVerification(integrity, doc.latest, file, { resultUnreadable: doc.unreadable });
  return { verification, integrity: overlayVerification(integrity, verification), result: doc.latest, history: doc.history };
}
