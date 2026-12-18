/**
 * PHASE 09DBA — the restore rehearsal runner (pure Node: no Nest, no Prisma, NO SQL of its own).
 *
 * One run = verify the backup, prove the disposable environment, create a scratch database THROUGH THE 09DA HARNESS, run `pg_restore` into it,
 * record what happened, and remove the scratch database (immediately, or on request when the caller asked to keep it).
 *
 * Order of the pipeline (each step must pass before the next; the first CREATE DATABASE only happens after step 4):
 *   1 environment   RESTORE_TEST_* config + tools + proof that the server is disposable (09DA). No DATABASE_URL, ever.
 *   2 verification  the 09CB engine, inline: record COMPLETED, file is a regular file of the recorded size, SHA-256 equals the checksum made at
 *                   backup time, PGDMP header, `pg_restore --list` readable, file unchanged. Anything but VERIFIED stops the run.
 *   3 compatibility 09DA assessCompatibility (archive tool/source versions vs pg_restore and the target server). INCOMPATIBLE / INCONCLUSIVE stop.
 *   4 immutability  the archive's size/mtime/ctime/inode are compared with what verification saw (and again after pg_restore).
 *   5 scratch       harness.createDatabase() -> a fresh `bikubuy_restore_<12 hex>` database (TEMPLATE template0) with an ownership comment.
 *   6 pg_restore    fixed argv (db-restore.args.ts), harness-issued libpq environment, one deadline, no retry.
 *   7 outcome       COMPLETED only for a normal exit 0 with an unchanged archive. Timeout / signal / non-zero exit -> FAILED. Shutdown -> INTERRUPTED.
 *   8 cleanup       harness.dropDatabase(handle): only this instance's database, ownership comment re-checked on the server. Never retried silently.
 *
 * A destructive operation is never repeated automatically: pg_restore is started at most once per run; a failed drop is left CLEANUP_PENDING.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { RestoreEnvError, assessCompatibility, redact } from '../../common/restore-env';
import type { RestoreDatabase } from '../../common/restore-env';
import { IntegrityError, isChecksummed, normalizeIntegrity } from '../../common/integrity/archive-integrity';
import { redactSensitive } from '../../common/integrity/archive-verification';
import type { EngineOutcome } from '../../common/integrity/archive-verification';
import { AbortedError, openRegularFile, stillSameFile } from '../../common/integrity/safe-file';
import type { VerifyContext } from '../../common/integrity/verification-runner';
import { StorageError } from '../db-backup/db-backup.storage';
import type { DbBackupStorage } from '../db-backup/db-backup.storage';
import { BACKUP_FORMAT, BACKUP_TOOL, BACKUP_TYPE, isValidBackupId } from '../db-backup/db-backup.util';
import type { JobRecord } from '../db-backup/db-backup.util';
import { verifyDbBackup } from '../db-backup/db-backup.verify';
import type { DbVerifyConfig } from '../db-backup/db-backup.verify';
import type { SpawnFn } from '../db-backup/db-backup.verify-exec';
import { buildPgRestoreArgs, buildRestoreChildEnv, classifyPgRestoreError, majorOfVersion, sanitizeRestoreStderr } from './db-restore.args';
import type { RestoreEnvironment } from './db-restore.environment';
import { runPgRestore } from './db-restore.exec';
import { RestoreRunStore, RestoreStoreError } from './db-restore.store';
import type { RestoreValidationEngine } from './validation/db-validate.engine';
import { ValidationStoreError } from './validation/db-validate.store';
import type { RestoreDataValidationEngine } from './validation/data/db-data.engine';
import { DataStoreError } from './validation/data/db-data.store';
import type { DataValidationRecord } from './validation/data/db-data.types';
import type { ValidationRecord, ValidationTrigger } from './validation/db-validate.types';
import type { RestoreCompatEngine } from './compat/compat.engine';
import { CompatStoreError } from './compat/compat.store';
import type { CompatRecord } from './compat/compat.types';
import { RestoreRunError, isActiveStatus, newRestoreRunId, newRestoreRunRecord } from './db-restore.types';
import type { ExecutionOutcome, RestoreCompatibilityFacts, RestoreErrorCode, RestoreExecutionFacts, RestoreOptionsRecord, RestoreRunRecord, RestoreStage, RestoreVerificationFacts } from './db-restore.types';

export type RestoreEventType = 'started' | 'completed' | 'failed' | 'interrupted' | 'cleanup_pending' | 'cleaned' | 'cleanup_failed';
export interface RestoreEvent { type: RestoreEventType; run: RestoreRunRecord }

/** PHASE 09DBB — validation lifecycle events (audited by the service). `completed`: inspected, verdict PASSED or INCONCLUSIVE. `failed`: verdict FAILED or NOT_AVAILABLE. */
export type ValidationEventType = 'started' | 'completed' | 'failed' | 'rejected';
/** PHASE 09DBC — data-validation lifecycle events (audited by the service); same meaning as the 09DBB events. */
export type DataValidationEventType = ValidationEventType;
export interface DataValidationEvent { type: DataValidationEventType; runId: string; backupId: string; actorId: string | null; trigger: ValidationTrigger; validation: DataValidationRecord | null; reason: string | null }
/** PHASE 09DBD — application-compatibility lifecycle events (audited by the service); same meaning as the 09DBB / 09DBC events. */
export type CompatEventType = ValidationEventType;
export interface CompatEvent { type: CompatEventType; runId: string; backupId: string; actorId: string | null; trigger: ValidationTrigger; validation: CompatRecord | null; reason: string | null }
export interface ValidationEvent { type: ValidationEventType; runId: string; backupId: string; actorId: string | null; trigger: ValidationTrigger; validation: ValidationRecord | null; reason: string | null }

export interface RestoreRunnerConfig { staleAfterMs: number; heartbeatMs: number; killGraceMs: number; maxOutputBytes: number }
export const DEFAULT_RESTORE_RUNNER_CONFIG: RestoreRunnerConfig = { staleAfterMs: 2 * 60 * 1000, heartbeatMs: 10_000, killGraceMs: 3000, maxOutputBytes: 64 * 1024 * 1024 };

export class RunnerBusyError extends Error {
  readonly kind: 'BUSY' | 'ALREADY_RUNNING'; readonly existingRunId: string | null;
  constructor(kind: 'BUSY' | 'ALREADY_RUNNING', message: string, existingRunId: string | null = null) { super(message); this.kind = kind; this.existingRunId = existingRunId; this.name = 'RunnerBusyError'; }
}
class ShutdownSignal extends Error { constructor() { super('shutdown'); this.name = 'ShutdownSignal'; } }

export interface RestoreRunnerDeps {
  store: RestoreRunStore;
  storage: DbBackupStorage;
  /** Internal verified remote download path; never accepted from an HTTP request. */
  archivePathOf?: (backupId: string) => string | undefined;
  /** proves the disposable environment (config + tools + server) and returns the harness; throws RestoreEnvError */
  openEnvironment: () => Promise<RestoreEnvironment>;
  verifyCfg: DbVerifyConfig;
  cfg?: Partial<RestoreRunnerConfig>;
  now?: () => Date;
  rnd?: (n: number) => Buffer;
  spawnFn?: SpawnFn;
  baseEnv?: NodeJS.ProcessEnv;
  onEvent?: (e: RestoreEvent) => void | Promise<void>;
  /** PHASE 09DBB: structural validation of the restored database (absent = no validation, the 09DBA behaviour) */
  validator?: RestoreValidationEngine;
  onValidationEvent?: (e: ValidationEvent) => void | Promise<void>;
  /** PHASE 09DBC: data-integrity validation (row counts, integrity, Prisma migration history) after the structural validation (absent = not enabled) */
  dataValidator?: RestoreDataValidationEngine;
  onDataValidationEvent?: (e: DataValidationEvent) => void | Promise<void>;
  /** PHASE 09DBD: application-compatibility validation (isolated NestJS process) after the data validation (absent = not enabled) */
  compatValidator?: RestoreCompatEngine;
  onCompatEvent?: (e: CompatEvent) => void | Promise<void>;
  /** how the background work is scheduled; tests replace it to control timing */
  schedule?: (fn: () => void) => void;
  log?: { warn: (m: string) => void; error: (m: string) => void };
}

interface Terminal { outcome: ExecutionOutcome; failureCode: RestoreErrorCode | null; message: string | null; interruptedReason: string | null }

// ------------------------------------------------------------------------------------------------ eligibility
/** Cheap server-side checks of the backup a request names. The run repeats the strong ones (checksum, TOC) itself. */
export async function assertBackupEligible(storage: DbBackupStorage, backupId: unknown, archivePath?: string): Promise<JobRecord> {
  if (!isValidBackupId(backupId)) throw new RestoreRunError('REQUEST_INVALID', 'backupId must be the id of a database backup (DBB-YYYYMMDD-XXXXXX).');
  let rec: JobRecord;
  try { rec = await storage.readJob(backupId); } catch (e) {
    if (e instanceof StorageError && e.kind === 'NOT_FOUND') throw new RestoreRunError('BACKUP_NOT_FOUND', 'Backup not found.');
    throw new RestoreRunError('BACKUP_UNREADABLE', 'The backup record could not be read.');
  }
  if (rec.status !== 'COMPLETED' || rec.complete !== true) throw new RestoreRunError('BACKUP_NOT_COMPLETE', 'Only a completed database backup can be restored.');
  if (rec.format !== BACKUP_FORMAT || rec.backupType !== BACKUP_TYPE || rec.tool !== BACKUP_TOOL) throw new RestoreRunError('BACKUP_NOT_ELIGIBLE', 'Only a PostgreSQL custom-format backup made by the database backup engine can be restored.');
  if (!isChecksummed(normalizeIntegrity(rec.integrity))) throw new RestoreRunError('BACKUP_NOT_CHECKSUMMED', 'This backup has no checksum (it was made before checksums were introduced), so it cannot be verified and will not be restored.');
  const st = await fs.lstat(archivePath ?? storage.dumpPathOf(backupId)).catch(() => null);
  if (!st || !st.isFile() || st.isSymbolicLink()) throw new RestoreRunError('BACKUP_NOT_FOUND', 'The backup file is no longer available.');
  if (rec.sizeBytes !== null && st.size !== rec.sizeBytes) throw new RestoreRunError('BACKUP_UNREADABLE', 'The backup file does not match its record (size differs).');
  return rec;
}

interface Active { controller: AbortController; done: Promise<void> }

export class DbRestoreRunner {
  private readonly d: RestoreRunnerDeps;
  private readonly cfg: RestoreRunnerConfig;
  private readonly now: () => Date;
  private readonly active = new Map<string, Active>();
  /** handles of scratch databases created by THIS process (needed to drop them; a lost handle means a lost owner) */
  private readonly handles = new Map<string, RestoreDatabase>();
  private readonly cleaning = new Set<string>();
  private readonly validating = new Set<string>();
  private starting = 0;

  constructor(deps: RestoreRunnerDeps) { this.d = deps; this.cfg = { ...DEFAULT_RESTORE_RUNNER_CONFIG, ...(deps.cfg ?? {}) }; this.now = deps.now ?? (() => new Date()); }

  get busy(): boolean { return this.active.size > 0 || this.starting > 0; }
  isActive = (runId: string): boolean => this.active.has(runId);
  hasHandle = (runId: string): boolean => this.handles.has(runId);

  // ------------------------------------------------------------------------------------------ start
  async start(backupId: string, requestedBy: string | null, o: { retainDatabase?: boolean } = {}): Promise<RestoreRunRecord> {
    const d = this.d;
    await assertBackupEligible(d.storage, backupId, d.archivePathOf?.(backupId));
    if (this.active.size + this.starting >= 1) throw new RunnerBusyError('BUSY', 'A restore rehearsal is already running. Wait for it to finish.');
    this.starting++;
    try {
      await d.store.ensure();
      await this.recover();
      const runId = newRestoreRunId(this.now(), d.rnd ?? randomBytes);
      let lock: Awaited<ReturnType<RestoreRunStore['acquireLock']>>;
      try { lock = await d.store.acquireLock(runId, this.cfg.staleAfterMs, this.now()); } catch (e) {
        if (e instanceof RestoreStoreError && e.kind === 'LOCKED') throw new RunnerBusyError('ALREADY_RUNNING', e.message, e.existingRunId);
        throw e;
      }
      let rec: RestoreRunRecord;
      try { rec = newRestoreRunRecord({ runId, backupId, requestedBy, retainDatabase: o.retainDatabase === true, now: this.now() }); await d.store.createRun(rec); } catch (e) { await lock.release(); throw e; }
      const controller = new AbortController();
      let go: () => void = () => undefined;
      const done = new Promise<void>((resolve) => {
        go = () => { this.execute(rec, controller, lock).catch((err) => d.log?.error(`Restore rehearsal crashed: ${redactSensitive(err instanceof Error ? err.message : String(err))}`)).finally(() => { this.active.delete(runId); resolve(); }); };
      });
      this.active.set(runId, { controller, done });
      await this.emit('started', rec); // audited BEFORE any work begins, so the audit order is deterministic
      (d.schedule ?? ((fn) => { setImmediate(fn); }))(go);
      return rec;
    } finally { this.starting--; }
  }

  /** Aborts every run in this process (shutdown). They finish as INTERRUPTED. */
  stop(): void { for (const a of this.active.values()) a.controller.abort('shutdown'); }
  async idle(): Promise<void> { await Promise.all([...this.active.values()].map((a) => a.done)); }

  /** Marks runs left by a dead process INTERRUPTED (never touches a run active in this process, never produces a success). */
  async recover(): Promise<RestoreRunRecord[]> {
    const out = await this.d.store.recoverStale(this.now(), this.cfg.staleAfterMs, this.isActive).catch(() => [] as RestoreRunRecord[]);
    for (const r of out) { await this.emit('interrupted', r); if (r.status === 'CLEANUP_PENDING') await this.emit('cleanup_pending', r); }
    await this.d.store.sweepWork(this.isActive).catch(() => 0);
    return out;
  }

  private async emit(type: RestoreEventType, run: RestoreRunRecord): Promise<void> {
    try { await this.d.onEvent?.({ type, run }); } catch (err) { this.d.log?.warn(`Restore event handler failed: ${redactSensitive(err instanceof Error ? err.message : String(err))}`); }
  }

  // ------------------------------------------------------------------------------------------ validation (09DBB)
  private async emitValidation(e: ValidationEvent): Promise<void> {
    try { await this.d.onValidationEvent?.(e); } catch (err) { this.d.log?.warn(`Validation event handler failed: ${redactSensitive(err instanceof Error ? err.message : String(err))}`); }
  }

  /** Runs one validation of the scratch database of `rec` (read-only). Never changes the run record. Returns null when the result could not be stored. */
  private async runValidation(rec: RestoreRunRecord, env: RestoreEnvironment, handle: RestoreDatabase, trigger: ValidationTrigger, actorId: string | null, signal: AbortSignal | undefined, rethrow: boolean): Promise<ValidationRecord | null> {
    const v = this.d.validator; if (!v) return null;
    const base = { runId: rec.runId, backupId: rec.backupId, actorId, trigger };
    await this.emitValidation({ ...base, type: 'started', validation: null, reason: null });
    try {
      const out = await v.validate({
        runId: rec.runId, backupId: rec.backupId, trigger, requestedBy: actorId, env, handle, restoreArgs: rec.restoreOptions?.args ?? null,
        verification: rec.verification ? { checksumSha256: rec.verification.checksumSha256, archiveBytes: rec.verification.archiveBytes, tocEntries: rec.verification.tocEntries } : null, signal,
      });
      await this.emitValidation({ ...base, type: out.overall === 'PASSED' || out.overall === 'INCONCLUSIVE' ? 'completed' : 'failed', validation: out, reason: null });
      return out;
    } catch (e) {
      const reason = e instanceof ValidationStoreError ? `STORE_${e.kind}` : 'ERROR';
      this.d.log?.error(`Validation of a restore run could not be recorded (${reason}): ${redactSensitive(e instanceof Error ? e.message : String(e))}`);
      await this.emitValidation({ ...base, type: 'failed', validation: null, reason });
      if (rethrow) throw e;
      return null;
    }
  }

  /**
   * Validates the RETAINED scratch database of a COMPLETED run again (explicit, audited, a NEW immutable attempt). Only a run of this process
   * whose scratch database still exists can be inspected: the harness handle is the proof that the database is ours.
   */
  async validateRun(runId: string, actorId: string | null): Promise<ValidationRecord> {
    const reject = async (code: RestoreErrorCode, message: string, rec?: RestoreRunRecord): Promise<never> => {
      await this.emitValidation({ type: 'rejected', runId, backupId: rec?.backupId ?? 'unknown', actorId, trigger: 'MANUAL', validation: null, reason: code });
      throw new RestoreRunError(code, message);
    };
    if (!this.d.validator) return reject('VALIDATION_NOT_ALLOWED', 'Structural validation is not enabled.');
    const rec = await this.d.store.readRun(runId);
    if (this.active.has(runId) || isActiveStatus(rec.status) || this.cleaning.has(runId) || this.validating.has(runId)) return reject('RUN_ACTIVE', 'This restore rehearsal is still running or being changed.', rec);
    if (rec.status !== 'COMPLETED' || rec.scratch.state !== 'PRESENT' || !rec.scratch.name) return reject('VALIDATION_NOT_ALLOWED', 'Only a COMPLETED restore run whose scratch database was retained (retainDatabase) can be validated again. A removed database cannot be inspected.', rec);
    const handle = this.handles.get(runId);
    if (!handle) return reject('VALIDATION_NOT_ALLOWED', 'The restore environment instance that created this scratch database is gone (the server restarted), so it can no longer be proven to be ours and is not inspected.', rec);
    this.validating.add(runId);
    try {
      let env: RestoreEnvironment;
      try { env = await this.d.openEnvironment(); } catch (e) { return await reject('ENVIRONMENT_NOT_SAFE', e instanceof RestoreEnvError ? `The disposable environment could not be proven safe (${e.code}). Nothing was inspected.` : 'The disposable environment could not be proven safe.', rec); }
      const out = await this.runValidation(rec, env, handle, 'MANUAL', actorId, undefined, true);
      if (!out) throw new RestoreRunError('INTERNAL_ERROR', 'The validation result could not be recorded.');
      return out;
    } catch (e) {
      if (e instanceof ValidationStoreError && e.kind === 'LIMIT') throw new RestoreRunError('VALIDATION_LIMIT', e.message);
      throw e;
    } finally { this.validating.delete(runId); }
  }

  // ------------------------------------------------------------------------------------------ data validation (09DBC)
  private async emitData(e: DataValidationEvent): Promise<void> {
    try { await this.d.onDataValidationEvent?.(e); } catch (err) { this.d.log?.warn(`Data validation event handler failed: ${redactSensitive(err instanceof Error ? err.message : String(err))}`); }
  }

  /** One data validation of the scratch database of `rec` (read-only). Never changes the run record or any 09DBB result. Returns null when it could not be stored. */
  private async runDataValidation(rec: RestoreRunRecord, env: RestoreEnvironment, handle: RestoreDatabase, trigger: ValidationTrigger, actorId: string | null, signal: AbortSignal | undefined, rethrow: boolean): Promise<DataValidationRecord | null> {
    const v = this.d.dataValidator; if (!v) return null;
    const base = { runId: rec.runId, backupId: rec.backupId, actorId, trigger };
    await this.emitData({ ...base, type: 'started', validation: null, reason: null });
    try {
      const out = await v.validate({
        runId: rec.runId, backupId: rec.backupId, trigger, requestedBy: actorId, env, handle,
        verification: rec.verification ? { checksumSha256: rec.verification.checksumSha256, archiveBytes: rec.verification.archiveBytes, tocEntries: rec.verification.tocEntries } : null, signal,
      });
      await this.emitData({ ...base, type: out.overall === 'PASSED' || out.overall === 'INCONCLUSIVE' ? 'completed' : 'failed', validation: out, reason: null });
      return out;
    } catch (e) {
      const reason = e instanceof DataStoreError ? `STORE_${e.kind}` : 'ERROR';
      this.d.log?.error(`Data validation of a restore run could not be recorded (${reason}): ${redactSensitive(e instanceof Error ? e.message : String(e))}`);
      await this.emitData({ ...base, type: 'failed', validation: null, reason });
      if (rethrow) throw e;
      return null;
    }
  }

  /** Explicit, audited, NEW immutable data-validation attempt of the RETAINED scratch database of a COMPLETED run of this process. */
  async validateDataRun(runId: string, actorId: string | null): Promise<DataValidationRecord> {
    const reject = async (code: RestoreErrorCode, message: string, rec?: RestoreRunRecord): Promise<never> => {
      await this.emitData({ type: 'rejected', runId, backupId: rec?.backupId ?? 'unknown', actorId, trigger: 'MANUAL', validation: null, reason: code });
      throw new RestoreRunError(code, message);
    };
    if (!this.d.dataValidator) return reject('DATA_VALIDATION_NOT_ALLOWED', 'Data validation is not enabled.');
    const rec = await this.d.store.readRun(runId);
    if (this.active.has(runId) || isActiveStatus(rec.status) || this.cleaning.has(runId) || this.validating.has(runId)) return reject('RUN_ACTIVE', 'This restore rehearsal is still running or being changed.', rec);
    if (rec.status !== 'COMPLETED' || rec.scratch.state !== 'PRESENT' || !rec.scratch.name) return reject('VALIDATION_NOT_ALLOWED', 'Only a COMPLETED restore run whose scratch database was retained (retainDatabase) can be data-validated again. A removed database cannot be inspected.', rec);
    const handle = this.handles.get(runId);
    if (!handle) return reject('VALIDATION_NOT_ALLOWED', 'The restore environment instance that created this scratch database is gone (the server restarted), so it can no longer be proven to be ours and is not inspected.', rec);
    this.validating.add(runId);
    try {
      let env: RestoreEnvironment;
      try { env = await this.d.openEnvironment(); } catch (e) { return await reject('ENVIRONMENT_NOT_SAFE', e instanceof RestoreEnvError ? `The disposable environment could not be proven safe (${e.code}). Nothing was inspected.` : 'The disposable environment could not be proven safe.', rec); }
      const out = await this.runDataValidation(rec, env, handle, 'MANUAL', actorId, undefined, true);
      if (!out) throw new RestoreRunError('INTERNAL_ERROR', 'The data validation result could not be recorded.');
      return out;
    } catch (e) {
      if (e instanceof DataStoreError && e.kind === 'LIMIT') throw new RestoreRunError('DATA_VALIDATION_LIMIT', e.message);
      throw e;
    } finally { this.validating.delete(runId); }
  }


  // ------------------------------------------------------------------------------------------ application compatibility (09DBD)
  private async emitCompat(e: CompatEvent): Promise<void> {
    try { await this.d.onCompatEvent?.(e); } catch (err) { this.d.log?.warn(`Compatibility event handler failed: ${redactSensitive(err instanceof Error ? err.message : String(err))}`); }
  }

  /** One application-compatibility validation of the scratch database of `rec`. Never changes the run record or any earlier validation. Returns null when it could not be stored. */
  private async runCompat(rec: RestoreRunRecord, env: RestoreEnvironment, handle: RestoreDatabase, trigger: ValidationTrigger, actorId: string | null, signal: AbortSignal | undefined, rethrow: boolean): Promise<CompatRecord | null> {
    const v = this.d.compatValidator; if (!v) return null;
    const base = { runId: rec.runId, backupId: rec.backupId, actorId, trigger };
    await this.emitCompat({ ...base, type: 'started', validation: null, reason: null });
    try {
      const out = await v.validate({ runId: rec.runId, backupId: rec.backupId, trigger, requestedBy: actorId, env, handle, signal });
      await this.emitCompat({ ...base, type: out.overall === 'PASSED' || out.overall === 'INCONCLUSIVE' ? 'completed' : 'failed', validation: out, reason: null });
      return out;
    } catch (e) {
      const reason = e instanceof CompatStoreError ? `STORE_${e.kind}` : 'ERROR';
      this.d.log?.error(`Compatibility validation of a restore run could not be recorded (${reason}): ${redactSensitive(e instanceof Error ? e.message : String(e))}`);
      await this.emitCompat({ ...base, type: 'failed', validation: null, reason });
      if (rethrow) throw e;
      return null;
    }
  }

  /** Explicit, audited, NEW immutable compatibility attempt on the RETAINED scratch database of a COMPLETED run of this process. */
  async validateCompatRun(runId: string, actorId: string | null): Promise<CompatRecord> {
    const reject = async (code: RestoreErrorCode, message: string, rec?: RestoreRunRecord): Promise<never> => {
      await this.emitCompat({ type: 'rejected', runId, backupId: rec?.backupId ?? 'unknown', actorId, trigger: 'MANUAL', validation: null, reason: code });
      throw new RestoreRunError(code, message);
    };
    if (!this.d.compatValidator) return reject('COMPAT_NOT_ALLOWED', 'Application-compatibility validation is not enabled.');
    const rec = await this.d.store.readRun(runId);
    if (this.active.has(runId) || isActiveStatus(rec.status) || this.cleaning.has(runId) || this.validating.has(runId)) return reject('RUN_ACTIVE', 'This restore rehearsal is still running or being changed.', rec);
    if (rec.status !== 'COMPLETED' || rec.scratch.state !== 'PRESENT' || !rec.scratch.name) return reject('COMPAT_NOT_ALLOWED', 'Only a COMPLETED restore run whose scratch database was retained (retainDatabase) can be checked for application compatibility again. A removed database cannot be used.', rec);
    const handle = this.handles.get(runId);
    if (!handle) return reject('COMPAT_NOT_ALLOWED', 'The restore environment instance that created this scratch database is gone (the server restarted), so it can no longer be proven to be ours and the application is not started against it.', rec);
    this.validating.add(runId);
    try {
      let env: RestoreEnvironment;
      try { env = await this.d.openEnvironment(); } catch (e) { return await reject('ENVIRONMENT_NOT_SAFE', e instanceof RestoreEnvError ? `The disposable environment could not be proven safe (${e.code}). Nothing was started.` : 'The disposable environment could not be proven safe.', rec); }
      const out = await this.runCompat(rec, env, handle, 'MANUAL', actorId, undefined, true);
      if (!out) throw new RestoreRunError('INTERNAL_ERROR', 'The compatibility result could not be recorded.');
      return out;
    } catch (e) {
      if (e instanceof CompatStoreError && e.kind === 'LIMIT') throw new RestoreRunError('COMPAT_LIMIT', e.message);
      throw e;
    } finally { this.validating.delete(runId); }
  }

  // ------------------------------------------------------------------------------------------ explicit cleanup
  /**
   * Drops the scratch database of a finished run — only through the harness, only if this process's harness instance created it and the server-side
   * ownership comment still matches. Anything else leaves the run CLEANUP_PENDING with the refusal recorded. Returns the record as it now stands.
   */
  async cleanup(runId: string): Promise<RestoreRunRecord> {
    const rec = await this.d.store.readRun(runId);
    if (this.active.has(runId) || isActiveStatus(rec.status) || this.cleaning.has(runId) || this.validating.has(runId)) throw new RestoreRunError('RUN_ACTIVE', 'This restore rehearsal is still running; its scratch database cannot be removed yet.');
    if (rec.status === 'CLEANED' || rec.scratch.state === 'DROPPED' || rec.scratch.state === 'NOT_CREATED') return rec;
    if (!rec.scratch.name) throw new RestoreRunError('SCRATCH_UNKNOWN', 'The interrupted run did not record which scratch database it created, so nothing can be dropped by name. Reset the disposable server (docker compose … down -v).');
    this.cleaning.add(runId);
    try {
      const env = await this.d.openEnvironment(); // throws RestoreEnvError: not configured / not proven disposable -> nothing is dropped
      return await this.dropAndRecord(runId, env, this.handles.get(runId) ?? rec.scratch.name);
    } finally { this.cleaning.delete(runId); }
  }

  private async dropAndRecord(runId: string, env: RestoreEnvironment, target: RestoreDatabase | string): Promise<RestoreRunRecord> {
    const t = this.now().toISOString();
    let rec = await this.d.store.update(runId, (r) => ({ ...r, status: 'CLEANUP_PENDING', stage: 'CLEANUP', cleanup: { ...r.cleanup, attempts: r.cleanup.attempts + 1, lastAttemptAt: t } }));
    if (rec.cleanup.attempts === 1) await this.emit('cleanup_pending', rec);
    try {
      await env.harness.dropDatabase(target); // refuses (CLEANUP_REFUSED) unless this harness instance created it and the server-side ownership comment matches
      rec = await this.d.store.update(runId, (r) => ({ ...r, status: 'CLEANED', stage: 'CLEANUP', scratch: { ...r.scratch, state: 'DROPPED', droppedAt: this.now().toISOString() }, cleanup: { ...r.cleanup, lastErrorCode: null, lastErrorMessage: null, cleanedAt: this.now().toISOString() } }));
      this.handles.delete(runId);
      await this.emit('cleaned', rec);
    } catch (e) {
      const code = e instanceof RestoreEnvError ? e.code : 'CLEANUP_FAILED';
      const message = e instanceof RestoreEnvError ? redact(e.message) : 'The scratch database could not be dropped.';
      rec = await this.d.store.update(runId, (r) => ({ ...r, cleanup: { ...r.cleanup, lastErrorCode: code, lastErrorMessage: message.slice(0, 300) } })).catch(() => rec);
      await this.emit('cleanup_failed', rec);
    }
    return rec;
  }

  // ------------------------------------------------------------------------------------------ the pipeline
  private async execute(rec: RestoreRunRecord, controller: AbortController, lock: { touch: () => Promise<void>; release: () => Promise<void> }): Promise<void> {
    const d = this.d; const runId = rec.runId; const secrets: string[] = [d.store.root, d.storage.root];
    let beat: NodeJS.Timeout | null = null;
    let workDir = '';
    let env: RestoreEnvironment | null = null;
    let handle: RestoreDatabase | null = null;
    let verification: RestoreVerificationFacts | null = null;
    let compatibility: RestoreCompatibilityFacts | null = null;
    let restoreOptions: RestoreOptionsRecord | null = null;
    let execution: RestoreExecutionFacts | null = null;
    let terminal: Terminal | null = null;
    let finalRec: RestoreRunRecord | null = null;
    const progress = async (stage: RestoreStage, extra: Partial<RestoreRunRecord> = {}) => { await d.store.update(runId, (r) => ({ ...r, stage, ...extra })); };
    const shutdownCheck = () => { if (controller.signal.aborted) throw new ShutdownSignal(); };
    try {
      const started = this.now().toISOString();
      await d.store.update(runId, (r) => ({ ...r, status: 'RUNNING', startedAt: started, heartbeatAt: started, stage: 'ENVIRONMENT' }));
      workDir = await d.store.makeWorkDir(runId); secrets.push(workDir);
      beat = setInterval(() => { void lock.touch(); void d.store.heartbeat(runId, this.now()); }, Math.max(50, this.cfg.heartbeatMs));
      beat.unref?.();
      try {
        // ---- 1. environment (09DA): config + tools + proof the server is disposable. Nothing destructive exists yet.
        env = await d.openEnvironment();
        secrets.push(...env.config.secrets);
        shutdownCheck();

        // ---- 2. verification (09CB, inline)
        await progress('VERIFICATION');
        const backupId = rec.backupId;
        const dumpPath = resolvePath(d.archivePathOf?.(backupId) ?? d.storage.dumpPathOf(backupId)); secrets.push(dumpPath);
        const vSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(d.verifyCfg.timeoutMs)]);
        const vctx: VerifyContext = { runId, targetId: backupId, signal: vSignal, workDir, now: this.now, addSecret: (s) => { if (s) secrets.push(s); } };
        const vStart = this.now();
        let outcome: EngineOutcome;
        try {
          outcome = await verifyDbBackup({ storage: d.storage, cfg: { ...d.verifyCfg, pgRestorePath: env.config.pgRestorePath }, spawnFn: d.spawnFn, baseEnv: d.baseEnv, secrets: () => [...env!.config.secrets] }, backupId, vctx, dumpPath);
        } catch (e) {
          if (e instanceof AbortedError) { if (controller.signal.aborted) throw new ShutdownSignal(); throw new RestoreRunError('VERIFICATION_TIMEOUT', 'Verifying the backup did not finish in time. Nothing was restored.'); }
          throw e;
        }
        const det = outcome.details as Record<string, unknown>;
        const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
        const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
        verification = {
          outcome: outcome.outcome, failureCodes: outcome.failures.map((f) => f.code).slice(0, 10), checksumSha256: outcome.binding?.checksumSha256 ?? null, archiveBytes: num(det.archiveBytes),
          tocEntries: num(det.tocEntries), dumpedByVersion: str(det.dumpedByVersion), dumpedFromVersion: str(det.dumpedFromVersion), pgRestoreVersion: str(det.pgRestoreVersion), durationMs: Math.max(0, this.now().getTime() - vStart.getTime()),
        };
        await progress('VERIFICATION', { verification });
        const allPassed = outcome.checks.length > 0 && outcome.checks.every((c) => c.status === 'PASSED');
        if (outcome.outcome === 'VERIFICATION_FAILED' || outcome.failures.length > 0) throw new RestoreRunError('VERIFICATION_FAILED', `The backup did not pass verification (${verification.failureCodes.join(', ') || 'unknown'}). Nothing was restored.`);
        if (outcome.checks.some((c) => c.code === 'CHECKSUM' && c.status === 'SKIPPED')) throw new RestoreRunError('BACKUP_NOT_CHECKSUMMED', 'This backup has no checksum, so it cannot be verified and will not be restored.');
        if (outcome.outcome !== 'VERIFIED' || !allPassed || !outcome.binding) throw new RestoreRunError('VERIFICATION_NOT_VERIFIED', 'The backup could not be confirmed as verified. Nothing was restored.');
        shutdownCheck();

        // ---- 3. compatibility (09DA)
        await progress('COMPATIBILITY');
        const verdict = assessCompatibility({ dumpedByMajor: majorOfVersion(verification.dumpedByVersion), dumpedFromMajor: majorOfVersion(verification.dumpedFromVersion), pgRestoreMajor: env.pgRestoreMajor, psqlMajor: env.psqlMajor, targetServerMajor: env.harness.serverMajor });
        compatibility = { verdict: verdict.verdict, findings: verdict.findings.map((f) => ({ code: f.code, level: f.level })), targetServerMajor: env.harness.serverMajor, pgRestoreMajor: env.pgRestoreMajor };
        await progress('COMPATIBILITY', { compatibility });
        if (verdict.verdict === 'INCOMPATIBLE') throw new RestoreRunError('COMPATIBILITY_BLOCKED', `The archive and the disposable environment are not compatible (${verdict.findings.filter((f) => f.level === 'BLOCK').map((f) => f.code).join(', ')}). Nothing was restored.`);
        if (verdict.verdict === 'INCONCLUSIVE') throw new RestoreRunError('COMPATIBILITY_INCONCLUSIVE', `Compatibility could not be established (${verdict.findings.filter((f) => f.level === 'UNKNOWN').map((f) => f.code).join(', ')}). Nothing was restored.`);

        // ---- 4. immutability: the file now must be the one verification examined
        const before = await openRegularFile(dumpPath).catch((e: unknown) => { throw new RestoreRunError(e instanceof IntegrityError && e.kind === 'MISSING' ? 'BACKUP_NOT_FOUND' : 'BACKUP_UNREADABLE', 'The backup file is no longer available.'); });
        await before.fh.close().catch(() => undefined);
        const b = outcome.binding;
        if (before.size !== b.fileBytes || Math.trunc(before.mtimeMs) !== b.fileMtimeMs || (b.fileCtimeMs != null && Math.trunc(before.ctimeMs) !== b.fileCtimeMs)) throw new RestoreRunError('BACKUP_CHANGED', 'The backup file changed after it was verified. Nothing was restored.');
        shutdownCheck();

        // ---- 5. scratch database, through the harness only
        await progress('CREATE_DATABASE', { scratch: { name: null, state: 'CREATING', createdAt: null, droppedAt: null } });
        try { handle = await env.harness.createDatabase(); } catch (e) {
          await progress('CREATE_DATABASE', { scratch: { name: null, state: 'NOT_CREATED', createdAt: null, droppedAt: null } }).catch(() => undefined);
          throw new RestoreRunError('SCRATCH_CREATE_FAILED', e instanceof RestoreEnvError ? `The scratch database could not be created (${e.code}).` : 'The scratch database could not be created.');
        }
        this.handles.set(runId, handle);
        await progress('CREATE_DATABASE', { scratch: { name: handle.name, state: 'PRESENT', createdAt: handle.createdAt, droppedAt: null } });
        shutdownCheck();

        // ---- 6. pg_restore (once; no retry)
        const roleSnapshot = await d.storage.readRoleSnapshot(rec.backupId);
        let preserveRolesOwnershipAcl = false;
        if (roleSnapshot) {
          if (!env.harness.prepareRoleSnapshot) throw new RestoreRunError('ROLE_PROVISION_UNAVAILABLE', 'Source role evidence exists but the disposable harness cannot safely reconstruct roles. Nothing was restored.');
          await env.harness.prepareRoleSnapshot(roleSnapshot);
          preserveRolesOwnershipAcl = true;
        }
        const inv = buildPgRestoreArgs(env.config, handle.name, dumpPath, { preserveRolesOwnershipAcl }); // refuses anything but a harness-issued name
        const childEnv = buildRestoreChildEnv(env.harness.libpqEnvFor(handle), handle.name, workDir); // harness-issued libpq variables only
        restoreOptions = inv.recorded;
        await progress('PG_RESTORE', { restoreOptions });
        const res = await runPgRestore({ file: env.config.pgRestorePath, args: inv.args, env: childEnv, cwd: workDir, timeoutMs: env.config.timeoutMs, killGraceMs: this.cfg.killGraceMs, signal: controller.signal, maxOutputBytes: this.cfg.maxOutputBytes }, d.spawnFn);
        const classified = res.exitCode !== 0 || res.signal ? classifyPgRestoreError(res.stderrTail) : null;
        execution = {
          exitCode: res.exitCode, signal: res.signal, durationMs: res.durationMs, timedOut: res.timedOut, outputBytes: res.outputBytes, errorClass: classified?.errorClass ?? null,
          diagnostics: sanitizeRestoreStderr(res.stderrTail, secrets), pgRestoreVersion: verification.pgRestoreVersion,
        };

        // ---- 7. outcome. COMPLETED only for a normal exit with an unchanged archive.
        if (res.spawnError) terminal = failed('PG_RESTORE_NOT_STARTED', 'pg_restore could not be started. Nothing was restored.');
        else if (res.aborted) terminal = { outcome: 'INTERRUPTED', failureCode: null, message: null, interruptedReason: 'The server was shutting down while pg_restore was running. pg_restore was stopped and the run did not finish. It is NOT a success.' };
        else if (res.timedOut) terminal = failed('PG_RESTORE_TIMEOUT', `pg_restore did not finish within ${Math.max(1, Math.round(env.config.timeoutMs / 1000))} second(s) and was stopped (RESTORE_TEST_TIMEOUT_MS). The restore is not complete.`);
        else if (res.outputLimit) terminal = failed('PG_RESTORE_OUTPUT_LIMIT', 'pg_restore produced more output than the limit and was stopped. The restore is not complete.');
        else if (res.signal) terminal = failed('PG_RESTORE_KILLED', 'pg_restore was stopped by a signal before it finished. The restore is not complete.');
        else if (res.exitCode !== 0) terminal = failed('PG_RESTORE_FAILED', `pg_restore failed (exit code ${res.exitCode}). ${classified!.message}`);
        else if (!(await stillSameFile(dumpPath, before))) terminal = failed('BACKUP_CHANGED', 'The backup file changed while it was being restored. The result cannot be trusted.');
        else terminal = { outcome: 'COMPLETED', failureCode: null, message: null, interruptedReason: null };
      } catch (e) {
        terminal = this.toTerminal(e, controller, secrets);
      }
    } catch (e) {
      // the run could not even start or persist progress: no verdict beyond "not finished"
      this.d.log?.error(`Restore rehearsal could not proceed: ${redactSensitive(e instanceof Error ? e.message : String(e), secrets)}`);
      terminal = this.toTerminal(e, controller, secrets);
    }

    // ---- record the terminal state (the execution result first), then clean up
    const t = terminal ?? failed('INTERNAL_ERROR', 'The restore rehearsal ended unexpectedly.');
    try {
      finalRec = await d.store.update(runId, (r) => ({
        ...r, status: t.outcome, executionOutcome: t.outcome, stage: 'FINISHED', finishedAt: this.now().toISOString(), verification: verification ?? r.verification, compatibility: compatibility ?? r.compatibility, restoreOptions: restoreOptions ?? r.restoreOptions,
        execution: execution ?? r.execution, failureCode: t.failureCode, failureMessage: t.message === null ? null : this.safe(t.message, secrets), interruptedReason: t.interruptedReason,
      }));
    } catch (e) {
      // the outcome could not be stored: the run stays unfinished and will be reported INTERRUPTED; a success is never claimed without a record
      d.log?.error(`The restore result could not be stored: ${redactSensitive(e instanceof Error ? e.message : String(e), secrets)}`);
    }
    try {
      if (finalRec) await this.emit(t.outcome === 'COMPLETED' ? 'completed' : t.outcome === 'INTERRUPTED' ? 'interrupted' : 'failed', finalRec);
      // 09DBB: structural validation while the scratch database still exists. It is separate from the run record: whatever it finds, the
      // execution outcome above is final, and a validation problem never turns a COMPLETED run into anything else (nor into "recovery ready").
      if (finalRec && t.outcome === 'COMPLETED' && handle && env) {
        await this.runValidation(finalRec, env, handle, 'AUTO', rec.requestedBy, controller.signal, false);
        // 09DBC: data validation after the structural one, while the scratch database still exists; separate record, never changes the run outcome
        if (this.d.dataValidator) await this.runDataValidation(finalRec, env, handle, 'AUTO', rec.requestedBy, controller.signal, false);
        // 09DBD: application compatibility (isolated NestJS process) after the data validation, while the scratch database still exists; separate record
        if (this.d.compatValidator) await this.runCompat(finalRec, env, handle, 'AUTO', rec.requestedBy, controller.signal, false);
      }
      if (handle && env && (t.outcome !== 'COMPLETED' || rec.retainDatabase === false)) {
        if (finalRec) await this.dropAndRecord(runId, env, handle);
        else await env.harness.dropDatabase(handle).catch(() => undefined); // best effort: the unfinished record is recovered as INTERRUPTED
      }
    } catch (e) {
      d.log?.error(`Cleanup after the restore rehearsal failed: ${redactSensitive(e instanceof Error ? e.message : String(e), secrets)}`);
    } finally {
      if (beat) clearInterval(beat);
      await d.store.removeWorkDir(runId);
      await lock.release();
    }
  }

  private safe(text: string, secrets: string[]): string { return redactSensitive(redact(text, secrets), secrets, 400); }

  private toTerminal(e: unknown, controller: AbortController, secrets: string[]): Terminal {
    if (e instanceof ShutdownSignal || (e instanceof AbortedError && controller.signal.aborted)) {
      return { outcome: 'INTERRUPTED', failureCode: null, message: null, interruptedReason: 'The server was shutting down before this restore rehearsal finished. It is NOT a success.' };
    }
    if (e instanceof RestoreRunError) return failed(e.code, e.message);
    if (e instanceof RestoreEnvError) {
      if (e.code === 'TOOL_MISSING' || e.code === 'TOOL_UNUSABLE' || e.code === 'TOOL_PATH_INVALID') return failed('TOOLS_UNAVAILABLE', `${e.code}: ${e.message}`);
      return failed('ENVIRONMENT_NOT_SAFE', `${e.code}: ${e.message} Nothing was restored.`);
    }
    if (e instanceof RestoreStoreError) return failed('INTERNAL_ERROR', 'The restore rehearsal could not be recorded. Nothing further was done.');
    this.d.log?.error(`Restore rehearsal failed unexpectedly: ${redactSensitive(e instanceof Error ? e.message : String(e), secrets)}`);
    return failed('INTERNAL_ERROR', 'The restore rehearsal failed because of an internal error.');
  }
}

function failed(code: RestoreErrorCode, message: string): Terminal { return { outcome: 'FAILED', failureCode: code, message, interruptedReason: null }; }
