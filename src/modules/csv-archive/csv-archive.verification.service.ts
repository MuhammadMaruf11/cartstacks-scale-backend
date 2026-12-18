/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException } from '@nestjs/common';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { AuditLogService } from '../rbac/audit-log.service';
import { CsvArchiveStorage, isValidCode, resolveRoot } from './csv-archive.storage';
import { csvVerifyConfigFromEnv, verifyCsvArchive } from './csv-archive.verify';
import type { CsvVerifyConfig } from './csv-archive.verify';
import { fingerprintOf, redactSensitive } from '../../common/integrity/archive-verification';
import { DEFAULT_HEARTBEAT_MS, DEFAULT_STALE_AFTER_MS, RunnerError, VerificationRunner } from '../../common/integrity/verification-runner';
import type { RunnerEvent } from '../../common/integrity/verification-runner';
import { VerificationStore, VerificationStoreError, effectiveFor, isValidRunId, publicRun } from '../../common/integrity/verification-store';

/** PHASE 09CB — starts and reports verification runs of CSV archives. Read-only against the archives; no database access. */
@Injectable()
export class CsvArchiveVerificationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(CsvArchiveVerificationService.name);
  private readonly storage: CsvArchiveStorage;
  private readonly store: VerificationStore;
  private readonly cfg: CsvVerifyConfig;
  private readonly runner: VerificationRunner;

  constructor(private readonly auditLog: AuditLogService) {
    this.storage = new CsvArchiveStorage(resolveRoot());
    this.store = new VerificationStore(join(this.storage.root, '.verification'));
    this.cfg = csvVerifyConfigFromEnv();
    this.runner = new VerificationRunner({
      kind: 'CSV_ARCHIVE', store: this.store, now: () => new Date(),
      cfg: { timeoutMs: this.cfg.timeoutMs, staleAfterMs: DEFAULT_STALE_AFTER_MS, heartbeatMs: DEFAULT_HEARTBEAT_MS, maxConcurrent: 2 },
      verify: (code) => (ctx) => verifyCsvArchive({ storage: this.storage, cfg: this.cfg }, code, ctx),
      onEvent: (e) => this.onEvent(e), log: { warn: (m) => this.logger.warn(m), error: (m) => this.logger.error(m) },
    });
  }

  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    try { await this.store.ensure(); await this.runner.recover(); } catch (e) { this.logger.warn(`Archive verification storage check failed: ${redactSensitive((e as Error)?.message ?? e)}`); }
  }
  async onModuleDestroy() {
    if (!this.runner.busy) return;
    this.runner.stop();
    await Promise.race([this.runner.idle(), new Promise((r) => setTimeout(r, 8000).unref?.())]);
  }

  private async audit(e: RunnerEvent) {
    const r = e.run; const res = e.result;
    const action = e.type === 'started' ? 'csv_archive.verification_started' : e.type === 'completed' ? 'csv_archive.verification_completed' : e.type === 'failed' ? 'csv_archive.verification_failed' : 'csv_archive.verification_interrupted';
    try {
      await this.auditLog.record({ actorId: r.requestedBy, action, entityId: r.targetId, module: 'csv-archive', after: { runId: r.runId, code: r.targetId, outcome: res?.outcome ?? null, failureCode: res?.failureCode ?? r.failureCode, failures: res ? res.failures.map((f) => f.code).slice(0, 10) : undefined, durationMs: res?.durationMs ?? null } });
    } catch (err) { this.logger.warn(`Audit write failed (${action}): ${redactSensitive(err instanceof Error ? err.message : String(err))}`); }
  }
  private onEvent(e: RunnerEvent) { return this.audit(e); }

  private mapError(e: unknown): never {
    if (e instanceof RunnerError) {
      if (e.kind === 'ALREADY_RUNNING') throw new ConflictException({ message: e.message, runId: e.existingRunId });
      throw new HttpException(e.message, HttpStatus.TOO_MANY_REQUESTS);
    }
    if (e instanceof VerificationStoreError) {
      if (e.kind === 'NOT_FOUND') throw new NotFoundException(e.message);
      if (e.kind === 'LOCKED') throw new ConflictException({ message: e.message, runId: e.existingRunId });
      throw new ServiceUnavailableException(e.message);
    }
    throw e;
  }

  /** Returns 202-style: the run is queued; poll `getRun`. Legacy archives (no checksum) can be examined structurally but never reach VERIFIED. */
  async start(code: string, actorId: string) {
    if (!isValidCode(code) || !(await this.storage.exists(code))) throw new NotFoundException('Archive not found');
    try { return publicRun(await this.runner.start(code, actorId)); } catch (e) { return this.mapError(e); }
  }

  private async fingerprint(code: string) {
    const st = await fs.lstat(this.storage.pathOf(code)).catch(() => null);
    return st && st.isFile() ? fingerprintOf(st) : null;
  }

  /** Effective verification state of one archive (also used to enrich the archive list/detail). */
  async effective(code: string, integrity: any) {
    const f = await this.fingerprint(code);
    return effectiveFor(this.store, code, integrity, f);
  }

  async latest(code: string) {
    if (!isValidCode(code) || !(await this.storage.exists(code))) throw new NotFoundException('Archive not found');
    const { integrity } = await this.storage.readIntegrity(code);
    const eff = await this.effective(code, integrity);
    const lock = await this.store.lockInfo(code, new Date(), DEFAULT_STALE_AFTER_MS).catch(() => null);
    return { code, verification: eff.verification, integrity: eff.integrity, result: eff.result, history: eff.history, running: lock && lock.held && !lock.stale ? { runId: lock.runId } : null };
  }

  async getRun(runId: string) {
    if (!isValidRunId(runId)) throw new NotFoundException('Verification run not found');
    try {
      await this.runner.recover();
      const run = await this.store.readRun(runId);
      if (run.kind !== 'CSV_ARCHIVE') throw new NotFoundException('Verification run not found');
      return publicRun(run);
    } catch (e) { if (e instanceof NotFoundException) throw e; return this.mapError(e); }
  }
}
