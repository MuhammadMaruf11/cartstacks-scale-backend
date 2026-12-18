/**
 * PHASE 09CB — the verification result contract shared by 09A CSV archives and 09B database backups (pure Node, no Nest/Prisma).
 *
 * Builds on the 09CA integrity contract (archive-integrity.ts). 09CA records WHAT checksum an archive should have; 09CB records
 * what a verification RUN found when it re-read the bytes. The two are kept apart:
 *
 *   <archive>/…            never touched by verification (read-only)
 *   <root>/.verification/  runs/<runId>.json   one record per verification run (QUEUED → RUNNING → COMPLETED | INTERRUPTED)
 *                          latest/<id>.json    the last COMPLETED run that reached a verdict (VERIFIED or VERIFICATION_FAILED) + short history
 *                          locks/<id>.lock     one run per archive at a time
 *                          work/<runId>/       private temporary folder of a run (always removed)
 *
 * Effective status shown next to an archive (derived, never trusted blindly):
 *   VERIFICATION_FAILED  the last verdict was a failure. It stays until a NEW, COMPLETE run succeeds (a file that "looks fine" later,
 *                        a timestamp change or a deleted record never turns it into success).
 *   VERIFIED             the last verdict was a success AND the archive still has the checksum, size and modification time that run
 *                        examined. Anything else reads NOT_VERIFIED: the success is a statement about those exact bytes only.
 *   NOT_AVAILABLE        the archive has no checksum (made before 09CA, or its record could not be stored): it can be listed and
 *                        downloaded but there is nothing to verify against, so it is never reported as verified.
 *   NOT_VERIFIED         everything else (never verified, verified bytes have changed, result record unreadable).
 *
 * A run reaches VERIFIED only when EVERY applicable check passed. Structural validation (ZIP entries, `pg_restore --list`) is NOT a
 * restore: a VERIFIED backup has only been proven readable and unchanged, never restorable (restore rehearsal is Phase 09D).
 */
import type { IntegrityMeta } from './archive-integrity';
import { isSha256Hex } from './archive-integrity';

export const VERIFICATION_CONTRACT_VERSION = 1;
export const VERIFICATION_PHASE = '09CB';

export type VerificationTargetKind = 'CSV_ARCHIVE' | 'DB_BACKUP';
/** What a finished run concluded. NOT_AVAILABLE = nothing to verify against (legacy), no structural problem found. */
export type RunOutcome = 'VERIFIED' | 'VERIFICATION_FAILED' | 'NOT_AVAILABLE';
export const RUN_OUTCOMES: readonly RunOutcome[] = ['VERIFIED', 'VERIFICATION_FAILED', 'NOT_AVAILABLE'];
export type EffectiveVerificationStatus = 'NOT_VERIFIED' | 'VERIFIED' | 'VERIFICATION_FAILED' | 'NOT_AVAILABLE';
export const EFFECTIVE_STATUSES: readonly EffectiveVerificationStatus[] = ['NOT_VERIFIED', 'VERIFIED', 'VERIFICATION_FAILED', 'NOT_AVAILABLE'];
export type RunStatus = 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'INTERRUPTED';
export const RUN_STATUSES: readonly RunStatus[] = ['QUEUED', 'RUNNING', 'COMPLETED', 'INTERRUPTED'];
export type CheckStatus = 'PASSED' | 'FAILED' | 'SKIPPED';

/** Stable machine-readable failure codes (also the `code` of failed checks). Messages never contain paths, hosts or credentials. */
export const FAILURE_CODES = [
  // general
  'VERIFICATION_TIMEOUT', 'VERIFICATION_ERROR', 'INCONSISTENT_RESULT', 'FILE_CHANGED_DURING_VERIFICATION', 'FILE_TOO_LARGE',
  'SIZE_MISMATCH', 'CHECKSUM_MISMATCH',
  // locating / reading
  'ARCHIVE_NOT_FOUND', 'ARCHIVE_NOT_A_FILE', 'ARCHIVE_UNREADABLE', 'INTEGRITY_RECORD_MISSING', 'INTEGRITY_RECORD_INVALID',
  // CSV / ZIP
  'ZIP_INVALID', 'ZIP_UNSUPPORTED', 'ZIP_LIMIT_EXCEEDED', 'ZIP_UNSAFE_ENTRY_NAME', 'ZIP_UNSAFE_ENTRY', 'ZIP_DUPLICATE_ENTRY', 'ZIP_ENTRY_CORRUPT',
  'MANIFEST_MISSING', 'MANIFEST_UNREADABLE', 'MANIFEST_INVALID', 'MANIFEST_CHECKSUM_MISMATCH', 'MANIFEST_DIGEST_MISMATCH',
  'MANIFEST_ENTRY_MISSING', 'MANIFEST_ENTRY_UNEXPECTED', 'MANIFEST_ENTRY_SIZE_MISMATCH', 'MANIFEST_ENTRY_CHECKSUM_MISMATCH',
  'MANIFEST_ENTRY_CHECKSUM_MISSING', 'ENTRY_RENAMED',
  // database backup
  'BACKUP_NOT_FOUND', 'BACKUP_NOT_COMPLETE', 'RECORD_INCONSISTENT', 'NOT_CUSTOM_FORMAT', 'PG_RESTORE_MISSING', 'PG_RESTORE_FAILED',
  'PG_RESTORE_INCOMPATIBLE', 'PG_RESTORE_TIMEOUT', 'PG_RESTORE_OUTPUT_LIMIT', 'TOC_EMPTY',
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];
export const isFailureCode = (v: unknown): v is FailureCode => typeof v === 'string' && (FAILURE_CODES as readonly string[]).includes(v);

export interface VerificationCheck { code: string; status: CheckStatus; message: string }
export interface VerificationFailure { code: FailureCode; message: string }

/** What a run examined. A VERIFIED verdict only holds while the archive still matches this. */
export interface VerificationBinding {
  checksumSha256: string | null;
  checksumBytes: number | null;
  fileBytes: number;
  fileMtimeMs: number;
  /** 09CD: inode change time. Unlike mtime it cannot be set back by a tool, so a same-size edit with a restored mtime is still noticed. Absent on 09CB results. */
  fileCtimeMs?: number | null;
}

export interface VerificationResult {
  contractVersion: number;
  phase: typeof VERIFICATION_PHASE;
  kind: VerificationTargetKind;
  targetId: string;
  runId: string;
  outcome: RunOutcome;
  startedAt: string;
  /** when the run reached its verdict (this is the "verified at" timestamp, also for failures) */
  verifiedAt: string;
  durationMs: number;
  failureCode: FailureCode | null;
  failureMessage: string | null;
  failures: VerificationFailure[];
  checks: VerificationCheck[];
  /** counts and facts only (entry count, TOC entry count, tool versions): no paths, no content */
  details: Record<string, unknown>;
  binding: VerificationBinding | null;
  /** honest statement of what this verification does NOT prove */
  limitations: string[];
}

export interface FileFingerprint { bytes: number; mtimeMs: number; ctimeMs?: number | null }
export const fingerprintOf = (st: { size: number; mtimeMs: number; ctimeMs?: number }): FileFingerprint => ({ bytes: st.size, mtimeMs: Math.trunc(st.mtimeMs), ctimeMs: typeof st.ctimeMs === 'number' ? Math.trunc(st.ctimeMs) : null });
/** 09CD: the binding a run stores for the file it examined. */
export const bindingFileFields = (st: { size: number; mtimeMs: number; ctimeMs?: number }) => ({ fileBytes: st.size, fileMtimeMs: Math.trunc(st.mtimeMs), fileCtimeMs: typeof st.ctimeMs === 'number' ? Math.trunc(st.ctimeMs) : null });

// ------------------------------------------------------------------------------------------------ redaction
const MAX_REDACTED = 600;
/**
 * Removes anything that could leak from a message before it is stored, logged or returned: URLs (connection strings), password-like
 * assignments, configured secrets / known absolute paths, and any remaining absolute file-system path. Control characters are
 * replaced and the length is capped.
 */
export function redactSensitive(text: unknown, secrets: string[] = [], max = MAX_REDACTED): string {
  let out = String(text ?? '');
  // known secrets and known paths first (longest first, so a path is replaced before one of its prefixes)
  for (const s of [...secrets].filter((x) => typeof x === 'string' && x.length >= 3).sort((a, b) => b.length - a.length)) out = out.split(s).join('[redacted]');
  out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]*/gi, '[redacted-url]');
  out = out.replace(/(password|passwd|pwd|PGPASSWORD|secret|token|api[_-]?key)\s*[=:]\s*\S+/gi, '$1=[redacted]');
  out = out.replace(/(?<![A-Za-z0-9_.-])(?:[A-Za-z]:)?(?:[\\/][A-Za-z0-9._@+~%-]+)+[\\/]?/g, (m) => (m.length < 3 ? m : '[path]'));
  out = out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
  return out.length > max ? `${out.slice(0, max)}…` : out;
}

// ------------------------------------------------------------------------------------------------ consistency guard
/**
 * The only way a result may claim VERIFIED. A success must have at least one check, every check PASSED (SKIPPED is allowed only
 * with a stated reason and never for a failure), no failures and a checksum binding. Anything else is refused, so a bug or a partial
 * run can never produce "verified".
 */
export function assertConsistentResult(r: VerificationResult): void {
  const bad = (why: string): never => { throw new Error(`inconsistent verification result: ${why}`); };
  if (!RUN_OUTCOMES.includes(r.outcome)) bad('unknown outcome');
  const failedChecks = r.checks.filter((c) => c.status === 'FAILED');
  if (r.outcome === 'VERIFICATION_FAILED') {
    if (!r.failureCode || r.failures.length === 0) bad('a failure needs a failure code');
    return;
  }
  if (r.failures.length > 0 || failedChecks.length > 0 || r.failureCode) bad('failures present but the outcome is not a failure');
  if (r.outcome === 'VERIFIED') {
    if (r.checks.length === 0) bad('a verified result needs checks');
    if (r.checks.some((c) => c.status !== 'PASSED')) bad('a verified result needs every check to pass');
    if (!r.binding || !isSha256Hex(r.binding.checksumSha256) || !Number.isSafeInteger(r.binding.checksumBytes) || r.binding.checksumBytes !== r.binding.fileBytes) bad('a verified result needs the checksum and size it examined');
  }
}

// ------------------------------------------------------------------------------------------------ effective status
/** 09CD: a binding that recorded a change time requires the file to present the SAME one (an unknown current ctime never matches). 09CB bindings without one keep the old size+mtime rule. */
export const ctimeMatches = (b: { fileCtimeMs?: number | null }, file: { ctimeMs?: number | null }): boolean =>
  b.fileCtimeMs === undefined || b.fileCtimeMs === null ? true : typeof file.ctimeMs === 'number' && file.ctimeMs === b.fileCtimeMs;

export interface EffectiveVerification {
  status: EffectiveVerificationStatus;
  verifiedAt: string | null;
  detail: string | null;
  failureCode: FailureCode | null;
  runId: string | null;
  /** true when a VERIFIED verdict exists but the archive no longer matches what it examined */
  changedSinceVerified: boolean;
}

/**
 * Derives what to show next to an archive. `file` is the archive file as it is NOW (null when it cannot be read).
 * Never returns VERIFIED unless the last verdict is a consistent success for exactly the current checksum, size and mtime.
 */
export function deriveVerification(integrity: IntegrityMeta, latest: VerificationResult | null, file: FileFingerprint | null, opts: { resultUnreadable?: boolean } = {}): EffectiveVerification {
  const none = { verifiedAt: null, failureCode: null, runId: null, changedSinceVerified: false } as const;
  if (latest && latest.outcome === 'VERIFICATION_FAILED') {
    return { status: 'VERIFICATION_FAILED', verifiedAt: latest.verifiedAt, detail: latest.failureMessage ?? 'The last verification run found a problem with this archive. Do not rely on it.', failureCode: latest.failureCode, runId: latest.runId, changedSinceVerified: false };
  }
  if (integrity.checksum.status !== 'GENERATED') {
    return { status: 'NOT_AVAILABLE', ...none, detail: integrity.checksum.reason ?? 'No checksum is available for this archive, so it cannot be verified.' };
  }
  if (latest && latest.outcome === 'VERIFIED') {
    let consistent = true;
    try { assertConsistentResult(latest); } catch { consistent = false; }
    const b = latest.binding;
    const same = consistent && !!b && !!file && b.checksumSha256 === integrity.checksum.value && b.checksumBytes === integrity.checksum.bytes && b.fileBytes === file.bytes && b.fileMtimeMs === file.mtimeMs && ctimeMatches(b, file);
    if (same) return { status: 'VERIFIED', verifiedAt: latest.verifiedAt, detail: latest.kind === 'DB_BACKUP' ? 'The checksum matched and pg_restore could list the archive. This is not a restore test.' : 'The checksum, ZIP structure and every manifest entry matched. This is not a restore test.', failureCode: null, runId: latest.runId, changedSinceVerified: false };
    return { status: 'NOT_VERIFIED', verifiedAt: latest.verifiedAt, detail: 'The archive has changed since it was last verified, or the earlier result cannot be trusted. Verify it again.', failureCode: null, runId: latest.runId, changedSinceVerified: true };
  }
  return { status: 'NOT_VERIFIED', ...none, detail: opts.resultUnreadable ? 'The stored verification result could not be read. Verify the archive again.' : null };
}

export interface EffectiveIntegrity extends Omit<IntegrityMeta, 'verification'> {
  verification: { status: EffectiveVerificationStatus; verifiedAt: string | null; detail: string | null; failureCode: FailureCode | null; runId: string | null; changedSinceVerified: boolean };
}

/** The 09CA integrity block with the derived verification state laid over it. Same fields as before, plus the 09CB ones; `verified` is true only for VERIFIED. */
export function overlayVerification(integrity: IntegrityMeta, eff: EffectiveVerification): EffectiveIntegrity {
  const note = eff.status === 'VERIFIED' ? 'A verification run re-read this archive and every applicable check passed. That proves it is readable and unchanged; it does not prove it can be restored (Phase 09D).'
    : eff.status === 'VERIFICATION_FAILED' ? 'A verification run reported a problem with this archive. Do not rely on it.'
      : eff.status === 'NOT_AVAILABLE' ? 'No checksum is available for this archive and it cannot be verified.'
        : integrity.checksum.status === 'GENERATED' ? 'A SHA-256 checksum exists, but this archive has not been verified (or has changed since it was).' : integrity.note;
  return {
    ...integrity,
    verification: { status: eff.status, verifiedAt: eff.verifiedAt, detail: eff.detail, failureCode: eff.failureCode, runId: eff.runId, changedSinceVerified: eff.changedSinceVerified },
    verified: eff.status === 'VERIFIED',
    note,
  };
}

// ------------------------------------------------------------------------------------------------ result construction
export interface EngineOutcome {
  outcome: RunOutcome;
  failures: VerificationFailure[];
  checks: VerificationCheck[];
  details: Record<string, unknown>;
  binding: VerificationBinding | null;
  limitations: string[];
}

/** Collects checks while an engine runs; the outcome is derived from them, never chosen separately. */
export class CheckCollector {
  readonly checks: VerificationCheck[] = [];
  readonly failures: VerificationFailure[] = [];
  private readonly secrets: string[];
  constructor(secrets: string[] = []) { this.secrets = secrets; }
  pass(code: string, message: string): void { this.checks.push({ code, status: 'PASSED', message }); }
  skip(code: string, message: string): void { this.checks.push({ code, status: 'SKIPPED', message }); }
  fail(code: FailureCode, message: string): void {
    const safe = redactSensitive(message, this.secrets);
    this.checks.push({ code, status: 'FAILED', message: safe });
    if (this.failures.length < 50) this.failures.push({ code, message: safe });
  }
  get failed(): boolean { return this.failures.length > 0; }
}

export function buildResult(i: {
  kind: VerificationTargetKind; targetId: string; runId: string; startedAt: Date; finishedAt: Date; engine: EngineOutcome;
}): VerificationResult {
  const e = i.engine;
  const failures = e.failures.slice(0, 50);
  const outcome: RunOutcome = failures.length > 0 ? 'VERIFICATION_FAILED' : e.outcome;
  return {
    contractVersion: VERIFICATION_CONTRACT_VERSION, phase: VERIFICATION_PHASE, kind: i.kind, targetId: i.targetId, runId: i.runId, outcome,
    startedAt: i.startedAt.toISOString(), verifiedAt: i.finishedAt.toISOString(), durationMs: Math.max(0, i.finishedAt.getTime() - i.startedAt.getTime()),
    failureCode: failures[0]?.code ?? null, failureMessage: failures[0]?.message ?? null, failures,
    checks: e.checks.slice(0, 200), details: e.details, binding: e.binding, limitations: e.limitations,
  };
}

/** A failure result for a run that could not complete (timeout, unexpected error): the archive's state is NOT confirmed. */
export function failureResult(i: { kind: VerificationTargetKind; targetId: string; runId: string; startedAt: Date; finishedAt: Date; code: FailureCode; message: string; limitations?: string[] }): VerificationResult {
  return buildResult({ ...i, engine: { outcome: 'VERIFICATION_FAILED', failures: [{ code: i.code, message: i.message }], checks: [{ code: i.code, status: 'FAILED', message: i.message }], details: {}, binding: null, limitations: i.limitations ?? [] } });
}

/** Strict-enough shape check for a result read back from disk (anything else is treated as unreadable, never as a success). */
export function parseStoredResult(raw: unknown): VerificationResult | null {
  const r = raw as any;
  if (!r || typeof r !== 'object') return null;
  if (r.contractVersion !== VERIFICATION_CONTRACT_VERSION || (r.kind !== 'CSV_ARCHIVE' && r.kind !== 'DB_BACKUP')) return null;
  if (typeof r.targetId !== 'string' || typeof r.runId !== 'string' || !RUN_OUTCOMES.includes(r.outcome)) return null;
  if (typeof r.verifiedAt !== 'string' || Number.isNaN(Date.parse(r.verifiedAt)) || typeof r.startedAt !== 'string') return null;
  if (!Array.isArray(r.checks) || !Array.isArray(r.failures)) return null;
  for (const c of r.checks) if (!c || typeof c.code !== 'string' || !['PASSED', 'FAILED', 'SKIPPED'].includes(c.status) || typeof c.message !== 'string') return null;
  for (const f of r.failures) if (!f || typeof f.code !== 'string' || typeof f.message !== 'string') return null;
  const b = r.binding;
  if (b !== null && b !== undefined) {
    if (typeof b !== 'object' || !Number.isSafeInteger(b.fileBytes) || !Number.isFinite(b.fileMtimeMs)) return null;
    if (b.checksumSha256 !== null && !isSha256Hex(b.checksumSha256)) return null;
  }
  return {
    contractVersion: r.contractVersion, phase: VERIFICATION_PHASE, kind: r.kind, targetId: r.targetId, runId: r.runId, outcome: r.outcome, startedAt: r.startedAt, verifiedAt: r.verifiedAt,
    durationMs: Number.isFinite(r.durationMs) ? r.durationMs : 0, failureCode: isFailureCode(r.failureCode) ? r.failureCode : null,
    failureMessage: typeof r.failureMessage === 'string' ? r.failureMessage.slice(0, 600) : null,
    failures: r.failures.slice(0, 50).map((f: any) => ({ code: isFailureCode(f.code) ? f.code : 'VERIFICATION_ERROR', message: String(f.message).slice(0, 600) })),
    checks: r.checks.slice(0, 200).map((c: any) => ({ code: c.code.slice(0, 80), status: c.status, message: c.message.slice(0, 600) })),
    details: r.details && typeof r.details === 'object' && !Array.isArray(r.details) ? r.details : {},
    binding: b ? { checksumSha256: b.checksumSha256 ?? null, checksumBytes: Number.isSafeInteger(b.checksumBytes) ? b.checksumBytes : null, fileBytes: b.fileBytes, fileMtimeMs: b.fileMtimeMs, fileCtimeMs: Number.isFinite(b.fileCtimeMs) ? Math.trunc(b.fileCtimeMs) : null } : null,
    limitations: Array.isArray(r.limitations) ? r.limitations.filter((x: unknown) => typeof x === 'string').slice(0, 10) : [],
  };
}
