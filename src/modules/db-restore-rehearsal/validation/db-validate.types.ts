/**
 * PHASE 09DBB — structural validation of a restored scratch database: result model, status roll-up, consistency guard and the public view.
 * Pure: no I/O, no Nest, no Prisma.
 *
 * A validation is a SEPARATE record associated with a restore run. It never changes the run's `status` or `executionOutcome` (COMPLETED still
 * means only "pg_restore exited 0"), and it never says "recovery ready": rows, Prisma history and application boot are 09DBC/09DBD.
 *
 * Honesty rules, enforced by `assertConsistentValidation` on every write and every read:
 *   - a missing inspection is NOT_AVAILABLE, never PASSED;
 *   - a section is PASSED only if it holds at least one PASSED check and nothing but PASSED / INFO checks;
 *   - the overall verdict is PASSED only if the database was inspected and all five sections are PASSED.
 */
import { redactSensitive } from '../../../common/integrity/archive-verification';

export const VALIDATION_CONTRACT_VERSION = 1;
export const VALIDATION_PHASE = '09DBB';
export const MAX_VALIDATION_ATTEMPTS = 5;

export const SECTION_NAMES = ['schema', 'roles', 'ownership', 'acl', 'extensions'] as const;
export type SectionName = (typeof SECTION_NAMES)[number];
export type SectionStatus = 'PASSED' | 'FAILED' | 'INCONCLUSIVE' | 'NOT_AVAILABLE';
export const SECTION_STATUSES: readonly SectionStatus[] = ['PASSED', 'FAILED', 'INCONCLUSIVE', 'NOT_AVAILABLE'];
/** INFO never influences a verdict (a fact worth reporting, e.g. "the backup does not record extension versions"). */
export type CheckStatus = SectionStatus | 'INFO';
export const CHECK_STATUSES: readonly CheckStatus[] = ['PASSED', 'FAILED', 'INCONCLUSIVE', 'NOT_AVAILABLE', 'INFO'];

export interface MismatchedObject { object: string; aspect: string }
export interface ValidationCheck {
  /** stable, documented code (see docs/09DBB) */
  code: string;
  status: CheckStatus;
  message: string;
  expected: number | null;
  actual: number | null;
  missing: string[];
  unexpected: string[];
  mismatched: MismatchedObject[];
  /** true when a list above was cut at MAX_LISTED (the counts below are complete) */
  truncated: boolean;
  missingCount: number;
  unexpectedCount: number;
  mismatchedCount: number;
}
export interface ValidationSection { status: SectionStatus; summary: string; checks: ValidationCheck[] }

export type ValidationTrigger = 'AUTO' | 'MANUAL';
export interface RestoreStrategyFacts {
  /** the recorded pg_restore options said --no-owner */
  ownershipSkipped: boolean;
  /** the recorded pg_restore options said --no-acl */
  aclSkipped: boolean;
  /** the run record carried no option list: ownership/ACL are then treated as skipped (fail safe) */
  optionsKnown: boolean;
}
export interface SourceFacts {
  derivedFrom: string;
  tocEntries: number | null;
  tocUnparsedLines: number;
  scriptStatements: number | null;
  scriptUnparsedStatements: number;
  sourceRoles: number;
  aclEntries: number;
  archiveSha256Verified: boolean;
}
export interface ValidationRecord {
  contractVersion: number;
  phase: typeof VALIDATION_PHASE;
  validationId: string;
  attempt: number;
  runId: string;
  backupId: string;
  trigger: ValidationTrigger;
  requestedBy: string | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  /** at least one catalog query of the restored database ran to completion */
  databaseInspected: boolean;
  overall: SectionStatus;
  /** overall === PASSED. Not recovery readiness. */
  fullyValidated: boolean;
  recoveryReady: false;
  strategy: RestoreStrategyFacts;
  source: SourceFacts | null;
  sections: Record<SectionName, ValidationSection>;
  failureCode: string | null;
  failureMessage: string | null;
  note: string;
}

export const VALIDATION_NOTE = 'Structural validation only (Phase 09DBB): schema, roles, ownership, ACLs and extensions of the restored scratch database. Row counts, Prisma migration history and application behaviour are NOT checked (09DBC/09DBD), and the restore run itself keeps its execution-only meaning. This is never a statement that the backup is recovery-ready.';

export const MAX_LISTED = 50;
export const MAX_NAME = 120;

// ------------------------------------------------------------------------------------------------ text safety
/** An object/role/schema name that may be shown: printable, no path or URL shape, bounded. Anything else is masked. */
export function safeName(v: unknown): string {
  const s = String(v ?? '');
  if (!s || s.length > MAX_NAME || /[\u0000-\u001F\u007F]/.test(s) || /:\/\//.test(s) || /[\\]/.test(s)) return '[name withheld]';
  return s.replace(/(password|passwd|pwd|secret|token)\s*[=:]\s*\S+/gi, '$1=[redacted]');
}
/** Free text for a message: credentials, URLs and paths are removed, length is bounded. */
export function safeText(v: unknown, secrets: string[] = [], max = 300): string { return redactSensitive(v, secrets, max); }

export function makeCheck(c: { code: string; status: CheckStatus; message: string; expected?: number | null; actual?: number | null; missing?: string[]; unexpected?: string[]; mismatched?: MismatchedObject[] }): ValidationCheck {
  const missing = c.missing ?? []; const unexpected = c.unexpected ?? []; const mismatched = c.mismatched ?? [];
  return {
    code: c.code, status: c.status, message: safeText(c.message, [], 400), expected: c.expected ?? null, actual: c.actual ?? null,
    missing: missing.slice(0, MAX_LISTED).map(safeName), unexpected: unexpected.slice(0, MAX_LISTED).map(safeName),
    mismatched: mismatched.slice(0, MAX_LISTED).map((m) => ({ object: safeName(m.object), aspect: String(m.aspect).replace(/[^A-Z0-9_]/g, '_').slice(0, 40) })),
    truncated: missing.length > MAX_LISTED || unexpected.length > MAX_LISTED || mismatched.length > MAX_LISTED,
    missingCount: missing.length, unexpectedCount: unexpected.length, mismatchedCount: mismatched.length,
  };
}

// ------------------------------------------------------------------------------------------------ roll-up
/** FAILED beats NOT_AVAILABLE beats INCONCLUSIVE beats PASSED. A section without any verdict-bearing check is NOT_AVAILABLE, never PASSED. */
export function rollUp(statuses: CheckStatus[]): SectionStatus {
  const s = statuses.filter((x) => x !== 'INFO');
  if (s.length === 0) return 'NOT_AVAILABLE';
  if (s.includes('FAILED')) return 'FAILED';
  if (s.includes('NOT_AVAILABLE')) return 'NOT_AVAILABLE';
  if (s.includes('INCONCLUSIVE')) return 'INCONCLUSIVE';
  return 'PASSED';
}
export function makeSection(checks: ValidationCheck[], summaries: Record<SectionStatus, string>): ValidationSection {
  const status = rollUp(checks.map((c) => c.status));
  return { status, summary: summaries[status], checks };
}
export function notAvailableSection(code: string, message: string, summary: string): ValidationSection {
  return { status: 'NOT_AVAILABLE', summary, checks: [makeCheck({ code, status: 'NOT_AVAILABLE', message })] };
}
export function overallOf(sections: Record<SectionName, ValidationSection>): SectionStatus { return rollUp(SECTION_NAMES.map((n) => sections[n].status)); }

// ------------------------------------------------------------------------------------------------ ids
export const VALIDATION_ID_RE = /^(RST-\d{8}-[0-9A-F]{8})-V([1-9])$/;
export const validationIdOf = (runId: string, attempt: number): string => `${runId}-V${attempt}`;

// ------------------------------------------------------------------------------------------------ guard
export function assertConsistentValidation(r: ValidationRecord): void {
  const bad = (m: string): never => { throw new Error(`inconsistent validation record: ${m}`); };
  if (r.contractVersion !== VALIDATION_CONTRACT_VERSION || r.phase !== VALIDATION_PHASE) bad('contract');
  const m = VALIDATION_ID_RE.exec(r.validationId);
  if (!m || m[1] !== r.runId || Number(m[2]) !== r.attempt) bad('id does not match run and attempt');
  if (r.attempt < 1 || r.attempt > MAX_VALIDATION_ATTEMPTS) bad('attempt out of range');
  if (r.recoveryReady !== false) bad('recovery readiness cannot be claimed');
  if (!SECTION_STATUSES.includes(r.overall)) bad('overall status');
  for (const n of SECTION_NAMES) {
    const sec = r.sections?.[n];
    if (!sec || !SECTION_STATUSES.includes(sec.status) || !Array.isArray(sec.checks)) bad(`section ${n}`);
    for (const c of sec.checks) if (!CHECK_STATUSES.includes(c.status)) bad(`check status in ${n}`);
    if (sec.status !== rollUp(sec.checks.map((c) => c.status))) bad(`section ${n} status disagrees with its checks`);
    if (sec.status === 'PASSED' && !sec.checks.some((c) => c.status === 'PASSED')) bad(`section ${n} PASSED without a passed check`);
    if (sec.status === 'PASSED' && !r.databaseInspected) bad(`section ${n} PASSED without an inspection`);
  }
  if (r.overall !== overallOf(r.sections)) bad('overall disagrees with the sections');
  if (r.fullyValidated !== (r.overall === 'PASSED')) bad('fullyValidated disagrees with overall');
  if (r.overall === 'PASSED' && !r.databaseInspected) bad('PASSED without an inspection');
  if (!r.databaseInspected && r.overall !== 'NOT_AVAILABLE' && r.overall !== 'FAILED') bad('an uninspected database cannot be INCONCLUSIVE');
}

// ------------------------------------------------------------------------------------------------ public view
/** Allow-list projection. Nothing outside these keys can leave the server; every string has already been through safeText/safeName. */
export function publicValidationView(r: ValidationRecord) {
  return {
    validationId: r.validationId, attempt: r.attempt, runId: r.runId, backupId: r.backupId, phase: r.phase, trigger: r.trigger, requestedBy: r.requestedBy,
    startedAt: r.startedAt, finishedAt: r.finishedAt, durationMs: r.durationMs, databaseInspected: r.databaseInspected,
    overall: r.overall, fullyValidated: r.fullyValidated, recoveryReady: false as const,
    strategy: r.strategy, source: r.source, sections: r.sections, failureCode: r.failureCode, failureMessage: r.failureMessage, note: r.note,
  };
}
export type PublicValidationView = ReturnType<typeof publicValidationView>;

export function validationSummary(r: ValidationRecord | null, attempts = 0) {
  if (!r) return { status: 'NOT_RUN' as const, attempts: 0, latestValidationId: null, fullyValidated: false, recoveryReady: false as const, sections: null, finishedAt: null, note: 'No structural validation has been recorded for this restore run.' };
  const sections = Object.fromEntries(SECTION_NAMES.map((n) => [n, r.sections[n].status])) as Record<SectionName, SectionStatus>;
  return { status: r.overall, attempts, latestValidationId: r.validationId, fullyValidated: r.fullyValidated, recoveryReady: false as const, sections, finishedAt: r.finishedAt, note: VALIDATION_NOTE };
}

// ------------------------------------------------------------------------------------------------ request parsing
export class ValidationRequestError extends Error { readonly code: 'REQUEST_INVALID' | 'CONFIRMATION_REQUIRED'; constructor(code: 'REQUEST_INVALID' | 'CONFIRMATION_REQUIRED', m: string) { super(m); this.code = code; this.name = 'ValidationRequestError'; } }
/** A validation request carries `confirm` only: no database, URL, host, path, SQL or tool option can be named. Unknown fields are refused. */
export function parseValidationRequest(body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ValidationRequestError('REQUEST_INVALID', 'The request body must be a JSON object.');
  const o = body as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'confirm') throw new ValidationRequestError('REQUEST_INVALID', `The field "${/^[A-Za-z0-9_]{1,40}$/.test(k) ? k : '?'}" is not accepted. A validation takes confirm only; it can only inspect the scratch database of this restore run.`);
  if (o.confirm !== true) throw new ValidationRequestError('CONFIRMATION_REQUIRED', 'Confirm the validation before it is started (confirm: true).');
}
