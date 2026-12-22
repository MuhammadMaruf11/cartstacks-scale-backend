/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  ConflictException,
  NotFoundException,
  InternalServerErrorException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BackupKind } from '@prisma/client';
import { createReadStream, promises as fs } from 'fs';
import * as path from 'path';
import { PrismaService } from '../../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NOTIFICATION_TYPES } from '../notifications/notifications.contract';
import { sanitizeErrorText } from '../../common/utils/sanitize-error';
import {
  BackupRunner,
  type BackupKindName,
  type RunnerConfig,
} from './backup-runner';
import { executionEnvironmentIssues } from './backup.util';
import { CloudflareR2BackupStorage, r2ConfigFromEnv, sweepStaleRemoteWork } from './r2-backup.storage';
import type { BackupRemotePort } from './r2-backup.storage';
import { validateBackupKeyConfiguration } from './backup-crypto';

const CHECK_EVERY_MS = 10 * 60 * 1000;
/** Exactly what backupFileName() produces: bikubuy-<kind>-<ISO timestamp with - separators>.dump */
export const SAFE_BACKUP_FILE = /^bikubuy-(daily|weekly|manual)-[0-9TZ-]+\.dump$/;
const LOCK_KEY = 947_201_551; // pg advisory (transaction) lock that serialises "claim the backup slot"

@Injectable()
export class BackupsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BackupsService.name);
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private readonly remoteStore: BackupRemotePort | undefined;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly notifications: NotificationsService,
  ) {
    const remote = r2ConfigFromEnv();
    this.remoteStore = remote ? new CloudflareR2BackupStorage(remote) : undefined;
  }

  private get configuredRemoteStore() {
    return this.remoteStore;
  }

  private env(k: string, d?: string) {
    return this.config.get<string>(k) ?? process.env[k] ?? d;
  }
  private get dir() {
    return this.env('BACKUP_DIR', '/var/backups/bikubuy')!;
  }
  private get mode(): 'local' | 'docker-exec' {
    return this.env('BACKUP_PG_MODE', 'local') === 'docker-exec'
      ? 'docker-exec'
      : 'local';
  }
  private get timeoutMs() {
    return Math.max(
      60_000,
      Number(this.env('BACKUP_TIMEOUT_MS', String(30 * 60_000))) || 30 * 60_000,
    );
  }
  private get leaseMs() {
    return Math.max(
      this.timeoutMs * 2,
      Number(this.env('BACKUP_LEASE_MINUTES', '120')) * 60_000,
    );
  }
  private get sourceUrl(): string {
    const u = this.env('BACKUP_DATABASE_URL') || this.env('DATABASE_URL');
    if (!u) throw new Error('DATABASE_URL is not configured');
    return u;
  }
  private get dockerContainer(): string {
    const c = this.env('BACKUP_DOCKER_CONTAINER', '');
    if (this.mode !== 'docker-exec' || !c) {
      return '';
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/.test(c))
      throw new Error('BACKUP_DOCKER_CONTAINER is invalid');
    return c;
  }

  async onModuleInit() {
    if (process.env.NODE_ENV === 'test') return;
    if (process.env.NODE_ENV === 'production') {
      if (this.env('BACKUP_ENABLED') !== 'true') throw new Error('Production backups require BACKUP_ENABLED=true for the daily/weekly schedule.');
      if (!this.remoteStore) throw new Error('Production backups require BACKUP_REMOTE_ENABLED=true and valid private R2 credentials.');
      await validateBackupKeyConfiguration(process.env);
      if (this.env('DB_BACKUP_SCHEDULE_ENABLED') !== 'true' || this.env('BACKUP_RESTORE_REHEARSAL_ENABLED') !== 'true') throw new Error('Production requires the encrypted backup scheduler and isolated restore-rehearsal scheduler.');
    }
    if (this.env('BACKUP_ENABLED') === 'false') return;
    await sweepStaleRemoteWork(this.dir).catch((e) => this.logger.warn(`Stale remote backup work cleanup failed: ${String((e as Error)?.message ?? e)}`));
    if (this.env('DB_BACKUP_SCHEDULE_ENABLED') !== 'true') {
      this.timer = setInterval(() => void this.scheduled(), CHECK_EVERY_MS);
      this.timer.unref?.();
    }
    void this.selfCheck().then((r) => {
      if (r.problems.length)
        this.logger.warn(
          `Backup self-check found problems: ${r.problems.join(' | ')}`,
        );
      else this.logger.log(`Backup self-check OK (mode=${r.mode})`);
    });
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private get runnerConfig(): RunnerConfig {
    const rehearsalEnv = this.env('BACKUP_REHEARSAL', 'auto');
    return {
      mode: this.mode,
      dir: this.dir,
      timeoutMs: this.timeoutMs,
      sourceUrl: this.sourceUrl,
      dockerContainer: this.dockerContainer,
      dockerPgPort: this.env('BACKUP_DOCKER_PG_PORT', '5432')!,
      rehearsal: rehearsalEnv === 'off' ? 'off' : 'auto',
      rehearsalUrl: this.env('BACKUP_REHEARSAL_URL') || undefined,
      remoteEnabled: (this.env('BACKUP_REMOTE_ENABLED', 'false') ?? 'false').toLowerCase() === 'true',
      production: process.env.NODE_ENV === 'production',
      rehearsalApprovedHost: this.env('BACKUP_REHEARSAL_APPROVED_HOST'),
      rehearsalApprovedDatabase: this.env('BACKUP_REHEARSAL_APPROVED_DATABASE'),
    };
  }

  private runner() {
    return new BackupRunner(this.runnerConfig, {
      log: this.logger,
      store: {
        claim: (kind) => this.claimSlot(kind as BackupKind),
        markSuccess: async (id, d) => {
          await this.prisma.backupRecord.update({
            where: { id },
            data: {
              status: 'SUCCESS',
              fileName: d.fileName,
              sizeBytes: BigInt(d.sizeBytes),
              sha256: d.sha256,
              // `verified` = archive validation ONLY (pg_restore --list read the whole archive). It does NOT mean a
              // restore was rehearsed: that outcome is reported separately (runner result / GET /backups/health).
              verified: true,
              finishedAt: new Date(),
            },
          });
        },
        markFailed: async (id, error) => {
          await this.prisma.backupRecord.update({
            where: { id },
            data: { status: 'FAILED', error, finishedAt: new Date() },
          });
        },
        afterSuccess: () => this.applyRetention(),
        notifyFailure: async (id, kind, msg) => {
          await this.notifications.notifyBestEffort({
            type: NOTIFICATION_TYPES.backupFailed,
            message: `Database backup (${kind.toLowerCase()}) failed: ${sanitizeErrorText(msg, 120)}`,
            relatedType: 'backup',
            relatedId: id,
            link: '/admin/settings/backups',
            dedupeKey: `backup:${id}`,
          });
        },
      },
      remoteStore: this.configuredRemoteStore,
    });
  }

  async selfCheck() {
    const problems: string[] = [];
    const rehearsal =
      this.runnerConfig.rehearsal === 'off'
        ? 'off'
        : this.mode === 'docker-exec'
          ? 'scratch database in the container'
          : this.env('BACKUP_REHEARSAL_URL')
            ? 'disposable database (BACKUP_REHEARSAL_URL)'
            : 'not configured';
    const info: Record<string, unknown> = {
      rehearsal,
      // true only when new backups really are restored into a disposable database before being marked successful
      rehearsalConfigured: rehearsal !== 'off' && rehearsal !== 'not configured',
      remoteStorage: this.remoteStore ? 'cloudflare-r2-enabled' : 'disabled',
    };
    if (this.env('BACKUP_REMOTE_ENABLED', 'false') === 'true' && !this.remoteStore) problems.push('Remote backup storage is enabled but its configuration is invalid.');
    try {
      await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
      const probe = path.join(this.dir, `.write-test-${process.pid}`);
      await fs.writeFile(probe, 'x');
      await fs.unlink(probe);
      info.dirWritable = true;
    } catch (e) {
      info.dirWritable = false;
      // Never echo the server path or the raw fs message (it contains the path): code only, details go to the log.
      this.logger.warn(`BACKUP_DIR is not writable: ${(e as Error).message}`);
      problems.push(
        `BACKUP_DIR is not writable (${(e as NodeJS.ErrnoException).code ?? 'error'}). Check the directory exists and the service user can write to it.`,
      );
    }
    try {
      const r = await this.runner().probe();
      problems.push(...r.problems);
      Object.assign(info, r.info);
    } catch (e) {
      problems.push((e as Error).message);
    }
    const last = await this.prisma.backupRecord
      .findFirst({
        where: { status: 'SUCCESS' },
        orderBy: { startedAt: 'desc' },
        select: { finishedAt: true },
      })
      .catch(() => null);
    info.lastSuccessAt = last?.finishedAt ?? null;
    if (this.mode === 'docker-exec') {
      // Effective values (not secrets) so a wrong .env is visible without reading the process environment.
      info.dockerPgPort = this.runnerConfig.dockerPgPort;
      info.dockerContainerName = this.runnerConfig.dockerContainer || null;
    }
    const warnings: string[] = [];
    const inContainer = await fs
      .access('/.dockerenv')
      .then(() => true)
      .catch(() => false);
    info.inContainer = inContainer;
    let databaseHost = '';
    try {
      databaseHost = new URL(this.sourceUrl).hostname;
    } catch {
      /* invalid URL is already reported by the runner probe */
    }
    const env = executionEnvironmentIssues({
      mode: this.mode,
      inContainer,
      databaseHost,
    });
    problems.push(...env.problems);
    warnings.push(...env.warnings);
    const storage = await this.storageWarning();
    if (storage) warnings.push(storage);
    if (info.rehearsalConfigured === false)
      warnings.push(
        rehearsal === 'off'
          ? 'Restore rehearsal is OFF (BACKUP_REHEARSAL=off). Backups are only validated as readable archives; they are NOT proven restorable.'
          : 'Restore rehearsal is not configured (set BACKUP_REHEARSAL_URL to a disposable database). Backups are only validated as readable archives; they are NOT proven restorable.',
      );

    return {
      ok: problems.length === 0,
      problems,
      warnings,
      mode: this.mode,
      ...info,
    };
  }

  /**
   * Heuristic (Linux): a persistent disk / Docker volume is its own mount, so BACKUP_DIR's device differs from "/".
   * Equal devices in production usually means the container's ephemeral filesystem, where backups vanish on every
   * redeploy/restart. Advisory only (a VM can legitimately back up to its root disk), so it is a warning, never a
   * failure, and any error while checking is ignored.
   */
  private async storageWarning(): Promise<string | null> {
    if (process.env.NODE_ENV !== 'production' || process.platform !== 'linux')
      return null;
    try {
      const [d, root] = await Promise.all([fs.stat(this.dir), fs.stat('/')]);
      if (d.dev === root.dev)
        return `BACKUP_DIR is on the same filesystem as the container root. Unless this host's root disk is persistent, backups will be lost on restart/redeploy. On Render, attach a Persistent Disk and set its mount path as BACKUP_DIR.`;
    } catch {
      /* directory not created yet or not readable: the dirWritable check already reports that */
    }
    return null;
  }

  private async scheduled() {
    const now = new Date();
    const configuredHour = Number(this.env('BACKUP_SCHEDULE_UTC_HOUR', '21'));
    const runHourUtc = Number.isInteger(configuredHour) && configuredHour >= 0 && configuredHour <= 23 ? configuredHour : 21;
    if (now.getUTCHours() < runHourUtc) return;
    const dayStart = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const retryAfter = new Date(
      now.getTime() - Number(this.env('BACKUP_RETRY_MINUTES', '60')) * 60_000,
    );
    const leaseCutoff = new Date(now.getTime() - this.leaseMs);
    const kinds: BackupKind[] =
      now.getUTCDay() === 0 ? ['DAILY', 'WEEKLY'] : ['DAILY'];
    for (const k of kinds) {
      const done = await this.prisma.backupRecord.findFirst({
        where: {
          kind: k,
          startedAt: { gte: dayStart },
          OR: [
            { status: 'SUCCESS' },
            // A RUNNING row only blocks the schedule while its lease is still valid. Once the lease has expired the
            // worker is gone: ignoring the row lets runBackup() -> claimSlot() mark it FAILED and start a new run,
            // instead of the stale row suppressing automatic backups for the rest of the day (and, via retries, forever).
            { status: 'RUNNING', startedAt: { gte: leaseCutoff } },
            { status: 'FAILED', startedAt: { gte: retryAfter } },
          ],
        },
        select: { id: true },
      });
      if (!done) await this.runBackup(k).catch(() => undefined);
    }
  }

  async list(page = 1, limit = 20) {
    const [data, total, last] = await Promise.all([
      this.prisma.backupRecord.findMany({
        orderBy: { startedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.backupRecord.count(),
      this.prisma.backupRecord.findFirst({
        where: { status: 'SUCCESS' },
        orderBy: { startedAt: 'desc' },
        select: { finishedAt: true },
      }),
    ]);
    return {
      data: data.map((r) => ({
        ...r,
        sizeBytes: r.sizeBytes === null ? null : Number(r.sizeBytes),
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      lastSuccessAt: last?.finishedAt ?? null,
      restore:
        'pg_restore --no-owner --no-acl --exit-on-error --single-transaction --dbname "$TARGET_DATABASE_URL" <file>.dump (into a NEW, EMPTY database: all-or-nothing, so a failed restore leaves nothing half-restored. Compare the file\'s SHA-256 with the value above first, and stop the app before pointing it at a restored database. Restore is a manual, operator-run step: there is no one-click restore.)',
    };
  }

  private async claimSlot(kind: BackupKind) {
    return this.prisma.$transaction(async (tx) => {
      // FIXED: pg_advisory_xact_lock() void রিটার্ন করায় $queryRaw এর বদলে $executeRaw ব্যবহার করা হলো
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
      const cutoff = new Date(Date.now() - this.leaseMs);
      await tx.backupRecord.updateMany({
        where: { status: 'RUNNING', startedAt: { lt: cutoff } },
        data: {
          status: 'FAILED',
          error: 'Interrupted (the process stopped before the backup finished)',
          finishedAt: new Date(),
        },
      });
      const running = await tx.backupRecord.findFirst({
        where: { status: 'RUNNING' },
        select: { id: true },
      });
      if (running) throw new ConflictException('A backup is already running');
      return tx.backupRecord.create({ data: { kind } });
    });
  }

  async runBackup(kind: BackupKind) {
    if (this.busy) throw new ConflictException('A backup is already running');
    this.busy = true;
    try {
      // Phase 1: execute the backup. Only a failure HERE means the backup failed.
      let result: Awaited<ReturnType<BackupRunner['run']>>;
      try {
        result = await this.runner().run(kind as BackupKindName);
      } catch (error: any) {
        // A slot conflict (another instance/run holds the backup lease) is a 409, not a server error: pass it through.
        // Every other failure (the runner throws plain Errors that already carry "[stage: ...]") is wrapped below.
        if (error instanceof ConflictException) throw error;
        this.logger.error(
          `Backup execution failed: ${error?.message}`,
          error?.stack,
        );
        throw new InternalServerErrorException(
          `Backup failed: ${error?.message}`,
        );
      }

      // Phase 2: the archive is verified, renamed and SUCCESS is already persisted. Reading the row back is only
      // presentation: if it fails, report the runner's own (reliable) result - never a failure, never a retry hint.
      const done = await this.prisma.backupRecord
        .findUnique({ where: { id: result.id } })
        .catch((e: unknown) => {
          this.logger.warn(
            `Backup ${result.id} succeeded, but reading its record back failed (returning the runner result instead): ${(e as Error)?.message}`,
          );
          return null;
        });
      // `restoreRehearsal` ('passed' | 'skipped') is reported for THIS run only; `verified` means archive validation.
      return done
        ? {
            ...done,
            sizeBytes: Number(done.sizeBytes),
            restoreRehearsal: result.restoreRehearsal,
          }
        : {
            id: result.id,
            status: 'SUCCESS',
            fileName: result.fileName,
            sizeBytes: result.sizeBytes,
            sha256: result.sha256,
            verified: true,
            restoreRehearsal: result.restoreRehearsal,
          };
    } finally {
      this.busy = false;
    }
  }

  private async applyRetention() {
    const keep: Record<string, number> = {
      DAILY: Number(this.env('BACKUP_DAILY_KEEP', '7')),
      WEEKLY: Number(this.env('BACKUP_WEEKLY_KEEP', '4')),
      MANUAL: Number(this.env('BACKUP_MANUAL_KEEP', '10')),
    };
    for (const kind of Object.keys(keep) as BackupKind[]) {
      const old = await this.prisma.backupRecord.findMany({
        where: { kind, status: 'SUCCESS', deletedAt: null },
        orderBy: { startedAt: 'desc' },
        skip: Math.max(1, keep[kind] || 1),
        select: { id: true, fileName: true },
      });
      for (const o of old) {
        if (o.fileName && this.remoteStore) await this.remoteStore.deleteBackup(o.fileName);
        if (o.fileName)
          await fs
            .unlink(path.join(this.dir, path.basename(o.fileName)))
            .catch(() => undefined);
        await this.prisma.backupRecord.update({
          where: { id: o.id },
          data: { deletedAt: new Date() },
        });
      }
    }
    const entries = await fs.readdir(this.dir).catch(() => [] as string[]);
    for (const f of entries.filter((n) => n.endsWith('.partial'))) {
      const st = await fs.stat(path.join(this.dir, f)).catch(() => null);
      if (st && Date.now() - st.mtimeMs > 24 * 3600_000)
        await fs.unlink(path.join(this.dir, f)).catch(() => undefined);
    }
  }

  async openForDownload(id: string) {
    const r = await this.prisma.backupRecord.findUnique({ where: { id } });
    if (!r || r.status !== 'SUCCESS' || !r.fileName || r.deletedAt)
      throw new NotFoundException('Backup not available');
    // Only files this system generated (see backupFileName) can ever be served: no traversal, no header injection.
    if (!SAFE_BACKUP_FILE.test(r.fileName))
      throw new NotFoundException('Backup not available');
    const file = path.join(this.dir, r.fileName);
    await fs.access(file).catch(() => {
      throw new NotFoundException('The backup file is no longer on disk');
    });
    return {
      stream: createReadStream(file),
      fileName: r.fileName,
    };
  }
}
