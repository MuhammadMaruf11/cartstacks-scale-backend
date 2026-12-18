/**
 * PHASE 09B — pure helpers for the PostgreSQL database backup engine (no I/O, no Nest, no Prisma).
 *
 * Everything that decides what is executed, what is stored and what may be shown lives here so it can be tested
 * without a database:
 *   - strict backup ids (the only thing a request may name; a path is always derived from the id),
 *   - environment configuration with bounds,
 *   - pg_dump argument construction (an argv ARRAY, never a shell string; the password only ever goes into the
 *     child's environment, never into argv),
 *   - redaction of anything that could carry a credential,
 *   - translation of pg_dump failures into safe, actionable messages.
 *
 * This module is intentionally independent of the legacy `backups` module (daily/weekly scheduler): it only reuses its
 * pure connection parser.
 */
import { randomBytes } from 'node:crypto';
import { parseConnection } from '../backups/backup.util';
import { isChecksummed, normalizeIntegrity, notAvailable } from '../../common/integrity/archive-integrity';
import type { IntegrityMeta } from '../../common/integrity/archive-integrity';

// ------------------------------------------------------------------------------------------------ constants
export const BACKUP_FORMAT = 'pg_dump-custom';
export const BACKUP_TYPE = 'FULL_DATABASE';
export const BACKUP_TOOL = 'pg_dump';
export const MANIFEST_VERSION = 1;
export const DUMP_FILE_NAME = 'database.dump';
export const MANIFEST_FILE_NAME = 'manifest.json';

/** DBB-YYYYMMDD-XXXXXX. The ONLY identifier a request can use; year/month for the folder come from it. */
export const BACKUP_ID_RE = /^DBB-(\d{4})(\d{2})(\d{2})-([0-9A-F]{6})$/;

export const JOB_STATUSES = ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const isValidBackupId = (id: unknown): id is string => typeof id === 'string' && id.length === 19 && BACKUP_ID_RE.test(id);

export function newBackupId(at: Date, rnd: (n: number) => Buffer = randomBytes): string {
  const d = `${at.getUTCFullYear()}${String(at.getUTCMonth() + 1).padStart(2, '0')}${String(at.getUTCDate()).padStart(2, '0')}`;
  return `DBB-${d}-${rnd(3).toString('hex').toUpperCase()}`;
}

/** The Content-Disposition file name: derived from the id only (never from user or database input). */
export const downloadFileName = (id: string): string => {
  if (!isValidBackupId(id)) throw new Error('invalid backup id');
  return `${id}.dump`;
};

// ------------------------------------------------------------------------------------------------ configuration
export interface DbBackupConfig {
  /** Executable name or absolute path; validated (no whitespace/shell characters). */
  pgDumpPath: string;
  timeoutMs: number;
  minFreeBytes: number;
  /** Heartbeat/lease: a QUEUED/RUNNING job whose heartbeat is older than this is an orphan of a crashed process. */
  staleAfterMs: number;
  /** Compression level of the custom format (0-9). */
  compressLevel: number;
  lockWaitTimeoutMs: number;
}

export const DEFAULT_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const MIN_TIMEOUT_MS = 60 * 1000;
export const MAX_TIMEOUT_MS = 12 * 60 * 60 * 1000;
export const DEFAULT_MIN_FREE_BYTES = 512 * 1024 * 1024;
export const HEARTBEAT_MS = 10_000;
export const DEFAULT_STALE_AFTER_MS = 2 * 60 * 1000;

const SAFE_TOOL_PATH = /^[A-Za-z0-9_./+-]{1,200}$/;

export function pgDumpPathProblem(p: string): string | null {
  if (!SAFE_TOOL_PATH.test(p)) return 'DB_BACKUP_PG_DUMP_PATH may only contain letters, digits and _ . / + - (no spaces or shell characters).';
  if (p.includes('..')) return 'DB_BACKUP_PG_DUMP_PATH must not contain "..".';
  return null;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): DbBackupConfig {
  const num = (v: string | undefined, d: number, lo: number, hi: number) => {
    const x = Number(v);
    return v !== undefined && v !== '' && Number.isFinite(x) && x >= lo ? Math.min(Math.floor(x), hi) : d;
  };
  const rawPath = (env.DB_BACKUP_PG_DUMP_PATH ?? '').trim() || 'pg_dump';
  const problem = pgDumpPathProblem(rawPath);
  return {
    pgDumpPath: problem ? 'pg_dump' : rawPath,
    timeoutMs: num(env.DB_BACKUP_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, MIN_TIMEOUT_MS, MAX_TIMEOUT_MS),
    minFreeBytes: num(env.DB_BACKUP_MIN_FREE_MB, DEFAULT_MIN_FREE_BYTES / 1048576, 0, 10_000_000) * 1048576,
    staleAfterMs: DEFAULT_STALE_AFTER_MS,
    compressLevel: num(env.DB_BACKUP_COMPRESSION, 6, 0, 9),
    lockWaitTimeoutMs: 60_000,
  };
}

/** Storage root: DB_BACKUP_DIR, else <BACKUP_DIR>/db-backup (same BACKUP_DIR convention as Phase 07 and 09A). */
export function resolveRoot(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.DB_BACKUP_DIR?.trim();
  if (explicit) return explicit;
  const base = env.BACKUP_DIR?.trim() || '/var/backups/bikubuy';
  return `${base.replace(/\/+$/, '')}/db-backup`;
}

/** DB_BACKUP_DATABASE_URL (e.g. a direct, non-pooled URL) > BACKUP_DATABASE_URL > DATABASE_URL. */
export function sourceUrlFromEnv(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.DB_BACKUP_DATABASE_URL?.trim() || env.BACKUP_DATABASE_URL?.trim() || env.DATABASE_URL?.trim() || null;
}

// ------------------------------------------------------------------------------------------------ connection / argv
export interface PgDumpInvocation {
  /** argv for the child process (NO shell). Never contains a password or a connection string. */
  args: string[];
  /** The child's complete environment. The password lives only here. */
  env: Record<string, string>;
  /** Strings that must never appear in anything we store or log. */
  secrets: string[];
  /** Safe-to-store description of the target. */
  database: string;
}

const SAFE_DB_NAME = /^[A-Za-z0-9_.$-]{1,63}$/;
const BASE_ENV_KEYS = ['PATH', 'LANG', 'LC_ALL', 'TZ', 'HOME', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

/**
 * Builds the pg_dump invocation. Connection details go through libpq environment variables (PGHOST, PGPORT, PGUSER,
 * PGPASSWORD, PGDATABASE, PGSSLMODE) rather than argv, so `ps` shows no credentials and no value is ever interpolated
 * into a command line. The output path is supplied by the caller from the storage layer (never from a request).
 *
 * Deliberately NOT passed: --no-owner / --no-acl (ownership and GRANT information is preserved in the archive; a later
 * restore phase decides whether to apply it), --clean / --create (a backup file must not contain destructive statements
 * by default), --schema / --table (full database).
 */
export function buildPgDumpInvocation(sourceUrl: string, outFile: string, cfg: Pick<DbBackupConfig, 'compressLevel' | 'lockWaitTimeoutMs'>, parentEnv: NodeJS.ProcessEnv = process.env): PgDumpInvocation {
  let conn: ReturnType<typeof parseConnection>;
  try { conn = parseConnection(sourceUrl); } catch { throw new DbBackupError('CONFIG', 'The database connection string is not valid.'); }
  if (!conn.database || !SAFE_DB_NAME.test(conn.database)) throw new DbBackupError('CONFIG', 'The database name in the connection string is missing or has unsupported characters.');
  if (!conn.host) throw new DbBackupError('CONFIG', 'The database host is missing from the connection string.');
  if (typeof outFile !== 'string' || (!outFile.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(outFile)) || /[\0\n\r]/.test(outFile)) throw new DbBackupError('CONFIG', 'The backup output path is invalid.');

  const env: Record<string, string> = {};
  for (const k of BASE_ENV_KEYS) { const v = parentEnv[k]; if (typeof v === 'string' && v.length) env[k] = v; }
  Object.assign(env, conn.env);
  // pg_dump must never wait for a password prompt, and its messages should be stable for classification.
  env.PGCONNECT_TIMEOUT = String(Math.min(Math.max(Number(conn.env.PGCONNECT_TIMEOUT) || 30, 5), 120));
  env.LC_MESSAGES = 'C';
  env.PGAPPNAME = 'bikubuy-db-backup';

  const args = [
    '--format=custom',
    `--compress=${Math.min(9, Math.max(0, Math.floor(cfg.compressLevel)))}`,
    '--no-password',
    `--lock-wait-timeout=${Math.max(1000, Math.floor(cfg.lockWaitTimeoutMs))}`,
    '--verbose',
    `--file=${outFile}`,
  ];
  // everything that must never reach a stored message: the password (decoded and as written), and the host / user that pg_dump echoes in errors
  const secrets = [...new Set([conn.password, rawPassword(sourceUrl), conn.host, conn.user].filter((s) => s && s.length >= 3))];
  return { args, env, secrets, database: conn.database };
}

function rawPassword(url: string): string {
  try { return new URL(url).password; } catch { return ''; }
}

/** Database NAME only (never host/user/password). */
export function safeDatabaseName(url: string | null): string | null {
  if (!url) return null;
  try {
    const name = decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
    return SAFE_DB_NAME.test(name) ? name : null;
  } catch { return null; }
}

/** Host kind for diagnostics without revealing the host: used for the "localhost inside a container" hint only. */
export function hostLooksLikeLocalhost(url: string | null): boolean {
  try { return /^(localhost|127\.0\.0\.1|::1|\[::1\])$/i.test(new URL(url ?? '').hostname); } catch { return false; }
}

// ------------------------------------------------------------------------------------------------ redaction / errors
export type DbBackupErrorCode =
  | 'CONFIG' | 'TOOL_MISSING' | 'VERSION_MISMATCH' | 'AUTH' | 'CONNECT' | 'SSL' | 'DB_MISSING' | 'PERMISSION'
  | 'CHECKSUM_FAILED' | 'TIMEOUT' | 'DISK_FULL' | 'STORAGE' | 'LOCK_TIMEOUT' | 'EMPTY_OUTPUT' | 'INTERRUPTED' | 'CANCELLED' | 'DUMP_FAILED' | 'INTERNAL';

export class DbBackupError extends Error {
  readonly code: DbBackupErrorCode;
  constructor(code: DbBackupErrorCode, message: string) { super(message); this.code = code; this.name = 'DbBackupError'; }
}

/** Removes secrets from text that might be stored or logged. Connection URLs, passwords and explicit secrets. */
export function redactText(text: string, secrets: string[] = []): string {
  let out = String(text ?? '');
  out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]*/gi, (m) => (/^(https?|file):\/\//i.test(m) ? m : '[redacted-url]'));
  out = out.replace(/(password|passwd|pwd|PGPASSWORD|secret|token)\s*[=:]\s*\S+/gi, '$1=[redacted]');
  for (const s of secrets) if (s && s.length >= 3) out = out.split(s).join('[redacted]');
  return out;
}

/** Redacts, strips control characters, keeps the tail (where pg_dump puts the actual error) and caps the length. */
export function safeDiagnostic(raw: string, secrets: string[] = [], max = 600): string {
  const clean = redactText(raw, secrets).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // keep error-ish lines when present, otherwise the last few lines (verbose progress lines are noise)
  const errorish = lines.filter((l) => /error|fatal|could not|failed|permission|denied|aborting|no such|not found|timeout|refused/i.test(l));
  const picked = (errorish.length ? errorish : lines).slice(-6).join(' | ');
  return picked.length > max ? `…${picked.slice(-max)}` : picked;
}

export interface Classified { code: DbBackupErrorCode; message: string }

/** Turns pg_dump / spawn failures into an actionable, credential-free message. Never echoes raw output. */
export function classifyFailure(raw: string, spawnCode?: string | null): Classified {
  const r = raw || '';
  if (spawnCode === 'ENOENT' || /ENOENT|could not start|spawn .* ENOENT/i.test(r))
    return { code: 'TOOL_MISSING', message: 'The PostgreSQL client tool pg_dump was not found on the server. Run the backend from the production image (it contains pg_dump) or install the PostgreSQL client tools, then retry.' };
  if (/server version mismatch|aborting because of server version|requested server version/i.test(r))
    return { code: 'VERSION_MISMATCH', message: 'pg_dump is older than the database server, which PostgreSQL does not allow. Rebuild the backend image with a PostgreSQL client of the same or a newer major version (docker build --build-arg PG_CLIENT_VERSION=<server major>), then retry.' };
  if (/password authentication failed|no password supplied|fe_sendauth|authentication failed|role ".*" does not exist/i.test(r))
    return { code: 'AUTH', message: 'The database rejected the backup login. Check the database user and password configured for backups (DB_BACKUP_DATABASE_URL / DATABASE_URL), then retry.' };
  if (/SSL|sslmode|no pg_hba\.conf entry/i.test(r))
    return { code: 'SSL', message: 'The database connection was refused because of its TLS/SSL or access rules. Check sslmode in the connection string and the server\'s access rules, then retry.' };
  if (/does not exist/i.test(r) && /database/i.test(r))
    return { code: 'DB_MISSING', message: 'The database named in the connection string does not exist.' };
  if (/could not translate host name|Name or service not known|getaddrinfo|ENOTFOUND/i.test(r))
    return { code: 'CONNECT', message: 'The database host name could not be resolved. In Docker Compose use the service name (for example "postgres") and its internal port, not localhost.' };
  if (/Connection refused|timeout expired|timed out|could not connect to server|No route to host|Connection reset/i.test(r))
    return { code: 'CONNECT', message: 'The database could not be reached. Check that PostgreSQL is running and that the host and port are reachable from the backend, then retry.' };
  if (/lock timeout|canceling statement due to lock timeout|could not obtain lock/i.test(r))
    return { code: 'LOCK_TIMEOUT', message: 'PostgreSQL could not obtain the table locks needed for a consistent dump within the time limit (another operation holds a conflicting lock). Retry in a quieter moment.' };
  if (/permission denied/i.test(r))
    return { code: 'PERMISSION', message: 'The backup database role does not have permission to read every object. Use a role that can read all tables, then retry.' };
  if (/No space left on device|ENOSPC|disk quota/i.test(r))
    return { code: 'DISK_FULL', message: 'The backup storage ran out of space. Free space on the backup volume, then retry. No partial file was kept.' };
  return { code: 'DUMP_FAILED', message: 'pg_dump did not complete. Nothing was stored as a backup. Check the server logs and the database availability, then retry.' };
}

// ------------------------------------------------------------------------------------------------ versions
/** "pg_dump (PostgreSQL) 16.4 (Debian ...)" -> { major: 16, text: "16.4" } */
export function parseToolVersion(output: string): { major: number; text: string } | null {
  const m = /\(PostgreSQL\)\s+(\d+)(?:\.(\d+))?(?:\.(\d+))?/i.exec(output || '');
  if (!m) return null;
  return { major: Number(m[1]), text: [m[1], m[2], m[3]].filter((x) => x !== undefined).join('.') };
}

/** server_version_num (160004) or text ("16.4") -> { major, text } */
export function parseServerVersion(v: string | number | null | undefined): { major: number; text: string } | null {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (/^\d{5,6}$/.test(s)) { const n = Number(s); const major = Math.floor(n / 10000); return { major, text: `${major}.${n % 10000}` }; }
  const m = /^(\d+)(?:\.(\d+))?/.exec(s);
  return m ? { major: Number(m[1]), text: m[2] !== undefined ? `${m[1]}.${m[2]}` : m[1] } : null;
}

/** pg_dump can dump older servers but refuses newer ones. */
export function versionCompatibility(clientMajor: number | null, serverMajor: number | null): { compatible: boolean | null; message: string | null } {
  if (clientMajor === null) return { compatible: false, message: 'The pg_dump version could not be determined.' };
  if (serverMajor === null) return { compatible: null, message: 'The database server version could not be read; pg_dump will refuse to run if the server is newer than the client.' };
  if (clientMajor < serverMajor) return { compatible: false, message: `pg_dump is version ${clientMajor} but the database server is version ${serverMajor}. Rebuild the backend image with --build-arg PG_CLIENT_VERSION=${serverMajor} (or newer).` };
  return { compatible: true, message: null };
}

// ------------------------------------------------------------------------------------------------ records
export interface BackupWarning { code: string; message: string }

/** What a job record / manifest holds. No connection string, host, user, password or file-system path. */
export interface JobRecord {
  id: string;
  scheduleType: 'DAILY' | 'WEEKLY' | 'MANUAL';
  status: JobStatus;
  backupType: typeof BACKUP_TYPE;
  format: typeof BACKUP_FORMAT;
  tool: typeof BACKUP_TOOL;
  /** Database NAME only. */
  database: string | null;
  environment: string | null;
  requestedBy: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  failedAt: string | null;
  heartbeatAt: string;
  /** Final dump size; null until the file is committed. */
  sizeBytes: number | null;
  toolVersion: string | null;
  serverVersion: string | null;
  /** Logical size of the database at the start of the run (pg_database_size); an upper bound for a dump. */
  databaseSizeBytes: number | null;
  /** true only for a COMPLETED job whose file was committed. */
  complete: boolean;
  warnings: BackupWarning[];
  failureCode: DbBackupErrorCode | null;
  failureMessage: string | null;
  /** Redacted, length-capped excerpt of pg_dump's error output. */
  diagnostic: string | null;
  /** Honest statement of what has NOT been done in this phase. */
  /** 09CA integrity contract (src/common/integrity): checksum GENERATED only for a COMPLETED backup; verification is always NOT_VERIFIED in this phase */
  integrity: IntegrityMeta;
  manifestVersion: number;
  /** Password-free R2 evidence. Present only after upload, remote HEAD checks, download and decrypt verification. */
  remoteBackup?: { status: 'VERIFIED'; objectKey: string; manifestKey: string; encryptedSha256: string; encryptedBytes: number; keyVersion: string; verifiedAt: string } | null;
  retention?: { localDeletedAt: string | null; remoteDeletedAt: string | null } | null;
}

export const INTEGRITY_PENDING = 'No checksum yet: the backup has not finished.';

export function newJobRecord(i: { id: string; now: Date; database: string | null; environment: string | null; requestedBy: string | null; scheduleType?: 'DAILY' | 'WEEKLY' | 'MANUAL' }): JobRecord {
  const iso = i.now.toISOString();
  return {
    id: i.id, scheduleType: i.scheduleType ?? 'MANUAL', status: 'QUEUED', backupType: BACKUP_TYPE, format: BACKUP_FORMAT, tool: BACKUP_TOOL, database: i.database, environment: i.environment,
    requestedBy: i.requestedBy, createdAt: iso, startedAt: null, completedAt: null, failedAt: null, heartbeatAt: iso, sizeBytes: null,
    toolVersion: null, serverVersion: null, databaseSizeBytes: null, complete: false, warnings: [], failureCode: null, failureMessage: null,
    diagnostic: null, integrity: notAvailable(INTEGRITY_PENDING), manifestVersion: MANIFEST_VERSION, remoteBackup: null, retention: null,
  };
}

/** The only transitions the lifecycle allows. COMPLETED and FAILED are terminal. */
export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return (from === 'QUEUED' && (to === 'RUNNING' || to === 'FAILED')) || (from === 'RUNNING' && (to === 'COMPLETED' || to === 'FAILED'));
}

/** Allow-list projection of a record for the API: nothing outside these keys can ever leave the server. */
export function publicView(r: JobRecord, live?: { bytesWritten?: number | null }) {
  return {
    id: r.id, scheduleType: r.scheduleType ?? 'MANUAL', status: r.status, backupType: r.backupType, format: r.format, tool: r.tool, database: r.database, environment: r.environment,
    requestedBy: r.requestedBy, createdAt: r.createdAt, startedAt: r.startedAt, completedAt: r.completedAt, failedAt: r.failedAt,
    sizeBytes: r.sizeBytes, toolVersion: r.toolVersion, serverVersion: r.serverVersion, databaseSizeBytes: r.databaseSizeBytes,
    complete: r.status === 'COMPLETED' && r.complete === true, warnings: r.warnings, failureCode: r.failureCode, failureMessage: r.failureMessage,
    diagnostic: r.diagnostic, integrity: normalizeIntegrity(r.integrity), remoteBackup: r.remoteBackup ?? null, retention: r.retention ?? null,
    // Honest progress: bytes written so far while running. Never a percentage: pg_dump cannot report one.
    progress: r.status === 'RUNNING' ? { kind: 'bytes-written' as const, bytesWritten: live?.bytesWritten ?? null } : null,
    downloadable: r.status === 'COMPLETED' && r.complete === true && !r.retention?.localDeletedAt && isChecksummed(normalizeIntegrity(r.integrity)),
  };
}

/** Oldest completed local/remote artifacts eligible for per-kind retention; job history is never selected for deletion. */
export function retentionCandidates(records: JobRecord[], keep: Record<'DAILY' | 'WEEKLY' | 'MANUAL', number>): JobRecord[] {
  const candidates: JobRecord[] = [];
  for (const kind of ['DAILY', 'WEEKLY', 'MANUAL'] as const) {
    const completed = records
      .filter((r) => r.status === 'COMPLETED' && r.complete && r.scheduleType === kind && !r.retention?.localDeletedAt)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    candidates.push(...completed.slice(Math.max(1, keep[kind])));
  }
  return candidates;
}

export function isStale(rec: Pick<JobRecord, 'status' | 'heartbeatAt'>, now: Date, staleAfterMs: number): boolean {
  if (rec.status !== 'QUEUED' && rec.status !== 'RUNNING') return false;
  const t = Date.parse(rec.heartbeatAt);
  return !Number.isFinite(t) || now.getTime() - t > staleAfterMs;
}
