/**
 * PHASE 09DBB — the structural validation engine. Pure Node: no Nest, no Prisma.
 *
 * One validation = (1) re-prove the scratch database is disposable and ours, (2) derive the expectation from the ARCHIVE (pg_restore --list and
 * --schema-only script, no connection; the archive's SHA-256 must equal the one recorded when it was verified), (3) read the restored database's
 * catalogs with guarded read-only SELECTs, (4) compare, (5) persist a new immutable attempt.
 *
 * It never throws for an inspection problem: whatever went wrong is a NOT_AVAILABLE record with a fixed code. Only a failure to STORE the record
 * propagates (the caller must not claim a result that was not saved). Order matters: the target proof comes first, so after a safety refusal
 * no pg_restore process and no further SQL exists.
 */
import { promises as fs } from 'node:fs';
import type { RestoreDatabase } from '../../../common/restore-env';
import type { SpawnFn } from '../../db-backup/db-backup.verify-exec';
import type { RestoreEnvironment } from '../db-restore.environment';
import { CatalogInspector, InspectionStopped, ValidationRefused, loadActualCatalog } from './db-validate.catalog';
import type { ActualCatalog } from './db-validate.catalog';
import { compareAll } from './db-validate.compare';
import type { ExtensionManifest } from './db-validate.compare';
import { buildSourceExpectation, parseScript, parseToc } from './db-validate.source';
import type { SourceExpectation } from './db-validate.source';
import { runArchiveInspection, sha256OfFile } from './db-validate.source-exec';
import { ValidationStore } from './db-validate.store';
import { VALIDATION_CONTRACT_VERSION, VALIDATION_NOTE, VALIDATION_PHASE, notAvailableSection, overallOf, safeText, validationIdOf } from './db-validate.types';
import type { RestoreStrategyFacts, SectionName, SourceFacts, ValidationRecord, ValidationSection, ValidationTrigger } from './db-validate.types';
import type { RoleSnapshot } from '../../../common/restore-env/role-fidelity';

export interface ValidationEngineDeps {
  store: ValidationStore;
  /** absolute path of the 09B archive of a backup (never shown) */
  archivePathOf: (backupId: string) => string;
  now?: () => Date;
  spawnFn?: SpawnFn;
  baseEnv?: NodeJS.ProcessEnv;
  /** upper bound of one validation (default: min(RESTORE_TEST_TIMEOUT_MS, 15 min)) */
  timeoutMs?: number;
  killGraceMs?: number;
  roleSnapshotOf?: (backupId: string) => Promise<RoleSnapshot | null>;
}
export interface ValidationRunInput {
  runId: string;
  backupId: string;
  trigger: ValidationTrigger;
  requestedBy: string | null;
  env: RestoreEnvironment;
  handle: RestoreDatabase;
  /** the pg_restore options recorded by 09DBA for this run (null = unknown) */
  restoreArgs: string[] | null;
  /** facts recorded when the archive was verified */
  verification: { checksumSha256: string | null; archiveBytes: number | null; tocEntries: number | null } | null;
  signal?: AbortSignal;
  manifest?: ExtensionManifest | null;
}

export function strategyFromArgs(args: string[] | null): RestoreStrategyFacts {
  if (!Array.isArray(args)) return { ownershipSkipped: true, aclSkipped: true, optionsKnown: false };
  const has = (long: string, short: string) => args.some((a) => a === long || a === short);
  return { ownershipSkipped: has('--no-owner', '-O'), aclSkipped: has('--no-acl', '-x'), optionsKnown: true };
}

const NA_SUMMARY = 'Not inspected; this is NOT a pass.';
const allNotAvailable = (code: string, message: string): Record<SectionName, ValidationSection> => ({
  schema: notAvailableSection(code, message, NA_SUMMARY), roles: notAvailableSection(code, message, NA_SUMMARY), ownership: notAvailableSection(code, message, NA_SUMMARY),
  acl: notAvailableSection(code, message, NA_SUMMARY), extensions: notAvailableSection(code, message, NA_SUMMARY),
});

export class RestoreValidationEngine {
  private readonly d: ValidationEngineDeps;
  private readonly now: () => Date;
  constructor(deps: ValidationEngineDeps) { this.d = deps; this.now = deps.now ?? (() => new Date()); }

  async validate(i: ValidationRunInput): Promise<ValidationRecord> {
    const started = this.now(); const attempt = await this.d.store.nextAttempt(i.runId);
    const strategy = strategyFromArgs(i.restoreArgs);
    let sections: Record<SectionName, ValidationSection>; let inspected = false; let source: SourceFacts | null = null; let failureCode: string | null = null; let failureMessage: string | null = null;
    try {
      const r = await this.inspect(i, strategy);
      sections = r.sections; inspected = r.inspected; source = r.source; failureCode = r.failureCode; failureMessage = r.failureMessage;
    } catch (e) {
      sections = allNotAvailable('VALIDATION_INTERNAL_ERROR', 'The validation failed because of an internal error. Nothing was concluded.');
      failureCode = 'VALIDATION_INTERNAL_ERROR'; failureMessage = 'The validation failed because of an internal error.';
      void e;
    }
    const finished = this.now(); const overall = overallOf(sections);
    const rec: ValidationRecord = {
      contractVersion: VALIDATION_CONTRACT_VERSION, phase: VALIDATION_PHASE, validationId: validationIdOf(i.runId, attempt), attempt, runId: i.runId, backupId: i.backupId, trigger: i.trigger, requestedBy: i.requestedBy,
      startedAt: started.toISOString(), finishedAt: finished.toISOString(), durationMs: Math.max(0, finished.getTime() - started.getTime()), databaseInspected: inspected, overall, fullyValidated: overall === 'PASSED', recoveryReady: false,
      strategy, source, sections, failureCode, failureMessage: failureMessage === null ? null : safeText(failureMessage), note: VALIDATION_NOTE,
    };
    await this.d.store.write(rec);
    return rec;
  }

  private async inspect(i: ValidationRunInput, strategy: RestoreStrategyFacts) {
    const port = i.env.inspection;
    const none = (code: string, message: string) => ({ sections: allNotAvailable(code, message), inspected: false, source: null as SourceFacts | null, failureCode: code, failureMessage: message });
    if (!port) return none('INSPECTION_UNAVAILABLE', 'The restore environment offers no inspection channel, so the restored database cannot be inspected.');
    const timeoutMs = Math.max(5000, this.d.timeoutMs ?? Math.min(i.env.config.timeoutMs, 15 * 60_000));
    const deadlineAt = Date.now() + timeoutMs;
    const ins = new CatalogInspector(port, i.handle, { signal: i.signal, deadlineAt });

    // 1. the target is proven BEFORE any process or further statement exists
    try { await ins.prove(); } catch (e) {
      if (e instanceof ValidationRefused) return none(e.code, e.message);
      if (e instanceof InspectionStopped) return none(e.code === 'TIMEOUT' ? 'VALIDATION_TIMEOUT' : 'VALIDATION_ABORTED', 'The validation was stopped before it started.');
      return none('TARGET_REFUSED', 'The scratch database could not be proven to be disposable. Nothing was inspected.');
    }

    // 2. the expectation, from the archive itself
    const src = await this.deriveSource(i, deadlineAt);

    // 3. the restored database
    let actual: ActualCatalog | null = null; let actualCode: string | null = null; let failureCode: string | null = null; let failureMessage: string | null = null;
    try { actual = await loadActualCatalog(ins); } catch (e) {
      actual = null;
      if (e instanceof ValidationRefused) { actualCode = e.code; failureCode = e.code; failureMessage = e.message; } else { actualCode = 'QUERY_FAILED'; failureCode = 'QUERY_FAILED'; failureMessage = 'The restored database could not be inspected.'; }
    }
    if (actual && !actual.meta) { actualCode = actual.metaCode ?? 'META_UNAVAILABLE'; failureCode = actualCode; failureMessage = 'The restored database did not answer the first inspection query.'; actual = null; }
    if (actual?.stopCode) { failureCode = actual.stopCode === 'TIMEOUT' ? 'VALIDATION_TIMEOUT' : 'VALIDATION_ABORTED'; failureMessage = 'The validation was stopped before every part of the database was read.'; }
    if (!failureCode && (!src.expectation || src.code)) { failureCode = src.code ?? 'SOURCE_UNAVAILABLE'; failureMessage = src.expectation ? 'The schema script of the backup could not be produced; the comparison is incomplete.' : 'The expected objects could not be derived from the backup.'; }

    // 4. compare
    let roleSnapshot: RoleSnapshot | null = null;
    try { roleSnapshot = await this.d.roleSnapshotOf?.(i.backupId) ?? null; } catch { roleSnapshot = null; }
    const sections = compareAll({ strategy, source: src.expectation, sourceCode: src.code, actual, actualCode, manifest: i.manifest ?? null, roleSnapshot });
    const inspected = ins.completed > 0 && actual !== null;
    const e = src.expectation;
    const facts: SourceFacts | null = e ? {
      derivedFrom: 'pg_restore --list and pg_restore --schema-only (no database connection)', tocEntries: e.tocEntries, tocUnparsedLines: e.tocUnparsedLines, scriptStatements: e.script?.statements ?? null,
      scriptUnparsedStatements: e.script?.unparsed ?? 0, sourceRoles: new Set([...e.roles.owners, ...e.roles.grantees, ...e.roles.defaultAclRoles]).size, aclEntries: e.aclEntryCount + e.defaultAclEntryCount, archiveSha256Verified: src.shaVerified,
    } : null;
    return { sections, inspected, source: facts, failureCode, failureMessage };
  }

  /** The archive must be the verified one (SHA-256 + size unchanged before and after); otherwise there is NO expectation. */
  private async deriveSource(i: ValidationRunInput, deadlineAt: number): Promise<{ expectation: SourceExpectation | null; code: string | null; shaVerified: boolean }> {
    const fail = (code: string) => ({ expectation: null, code, shaVerified: false });
    const v = i.verification;
    if (!v || !v.checksumSha256) return fail('SOURCE_NOT_VERIFIED');
    let path: string;
    try { path = this.d.archivePathOf(i.backupId); } catch { return fail('SOURCE_ARCHIVE_MISSING'); }
    const before = await fs.lstat(path).catch(() => null);
    if (!before || !before.isFile() || before.isSymbolicLink()) return fail('SOURCE_ARCHIVE_MISSING');
    if (v.archiveBytes !== null && before.size !== v.archiveBytes) return fail('SOURCE_ARCHIVE_CHANGED');
    try { if ((await sha256OfFile(path, i.signal)) !== v.checksumSha256) return fail('SOURCE_ARCHIVE_CHANGED'); } catch { return fail(i.signal?.aborted ? 'VALIDATION_ABORTED' : 'SOURCE_ARCHIVE_UNREADABLE'); }
    const run = (view: 'LIST' | 'SCRIPT') => runArchiveInspection({ view, pgRestorePath: i.env.config.pgRestorePath, archivePath: path, timeoutMs: Math.max(1000, deadlineAt - Date.now()), killGraceMs: this.d.killGraceMs, signal: i.signal, spawnFn: this.d.spawnFn, baseEnv: this.d.baseEnv });
    const list = await run('LIST');
    if (!list.ok) return fail(`SOURCE_LIST_${list.code}`);
    const toc = parseToc(list.stdout);
    const script = await run('SCRIPT');
    const parsed = script.ok ? parseScript(script.stdout) : null;
    const after = await fs.lstat(path).catch(() => null);
    if (!after || after.size !== before.size || Math.trunc(after.mtimeMs) !== Math.trunc(before.mtimeMs) || Math.trunc(after.ctimeMs) !== Math.trunc(before.ctimeMs)) return fail('SOURCE_ARCHIVE_CHANGED');
    return { expectation: buildSourceExpectation(toc, parsed, v.tocEntries), code: script.ok ? null : `SOURCE_SCRIPT_${script.code}`, shaVerified: true };
  }
}
