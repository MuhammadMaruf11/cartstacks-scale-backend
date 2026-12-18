// Pure helpers for the backup service (no I/O): connection parsing, version compatibility, archive checks.

export interface PgConnection {
  host: string;
  port: string;
  user: string;
  password: string;
  database: string;
  /** libpq PG* variables derived from the connection string (never logged). */
  env: Record<string, string>;
  isNeon: boolean;
  /** true when the host is a Neon *pooled* (pgbouncer) endpoint. */
  pooled: boolean;
}

const NEON_HOST_RE = /\.neon\.tech$/i;

/** Neon pooled endpoints look like ep-xxx-pooler.region.aws.neon.tech; the direct host drops "-pooler". */
export function toDirectNeonHost(host: string): string {
  return host.replace(/-pooler(?=\.)/i, '');
}

/**
 * Turns a postgres:// connection string into libpq environment variables.
 * Unlike the previous implementation this keeps sslmode / channel_binding / connect_timeout from the
 * query string (Neon requires TLS) and, for Neon, never dumps through the pgbouncer pooler: pg_dump needs
 * a real session (it sets session state and holds a snapshot transaction), which transaction-mode
 * pooling does not guarantee.
 */
export function parseConnection(rawUrl: string): PgConnection {
  const url = new URL(rawUrl);
  const isNeon = NEON_HOST_RE.test(url.hostname);
  const pooled = isNeon && /-pooler(\.|$)/i.test(url.hostname);
  const host = isNeon ? toDirectNeonHost(url.hostname) : url.hostname;
  const env: Record<string, string> = {
    PGHOST: host,
    PGPORT: url.port || '5432',
    PGUSER: decodeURIComponent(url.username),
    PGPASSWORD: decodeURIComponent(url.password),
    PGDATABASE: decodeURIComponent(url.pathname.replace(/^\//, '')),
    PGCONNECT_TIMEOUT: url.searchParams.get('connect_timeout') ?? '30',
  };
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode && /^(disable|allow|prefer|require|verify-ca|verify-full)$/.test(sslmode)) env.PGSSLMODE = sslmode;
  else if (isNeon) env.PGSSLMODE = 'require';
  const cb = url.searchParams.get('channel_binding');
  if (cb && /^(disable|prefer|require)$/.test(cb)) env.PGCHANNELBINDING = cb;
  return {
    host,
    port: env.PGPORT,
    user: env.PGUSER,
    password: env.PGPASSWORD,
    database: env.PGDATABASE,
    env,
    isNeon,
    pooled,
  };
}

/** "pg_dump (PostgreSQL) 16.4" -> 16 ;  "pg_dump (PostgreSQL) 17.2 (Debian ...)" -> 17 */
export function parseClientMajor(versionOutput: string): number | null {
  const m = /(\d+)(?:\.\d+)?/.exec(versionOutput.replace(/^.*\(PostgreSQL\)\s*/i, ''));
  return m ? Number(m[1]) : null;
}

/** server_version_num "160004" -> 16 ; "170002" -> 17 */
export function serverMajorFromNum(num: string | number): number {
  return Math.floor(Number(num) / 10000);
}

/**
 * pg_dump refuses to dump a server that is NEWER than itself ("aborting because of server version
 * mismatch"). A newer client than the server is fine. Returns an actionable message or null when OK.
 */
export function versionProblem(clientMajor: number | null, serverMajor: number): string | null {
  if (clientMajor === null) return 'Could not determine the pg_dump version';
  if (clientMajor < serverMajor) {
    return (
      `pg_dump is version ${clientMajor} but the database server is version ${serverMajor}. pg_dump cannot dump a newer ` +
      `server. Install postgresql-client ${serverMajor} (Docker image: rebuild with --build-arg PG_CLIENT_VERSION=${serverMajor}) ` +
      `or use BACKUP_PG_MODE=docker-exec for a local Docker database.`
    );
  }
  return null;
}

/** Tables that must appear as data entries in a usable archive (a dump of an empty/incorrect DB fails this). */
export const REQUIRED_TABLES = ['orders', 'users', 'products'];

export function missingRequiredTables(tocListing: string, required = REQUIRED_TABLES): string[] {
  return required.filter((t) => !new RegExp(`\\bTABLE DATA\\s+\\S+\\s+${t}\\b`).test(tocListing));
}

export function backupFileName(kind: string, now = new Date()): string {
  return `bikubuy-${kind.toLowerCase()}-${now.toISOString().replace(/[:.]/g, '-')}.dump`;
}

/** Removes secrets from any text that may be logged / stored (command stderr can echo connection details). */
export function redact(text: string, secrets: string[]): string {
  let out = text.replace(/(postgres(?:ql)?:\/\/[^:\s/@]+:)[^@\s]+@/gi, '$1***@');
  for (const s of secrets) if (s && s.length >= 4) out = out.split(s).join('***');
  return out;
}

/** Safe name check for the disposable rehearsal database (refuses to ever target the source database). */
export function rehearsalTargetProblem(sourceUrl: string, targetUrl: string): string | null {
  let s: PgConnection;
  let t: PgConnection;
  try {
    s = parseConnection(sourceUrl);
    t = parseConnection(targetUrl);
  } catch {
    return 'Invalid connection string';
  }
  if (s.host === t.host && s.port === t.port && s.database === t.database) {
    return 'The restore-rehearsal database is the same as the source database - refusing to restore over it';
  }
  if (!/(rehears|test|scratch|disposable|tmp|temp)/i.test(t.database)) {
    return 'The restore-rehearsal database name must contain "rehearsal", "test", "scratch", "disposable" or "tmp" as a safety guard';
  }
  return null;
}

/** One ~/.pgpass line. `\` and `:` inside a field must be escaped with a backslash (PostgreSQL docs, "The Password File"). */
export function pgpassLine(host: string, port: string, database: string, user: string, password: string): string {
  const esc = (v: string) => v.replace(/\\/g, '\\\\').replace(/:/g, '\\:');
  return `${esc(host)}:${esc(port)}:${esc(database)}:${esc(user)}:${esc(password)}\n`;
}

/** Tables (schema.name) the archive contains, from `pg_restore --list` output. */
export function expectedTables(tocListing: string): string[] {
  const out = new Set<string>();
  const re = /^\s*\d+;\s+\d+\s+\d+\s+TABLE\s+(\S+)\s+(\S+)\s+\S+\s*$/gm;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tocListing))) if (m[1] !== 'DATA') out.add(`${m[1]}.${m[2]}`);
  return [...out];
}

/** Turns raw pg_dump / psql / pg_restore failures into an explanation with the corrective action. */
export function explainPgError(raw: string): string {
  const r = raw || '';
  const hint = (t: string) => `${t} [${r.replace(/\s+/g, ' ').slice(0, 300)}]`;
  if (/server version mismatch|aborting because of server version/i.test(r))
    return hint('pg_dump is older than the database server. Use a client with the same or a newer major version (production image: rebuild with --build-arg PG_CLIENT_VERSION=<server major>; local Docker: BACKUP_PG_MODE=docker-exec).');
  if (/ENOENT|could not start/i.test(r))
    return hint('A required PostgreSQL tool (pg_dump, pg_restore, psql or docker) was not found on PATH. Install the PostgreSQL client tools, use BACKUP_PG_MODE=docker-exec for a Docker database, or run the production image which contains them.');
  if (/password authentication failed|no password supplied|fe_sendauth|authentication failed/i.test(r))
    return hint('Database authentication failed. Check the user/password in DATABASE_URL (or BACKUP_DATABASE_URL). Neon: use the role password from the console, URL-encoded.');
  if (/SSL|sslmode|pg_hba\.conf entry.*(no encryption|SSL)/i.test(r))
    return hint('TLS/SSL problem. Neon requires TLS: keep sslmode=require in the URL. For a local database without TLS use sslmode=disable.');
  if (/could not translate host name|Name or service not known|getaddrinfo|ENOTFOUND/i.test(r))
    return hint('The database host name could not be resolved. Check the host in the connection string and the server\'s DNS/network.');
  if (/Connection refused|timeout expired|timed out|could not connect to server/i.test(r))
    return hint('Could not reach the database. Check host/port, that the server (or Neon compute) is running, and firewall / IP allow-lists.');
  if (/database ".*" does not exist/i.test(r)) return hint('The database named in the connection string does not exist.');
  if (/permission denied/i.test(r)) return hint('The database role lacks permission (backups need read access to all tables, and the rehearsal needs CREATEDB).');
  return hint('Backup step failed.');
}

/**
 * Detects backup configurations that cannot work for the environment the backend is actually running in.
 * Pure (no I/O) so it is unit-testable; the caller supplies what it observed.
 *  - docker-exec needs the Docker CLI and daemon access. The production image has neither (no CLI, no socket mount),
 *    so inside a container it can never work -> hard problem.
 *  - inside a container, "localhost" is the container itself, not the Compose postgres service -> warning (it can be
 *    legitimate with host networking, so it is advisory).
 */
export function executionEnvironmentIssues(i: {
  mode: 'local' | 'docker-exec';
  inContainer: boolean;
  databaseHost: string;
}): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (!i.inContainer) return { problems, warnings };
  if (i.mode === 'docker-exec')
    problems.push(
      'BACKUP_PG_MODE=docker-exec cannot work inside a container: the image has no Docker CLI and no Docker socket. Set BACKUP_PG_MODE=local (the image contains pg_dump/pg_restore) and point DATABASE_URL at the Compose service name (e.g. postgres:5432).',
    );
  if (/^(localhost|127\.0\.0\.1|::1|\[::1\])$/i.test(i.databaseHost))
    warnings.push(
      `The database host is "${i.databaseHost}", which inside a container is the container itself, not the database service. In Docker Compose use the service host name and the INTERNAL port (e.g. postgres:5432), not localhost:5433.`,
    );
  return { problems, warnings };
}
