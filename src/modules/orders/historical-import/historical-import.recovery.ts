/**
 * PHASE 08C — Historical import recovery & batch state management (PURE: no Nest / Prisma / database imports).
 *
 * No schema change: the stored batch status stays the 08A enum (PREVIEWED / PROCESSING / COMPLETED / COMPLETED_WITH_ERRORS /
 * CANCELLED). The richer, admin-facing state (pending / processing / interrupted / partially completed / failed / completed /
 * discarded) is DERIVED here from the stored status, the row counters and the batch lease (`lockedAt`), so it can never drift from
 * the data. The same derivation decides which recovery actions are allowed; the service re-enforces every rule in its atomic
 * claim (the database stays the judge), so this module only explains and pre-checks.
 */

export type HistBatchStatus = 'PREVIEWED' | 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'CANCELLED';

export type HistRecoveryState =
  | 'PENDING' // previewed, nothing imported yet
  | 'PROCESSING' // a request holds the lease right now
  | 'INTERRUPTED' // PROCESSING in the database but nobody holds the lease: crashed / stopped / closed mid-way
  | 'PARTIALLY_COMPLETED' // finished; some orders imported, some rows failed
  | 'FAILED' // finished; nothing imported and the importable rows failed
  | 'COMPLETED' // finished; no failures
  | 'DISCARDED';

export type HistRecoveryAction = 'confirm' | 'resume' | 'retryFailed' | 'retryRow' | 'discard';

export interface BatchFacts {
  status: HistBatchStatus;
  totalRows: number;
  validRows: number; // rows still waiting (VALID)
  invalidRows: number;
  duplicateRows: number;
  importedRows: number;
  failedRows: number;
  lockedAt: Date | string | null;
  createdAt: Date | string;
  completedAt?: Date | string | null;
  updatedAt?: Date | string | null;
}

export interface RecoveryContext {
  now: Date;
  /** how long a lease protects a batch (IMPORT_LOCK_LEASE_MS) */
  leaseMs: number;
  previewRetentionDays: number;
  completedRetentionDays: number;
  /** rows whose stored data was removed by the retention policy (cannot be imported any more) */
  scrubbedValid?: number;
  scrubbedFailed?: number;
}

export interface BatchRecovery {
  state: HistRecoveryState;
  /** why an INTERRUPTED batch is interrupted */
  interruptedReason: 'LEASE_EXPIRED' | 'STOPPED' | null;
  leaseActive: boolean;
  leaseExpiresAt: string | null;
  counts: { total: number; pending: number; imported: number; failed: number; duplicate: number; invalid: number };
  progressPercent: number;
  expired: boolean;
  actions: Record<HistRecoveryAction, boolean>;
  /** a plain-language reason for every action that is NOT available (never contains customer data) */
  blocked: Partial<Record<HistRecoveryAction, string>>;
  /** discarding must be confirmed explicitly (batch already started: imported orders stay, pending rows are abandoned) */
  discardNeedsConfirmation: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const ts = (d: Date | string | null | undefined): number | null => {
  if (d === null || d === undefined) return null;
  const n = d instanceof Date ? d.getTime() : Date.parse(d);
  return Number.isNaN(n) ? null : n;
};

// ------------------------------------------------------------------------------------------------ transitions
/** The ONLY status moves the workflow makes. A finished batch (COMPLETED / CANCELLED) never moves again. */
export const ALLOWED_TRANSITIONS: Readonly<Record<HistBatchStatus, readonly HistBatchStatus[]>> = {
  PREVIEWED: ['PROCESSING', 'CANCELLED'], // confirm / discard
  PROCESSING: ['PROCESSING', 'COMPLETED', 'COMPLETED_WITH_ERRORS', 'CANCELLED'], // continue / resume / settle / discard
  COMPLETED_WITH_ERRORS: ['PROCESSING'], // retry (settles back to COMPLETED or COMPLETED_WITH_ERRORS)
  COMPLETED: [],
  CANCELLED: [],
};

export class InvalidBatchTransitionError extends Error {}

export const canTransition = (from: HistBatchStatus, to: HistBatchStatus): boolean => ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;

export function assertTransition(from: HistBatchStatus, to: HistBatchStatus): void {
  if (!canTransition(from, to)) throw new InvalidBatchTransitionError(`A batch cannot move from ${from} to ${to}`);
}

/** The status a batch settles into once a run stops: rows waiting -> still PROCESSING; none waiting -> by failures. */
export function settledBatchStatus(pendingValid: number, failed: number): HistBatchStatus {
  return pendingValid > 0 ? 'PROCESSING' : failed > 0 ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
}

// ------------------------------------------------------------------------------------------------ derivation
export function leaseState(lockedAt: Date | string | null, now: Date, leaseMs: number): { active: boolean; expiresAt: string | null } {
  const at = ts(lockedAt);
  if (at === null) return { active: false, expiresAt: null };
  return { active: at >= now.getTime() - leaseMs, expiresAt: new Date(at + leaseMs).toISOString() };
}

export function describeBatch(b: BatchFacts, ctx: RecoveryContext): BatchRecovery {
  const lease = leaseState(b.lockedAt, ctx.now, ctx.leaseMs);
  const previewCutoff = ctx.now.getTime() - ctx.previewRetentionDays * DAY_MS;
  const completedCutoff = ctx.now.getTime() - ctx.completedRetentionDays * DAY_MS;
  const created = ts(b.createdAt) ?? 0;
  const finishedAt = ts(b.completedAt) ?? ts(b.updatedAt) ?? 0;
  const pending = Math.max(b.validRows, 0);
  const scrubbedValid = ctx.scrubbedValid ?? 0;
  const scrubbedFailed = ctx.scrubbedFailed ?? 0;

  let state: HistRecoveryState;
  switch (b.status) {
    case 'PREVIEWED': state = 'PENDING'; break;
    case 'PROCESSING': state = lease.active ? 'PROCESSING' : 'INTERRUPTED'; break;
    case 'COMPLETED': state = 'COMPLETED'; break;
    case 'COMPLETED_WITH_ERRORS': state = b.importedRows > 0 ? 'PARTIALLY_COMPLETED' : 'FAILED'; break;
    default: state = 'DISCARDED';
  }
  const interruptedReason = state === 'INTERRUPTED' ? (b.lockedAt ? 'LEASE_EXPIRED' : 'STOPPED') : null;
  const expired =
    (b.status === 'PREVIEWED' && created < previewCutoff) || (b.status === 'COMPLETED_WITH_ERRORS' && finishedAt < completedCutoff);

  const importable = b.importedRows + b.failedRows + pending;
  const progressPercent =
    b.status === 'PREVIEWED' ? 0 : b.status === 'COMPLETED' ? 100 : importable === 0 ? 0 : Math.min(100, Math.round(((b.importedRows + b.failedRows) / importable) * 100));

  const actions: Record<HistRecoveryAction, boolean> = { confirm: false, resume: false, retryFailed: false, retryRow: false, discard: false };
  const blocked: Partial<Record<HistRecoveryAction, string>> = {};
  const busy = 'This batch is being processed right now. Wait for it to finish' + (lease.expiresAt ? `; if it does not, it can be recovered after ${lease.expiresAt}` : '') + '.';
  const finished = state === 'COMPLETED' || state === 'DISCARDED';
  const stateWord = state.toLowerCase().replace(/_/g, ' ');

  // confirm: only a fresh preview with rows ready, whose data still exists
  if (b.status !== 'PREVIEWED') blocked.confirm = 'Only a preview can be confirmed; this batch has already been started or closed.';
  else if (pending === 0) blocked.confirm = 'No row in this batch is ready to import.';
  else if (expired) blocked.confirm = 'This preview has expired and its uploaded data was removed by the retention policy. Upload the file again.';
  else if (scrubbedValid > 0) blocked.confirm = 'The uploaded data for this batch was removed by the retention policy. Upload the file again.';
  else actions.confirm = true;

  // resume: only an interrupted batch (PROCESSING without a lease holder); imports ONLY rows still waiting, never failed ones
  if (b.status !== 'PROCESSING') blocked.resume = `Only an interrupted batch can be resumed; this batch is ${stateWord}.`;
  else if (lease.active) blocked.resume = busy;
  else if (pending > 0 && scrubbedValid > 0) blocked.resume = 'The uploaded data for the waiting rows was removed by the retention policy. Upload the file again.';
  else actions.resume = true;

  // retry failed: finished-with-errors (inside retention) or interrupted, nobody running, something failed
  const retryStateOk = b.status === 'COMPLETED_WITH_ERRORS' || b.status === 'PROCESSING';
  let retryReason: string | undefined;
  if (!retryStateOk) retryReason = `Failed rows can only be retried on a batch that finished with errors or was interrupted; this batch is ${stateWord}.`;
  else if (lease.active) retryReason = busy;
  else if (b.failedRows <= 0) retryReason = 'This batch has no failed rows.';
  else if (expired) retryReason = 'This batch has expired and its uploaded data was removed by the retention policy. Upload the file again.';
  if (retryReason) { blocked.retryFailed = retryReason; blocked.retryRow = retryReason; }
  else {
    actions.retryRow = true;
    if (scrubbedValid + scrubbedFailed > 0) blocked.retryFailed = 'Some uploaded data for this batch was removed by the retention policy, so failed rows cannot be retried together. Retry rows one by one where possible, or upload the file again.';
    else actions.retryFailed = true;
  }

  // discard: only before the batch finished, and never while something is running
  if (finished || b.status === 'COMPLETED_WITH_ERRORS') blocked.discard = `Only a historical batch that is still a preview or was interrupted can be discarded; this batch is ${stateWord}.`;
  else if (lease.active) blocked.discard = busy;
  else actions.discard = true;

  return {
    state,
    interruptedReason,
    leaseActive: lease.active,
    leaseExpiresAt: lease.expiresAt,
    counts: { total: b.totalRows, pending, imported: b.importedRows, failed: b.failedRows, duplicate: b.duplicateRows, invalid: b.invalidRows },
    progressPercent,
    expired,
    actions,
    blocked,
    discardNeedsConfirmation: b.status === 'PROCESSING' || b.importedRows > 0,
  };
}

// ------------------------------------------------------------------------------------------------ rows
export function rowRetryability(row: { status: string; hasPayload: boolean; scrubbed: boolean }): { retryable: boolean; reason: string | null } {
  if (row.status !== 'FAILED') return { retryable: false, reason: 'Only a failed row can be retried.' };
  if (row.scrubbed) return { retryable: false, reason: 'The uploaded data for this row was removed by the retention policy. Upload the file again.' };
  if (!row.hasPayload) return { retryable: false, reason: 'This row has no validated data. Upload the file again.' };
  return { retryable: true, reason: null };
}

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;
const BD_PHONE_RE = /(?:\+?880|0)1[3-9](?:[\s-]?\d){8}/g;
const INTL_PHONE_RE = /\+\d[\d\s().-]{8,16}\d/g;

/** Defence in depth: a stored message is already free of customer data, but anything that looks like an e-mail or phone number is masked. */
export function safeMessage(text: unknown, max = 300): string {
  return String(text ?? '').replace(EMAIL_RE, '[e-mail hidden]').replace(BD_PHONE_RE, '[phone hidden]').replace(INTL_PHONE_RE, '[phone hidden]').slice(0, max);
}
export const safeMessages = (list: unknown): string[] | null => (Array.isArray(list) ? list.map((m) => safeMessage(m)) : null);
