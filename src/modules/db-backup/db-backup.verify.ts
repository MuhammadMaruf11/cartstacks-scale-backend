/**
 * PHASE 09CB — PostgreSQL backup verification engine (09B backups). No Nest, no Prisma, NO DATABASE CONNECTION of any kind.
 *
 * READ-ONLY and STRUCTURAL. A run is VERIFIED only when ALL of these pass:
 *   1. the backup record is COMPLETED and its dump file is a regular file (no symlink) of the recorded size,
 *   2. the SHA-256 of the stored file, streamed, equals the checksum generated when the backup was created (and the sidecar manifest,
 *      when present, does not contradict the record),
 *   3. the file starts with the custom-format magic (PGDMP),
 *   4. `pg_restore --list <file>` exits 0 within the deadline and prints a table of contents with entries,
 *   5. the file did not change while it was being verified.
 *
 * `pg_restore --list` only reads the archive's table of contents. A VERIFIED backup is therefore proven intact (checksum) and readable
 * (TOC), NOT restorable: nothing is restored, no SQL from the backup is executed, no database is contacted (the child gets no PG*
 * variable, no connection string, no password, and no connection flag). Restore rehearsal is Phase 09D.
 */
import type { DbBackupStorage } from './db-backup.storage';
import { StorageError } from './db-backup.storage';
import { isValidBackupId } from './db-backup.util';
import type { JobRecord } from './db-backup.util';
import { buildListArgs, buildRestoreEnv, buildVersionArgs, classifyRestoreFailure, runTool } from './db-backup.verify-exec';
import type { SpawnFn, ToolResult } from './db-backup.verify-exec';
import { IntegrityError, isChecksummed, normalizeIntegrity } from '../../common/integrity/archive-integrity';
import { CheckCollector, bindingFileFields, redactSensitive } from '../../common/integrity/archive-verification';
import type { EngineOutcome, FailureCode } from '../../common/integrity/archive-verification';
import { AbortedError, openRegularFile, readSmallFile, sha256Handle, stillSameFile, throwIfAborted } from '../../common/integrity/safe-file';
import type { OpenedFile } from '../../common/integrity/safe-file';
import type { VerifyContext } from '../../common/integrity/verification-runner';
import { resolve as resolvePath } from 'node:path';

const SAFE_TOOL_PATH = /^[A-Za-z0-9_./+-]{1,200}$/;
export const PG_MAGIC = Buffer.from('PGDMP', 'ascii');

export interface DbVerifyConfig {
  /** deadline of the whole run (hashing + pg_restore) */
  timeoutMs: number;
  maxBackupBytes: number;
  pgRestorePath: string;
  /** deadline of one pg_restore process */
  listTimeoutMs: number;
  maxOutputBytes: number;
  killGraceMs: number;
}

export function pgRestorePathProblem(p: string): string | null {
  if (!SAFE_TOOL_PATH.test(p)) return 'DB_BACKUP_PG_RESTORE_PATH may only contain letters, digits and _ . / + - (no spaces or shell characters).';
  if (p.includes('..')) return 'DB_BACKUP_PG_RESTORE_PATH must not contain "..".';
  if (p.startsWith('-')) return 'DB_BACKUP_PG_RESTORE_PATH must not start with "-".';
  return null;
}

export function dbVerifyConfigFromEnv(env: NodeJS.ProcessEnv = process.env): DbVerifyConfig {
  const num = (v: string | undefined, d: number, lo: number, hi: number) => { const x = Number(v); return v !== undefined && v !== '' && Number.isFinite(x) && x >= lo ? Math.min(Math.floor(x), hi) : d; };
  const rawPath = (env.DB_BACKUP_PG_RESTORE_PATH ?? '').trim() || 'pg_restore';
  const timeoutMs = num(env.DB_BACKUP_VERIFY_TIMEOUT_MS, 60 * 60 * 1000, 10_000, 12 * 60 * 60 * 1000);
  return {
    timeoutMs,
    maxBackupBytes: num(env.DB_BACKUP_VERIFY_MAX_GB, 200, 1, 10_000) * 1024 * 1024 * 1024,
    pgRestorePath: pgRestorePathProblem(rawPath) ? 'pg_restore' : rawPath,
    listTimeoutMs: Math.min(num(env.DB_BACKUP_VERIFY_LIST_TIMEOUT_MS, 10 * 60 * 1000, 5_000, 6 * 60 * 60 * 1000), timeoutMs),
    maxOutputBytes: num(env.DB_BACKUP_VERIFY_MAX_OUTPUT_MB, 64, 1, 4096) * 1024 * 1024,
    killGraceMs: 3000,
  };
}

export const DB_LIMITATIONS: string[] = [
  'pg_restore --list only reads the archive table of contents. Together with the checksum it shows the backup is intact and readable; it does NOT prove the backup can be restored. Restore rehearsal is Phase 09D.',
  'No database was contacted and nothing from the backup was executed or restored.',
  'The checksum is stored beside the backup: someone who can rewrite both the backup and its record can defeat the check.',
];

const majorOf = (v: string | null | undefined): number | null => { const m = /(\d{1,3})(?:\.\d+)*/.exec(v ?? ''); return m ? Number(m[1]) : null; };

export interface DbVerifyDeps { storage: DbBackupStorage; cfg: DbVerifyConfig; spawnFn?: SpawnFn; baseEnv?: NodeJS.ProcessEnv; secrets?: () => string[] }

export async function verifyDbBackup(deps: DbVerifyDeps, id: string, ctx: VerifyContext, archivePathOverride?: string): Promise<EngineOutcome> {
  const { storage, cfg } = deps;
  const extra = (deps.secrets?.() ?? []).filter(Boolean);
  const secrets = [storage.root, ctx.workDir, ...extra];
  secrets.forEach(ctx.addSecret);
  const c = new CheckCollector(secrets);
  const details: Record<string, unknown> = {};
  const done = (clean: 'VERIFIED' | 'NOT_AVAILABLE', binding: EngineOutcome['binding'] = null): EngineOutcome => ({ outcome: c.failed ? 'VERIFICATION_FAILED' : clean, failures: c.failures, checks: c.checks, details, binding, limitations: DB_LIMITATIONS });

  if (!isValidBackupId(id)) { c.fail('BACKUP_NOT_FOUND', 'The backup id is not valid.'); return done('NOT_AVAILABLE'); }

  // ---- 1. record + file
  let rec: JobRecord;
  try { rec = await storage.readJob(id); } catch (e) {
    if (e instanceof StorageError && e.kind === 'NOT_FOUND') c.fail('BACKUP_NOT_FOUND', 'The backup record does not exist.');
    else c.fail('ARCHIVE_UNREADABLE', 'The backup record could not be read.');
    return done('NOT_AVAILABLE');
  }
  if (rec.status !== 'COMPLETED' || rec.complete !== true) { c.fail('BACKUP_NOT_COMPLETE', 'Only a completed backup can be verified.'); return done('NOT_AVAILABLE'); }
  const dumpPath = resolvePath(archivePathOverride ?? storage.dumpPathOf(id));
  ctx.addSecret(dumpPath);

  let file: OpenedFile;
  try { file = await openRegularFile(dumpPath); } catch (e) {
    const k = e instanceof IntegrityError ? e.kind : 'READ_FAILED';
    const fc: FailureCode = k === 'MISSING' ? 'ARCHIVE_NOT_FOUND' : k === 'NOT_A_FILE' ? 'ARCHIVE_NOT_A_FILE' : 'ARCHIVE_UNREADABLE';
    c.fail(fc, fc === 'ARCHIVE_NOT_FOUND' ? 'The backup file is no longer on disk.' : fc === 'ARCHIVE_NOT_A_FILE' ? 'The backup path is not a regular file.' : 'The backup file cannot be read.');
    return done('NOT_AVAILABLE');
  }
  try {
    c.pass('BACKUP_LOCATED', 'The backup file was found and is a regular file.');
    details.archiveBytes = file.size;
    if (file.size > cfg.maxBackupBytes) { c.fail('FILE_TOO_LARGE', 'The backup is larger than the configured verification limit (DB_BACKUP_VERIFY_MAX_GB). It was not examined.'); return done('NOT_AVAILABLE'); }
    if (file.size === 0) { c.fail('ARCHIVE_UNREADABLE', 'The backup file is empty.'); return done('NOT_AVAILABLE'); }
    if (rec.sizeBytes !== null && rec.sizeBytes !== file.size) c.fail('SIZE_MISMATCH', `The backup file is ${file.size} bytes but its record says ${rec.sizeBytes}.`);
    else c.pass('RECORD_SIZE', 'The backup file size matches the backup record.');

    // ---- 2. checksum
    const integrity = normalizeIntegrity(rec.integrity);
    const hasChecksum = isChecksummed(integrity);
    if (hasChecksum) {
      const expect = integrity.checksum;
      if (file.size !== expect.bytes) c.fail('SIZE_MISMATCH', `The backup file is ${file.size} bytes but its checksum record covers ${expect.bytes}.`); else c.pass('CHECKSUM_SIZE', 'The backup size matches the checksum record.');
      try {
        const h = await sha256Handle(file.fh, { signal: ctx.signal });
        if (h.bytes !== file.size) c.fail('FILE_CHANGED_DURING_VERIFICATION', 'The backup changed while its checksum was being calculated.');
        else if (h.sha256 !== expect.value) c.fail('CHECKSUM_MISMATCH', 'The SHA-256 of the backup does not match the checksum generated when it was created (the file was modified, damaged or replaced).');
        else c.pass('CHECKSUM', 'The SHA-256 of the backup matches the checksum generated when it was created.');
      } catch (e) {
        if (e instanceof AbortedError) throw e;
        c.fail('ARCHIVE_UNREADABLE', 'The backup could not be read completely while its checksum was calculated.');
      }
      await checkSidecar(storage, id, integrity.checksum.value, integrity.checksum.bytes, c, details);
    } else {
      c.skip('CHECKSUM', 'No checksum is available for this backup (made before checksums were introduced, or the checksum could not be stored), so it cannot be verified against one.');
    }

    // ---- 3. custom-format magic
    const head = Buffer.alloc(PG_MAGIC.length);
    let gotMagic = false;
    try { const r = await file.fh.read(head, 0, head.length, 0); gotMagic = r.bytesRead === head.length && head.equals(PG_MAGIC); } catch { gotMagic = false; }
    if (gotMagic) c.pass('CUSTOM_FORMAT_HEADER', 'The file starts with the PostgreSQL custom-format header.');
    else c.fail('NOT_CUSTOM_FORMAT', 'The file does not start with the PostgreSQL custom-format header (PGDMP): it is not a pg_dump custom-format archive, or it is damaged.');
    throwIfAborted(ctx.signal);

    // ---- 4. pg_restore --list (structural only)
    if (gotMagic) await listToc(deps, dumpPath, rec, ctx, c, details);
    else c.skip('PG_RESTORE_LIST', 'pg_restore was not run because the file header is not a custom-format archive.');

    // ---- 5. unchanged
    if (await stillSameFile(dumpPath, file)) c.pass('BACKUP_UNCHANGED', 'The backup file was not modified while it was being verified.');
    else c.fail('FILE_CHANGED_DURING_VERIFICATION', 'The backup file changed while it was being verified.');

    const binding = hasChecksum ? { checksumSha256: integrity.checksum.value, checksumBytes: integrity.checksum.bytes, ...bindingFileFields(file) } : null;
    return done(hasChecksum && !c.checks.some((x) => x.status === 'SKIPPED') ? 'VERIFIED' : 'NOT_AVAILABLE', binding);
  } finally {
    await file.fh.close().catch(() => undefined);
  }
}

/** The sidecar manifest must not contradict the job record. Missing / unreadable sidecars are reported in details, never as a pass. */
async function checkSidecar(storage: DbBackupStorage, id: string, value: string | null, bytes: number | null, c: CheckCollector, details: Record<string, unknown>): Promise<void> {
  let doc: any;
  try { doc = JSON.parse((await readSmallFile(storage.manifestPathOf(id), 1024 * 1024)).toString('utf8')); } catch (e) {
    details.manifestSidecar = e instanceof IntegrityError && e.kind === 'MISSING' ? 'absent' : 'unreadable';
    return;
  }
  const mi = normalizeIntegrity(doc?.integrity);
  if (!isChecksummed(mi)) { details.manifestSidecar = 'no-checksum'; return; }
  if (mi.checksum.value !== value || mi.checksum.bytes !== bytes) c.fail('RECORD_INCONSISTENT', 'The checksum in the backup record and in its sidecar manifest differ.');
  else { details.manifestSidecar = 'consistent'; c.pass('SIDECAR_CONSISTENT', 'The backup record and its sidecar manifest agree on the checksum.'); }
}

async function listToc(deps: DbVerifyDeps, dumpPath: string, rec: JobRecord, ctx: VerifyContext, c: CheckCollector, details: Record<string, unknown>): Promise<void> {
  const { cfg } = deps;
  const env = buildRestoreEnv(ctx.workDir, deps.baseEnv ?? process.env);
  const secrets = [dumpPath, ctx.workDir, deps.storage.root, ...(deps.secrets?.() ?? [])];
  const common = { file: cfg.pgRestorePath, env, cwd: ctx.workDir, killGraceMs: cfg.killGraceMs, signal: ctx.signal, secrets, maxOutputBytes: cfg.maxOutputBytes };

  // tool present? (also records its version)
  const v = await runTool({ ...common, args: buildVersionArgs(), timeoutMs: 10_000, maxOutputBytes: 64 * 1024 }, deps.spawnFn);
  throwIfAborted(ctx.signal);
  if (v.spawnError || v.exitCode !== 0 || !/\d+(?:\.\d+)*/.test(v.stdoutText)) {
    c.fail('PG_RESTORE_MISSING', v.spawnError?.code === 'ENOENT' || v.spawnError?.code === 'EACCES' || v.spawnError
      ? 'The PostgreSQL client tool pg_restore was not found on the server. Run the backend from the production image (it contains pg_restore) or install the PostgreSQL client tools (DB_BACKUP_PG_RESTORE_PATH), then verify again.'
      : 'The file configured as pg_restore did not report a version. Check DB_BACKUP_PG_RESTORE_PATH.');
    return;
  }
  const versionText = /(\d{1,3}(?:\.\d+)*)/.exec(v.stdoutText)?.[1] ?? null;
  details.pgRestoreVersion = versionText;
  const restoreMajor = majorOf(versionText); const dumpMajor = majorOf(rec.toolVersion);
  if (restoreMajor !== null && dumpMajor !== null && restoreMajor < dumpMajor) details.warning = `pg_restore ${restoreMajor} is older than the pg_dump ${dumpMajor} that created this backup; it may not be able to read it.`;

  const r: ToolResult = await runTool({ ...common, args: buildListArgs(dumpPath), timeoutMs: cfg.listTimeoutMs, parseToc: true }, deps.spawnFn);
  throwIfAborted(ctx.signal);
  const toc = r.toc;
  if (toc) Object.assign(details, { tocEntries: toc.entries, tocDeclaredEntries: toc.declaredEntries, archiveFormat: toc.format, archiveVersion: toc.archiveVersion, compression: toc.compression, dumpedFromVersion: toc.dumpedFromVersion, dumpedByVersion: toc.dumpedByVersion });

  if (r.spawnError) { c.fail('PG_RESTORE_MISSING', 'pg_restore could not be started.'); return; }
  if (r.timedOut) { c.fail('PG_RESTORE_TIMEOUT', `pg_restore did not finish listing the archive within ${Math.max(1, Math.round(cfg.listTimeoutMs / 60000))} minute(s) and was stopped (DB_BACKUP_VERIFY_LIST_TIMEOUT_MS).`); return; }
  if (r.aborted) throw new AbortedError();
  if (r.outputLimit) { c.fail('PG_RESTORE_OUTPUT_LIMIT', 'pg_restore printed more output than the verification limit and was stopped (DB_BACKUP_VERIFY_MAX_OUTPUT_MB).'); return; }
  if (r.exitCode !== 0) {
    if (r.signal) { c.fail('PG_RESTORE_FAILED', 'pg_restore was stopped by a signal before it finished listing the archive.'); return; }
    const k = classifyRestoreFailure(r.stderr);
    c.fail(k.code, k.message);
    return;
  }
  if (!toc || toc.entries === 0) { c.fail('TOC_EMPTY', 'pg_restore exited normally but listed no entries: the archive table of contents is empty or unreadable.'); return; }
  if (toc.format !== null && toc.format.toUpperCase() !== 'CUSTOM') { c.fail('NOT_CUSTOM_FORMAT', 'pg_restore reports that this archive is not in the custom format.'); return; }
  c.pass('PG_RESTORE_LIST', `pg_restore --list read the archive table of contents (${toc.entries} entries). This is a structural check only, not a restore test.`);
}

export const redactDbMessage = (m: unknown, secrets: string[] = []): string => redactSensitive(m, secrets);
