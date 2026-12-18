/**
 * PHASE 09B — the backup job engine (no Nest, no Prisma: everything environment-specific is injected, so it is unit-testable).
 *
 * Lifecycle:  QUEUED --> RUNNING --> COMPLETED
 *                  \          \--> FAILED
 *                   \--------------> FAILED
 * enqueue() answers immediately with the QUEUED record (the HTTP request is never held for the dump); the run continues in
 * the background of the same process. Only one job can exist at a time (exclusive lock file with a heartbeat), so a second
 * request is refused instead of exhausting the disk, the database or the CPU. This phase never writes to the database being
 * backed up and never runs a restore.
 *
 * Honesty rules baked in:
 *  - a job is COMPLETED only after pg_dump exited 0, the file is non-empty, and it was committed under its final name;
 *  - a failed run leaves no file under a final name and its work folder is removed;
 *  - no checksum / verification is computed or claimed (Phase 09C).
 */
import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import {
  BACKUP_FORMAT, BACKUP_TOOL, BACKUP_TYPE, DbBackupError, HEARTBEAT_MS, MANIFEST_VERSION, buildPgDumpInvocation, classifyFailure,
  newBackupId, newJobRecord, parseServerVersion, redactText, safeDatabaseName, versionCompatibility,
} from './db-backup.util';
import type { BackupWarning, DbBackupConfig, JobRecord } from './db-backup.util';
import { DbBackupStorage, StorageError } from './db-backup.storage';
import type { RunOptions, RunResult } from './db-backup.exec';
import { IntegrityError, generated, notAvailable, sha256File } from '../../common/integrity/archive-integrity';
import type { RoleSnapshot } from '../../common/restore-env/role-fidelity';
import type { BackupRemotePort } from '../backups/r2-backup.storage';

export interface ServerInfo { versionNum: string | number | null; databaseSizeBytes: number | null }
export interface EngineEvent { type: 'created' | 'completed' | 'failed'; record: JobRecord }

export interface EngineDeps {
  storage: DbBackupStorage;
  cfg: DbBackupConfig;
  now: () => Date;
  sourceUrl: () => string | null;
  environment: string | null;
  probeTool: (env: Record<string, string>) => Promise<{ major: number; text: string }>;
  serverInfo: () => Promise<ServerInfo | null>;
  runDump: (o: RunOptions) => Promise<RunResult>;
  onEvent?: (e: EngineEvent) => Promise<void> | void;
  /** how the background run is started; tests may replace it to control timing */
  schedule?: (fn: () => void) => void;
  log?: { warn: (m: string) => void; error: (m: string) => void };
  baseEnv?: NodeJS.ProcessEnv;
  /** 09CA test seam: the streaming SHA-256 of a file (default: the real one) */
  hashFile?: typeof sha256File;
  /** Password-free global role/role-membership evidence for the database being backed up. */
  captureRoleSnapshot?: (sourceUrl: string) => Promise<RoleSnapshot | null>;
  remoteStore?: BackupRemotePort;
  remoteEnabled?: boolean;
}

export class DbBackupEngine {
  private active: Promise<void> | null = null;
  private child: ChildProcess | null = null;
  private readonly d: EngineDeps;
  constructor(deps: EngineDeps) { this.d = deps; }

  /** Resolves when the current background run (if any) has fully finished (success or failure). */
  idle(): Promise<void> { return this.active ?? Promise.resolve(); }
  get busy(): boolean { return this.active !== null; }

  /** Stops the running pg_dump (service shutdown). The job then ends as FAILED(INTERRUPTED); nothing partial is kept. */
  stop(): void { try { this.child?.kill('SIGTERM'); } catch { /* already gone */ } }

  async enqueue(requestedBy: string | null, scheduleType: JobRecord['scheduleType'] = 'MANUAL'): Promise<JobRecord> {
    const url = this.d.sourceUrl();
    if (!url) throw new DbBackupError('CONFIG', 'No database connection is configured for backups (DB_BACKUP_DATABASE_URL / DATABASE_URL).');
    // fail fast on an unusable connection string / name, before anything is created (the output path here is a placeholder, never used)
    buildPgDumpInvocation(url, '/placeholder/database.dump.partial', this.d.cfg, this.d.baseEnv);
    if (this.active) throw new StorageError('LOCKED', 'A database backup is already queued or running. Wait for it to finish, then try again.');

    const { storage, cfg } = this.d;
    await storage.ensureWritable();
    await storage.recoverStale(this.d.now(), cfg.staleAfterMs).catch((e) => this.d.log?.warn(`Stale backup recovery failed: ${redactText(String(e?.message ?? e))}`));

    let id = newBackupId(this.d.now());
    const lock = await storage.acquireLock(id, cfg.staleAfterMs, this.d.now()); // StorageError(LOCKED) -> HTTP 409
    let record = newJobRecord({ id, now: this.d.now(), database: safeDatabaseName(url), environment: this.d.environment, requestedBy, scheduleType });
    try {
      for (let attempt = 0; ; attempt++) {
        try { await storage.createJob(record); break; } catch (e) {
          if (e instanceof StorageError && e.kind === 'EXISTS' && attempt < 5) { id = newBackupId(this.d.now()); record = { ...record, id }; continue; }
          throw e;
        }
      }
    } catch (e) { await lock.release(); throw e; }

    // mark busy synchronously (before the scheduler runs); idle() resolves only when the run has fully finished
    let finished!: () => void;
    this.active = new Promise<void>((r) => { finished = r; });
    const run = () => { void this.execute(record.id, lock, url, requestedBy, scheduleType).finally(() => { this.active = null; finished(); }); };
    (this.d.schedule ?? ((fn) => { setImmediate(fn); }))(run);
    await this.emit({ type: 'created', record });
    return record;
  }

  private async emit(e: EngineEvent) {
    try { await this.d.onEvent?.(e); } catch (err) { this.d.log?.warn(`Backup event handler failed (${e.type}): ${redactText(String((err as Error)?.message ?? err))}`); }
  }

  private async execute(id: string, lock: { release: () => Promise<void>; touch: () => Promise<void> }, url: string, requestedBy: string | null, scheduleType: JobRecord['scheduleType']): Promise<void> {
    const { storage, cfg } = this.d;
    const warnings: BackupWarning[] = [];
    let secrets: string[] = [];
    let diagnostic: string | null = null;
    let remoteFileName: string | null = null;
    const hb = setInterval(() => { void storage.heartbeat(id, this.d.now()).catch(() => undefined); void lock.touch(); }, HEARTBEAT_MS);
    hb.unref?.();
    try {
      let rec = await storage.updateJob(id, { status: 'RUNNING', startedAt: this.d.now().toISOString(), heartbeatAt: this.d.now().toISOString() });

      // ---- preflight (nothing has been written to the backup area yet)
      const invocation = buildPgDumpInvocation(url, storage.partialPathOf(id), cfg, this.d.baseEnv);
      secrets = invocation.secrets;
      const tool = await this.d.probeTool(invocation.env);
      let serverText: string | null = null;
      let dbSize: number | null = null;
      try {
        const info = await this.d.serverInfo();
        const sv = parseServerVersion(info?.versionNum ?? null);
        serverText = sv?.text ?? null;
        dbSize = info?.databaseSizeBytes ?? null;
        const compat = versionCompatibility(tool.major, sv?.major ?? null);
        if (compat.compatible === false) throw new DbBackupError('VERSION_MISMATCH', compat.message ?? 'pg_dump is older than the database server.');
        if (compat.compatible === null && compat.message) warnings.push({ code: 'SERVER_VERSION_UNKNOWN', message: compat.message });
      } catch (e) {
        if (e instanceof DbBackupError) throw e;
        warnings.push({ code: 'SERVER_VERSION_UNKNOWN', message: 'The database server version could not be read before the backup; pg_dump checks compatibility itself.' });
      }
      rec = await storage.updateJob(id, { toolVersion: tool.text, serverVersion: serverText, databaseSizeBytes: dbSize });

      const free = await storage.freeBytes();
      if (free !== null) {
        if (free < cfg.minFreeBytes) throw new DbBackupError('DISK_FULL', `Only ${Math.floor(free / 1048576)} MB are free on the backup volume (minimum ${Math.floor(cfg.minFreeBytes / 1048576)} MB). Free space or enlarge the volume, then retry.`);
        if (dbSize !== null && free < dbSize) warnings.push({ code: 'LOW_FREE_SPACE', message: 'Free space on the backup volume is smaller than the database. A compressed dump is usually smaller than the database, but check the volume if the backup fails.' });
      }

      // ---- dump to a temporary file in the work folder
      await fs.mkdir(storage.workDirOf(id), { recursive: true, mode: 0o750 });
      const partial = storage.partialPathOf(id);
      // Global roles cannot be part of pg_dump's database snapshot. Bracket the dump with two
      // password-free catalogs; only stable evidence is attached to the resulting archive.
      let roleSnapshotBefore: RoleSnapshot | null = null;
      try { roleSnapshotBefore = await this.d.captureRoleSnapshot?.(url) ?? null; } catch { /* reported as unavailable below */ }
      await this.d.runDump({ file: cfg.pgDumpPath, args: invocation.args, env: invocation.env, timeoutMs: cfg.timeoutMs, secrets, onChild: (c) => { this.child = c; } });
      const st = await fs.stat(partial).catch(() => null);
      if (!st || !st.isFile() || st.size <= 0) throw new DbBackupError('EMPTY_OUTPUT', 'pg_dump finished without producing any data. Nothing was stored as a backup.');

      // pg_dump's custom archive contains object owners and database ACLs, but never the cluster's
      // role attributes or memberships. Capture those separately without password hashes or role
      // settings; absence is explicitly recorded and later makes 09DBB inconclusive.
      let roleSnapshot: RoleSnapshot | null = null;
      try {
        const after = await this.d.captureRoleSnapshot?.(url) ?? null;
        if (roleSnapshotBefore && after && JSON.stringify(roleSnapshotBefore) === JSON.stringify(after)) roleSnapshot = after;
      } catch { /* reported as unavailable below */ }
      if (!roleSnapshot && !warnings.some((w) => w.code === 'ROLE_SNAPSHOT_UNAVAILABLE')) warnings.push({ code: 'ROLE_SNAPSHOT_UNAVAILABLE', message: 'Global role attributes and memberships were missing or changed during the dump window; role fidelity will be INCONCLUSIVE during restore validation.' });

      // ---- 09CA: SHA-256 of the finished dump, streamed from disk (the file is complete: pg_dump exited 0). Nothing is published if this fails.
      let hash: { sha256: string; bytes: number };
      try { hash = await (this.d.hashFile ?? sha256File)(partial); } catch (e) {
        throw new DbBackupError('CHECKSUM_FAILED', `The finished backup could not be checksummed (${e instanceof IntegrityError ? e.kind : 'error'}), so it was not stored as a backup. Retry.`);
      }
      if (hash.bytes !== st.size) throw new DbBackupError('CHECKSUM_FAILED', 'The backup file changed while it was being checksummed, so it was not stored as a backup. Retry.');
      const integrity = generated({ value: hash.sha256, bytes: hash.bytes, at: this.d.now(), scope: 'the final backup file (database.dump) exactly as stored and downloaded' });
      let remoteBackup: JobRecord['remoteBackup'] = null;
      if (this.d.remoteEnabled) {
        if (!this.d.remoteStore) throw new DbBackupError('CONFIG', 'Encrypted remote backup storage is enabled but Cloudflare R2 is not configured.');
        remoteFileName = `${id}.dump`;
        const uploaded = await this.d.remoteStore.uploadBackup({ file: partial, fileName: remoteFileName, kind: scheduleType, database: rec.database ?? 'unknown' });
        const downloaded = await this.d.remoteStore.downloadVerified(remoteFileName, join(storage.root, '.remote-verify-work', id));
        try {
          if (downloaded.manifest.originalSha256 !== hash.sha256 || downloaded.manifest.originalBytes !== hash.bytes) throw new DbBackupError('CHECKSUM_FAILED', 'The downloaded R2 backup does not match the local backup.');
          remoteBackup = {
            status: 'VERIFIED', objectKey: String(uploaded.manifest.objectKey), manifestKey: String(uploaded.manifest.manifestKey),
            encryptedSha256: String(uploaded.manifest.encryptedSha256), encryptedBytes: Number(uploaded.manifest.encryptedBytes),
            keyVersion: String(uploaded.manifest.keyVersion), verifiedAt: this.d.now().toISOString(),
          };
          rec = await storage.updateJob(id, { remoteBackup });
        } finally { await fs.unlink(downloaded.file).catch(() => undefined); }
      }

      // ---- atomic, no-overwrite finalisation
      const completedAt = this.d.now().toISOString();
      const manifest = {
        manifestVersion: MANIFEST_VERSION, id, status: 'COMPLETED', complete: true, backupType: BACKUP_TYPE, format: BACKUP_FORMAT, tool: BACKUP_TOOL,
        toolVersion: tool.text, serverVersion: serverText, database: rec.database, environment: rec.environment, requestedBy,
        createdAt: rec.createdAt, startedAt: rec.startedAt, completedAt, sizeBytes: st.size, databaseSizeBytes: dbSize, file: 'database.dump', warnings,
        pgDumpOptions: invocation.args.filter((a) => !a.startsWith('--file=')),
        roleSnapshot,
        roleSnapshotSha256: roleSnapshot ? createHash('sha256').update(JSON.stringify(roleSnapshot)).digest('hex') : null,
        remoteBackup,
        scope: 'Whole database as produced by pg_dump defaults: schema, data, constraints, indexes, sequence values, views, functions, triggers, extensions, ownership and privileges. Not independently verified in this phase.',
        restoreNote: 'No restore is performed or validated by this phase. Restoring is a manual operator step into a new, empty database.',
        integrity,
      };
      const committed = await storage.commit(id, partial, manifest, { bytes: hash.bytes, sha256: hash.sha256 });
      const done = await storage.updateJob(id, { status: 'COMPLETED', complete: true, integrity, completedAt, sizeBytes: committed.bytes, warnings, heartbeatAt: completedAt });
      await this.emit({ type: 'completed', record: done });
    } catch (e) {
      const failure = this.toFailure(e);
      diagnostic = (e as any)?.diagnostic ?? null;
      let failed: JobRecord | null = null;
      try {
        failed = await storage.updateJob(id, {
          status: 'FAILED', failedAt: this.d.now().toISOString(), failureCode: failure.code, failureMessage: failure.message, warnings,
          diagnostic: diagnostic ? redactText(diagnostic, secrets).slice(0, 700) : null, complete: false, sizeBytes: null, integrity: notAvailable('The backup failed; no checksum exists for it.'),
        });
      } catch (e2) {
        this.d.log?.error(`Could not record the failure of backup ${id}: ${redactText(String((e2 as Error)?.message ?? e2), secrets)}`);
      }
      this.d.log?.error(`Database backup ${id} failed (${failure.code}): ${redactText(failure.message, secrets)}`);
      if (remoteFileName && this.d.remoteStore) await this.d.remoteStore.deleteBackup(remoteFileName).catch(() => undefined);
      if (failed) await this.emit({ type: 'failed', record: failed });
    } finally {
      clearInterval(hb);
      this.child = null;
      await storage.cleanup(id); // the temporary file never outlives the run
      await lock.release();
    }
  }

  private toFailure(e: unknown): { code: DbBackupError['code']; message: string } {
    if (e instanceof DbBackupError) return { code: e.code, message: e.message };
    if (e instanceof StorageError) {
      if (e.kind === 'EXISTS') return { code: 'STORAGE', message: 'A backup with the same id already exists, so nothing was overwritten. Start the backup again.' };
      return { code: 'STORAGE', message: e.message };
    }
    if ((e as any)?.code === 'ENOSPC') return { code: 'DISK_FULL', message: classifyFailure('No space left on device').message };
    this.d.log?.error(`Unexpected backup error: ${redactText(String((e as any)?.message ?? e))}`);
    return { code: 'INTERNAL', message: 'The backup could not be completed because of an unexpected server error. Nothing was stored as a backup. See the server log.' };
  }
}
