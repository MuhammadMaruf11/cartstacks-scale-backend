/**
 * PHASE 09DBC — data-integrity validation of a restored scratch database: result model, roll-up, consistency guard, public view.
 * Pure: no I/O, no Nest, no Prisma.
 *
 * A data validation is a SEPARATE immutable record associated with a restore run (and with the 09DBB structural validation it follows).
 * It never changes the run record or the 09DBB record, never changes the meaning of COMPLETED, and never says "recovery ready"
 * (application compatibility is 09DBD). Honesty rules, enforced on every write and read by `assertConsistentDataValidation`:
 *   - a missing / incomplete inspection is NOT_AVAILABLE or INCONCLUSIVE, never PASSED;
 *   - a section is PASSED only with at least one PASSED check and nothing but PASSED / INFO checks;
 *   - every skipped or timed-out check is listed in `skipped` / `timedOut`.
 */
import { MAX_LISTED, rollUp, safeName, safeText } from '../db-validate.types';
import type { CheckStatus, SectionStatus, ValidationTrigger } from '../db-validate.types';

export { rollUp, safeName, safeText, MAX_LISTED };
export type { CheckStatus, SectionStatus, ValidationTrigger };

export const DATA_CONTRACT_VERSION = 1;
export const DATA_PHASE = '09DBC';
export const MAX_DATA_ATTEMPTS = 5;
export const MAX_TABLE_ROWS = 1000;

export const DATA_SECTION_NAMES = ['rowCounts', 'dataIntegrity', 'prismaMigrations'] as const;
export type DataSectionName = (typeof DATA_SECTION_NAMES)[number];
export const SECTION_STATUS_LIST: readonly SectionStatus[] = ['PASSED', 'FAILED', 'INCONCLUSIVE', 'NOT_AVAILABLE'];
export const CHECK_STATUS_LIST: readonly CheckStatus[] = ['PASSED', 'FAILED', 'INCONCLUSIVE', 'NOT_AVAILABLE', 'INFO'];

/**
 * One check. Unlike the 09DBB check, `mismatched` / `duplicate` / `notes` are short sanitised finding lines (they carry counts, e.g.
 * "public.orders expected 5 actual 4"), and `details` holds bounded numbers / booleans / short codes. Never a row value.
 */
export type DetailValue = number | boolean | string | null;
export interface DataCheck {
  code: string; status: CheckStatus; message: string; expected: number | null; actual: number | null;
  missing: string[]; unexpected: string[]; mismatched: string[]; duplicate: string[]; notes: string[];
  truncated: boolean; missingCount: number; unexpectedCount: number; mismatchedCount: number; duplicateCount: number;
  details: Record<string, DetailValue>;
}
export interface DataSection { status: SectionStatus; summary: string; checks: DataCheck[] }

export function makeDataCheck(c: { code: string; status: CheckStatus; message: string; expected?: number | null; actual?: number | null; missing?: string[]; unexpected?: string[]; mismatched?: string[]; duplicate?: string[]; notes?: string[]; details?: Record<string, DetailValue> }): DataCheck {
  const missing = c.missing ?? []; const unexpected = c.unexpected ?? []; const mismatched = c.mismatched ?? []; const duplicate = c.duplicate ?? []; const notes = c.notes ?? [];
  const details: Record<string, DetailValue> = {};
  for (const [k, v] of Object.entries(c.details ?? {})) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) continue;
    details[k] = typeof v === 'string' ? safeText(v, [], 120) : v;
  }
  return {
    code: c.code, status: c.status, message: safeText(c.message, [], 400), expected: c.expected ?? null, actual: c.actual ?? null,
    missing: missing.slice(0, MAX_LISTED).map(safeName), unexpected: unexpected.slice(0, MAX_LISTED).map(safeName),
    mismatched: mismatched.slice(0, MAX_LISTED).map((x) => safeText(x, [], 160)), duplicate: duplicate.slice(0, MAX_LISTED).map((x) => safeText(x, [], 160)), notes: notes.slice(0, MAX_LISTED).map((x) => safeText(x, [], 160)),
    truncated: missing.length > MAX_LISTED || unexpected.length > MAX_LISTED || mismatched.length > MAX_LISTED || duplicate.length > MAX_LISTED,
    missingCount: missing.length, unexpectedCount: unexpected.length, mismatchedCount: mismatched.length, duplicateCount: duplicate.length, details,
  };
}
export function makeDataSection(checks: DataCheck[], summaries: Record<SectionStatus, string>): DataSection {
  const status = rollUp(checks.map((c) => c.status));
  return { status, summary: summaries[status], checks };
}
export function notAvailableDataSection(code: string, message: string, summary: string): DataSection {
  return { status: 'NOT_AVAILABLE', summary, checks: [makeDataCheck({ code, status: 'NOT_AVAILABLE', message })] };
}

export type TableCountStatus = 'MATCH' | 'MISMATCH' | 'MISSING' | 'UNEXPECTED' | 'EXPECTED_UNAVAILABLE' | 'COUNT_TIMEOUT' | 'COUNT_INACCESSIBLE' | 'COUNT_FAILED' | 'LARGE_TABLE_NOT_COUNTED' | 'UNSAFE_IDENTIFIER' | 'NOT_ATTEMPTED';
export const TABLE_COUNT_STATUSES: readonly TableCountStatus[] = ['MATCH', 'MISMATCH', 'MISSING', 'UNEXPECTED', 'EXPECTED_UNAVAILABLE', 'COUNT_TIMEOUT', 'COUNT_INACCESSIBLE', 'COUNT_FAILED', 'LARGE_TABLE_NOT_COUNTED', 'UNSAFE_IDENTIFIER', 'NOT_ATTEMPTED'];
export type RelationKind = 'TABLE' | 'PARTITIONED_TABLE' | 'PARTITION';
export interface TableCountRow { table: string; kind: RelationKind; expected: number | null; actual: number | null; difference: number | null; status: TableCountStatus }
export interface RowCountDetails {
  tables: TableCountRow[]; totalTables: number; truncated: boolean;
  /** leaf tables only: partitioned parents are never added (no double counting) */
  totals: { expectedRows: number | null; actualRows: number | null; comparedTables: number };
  excluded: { views: number; materializedViews: number; foreignTables: number };
}
export interface SkippedCheck { code: string; target: string | null; reason: string }
export type ReadOnlyEnforcement = 'GUARD_AND_SERVER' | 'GUARD_ONLY';
export interface DataSourceFacts {
  derivedFrom: string; copyBlocks: number; rowsCounted: number; tablesWithData: number; unrecognizedLines: number; insertStatements: number;
  sequenceValues: number; archiveSha256Verified: boolean; streamedBytes: number;
}
export interface PrerequisiteFacts { structuralValidationId: string | null; structuralOverall: SectionStatus | null; satisfied: boolean; reason: string }
export interface MigrationSummary {
  total: number; applied: number; rolledBack: number; unfinished: number; conflicting: number; distinctNames: number; duplicateNames: number; duplicateIds: number;
  lastApplied: string | null; sourceMigrations: number | null;
}

export interface DataValidationRecord {
  contractVersion: number; phase: typeof DATA_PHASE;
  dataValidationId: string; attempt: number; runId: string; backupId: string; trigger: ValidationTrigger; requestedBy: string | null;
  prerequisite: PrerequisiteFacts;
  startedAt: string; finishedAt: string; durationMs: number;
  /** true only if the planned inspection ran to the end (no timeout/abort/unavailable part) */
  inspectionCompleted: boolean;
  /** at least one read-only statement of the restored database completed */
  databaseInspected: boolean;
  readOnlyEnforcement: ReadOnlyEnforcement;
  overall: SectionStatus;
  /** overall === PASSED. Not recovery readiness. */
  fullyValidated: boolean;
  recoveryReady: false;
  source: DataSourceFacts | null;
  sections: Record<DataSectionName, DataSection>;
  rowCountDetails: RowCountDetails | null;
  migrationSummary: MigrationSummary | null;
  skipped: SkippedCheck[]; timedOut: SkippedCheck[];
  failureCode: string | null; failureMessage: string | null;
  note: string;
}

export const DATA_NOTE = 'Data-integrity validation only (Phase 09DBC): exact row counts compared with counts derived from the backup itself, read-only integrity checks, and the Prisma migration history of the restored scratch database. Application behaviour is NOT checked (09DBD), no CSV recovery (09DC), no final report (09DD). Nothing here is a statement that the backup is recovery-ready.';

export const DATA_ID_RE = /^(RST-\d{8}-[0-9A-F]{8})-D([1-9])$/;
export const dataValidationIdOf = (runId: string, attempt: number): string => `${runId}-D${attempt}`;
export const overallOfData = (sections: Record<DataSectionName, DataSection>, prerequisite: PrerequisiteFacts): SectionStatus => {
  const extra: CheckStatus[] = [];
  if (!prerequisite.satisfied) extra.push('NOT_AVAILABLE');
  else if (prerequisite.structuralOverall === 'INCONCLUSIVE') extra.push('INCONCLUSIVE'); // an inconclusive earlier stage is carried, never bypassed
  return rollUp([...DATA_SECTION_NAMES.map((n) => sections[n].status), ...extra]);
};

const MAX_SKIPPED = 200;
export const boundSkipped = (l: SkippedCheck[]): SkippedCheck[] => l.slice(0, MAX_SKIPPED).map((s) => ({ code: String(s.code).replace(/[^A-Z0-9_]/g, '_').slice(0, 60), target: s.target === null ? null : safeName(s.target), reason: String(s.reason).replace(/[^A-Z0-9_]/g, '_').slice(0, 60) }));

export function assertConsistentDataValidation(r: DataValidationRecord): void {
  const bad = (m: string): never => { throw new Error(`inconsistent data validation record: ${m}`); };
  if (r.contractVersion !== DATA_CONTRACT_VERSION || r.phase !== DATA_PHASE) bad('contract');
  const m = DATA_ID_RE.exec(r.dataValidationId);
  if (!m || m[1] !== r.runId || Number(m[2]) !== r.attempt) bad('id does not match run and attempt');
  if (r.attempt < 1 || r.attempt > MAX_DATA_ATTEMPTS) bad('attempt out of range');
  if (r.recoveryReady !== false) bad('recovery readiness cannot be claimed');
  if (!SECTION_STATUS_LIST.includes(r.overall)) bad('overall status');
  for (const n of DATA_SECTION_NAMES) {
    const sec = r.sections?.[n];
    if (!sec || !SECTION_STATUS_LIST.includes(sec.status) || !Array.isArray(sec.checks)) bad(`section ${n}`);
    for (const c of sec.checks) if (!CHECK_STATUS_LIST.includes(c.status)) bad(`check status in ${n}`);
    if (sec.status !== rollUp(sec.checks.map((c) => c.status))) bad(`section ${n} status disagrees with its checks`);
    if (sec.status === 'PASSED' && !sec.checks.some((c) => c.status === 'PASSED')) bad(`section ${n} PASSED without a passed check`);
    if (sec.status === 'PASSED' && !r.databaseInspected) bad(`section ${n} PASSED without an inspection`);
  }
  if (r.sections.rowCounts.status === 'PASSED' && r.timedOut.some((t) => t.code.startsWith('ROWCOUNT_'))) bad('rowCounts PASSED with timed-out checks');
  if (r.sections.dataIntegrity.status === 'PASSED' && r.timedOut.some((t) => t.code.startsWith('INTEGRITY_'))) bad('dataIntegrity PASSED with timed-out checks');
  if (r.sections.prismaMigrations.status === 'PASSED' && r.timedOut.some((t) => t.code.startsWith('MIGRATIONS_'))) bad('prismaMigrations PASSED with timed-out checks');
  if (r.overall !== overallOfData(r.sections, r.prerequisite)) bad('overall disagrees with the sections');
  if (r.fullyValidated !== (r.overall === 'PASSED')) bad('fullyValidated disagrees with overall');
  if (r.overall === 'PASSED' && (!r.databaseInspected || !r.inspectionCompleted || !r.prerequisite.satisfied)) bad('PASSED without a complete inspection');
  if (!r.databaseInspected && r.overall !== 'NOT_AVAILABLE' && r.overall !== 'FAILED') bad('an uninspected database cannot be INCONCLUSIVE');
}

export function publicDataValidationView(r: DataValidationRecord) {
  return {
    dataValidationId: r.dataValidationId, attempt: r.attempt, runId: r.runId, backupId: r.backupId, phase: r.phase, trigger: r.trigger, requestedBy: r.requestedBy,
    prerequisite: r.prerequisite, startedAt: r.startedAt, finishedAt: r.finishedAt, durationMs: r.durationMs, inspectionCompleted: r.inspectionCompleted, databaseInspected: r.databaseInspected,
    readOnlyEnforcement: r.readOnlyEnforcement, overall: r.overall, fullyValidated: r.fullyValidated, recoveryReady: false as const, source: r.source,
    sections: r.sections, rowCountDetails: r.rowCountDetails, migrationSummary: r.migrationSummary, skipped: r.skipped, timedOut: r.timedOut,
    failureCode: r.failureCode, failureMessage: r.failureMessage, note: r.note,
  };
}
export type PublicDataValidationView = ReturnType<typeof publicDataValidationView>;

export function dataValidationSummary(r: DataValidationRecord | null, attempts = 0) {
  if (!r) return { status: 'NOT_RUN' as const, attempts: 0, latestDataValidationId: null, fullyValidated: false, recoveryReady: false as const, sections: null, inspectionCompleted: false, finishedAt: null, note: 'No data validation has been recorded for this restore run.' };
  const sections = Object.fromEntries(DATA_SECTION_NAMES.map((n) => [n, r.sections[n].status])) as Record<DataSectionName, SectionStatus>;
  return { status: r.overall, attempts, latestDataValidationId: r.dataValidationId, fullyValidated: r.fullyValidated, recoveryReady: false as const, sections, inspectionCompleted: r.inspectionCompleted, finishedAt: r.finishedAt, note: DATA_NOTE };
}
