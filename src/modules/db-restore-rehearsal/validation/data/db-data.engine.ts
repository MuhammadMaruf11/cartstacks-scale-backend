/**
 * PHASE 09DBC — one data validation of a restored scratch database.
 *
 *   prerequisite (09DBB record of the same run/backup, never bypassed)  ->  prove the target  ->  expected counts from the ARCHIVE
 *   (sha-verified, streamed, no connection)  ->  catalog reads  ->  rowCounts / dataIntegrity / prismaMigrations (each its own status and
 *   its own failure isolation)  ->  one immutable record.
 *
 * It never writes to the database, never runs a Prisma or migration command, never touches the run / 09DBB / backup records, and never
 * says recovery-ready. A refused target proof stops all SQL at once; whatever was already concluded stays recorded.
 */
import { promises as fs } from 'node:fs';
import type { RestoreEnvironment } from '../../db-restore.environment';
import type { RestoreDatabase } from '../../../../common/restore-env';
import type { SpawnFn } from '../../../db-backup/db-backup.verify-exec';
import { ValidationStore } from '../db-validate.store';
import { parseToc } from '../db-validate.source';
import { runArchiveInspection, sha256OfFile } from '../db-validate.source-exec';
import { DataInspector, InspectionStopped, ValidationRefused } from './db-data.inspector';
import { DEFAULT_ROWCOUNT_OPTIONS, parseRelations, relKey, validateRowCounts } from './db-data.rowcounts';
import type { Expectation, RowCountOptions } from './db-data.rowcounts';
import { DEFAULT_INTEGRITY_OPTIONS, parseCheckConstraints, parseKeyConstraints, parseSequences, validateIntegrity } from './db-data.integrity';
import type { IntegrityOptions } from './db-data.integrity';
import { validateMigrations } from './db-data.prisma';
import type { SourceMigrations } from './db-data.prisma';
import { readSourceMigrations } from './db-data.source-migrations';
import { DEFAULT_MAX_STREAM_BYTES, streamArchiveData } from './db-data.stream';
import { DataValidationStore } from './db-data.store';
import { DATA_CONTRACT_VERSION, DATA_NOTE, DATA_PHASE, DATA_SECTION_NAMES, boundSkipped, dataValidationIdOf, notAvailableDataSection, overallOfData, safeText } from './db-data.types';
import type { DataSection, DataSectionName, DataSourceFacts, DataValidationRecord, MigrationSummary, PrerequisiteFacts, RowCountDetails, SkippedCheck } from './db-data.types';
import type { ValidationRecord, ValidationTrigger } from '../db-validate.types';

export interface DataEngineDeps {
  store: DataValidationStore;
  /** the 09DBB store: the structural validation of the same run is a prerequisite */
  structuralStore: ValidationStore;
  archivePathOf: (backupId: string) => string;
  now?: () => Date; spawnFn?: SpawnFn; baseEnv?: NodeJS.ProcessEnv;
  /** upper bound of one data validation (default min(RESTORE_TEST_TIMEOUT_MS, 30 min)) */
  timeoutMs?: number; killGraceMs?: number;
  statementTimeoutMs?: number; maxStreamBytes?: number;
  rowCount?: Partial<RowCountOptions>; integrity?: Partial<IntegrityOptions>;
  sourceMigrations?: () => Promise<SourceMigrations>;
}
export interface DataRunInput {
  runId: string; backupId: string; trigger: ValidationTrigger; requestedBy: string | null; env: RestoreEnvironment; handle: RestoreDatabase;
  verification: { checksumSha256: string | null; archiveBytes: number | null; tocEntries: number | null } | null; signal?: AbortSignal;
}

const NA = 'Not inspected; this is NOT a pass.';
const allNa = (code: string, message: string): Record<DataSectionName, DataSection> => ({ rowCounts: notAvailableDataSection(code, message, NA), dataIntegrity: notAvailableDataSection(code, message, NA), prismaMigrations: notAvailableDataSection(code, message, NA) });

export class RestoreDataValidationEngine {
  private readonly now: () => Date;
  private readonly d: DataEngineDeps;
  constructor(deps: DataEngineDeps) { this.d = deps; this.now = deps.now ?? (() => new Date()); }

  private async prerequisite(i: DataRunInput): Promise<PrerequisiteFacts> {
    let rec: ValidationRecord | null = null;
    try { rec = (await this.d.structuralStore.latest(i.runId)).record; } catch { return { structuralValidationId: null, structuralOverall: null, satisfied: false, reason: 'STRUCTURAL_VALIDATION_UNREADABLE' }; }
    if (!rec) return { structuralValidationId: null, structuralOverall: null, satisfied: false, reason: 'STRUCTURAL_VALIDATION_MISSING' };
    const base = { structuralValidationId: rec.validationId, structuralOverall: rec.overall };
    if (rec.backupId !== i.backupId) return { ...base, satisfied: false, reason: 'STRUCTURAL_VALIDATION_BACKUP_MISMATCH' };
    if (rec.overall === 'FAILED') return { ...base, satisfied: false, reason: 'STRUCTURAL_VALIDATION_FAILED' };
    if (rec.overall === 'NOT_AVAILABLE') return { ...base, satisfied: false, reason: 'STRUCTURAL_VALIDATION_NOT_AVAILABLE' };
    return { ...base, satisfied: true, reason: rec.overall === 'PASSED' ? 'STRUCTURAL_VALIDATION_PASSED' : 'STRUCTURAL_VALIDATION_INCONCLUSIVE_CARRIED' };
  }

  async validate(i: DataRunInput): Promise<DataValidationRecord> {
    const started = this.now(); const attempt = await this.d.store.nextAttempt(i.runId); const prerequisite = await this.prerequisite(i);
    let out: Inspected;
    try { out = prerequisite.satisfied ? await this.inspect(i) : { ...none('PREREQUISITE_NOT_MET', 'The structural validation of this run is missing, failed or unavailable, so the data was not inspected.'), failureCode: prerequisite.reason }; }
    catch { out = none('DATA_VALIDATION_INTERNAL_ERROR', 'The data validation failed because of an internal error. Nothing was concluded.'); }
    const finished = this.now(); const overall = overallOfData(out.sections, prerequisite);
    const rec: DataValidationRecord = {
      contractVersion: DATA_CONTRACT_VERSION, phase: DATA_PHASE, dataValidationId: dataValidationIdOf(i.runId, attempt), attempt, runId: i.runId, backupId: i.backupId, trigger: i.trigger, requestedBy: i.requestedBy, prerequisite,
      startedAt: started.toISOString(), finishedAt: finished.toISOString(), durationMs: Math.max(0, finished.getTime() - started.getTime()),
      inspectionCompleted: out.completed && out.inspected && overall !== 'NOT_AVAILABLE', databaseInspected: out.inspected, readOnlyEnforcement: out.enforcement, overall, fullyValidated: overall === 'PASSED', recoveryReady: false,
      source: out.source, sections: out.sections, rowCountDetails: out.rowCountDetails, migrationSummary: out.migrationSummary, skipped: boundSkipped(out.skipped), timedOut: boundSkipped(out.timedOut),
      failureCode: out.failureCode, failureMessage: out.failureMessage === null ? null : safeText(out.failureMessage), note: DATA_NOTE,
    };
    if (rec.fullyValidated && !rec.inspectionCompleted) { rec.overall = 'INCONCLUSIVE'; rec.fullyValidated = false; }
    await this.d.store.write(rec);
    return rec;
  }

  private async inspect(i: DataRunInput): Promise<Inspected> {
    const port = i.env.inspection;
    if (!port) return none('INSPECTION_UNAVAILABLE', 'The restore environment offers no inspection channel, so the restored database cannot be inspected.');
    const timeoutMs = Math.max(5000, this.d.timeoutMs ?? Math.min(i.env.config.timeoutMs, 30 * 60_000)); const deadlineAt = Date.now() + timeoutMs;
    const statementTimeoutMs = Math.max(500, this.d.statementTimeoutMs ?? 60_000);
    const ins = new DataInspector(port, i.handle, { signal: i.signal, deadlineAt, statementTimeoutMs });
    const r = baseResult(ins.enforcement);
    // 1. prove the target BEFORE any process or statement exists
    try { await ins.prove(); } catch (e) { return { ...none(refusalCode(e), 'The scratch database could not be proven to be disposable. Nothing was inspected.'), enforcement: ins.enforcement }; }
    let refused: string | null = null;
    const guard = async <T>(f: () => Promise<T>): Promise<T | null> => { if (refused) return null; try { return await f(); } catch (e) { if (e instanceof ValidationRefused) { refused = e.code; return null; } if (e instanceof InspectionStopped) { r.stopped = e.code; return null; } throw e; } };

    // 2. expected counts from the archive
    const src = await this.deriveExpectation(i, deadlineAt);
    if (src.ok) r.source = src.facts;
    // 3. catalog
    const rel = await guard(() => ins.part('relations'));
    const keys = await guard(() => ins.part('keyConstraints')); const chk = await guard(() => ins.part('checkConstraints')); const seq = await guard(() => ins.part('sequences'));
    const relations = rel?.ok ? parseRelations(rel.rows) : null;

    // 4. rowCounts
    let counts = new Map<string, number>();
    if (refused) r.sections.rowCounts = notAvailableDataSection(refused, 'The target could not be proven to be disposable; nothing was inspected.', NA);
    else if (!src.ok) r.sections.rowCounts = notAvailableDataSection('ROWCOUNT_SOURCE_UNAVAILABLE', `The expected row counts could not be derived from the backup (${src.code}). No expected value was invented.`, 'Expected row counts are unavailable; this is NOT a pass.');
    else if (!relations) r.sections.rowCounts = notAvailableDataSection('ROWCOUNT_CATALOG_UNAVAILABLE', 'The table list of the restored database could not be read.', NA);
    else {
      const res = await guard(() => validateRowCounts(ins, relations, src.expectation, { ...DEFAULT_ROWCOUNT_OPTIONS, statementTimeoutMs, ...(this.d.rowCount ?? {}) }));
      if (res) { r.sections.rowCounts = res.section; r.rowCountDetails = res.details; counts = res.actual; r.skipped.push(...res.skipped); r.timedOut.push(...res.timedOut); if (res.stopped) r.stopped = res.stopped; }
      else r.sections.rowCounts = notAvailableDataSection(refused ?? 'ROWCOUNT_STOPPED', 'The inspection stopped before row counts were validated.', NA);
    }
    // 5. dataIntegrity
    if (refused) r.sections.dataIntegrity = notAvailableDataSection(refused, 'The target could not be proven to be disposable; nothing was inspected.', NA);
    else if (!relations || !keys?.ok || !chk?.ok || !seq?.ok) r.sections.dataIntegrity = notAvailableDataSection('INTEGRITY_CATALOG_UNAVAILABLE', 'The constraint, sequence or table metadata of the restored database could not be read.', NA);
    else if (r.stopped) r.sections.dataIntegrity = notAvailableDataSection(r.stopped === 'TIMEOUT' ? 'VALIDATION_TIMEOUT' : 'VALIDATION_ABORTED', 'The inspection stopped before integrity checks ran.', NA);
    else {
      const knownTables = new Set(relations.filter((x) => x.kind === 'r' || x.kind === 'p').map((x) => relKey(x.schema, x.name)));
      const partitioned = new Set(relations.filter((x) => x.kind === 'p').map((x) => relKey(x.schema, x.name)));
      const res = await guard(() => validateIntegrity(ins, { keys: parseKeyConstraints(keys.rows), checks: parseCheckConstraints(chk.rows), sequences: parseSequences(seq.rows), expectedSequences: src.ok ? src.expectation.copy.sequences : null, actualCounts: counts, knownTables, partitioned }, { ...DEFAULT_INTEGRITY_OPTIONS, statementTimeoutMs, ...(this.d.integrity ?? {}) }));
      if (res) { r.sections.dataIntegrity = res.section; r.skipped.push(...res.skipped); r.timedOut.push(...res.timedOut); if (res.stopped) r.stopped = res.stopped; }
      else r.sections.dataIntegrity = notAvailableDataSection(refused ?? 'INTEGRITY_STOPPED', 'The inspection stopped before integrity checks were validated.', NA);
    }
    // 6. prismaMigrations
    if (refused) r.sections.prismaMigrations = notAvailableDataSection(refused, 'The target could not be proven to be disposable; nothing was inspected.', NA);
    else if (r.stopped) r.sections.prismaMigrations = notAvailableDataSection(r.stopped === 'TIMEOUT' ? 'VALIDATION_TIMEOUT' : 'VALIDATION_ABORTED', 'The inspection stopped before the migration history was read.', NA);
    else {
      let source: SourceMigrations; try { source = await (this.d.sourceMigrations ?? readSourceMigrations)(); } catch { source = { ok: false, code: 'SOURCE_MIGRATIONS_UNREADABLE' }; }
      const res = await guard(() => validateMigrations(ins, source));
      if (res) { r.sections.prismaMigrations = res.section; r.migrationSummary = res.summary; r.skipped.push(...res.skipped); r.timedOut.push(...res.timedOut); if (res.stopped) r.stopped = res.stopped; }
      else r.sections.prismaMigrations = notAvailableDataSection(refused ?? 'MIGRATIONS_STOPPED', 'The inspection stopped before the migration history was read.', NA);
    }
    r.inspected = ins.completed > 0;
    if (refused) { r.failureCode = refused; r.failureMessage = 'The scratch database could not be proven to be disposable during the inspection; it was stopped at once.'; }
    else if (r.stopped) { r.failureCode = r.stopped === 'TIMEOUT' ? 'VALIDATION_TIMEOUT' : 'VALIDATION_ABORTED'; r.failureMessage = 'The data validation was stopped before every check ran.'; }
    else if (!src.ok) { r.failureCode = 'ROWCOUNT_SOURCE_UNAVAILABLE'; r.failureMessage = 'The expected row counts could not be derived from the backup.'; }
    r.completed = !refused && !r.stopped && src.ok && r.timedOut.length === 0 && DATA_SECTION_NAMES.every((n) => r.sections[n].status !== 'NOT_AVAILABLE');
    return r;
  }

  /** The archive must be the verified one (size + SHA-256 unchanged before and after); otherwise there is NO expectation. */
  private async deriveExpectation(i: DataRunInput, deadlineAt: number): Promise<{ ok: true; expectation: Expectation; facts: DataSourceFacts } | { ok: false; code: string }> {
    const fail = (code: string) => ({ ok: false as const, code });
    const v = i.verification; if (!v || !v.checksumSha256) return fail('SOURCE_NOT_VERIFIED');
    let path: string; try { path = this.d.archivePathOf(i.backupId); } catch { return fail('SOURCE_ARCHIVE_MISSING'); }
    const before = await fs.lstat(path).catch(() => null);
    if (!before || !before.isFile() || before.isSymbolicLink()) return fail('SOURCE_ARCHIVE_MISSING');
    if (v.archiveBytes !== null && before.size !== v.archiveBytes) return fail('SOURCE_ARCHIVE_CHANGED');
    try { if ((await sha256OfFile(path, i.signal)) !== v.checksumSha256) return fail('SOURCE_ARCHIVE_CHANGED'); } catch { return fail(i.signal?.aborted ? 'VALIDATION_ABORTED' : 'SOURCE_ARCHIVE_UNREADABLE'); }
    const list = await runArchiveInspection({ view: 'LIST', pgRestorePath: i.env.config.pgRestorePath, archivePath: path, timeoutMs: Math.max(1000, deadlineAt - Date.now()), killGraceMs: this.d.killGraceMs, signal: i.signal, spawnFn: this.d.spawnFn, baseEnv: this.d.baseEnv });
    const toc = list.ok ? parseToc(list.stdout) : null;
    const data = await streamArchiveData({ pgRestorePath: i.env.config.pgRestorePath, archivePath: path, timeoutMs: Math.max(1000, deadlineAt - Date.now()), killGraceMs: this.d.killGraceMs, signal: i.signal, maxBytes: this.d.maxStreamBytes ?? DEFAULT_MAX_STREAM_BYTES, spawnFn: this.d.spawnFn, baseEnv: this.d.baseEnv });
    if (!data.ok || !data.counts) return fail(`SOURCE_DATA_${data.code}`);
    const after = await fs.lstat(path).catch(() => null);
    if (!after || after.size !== before.size || Math.trunc(after.mtimeMs) !== Math.trunc(before.mtimeMs) || Math.trunc(after.ctimeMs) !== Math.trunc(before.ctimeMs)) return fail('SOURCE_ARCHIVE_CHANGED');
    if (data.counts.openBlock) return fail('SOURCE_DATA_TRUNCATED');
    const c = data.counts;
    return { ok: true, expectation: { copy: c, tocTables: toc ? toc.entries.filter((e) => e.desc === 'TABLE' && e.schema && e.tag).map((e) => ({ schema: e.schema!, name: e.tag, desc: e.desc })) : null }, facts: { derivedFrom: 'pg_restore --data-only (COPY blocks counted from the stream; no database connection)', copyBlocks: c.copyBlocks, rowsCounted: c.rowsCounted, tablesWithData: c.rows.size, unrecognizedLines: c.unrecognizedLines, insertStatements: c.insertStatements, sequenceValues: c.sequences.length, archiveSha256Verified: true, streamedBytes: c.bytes } };
  }
}

interface Inspected {
  sections: Record<DataSectionName, DataSection>; inspected: boolean; completed: boolean; enforcement: 'GUARD_AND_SERVER' | 'GUARD_ONLY'; source: DataSourceFacts | null; rowCountDetails: RowCountDetails | null; migrationSummary: MigrationSummary | null;
  skipped: SkippedCheck[]; timedOut: SkippedCheck[]; failureCode: string | null; failureMessage: string | null; stopped: 'TIMEOUT' | 'ABORTED' | null;
}
const baseResult = (enforcement: 'GUARD_AND_SERVER' | 'GUARD_ONLY'): Inspected => ({ sections: allNa('NOT_RUN', 'This part did not run.'), inspected: false, completed: false, enforcement, source: null, rowCountDetails: null, migrationSummary: null, skipped: [], timedOut: [], failureCode: null, failureMessage: null, stopped: null });
const none = (code: string, message: string): Inspected => ({ ...baseResult('GUARD_ONLY'), sections: allNa(code, message), failureCode: code, failureMessage: message });
const refusalCode = (e: unknown): string => (e instanceof ValidationRefused ? e.code : e instanceof InspectionStopped ? (e.code === 'TIMEOUT' ? 'VALIDATION_TIMEOUT' : 'VALIDATION_ABORTED') : 'TARGET_REFUSED');
