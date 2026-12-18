/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleDestroy, OnModuleInit, ServiceUnavailableException, UnprocessableEntityException,
} from '@nestjs/common';
import { promises as fs } from 'node:fs';
import { PrismaService } from '../../prisma/prisma.service';
import { PrismaClient } from '@prisma/client';
import { AuditLogService } from '../rbac/audit-log.service';
import { DbBackupEngine } from './db-backup.engine';
import type { EngineEvent, ServerInfo } from './db-backup.engine';
import { probePgDump, runPgDump } from './db-backup.exec';
import { DbBackupStorage, StorageError } from './db-backup.storage';
import {
  BACKUP_FORMAT, DbBackupError, buildPgDumpInvocation, configFromEnv, hostLooksLikeLocalhost, isValidBackupId, parseServerVersion, publicView, redactText,
  resolveRoot, retentionCandidates, safeDatabaseName, sourceUrlFromEnv, versionCompatibility,
} from './db-backup.util';
import type { DbBackupConfig } from './db-backup.util';
import { join } from 'node:path';
import { fingerprintOf } from '../../common/integrity/archive-verification';
import { VerificationStore, effectiveFor } from '../../common/integrity/verification-store';
import { ROLE_SNAPSHOT_SQL, parseRoleSnapshot } from '../../common/restore-env/role-fidelity';
import { CloudflareR2BackupStorage, r2ConfigFromEnv, sweepStaleRemoteWork } from '../backups/r2-backup.storage';
import type { BackupRemotePort } from '../backups/r2-backup.storage';
import { validateBackupKeyConfiguration } from '../backups/backup-crypto';

@Injectable()
export class DbBackupService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(DbBackupService.name);
  private readonly cfg: DbBackupConfig;
  private readonly storage: DbBackupStorage;
  private readonly engine: DbBackupEngine;
  private readonly remoteStore: BackupRemotePort | undefined;
  private scheduler: NodeJS.Timeout | null = null;
  /** 09CB: read-only view of verification results (DbBackupVerificationService owns writing them) */
  private readonly vstore: VerificationStore;

  constructor(private readonly prisma: PrismaService, private readonly auditLog: AuditLogService) {
    this.cfg = configFromEnv();
    this.storage = new DbBackupStorage(resolveRoot());
    const remoteConfig = r2ConfigFromEnv();
    this.remoteStore = remoteConfig ? new CloudflareR2BackupStorage(remoteConfig) : undefined;
    this.vstore = new VerificationStore(join(this.storage.root, '.verification'));
    this.engine = new DbBackupEngine({
      storage: this.storage,
      cfg: this.cfg,
      now: () => new Date(),
      sourceUrl: () => sourceUrlFromEnv(),
      environment: (process.env.APP_ENV || process.env.NODE_ENV || '').trim() || null,
      probeTool: (env) => probePgDump(this.cfg.pgDumpPath, env),
      serverInfo: () => this.serverInfo(),
      captureRoleSnapshot: (url) => this.captureRoleSnapshot(url),
      remoteStore: this.remoteStore,
      remoteEnabled: process.env.BACKUP_REMOTE_ENABLED === 'true',
      runDump: (o) => runPgDump(o),
      onEvent: (e) => this.onEvent(e),
      log: { warn: (m) => this.logger.warn(m), error: (m) => this.logger.error(m) },
    });
  }

  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    if (process.env.NODE_ENV === 'production') {
      if (process.env.BACKUP_ENABLED !== 'true' || process.env.DB_BACKUP_SCHEDULE_ENABLED !== 'true') throw new Error('Production requires BACKUP_ENABLED=true and DB_BACKUP_SCHEDULE_ENABLED=true.');
      if (!this.remoteStore || process.env.BACKUP_REMOTE_ENABLED !== 'true') throw new Error('Production requires valid private Cloudflare R2 backup configuration.');
      await validateBackupKeyConfiguration(process.env);
    }
    try {
      await this.storage.ensureWritable();
      const r = await this.storage.recoverStale(new Date(), this.cfg.staleAfterMs);
      if (r.failed.length || r.completed.length) this.logger.warn(`Database backup recovery after restart: ${r.failed.length} interrupted job(s) marked FAILED, ${r.completed.length} completed from an intact manifest.`);
      await this.storage.sweepStaleWork();
      await sweepStaleRemoteWork(this.storage.root);
      if (process.env.BACKUP_ENABLED === 'true' && process.env.DB_BACKUP_SCHEDULE_ENABLED === 'true') {
        this.scheduler = setInterval(() => void this.scheduleIfDue().catch((e) => this.logger.warn(`Scheduled database backup could not start: ${redactText(e instanceof Error ? e.message : String(e))}`)), 60_000);
        this.scheduler.unref?.();
        void this.scheduleIfDue().catch((e) => this.logger.warn(`Scheduled database backup could not start: ${redactText(e instanceof Error ? e.message : String(e))}`));
      }
    } catch (e) {
      if (process.env.NODE_ENV === 'production') throw new Error(`Production backup storage or scheduler could not initialize: ${redactText(String((e as Error)?.message ?? e))}`);
      this.logger.warn(`Database backup storage check at start-up failed: ${redactText(String((e as Error)?.message ?? e))}`);
    }
  }

  async onModuleDestroy() {
    if (this.scheduler) clearInterval(this.scheduler);
    if (!this.engine.busy) return;
    this.engine.stop();
    await Promise.race([this.engine.idle(), new Promise((r) => setTimeout(r, 8000).unref?.())]);
  }

  private async scheduleIfDue() {
    if (this.engine.busy || process.env.BACKUP_ENABLED !== 'true' || process.env.DB_BACKUP_SCHEDULE_ENABLED !== 'true') return;
    const now = new Date();
    const hour = Number(process.env.BACKUP_SCHEDULE_UTC_HOUR ?? '21');
    if (now.getUTCHours() < (Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : 21)) return;
    const day = now.toISOString().slice(0, 10);
    const weeklyDay = Number(process.env.BACKUP_WEEKLY_UTC_DAY ?? '0');
    const kind = now.getUTCDay() === (Number.isInteger(weeklyDay) && weeklyDay >= 0 && weeklyDay <= 6 ? weeklyDay : 0) ? 'WEEKLY' : 'DAILY';
    const records: Awaited<ReturnType<DbBackupStorage['listJobs']>>['items'] = [];
    for (let page = 1; ; page++) { const result = await this.storage.listJobs(page, 100); records.push(...result.items); if (records.length >= result.total || !result.items.length) break; }
    if (records.some((r) => (r.scheduleType === 'DAILY' || r.scheduleType === 'WEEKLY') && r.createdAt.slice(0, 10) === day)) return;
    await this.engine.enqueue(null, kind);
  }

  // ------------------------------------------------------------------------------------------ helpers
  /** Read-only: version and size of the database (no write, no lock). */
  private async serverInfo(): Promise<ServerInfo | null> {
    const rows = await this.prisma.$queryRaw<Array<{ v: string; s: bigint | number | string }>>`SELECT current_setting('server_version_num') AS v, pg_database_size(current_database()) AS s`;
    const r = rows?.[0];
    return r ? { versionNum: r.v, databaseSizeBytes: Number(r.s) } : null;
  }

  /** Read-only query against the exact configured backup source. Password hashes and per-role settings are never selected or stored. */
  private async captureRoleSnapshot(url: string) {
    const reader = new PrismaClient({ datasources: { db: { url } } });
    try {
      const rows = await reader.$queryRawUnsafe<Array<{ snapshot: string }>>(ROLE_SNAPSHOT_SQL);
      const raw = rows?.[0]?.snapshot;
      const value = typeof raw === 'string' ? JSON.parse(raw) : raw;
      const parsed = parseRoleSnapshot(value);
      if (!parsed) throw new Error('role metadata was incomplete');
      return parsed;
    } finally { await reader.$disconnect(); }
  }

  /** 09CB: lays the derived verification state over the 09CA integrity block of a listed/inspected backup. */
  private async withVerification<T extends { id: string; complete: boolean; integrity: any }>(view: T): Promise<T> {
    if (!view.complete) return view;
    const st = await fs.lstat(this.storage.dumpPathOf(view.id)).catch(() => null);
    const eff = await effectiveFor(this.vstore, view.id, view.integrity, st && st.isFile() ? fingerprintOf(st) : null);
    return { ...view, integrity: eff.integrity };
  }

  private async audit(entry: { actorId: string | null; action: string; entityId: string; after?: unknown }) {
    try { await this.auditLog.record({ ...entry, module: 'db-backup' }); }
    catch (err) { this.logger.warn(`Audit write failed (${entry.action}): ${redactText(err instanceof Error ? err.message : String(err))}`); }
  }

  /** Audit payloads carry ids, the database NAME and outcome codes only: no host, user, password, path or raw tool output. */
  private async onEvent(e: EngineEvent) {
    const r = e.record;
    const base = { id: r.id, database: r.database, format: r.format };
    if (e.type === 'created') await this.audit({ actorId: r.requestedBy, action: 'db_backup.create', entityId: r.id, after: base });
    else if (e.type === 'completed') {
      await this.audit({ actorId: r.requestedBy, action: 'db_backup.completed', entityId: r.id, after: { ...base, sizeBytes: r.sizeBytes, toolVersion: r.toolVersion, serverVersion: r.serverVersion, warnings: r.warnings.map((w) => w.code), remoteStatus: r.remoteBackup?.status ?? 'NOT_CONFIGURED' } });
      await this.applyRetention().catch((err) => this.logger.warn(`Database backup retention failed: ${redactText(err instanceof Error ? err.message : String(err))}`));
    }
    else await this.audit({ actorId: r.requestedBy, action: 'db_backup.failed', entityId: r.id, after: { ...base, failureCode: r.failureCode, failureMessage: r.failureMessage } });
  }

  private async applyRetention() {
    const keep: Record<'DAILY' | 'WEEKLY' | 'MANUAL', number> = {
      DAILY: Math.max(1, Number(process.env.BACKUP_DAILY_KEEP ?? 7) || 7),
      WEEKLY: Math.max(1, Number(process.env.BACKUP_WEEKLY_KEEP ?? 8) || 8),
      MANUAL: Math.max(1, Number(process.env.BACKUP_MANUAL_KEEP ?? 10) || 10),
    };
    const records: Awaited<ReturnType<DbBackupStorage['listJobs']>>['items'] = [];
    for (let page = 1; ; page++) {
      const result = await this.storage.listJobs(page, 100); records.push(...result.items);
      if (records.length >= result.total || result.items.length === 0) break;
    }
    for (const old of retentionCandidates(records, keep)) {
      if (this.remoteStore && !old.remoteBackup?.status) continue; // keep local when there is no verified remote copy
      const now = new Date().toISOString();
      if (this.remoteStore && !old.retention?.remoteDeletedAt) {
        await this.remoteStore.deleteBackup(`${old.id}.dump`);
        await this.storage.markRetention(old.id, { remoteDeletedAt: now });
      }
      await this.storage.deleteLocalArtifacts(old.id);
      await this.storage.markRetention(old.id, { localDeletedAt: now });
    }
  }

  private fail(e: unknown): never {
    if (e instanceof DbBackupError) {
      if (e.code === 'CONFIG') throw new ServiceUnavailableException(e.message);
      throw new ServiceUnavailableException(e.message);
    }
    if (e instanceof StorageError) {
      if (e.kind === 'LOCKED') throw new ConflictException(e.message);
      if (e.kind === 'NOT_FOUND') throw new NotFoundException(e.message);
      if (e.kind === 'UNREADABLE') throw new UnprocessableEntityException(e.message);
      throw new ServiceUnavailableException(e.message);
    }
    throw e;
  }

  // ------------------------------------------------------------------------------------------ routes
  /** Readiness check. Never returns a file-system path, a connection string or raw tool output. */
  async health() {
    const problems: string[] = [];
    const warnings: string[] = [];
    const url = sourceUrlFromEnv();
    const out: Record<string, any> = { format: BACKUP_FORMAT, database: safeDatabaseName(url), limits: { timeoutMinutes: Math.round(this.cfg.timeoutMs / 60000), compression: this.cfg.compressLevel, minFreeMB: Math.round(this.cfg.minFreeBytes / 1048576), concurrentJobs: 1 } };
    if (!url) problems.push('No database connection is configured for backups (DB_BACKUP_DATABASE_URL / DATABASE_URL).');

    // storage
    const storage: Record<string, any> = { writable: true, freeBytes: null, persistent: null };
    try { await this.storage.ensureWritable(); storage.freeBytes = await this.storage.freeBytes(); } catch (e) { storage.writable = false; problems.push((e as Error).message); }
    if (storage.writable) {
      const eph = await this.storage.looksEphemeral();
      storage.persistent = eph === null ? null : !eph;
      if (eph && process.env.NODE_ENV === 'production') warnings.push('The backup folder is on the same filesystem as the container root. Unless that disk is persistent, backups are lost when the container is recreated. Mount a Docker volume or bind mount at BACKUP_DIR (docker-compose.yml already mounts the "backups" volume at /var/backups/bikubuy).');
      if (storage.freeBytes !== null && storage.freeBytes < this.cfg.minFreeBytes) problems.push(`Only ${Math.floor(storage.freeBytes / 1048576)} MB are free on the backup volume (minimum ${Math.floor(this.cfg.minFreeBytes / 1048576)} MB).`);
    }
    out.storage = storage;

    // tool + server
    let toolMajor: number | null = null;
    const tool: Record<string, any> = { name: 'pg_dump', available: false, version: null };
    if (url) {
      try {
        const inv = buildPgDumpInvocation(url, '/placeholder/x', this.cfg);
        const t = await probePgDump(this.cfg.pgDumpPath, inv.env);
        tool.available = true; tool.version = t.text; toolMajor = t.major;
      } catch (e) {
        if (e instanceof DbBackupError) problems.push(e.message); else problems.push('The backup connection settings are not valid.');
      }
    }
    out.tool = tool;
    let serverMajor: number | null = null;
    const server: Record<string, any> = { version: null, databaseSizeBytes: null };
    try {
      const info = await this.serverInfo();
      const sv = parseServerVersion(info?.versionNum ?? null);
      server.version = sv?.text ?? null; serverMajor = sv?.major ?? null; server.databaseSizeBytes = info?.databaseSizeBytes ?? null;
    } catch { warnings.push('The database server version could not be read.'); }
    out.server = server;
    if (tool.available) {
      const c = versionCompatibility(toolMajor, serverMajor);
      out.compatible = c.compatible;
      if (c.compatible === false && c.message) problems.push(c.message);
      else if (c.compatible === null && c.message) warnings.push(c.message);
    }
    const inContainer = await fs.access('/.dockerenv').then(() => true, () => false);
    if (inContainer && hostLooksLikeLocalhost(url)) warnings.push('The database host is "localhost", which inside a container is the container itself. In Docker Compose use the service name and internal port (for example postgres:5432).');
    const lock = await this.storage.lockInfo(new Date(), this.cfg.staleAfterMs).catch(() => ({ held: false, stale: false }));
    out.running = this.engine.busy || (lock.held && !lock.stale);
    return { ready: problems.length === 0, problems, warnings, ...out };
  }

  async start(dto: { confirm: boolean }, actorId: string) {
    if (dto?.confirm !== true) throw new BadRequestException('Confirm the backup before it is started.');
    try {
      const rec = await this.engine.enqueue(actorId);
      return publicView(rec);
    } catch (e) {
      if (!(e instanceof StorageError && e.kind === 'LOCKED')) await this.audit({ actorId, action: 'db_backup.failed', entityId: 'db-backup', after: { stage: 'start', reason: e instanceof DbBackupError ? e.code : e instanceof StorageError ? e.kind : 'ERROR', message: e instanceof Error ? redactText(e.message).slice(0, 300) : 'error' } });
      if (e instanceof DbBackupError || e instanceof StorageError) return this.fail(e);
      this.logger.error(`Could not start the database backup: ${redactText(e instanceof Error ? e.message : String(e))}`);
      throw new ServiceUnavailableException('The backup could not be started. Nothing was stored.');
    }
  }

  async list(page = 1, limit = 10) {
    try {
      const r = await this.storage.listJobs(page, limit);
      const items = await Promise.all(r.items.map(async (rec) => this.withVerification(publicView(rec, { bytesWritten: rec.status === 'RUNNING' ? await this.storage.partialBytes(rec.id) : null }))));
      return { items, total: r.total, unreadable: r.unreadable, page: Math.max(page, 1), limit: Math.min(Math.max(limit, 1), 100), running: this.engine.busy };
    } catch (e) { return this.fail(e); }
  }

  async get(id: string) {
    if (!isValidBackupId(id)) throw new NotFoundException('Backup not found');
    try {
      const rec = await this.storage.readJob(id);
      return await this.withVerification(publicView(rec, { bytesWritten: rec.status === 'RUNNING' ? await this.storage.partialBytes(id) : null }));
    } catch (e) { return this.fail(e); }
  }

  /** Audited BEFORE the first byte is sent. */
  async download(id: string, actorId: string) {
    if (!isValidBackupId(id)) throw new NotFoundException('Backup not found');
    try {
      const d = await this.storage.openDownload(id);
      await this.audit({ actorId, action: 'db_backup.download', entityId: id, after: { id, bytes: d.bytes, database: d.record.database } });
      return d;
    } catch (e) { return this.fail(e); }
  }
}
