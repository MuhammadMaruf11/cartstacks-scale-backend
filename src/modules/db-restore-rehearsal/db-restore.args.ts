/**
 * PHASE 09DBA — everything that decides WHAT pg_restore is told and what may be shown about it. Pure: no I/O, no Nest, no Prisma, no env reads.
 *
 * The 09B archives are `pg_dump --format=custom` of the whole database WITH ownership and GRANT information (09B passes neither --no-owner nor
 * --no-acl) and without --clean/--create. The decisions below follow from that:
 *
 *   --format=custom        refuse anything that is not a custom archive instead of auto-detecting.
 *   --dbname=<scratch>     the ONLY destination; it must be a database name issued by the 09DA harness. Without -d, pg_restore would print SQL
 *                          instead of restoring, so it is always present. The name cannot be a connection string (harness names have no '=' or ':').
 *   --single-transaction   all or nothing: a failure leaves the scratch database empty, never half-restored. Also excludes --jobs.
 *   --exit-on-error        stop at the first error. (pg_restore's default is to keep going and exit non-zero at the end, which would bury the
 *                          first and most informative error.) Stated explicitly even though --single-transaction implies it.
 *   --no-owner --no-acl    EXPLICIT DECISION: the archive's ALTER OWNER / GRANT / REVOKE statements name roles of the SOURCE server. pg_dump does
 *                          not dump roles and the disposable server has none of them, so applying those statements would fail on the first one.
 *                          Objects are therefore owned by the restore role and carry default privileges. Ownership/ACL fidelity is NOT tested in
 *                          09DBA (it is the subject of 09DBB); nothing is silently ignored — the statements are not executed at all, and the run
 *                          record says so.
 *   --no-tablespaces       the source's tablespaces do not exist on the disposable server; objects go to the default tablespace.
 *   --no-subscriptions     a restored CREATE SUBSCRIPTION would connect back to the SOURCE server. Never wanted in a rehearsal.
 *   --no-password          never prompt (there is no terminal); the password comes from the child environment only.
 *
 * Deliberately NOT used: --clean / --if-exists (would DROP things in an existing database), --create (would create/connect to a database named
 * by the archive), --jobs/-j (parallel restore needs dependency and compatibility guarantees that are not proven), --data-only / --schema-only /
 * --section / -L (a partial restore is not a restore), --role / --use-set-session-authorization, --disable-triggers, --verbose (progress lines
 * are noise; stderr should carry errors only).
 */
import { assertRestoreTargetDatabase, isHarnessDatabaseName, redact } from '../../common/restore-env';
import type { RestoreEnvConfig } from '../../common/restore-env';
import { redactSensitive } from '../../common/integrity/archive-verification';
import type { RestoreOptionsRecord } from './db-restore.types';
import { RestoreRunError } from './db-restore.types';

export const ARCHIVE_PLACEHOLDER = '<archive>';
export const DBNAME_PLACEHOLDER = '<scratch-database>';

/** Fixed, in this order. The scratch database name is the only variable part (besides the archive path, which is always last). */
const FIXED_BEFORE_DBNAME = ['--format=custom'] as const;
const FIXED_AFTER_DBNAME = ['--single-transaction', '--exit-on-error', '--no-owner', '--no-acl', '--no-tablespaces', '--no-subscriptions', '--no-password'] as const;
const PRESERVED_AFTER_DBNAME = ['--single-transaction', '--exit-on-error', '--no-tablespaces', '--no-subscriptions', '--no-password'] as const;

export const PG_RESTORE_OPTION_SET = Object.freeze({
  format: 'custom', singleTransaction: true, exitOnError: true, noOwner: true, noAcl: true, noTablespaces: true, noSubscriptions: true, noPassword: true,
  parallel: false, clean: false, ifExists: false, create: false,
});

/** Flags that must never appear in a restore invocation (asserted by tests and by `assertSafeArgs`). */
export const FORBIDDEN_FLAGS: readonly string[] = [
  '--clean', '-c', '--if-exists', '--create', '-C', '--jobs', '-j', '--data-only', '-a', '--schema-only', '-s', '--section', '--use-list', '-L', '--list', '-l',
  '--file', '-f', '--host', '-h', '--port', '-p', '--username', '-U', '--role', '--use-set-session-authorization', '--disable-triggers', '--superuser', '-S', '--verbose', '-v',
];

export interface PgRestoreInvocation { args: string[]; recorded: RestoreOptionsRecord }

function archivePathProblem(p: unknown): string | null {
  if (typeof p !== 'string' || p.length < 2 || p.length > 4096) return 'missing';
  if (!(p.startsWith('/') || /^[A-Za-z]:[\\/]/.test(p))) return 'not absolute';
  if (/[\0\r\n]/.test(p)) return 'control characters';
  if (!/[\\/]database\.dump$/.test(p)) return 'not a backup archive path';
  return null;
}

/** Builds the argv. Throws RestoreRunError('TARGET_REFUSED') unless `scratch` is a harness-issued scratch database name. */
export function buildPgRestoreArgs(config: RestoreEnvConfig, scratch: unknown, archivePath: unknown, options: { preserveRolesOwnershipAcl?: boolean } = {}): PgRestoreInvocation {
  let name: string;
  try { name = assertRestoreTargetDatabase(config, scratch); } catch { throw new RestoreRunError('TARGET_REFUSED', 'Refused: the restore destination is not a scratch database issued by the restore environment.'); }
  if (!isHarnessDatabaseName(name)) throw new RestoreRunError('TARGET_REFUSED', 'Refused: the restore destination is not a scratch database issued by the restore environment.');
  const problem = archivePathProblem(archivePath);
  if (problem) throw new RestoreRunError('BACKUP_UNREADABLE', 'The backup archive path is not valid.');
  const after = options.preserveRolesOwnershipAcl ? PRESERVED_AFTER_DBNAME : FIXED_AFTER_DBNAME;
  const args = [...FIXED_BEFORE_DBNAME, `--dbname=${name}`, ...after, archivePath as string];
  assertSafeArgs(args, name);
  const recorded: RestoreOptionsRecord = {
    args: [...FIXED_BEFORE_DBNAME, `--dbname=${DBNAME_PLACEHOLDER}`, ...after, ARCHIVE_PLACEHOLDER],
    ownership: options.preserveRolesOwnershipAcl ? 'PRESERVED: source roles were provisioned from the password-free backup role snapshot on the re-proved disposable server; pg_restore applied archive ownership.' : 'NOT RESTORED (--no-owner): ALTER OWNER statements are not executed; objects are owned by the restore role. Ownership is not validated in 09DBA.',
    acl: options.preserveRolesOwnershipAcl ? 'PRESERVED: source roles and memberships were provisioned from the password-free backup role snapshot on the re-proved disposable server; pg_restore applied ACL and default-privilege statements.' : 'NOT RESTORED (--no-acl): GRANT/REVOKE statements are not executed; objects carry default privileges. ACLs are not validated in 09DBA.',
    parallel: false, clean: false,
    notes: [
      'Single transaction + exit on first error: the scratch database is either fully restored or left empty.',
      options.preserveRolesOwnershipAcl ? 'Source roles and memberships are reconstructed only on the verified disposable server. Role passwords and role settings are not copied. Tablespaces and subscriptions are not recreated.' : 'Tablespaces and subscriptions of the source are not recreated (--no-tablespaces, --no-subscriptions).',
      'No --clean / --if-exists / --create: the archive can only add objects to a brand-new empty database.',
      'No parallel restore (--jobs): single-transaction restore and unproven dependency ordering.',
    ],
  };
  return { args, recorded };
}

/** Last line of defence: the argv is re-read as an argv. Throws on anything that is not exactly the fixed set + one dbname + one archive path. */
export function assertSafeArgs(args: readonly string[], scratch: string): void {
  const bad = (m: string): never => { throw new RestoreRunError('TARGET_REFUSED', `Refused: unsafe pg_restore arguments (${m}).`); };
  const safeAfter = args.includes('--no-owner') || args.includes('--no-acl') ? FIXED_AFTER_DBNAME : PRESERVED_AFTER_DBNAME;
  if (args.length !== FIXED_BEFORE_DBNAME.length + 1 + safeAfter.length + 1) bad('unexpected number of arguments');
  if (JSON.stringify(args.slice(0, FIXED_BEFORE_DBNAME.length)) !== JSON.stringify(FIXED_BEFORE_DBNAME) || JSON.stringify(args.slice(2, -1)) !== JSON.stringify(safeAfter)) bad('option set');
  const dbArgs = args.filter((a) => a.startsWith('--dbname=') || a === '-d');
  if (dbArgs.length !== 1 || dbArgs[0] !== `--dbname=${scratch}`) bad('destination');
  for (const a of args.slice(0, -1)) if (FORBIDDEN_FLAGS.includes(a.split('=')[0])) bad(`flag ${a.split('=')[0]}`);
  if (/(postgres(ql)?:\/\/|\bhost=|\bdbname=)/i.test(args.filter((a) => !a.startsWith('--dbname=')).join(' '))) bad('connection string');
}

// ------------------------------------------------------------------------------------------------ child environment
/** The complete set of variables a restore child may have. Anything else (DATABASE_URL, PGSERVICE, PGPASSFILE, HOME, secrets …) is refused. */
const ALLOWED_CHILD_ENV = new Set(['PATH', 'LANG', 'LC_ALL', 'LC_MESSAGES', 'TZ', 'TMPDIR', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGDATABASE', 'PGCONNECT_TIMEOUT', 'PGAPPNAME', 'PGSSLMODE']);

/**
 * `libpqEnv` comes from `RestoreHarness.libpqEnvFor(handle)`, i.e. only for a database that harness instance created. This function adds
 * nothing from the process environment; it re-checks that PGDATABASE is exactly the scratch database and that no unexpected key is present.
 */
export function buildRestoreChildEnv(libpqEnv: Record<string, string>, scratch: string, workDir: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(libpqEnv)) {
    if (!ALLOWED_CHILD_ENV.has(k)) throw new RestoreRunError('TARGET_REFUSED', 'Refused: the restore environment produced an unexpected child variable.');
    if (typeof v === 'string') env[k] = v;
  }
  if (env.PGDATABASE !== scratch) throw new RestoreRunError('TARGET_REFUSED', 'Refused: the connection environment does not point at the scratch database.');
  if (!env.PGHOST || !env.PGPORT || !env.PGUSER) throw new RestoreRunError('TARGET_REFUSED', 'Refused: the connection environment is incomplete.');
  env.TMPDIR = workDir; env.PGAPPNAME = 'bikubuy-restore-rehearsal'; env.LC_MESSAGES = 'C';
  return env;
}

// ------------------------------------------------------------------------------------------------ diagnostics
const DROP_LINE = /^(DETAIL|CONTEXT|STATEMENT|HINT|QUERY|LOCATION):|^LINE \d+:|^Command was:/i;
const KEEP_LINE = /^pg_restore:|^(ERROR|FATAL|WARNING|PANIC):/i;
const DATA_BEARING = /invalid input syntax|invalid byte sequence|out of range|value too long|malformed|invalid (?:json|input value|escape|text)|could not convert|extra data|missing data|violates (?:check|exclusion)/i;

/**
 * Keeps pg_restore's own messages only, as a few short lines. DETAIL/CONTEXT/STATEMENT/"Command was:" lines are dropped because they can
 * carry row data (`Key (email)=(a@b.c) already exists`, `COPY users, line 3: "…"`); data-bearing messages lose their quoted values; URLs,
 * credentials, configured secrets and every absolute path are replaced. Best effort by design: nothing here is stored raw.
 */
export function sanitizeRestoreStderr(raw: string, secrets: string[] = [], maxLines = 8, maxLine = 240): string[] {
  const out: string[] = [];
  for (const line0 of String(raw ?? '').split(/\r?\n/)) {
    let l = line0.trim();
    if (!l || DROP_LINE.test(l) || !KEEP_LINE.test(l)) continue;
    const cut = l.search(/\s*Command was:/i);
    if (cut >= 0) l = l.slice(0, cut);
    l = l.replace(/\([^()]*\)=\([^()]*\)/g, '(…)=(…)');
    l = l.replace(/(\bline \d+:).*$/i, '$1 [data omitted]');
    if (DATA_BEARING.test(l)) l = l.replace(/"[^"]*"/g, '"[omitted]"').replace(/0x[0-9a-f]{2}(?:\s+0x[0-9a-f]{2})*/gi, '[bytes]');
    l = redactSensitive(redact(l, secrets), secrets, maxLine);
    if (l) out.push(l);
  }
  return out.slice(-maxLines);
}

export type RestoreErrorClass =
  | 'AUTHENTICATION' | 'CONNECTION' | 'ROLE_MISSING' | 'TABLESPACE_MISSING' | 'PERMISSION' | 'OBJECT_EXISTS' | 'ARCHIVE_VERSION' | 'DISK_FULL'
  | 'ARCHIVE_UNREADABLE' | 'EXTENSION_MISSING' | 'DEPENDENCY_MISSING' | 'DATA_ERROR' | 'UNKNOWN';

const CLASS_MESSAGES: Record<RestoreErrorClass, string> = {
  AUTHENTICATION: 'The disposable PostgreSQL server rejected the restore credentials.',
  CONNECTION: 'The disposable PostgreSQL server could not be reached or closed the connection.',
  ROLE_MISSING: 'The archive refers to a role that does not exist on the disposable server (ownership/ACL statements were expected to be skipped).',
  TABLESPACE_MISSING: 'The archive refers to a tablespace that does not exist on the disposable server.',
  PERMISSION: 'The restore role lacks a permission the archive needs.',
  OBJECT_EXISTS: 'An object from the archive already exists in the scratch database (it was expected to be empty).',
  ARCHIVE_VERSION: 'pg_restore cannot read this archive version (use a pg_restore at least as new as the pg_dump that wrote it).',
  DISK_FULL: 'The disposable server ran out of disk space.',
  ARCHIVE_UNREADABLE: 'pg_restore could not read the archive completely.',
  EXTENSION_MISSING: 'The archive needs an extension that is not available on the disposable server.',
  DEPENDENCY_MISSING: 'An object the archive depends on does not exist on the disposable server.',
  DATA_ERROR: 'A row in the archive could not be loaded (data or type error).',
  UNKNOWN: 'pg_restore reported an error that is not recognised. See the sanitised diagnostics.',
};

export function classifyPgRestoreError(stderr: string): { errorClass: RestoreErrorClass; message: string } {
  const t = String(stderr ?? '');
  const pick = (c: RestoreErrorClass) => ({ errorClass: c, message: CLASS_MESSAGES[c] });
  if (/password authentication failed|authentication failed|no pg_hba\.conf entry|no password supplied/i.test(t)) return pick('AUTHENTICATION');
  if (/could not connect|connection refused|could not translate host|server closed the connection|timeout expired|no route to host|connection to server/i.test(t)) return pick('CONNECTION');
  if (/role ".*" does not exist/i.test(t)) return pick('ROLE_MISSING');
  if (/tablespace ".*" does not exist/i.test(t)) return pick('TABLESPACE_MISSING');
  if (/unsupported version|unsupported archive|archive version .*not supported|too new/i.test(t)) return pick('ARCHIVE_VERSION');
  if (/permission denied|must be owner|must be superuser|must be member/i.test(t)) return pick('PERMISSION');
  if (/No space left|could not extend file|disk full|ENOSPC/i.test(t)) return pick('DISK_FULL');
  if (/extension ".*" is not available|could not open extension control file/i.test(t)) return pick('EXTENSION_MISSING');
  if (/already exists/i.test(t)) return pick('OBJECT_EXISTS');
  if (/invalid input syntax|invalid byte sequence|out of range|value too long|COPY failed|null value in column|violates (?:not-null|check|unique|foreign key)/i.test(t)) return pick('DATA_ERROR');
  if (/could not read from input file|end of file|corrupt|unexpected end|not a valid archive|input file does not appear|input file appears to be/i.test(t)) return pick('ARCHIVE_UNREADABLE');
  if (/does not exist/i.test(t)) return pick('DEPENDENCY_MISSING');
  return pick('UNKNOWN');
}

/** "16.4" / "16.4 (Debian …)" / "16" -> 16 */
export const majorOfVersion = (v: string | null | undefined): number | null => { const m = /^(\d{1,3})(?:[.\s-]|$)/.exec(String(v ?? '').trim()); return m ? Number(m[1]) : null; };
