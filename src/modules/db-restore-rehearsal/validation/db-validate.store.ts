/**
 * PHASE 09DBB — persistence of structural validation results (Node built-ins only, same style as the 09DBA run store).
 *
 *   <restore root>/validations/<runId>.v<N>.json    one IMMUTABLE record per validation attempt of a restore run (N = 1…MAX_VALIDATION_ATTEMPTS)
 *
 * Repeated validation is explicit: every attempt is a NEW file, created exclusively (`wx`-style link), and an existing attempt is never
 * overwritten or edited. The "current" validation of a run is its highest attempt; earlier attempts stay readable. The restore run record
 * (`runs/<runId>.json`), the 09B backup and its verification records are never touched. A record contains only ids, states, codes, counts,
 * object names and sanitised messages — never a credential, a connection string, a path or raw PostgreSQL output.
 */
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { RUN_ID_RE, isValidRestoreRunId } from '../db-restore.types';
import { MAX_VALIDATION_ATTEMPTS, assertConsistentValidation, validationIdOf } from './db-validate.types';
import type { ValidationRecord } from './db-validate.types';

export type ValidationStoreErrorKind = 'NOT_FOUND' | 'LIMIT' | 'UNAVAILABLE' | 'UNREADABLE' | 'EXISTS';
export class ValidationStoreError extends Error {
  readonly kind: ValidationStoreErrorKind;
  constructor(kind: ValidationStoreErrorKind, message: string) { super(message); this.kind = kind; this.name = 'ValidationStoreError'; }
}
const MAX_BYTES = 2 * 1024 * 1024;

export class ValidationStore {
  readonly root: string;
  private readonly chains = new Map<string, Promise<unknown>>();
  constructor(restoreRoot: string) { this.root = restoreRoot; }

  private dir(): string { return join(this.root, 'validations'); }
  private path(runId: string, attempt: number): string {
    if (!isValidRestoreRunId(runId) || !Number.isInteger(attempt) || attempt < 1 || attempt > MAX_VALIDATION_ATTEMPTS) throw new ValidationStoreError('NOT_FOUND', 'Validation not found');
    return join(this.dir(), `${runId}.v${attempt}.json`);
  }
  private serial<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(runId) ?? Promise.resolve();
    const next = prev.then(fn, fn); const tail = next.catch(() => undefined);
    this.chains.set(runId, tail); void tail.then(() => { if (this.chains.get(runId) === tail) this.chains.delete(runId); });
    return next;
  }

  /** attempts that exist, ascending */
  async attemptsOf(runId: string): Promise<number[]> {
    if (!isValidRestoreRunId(runId)) return [];
    const names = await fs.readdir(this.dir()).catch(() => [] as string[]);
    const out: number[] = [];
    for (const n of names) { const m = /^(RST-\d{8}-[0-9A-F]{8})\.v([1-9])\.json$/.exec(n); if (m && m[1] === runId) out.push(Number(m[2])); }
    return out.sort((a, b) => a - b);
  }

  /** The number the next attempt will get. Refuses beyond MAX_VALIDATION_ATTEMPTS (the history is never truncated or overwritten). */
  async nextAttempt(runId: string): Promise<number> {
    const a = await this.attemptsOf(runId); const n = (a.length ? a[a.length - 1] : 0) + 1;
    if (n > MAX_VALIDATION_ATTEMPTS) throw new ValidationStoreError('LIMIT', `A restore run can be validated at most ${MAX_VALIDATION_ATTEMPTS} times; earlier results stay available.`);
    return n;
  }

  /** Writes a NEW attempt. Never replaces an existing one. */
  write(rec: ValidationRecord): Promise<void> {
    return this.serial(rec.runId, async () => {
      try { assertConsistentValidation(rec); } catch { throw new ValidationStoreError('UNREADABLE', 'The validation result is inconsistent and was not stored.'); }
      if (rec.validationId !== validationIdOf(rec.runId, rec.attempt)) throw new ValidationStoreError('UNREADABLE', 'The validation result is inconsistent and was not stored.');
      const target = this.path(rec.runId, rec.attempt); const tmp = `${target}.tmp-${randomBytes(4).toString('hex')}`;
      try {
        await fs.mkdir(this.dir(), { recursive: true, mode: 0o750 });
        const fh = await fs.open(tmp, 'wx', 0o640);
        try { await fh.writeFile(JSON.stringify(rec, null, 2)); await fh.sync(); } finally { await fh.close(); }
        await fs.link(tmp, target); // fails with EEXIST if the attempt exists: no overwrite, ever
        await fs.unlink(tmp).catch(() => undefined);
      } catch (e: any) {
        await fs.unlink(tmp).catch(() => undefined);
        if (e?.code === 'EEXIST') throw new ValidationStoreError('EXISTS', 'This validation attempt already exists and is never overwritten.');
        throw new ValidationStoreError('UNAVAILABLE', `Could not record the validation (${e?.code ?? 'error'}).`);
      }
    });
  }

  async read(runId: string, attempt: number): Promise<ValidationRecord> {
    const p = this.path(runId, attempt); let text: string;
    try { const st = await fs.stat(p); if (st.size > MAX_BYTES) throw new ValidationStoreError('UNREADABLE', 'The validation record could not be read.'); text = await fs.readFile(p, 'utf8'); } catch (e: any) {
      if (e instanceof ValidationStoreError) throw e;
      if (e?.code === 'ENOENT') throw new ValidationStoreError('NOT_FOUND', 'Validation not found');
      throw new ValidationStoreError('UNREADABLE', 'The validation record could not be read.');
    }
    try { const r = JSON.parse(text) as ValidationRecord; if (!r || r.runId !== runId || r.attempt !== attempt) throw new Error('shape'); assertConsistentValidation(r); return r; } catch { throw new ValidationStoreError('UNREADABLE', 'The validation record could not be read.'); }
  }

  async latest(runId: string): Promise<{ record: ValidationRecord | null; attempts: number }> {
    const a = await this.attemptsOf(runId);
    if (!a.length) return { record: null, attempts: 0 };
    return { record: await this.read(runId, a[a.length - 1]), attempts: a.length };
  }
  async list(runId: string): Promise<ValidationRecord[]> {
    const out: ValidationRecord[] = [];
    for (const n of await this.attemptsOf(runId)) out.push(await this.read(runId, n));
    return out;
  }
  /** For tests / diagnostics: strictly named files only. */
  async runIdsWithValidations(): Promise<string[]> {
    const names = await fs.readdir(this.dir()).catch(() => [] as string[]);
    return [...new Set(names.map((n) => /^(RST-\d{8}-[0-9A-F]{8})\.v[1-9]\.json$/.exec(n)?.[1]).filter((x): x is string => !!x && RUN_ID_RE.test(x)))];
  }
}
