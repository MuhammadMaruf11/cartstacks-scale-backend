/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException, UnprocessableEntityException } from '@nestjs/common';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { AuditLogService } from '../rbac/audit-log.service';
import { DbBackupStorage, StorageError } from './db-backup.storage';
import { isValidBackupId, resolveRoot } from './db-backup.util';
import { dbVerifyConfigFromEnv, verifyDbBackup } from './db-backup.verify';
import type { DbVerifyConfig } from './db-backup.verify';
import { fingerprintOf, redactSensitive } from '../../common/integrity/archive-verification';
import { DEFAULT_HEARTBEAT_MS, DEFAULT_STALE_AFTER_MS, RunnerError, VerificationRunner } from '../../common/integrity/verification-runner';
import type { RunnerEvent } from '../../common/integrity/verification-runner';
import { VerificationStore, VerificationStoreError, effectiveFor, isValidRunId, publicRun } from '../../common/integrity/verification-store';

/**
 * PHASE 09CB — starts and reports verification runs of PostgreSQL backups. Read-only against the backup files. This service does NOT
 * inject Prisma and never reads a connection string: verification cannot connect to a database.
 */
@Injectable()
export class DbBackupVerificationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbBackupVerificationService.name);
  private readonly storage: DbBackupStorage;
  private readonly store: VerificationStore;
  private readonly cfg: DbVerifyConfig;
  private readonly runner: VerificationRunner;

  constructor(private readonly auditLog: AuditLogService) {
    this.storage = new DbBackupStorage(resolveRoot());
    this.store = new VerificationStore(join(this.storage.root, '.verification'));
    this.cfg = dbVerifyConfigFromEnv();
    this.runner = new VerificationRunner({
      kind: 'DB_BACKUP', store: this.store, now: () => new Date(),
      cfg: { timeoutMs: this.cfg.timeoutMs, staleAfterMs: DEFAULT_STALE_AFTER_MS, heartbeatMs: DEFAULT_HEARTBEAT_MS, maxConcurrent: 1 },
      verify: (id) => (ctx) => verifyDbBackup({ storage: this.storage, cfg: this.cfg }, id, ctx),
      onEvent: (e) => this.audit(e), log: { warn: (m) => this.logger.warn(m), error: (m) => this.logger.error(m) },
    });
  }

  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    try { await this.store.ensure(); await this.runner.recover(); } catch (e) { this.logger.warn(`Backup verification storage check failed: ${redactSensitive((e as Error)?.message ?? e)}`); }
  }
  async onModuleDestroy() {
    if (!this.runner.busy) return;
    this.runner.stop();
    await Promise.race([this.runner.idle(), new Promise((r) => setTimeout(r, 8000).unref?.())]);
  }

  /** Audit payloads carry ids, outcome and failure codes only: no path, host, user, password or raw tool output. */
  private async audit(e: RunnerEvent) {
    const r = e.run; const res = e.result;
    const action = e.type === 'started' ? 'db_backup.verification_started' : e.type === 'completed' ? 'db_backup.verification_completed' : e.type === 'failed' ? 'db_backup.verification_failed' : 'db_backup.verification_interrupted';
    try {
      await this.auditLog.record({ actorId: r.requestedBy, action, entityId: r.targetId, module: 'db-backup', after: { runId: r.runId, id: r.targetId, outcome: res?.outcome ?? null, failureCode: res?.failureCode ?? r.failureCode, failures: res ? res.failures.map((f) => f.code).slice(0, 10) : undefined, durationMs: res?.durationMs ?? null } });
    } catch (err) { this.logger.warn(`Audit write failed (${action}): ${redactSensitive(err instanceof Error ? err.message : String(err))}`); }
  }

  private mapError(e: unknown): never {
    if (e instanceof RunnerError) {
      if (e.kind === 'ALREADY_RUNNING') throw new ConflictException({ message: e.message, runId: e.existingRunId });
      throw new HttpException(e.message, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (e instanceof VerificationStoreError || e instanceof StorageError) {
      if (e.kind === 'NOT_FOUND') throw new NotFoundException(e.message);
      if (e.kind === 'LOCKED') throw new ConflictException({ message: e.message, runId: (e as any).existingRunId ?? null });
      if (e.kind === 'UNREADABLE') throw new UnprocessableEntityException(e.message);
      throw new ServiceUnavailableException(e.message);
    }
    throw e;
  }

  async start(id: string, actorId: string) {
    if (!isValidBackupId(id)) throw new NotFoundException('Backup not found');
    try {
      const rec = await this.storage.readJob(id);
      if (rec.status !== 'COMPLETED' || rec.complete !== true) throw new UnprocessableEntityException('Only a completed backup can be verified.');
      return publicRun(await this.runner.start(id, actorId));
    } catch (e) { if (e instanceof UnprocessableEntityException) throw e; return this.mapError(e); }
  }

  async effective(id: string, integrity: any) {
    const st = await fs.lstat(this.storage.dumpPathOf(id)).catch(() => null);
    return effectiveFor(this.store, id, integrity, st && st.isFile() ? fingerprintOf(st) : null);
  }

  async latest(id: string) {
    if (!isValidBackupId(id)) throw new NotFoundException('Backup not found');
    try {
      const rec = await this.storage.readJob(id);
      const eff = await this.effective(id, rec.integrity);
      const lock = await this.store.lockInfo(id, new Date(), DEFAULT_STALE_AFTER_MS).catch(() => null);
      return { id, verification: eff.verification, integrity: eff.integrity, result: eff.result, history: eff.history, running: lock && lock.held && !lock.stale ? { runId: lock.runId } : null };
    } catch (e) { return this.mapError(e); }
  }

  async getRun(runId: string) {
    if (!isValidRunId(runId)) throw new NotFoundException('Verification run not found');
    try {
      await this.runner.recover();
      const run = await this.store.readRun(runId);
      if (run.kind !== 'DB_BACKUP') throw new NotFoundException('Verification run not found');
      return publicRun(run);
    } catch (e) { if (e instanceof NotFoundException) throw e; return this.mapError(e); }
  }
}
