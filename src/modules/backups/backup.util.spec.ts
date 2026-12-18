import {
  backupFileName,
  executionEnvironmentIssues,
  missingRequiredTables,
  parseClientMajor,
  parseConnection,
  redact,
  rehearsalTargetProblem,
  serverMajorFromNum,
  toDirectNeonHost,
  versionProblem,
} from './backup.util';

const NEON =
  'postgresql://owner:p%40ss%2Fword@ep-cool-123456-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require';

describe('backup.util', () => {
  it('uses the direct Neon host and keeps TLS settings', () => {
    const c = parseConnection(NEON);
    expect(c.isNeon).toBe(true);
    expect(c.pooled).toBe(true);
    expect(c.host).toBe('ep-cool-123456.ap-southeast-1.aws.neon.tech');
    expect(c.env.PGSSLMODE).toBe('require');
    expect(c.env.PGCHANNELBINDING).toBe('require');
    expect(c.env.PGPASSWORD).toBe('p@ss/word');
    expect(c.env.PGDATABASE).toBe('neondb');
    expect(toDirectNeonHost('ep-a-pooler.x.neon.tech')).toBe('ep-a.x.neon.tech');
  });

  it('defaults to sslmode=require for Neon even when the URL omits it, and ignores Prisma-only params', () => {
    const c = parseConnection('postgresql://u:p@ep-a.x.neon.tech/db?schema=public');
    expect(c.env.PGSSLMODE).toBe('require');
    expect(c.pooled).toBe(false);
    const local = parseConnection('postgresql://fixture_user:fixture_password@localhost:5433/ecommerce?schema=public');
    expect(local.env.PGSSLMODE).toBeUndefined();
    expect(local.env.PGPORT).toBe('5433');
    expect(local.isNeon).toBe(false);
  });

  it('parses pg_dump versions and detects server/client mismatch', () => {
    expect(parseClientMajor('pg_dump (PostgreSQL) 16.4')).toBe(16);
    expect(parseClientMajor('pg_dump (PostgreSQL) 17.2 (Debian 17.2-1)')).toBe(17);
    expect(parseClientMajor('garbage')).toBeNull();
    expect(serverMajorFromNum('160004')).toBe(16);
    expect(serverMajorFromNum(170002)).toBe(17);
    expect(versionProblem(16, 17)).toContain('PG_CLIENT_VERSION=17');
    expect(versionProblem(17, 16)).toBeNull();
    expect(versionProblem(16, 16)).toBeNull();
    expect(versionProblem(null, 16)).toContain('Could not determine');
  });

  it('requires the key tables to be present in the archive listing', () => {
    const toc = '210; 0 16501 TABLE DATA public orders postgres\n211; 0 16502 TABLE DATA public users postgres';
    expect(missingRequiredTables(toc)).toEqual(['products']);
    expect(missingRequiredTables(toc + '\n212; 0 1 TABLE DATA public products postgres')).toEqual([]);
    // a table merely named like a prefix must not satisfy the check
    expect(missingRequiredTables('1; 0 1 TABLE DATA public orders_archive postgres', ['orders'])).toEqual(['orders']);
  });

  it('never leaks credentials', () => {
    const msg = 'connection to postgresql://owner:hunter22@host/db failed; password hunter22 rejected';
    const out = redact(msg, ['hunter22']);
    expect(out.includes('hunter22')).toBe(false);
  });

  it('refuses unsafe restore-rehearsal targets', () => {
    const src = 'postgresql://u:p@ep-a.x.neon.tech/neondb';
    expect(rehearsalTargetProblem(src, src)).toContain('same as the source');
    expect(rehearsalTargetProblem(src, 'postgresql://u:p@localhost:5433/ecommerce')).toContain('safety guard');
    expect(rehearsalTargetProblem(src, 'postgresql://u:p@localhost:5433/bikubuy_rehearsal')).toBeNull();
  });

  it('names files by kind and timestamp', () => {
    expect(backupFileName('DAILY', new Date('2026-11-05T21:00:00.123Z'))).toBe('bikubuy-daily-2026-11-05T21-00-00-123Z.dump');
  });
});

import { expectedTables, explainPgError, pgpassLine } from './backup.util';

describe('backup.util (docker auth + diagnostics)', () => {
  it('escapes backslashes and colons in .pgpass fields and ends with a newline', () => {
    expect(pgpassLine('127.0.0.1', '5432', '*', 'postgres', 'p:a\\ss')).toBe('127.0.0.1:5432:*:postgres:p\\:a\\\\ss\n');
    // a password containing a newline can never inject a second entry because callers reject it; ensure colon-heavy values stay one line
    expect(pgpassLine('h', '1', 'd', 'u', 'a:b:c').split('\n').length).toBe(2);
  });
  it('lists the tables an archive contains', () => {
    const toc = '210; 1259 16501 TABLE public orders postgres\n211; 1259 16502 TABLE public users postgres\n300; 0 16501 TABLE DATA public orders postgres';
    expect(expectedTables(toc)).toEqual(['public.orders', 'public.users']);
  });
  it('explains common failures with the corrective action', () => {
    expect(explainPgError('pg_dump: error: aborting because of server version mismatch')).toContain('PG_CLIENT_VERSION');
    expect(explainPgError('pg_dump could not start: spawn pg_dump ENOENT')).toContain('docker-exec');
    expect(explainPgError('FATAL: password authentication failed for user "x"')).toContain('authentication failed');
    expect(explainPgError('connection requires SSL, sslmode=require')).toContain('sslmode=require');
    expect(explainPgError('could not translate host name "x"')).toContain('resolved');
    expect(explainPgError('something odd')).toContain('Backup step failed');
  });
});

describe('executionEnvironmentIssues', () => {
  it('reports nothing on a plain host', () => {
    expect(
      executionEnvironmentIssues({ mode: 'docker-exec', inContainer: false, databaseHost: 'localhost' }),
    ).toEqual({ problems: [], warnings: [] });
  });
  it('docker-exec inside a container is a hard problem (no Docker CLI/socket in the image)', () => {
    const r = executionEnvironmentIssues({ mode: 'docker-exec', inContainer: true, databaseHost: 'postgres' });
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/docker-exec cannot work inside a container/);
  });
  it('localhost as the database host inside a container is a warning, not a failure', () => {
    const r = executionEnvironmentIssues({ mode: 'local', inContainer: true, databaseHost: 'localhost' });
    expect(r.problems).toEqual([]);
    expect(r.warnings[0]).toMatch(/postgres:5432/);
  });
  it('local mode with the Compose service host is clean', () => {
    expect(
      executionEnvironmentIssues({ mode: 'local', inContainer: true, databaseHost: 'postgres' }),
    ).toEqual({ problems: [], warnings: [] });
  });
});
