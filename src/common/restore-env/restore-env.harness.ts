/**
 * PHASE 09DA — the disposable restore harness: creates and drops ONLY the scratch databases it made itself.
 *
 * Safety model (each point is asserted by a test):
 *   1. `RestoreHarness.open` re-checks the validated config, then proves the SERVER is disposable: the marker database must exist
 *      with the exact marker comment, and the server must not host any working/production-looking database (e.g. `ecommerce`).
 *   2. The only SQL ever sent is CREATE DATABASE / COMMENT / DROP DATABASE / read-only catalog SELECTs, built from names that passed
 *      `^bikubuy_restore_[0-9a-f]{12}$`. Nothing is interpolated from a request, a URL or a file.
 *   3. A database is created with an OWNERSHIP COMMENT (`bikubuy-restore-harness:<instance>:<run>`) and registered in memory.
 *      `dropDatabase` refuses unless the name is a harness name AND is registered in THIS instance AND the comment on the server
 *      still matches. There is no API that accepts a URL or an arbitrary name for deletion, so an externally supplied database can
 *      never be dropped, reset, truncated or altered by this class.
 *   4. The runner can only connect to the maintenance database or a harness-named database — never to `ecommerce` or anything else.
 *   5. No shell (`spawn(..., { shell: false })`), a scrubbed child environment, the password only in the child's environment, and
 *      every message that leaves this file passes through `redact`.
 *
 * NOT here (later mini-phases): restoring a dump (09DB), CSV recovery rehearsal (09DC).
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  ADMIN_DB_RE, DISPOSABLE_MARKER_VALUE, HARNESS_DB_PREFIX, OWNERSHIP_COMMENT_PREFIX, RestoreEnvError, SERVER_MARKER_COMMENT, SERVER_MARKER_DATABASE,
  assertRestoreTargetDatabase, isHarnessDatabaseName, isProductionLikeDatabaseName, isWorkingDatabaseName, redact, targetKey,
} from './restore-env.config';
import type { RestoreEnvConfig } from './restore-env.config';
import { MIN_TARGET_MAJOR, scrubbedEnv } from './restore-env.tools';
import type { SpawnFn } from './restore-env.tools';
import { describeMembershipRows, membershipRowsMatchExactly, parseRoleSnapshot } from './role-fidelity';
import type { RoleFacts, RoleSnapshot } from './role-fidelity';

// ------------------------------------------------------------------------------------------------ psql invocation (pure)
export interface PsqlInvocation { args: string[]; env: Record<string, string>; secrets: string[] }

/** libpq environment for the child. The password is ONLY here, never in argv. */
/** PHASE 09DBC — the only server options a caller may add (read-only / timeouts). Anything else is refused. */
export const PG_OPTIONS_RE = /^(-c (default_transaction_read_only=on|statement_timeout=[0-9]{1,9}|lock_timeout=[0-9]{1,6}|idle_in_transaction_session_timeout=[0-9]{1,9})( |$))+$/;
export function buildLibpqEnv(config: RestoreEnvConfig, database: string, parentEnv: NodeJS.ProcessEnv = process.env, pgOptions?: string): Record<string, string> {
  const a = config.admin;
  const env = scrubbedEnv(parentEnv);
  env.PGHOST = a.host; env.PGPORT = a.port; env.PGUSER = a.user; env.PGPASSWORD = a.password; env.PGDATABASE = database;
  env.PGCONNECT_TIMEOUT = String(a.connectTimeout);
  env.PGAPPNAME = 'bikubuy-restore-harness';
  if (pgOptions !== undefined) { if (!PG_OPTIONS_RE.test(pgOptions)) throw new RestoreEnvError('SQL_FAILED', 'The harness refused an unsafe server option.'); env.PGOPTIONS = pgOptions; }
  if (a.sslmode) env.PGSSLMODE = a.sslmode;
  return env;
}

/** The runner may only reach the maintenance database or a harness-named database. */
export function assertConnectableDatabase(config: RestoreEnvConfig, database: unknown): string {
  if (database === config.admin.database && ADMIN_DB_RE.test(database)) return database;
  if (isHarnessDatabaseName(database)) return assertRestoreTargetDatabase(config, database);
  throw new RestoreEnvError('DATABASE_NAME_INVALID', 'The restore harness refuses to connect to any database other than the maintenance database or a harness-created one.');
}

export function buildPsqlInvocation(config: RestoreEnvConfig, database: string, sql: string, parentEnv: NodeJS.ProcessEnv = process.env, pgOptions?: string): PsqlInvocation {
  assertConnectableDatabase(config, database);
  // a single statement; no psql meta-commands (backslash) and no control characters
  if (typeof sql !== 'string' || !sql.trim() || sql.length > 2000 || /[\\\u0000-\u001F\u007F]/.test(sql)) throw new RestoreEnvError('SQL_FAILED', 'The harness refused to send an unsafe or empty SQL statement.');
  return {
    args: ['-X', '--no-password', '-v', 'ON_ERROR_STOP=1', '-A', '-t', '-F', '\t', '-c', sql],
    env: buildLibpqEnv(config, database, parentEnv, pgOptions),
    secrets: config.secrets,
  };
}

// ------------------------------------------------------------------------------------------------ runner
export interface SqlRunner { query(database: string, sql: string): Promise<string[][]> }

const STDOUT_MAX = 1024 * 1024;
const STDERR_TAIL = 8 * 1024;

export class PsqlRunner implements SqlRunner {
  private readonly config: RestoreEnvConfig;
  private readonly spawnFn: SpawnFn;
  private readonly parentEnv: NodeJS.ProcessEnv;
  private readonly pgOptions: string | undefined;
  constructor(config: RestoreEnvConfig, spawnFn?: SpawnFn, parentEnv?: NodeJS.ProcessEnv, opts?: { pgOptions?: string }) {
    this.config = config; this.spawnFn = spawnFn ?? (spawn as unknown as SpawnFn); this.parentEnv = parentEnv ?? process.env; this.pgOptions = opts?.pgOptions;
  }

  query(database: string, sql: string): Promise<string[][]> {
    const inv = buildPsqlInvocation(this.config, database, sql, this.parentEnv, this.pgOptions); // throws before any process exists
    const deadline = Math.min(this.config.timeoutMs, 120_000);
    return new Promise((resolve, reject) => {
      let child: ChildProcess;
      try { child = this.spawnFn(this.config.psqlPath, inv.args, { shell: false, env: inv.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e: any) {
        reject(new RestoreEnvError(e?.code === 'ENOENT' ? 'TOOL_MISSING' : 'TOOL_UNUSABLE', 'psql could not be started. Install the PostgreSQL client or set RESTORE_TEST_PSQL_PATH.')); return;
      }
      let out = ''; let tail = ''; let settled = false; let timedOut = false; let overflow = false;
      const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); fn(); };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* gone */ }
        const k = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 3000); k.unref?.();
      }, deadline);
      timer.unref?.();
      child.stdout?.on('data', (d: Buffer | string) => { if (out.length < STDOUT_MAX) out += String(d); else overflow = true; });
      child.stderr?.on('data', (d: Buffer | string) => { tail = (tail + String(d)).slice(-STDERR_TAIL); });
      child.on('error', (e: NodeJS.ErrnoException) => finish(() => reject(new RestoreEnvError(e?.code === 'ENOENT' ? 'TOOL_MISSING' : 'TOOL_UNUSABLE', 'psql could not be started. Install the PostgreSQL client or set RESTORE_TEST_PSQL_PATH.'))));
      child.on('close', (code, signal) => finish(() => {
        if (timedOut) { reject(new RestoreEnvError('SQL_FAILED', 'psql did not finish in time and was stopped.')); return; }
        if (code === 0 && !signal && !overflow) { resolve(out.split('\n').filter((l) => l.length > 0).map((l) => l.replace(/\r$/, '').split('\t'))); return; }
        reject(classifyPsqlFailure(tail, inv.secrets));
      }));
    });
  }
}

/** Turns psql's stderr into a short, credential-free error. Raw output is never returned. */
export function classifyPsqlFailure(stderr: string, secrets: string[] = []): RestoreEnvError {
  const t = String(stderr ?? '');
  if (/connection refused|could not connect|could not translate host|timeout expired|no route to host|server closed the connection/i.test(t)) return new RestoreEnvError('SERVER_UNREACHABLE', 'The disposable PostgreSQL server could not be reached. Is the restore-test container running?');
  if (/password authentication failed|authentication failed|no pg_hba\.conf entry/i.test(t)) return new RestoreEnvError('SQL_FAILED', 'The disposable PostgreSQL server rejected the credentials.');
  if (/permission denied/i.test(t)) return new RestoreEnvError('SQL_FAILED', 'The disposable PostgreSQL user lacks the permission needed (CREATE DATABASE).');
  const line = redact(t, secrets).split(/\r?\n/).map((l) => l.trim()).filter((l) => /error|fatal/i.test(l)).pop() ?? 'psql failed.';
  return new RestoreEnvError('SQL_FAILED', `psql failed: ${line.slice(0, 200)}`);
}

// ------------------------------------------------------------------------------------------------ server proof
export interface ServerFacts { serverMajor: number; databases: number }

const quoteIdent = (name: string): string => {
  if (!isHarnessDatabaseName(name)) throw new RestoreEnvError('DATABASE_NAME_INVALID', 'Refused: only harness-created database names may appear in SQL.');
  return `"${name}"`;
};

const quoteRole = (name: string): string => {
  if (typeof name !== 'string' || !name || name.length > 63 || /[\u0000-\u001F\u007F]/.test(name)) throw new RestoreEnvError('ROLE_METADATA_INVALID', 'The source role inventory contains an unsupported role name.');
  return `"${name.replace(/"/g, '""')}"`;
};
const literal = (value: string): string => `'${value.replace(/'/g, "''")}'`;
const ROLE_FACTS = (r = 'r') => `jsonb_build_object('name', ${r}.rolname, 'superuser', ${r}.rolsuper, 'inherit', ${r}.rolinherit, 'createRole', ${r}.rolcreaterole, 'createDb', ${r}.rolcreatedb, 'login', ${r}.rolcanlogin, 'replication', ${r}.rolreplication, 'bypassRls', ${r}.rolbypassrls, 'connectionLimit', ${r}.rolconnlimit, 'validUntil', CASE WHEN ${r}.rolvaliduntil IS NULL THEN NULL WHEN ${r}.rolvaliduntil = 'infinity'::timestamptz THEN 'infinity' ELSE to_char(${r}.rolvaliduntil AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US') END)`;

function createRoleSql(r: RoleFacts): string {
  const flags = `${r.superuser ? 'SUPERUSER' : 'NOSUPERUSER'} ${r.inherit ? 'INHERIT' : 'NOINHERIT'} ${r.createRole ? 'CREATEROLE' : 'NOCREATEROLE'} ${r.createDb ? 'CREATEDB' : 'NOCREATEDB'} ${r.login ? 'LOGIN' : 'NOLOGIN'} ${r.replication ? 'REPLICATION' : 'NOREPLICATION'} ${r.bypassRls ? 'BYPASSRLS' : 'NOBYPASSRLS'} CONNECTION LIMIT ${r.connectionLimit}`;
  const until = r.validUntil === null ? '' : ` VALID UNTIL ${literal(r.validUntil === 'infinity' ? 'infinity' : `${r.validUntil}+00`)}`;
  return `CREATE ROLE ${quoteRole(r.name)} WITH ${flags}${until}`;
}

/** Proves (against the server itself) that it is a disposable server. Read-only. */
export async function assertServerIsDisposable(runner: SqlRunner, config: RestoreEnvConfig): Promise<ServerFacts> {
  const ver = await runner.query(config.admin.database, 'SHOW server_version_num');
  const num = Number(ver[0]?.[0]);
  if (!Number.isInteger(num) || num < 100000) throw new RestoreEnvError('SQL_FAILED', 'The server did not report a usable version.');
  const serverMajor = Math.floor(num / 10000);
  if (serverMajor < MIN_TARGET_MAJOR) throw new RestoreEnvError('VERSION_INCOMPATIBLE', `The disposable server is PostgreSQL ${serverMajor}; ${MIN_TARGET_MAJOR} or newer is required.`);
  const rows = await runner.query(config.admin.database, "SELECT datname, coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE NOT datistemplate ORDER BY datname");
  const byName = new Map(rows.map((r) => [r[0] ?? '', r[1] ?? '']));
  const approvedNeon = typeof config.neonApprovedHost === 'string' && config.neonApprovedHost.endsWith('.neon.tech') && config.admin.host === config.neonApprovedHost;
  for (const name of byName.keys()) {
    const approvedNeonDefaultDb = approvedNeon && name.toLowerCase() === 'neondb';
    if ((isWorkingDatabaseName(name) && !approvedNeonDefaultDb) || isProductionLikeDatabaseName(name)) {
      const shown = /^[A-Za-z0-9_.$-]{1,63}$/.test(name) ? ` "${name}"` : '';
      throw new RestoreEnvError('SERVER_HOSTS_WORKING_DB', `The server hosts a working or production-looking database${shown}. A disposable server must not. Refused.`);
    }
  }
  if (byName.get(SERVER_MARKER_DATABASE) !== SERVER_MARKER_COMMENT) throw new RestoreEnvError('SERVER_MARKER_MISSING', `The server has no "${SERVER_MARKER_DATABASE}" marker database with the expected comment. Create it on the disposable server (docker/restore-test/10-disposable-marker.sql).`);
  return { serverMajor, databases: byName.size };
}

/** Re-checks a config object that did not come straight from loadRestoreEnvConfig (defence against a forged or edited object). */
export function assertConfigStillSafe(config: RestoreEnvConfig): void {
  const a = config?.admin;
  if (!a || config.marker !== DISPOSABLE_MARKER_VALUE) throw new RestoreEnvError('MARKER_INVALID', 'The restore configuration is not marked disposable.');
  const approvedNeon = typeof config.neonApprovedHost === 'string' && config.neonApprovedHost.endsWith('.neon.tech') && a.host === config.neonApprovedHost;
  const approvedNeonDefaultDb = approvedNeon && a.database.toLowerCase() === 'neondb';
  if ((!ADMIN_DB_RE.test(a.database) && !approvedNeonDefaultDb) || (isWorkingDatabaseName(a.database) && !approvedNeonDefaultDb) || isProductionLikeDatabaseName(a.database)) throw new RestoreEnvError('TARGET_DENIED_WORKING', 'The restore configuration names a working, production-like or invalid maintenance database. Refused.');
  if (!Array.isArray(config.allowedTargets) || !config.allowedTargets.includes(targetKey(a.host, a.port))) throw new RestoreEnvError('TARGET_NOT_ALLOWLISTED', 'The restore server is not allowlisted. Refused.');
}

// ------------------------------------------------------------------------------------------------ the harness
export interface RestoreDatabase { readonly name: string; readonly runId: string; readonly createdAt: string }
export interface CleanupReport { dropped: string[]; failed: Array<{ name: string; code: string }> }

const OPEN_TOKEN = Symbol('restore-harness-open');
export const DEFAULT_MAX_DATABASES = 3;

export interface HarnessOptions {
  config: RestoreEnvConfig;
  runner: SqlRunner;
  now?: () => Date;
  rnd?: (n: number) => Buffer;
  maxDatabases?: number;
}

export class RestoreHarness {
  readonly serverMajor: number;
  private readonly config: RestoreEnvConfig;
  private readonly runner: SqlRunner;
  private readonly now: () => Date;
  private readonly rnd: (n: number) => Buffer;
  private readonly max: number;
  private readonly instanceId: string;
  private readonly created = new Map<string, { handle: RestoreDatabase; token: string }>();

  constructor(token: symbol, o: HarnessOptions, facts: ServerFacts) {
    if (token !== OPEN_TOKEN) throw new RestoreEnvError('CONFIG_INVALID', 'Use RestoreHarness.open(): the server must be proven disposable first.');
    this.config = o.config; this.runner = o.runner; this.now = o.now ?? (() => new Date()); this.rnd = o.rnd ?? randomBytes;
    this.max = Math.min(Math.max(1, Math.floor(o.maxDatabases ?? DEFAULT_MAX_DATABASES)), 10);
    this.instanceId = this.rnd(8).toString('hex'); this.serverMajor = facts.serverMajor;
  }

  /** Validates the configuration, proves the server is disposable, and only then returns a usable harness. */
  static async open(o: HarnessOptions): Promise<RestoreHarness> {
    assertConfigStillSafe(o.config);
    const facts = await assertServerIsDisposable(o.runner, o.config);
    return new RestoreHarness(OPEN_TOKEN, o, facts);
  }

  get createdCount(): number { return this.created.size; }

  private ownership(runId: string): string { return `${OWNERSHIP_COMMENT_PREFIX}${this.instanceId}:${runId}`; }

  /** Creates one empty scratch database (TEMPLATE template0: no leftovers from template1) and registers it. */
  async createDatabase(): Promise<RestoreDatabase> {
    if (this.created.size >= this.max) throw new RestoreEnvError('LIMIT_REACHED', `The harness already holds ${this.created.size} scratch database(s); drop one first.`);
    const runId = this.rnd(6).toString('hex');
    if (!/^[0-9a-f]{12}$/.test(runId) || this.created.has(`${HARNESS_DB_PREFIX}${runId}`)) throw new RestoreEnvError('DATABASE_NAME_INVALID', 'Could not generate a unique scratch database name.');
    const name = assertRestoreTargetDatabase(this.config, `${HARNESS_DB_PREFIX}${runId}`);
    const token = this.ownership(runId);
    await this.runner.query(this.config.admin.database, `CREATE DATABASE ${quoteIdent(name)} TEMPLATE template0`);
    // from here on the database exists and is ours by construction (a CREATE of an existing name would have failed above)
    const handle: RestoreDatabase = Object.freeze({ name, runId, createdAt: this.now().toISOString() });
    try {
      await this.runner.query(this.config.admin.database, `COMMENT ON DATABASE ${quoteIdent(name)} IS '${token}'`);
    } catch (e) {
      try { await this.runner.query(this.config.admin.database, `DROP DATABASE ${quoteIdent(name)} WITH (FORCE)`); } catch { /* reported through the original error */ }
      throw e;
    }
    this.created.set(name, { handle, token });
    return handle;
  }

  /**
   * Reconstructs global roles/memberships only after re-proving this explicitly disposable server.
   * The snapshot contains no password hashes or role settings. These roles are server-global and
   * intentionally live only for the lifetime of the dedicated restore-test PostgreSQL cluster.
   */
  async prepareRoleSnapshot(input: unknown): Promise<void> {
    assertConfigStillSafe(this.config);
    await assertServerIsDisposable(this.runner, this.config);
    const snapshot = parseRoleSnapshot(input);
    if (!snapshot) throw new RestoreEnvError('ROLE_METADATA_INVALID', 'The backup does not contain a complete, valid password-free source role snapshot.');
    const created: string[] = [];
    const added: Array<{ role: string; member: string; grantor: string }> = [];
    const reprove = async () => { assertConfigStillSafe(this.config); await assertServerIsDisposable(this.runner, this.config); };
    const factsSql = (name: string) => `SELECT ${ROLE_FACTS()}::text FROM pg_roles r WHERE r.rolname = ${literal(name)}`;
    const readRole = async (name: string): Promise<RoleFacts | null> => {
      const rows = await this.runner.query(this.config.admin.database, factsSql(name));
      if (!rows[0]?.[0]) return null;
      return parseRoleSnapshot({ version: 1, roles: [JSON.parse(rows[0][0])], memberships: [] })?.roles[0] ?? null;
    };
    const sameRole = (a: RoleFacts, b: RoleFacts) => JSON.stringify(a) === JSON.stringify(b);
    try {
      for (const r of snapshot.roles) {
        await reprove();
        const current = await readRole(r.name);
        if (current) {
          if (!sameRole(current, r)) throw new RestoreEnvError('ROLE_COLLISION', 'A role on the disposable server conflicts with source role attributes; nothing was restored.');
          continue;
        }
        if (r.name.startsWith('pg_')) throw new RestoreEnvError('ROLE_SYSTEM_MISSING', 'A required PostgreSQL system role is missing on the disposable server.');
        await reprove();
        await this.runner.query(this.config.admin.database, createRoleSql(r));
        created.push(r.name);
      }

      // Role memberships are global. Restore them only on the proven disposable server and
      // refuse to alter a conflicting pre-existing membership.
      const membershipGroups = new Map<string, typeof snapshot.memberships>();
      for (const m of snapshot.memberships) {
        const key = `${m.role}\0${m.member}`;
        const group = membershipGroups.get(key) ?? [];
        group.push(m); membershipGroups.set(key, group);
      }
      for (const memberships of membershipGroups.values()) {
        const first = memberships[0];
        await reprove();
        const memberSql = `SELECT jsonb_build_object('grantor',go.rolname,'admin', m.admin_option, 'inherit', COALESCE((to_jsonb(m)->>'inherit_option')::boolean,true), 'set', COALESCE((to_jsonb(m)->>'set_option')::boolean,true))::text FROM pg_auth_members m JOIN pg_roles gr ON gr.oid=m.roleid JOIN pg_roles me ON me.oid=m.member JOIN pg_roles go ON go.oid=m.grantor WHERE gr.rolname=${literal(first.role)} AND me.rolname=${literal(first.member)} ORDER BY go.rolname`;
        const current = await this.runner.query(this.config.admin.database, memberSql);
        if (current.length) {
          if (!membershipRowsMatchExactly(memberships, current)) {
            // Role names/options are catalog metadata, not credentials. Include bounded, structured
            // evidence so an operator can identify a disposable-cluster collision without logging
            // connection details or silently treating an extra/different grant as equivalent.
            const expected = memberships.map((m) => `${m.grantor} (ADMIN=${m.admin}, INHERIT=${m.inherit}, SET=${m.set})`).join('; ');
            throw new RestoreEnvError('ROLE_MEMBERSHIP_CONFLICT', `Disposable role membership differs from the source snapshot: ${first.role} -> ${first.member}; expected ${expected}; found ${describeMembershipRows(current)}. No restore was started.`);
          }
          continue;
        }
        for (const m of memberships) {
          if (this.serverMajor < 16 && (!m.inherit || !m.set)) throw new RestoreEnvError('ROLE_MEMBERSHIP_UNSUPPORTED', 'The source role membership options cannot be represented by this disposable PostgreSQL version.');
          await reprove();
          const options = [`ADMIN OPTION${m.admin ? '' : ''}`];
          if (!m.admin) options.length = 0;
          if (this.serverMajor >= 16) { options.push(`INHERIT ${m.inherit ? 'TRUE' : 'FALSE'}`, `SET ${m.set ? 'TRUE' : 'FALSE'}`); }
          if (this.serverMajor < 16 && m.grantor !== this.config.admin.user) throw new RestoreEnvError('ROLE_GRANTOR_UNSUPPORTED', 'The source membership grantor cannot be preserved by this disposable PostgreSQL version.');
          const withOptions = options.length ? ` WITH ${options.join(', ')}` : '';
          const grantor = this.serverMajor >= 16 ? ` GRANTED BY ${quoteRole(m.grantor)}` : '';
          await this.runner.query(this.config.admin.database, `GRANT ${quoteRole(m.role)} TO ${quoteRole(m.member)}${withOptions}${grantor}`);
          added.push({ role: m.role, member: m.member, grantor: m.grantor });
        }
      }
    } catch (e) {
      // Roll back only memberships and roles created by this call, after re-proving the server.
      let cleanupFailed = false;
      for (const m of added.reverse()) { try { await reprove(); await this.runner.query(this.config.admin.database, `REVOKE ${quoteRole(m.role)} FROM ${quoteRole(m.member)} GRANTED BY ${quoteRole(m.grantor)}`); } catch { cleanupFailed = true; } }
      for (const name of created.reverse()) { try { await reprove(); await this.runner.query(this.config.admin.database, `DROP ROLE ${quoteRole(name)}`); } catch { cleanupFailed = true; } }
      if (cleanupFailed) throw new RestoreEnvError('ROLE_PROVISION_CLEANUP_FAILED', 'Role preparation failed and its disposable-only partial changes could not all be removed. No restore was started.');
      throw e instanceof RestoreEnvError ? e : new RestoreEnvError('ROLE_PROVISION_FAILED', 'The source roles could not be reconstructed on the disposable server. No restore was started.');
    }
  }

  /** libpq environment for a harness-owned database (carries the password: pass it only to spawn(), never log it). */
  libpqEnvFor(db: RestoreDatabase | string): Record<string, string> {
    const name = typeof db === 'string' ? db : db?.name;
    if (!isHarnessDatabaseName(name) || !this.created.has(name)) throw new RestoreEnvError('DATABASE_NAME_INVALID', 'Not a database created by this harness instance.');
    return buildLibpqEnv(this.config, name);
  }

  /** Read-only: harness-looking databases on the server and whether this instance owns them. Never modifies anything. */
  async listHarnessDatabases(): Promise<Array<{ name: string; ownedByThisInstance: boolean }>> {
    const rows = await this.runner.query(this.config.admin.database, "SELECT datname, coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE NOT datistemplate ORDER BY datname");
    return rows.filter((r) => isHarnessDatabaseName(r[0]) && (r[1] ?? '').startsWith(OWNERSHIP_COMMENT_PREFIX)).map((r) => ({ name: r[0], ownedByThisInstance: this.created.get(r[0])?.token === r[1] }));
  }

  /**
   * Drops ONE database, only if this instance created it and the server-side ownership comment still matches.
   * Anything else (an external database, another instance's database, `ecommerce`, `postgres`, the marker database, a tampered comment)
   * is refused with CLEANUP_REFUSED and no DROP statement is ever sent.
   */
  async dropDatabase(db: RestoreDatabase | string): Promise<'DROPPED' | 'ALREADY_GONE'> {
    const name: unknown = typeof db === 'string' ? db : (db as RestoreDatabase | undefined)?.name;
    const refuse = (why: string) => new RestoreEnvError('CLEANUP_REFUSED', `Cleanup refused: ${why}.`);
    if (!isHarnessDatabaseName(name)) throw refuse('only databases named by the harness can be dropped');
    if (name === this.config.admin.database || name === SERVER_MARKER_DATABASE || isWorkingDatabaseName(name) || isProductionLikeDatabaseName(name)) throw refuse('protected database name');
    const entry = this.created.get(name);
    if (!entry) throw refuse('this harness instance did not create that database');
    if (typeof db !== 'string' && db !== entry.handle) throw refuse('the handle was not issued by this harness instance');
    const rows = await this.runner.query(this.config.admin.database, `SELECT coalesce(shobj_description(oid, 'pg_database'), '') FROM pg_database WHERE datname = '${name}'`);
    if (rows.length === 0) { this.created.delete(name); return 'ALREADY_GONE'; }
    if (rows[0][0] !== entry.token) throw refuse('the ownership marker on the server no longer matches');
    await this.runner.query(this.config.admin.database, `DROP DATABASE ${quoteIdent(name)} WITH (FORCE)`);
    this.created.delete(name);
    return 'DROPPED';
  }

  /** Drops every database this instance created, continuing after a failure. Never throws. */
  async dropAllCreated(): Promise<CleanupReport> {
    const report: CleanupReport = { dropped: [], failed: [] };
    for (const name of [...this.created.keys()]) {
      try { await this.dropDatabase(name); report.dropped.push(name); } catch (e: any) { report.failed.push({ name, code: typeof e?.code === 'string' ? e.code : 'INTERNAL' }); }
    }
    return report;
  }
}
