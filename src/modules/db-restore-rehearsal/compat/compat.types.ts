/**
 * PHASE 09DBD — application-compatibility validation of a restored scratch database: result model, roll-up, consistency guard, public view.
 * Pure: no I/O, no Nest, no Prisma.
 *
 * A compatibility result is a SEPARATE immutable record associated with a restore run, its backup, the 09DBB structural validation and the 09DBC
 * data validation it followed. It never changes the run record, the 09DBB record or the 09DBC record, never changes the meaning of COMPLETED,
 * and never claims production compatibility: Redis, SMTP, payment gateways, couriers, media storage, queues and schedulers are DISABLED or not
 * configured in the compatibility process, so nothing about them is proven.
 *
 * Honesty rules, enforced on every write and every read by `assertConsistentCompat`:
 *   - a test that did not report is INCONCLUSIVE; a skipped test is SKIPPED and is never counted as passed;
 *   - a section is PASSED only with at least one PASSED test and nothing but PASSED / INFO tests;
 *   - the overall verdict is PASSED only if the application process exited normally, read-only was verified from inside the process and the
 *     database fingerprint before and after is identical.
 */
import { MAX_LISTED, rollUp, safeName, safeText } from '../validation/db-validate.types';
import type { SectionStatus, ValidationTrigger } from '../validation/db-validate.types';

export { rollUp, safeName, safeText, MAX_LISTED };
export type { SectionStatus, ValidationTrigger };

export const COMPAT_CONTRACT_VERSION = 1;
export const COMPAT_PHASE = '09DBD';
export const MAX_COMPAT_ATTEMPTS = 5;

export const COMPAT_SECTION_NAMES = ['applicationBootstrap', 'prismaClient', 'databaseQueries', 'apiCompatibility', 'externalDependencies'] as const;
export type CompatSectionName = (typeof COMPAT_SECTION_NAMES)[number];
export const SECTION_STATUS_LIST: readonly SectionStatus[] = ['PASSED', 'FAILED', 'INCONCLUSIVE', 'NOT_AVAILABLE'];

/** SKIPPED = deliberately not run (no data to look up, no such model, no such user); it is NEVER a pass. INFO never influences a verdict. */
export type TestStatus = 'PASSED' | 'FAILED' | 'SKIPPED' | 'INCONCLUSIVE' | 'NOT_AVAILABLE' | 'INFO';
export const TEST_STATUS_LIST: readonly TestStatus[] = ['PASSED', 'FAILED', 'SKIPPED', 'INCONCLUSIVE', 'NOT_AVAILABLE', 'INFO'];

/** stable test id: upper-case words (`API_ORDERS_LIST`, `QUERY_MODEL_ORDER_ITEM`) */
export const TEST_ID_RE = /^[A-Z][A-Z0-9_]{2,79}$/;
export const ERROR_CODE_RE = /^[A-Z][A-Z0-9_]{1,59}$/;
export const MAX_TESTS_PER_SECTION = 120;

export interface CompatTest {
  id: string;
  /** stable code of the outcome (`OK`, `HTTP_STATUS_MISMATCH`, `NO_ROW_FOR_LOOKUP` …) */
  code: string;
  status: TestStatus;
  /** what the test expected, e.g. `HTTP 200` — a short fixed text, never data */
  expected: string;
  actual: string;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  message: string;
}
export interface CompatCounts { passed: number; failed: number; skipped: number; inconclusive: number; notAvailable: number }
export interface CompatSection {
  status: SectionStatus;
  summary: string;
  startedAt: string | null;
  endedAt: string | null;
  durationMs: number;
  counts: CompatCounts;
  tests: CompatTest[];
}

export const countTests = (tests: CompatTest[]): CompatCounts => ({
  passed: tests.filter((t) => t.status === 'PASSED').length, failed: tests.filter((t) => t.status === 'FAILED').length, skipped: tests.filter((t) => t.status === 'SKIPPED').length,
  inconclusive: tests.filter((t) => t.status === 'INCONCLUSIVE').length, notAvailable: tests.filter((t) => t.status === 'NOT_AVAILABLE').length,
});

/**
 * FAILED if any test failed; otherwise PASSED only if there is at least one PASSED test and nothing but PASSED / INFO;
 * NOT_AVAILABLE if every counted test is NOT_AVAILABLE (or there is none); otherwise INCONCLUSIVE (a SKIPPED / INCONCLUSIVE test is never a pass).
 */
export function rollUpTests(tests: CompatTest[]): SectionStatus {
  const counted = tests.filter((t) => t.status !== 'INFO');
  if (counted.some((t) => t.status === 'FAILED')) return 'FAILED';
  if (counted.length === 0) return 'NOT_AVAILABLE';
  if (counted.every((t) => t.status === 'NOT_AVAILABLE')) return 'NOT_AVAILABLE';
  if (counted.every((t) => t.status === 'PASSED')) return 'PASSED';
  return 'INCONCLUSIVE';
}

export function makeTest(t: { id: string; code: string; status: TestStatus; expected: string; actual: string; startedAt: string; endedAt: string; message: string }): CompatTest {
  const s = Date.parse(t.startedAt); const e = Date.parse(t.endedAt);
  return {
    id: t.id, code: t.code, status: t.status, expected: safeText(t.expected, [], 120), actual: safeText(t.actual, [], 160), startedAt: t.startedAt, endedAt: t.endedAt,
    durationMs: Number.isFinite(s) && Number.isFinite(e) ? Math.max(0, e - s) : 0, message: safeText(t.message, [], 300),
  };
}

export function makeSection(tests: CompatTest[], summaries: Record<SectionStatus, string>): CompatSection {
  const status = rollUpTests(tests);
  const starts = tests.map((t) => Date.parse(t.startedAt)).filter(Number.isFinite); const ends = tests.map((t) => Date.parse(t.endedAt)).filter(Number.isFinite);
  const startedAt = starts.length ? new Date(Math.min(...starts)).toISOString() : null; const endedAt = ends.length ? new Date(Math.max(...ends)).toISOString() : null;
  return { status, summary: summaries[status], startedAt, endedAt, durationMs: starts.length && ends.length ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : 0, counts: countTests(tests), tests };
}

const NOT_RUN_SUMMARY = 'Not run; this is NOT a pass.';
export function notAvailableSection(code: string, message: string, at: string): CompatSection {
  return makeSection([makeTest({ id: 'SECTION_NOT_RUN', code, status: 'NOT_AVAILABLE', expected: 'the section runs', actual: 'not run', startedAt: at, endedAt: at, message })], { PASSED: NOT_RUN_SUMMARY, FAILED: NOT_RUN_SUMMARY, INCONCLUSIVE: NOT_RUN_SUMMARY, NOT_AVAILABLE: NOT_RUN_SUMMARY });
}

// ------------------------------------------------------------------------------------------------ isolation / process / database facts
export type IsolationHandling = 'REAL' | 'DISABLED' | 'NOT_CONFIGURED' | 'STUBBED' | 'UNVERIFIED';
export const ISOLATION_HANDLINGS: readonly IsolationHandling[] = ['REAL', 'DISABLED', 'NOT_CONFIGURED', 'STUBBED', 'UNVERIFIED'];
export interface IsolationEntry { name: string; handling: IsolationHandling; evidence: string }

export interface ProcessFacts {
  spawned: boolean; exitCode: number | null; signal: string | null;
  /** exit code 0, no signal, no timeout, no kill, and the child reported `done` */
  exitedNormally: boolean; timedOut: boolean; killed: boolean; aborted: boolean; durationMs: number | null;
  /** lines on the result channel that were not valid protocol messages (counted, never stored) */
  protocolErrors: number; stderrBytes: number;
}
export type ReadOnlyEnforcement = 'SERVER_VERIFIED' | 'NOT_ENFORCED' | 'NOT_ATTEMPTED';
export type UnchangedVerdict = 'UNCHANGED' | 'CHANGED' | 'INCONCLUSIVE';
export interface DatabaseFacts {
  networkIsolation: 'ENFORCED' | 'NOT_ENFORCED' | 'NOT_ATTEMPTED';
  /** concise OS evidence for the narrowly scoped child policy; empty if no policy was established */
  networkEvidence: string;
  networkCleanup: 'CLEANED' | 'FAILED' | 'NOT_APPLICABLE';
  workDirectoryCleanup: 'CLEANED' | 'FAILED' | 'NOT_APPLICABLE';
  readOnlyEnforcement: ReadOnlyEnforcement;
  /** the per-table insert/update/delete counters of the scratch database were identical before and after the application ran */
  unchanged: UnchangedVerdict;
  fingerprintTables: number | null;
  changedTables: string[];
  /** the database-level read-only default was removed again after the run */
  readOnlyReset: 'RESET' | 'FAILED' | 'NOT_APPLICABLE';
}

export interface CompatRecord {
  contractVersion: number; phase: typeof COMPAT_PHASE;
  compatId: string; attempt: number; runId: string; backupId: string;
  /** the 09DBB / 09DBC validations this result was produced after (null = none recorded) */
  structuralValidationId: string | null; structuralOverall: SectionStatus | null;
  dataValidationId: string | null; dataOverall: SectionStatus | null;
  trigger: ValidationTrigger; requestedBy: string | null;
  startedAt: string; finishedAt: string; durationMs: number;
  overall: SectionStatus;
  /** overall === PASSED. NOT recovery readiness (that is the separate derived report) and NOT production compatibility. */
  fullyValidated: boolean;
  bootstrapMethod: 'NESTJS_APP_MODULE_CHILD_PROCESS' | 'NONE';
  process: ProcessFacts;
  database: DatabaseFacts;
  sections: Record<CompatSectionName, CompatSection>;
  isolation: IsolationEntry[];
  limitations: string[];
  productionCompatibilityClaimed: false;
  failureCode: string | null; failureMessage: string | null;
  note: string;
}

export const COMPAT_NOTE = 'Application-compatibility validation only (Phase 09DBD): the actual NestJS application modules were started in an isolated process against the restored scratch database, with every external integration disabled, and a fixed allow-list of read-only operations was exercised. It is NOT a statement of production compatibility. Whether the restore is recovery-ready is decided only by the separate, conservative recovery-readiness report.';

export const COMPAT_ID_RE = /^(RST-\d{8}-[0-9A-F]{8})-A([1-9])$/;
export const compatIdOf = (runId: string, attempt: number): string => `${runId}-A${attempt}`;

/** the overall verdict: sections, plus the facts that no section can express (process exit, read-only proof, database unchanged) */
export function overallOfCompat(sections: Record<CompatSectionName, CompatSection>, p: ProcessFacts, d: DatabaseFacts): SectionStatus {
  const st = COMPAT_SECTION_NAMES.map((n) => sections[n].status);
  if (st.includes('FAILED') || d.unchanged === 'CHANGED' || d.readOnlyReset === 'FAILED' || d.networkCleanup === 'FAILED' || d.workDirectoryCleanup === 'FAILED') return 'FAILED';
  if (d.networkIsolation !== 'ENFORCED' || d.readOnlyReset !== 'RESET' || d.networkCleanup !== 'CLEANED' || d.workDirectoryCleanup !== 'CLEANED') return 'INCONCLUSIVE';
  if (st.every((s) => s === 'NOT_AVAILABLE')) return 'NOT_AVAILABLE';
  if (st.includes('INCONCLUSIVE') || st.includes('NOT_AVAILABLE')) return 'INCONCLUSIVE';
  if (!p.exitedNormally || d.readOnlyEnforcement !== 'SERVER_VERIFIED' || d.unchanged !== 'UNCHANGED') return 'INCONCLUSIVE';
  return 'PASSED';
}

export function assertConsistentCompat(r: CompatRecord): void {
  const bad = (m: string): never => { throw new Error(`inconsistent compatibility record: ${m}`); };
  if (r.contractVersion !== COMPAT_CONTRACT_VERSION || r.phase !== COMPAT_PHASE) bad('contract');
  const m = COMPAT_ID_RE.exec(r.compatId);
  if (!m || m[1] !== r.runId || Number(m[2]) !== r.attempt) bad('id does not match run and attempt');
  if (r.attempt < 1 || r.attempt > MAX_COMPAT_ATTEMPTS) bad('attempt out of range');
  if (r.productionCompatibilityClaimed !== false) bad('production compatibility cannot be claimed');
  if (!SECTION_STATUS_LIST.includes(r.overall)) bad('overall status');
  if (!['ENFORCED', 'NOT_ENFORCED', 'NOT_ATTEMPTED'].includes(r.database?.networkIsolation) || !['CLEANED', 'FAILED', 'NOT_APPLICABLE'].includes(r.database?.networkCleanup) || !['CLEANED', 'FAILED', 'NOT_APPLICABLE'].includes(r.database?.workDirectoryCleanup) || !['RESET', 'FAILED', 'NOT_APPLICABLE'].includes(r.database?.readOnlyReset)) bad('database cleanup / isolation facts');
  if (r.database.networkIsolation === 'ENFORCED' && (typeof r.database.networkEvidence !== 'string' || !r.database.networkEvidence.trim())) bad('enforced network isolation has no evidence');
  for (const n of COMPAT_SECTION_NAMES) {
    const sec = r.sections?.[n];
    if (!sec || !SECTION_STATUS_LIST.includes(sec.status) || !Array.isArray(sec.tests) || sec.tests.length > MAX_TESTS_PER_SECTION) bad(`section ${n}`);
    for (const t of sec.tests) { if (!TEST_STATUS_LIST.includes(t.status) || !TEST_ID_RE.test(t.id) || !ERROR_CODE_RE.test(t.code)) bad(`test in ${n}`); }
    if (sec.status !== rollUpTests(sec.tests)) bad(`section ${n} status disagrees with its tests`);
    const c = countTests(sec.tests);
    if (JSON.stringify(c) !== JSON.stringify(sec.counts)) bad(`section ${n} counts disagree with its tests`);
    if (sec.status === 'PASSED' && (c.skipped + c.inconclusive + c.failed + c.notAvailable > 0 || c.passed === 0)) bad(`section ${n} PASSED with a test that did not pass`);
  }
  if (r.overall !== overallOfCompat(r.sections, r.process, r.database)) bad('overall disagrees with the sections and facts');
  if (r.fullyValidated !== (r.overall === 'PASSED')) bad('fullyValidated disagrees with overall');
  if (r.overall === 'PASSED' && !(r.process.exitedNormally && r.database.unchanged === 'UNCHANGED' && r.database.readOnlyEnforcement === 'SERVER_VERIFIED')) bad('PASSED without a normal exit, a read-only proof and an unchanged database');
  if (r.process.exitedNormally && (!r.process.spawned || r.process.exitCode !== 0 || r.process.signal !== null || r.process.timedOut || r.process.killed)) bad('exitedNormally contradicts the process facts');
  if (r.bootstrapMethod === 'NONE' && r.process.spawned) bad('a spawned process has a bootstrap method');
  if (r.sections.applicationBootstrap.status === 'PASSED' && !r.process.spawned) bad('bootstrap PASSED without a process');
}

// ------------------------------------------------------------------------------------------------ public views
export function publicCompatView(r: CompatRecord) {
  return {
    compatId: r.compatId, attempt: r.attempt, runId: r.runId, backupId: r.backupId, phase: r.phase,
    structuralValidationId: r.structuralValidationId, structuralOverall: r.structuralOverall, dataValidationId: r.dataValidationId, dataOverall: r.dataOverall,
    trigger: r.trigger, requestedBy: r.requestedBy, startedAt: r.startedAt, finishedAt: r.finishedAt, durationMs: r.durationMs, overall: r.overall, fullyValidated: r.fullyValidated,
    bootstrapMethod: r.bootstrapMethod, process: r.process, database: r.database, sections: r.sections, isolation: r.isolation, limitations: r.limitations,
    productionCompatibilityClaimed: false as const, failureCode: r.failureCode, failureMessage: r.failureMessage, note: r.note,
  };
}
export type PublicCompatView = ReturnType<typeof publicCompatView>;

export function compatSummary(r: CompatRecord | null, attempts = 0) {
  if (!r) return { status: 'NOT_RUN' as const, attempts: 0, latestCompatId: null, fullyValidated: false, productionCompatibilityClaimed: false as const, sections: null, processExitedNormally: null, databaseUnchanged: null, finishedAt: null, note: 'No application-compatibility validation has been recorded for this restore run.' };
  const sections = Object.fromEntries(COMPAT_SECTION_NAMES.map((n) => [n, r.sections[n].status])) as Record<CompatSectionName, SectionStatus>;
  return { status: r.overall, attempts, latestCompatId: r.compatId, fullyValidated: r.fullyValidated, productionCompatibilityClaimed: false as const, sections, processExitedNormally: r.process.exitedNormally, databaseUnchanged: r.database.unchanged, finishedAt: r.finishedAt, note: COMPAT_NOTE };
}
