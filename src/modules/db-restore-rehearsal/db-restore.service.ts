/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { existsSync, promises as fs } from 'node:fs';
import { join } from 'node:path';
import { RestoreEnvError, describeToolReport, discoverRestoreTools, redact, tryLoadRestoreEnvConfig } from '../../common/restore-env';
import { redactSensitive } from '../../common/integrity/archive-verification';
import { isChecksummed, normalizeIntegrity } from '../../common/integrity/archive-integrity';
import { AuditLogService } from '../rbac/audit-log.service';
import { DbBackupStorage } from '../db-backup/db-backup.storage';
import { resolveRoot } from '../db-backup/db-backup.util';
import { dbVerifyConfigFromEnv } from '../db-backup/db-backup.verify';
import { RestoreEnvironmentProvider } from './db-restore.environment';
import { DbRestoreRunner, RunnerBusyError } from './db-restore.runner';
import type { CompatEvent, DataValidationEvent, RestoreEvent, ValidationEvent } from './db-restore.runner';
import { RestoreCompatEngine } from './compat/compat.engine';
import { CompatStore, CompatStoreError } from './compat/compat.store';
import { COMPAT_SECTION_NAMES, compatSummary, publicCompatView } from './compat/compat.types';
import { computeRecoveryReadiness, readinessSummary } from './compat/compat.readiness';
import { RestoreDataValidationEngine } from './validation/data/db-data.engine';
import { DataStoreError, DataValidationStore } from './validation/data/db-data.store';
import { DATA_SECTION_NAMES, dataValidationSummary, publicDataValidationView } from './validation/data/db-data.types';
import { RestoreValidationEngine } from './validation/db-validate.engine';
import { ValidationStore, ValidationStoreError } from './validation/db-validate.store';
import { SECTION_NAMES, ValidationRequestError, parseValidationRequest, publicValidationView, validationSummary } from './validation/db-validate.types';
import { RestoreRunStore, RestoreStoreError } from './db-restore.store';
import { RestoreRunError, isValidRestoreRunId, parseCleanupRequest, parseStartRequest, publicRestoreView } from './db-restore.types';
import { CloudflareR2BackupStorage, r2ConfigFromEnv, sweepStaleRemoteWork } from '../backups/r2-backup.storage';
import type { BackupRemotePort } from '../backups/r2-backup.storage';
import type { RestoreRunRecord } from './db-restore.types';

/**
 * PHASE 09DBA — starts and reports restore rehearsals. The destination of a restore is never an input: it is always a scratch database created
 * by the 09DA harness from the RESTORE_TEST_* configuration. This service never reads DATABASE_URL and never injects Prisma.
 */
@Injectable()
export class DbRestoreRehearsalService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbRestoreRehearsalService.name);
  private readonly storage: DbBackupStorage;
  private readonly store: RestoreRunStore;
  private readonly provider: RestoreEnvironmentProvider;
  private readonly runner: DbRestoreRunner;
  private readonly vstore: ValidationStore;
  private readonly dstore: DataValidationStore;
  private readonly cstore: CompatStore;
  private readonly remoteStore: BackupRemotePort | undefined;
  private readonly remoteArchivePaths = new Map<string, string>();
  private scheduler: NodeJS.Timeout | null = null;

  constructor(private readonly auditLog: AuditLogService) {
    this.storage = new DbBackupStorage(resolveRoot());
    this.store = new RestoreRunStore(join(this.storage.root, '.restore-rehearsal'));
    this.provider = new RestoreEnvironmentProvider();
    this.vstore = new ValidationStore(this.store.root);
    this.dstore = new DataValidationStore(this.store.root);
    this.cstore = new CompatStore(this.store.root);
    const remote = r2ConfigFromEnv();
    this.remoteStore = remote ? new CloudflareR2BackupStorage(remote) : undefined;
    this.runner = new DbRestoreRunner({
      store: this.store, storage: this.storage, archivePathOf: (id) => this.remoteArchivePaths.get(id), openEnvironment: () => this.provider.open(), verifyCfg: dbVerifyConfigFromEnv(),
      validator: new RestoreValidationEngine({ store: this.vstore, archivePathOf: (id) => this.remoteArchivePaths.get(id) ?? this.storage.dumpPathOf(id), roleSnapshotOf: (id) => this.storage.readRoleSnapshot(id) }),
      dataValidator: new RestoreDataValidationEngine({ store: this.dstore, structuralStore: this.vstore, archivePathOf: (id) => this.remoteArchivePaths.get(id) ?? this.storage.dumpPathOf(id) }),
      compatValidator: new RestoreCompatEngine({ store: this.cstore, structuralStore: this.vstore, dataStore: this.dstore, childEntry: () => { const p = join(__dirname, 'compat', 'compat.child.js'); return existsSync(p) ? p : null; } }),
      onCompatEvent: (e) => this.auditCompat(e),
      onEvent: (e) => this.audit(e), onValidationEvent: (e) => this.auditValidation(e), onDataValidationEvent: (e) => this.auditDataValidation(e), log: { warn: (m) => this.logger.warn(m), error: (m) => this.logger.error(m) },
    });
  }

  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    if (process.env.NODE_ENV === 'production') {
      if (process.env.BACKUP_RESTORE_REHEARSAL_ENABLED !== 'true') throw new Error('Production requires BACKUP_RESTORE_REHEARSAL_ENABLED=true.');
      const cfg = tryLoadRestoreEnvConfig(process.env);
      if (!cfg.ok) throw new Error(`Invalid isolated Neon restore configuration (${cfg.code}): ${cfg.message}`);
      if (!this.remoteStore) throw new Error('Production restore rehearsals require the encrypted R2 backup source.');
    }
    try {
      await this.store.ensure();
      const r = await this.runner.recover();
      if (r.length) this.logger.warn(`Restore rehearsal recovery after restart: ${r.length} unfinished run(s) recorded as INTERRUPTED.`);
      await this.sweepRemoteRestoreWork();
      if (process.env.BACKUP_RESTORE_REHEARSAL_ENABLED === 'true') {
        this.scheduler = setInterval(() => void this.scheduleWeekly().catch((e) => this.logger.warn(`Scheduled restore rehearsal could not start: ${redactSensitive(e instanceof Error ? e.message : String(e))}`)), 10 * 60_000);
        this.scheduler.unref?.();
        void this.scheduleWeekly().catch((e) => this.logger.warn(`Scheduled restore rehearsal could not start: ${redactSensitive(e instanceof Error ? e.message : String(e))}`));
      }
    } catch (e) { this.logger.warn(`Restore rehearsal storage check at start-up failed: ${redactSensitive((e as Error)?.message ?? e)}`); }
  }
  async onModuleDestroy() {
    if (this.scheduler) clearInterval(this.scheduler);
    if (!this.runner.busy) return;
    this.runner.stop();
    await Promise.race([this.runner.idle(), new Promise((r) => setTimeout(r, 8000).unref?.())]);
  }

  /** Compatibility audit: ids, statuses, codes, counts and durations only — no test text, path, credential, connection string or tool output. */
  private async auditCompat(e: CompatEvent) {
    const v = e.validation;
    await this.record({ actorId: e.actorId, action: `db_restore_rehearsal.app_compat_${e.type}`, entityId: e.runId, after: {
      runId: e.runId, backupId: e.backupId, trigger: e.trigger, compatId: v?.compatId ?? null, attempt: v?.attempt ?? null, overall: v?.overall ?? null,
      sections: v ? Object.fromEntries(COMPAT_SECTION_NAMES.map((n) => [n, v.sections[n].status])) : null, processExitedNormally: v?.process.exitedNormally ?? null, databaseUnchanged: v?.database.unchanged ?? null,
      readOnlyEnforcement: v?.database.readOnlyEnforcement ?? null, passed: v ? COMPAT_SECTION_NAMES.reduce((n, k) => n + v.sections[k].counts.passed, 0) : null, failed: v ? COMPAT_SECTION_NAMES.reduce((n, k) => n + v.sections[k].counts.failed, 0) : null,
      skipped: v ? COMPAT_SECTION_NAMES.reduce((n, k) => n + v.sections[k].counts.skipped, 0) : null, failureCode: v?.failureCode ?? null, durationMs: v?.durationMs ?? null, reason: e.reason, fullyValidated: v?.fullyValidated ?? false, productionCompatibilityClaimed: false,
    } });
  }
  // ------------------------------------------------------------------------------------------ audit
  /** Audit payloads carry ids, states, codes and durations only: no host, user, password, connection string, path or raw tool output. */
  private async audit(e: RestoreEvent) {
    const r = e.run;
    await this.record({ actorId: r.requestedBy, action: `db_restore_rehearsal.${e.type}`, entityId: r.runId, after: {
      runId: r.runId, backupId: r.backupId, status: r.status, executionOutcome: r.executionOutcome, stage: r.stage, retainDatabase: r.retainDatabase, scratchDatabase: r.scratch.name, scratchState: r.scratch.state,
      failureCode: r.failureCode, interruptedReason: r.interruptedReason, errorClass: r.execution?.errorClass ?? null, exitCode: r.execution?.exitCode ?? null, durationMs: r.execution?.durationMs ?? null,
      cleanupAttempts: r.cleanup.attempts, cleanupErrorCode: r.cleanup.lastErrorCode, executionOnly: true, validated: false,
    } });
  }
  /** Validation audit: ids, statuses, codes, counts and durations only — no object list, SQL, credential, connection string or path. */
  private async auditValidation(e: ValidationEvent) {
    const v = e.validation;
    await this.record({ actorId: e.actorId, action: `db_restore_rehearsal.validation_${e.type}`, entityId: e.runId, after: {
      runId: e.runId, backupId: e.backupId, trigger: e.trigger, validationId: v?.validationId ?? null, attempt: v?.attempt ?? null, overall: v?.overall ?? null,
      sections: v ? Object.fromEntries(SECTION_NAMES.map((n) => [n, v.sections[n].status])) : null, databaseInspected: v?.databaseInspected ?? null,
      failureCode: v?.failureCode ?? null, durationMs: v?.durationMs ?? null, reason: e.reason, fullyValidated: v?.fullyValidated ?? false, recoveryReady: false,
    } });
  }
  /** Data-validation audit: ids, statuses, codes, counts and durations only — no table or constraint name, SQL, row value, credential, connection string or path. */
  private async auditDataValidation(e: DataValidationEvent) {
    const v = e.validation;
    await this.record({ actorId: e.actorId, action: `db_restore_rehearsal.data_validation_${e.type}`, entityId: e.runId, after: {
      runId: e.runId, backupId: e.backupId, trigger: e.trigger, dataValidationId: v?.dataValidationId ?? null, attempt: v?.attempt ?? null, overall: v?.overall ?? null,
      sections: v ? Object.fromEntries(DATA_SECTION_NAMES.map((n) => [n, v.sections[n].status])) : null, databaseInspected: v?.databaseInspected ?? null, inspectionCompleted: v?.inspectionCompleted ?? null,
      structuralOverall: v?.prerequisite.structuralOverall ?? null, readOnlyEnforcement: v?.readOnlyEnforcement ?? null, skippedChecks: v?.skipped.length ?? null, timedOutChecks: v?.timedOut.length ?? null,
      failureCode: v?.failureCode ?? null, durationMs: v?.durationMs ?? null, reason: e.reason, fullyValidated: v?.fullyValidated ?? false, recoveryReady: false,
    } });
  }
  private async record(entry: { actorId: string | null; action: string; entityId: string; after?: unknown }) {
    try { await this.auditLog.record({ ...entry, module: 'db-restore-rehearsal' }); }
    catch (err) { this.logger.warn(`Audit write failed (${entry.action}): ${redactSensitive(err instanceof Error ? err.message : String(err))}`); }
  }

  // ------------------------------------------------------------------------------------------ errors
  private mapError(e: unknown): never {
    if (e instanceof RestoreRunError) {
      const body = { message: e.message, code: e.code, ...(e.envCode ? { environmentCode: e.envCode } : {}) };
      switch (e.code) {
        case 'REQUEST_INVALID': case 'CONFIRMATION_REQUIRED': throw new BadRequestException(body);
        case 'BACKUP_NOT_FOUND': case 'RUN_NOT_FOUND': case 'VALIDATION_NOT_FOUND': case 'DATA_VALIDATION_NOT_FOUND': case 'COMPAT_NOT_FOUND': throw new NotFoundException(body);
        case 'BACKUP_NOT_COMPLETE': case 'BACKUP_NOT_CHECKSUMMED': case 'BACKUP_NOT_ELIGIBLE': case 'BACKUP_UNREADABLE': case 'RUN_UNREADABLE': throw new UnprocessableEntityException(body);
        case 'RUN_ACTIVE': case 'VALIDATION_NOT_ALLOWED': case 'VALIDATION_LIMIT': case 'DATA_VALIDATION_NOT_ALLOWED': case 'DATA_VALIDATION_LIMIT': case 'COMPAT_NOT_ALLOWED': case 'COMPAT_LIMIT': case 'NOTHING_TO_CLEAN': case 'SCRATCH_UNKNOWN': case 'CLEANUP_REFUSED': case 'CLEANUP_FAILED': throw new ConflictException(body);
        default: throw new ServiceUnavailableException(body);
      }
    }
    if (e instanceof ValidationRequestError) throw new BadRequestException({ message: e.message, code: e.code });
    if (e instanceof ValidationStoreError) {
      if (e.kind === 'NOT_FOUND') throw new NotFoundException({ message: e.message, code: 'VALIDATION_NOT_FOUND' });
      if (e.kind === 'LIMIT') throw new ConflictException({ message: e.message, code: 'VALIDATION_LIMIT' });
      if (e.kind === 'UNREADABLE') throw new UnprocessableEntityException({ message: e.message, code: 'VALIDATION_UNREADABLE' });
      throw new ServiceUnavailableException({ message: e.message, code: 'STORAGE_UNAVAILABLE' });
    }
    if (e instanceof DataStoreError) {
      if (e.kind === 'NOT_FOUND') throw new NotFoundException({ message: e.message, code: 'DATA_VALIDATION_NOT_FOUND' });
      if (e.kind === 'LIMIT') throw new ConflictException({ message: e.message, code: 'DATA_VALIDATION_LIMIT' });
      if (e.kind === 'UNREADABLE') throw new UnprocessableEntityException({ message: e.message, code: 'DATA_VALIDATION_UNREADABLE' });
      throw new ServiceUnavailableException({ message: e.message, code: 'STORAGE_UNAVAILABLE' });
    }
    if (e instanceof CompatStoreError) {
      if (e.kind === 'NOT_FOUND') throw new NotFoundException({ message: e.message, code: 'COMPAT_NOT_FOUND' });
      if (e.kind === 'LIMIT') throw new ConflictException({ message: e.message, code: 'COMPAT_LIMIT' });
      if (e.kind === 'UNREADABLE') throw new UnprocessableEntityException({ message: e.message, code: 'COMPAT_UNREADABLE' });
      throw new ServiceUnavailableException({ message: e.message, code: 'STORAGE_UNAVAILABLE' });
    }
    if (e instanceof RunnerBusyError) throw new ConflictException({ message: e.message, code: e.kind, runId: e.existingRunId });
    if (e instanceof RestoreStoreError) {
      if (e.kind === 'NOT_FOUND') throw new NotFoundException({ message: e.message, code: 'RUN_NOT_FOUND' });
      if (e.kind === 'LOCKED') throw new ConflictException({ message: e.message, code: 'ALREADY_RUNNING', runId: e.existingRunId });
      if (e.kind === 'UNREADABLE') throw new UnprocessableEntityException({ message: e.message, code: 'RUN_UNREADABLE' });
      throw new ServiceUnavailableException({ message: e.message, code: 'STORAGE_UNAVAILABLE' });
    }
    if (e instanceof RestoreEnvError) throw new ServiceUnavailableException({ message: e.message, code: 'ENVIRONMENT_NOT_SAFE', environmentCode: e.code });
    if (e instanceof BadRequestException || e instanceof NotFoundException || e instanceof ConflictException || e instanceof UnprocessableEntityException || e instanceof ServiceUnavailableException) throw e;
    this.logger.error(`Restore rehearsal request failed: ${redactSensitive(e instanceof Error ? e.message : String(e))}`);
    throw new ServiceUnavailableException({ message: 'The restore rehearsal request could not be completed.', code: 'INTERNAL_ERROR' });
  }

  // ------------------------------------------------------------------------------------------ routes
  /** Readiness: configuration verdict + tool versions. No connection is made, and nothing secret or path-like is returned. */
  async health() {
    const out: Record<string, unknown> = { phase: '09DBA', executionOnly: true, running: this.runner.busy };
    const cfg = tryLoadRestoreEnvConfig(process.env);
    if (!cfg.ok) return { ...out, configured: false, code: cfg.code, message: cfg.message, tools: null };
    let tools: Record<string, unknown> | null = null;
    try { tools = describeToolReport(await discoverRestoreTools(cfg.config)); } catch { tools = null; }
    return { ...out, configured: true, code: null, message: null, timeoutMs: cfg.config.timeoutMs, tools };
  }

  async start(body: unknown, actorId: string) {
    let backupId: string | null = null;
    try {
      const req = parseStartRequest(body); backupId = req.backupId;
      // fail fast, without creating a run, when the disposable environment is not configured at all (pure check, no connection)
      const cfg = tryLoadRestoreEnvConfig(process.env);
      if (!cfg.ok) throw new ServiceUnavailableException({ message: cfg.message, code: 'ENVIRONMENT_NOT_SAFE', environmentCode: cfg.code });
      return publicRestoreView(await this.startFromBackup(req.backupId, actorId, req.retainDatabase));
    } catch (e) {
      if (!(e instanceof RunnerBusyError)) await this.record({ actorId, action: 'db_restore_rehearsal.rejected', entityId: backupId ?? 'db-restore-rehearsal', after: { backupId, reason: e instanceof RestoreRunError ? e.code : e instanceof RestoreEnvError ? e.code : e instanceof ServiceUnavailableException ? 'ENVIRONMENT_NOT_SAFE' : 'ERROR', message: e instanceof Error ? redact(e.message).slice(0, 300) : 'error' } });
      return this.mapError(e);
    }
  }

  private async startFromBackup(backupId: string, actorId: string | null, retainDatabase: boolean) {
    let downloaded: string | null = null;
    if (this.remoteStore) {
      const fileName = `${backupId}.dump`;
      const workDir = join(this.storage.root, '.remote-restore-work', backupId);
      const result = await this.remoteStore.downloadVerified(fileName, workDir);
      if (result.manifest.backupId !== backupId) { await fs.unlink(result.file).catch(() => undefined); throw new RestoreRunError('BACKUP_UNREADABLE', 'The remote backup id does not match its local record.'); }
      downloaded = result.file;
      this.remoteArchivePaths.set(backupId, downloaded);
    }
    try {
      const rec = await this.runner.start(backupId, actorId, { retainDatabase });
      if (downloaded) {
        const path = downloaded; const id = backupId;
        void this.runner.idle().then(async () => {
          const finished = await this.store.readRun(rec.runId).catch(() => null);
          if (!finished?.retainDatabase || finished.status === 'CLEANED') { await fs.unlink(path).catch(() => undefined); this.remoteArchivePaths.delete(id); }
        });
      }
      return rec;
    } catch (e) {
      if (downloaded) { await fs.unlink(downloaded).catch(() => undefined); this.remoteArchivePaths.delete(backupId); }
      throw e;
    }
  }

  private async scheduleWeekly() {
    if (process.env.NODE_ENV === 'test' || process.env.BACKUP_RESTORE_REHEARSAL_ENABLED !== 'true' || this.runner.busy) return;
    const now = new Date(); const hour = Number(process.env.BACKUP_RESTORE_REHEARSAL_UTC_HOUR ?? '22');
    const day = Number(process.env.BACKUP_RESTORE_REHEARSAL_UTC_DAY ?? '0');
    if (now.getUTCDay() !== (Number.isInteger(day) && day >= 0 && day <= 6 ? day : 0) || now.getUTCHours() < (Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 22)) return;
    const weekStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - now.getUTCDay())).toISOString();
    const recent = await this.store.listRuns(1, 100);
    const scheduled = recent.items.filter((r) => r.requestedBy === null && r.createdAt >= weekStart).sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    if (scheduled.some((r) => r.status === 'QUEUED' || r.status === 'RUNNING' || r.status === 'COMPLETED')) return;
    const retryLimit = Math.max(0, Math.min(5, Number(process.env.BACKUP_RESTORE_REHEARSAL_RETRY_LIMIT ?? '1') || 0));
    if (scheduled.length > retryLimit) return;
    if (scheduled[0]?.status === 'FAILED' && Date.now() - Date.parse(scheduled[0].finishedAt ?? scheduled[0].createdAt) < Math.max(10, Number(process.env.BACKUP_RESTORE_REHEARSAL_RETRY_MINUTES ?? '120')) * 60_000) return;
    const jobs = await this.storage.listJobs(1, 100);
    const latest = jobs.items.find((r) => r.scheduleType === 'WEEKLY' && r.createdAt >= weekStart && r.status === 'COMPLETED' && r.complete && isChecksummed(normalizeIntegrity(r.integrity)) && r.integrity.checksum.bytes === r.sizeBytes);
    if (!latest) { this.logger.warn('Weekly restore rehearsal skipped: no completed checksummed backup is available.'); return; }
    await this.startFromBackup(latest.id, null, false);
  }

  private async sweepRemoteRestoreWork() {
    await sweepStaleRemoteWork(this.storage.root);
  }

  async list(page = 1, limit = 10) {
    try {
      await this.runner.recover();
      const r = await this.store.listRuns(page, limit);
      const items = await Promise.all(r.items.map((x) => this.withValidation(x)));
      return { items, total: r.total, unreadable: r.unreadable, page: Math.max(page, 1), limit: Math.min(Math.max(limit, 1), 100), running: this.runner.busy };
    } catch (e) { return this.mapError(e); }
  }

  async get(runId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try { await this.runner.recover(); return await this.withValidation(await this.store.readRun(runId)); } catch (e) { return this.mapError(e); }
  }

  /** The 09DBA view, unchanged, plus the separate structural-validation summary. `validated`/`recoveryReady` keep their 09DBA meaning (false). */
  private async withValidation(rec: RestoreRunRecord) {
    let summary: ReturnType<typeof validationSummary> = validationSummary(null);
    try { const l = await this.vstore.latest(rec.runId); summary = validationSummary(l.record, l.attempts); } catch { summary = { ...validationSummary(null), status: 'NOT_RUN' as const, note: 'The validation record of this run could not be read.' } as ReturnType<typeof validationSummary>; }
    let data = dataValidationSummary(null);
    try { const l = await this.dstore.latest(rec.runId); data = dataValidationSummary(l.record, l.attempts); } catch { data = { ...dataValidationSummary(null), note: 'The data validation record of this run could not be read.' }; }
    let compat: ReturnType<typeof compatSummary> = compatSummary(null);
    try { const l = await this.cstore.latest(rec.runId); compat = compatSummary(l.record, l.attempts); } catch { compat = { ...compatSummary(null), note: 'The compatibility record of this run could not be read.' } as ReturnType<typeof compatSummary>; }
    let readiness: ReturnType<typeof readinessSummary> | null = null;
    try { readiness = readinessSummary(await this.buildReport(rec)); } catch { readiness = null; }
    // `validated` / `recoveryReady` keep their 09DBA meaning (false); the derived, conservative classification is a SEPARATE field
    return { ...publicRestoreView(rec), structuralValidation: summary, dataValidation: data, applicationCompatibility: compat, recoveryReadiness: readiness };
  }

  // ------------------------------------------------------------------------------------------ validation (09DBB)
  async latestValidation(runId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try {
      await this.store.readRun(runId);
      const l = await this.vstore.latest(runId);
      if (!l.record) throw new NotFoundException({ message: 'No structural validation has been recorded for this restore run.', code: 'VALIDATION_NOT_FOUND' });
      return { ...publicValidationView(l.record), attempts: l.attempts };
    } catch (e) { return this.mapError(e); }
  }
  async listValidations(runId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try { await this.store.readRun(runId); const all = await this.vstore.list(runId); return { runId, items: all.map(publicValidationView).reverse(), total: all.length }; } catch (e) { return this.mapError(e); }
  }
  /** Inspects the retained scratch database of a COMPLETED run again. Read-only on the database; stores a NEW attempt. */
  async validate(runId: string, body: unknown, actorId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try {
      try { parseValidationRequest(body); } catch (e) { await this.auditValidation({ type: 'rejected', runId, backupId: 'unknown', actorId, trigger: 'MANUAL', validation: null, reason: e instanceof ValidationRequestError ? e.code : 'REQUEST_INVALID' }); throw e; }
      const out = await this.runner.validateRun(runId, actorId); // audits started/completed/failed/rejected itself
      return publicValidationView(out);
    } catch (e) { return this.mapError(e); }
  }

  // ------------------------------------------------------------------------------------------ data validation (09DBC)
  async latestDataValidation(runId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try {
      await this.store.readRun(runId);
      const l = await this.dstore.latest(runId);
      if (!l.record) throw new NotFoundException({ message: 'No data validation has been recorded for this restore run.', code: 'DATA_VALIDATION_NOT_FOUND' });
      return { ...publicDataValidationView(l.record), attempts: l.attempts };
    } catch (e) { return this.mapError(e); }
  }
  async listDataValidations(runId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try { await this.store.readRun(runId); const all = await this.dstore.list(runId); return { runId, items: all.map(publicDataValidationView).reverse(), total: all.length }; } catch (e) { return this.mapError(e); }
  }
  /** Inspects the retained scratch database again (read-only on the database); stores a NEW immutable attempt. The body only confirms. */
  async dataValidate(runId: string, body: unknown, actorId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try {
      try { parseValidationRequest(body); } catch (e) { await this.auditDataValidation({ type: 'rejected', runId, backupId: 'unknown', actorId, trigger: 'MANUAL', validation: null, reason: e instanceof ValidationRequestError ? e.code : 'REQUEST_INVALID' }); throw e; }
      const out = await this.runner.validateDataRun(runId, actorId); // audits started/completed/failed/rejected itself
      return publicDataValidationView(out);
    } catch (e) { return this.mapError(e); }
  }

  // ------------------------------------------------------------------------------------------ application compatibility + recovery report (09DBD)
  async latestCompat(runId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try {
      await this.store.readRun(runId);
      const l = await this.cstore.latest(runId);
      if (!l.record) throw new NotFoundException({ message: 'No application-compatibility validation has been recorded for this restore run.', code: 'COMPAT_NOT_FOUND' });
      return { ...publicCompatView(l.record), attempts: l.attempts };
    } catch (e) { return this.mapError(e); }
  }
  async listCompat(runId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try { await this.store.readRun(runId); const all = await this.cstore.list(runId); return { runId, items: all.map(publicCompatView).reverse(), total: all.length }; } catch (e) { return this.mapError(e); }
  }
  /** Starts the isolated application against the RETAINED scratch database again. Read-only on the database; stores a NEW immutable attempt. The body only confirms. */
  async compatValidate(runId: string, body: unknown, actorId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try {
      try { parseValidationRequest(body); } catch (e) { await this.auditCompat({ type: 'rejected', runId, backupId: 'unknown', actorId, trigger: 'MANUAL', validation: null, reason: e instanceof ValidationRequestError ? e.code : 'REQUEST_INVALID' }); throw e; }
      return publicCompatView(await this.runner.validateCompatRun(runId, actorId)); // audits started/completed/failed/rejected itself
    } catch (e) { return this.mapError(e); }
  }
  private async buildReport(rec: RestoreRunRecord) {
    const [s, d, c] = await Promise.all([this.vstore.latest(rec.runId).then((x) => x.record, () => null), this.dstore.latest(rec.runId).then((x) => x.record, () => null), this.cstore.latest(rec.runId).then((x) => x.record, () => null)]);
    return computeRecoveryReadiness({ run: rec, structural: s, data: d, compat: c }, new Date().toISOString());
  }
  /** The derived, conservative recovery-readiness report of a run (computed from the immutable records on every request; nothing is stored or rewritten). */
  async recoveryReport(runId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try { return await this.buildReport(await this.store.readRun(runId)); } catch (e) { return this.mapError(e); }
  }

  /** Drops the scratch database THIS run created (harness-checked). Nothing else can be named. */
  async cleanup(runId: string, body: unknown, actorId: string) {
    if (!isValidRestoreRunId(runId)) throw new NotFoundException({ message: 'Restore run not found', code: 'RUN_NOT_FOUND' });
    try {
      parseCleanupRequest(body);
      const before: RestoreRunRecord = await this.store.readRun(runId);
      const rec = await this.runner.cleanup(runId);
      if (rec.status !== 'CLEANED' && rec.scratch.state !== 'NOT_CREATED' && rec.cleanup.attempts > before.cleanup.attempts) {
        throw new ConflictException({ message: 'The scratch database was NOT removed. It stays CLEANUP_PENDING.', code: rec.cleanup.lastErrorCode ?? 'CLEANUP_FAILED', run: publicRestoreView(rec) });
      }
      return publicRestoreView(rec);
    } catch (e) {
      if (e instanceof ConflictException) throw e;
      await this.record({ actorId, action: 'db_restore_rehearsal.cleanup_rejected', entityId: runId, after: { runId, reason: e instanceof RestoreRunError ? e.code : e instanceof RestoreEnvError ? e.code : 'ERROR' } });
      return this.mapError(e);
    }
  }
}
