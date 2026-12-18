/**
 * PHASE 09DBA — restore rehearsal: lifecycle, run record, request parsing and the public (API) view. Pure: no I/O, no Nest, no Prisma.
 *
 * 09DBA proves ONE thing: that `pg_restore` can execute a verified 09B custom-format archive into a disposable scratch database created by
 * the 09DA harness. A run that ends COMPLETED means "pg_restore exited 0". It does NOT mean the database was validated (schema, ownership,
 * ACLs, row counts, migration history, application boot are later phases) and it never means "recovery-ready". The record and the API view
 * say so explicitly (`validation.performed === false`, `recoveryReady === false`).
 */
import { isValidBackupId } from '../db-backup/db-backup.util';

export const RESTORE_CONTRACT_VERSION = 1;
export const RESTORE_PHASE = '09DBA';

// ------------------------------------------------------------------------------------------------ lifecycle
export const RESTORE_STATUSES = ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'INTERRUPTED', 'CLEANUP_PENDING', 'CLEANED'] as const;
export type RestoreStatus = (typeof RESTORE_STATUSES)[number];
/** The permanent result of the EXECUTION. It is set once, when the run leaves RUNNING, and never changes (cleanup does not rewrite history). */
export type ExecutionOutcome = 'COMPLETED' | 'FAILED' | 'INTERRUPTED';
export const EXECUTION_OUTCOMES: readonly ExecutionOutcome[] = ['COMPLETED', 'FAILED', 'INTERRUPTED'];

export type RestoreStage = 'QUEUED' | 'ENVIRONMENT' | 'VERIFICATION' | 'COMPATIBILITY' | 'CREATE_DATABASE' | 'PG_RESTORE' | 'FINISHED' | 'CLEANUP';
export const RESTORE_STAGES: readonly RestoreStage[] = ['QUEUED', 'ENVIRONMENT', 'VERIFICATION', 'COMPATIBILITY', 'CREATE_DATABASE', 'PG_RESTORE', 'FINISHED', 'CLEANUP'];

/** NOT_CREATED: no scratch database exists because of this run. CREATING: CREATE was requested, the outcome is not known yet (a crash here leaves an unknown). */
export type ScratchState = 'NOT_CREATED' | 'CREATING' | 'PRESENT' | 'DROPPED';
export const SCRATCH_STATES: readonly ScratchState[] = ['NOT_CREATED', 'CREATING', 'PRESENT', 'DROPPED'];

const NEXT: Record<RestoreStatus, readonly RestoreStatus[]> = {
  QUEUED: ['RUNNING', 'FAILED', 'INTERRUPTED'],
  RUNNING: ['COMPLETED', 'FAILED', 'INTERRUPTED'],
  COMPLETED: ['CLEANUP_PENDING'],
  FAILED: ['CLEANUP_PENDING'],
  INTERRUPTED: ['CLEANUP_PENDING'],
  CLEANUP_PENDING: ['CLEANED'],
  CLEANED: [],
};
export const canTransition = (from: RestoreStatus, to: RestoreStatus): boolean => NEXT[from]?.includes(to) === true;
/** An execution that is still in flight (a lock is held, a child process may exist). */
export const isActiveStatus = (s: RestoreStatus): boolean => s === 'QUEUED' || s === 'RUNNING';
/** The EXECUTION is over (whatever its outcome). */
export const isExecutionFinished = (s: RestoreStatus): boolean => !isActiveStatus(s);

// ------------------------------------------------------------------------------------------------ ids
/** RST-YYYYMMDD-XXXXXXXX — the only identifier of a run that a request can name. */
export const RUN_ID_RE = /^RST-(\d{4})(\d{2})(\d{2})-([0-9A-F]{8})$/;
export const isValidRestoreRunId = (v: unknown): v is string => typeof v === 'string' && v.length === 21 && RUN_ID_RE.test(v);
export function newRestoreRunId(at: Date, rnd: (n: number) => Buffer): string {
  const d = `${at.getUTCFullYear()}${String(at.getUTCMonth() + 1).padStart(2, '0')}${String(at.getUTCDate()).padStart(2, '0')}`;
  return `RST-${d}-${rnd(4).toString('hex').toUpperCase()}`;
}

// ------------------------------------------------------------------------------------------------ errors
export type RestoreErrorCode =
  | 'REQUEST_INVALID' | 'CONFIRMATION_REQUIRED'
  | 'BACKUP_NOT_FOUND' | 'BACKUP_NOT_COMPLETE' | 'BACKUP_NOT_CHECKSUMMED' | 'BACKUP_NOT_ELIGIBLE' | 'BACKUP_UNREADABLE'
  | 'TOOLS_UNAVAILABLE' | 'ENVIRONMENT_NOT_SAFE'
  | 'VERIFICATION_FAILED' | 'VERIFICATION_NOT_VERIFIED' | 'VERIFICATION_TIMEOUT'
  | 'COMPATIBILITY_BLOCKED' | 'COMPATIBILITY_INCONCLUSIVE'
  | 'SCRATCH_CREATE_FAILED' | 'TARGET_REFUSED' | 'BACKUP_CHANGED'
  | 'PG_RESTORE_NOT_STARTED' | 'PG_RESTORE_FAILED' | 'PG_RESTORE_TIMEOUT' | 'PG_RESTORE_KILLED' | 'PG_RESTORE_OUTPUT_LIMIT'
  | 'INTERRUPTED_SHUTDOWN' | 'INTERRUPTED_RESTART'
  | 'RUN_NOT_FOUND' | 'RUN_ACTIVE' | 'RUN_UNREADABLE' | 'NOTHING_TO_CLEAN' | 'CLEANUP_REFUSED' | 'CLEANUP_FAILED' | 'SCRATCH_UNKNOWN'
  | 'VALIDATION_NOT_ALLOWED' | 'VALIDATION_NOT_FOUND' | 'VALIDATION_LIMIT' | 'DATA_VALIDATION_NOT_FOUND' | 'DATA_VALIDATION_LIMIT' | 'DATA_VALIDATION_NOT_ALLOWED' | 'COMPAT_NOT_FOUND' | 'COMPAT_LIMIT' | 'COMPAT_NOT_ALLOWED'
  | 'ROLE_PROVISION_UNAVAILABLE' | 'INTERNAL_ERROR';

export class RestoreRunError extends Error {
  readonly code: RestoreErrorCode;
  /** the 09DA error code behind it, when the harness refused (MARKER_MISSING, TARGET_DENIED_WORKING, …) */
  readonly envCode: string | null;
  constructor(code: RestoreErrorCode, message: string, envCode: string | null = null) { super(message); this.code = code; this.envCode = envCode; this.name = 'RestoreRunError'; }
}

// ------------------------------------------------------------------------------------------------ the run record
export interface RestoreVerificationFacts {
  outcome: 'VERIFIED' | 'VERIFICATION_FAILED' | 'NOT_AVAILABLE';
  failureCodes: string[];
  checksumSha256: string | null;
  archiveBytes: number | null;
  tocEntries: number | null;
  dumpedByVersion: string | null;
  dumpedFromVersion: string | null;
  pgRestoreVersion: string | null;
  durationMs: number;
}
export interface RestoreCompatibilityFacts {
  verdict: 'COMPATIBLE' | 'COMPATIBLE_WITH_WARNINGS' | 'INCOMPATIBLE' | 'INCONCLUSIVE';
  findings: Array<{ code: string; level: string }>;
  targetServerMajor: number | null;
  pgRestoreMajor: number | null;
}
export interface RestoreOptionsRecord {
  /** the exact pg_restore arguments, with the scratch database and the archive path replaced by placeholders */
  args: string[];
  ownership: string;
  acl: string;
  parallel: false;
  clean: false;
  notes: string[];
}
export interface RestoreExecutionFacts {
  exitCode: number | null;
  signal: string | null;
  durationMs: number | null;
  timedOut: boolean;
  outputBytes: number;
  errorClass: string | null;
  /** sanitised lines of pg_restore's messages: no data, no path, no credential */
  diagnostics: string[];
  pgRestoreVersion: string | null;
}
export interface RestoreRunRecord {
  contractVersion: number;
  phase: typeof RESTORE_PHASE;
  runId: string;
  backupId: string;
  status: RestoreStatus;
  executionOutcome: ExecutionOutcome | null;
  stage: RestoreStage;
  requestedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  heartbeatAt: string;
  finishedAt: string | null;
  /** keep the restored database for later inspection (explicit cleanup needed) instead of dropping it when the execution ends */
  retainDatabase: boolean;
  scratch: { name: string | null; state: ScratchState; createdAt: string | null; droppedAt: string | null };
  verification: RestoreVerificationFacts | null;
  compatibility: RestoreCompatibilityFacts | null;
  restoreOptions: RestoreOptionsRecord | null;
  execution: RestoreExecutionFacts | null;
  failureCode: RestoreErrorCode | null;
  failureMessage: string | null;
  interruptedReason: string | null;
  cleanup: { attempts: number; lastAttemptAt: string | null; lastErrorCode: string | null; lastErrorMessage: string | null; cleanedAt: string | null };
  /** Honest statement: 09DBA executes pg_restore only. */
  validation: { performed: false; note: string };
}

/** A run may only ever name a scratch database in the harness pattern (09DA: bikubuy_restore_<12 hex>). Anything else in a record is refused as inconsistent. */
const SCRATCH_NAME_RE = /^bikubuy_restore_[0-9a-f]{12}$/;

export const VALIDATION_NOTE = 'Execution only (Phase 09DBA). The restored database was NOT validated: schema, ownership, ACLs, row counts, migration history and application behaviour are checked in later phases. A COMPLETED run means pg_restore exited normally, not that the backup is recovery-ready.';

export function newRestoreRunRecord(i: { runId: string; backupId: string; requestedBy: string | null; retainDatabase: boolean; now: Date }): RestoreRunRecord {
  const t = i.now.toISOString();
  return {
    contractVersion: RESTORE_CONTRACT_VERSION, phase: RESTORE_PHASE, runId: i.runId, backupId: i.backupId, status: 'QUEUED', executionOutcome: null, stage: 'QUEUED',
    requestedBy: i.requestedBy, createdAt: t, startedAt: null, heartbeatAt: t, finishedAt: null, retainDatabase: i.retainDatabase,
    scratch: { name: null, state: 'NOT_CREATED', createdAt: null, droppedAt: null }, verification: null, compatibility: null, restoreOptions: null, execution: null,
    failureCode: null, failureMessage: null, interruptedReason: null,
    cleanup: { attempts: 0, lastAttemptAt: null, lastErrorCode: null, lastErrorMessage: null, cleanedAt: null },
    validation: { performed: false, note: VALIDATION_NOTE },
  };
}

/**
 * The consistency guard. A record that says COMPLETED must carry the evidence of a normal pg_restore exit and an existing scratch database;
 * an INTERRUPTED or FAILED execution can never carry a COMPLETED outcome; validation can never be claimed in this phase.
 * Throws a plain Error (a programming/data error, never shown to a user as a result).
 */
export function assertConsistentRecord(r: RestoreRunRecord): void {
  const bad = (m: string): never => { throw new Error(`inconsistent restore record: ${m}`); };
  if (!RESTORE_STATUSES.includes(r.status)) bad('unknown status');
  if (r.executionOutcome !== null && !EXECUTION_OUTCOMES.includes(r.executionOutcome)) bad('unknown outcome');
  if (!SCRATCH_STATES.includes(r.scratch.state)) bad('unknown scratch state');
  if (r.scratch.name !== null && !SCRATCH_NAME_RE.test(r.scratch.name)) bad('scratch database name is not a harness name');
  if (r.validation.performed !== false) bad('validation cannot be claimed in 09DBA');
  if (isActiveStatus(r.status) && r.executionOutcome !== null) bad('an active run has no outcome');
  if (!isActiveStatus(r.status) && r.executionOutcome === null) bad('a finished run needs an outcome');
  if (r.status === 'COMPLETED' && r.executionOutcome !== 'COMPLETED') bad('COMPLETED status needs a COMPLETED outcome');
  if ((r.status === 'FAILED' || r.status === 'INTERRUPTED') && r.executionOutcome !== r.status) bad('status and outcome disagree');
  if (r.executionOutcome === 'COMPLETED') {
    const e = r.execution;
    if (!e || e.exitCode !== 0 || e.signal !== null || e.timedOut) bad('COMPLETED needs a normal pg_restore exit');
    if (r.failureCode !== null || r.interruptedReason !== null) bad('COMPLETED cannot carry a failure');
    if (!r.scratch.name) bad('COMPLETED needs a scratch database');
    if (!r.verification || r.verification.outcome !== 'VERIFIED') bad('COMPLETED needs a VERIFIED archive');
  }
  if (r.executionOutcome === 'FAILED' && !r.failureCode) bad('FAILED needs a failure code');
  if (r.executionOutcome === 'INTERRUPTED' && !r.interruptedReason) bad('INTERRUPTED needs a reason');
  if (r.status === 'CLEANED' && r.scratch.state !== 'DROPPED' && r.scratch.state !== 'NOT_CREATED') bad('CLEANED needs a dropped scratch database');
  if (r.status === 'COMPLETED' && r.scratch.state !== 'PRESENT') bad('a COMPLETED run keeps its scratch database until cleanup');
}

// ------------------------------------------------------------------------------------------------ request parsing
export interface StartRequest { backupId: string; retainDatabase: boolean }
const ALLOWED_START_KEYS = ['backupId', 'confirm', 'retainDatabase'] as const;

/**
 * The ONLY inputs a caller can give: which backup, an explicit confirmation, and whether to keep the scratch database. There is no field for
 * a database name, a URL, a host, a path or a tool option, and any unknown field is refused (never ignored) so a client cannot even try.
 */
export function parseStartRequest(body: unknown): StartRequest {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RestoreRunError('REQUEST_INVALID', 'The request body must be a JSON object.');
  const o = body as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!(ALLOWED_START_KEYS as readonly string[]).includes(k)) throw new RestoreRunError('REQUEST_INVALID', `The field "${/^[A-Za-z0-9_]{1,40}$/.test(k) ? k : '?'}" is not accepted. A restore rehearsal is started with backupId and confirm only; the destination is always a scratch database created by the restore environment.`);
  }
  if (typeof o.backupId !== 'string' || !isValidBackupId(o.backupId)) throw new RestoreRunError('REQUEST_INVALID', 'backupId must be the id of a database backup (DBB-YYYYMMDD-XXXXXX).');
  if (o.confirm !== true) throw new RestoreRunError('CONFIRMATION_REQUIRED', 'Confirm the restore rehearsal before it is started (confirm: true).');
  if (o.retainDatabase !== undefined && typeof o.retainDatabase !== 'boolean') throw new RestoreRunError('REQUEST_INVALID', 'retainDatabase must be true or false.');
  return { backupId: o.backupId, retainDatabase: o.retainDatabase === true };
}

export function parseCleanupRequest(body: unknown): void {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RestoreRunError('REQUEST_INVALID', 'The request body must be a JSON object.');
  const o = body as Record<string, unknown>;
  for (const k of Object.keys(o)) if (k !== 'confirm') throw new RestoreRunError('REQUEST_INVALID', `The field "${/^[A-Za-z0-9_]{1,40}$/.test(k) ? k : '?'}" is not accepted. Cleanup takes confirm only; it can only drop the scratch database this run created.`);
  if (o.confirm !== true) throw new RestoreRunError('CONFIRMATION_REQUIRED', 'Confirm the cleanup before it is started (confirm: true).');
}

// ------------------------------------------------------------------------------------------------ public view
const SUMMARY: Record<RestoreStatus, string> = {
  QUEUED: 'The restore rehearsal is queued.',
  RUNNING: 'The restore rehearsal is running.',
  COMPLETED: 'pg_restore exited normally into the scratch database. This is an execution result only: the database has NOT been validated and the backup is NOT declared recovery-ready.',
  FAILED: 'The restore rehearsal failed. Nothing was validated.',
  INTERRUPTED: 'The restore rehearsal was interrupted before it finished. It is NOT a success; start a new one.',
  CLEANUP_PENDING: 'The execution is over; the scratch database still has to be removed.',
  CLEANED: 'The execution is over and the scratch database was removed.',
};

/** Allow-list projection: nothing outside these keys (no path, no credential, no host, no raw tool output) can leave the server. */
export function publicRestoreView(r: RestoreRunRecord) {
  return {
    runId: r.runId, backupId: r.backupId, phase: r.phase, status: r.status, executionOutcome: r.executionOutcome, stage: r.stage, summary: SUMMARY[r.status],
    requestedBy: r.requestedBy, createdAt: r.createdAt, startedAt: r.startedAt, finishedAt: r.finishedAt, retainDatabase: r.retainDatabase,
    scratchDatabase: { name: r.scratch.name, state: r.scratch.state, createdAt: r.scratch.createdAt, droppedAt: r.scratch.droppedAt },
    verification: r.verification, compatibility: r.compatibility, restoreOptions: r.restoreOptions, execution: r.execution,
    failureCode: r.failureCode, failureMessage: r.failureMessage, interruptedReason: r.interruptedReason,
    cleanup: r.cleanup, cleanupAllowed: cleanupAllowed(r),
    executionOnly: true as const, validated: false as const, recoveryReady: false as const, validation: r.validation,
  };
}
export type PublicRestoreView = ReturnType<typeof publicRestoreView>;

/** A scratch database may exist (or may have existed) and the run is not in flight. */
export function cleanupAllowed(r: Pick<RestoreRunRecord, 'status' | 'scratch'>): boolean {
  return !isActiveStatus(r.status) && r.status !== 'CLEANED' && (r.scratch.state === 'PRESENT' || r.scratch.state === 'CREATING');
}
