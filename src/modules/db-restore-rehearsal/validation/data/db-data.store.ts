/**
 * PHASE 09DBC — persistence of data-validation results. Same guarantees as the 09DBB store, in its own directory:
 *   <restore root>/data-validations/<runId>.d<N>.json   one IMMUTABLE record per attempt (N = 1…MAX_DATA_ATTEMPTS), created exclusively.
 * The run record, the 09DBB validation records and the backup are never touched.
 */
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { RUN_ID_RE, isValidRestoreRunId } from '../../db-restore.types';
import { MAX_DATA_ATTEMPTS, assertConsistentDataValidation, dataValidationIdOf } from './db-data.types';
import type { DataValidationRecord } from './db-data.types';

export type DataStoreErrorKind = 'NOT_FOUND' | 'LIMIT' | 'UNAVAILABLE' | 'UNREADABLE' | 'EXISTS';
export class DataStoreError extends Error { readonly kind: DataStoreErrorKind; constructor(kind: DataStoreErrorKind, message: string) { super(message); this.kind = kind; this.name = 'DataStoreError'; } }
const MAX_BYTES = 4 * 1024 * 1024;

export class DataValidationStore {
  readonly root: string;
  private readonly chains = new Map<string, Promise<unknown>>();
  constructor(restoreRoot: string) { this.root = restoreRoot; }
  private dir(): string { return join(this.root, 'data-validations'); }
  private path(runId: string, attempt: number): string {
    if (!isValidRestoreRunId(runId) || !Number.isInteger(attempt) || attempt < 1 || attempt > MAX_DATA_ATTEMPTS) throw new DataStoreError('NOT_FOUND', 'Data validation not found');
    return join(this.dir(), `${runId}.d${attempt}.json`);
  }
  private serial<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(runId) ?? Promise.resolve(); const next = prev.then(fn, fn); const tail = next.catch(() => undefined);
    this.chains.set(runId, tail); void tail.then(() => { if (this.chains.get(runId) === tail) this.chains.delete(runId); });
    return next;
  }
  async attemptsOf(runId: string): Promise<number[]> {
    if (!isValidRestoreRunId(runId)) return [];
    const names = await fs.readdir(this.dir()).catch(() => [] as string[]); const out: number[] = [];
    for (const n of names) { const m = /^(RST-\d{8}-[0-9A-F]{8})\.d([1-9])\.json$/.exec(n); if (m && m[1] === runId) out.push(Number(m[2])); }
    return out.sort((a, b) => a - b);
  }
  async nextAttempt(runId: string): Promise<number> {
    const a = await this.attemptsOf(runId); const n = (a.length ? a[a.length - 1] : 0) + 1;
    if (n > MAX_DATA_ATTEMPTS) throw new DataStoreError('LIMIT', `A restore run can be data-validated at most ${MAX_DATA_ATTEMPTS} times; earlier results stay available.`);
    return n;
  }
  write(rec: DataValidationRecord): Promise<void> {
    return this.serial(rec.runId, async () => {
      try { assertConsistentDataValidation(rec); } catch { throw new DataStoreError('UNREADABLE', 'The data validation result is inconsistent and was not stored.'); }
      if (rec.dataValidationId !== dataValidationIdOf(rec.runId, rec.attempt)) throw new DataStoreError('UNREADABLE', 'The data validation result is inconsistent and was not stored.');
      const target = this.path(rec.runId, rec.attempt); const tmp = `${target}.tmp-${randomBytes(4).toString('hex')}`;
      try {
        await fs.mkdir(this.dir(), { recursive: true, mode: 0o750 });
        const fh = await fs.open(tmp, 'wx', 0o640);
        try { await fh.writeFile(JSON.stringify(rec, null, 2)); await fh.sync(); } finally { await fh.close(); }
        await fs.link(tmp, target); await fs.unlink(tmp).catch(() => undefined);
      } catch (e: any) {
        await fs.unlink(tmp).catch(() => undefined);
        if (e?.code === 'EEXIST') throw new DataStoreError('EXISTS', 'This data validation attempt already exists and is never overwritten.');
        throw new DataStoreError('UNAVAILABLE', `Could not record the data validation (${e?.code ?? 'error'}).`);
      }
    });
  }
  async read(runId: string, attempt: number): Promise<DataValidationRecord> {
    const p = this.path(runId, attempt); let text: string;
    try { const st = await fs.stat(p); if (st.size > MAX_BYTES) throw new DataStoreError('UNREADABLE', 'The data validation record could not be read.'); text = await fs.readFile(p, 'utf8'); } catch (e: any) {
      if (e instanceof DataStoreError) throw e;
      if (e?.code === 'ENOENT') throw new DataStoreError('NOT_FOUND', 'Data validation not found');
      throw new DataStoreError('UNREADABLE', 'The data validation record could not be read.');
    }
    try { const r = JSON.parse(text) as DataValidationRecord; if (!r || r.runId !== runId || r.attempt !== attempt) throw new Error('shape'); assertConsistentDataValidation(r); return r; } catch { throw new DataStoreError('UNREADABLE', 'The data validation record is damaged and is not shown.'); }
  }
  async latest(runId: string): Promise<{ record: DataValidationRecord | null; attempts: number }> {
    const a = await this.attemptsOf(runId); if (!a.length) return { record: null, attempts: 0 };
    return { record: await this.read(runId, a[a.length - 1]), attempts: a.length };
  }
  async list(runId: string): Promise<DataValidationRecord[]> { const out: DataValidationRecord[] = []; for (const n of await this.attemptsOf(runId)) out.push(await this.read(runId, n)); return out; }
  async runIdsWithDataValidations(): Promise<string[]> {
    const names = await fs.readdir(this.dir()).catch(() => [] as string[]);
    return [...new Set(names.map((n) => /^(RST-\d{8}-[0-9A-F]{8})\.d[1-9]\.json$/.exec(n)?.[1]).filter((x): x is string => !!x && RUN_ID_RE.test(x)))];
  }
}
