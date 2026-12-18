// PHASE 12B — the framework-free core of the subscriber CSV import: planning against the database, batched execution,
// the batch state machine (idempotent confirm / retry) and safe conflict handling. Everything that touches Prisma or the
// existing contact services goes through the two small ports below, so every rule here is unit-testable with in-memory
// fakes (see subscriber-csv.engine.test.mjs) and the Nest service stays a thin adapter.
import {
  CSV_BATCH_SIZE,
  LEASE_MS,
  planOne,
  planRows,
  type ExistingContact,
  type ParsedRow,
  type PlanLookups,
  type PlannedRow,
  resultSummary,
} from './subscriber-csv.util';

// ---------------------------------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------------------------------
/** Thrown by a port when the unique email / phone rule rejected a write (someone else got there first). */
export class ContactConflictError extends Error {
  constructor(message = 'Another contact already uses this email address or phone number') {
    super(message);
    this.name = 'ContactConflictError';
  }
}

export interface ContactPorts {
  /** contacts owning any of these addresses (primary OR additional) or any of these phone numbers */
  find(emails: string[], phones: string[]): Promise<{ contacts: ExistingContact[] }>;
  /** creates a contact WITHOUT consent (source "import") through the existing contact service; email is null for a phone-only contact */
  create(input: { email: string | null; name: string | null; phone: string | null }): Promise<{ id: string }>;
  /** updates name / phone through the existing contact service; must never touch consent */
  update(existing: ExistingContact, change: { name?: string; phone?: string }): Promise<void>;
  /** optional: logs an unexpected error (type only, never row data) */
  onError?(err: unknown): void;
}

export type BatchStatus = 'PREVIEWED' | 'PROCESSING' | 'COMPLETED' | 'COMPLETED_WITH_ERRORS' | 'DISCARDED';

export interface BatchRecord {
  id: string;
  status: BatchStatus;
  rows: PlannedRow[];
  lockedAt: Date | null;
}

export interface BatchStore {
  get(id: string): Promise<BatchRecord | null>;
  /**
   * ATOMIC claim: moves the batch to PROCESSING with a fresh lease only if it is currently in one of `from`, or is
   * PROCESSING with a lease older than `staleBefore`. Returns null when somebody else holds it / the state differs.
   */
  claim(id: string, from: BatchStatus[], lease: Date, staleBefore: Date): Promise<BatchRecord | null>;
  /** heartbeat + progress; false when the lease is no longer ours (another worker took over) */
  progress(id: string, lease: Date, rows: PlannedRow[]): Promise<boolean>;
  /** final write, only while we still hold the lease */
  finish(id: string, lease: Date, status: BatchStatus, rows: PlannedRow[]): Promise<boolean>;
}

export type BatchStateCode = 'NOT_FOUND' | 'RUNNING' | 'DISCARDED' | 'NOTHING_TO_RETRY' | 'NOT_PREVIEWED' | 'LEASE_LOST';

export class BatchStateError extends Error {
  readonly code: BatchStateCode;
  constructor(code: BatchStateCode, message: string) {
    super(message);
    this.name = 'BatchStateError';
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------------------------------------------------
const CHUNK = 500;

async function loadLookups(ports: ContactPorts, emails: string[], phones: string[]): Promise<PlanLookups> {
  const byEmail = new Map<string, Map<string, ExistingContact>>();
  const byPhone = new Map<string, Map<string, ExistingContact>>();
  const E = [...new Set(emails)];
  const P = [...new Set(phones)];
  for (let i = 0; i < Math.max(E.length, P.length); i += CHUNK) {
    const r = await ports.find(E.slice(i, i + CHUNK), P.slice(i, i + CHUNK));
    for (const c of r.contacts) {
      for (const a of [c.email, ...c.extraEmails]) {
        if (!a) continue;
        const k = a.toLowerCase();
        if (!byEmail.has(k)) byEmail.set(k, new Map());
        byEmail.get(k)!.set(c.id, c);
      }
      if (c.phone) {
        if (!byPhone.has(c.phone)) byPhone.set(c.phone, new Map());
        byPhone.get(c.phone)!.set(c.id, c);
      }
    }
  }
  return {
    matchesFor: (email) => [...(byEmail.get(email)?.values() ?? [])],
    phoneMatchesFor: (phone) => [...(byPhone.get(phone)?.values() ?? [])],
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Preview
// ---------------------------------------------------------------------------------------------------------------------
/** Plans every row against the CURRENT database. Nothing is written. */
export async function buildPlan(parsed: ParsedRow[], ports: ContactPorts): Promise<PlannedRow[]> {
  const live = parsed.filter((r) => r.errors.length === 0);
  const look = await loadLookups(
    ports,
    live.map((r) => r.email).filter((e): e is string => !!e),
    live.map((r) => r.phone).filter((p): p is string => !!p),
  );
  return planRows(parsed, look);
}

// ---------------------------------------------------------------------------------------------------------------------
// Execution
// ---------------------------------------------------------------------------------------------------------------------
const GENERIC_FAILURE = 'Could not save this row because of an unexpected error. Try the retry; if it keeps failing, contact support.';

/** The row as the planner takes it: the stored cleaned values, no stale decision. */
const asParsed = (r: PlannedRow): ParsedRow => ({
  line: r.line, rawEmail: r.rawEmail, rawPhone: r.rawPhone, email: r.email, name: r.name, phone: r.phone, subscriberId: r.subscriberId,
  consentInput: r.consentInput, evidenceInput: r.evidenceInput, errors: [],
});

const needsWork = (r: PlannedRow) => r.status === 'VALID' && (r.outcome === undefined || r.outcome === 'FAILED');

/**
 * Applies the rows that still need work, in chunks. Every row is RE-PLANNED against the live database first (the file
 * may have been previewed hours ago), so a contact created or changed in the meantime is never overwritten blindly and
 * a duplicate is never created. A unique-email/phone conflict (a concurrent import or sign-up) re-plans once against the
 * new state instead of failing or duplicating. Returns the rows with their outcomes; throws BatchStateError(LEASE_LOST)
 * when the heartbeat says another worker took over.
 */
export async function executeRows(
  rows: PlannedRow[],
  ports: ContactPorts,
  heartbeat: (rows: PlannedRow[]) => Promise<boolean>,
  batchSize: number = CSV_BATCH_SIZE,
): Promise<PlannedRow[]> {
  const out = rows.map((r) => ({ ...r }));
  const todo = out.map((_, i) => i).filter((i) => needsWork(out[i]));
  for (let s = 0; s < todo.length; s += batchSize) {
    const idx = todo.slice(s, s + batchSize);
    const look = await loadLookups(ports, idx.map((i) => out[i].email).filter((e): e is string => !!e), idx.map((i) => out[i].phone).filter((p): p is string => !!p));
    for (const i of idx) {
      const row = out[i];
      try {
        await applyRow(row, ports, look);
      } catch (err) {
        row.outcome = 'FAILED';
        row.failure = err instanceof ContactConflictError ? err.message : GENERIC_FAILURE;
        if (!(err instanceof ContactConflictError)) ports.onError?.(err);
      }
    }
    if (!(await heartbeat(out))) throw new BatchStateError('LEASE_LOST', 'This import was taken over by another request.');
  }
  return out;
}

async function applyRow(row: PlannedRow, ports: ContactPorts, look: PlanLookups): Promise<void> {
  const decide = (l: PlanLookups) => planOne(asParsed(row), { matches: row.email ? l.matchesFor(row.email) : [], phoneMatches: row.phone ? l.phoneMatchesFor(row.phone) : [] });
  let plan = decide(look);
  for (let attempt = 0; attempt < 2; attempt++) {
    row.action = plan.action;
    row.warnings = plan.warnings;
    row.changes = plan.changes;
    row.matchedId = plan.matchedId;
    row.safetySkipped = plan.safetySkipped;
    row.failure = undefined;
    if (plan.status === 'INVALID') {
      // the database changed since the preview (for example the phone now belongs to another contact)
      row.outcome = 'FAILED';
      row.failure = `No longer valid: ${plan.errors.join('; ')}`;
      return;
    }
    if (plan.action === 'SKIP') {
      row.outcome = 'UNCHANGED';
      return;
    }
    try {
      if (plan.action === 'CREATE') {
        await ports.create({ email: row.email, name: row.name, phone: row.phone });
        row.outcome = 'CREATED';
        return;
      }
      const candidates = row.email ? look.matchesFor(row.email) : look.phoneMatchesFor(row.phone as string);
      const existing = candidates.find((c) => c.id === plan.matchedId) ?? candidates[0];
      await ports.update(existing, {
        ...(plan.changes.includes('name') && row.name ? { name: row.name } : {}),
        ...(plan.changes.includes('phone') && row.phone ? { phone: row.phone } : {}),
      });
      row.outcome = 'UPDATED';
      return;
    } catch (err) {
      if (!(err instanceof ContactConflictError) || attempt === 1) throw err;
      // someone created / changed the contact between our lookup and our write: look again and re-plan once
      look = await loadLookups(ports, row.email ? [row.email] : [], row.phone ? [row.phone] : []);
      plan = decide(look);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Batch state machine
// ---------------------------------------------------------------------------------------------------------------------
export interface RunResult {
  status: BatchStatus;
  rows: PlannedRow[];
  summary: ReturnType<typeof resultSummary>;
  /** true when the batch had already been processed and NOTHING was run again (idempotent confirm) */
  alreadyProcessed: boolean;
}

/** COMPLETED only when every row was imported or legitimately unchanged — never when anything failed / was rejected. */
export function finalStatus(rows: PlannedRow[]): BatchStatus {
  const bad = rows.some((r) => r.outcome === 'FAILED' || r.status === 'INVALID' || r.status === 'DUPLICATE');
  return bad ? 'COMPLETED_WITH_ERRORS' : 'COMPLETED';
}

/** Name / phone are only kept for rows that may still need a retry (privacy: the batch is not a second contact list). */
export function scrub(rows: PlannedRow[]): PlannedRow[] {
  return rows.map((r) => ((r.outcome === 'FAILED' || (r.status === 'VALID' && !r.outcome)) ? r : { ...r, name: null, phone: null }));
}

/**
 * confirm() and retry() are the same operation: "process every VALID row that has no successful outcome yet". They differ
 * only in which batch states may start it. Calling it twice never processes anything twice: the atomic claim lets one
 * request in, and a finished batch just returns its stored result.
 */
export async function runBatch(
  store: BatchStore,
  ports: ContactPorts,
  id: string,
  mode: 'confirm' | 'retry',
  now: Date = new Date(),
  batchSize: number = CSV_BATCH_SIZE,
): Promise<RunResult> {
  const current = await store.get(id);
  if (!current) throw new BatchStateError('NOT_FOUND', 'Import not found');
  if (current.status === 'DISCARDED') throw new BatchStateError('DISCARDED', 'This import was discarded. Upload the file again.');
  if (mode === 'confirm' && (current.status === 'COMPLETED' || current.status === 'COMPLETED_WITH_ERRORS')) {
    return { status: current.status, rows: current.rows, summary: resultSummary(current.rows), alreadyProcessed: true };
  }
  if (mode === 'retry' && (current.status === 'COMPLETED' || !current.rows.some(needsWork))) {
    throw new BatchStateError('NOTHING_TO_RETRY', 'No row of this import failed while saving, so there is nothing to retry. Rows rejected as invalid must be corrected in the file and uploaded again.');
  }
  if (mode === 'retry' && current.status === 'PREVIEWED') {
    throw new BatchStateError('NOT_PREVIEWED', 'This import has not been confirmed yet.');
  }
  const from: BatchStatus[] = mode === 'confirm' ? ['PREVIEWED'] : ['COMPLETED_WITH_ERRORS'];
  const lease = now;
  const claimed = await store.claim(id, from, lease, new Date(now.getTime() - LEASE_MS));
  if (!claimed) {
    const again = await store.get(id);
    if (again && (again.status === 'COMPLETED' || again.status === 'COMPLETED_WITH_ERRORS') && mode === 'confirm') {
      // a concurrent confirm finished first
      return { status: again.status, rows: again.rows, summary: resultSummary(again.rows), alreadyProcessed: true };
    }
    throw new BatchStateError('RUNNING', 'This import is already being processed. Wait for it to finish.');
  }
  const done = await executeRows(claimed.rows, ports, (rows) => store.progress(id, lease, rows), batchSize);
  const status = finalStatus(done);
  const kept = scrub(done);
  if (!(await store.finish(id, lease, status, kept))) throw new BatchStateError('LEASE_LOST', 'This import was taken over by another request.');
  return { status, rows: kept, summary: resultSummary(kept), alreadyProcessed: false };
}
