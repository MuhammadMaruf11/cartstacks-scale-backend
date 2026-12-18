/**
 * PHASE 09DA — disposable restore environment: configuration and target validation (pure: no I/O, no Nest, no Prisma).
 *
 * The restore harness may only ever talk to a PostgreSQL server that the operator has explicitly declared disposable. This file
 * decides that, and it decides it by REFUSING: every check below fails closed with a stable code, and no code path builds a
 * connection from anything but the dedicated RESTORE_TEST_* variables.
 *
 *   - There is NO fallback: DATABASE_URL, BACKUP_DATABASE_URL, DB_BACKUP_DATABASE_URL, PRODUCTION_DATABASE_URL,
 *     REHEARSAL_DATABASE_URL, DIRECT_URL, SHADOW_DATABASE_URL and PGHOST/PGPORT are read ONLY to be compared against (so a
 *     restore server that is also the application's server is refused). They are never used to connect.
 *   - Marker + allowlist + deny rules must ALL pass (see `loadRestoreEnvConfig`).
 *   - Error messages carry a code and fixed text; never a URL, host, user, password or path.
 */

// ------------------------------------------------------------------------------------------------ constants
/** The exact value RESTORE_TEST_MARKER must have. A different string (or different case) is refused. */
export const DISPOSABLE_MARKER_VALUE = 'bikubuy-disposable-restore-env-v1';
/** A database that must EXIST on the restore server (created by docker/restore-test/10-disposable-marker.sql). Server-side proof. */
export const SERVER_MARKER_DATABASE = 'bikubuy_disposable_marker';
export const SERVER_MARKER_COMMENT = 'bikubuy-disposable-restore-server-v1';
/** Every database the harness creates: prefix + 12 lowercase hex. Nothing else may ever be created or dropped by it. */
export const HARNESS_DB_PREFIX = 'bikubuy_restore_';
export const HARNESS_DB_RE = /^bikubuy_restore_[0-9a-f]{12}$/;
/** The maintenance database used for CREATE/DROP DATABASE on the disposable server. */
export const ADMIN_DB_RE = /^(postgres|restore_admin)$/;
export const OWNERSHIP_COMMENT_PREFIX = 'bikubuy-restore-harness:';

export const ENV_NAMES = {
  marker: 'RESTORE_TEST_MARKER',
  adminUrl: 'RESTORE_TEST_ADMIN_URL',
  allowedTargets: 'RESTORE_TEST_ALLOWED_TARGETS',
  timeoutMs: 'RESTORE_TEST_TIMEOUT_MS',
  psqlPath: 'RESTORE_TEST_PSQL_PATH',
  pgRestorePath: 'RESTORE_TEST_PG_RESTORE_PATH',
  neonApprovedHost: 'RESTORE_TEST_NEON_APPROVED_HOST',
} as const;

/** Variables that describe the APPLICATION's own database. Compared against, never used to connect. */
export const APP_DATABASE_ENV_NAMES = [
  'DATABASE_URL', 'DIRECT_URL', 'SHADOW_DATABASE_URL', 'BACKUP_DATABASE_URL', 'DB_BACKUP_DATABASE_URL', 'PRODUCTION_DATABASE_URL', 'REHEARSAL_DATABASE_URL',
] as const;

export const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
export const MIN_TIMEOUT_MS = 10 * 1000;
export const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000;
export const MAX_ALLOWED_TARGETS = 10;

// ------------------------------------------------------------------------------------------------ errors
export type RestoreEnvErrorCode =
  | 'MARKER_MISSING' | 'MARKER_INVALID'
  | 'ADMIN_URL_MISSING' | 'ADMIN_URL_INVALID' | 'ADMIN_DATABASE_INVALID'
  | 'ALLOWLIST_MISSING' | 'ALLOWLIST_INVALID' | 'TARGET_NOT_ALLOWLISTED'
  | 'TARGET_DENIED_WORKING' | 'TARGET_DENIED_PRODUCTION' | 'TARGET_SAME_SERVER_AS_APP'
  | 'CONFIG_INVALID' | 'TOOL_PATH_INVALID' | 'TOOL_MISSING' | 'TOOL_UNUSABLE' | 'VERSION_INCOMPATIBLE'
  | 'SERVER_MARKER_MISSING' | 'SERVER_HOSTS_WORKING_DB' | 'SERVER_UNREACHABLE'
  | 'DATABASE_NAME_INVALID' | 'CLEANUP_REFUSED' | 'LIMIT_REACHED' | 'SQL_FAILED'
  | 'ROLE_METADATA_INVALID' | 'ROLE_COLLISION' | 'ROLE_SYSTEM_MISSING' | 'ROLE_MEMBERSHIP_CONFLICT'
  | 'ROLE_MEMBERSHIP_UNSUPPORTED' | 'ROLE_GRANTOR_UNSUPPORTED' | 'ROLE_PROVISION_CLEANUP_FAILED' | 'ROLE_PROVISION_FAILED';

export class RestoreEnvError extends Error {
  readonly code: RestoreEnvErrorCode;
  constructor(code: RestoreEnvErrorCode, message: string) { super(message); this.code = code; this.name = 'RestoreEnvError'; }
}

// ------------------------------------------------------------------------------------------------ redaction
/** Removes anything that could carry a credential from text that might be stored or logged. */
export function redact(text: unknown, secrets: string[] = []): string {
  let out = String(text ?? '');
  out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]*/gi, '[redacted-url]');
  out = out.replace(/(password|passwd|pwd|PGPASSWORD|secret|token)\s*[=:]\s*\S+/gi, '$1=[redacted]');
  for (const s of secrets) if (s && s.length >= 3) out = out.split(s).join('[redacted]');
  return out.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ');
}

// ------------------------------------------------------------------------------------------------ deny rules
/** Exact database names that are (or look like) a working or production database. */
const WORKING_DB_NAMES = new Set(['ecommerce', 'bikubuy', 'bikubuy_app', 'neondb', 'defaultdb', 'railway', 'production', 'prod', 'live']);
const PRODUCTION_LIKE_NAME_RE = /(^|[^a-z0-9])(prod|production|live|staging|stage|primary|master|replica)([^a-z0-9]|$)/i;

/** Managed / hosted PostgreSQL and "prod"-looking hosts. Refused EVEN IF they are in the allowlist. */
const PRODUCTION_HOST_RES: RegExp[] = [
  /\.neon\.tech$/i, /\.rds\.amazonaws\.com(\.cn)?$/i, /\.amazonaws\.com$/i, /\.supabase\.(co|com)$/i, /\.render\.com$/i, /\.railway\.app$/i, /\.rlwy\.net$/i,
  /\.azure\.com$/i, /\.database\.azure\.com$/i, /\.googleapis\.com$/i, /\.aivencloud\.com$/i, /\.ondigitalocean\.com$/i, /\.herokuapp\.com$/i, /\.cockroachlabs\.cloud$/i,
  /(^|[.-])(prod|production|live|staging|primary)([.-]|$)/i,
];
/** Host names of the WORKING compose stack (docker-compose.yml service/container names). */
const WORKING_HOSTS = new Set(['postgres', 'ecommerce_postgres', 'ecommerce-postgres']);
/** Ports where a working database conventionally lives on the local machine (5432 = default, 5433 = docker-compose.yml mapping). */
const WORKING_LOOPBACK_PORTS = new Set(['5432', '5433']);

export const isWorkingDatabaseName = (n: string): boolean => WORKING_DB_NAMES.has(n.toLowerCase()) || /^ecommerce/i.test(n);
export const isProductionLikeDatabaseName = (n: string): boolean => PRODUCTION_LIKE_NAME_RE.test(n);

// ------------------------------------------------------------------------------------------------ host handling
const HOST_CHARS_RE = /^[a-z0-9]([a-z0-9._-]{0,251}[a-z0-9])?$/;

/** Lower-cases, strips IPv6 brackets and a trailing dot. Returns null for anything unusual (we refuse rather than guess). */
export function normalizeHost(raw: string): string | null {
  let h = String(raw ?? '').trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (!h) return null;
  if (h.includes(':')) return /^[0-9a-f:]+$/.test(h) && h.length <= 45 ? h : null; // IPv6 literal
  if (!HOST_CHARS_RE.test(h)) return null;
  // purely numeric hosts must be a strict dotted quad (refuses 0x7f.1, 2130706433, 127.1 and other aliases)
  if (/^[0-9.]+$/.test(h)) {
    const parts = h.split('.');
    if (parts.length !== 4 || !parts.every((p) => /^(0|[1-9][0-9]{0,2})$/.test(p) && Number(p) <= 255)) return null;
  } else if (/^0x/i.test(h)) return null;
  return h;
}

export function isLoopbackHost(h: string): boolean {
  return h === 'localhost' || h === '::1' || h === '0:0:0:0:0:0:0:1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h) || h === '0.0.0.0' || h === '::' || h === 'host.docker.internal';
}
/** Loopback aliases collapse to one key so `localhost:55432` and `127.0.0.1:55432` are the same target. */
export const hostKey = (h: string): string => (isLoopbackHost(h) ? 'loopback' : h);
export const targetKey = (host: string, port: string): string => `${hostKey(host)}:${port}`;

function workingTargetReason(host: string, port: string): boolean {
  if (WORKING_HOSTS.has(host)) return true;
  if (isLoopbackHost(host) && WORKING_LOOPBACK_PORTS.has(port)) return true;
  return false;
}
const productionHostReason = (host: string, approvedNeonHost?: string): boolean => {
  const h = host.toLowerCase();
  if (h.endsWith('.neon.tech') && approvedNeonHost?.trim().toLowerCase() === h) return false;
  return PRODUCTION_HOST_RES.some((re) => re.test(h));
};

// ------------------------------------------------------------------------------------------------ URL parsing
export interface AdminTarget {
  host: string;
  port: string;
  user: string;
  database: string;
  sslmode: string | null;
  connectTimeout: number;
  /** non-enumerable: never appears in JSON.stringify, spread, console.log or util.inspect */
  readonly password: string;
}

const ALLOWED_QUERY_KEYS = new Set(['sslmode', 'connect_timeout']);
const SSL_MODES = new Set(['disable', 'allow', 'prefer', 'require', 'verify-ca', 'verify-full']);

export function parseAdminUrl(raw: string): AdminTarget {
  const bad = (code: RestoreEnvErrorCode, msg: string) => new RestoreEnvError(code, msg);
  if (typeof raw !== 'string' || /[\u0000-\u001F\u007F\s]/.test(raw.trim()) || raw.length > 2048) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} is not a valid single-line connection URL.`);
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} is not a valid connection URL.`); }
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} must use the postgres:// or postgresql:// scheme.`);
  if (u.hash) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} must not contain a fragment.`);
  if (!u.hostname || u.hostname.includes(',')) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} needs exactly one explicit host (no empty host, no host lists, no unix socket default).`);
  const host = normalizeHost(u.hostname);
  if (!host) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} has a host that is not a plain DNS name or a standard IP address.`);
  const port = u.port || '5432';
  if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} has an invalid port.`);
  for (const k of u.searchParams.keys()) {
    // libpq lets a query parameter override host/dbname/service: only two harmless keys are accepted
    if (!ALLOWED_QUERY_KEYS.has(k)) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} contains a query parameter that is not allowed (only sslmode and connect_timeout).`);
  }
  const sslRaw = u.searchParams.get('sslmode');
  if (sslRaw !== null && !SSL_MODES.has(sslRaw)) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} has an invalid sslmode.`);
  const ctRaw = u.searchParams.get('connect_timeout');
  let connectTimeout = 15;
  if (ctRaw !== null) {
    if (!/^[0-9]{1,3}$/.test(ctRaw) || Number(ctRaw) < 1 || Number(ctRaw) > 60) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} has an invalid connect_timeout (1-60).`);
    connectTimeout = Number(ctRaw);
  }
  let user: string; let password: string; let database: string;
  try { user = decodeURIComponent(u.username); password = decodeURIComponent(u.password); database = decodeURIComponent(u.pathname.replace(/^\//, '')); } catch { throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} contains an invalid percent-encoding.`); }
  if (!user || /[\u0000-\u001F\u007F]/.test(user + password)) throw bad('ADMIN_URL_INVALID', `${ENV_NAMES.adminUrl} needs a user name.`);
  if (!database || database.includes('/')) throw bad('ADMIN_DATABASE_INVALID', `${ENV_NAMES.adminUrl} must name the maintenance database (postgres or restore_admin).`);
  const t: AdminTarget = { host, port, user, database, sslmode: sslRaw, connectTimeout } as AdminTarget;
  Object.defineProperty(t, 'password', { value: password, enumerable: false, writable: false });
  Object.defineProperty(t, 'toJSON', { value: () => ({ host: '[redacted]', port, user: '[redacted]', database, sslmode: sslRaw }), enumerable: false });
  return t;
}

/** Parses an application URL only to know which server it points at (for the "same server as the app" refusal). Never throws. */
function appServerKey(raw: string | undefined): string | null {
  if (!raw || !raw.trim()) return null;
  try {
    const u = new URL(raw.trim());
    const h = normalizeHost(u.hostname);
    return h ? targetKey(h, u.port || '5432') : null;
  } catch { return null; }
}

// ------------------------------------------------------------------------------------------------ allowlist
export function parseAllowedTargets(raw: string | undefined, approvedNeonHost?: string): string[] {
  if (raw === undefined || !raw.trim()) throw new RestoreEnvError('ALLOWLIST_MISSING', `${ENV_NAMES.allowedTargets} is required: list the exact host:port of the disposable server (no default, no wildcard).`);
  const entries = raw.split(',').map((s) => s.trim());
  if (entries.length > MAX_ALLOWED_TARGETS || entries.some((e) => !e)) throw new RestoreEnvError('ALLOWLIST_INVALID', `${ENV_NAMES.allowedTargets} must be 1-${MAX_ALLOWED_TARGETS} comma-separated host:port entries with no empty items.`);
  const out: string[] = [];
  for (const e of entries) {
    const m = /^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9._-]+):([0-9]{1,5})$/.exec(e);
    const host = m ? normalizeHost(m[1]) : null;
    if (!m || !host || Number(m[2]) < 1 || Number(m[2]) > 65535) throw new RestoreEnvError('ALLOWLIST_INVALID', `${ENV_NAMES.allowedTargets} entries must look like host:port (no wildcards, no scheme, no database name).`);
    if (host === '0.0.0.0' || host === '::') throw new RestoreEnvError('ALLOWLIST_INVALID', `${ENV_NAMES.allowedTargets} must not contain a wildcard address.`);
    if (workingTargetReason(host, m[2]) || productionHostReason(host, approvedNeonHost)) throw new RestoreEnvError('ALLOWLIST_INVALID', `${ENV_NAMES.allowedTargets} contains a working or production-like target; only the exact owner-approved Neon recovery host can be allowlisted.`);
    out.push(targetKey(host, m[2]));
  }
  return [...new Set(out)];
}

// ------------------------------------------------------------------------------------------------ tool paths
const SAFE_TOOL_PATH = /^[A-Za-z0-9_./+-]{1,200}$/;
export function toolPathProblem(p: string): string | null {
  if (!SAFE_TOOL_PATH.test(p)) return 'may only contain letters, digits and _ . / + - (no spaces or shell characters)';
  if (p.includes('..')) return 'must not contain ".."';
  if (p.includes('/') && !p.startsWith('/')) return 'must be a bare command name or an absolute path';
  if (p.endsWith('/')) return 'must name a file';
  return null;
}

// ------------------------------------------------------------------------------------------------ the validated config
export interface RestoreEnvConfig {
  marker: typeof DISPOSABLE_MARKER_VALUE;
  admin: AdminTarget;
  /** Exact explicitly owner-approved Neon host; permits Neon’s stock `neondb` name on that isolated host only. */
  neonApprovedHost?: string | null;
  /** normalised `host:port` keys (loopback aliases collapsed) */
  allowedTargets: string[];
  timeoutMs: number;
  psqlPath: string;
  pgRestorePath: string;
  /** strings that must never reach a stored or logged message */
  secrets: string[];
}

/**
 * Validates the environment for a disposable restore run. Order: marker -> admin URL (present, well-formed) -> working-target deny ->
 * production-like deny -> database name -> allowlist -> "same server as the application" refusal -> numeric/tool settings.
 * Throws RestoreEnvError on the FIRST failure; returns a config only when every rule passed.
 */
export function loadRestoreEnvConfig(env: NodeJS.ProcessEnv = process.env): RestoreEnvConfig {
  // 1. explicit disposable-environment marker
  const marker = env[ENV_NAMES.marker];
  if (marker === undefined || marker === '') throw new RestoreEnvError('MARKER_MISSING', `${ENV_NAMES.marker} is not set. A restore test only runs when the environment is explicitly marked disposable.`);
  if (marker !== DISPOSABLE_MARKER_VALUE) throw new RestoreEnvError('MARKER_INVALID', `${ENV_NAMES.marker} does not have the required value for this version of the harness.`);

  // 2. dedicated URL, never DATABASE_URL
  const rawUrl = env[ENV_NAMES.adminUrl];
  if (rawUrl === undefined || !rawUrl.trim()) throw new RestoreEnvError('ADMIN_URL_MISSING', `${ENV_NAMES.adminUrl} is not set. The harness never falls back to DATABASE_URL or any application database variable.`);
  const admin = parseAdminUrl(rawUrl);
  const approvedNeonHost = normalizeHost(env[ENV_NAMES.neonApprovedHost] ?? '');
  if (approvedNeonHost && !approvedNeonHost.endsWith('.neon.tech')) throw new RestoreEnvError('CONFIG_INVALID', `${ENV_NAMES.neonApprovedHost} must be the exact host of the separate Neon recovery project.`);
  if (env.NODE_ENV === 'production' && (!approvedNeonHost || admin.host !== approvedNeonHost)) {
    throw new RestoreEnvError('CONFIG_INVALID', `Production restore rehearsals must connect to the exact separately approved Neon host in ${ENV_NAMES.neonApprovedHost}.`);
  }

  // 3-4. deny rules (hold even when the target is allowlisted)
  const approvedNeon = !!approvedNeonHost && admin.host === approvedNeonHost;
  const approvedNeonDefaultDb = approvedNeon && admin.database.toLowerCase() === 'neondb';
  if (approvedNeon && !['require', 'verify-ca', 'verify-full'].includes(admin.sslmode ?? '')) {
    throw new RestoreEnvError('CONFIG_INVALID', `${ENV_NAMES.adminUrl} must require TLS for the approved Neon recovery target (sslmode=require or stronger).`);
  }
  if (workingTargetReason(admin.host, admin.port) || (isWorkingDatabaseName(admin.database) && !approvedNeonDefaultDb)) throw new RestoreEnvError('TARGET_DENIED_WORKING', 'The restore target is a working database or the working docker-compose server. Refused.');
  if (productionHostReason(admin.host, approvedNeonHost ?? undefined) || isProductionLikeDatabaseName(admin.database)) throw new RestoreEnvError('TARGET_DENIED_PRODUCTION', 'The restore target looks like a production or managed cloud database. Only the exact owner-approved Neon recovery host can be used.');
  if (admin.host.endsWith('.neon.tech') && admin.host !== approvedNeonHost) throw new RestoreEnvError('TARGET_DENIED_PRODUCTION', 'The Neon restore host does not exactly match RESTORE_TEST_NEON_APPROVED_HOST.');
  if (!ADMIN_DB_RE.test(admin.database) && !approvedNeonDefaultDb) throw new RestoreEnvError('ADMIN_DATABASE_INVALID', `${ENV_NAMES.adminUrl} must name the maintenance database "postgres" or "restore_admin" (or Neon’s default database on its exact approved recovery host).`);

  // 5. explicit allowlist
  const allowedTargets = parseAllowedTargets(env[ENV_NAMES.allowedTargets], approvedNeonHost ?? undefined);
  if (!allowedTargets.includes(targetKey(admin.host, admin.port))) throw new RestoreEnvError('TARGET_NOT_ALLOWLISTED', `The restore server is not in ${ENV_NAMES.allowedTargets}. Unknown targets are refused.`);

  // 6. never the application's own server (compare only)
  const mine = targetKey(admin.host, admin.port);
  for (const name of APP_DATABASE_ENV_NAMES) {
    if (appServerKey(env[name]) === mine) throw new RestoreEnvError('TARGET_SAME_SERVER_AS_APP', `The restore server is the same server as the application database (${name}). Use a separate disposable server.`);
  }
  if (env.PGHOST && env.PGHOST.trim()) {
    const h = normalizeHost(env.PGHOST);
    if (h && targetKey(h, env.PGPORT?.trim() || '5432') === mine) throw new RestoreEnvError('TARGET_SAME_SERVER_AS_APP', 'The restore server is the same server as PGHOST/PGPORT. Use a separate disposable server.');
  }

  // 7. bounded numbers and tool paths (invalid = rejected, not silently defaulted)
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  const t = env[ENV_NAMES.timeoutMs];
  if (t !== undefined && t !== '') {
    if (!/^[0-9]{1,9}$/.test(t) || Number(t) < MIN_TIMEOUT_MS || Number(t) > MAX_TIMEOUT_MS) throw new RestoreEnvError('CONFIG_INVALID', `${ENV_NAMES.timeoutMs} must be a whole number of milliseconds between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}.`);
    timeoutMs = Number(t);
  }
  const pathOf = (name: string, fallback: string): string => {
    const v = env[name];
    if (v === undefined || v.trim() === '') return fallback;
    const p = toolPathProblem(v.trim());
    if (p) throw new RestoreEnvError('TOOL_PATH_INVALID', `${name} ${p}.`);
    return v.trim();
  };
  const psqlPath = pathOf(ENV_NAMES.psqlPath, 'psql');
  const pgRestorePath = pathOf(ENV_NAMES.pgRestorePath, 'pg_restore');

  const rawPw = (() => { try { return new URL(rawUrl.trim()).password; } catch { return ''; } })();
  const secrets = [...new Set([admin.password, rawPw, admin.host, admin.user].filter((s) => s && s.length >= 3))];
  const cfg: RestoreEnvConfig = { marker: DISPOSABLE_MARKER_VALUE, admin, neonApprovedHost: approvedNeonHost, allowedTargets, timeoutMs, psqlPath, pgRestorePath, secrets: [] };
  Object.defineProperty(cfg, 'secrets', { value: secrets, enumerable: false });
  return cfg;
}

/** Same as loadRestoreEnvConfig but returns a result object instead of throwing. */
export function tryLoadRestoreEnvConfig(env: NodeJS.ProcessEnv = process.env): { ok: true; config: RestoreEnvConfig } | { ok: false; code: RestoreEnvErrorCode; message: string } {
  try { return { ok: true, config: loadRestoreEnvConfig(env) }; } catch (e: any) {
    if (e instanceof RestoreEnvError) return { ok: false, code: e.code, message: e.message };
    return { ok: false, code: 'CONFIG_INVALID', message: 'The restore environment configuration could not be read.' };
  }
}

/** Safe-to-print description: no host, user or password. */
export function describeConfig(c: RestoreEnvConfig): Record<string, unknown> {
  return {
    marker: 'present', adminDatabase: c.admin.database, port: c.admin.port, allowlistEntries: c.allowedTargets.length, timeoutMs: c.timeoutMs,
    psql: c.psqlPath, pgRestore: c.pgRestorePath, sslmode: c.admin.sslmode,
  };
}

// ------------------------------------------------------------------------------------------------ harness database names
export const isHarnessDatabaseName = (n: unknown): n is string => typeof n === 'string' && n.length === HARNESS_DB_PREFIX.length + 12 && HARNESS_DB_RE.test(n);

/** Per-run target validation: only a database the harness named itself, on the validated server, is acceptable. */
export function assertRestoreTargetDatabase(config: RestoreEnvConfig, database: unknown): string {
  if (!isHarnessDatabaseName(database)) throw new RestoreEnvError('DATABASE_NAME_INVALID', `A restore target database must be named ${HARNESS_DB_PREFIX}<12 hex> and created by the harness. Refused.`);
  if (database === config.admin.database || isWorkingDatabaseName(database) || isProductionLikeDatabaseName(database)) throw new RestoreEnvError('DATABASE_NAME_INVALID', 'Refused: the database name is a working, production-like or maintenance name.');
  return database;
}
