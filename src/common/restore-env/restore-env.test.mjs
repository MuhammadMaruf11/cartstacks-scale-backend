// PHASE 09DA — disposable restore environment tests. Pure Node: no Nest, no Prisma, no network. NO real PostgreSQL unless the
// [real postgres] test is explicitly enabled (it is skipped otherwise).
// Run: npm run test:restore-env
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/common/restore-env/restore-env.test.mjs
// Labels: [pure] pure functions · [mock process] injected spawn (no process) · [mock sql] in-memory fake PostgreSQL catalog (NOT PostgreSQL) ·
//         [real process] real child processes with stub scripts standing in for psql/pg_restore · [source] source-text assertions ·
//         [static] repo files · [real postgres] needs a disposable server + psql/pg_restore (skipped here).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';
import {
  ADMIN_DB_RE, DISPOSABLE_MARKER_VALUE, ENV_NAMES, HARNESS_DB_PREFIX, OWNERSHIP_COMMENT_PREFIX, PsqlRunner, RestoreEnvError, RestoreHarness, SERVER_MARKER_COMMENT, SERVER_MARKER_DATABASE,
  assertConfigStillSafe, assertConnectableDatabase, assertRestoreTargetDatabase, assertServerIsDisposable, assessCompatibility, buildLibpqEnv, buildPsqlInvocation, classifyPsqlFailure,
  describeConfig, discoverRestoreTools, isHarnessDatabaseName, loadRestoreEnvConfig, parseAdminUrl, parseAllowedTargets, parseToolVersion, probeTool, redact, requireRestoreTools,
  scrubbedEnv, toolPathProblem, tryLoadRestoreEnvConfig, MIN_TARGET_MAJOR, DOCUMENTED_SERVER_MAJOR,
} from './index.ts';
import { describeMembershipRows, membershipRowsMatchExactly } from './role-fidelity.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const tmp = mkdtempSync(join(tmpdir(), 'r09da-'));
after(() => rmSync(tmp, { recursive: true, force: true }));

const PW = 'S3cretPw!x';
const PW_ENC = 'S3cretPw%21x';
const USER = 'rt_user_77';
const URL_OK = `postgresql://${USER}:${PW_ENC}@127.0.0.1:55432/postgres`;
const BASE = { PATH: process.env.PATH ?? '/usr/bin', [ENV_NAMES.marker]: DISPOSABLE_MARKER_VALUE, [ENV_NAMES.adminUrl]: URL_OK, [ENV_NAMES.allowedTargets]: '127.0.0.1:55432' };
const env = (o = {}) => { const e = { ...BASE, ...o }; for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k]; return e; };
const withUrl = (u, allow) => env({ [ENV_NAMES.adminUrl]: u, ...(allow === undefined ? {} : { [ENV_NAMES.allowedTargets]: allow }) });

function refuses(e, code) {
  let err;
  try { loadRestoreEnvConfig(e); } catch (x) { err = x; }
  assert.ok(err instanceof RestoreEnvError, `expected RestoreEnvError(${code}), got ${err}`);
  assert.equal(err.code, code, `${err.code}: ${err.message}`);
  for (const bad of [PW, PW_ENC, '127.0.0.1', USER]) assert.ok(!err.message.includes(bad), `message leaks "${bad}": ${err.message}`);
  return err;
}

// fake spawn --------------------------------------------------------------------------------------------------------------
function makeSpawn(handler, calls = []) {
  return (file, args, opts) => {
    calls.push({ file, args, opts });
    const h = handler(file, args, opts) ?? {};
    if (h.throw) throw Object.assign(new Error('spawn failed'), { code: h.throw });
    const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
    child.kill = (sig) => { child.killedWith = sig; if (h.hang) setImmediate(() => child.emit('close', null, sig)); return true; };
    setImmediate(() => {
      if (h.hang) return;
      if (h.error) { child.emit('error', Object.assign(new Error('boom'), { code: h.error })); return; }
      if (h.stdout) child.stdout.emit('data', Buffer.from(h.stdout));
      if (h.stderr) child.stderr.emit('data', Buffer.from(h.stderr));
      child.emit('close', h.code ?? 0, null);
    });
    return child;
  };
}

// fake server (in-memory catalog; NOT PostgreSQL) ----------------------------------------------------------------------
const ALLOWED_SQL = [
  /^SHOW server_version_num$/, /^SELECT datname, coalesce\(shobj_description\(oid, 'pg_database'\), ''\) FROM pg_database WHERE NOT datistemplate ORDER BY datname$/,
  /^CREATE DATABASE "bikubuy_restore_[0-9a-f]{12}" TEMPLATE template0$/, /^COMMENT ON DATABASE "bikubuy_restore_[0-9a-f]{12}" IS 'bikubuy-restore-harness:[0-9a-f]{16}:[0-9a-f]{12}'$/,
  /^SELECT coalesce\(shobj_description\(oid, 'pg_database'\), ''\) FROM pg_database WHERE datname = 'bikubuy_restore_[0-9a-f]{12}'$/, /^DROP DATABASE "bikubuy_restore_[0-9a-f]{12}" WITH \(FORCE\)$/,
];
function fakeServer({ version = '160004', extra = {}, marker = true, markerComment = SERVER_MARKER_COMMENT, maintenance = 'postgres' } = {}) {
  const dbs = new Map([[maintenance, '']]);
  if (marker) dbs.set(SERVER_MARKER_DATABASE, markerComment);
  for (const [k, v] of Object.entries(extra)) dbs.set(k, v);
  const st = { dbs, log: [], failComment: false };
  st.runner = {
    async query(database, sql) {
      st.log.push({ database, sql });
      assert.ok(ALLOWED_SQL.some((re) => re.test(sql)), `unexpected SQL sent: ${sql}`);
      assert.equal(database, maintenance, 'every harness statement must run on the maintenance database');
      let m;
      if (sql === 'SHOW server_version_num') return [[version]];
      if (/FROM pg_database WHERE NOT datistemplate/.test(sql)) return [...dbs].map(([n, c]) => [n, c]);
      if ((m = /^CREATE DATABASE "([^"]+)"/.exec(sql))) { if (dbs.has(m[1])) throw new RestoreEnvError('SQL_FAILED', 'exists'); dbs.set(m[1], ''); return []; }
      if ((m = /^COMMENT ON DATABASE "([^"]+)" IS '([^']*)'$/.exec(sql))) { if (st.failComment) throw new RestoreEnvError('SQL_FAILED', 'comment failed'); dbs.set(m[1], m[2]); return []; }
      if ((m = /WHERE datname = '([^']+)'$/.exec(sql))) return dbs.has(m[1]) ? [[dbs.get(m[1])]] : [];
      if ((m = /^DROP DATABASE "([^"]+)" WITH \(FORCE\)$/.exec(sql))) { dbs.delete(m[1]); return []; }
      throw new Error('unreachable');
    },
  };
  st.drops = () => st.log.filter((l) => l.sql.startsWith('DROP')).map((l) => /"([^"]+)"/.exec(l.sql)[1]);
  return st;
}
let ctr = 1;
const rnd = (n) => Buffer.alloc(n, ctr++ % 250);
const cfg = (o) => loadRestoreEnvConfig(env(o));
const open = (server, o = {}) => RestoreHarness.open({ config: cfg(), runner: server.runner, rnd, ...o });

// ================================================================================================ 1 target acceptance / rejection
test('[pure] role membership fidelity requires one exact grant and reports bounded disposable catalog differences', () => {
  const expected = { role: 'source_group', member: 'source_user', grantor: 'source_admin', admin: true, inherit: false, set: true };
  const exact = [[JSON.stringify({ grantor: 'source_admin', admin: true, inherit: false, set: true })]];
  assert.equal(membershipRowsMatchExactly([expected], exact), true);
  assert.equal(membershipRowsMatchExactly([expected], [...exact, exact[0]]), false, 'an extra grantor row is not hidden by a matching row');
  assert.equal(membershipRowsMatchExactly([expected], [[JSON.stringify({ ...JSON.parse(exact[0][0]), grantor: 'restore_admin' })]]), false);
  assert.equal(membershipRowsMatchExactly([expected], [["not-json"]]), false);
  const secondGrant = { ...expected, grantor: 'source_admin_2', admin: false };
  assert.equal(membershipRowsMatchExactly([expected, secondGrant], [...exact, [JSON.stringify({ grantor: secondGrant.grantor, admin: false, inherit: false, set: true })]]), true,
    'multiple PG16 grantors for the same role/member pair are compared as a complete source set');
  const actual = Array.from({ length: 10 }, (_, i) => [JSON.stringify({ grantor: `grantor_${i}`, admin: false, inherit: true, set: true })]);
  const described = describeMembershipRows(actual);
  assert.match(described, /grantor_0/); assert.match(described, /2 additional row/); assert.doesNotMatch(described, /grantor_9/);
});

test('[pure] a disposable target is accepted; the config prints and serialises without secrets', () => {
  const c = cfg();
  assert.equal(c.admin.host, '127.0.0.1'); assert.equal(c.admin.port, '55432'); assert.equal(c.admin.database, 'postgres'); assert.equal(c.marker, DISPOSABLE_MARKER_VALUE);
  assert.deepEqual(c.allowedTargets, ['loopback:55432']);
  for (const text of [JSON.stringify(c), inspect(c, { depth: 5 }), JSON.stringify(describeConfig(c)), JSON.stringify(c.admin)]) for (const bad of [PW, PW_ENC]) assert.ok(!text.includes(bad), `leaks ${bad}`);
  for (const text of [JSON.stringify(c), JSON.stringify(describeConfig(c)), JSON.stringify(c.admin)]) for (const bad of [USER, '127.0.0.1']) assert.ok(!text.includes(bad), `leaks ${bad}`);
  assert.equal(c.admin.password, PW); // available to the process that needs it
  assert.equal(c.timeoutMs, 600000); assert.equal(c.psqlPath, 'psql'); assert.equal(c.pgRestorePath, 'pg_restore');
  assert.ok(tryLoadRestoreEnvConfig(env()).ok);
});

test('[pure] localhost / 127.0.0.1 are one target; restore_admin is an accepted maintenance database', () => {
  assert.ok(loadRestoreEnvConfig(withUrl(`postgresql://u:${PW_ENC}@localhost:55432/restore_admin`)));
  assert.ok(loadRestoreEnvConfig(withUrl(`postgresql://u:${PW_ENC}@[::1]:55432/postgres`, 'localhost:55432')));
  assert.ok(loadRestoreEnvConfig(withUrl(`postgresql://u:${PW_ENC}@disposable-pg.ci.internal:6000/postgres`, 'disposable-pg.ci.internal:6000')));
});

test('[pure] the working "ecommerce" database / the working compose server are rejected (even when allowlisted)', () => {
  refuses(withUrl(`postgresql://u:${PW_ENC}@127.0.0.1:55432/ecommerce`), 'TARGET_DENIED_WORKING');
  refuses(withUrl(`postgresql://u:${PW_ENC}@127.0.0.1:55432/Ecommerce_Backup`), 'TARGET_DENIED_WORKING');
  refuses(withUrl(`postgresql://fixture_user:fixture_password@localhost:5433/ecommerce`, 'localhost:5433'), 'TARGET_DENIED_WORKING');
  refuses(withUrl(`postgresql://fixture_user:fixture_password@postgres:5432/ecommerce?schema=public`, 'postgres:5432'), 'ADMIN_URL_INVALID'); // ?schema is not an accepted parameter
  refuses(withUrl(`postgresql://fixture_user:fixture_password@postgres:5432/postgres`, 'postgres:5432'), 'TARGET_DENIED_WORKING');
  refuses(withUrl(`postgresql://fixture_user:fixture_password@ecommerce_postgres:5432/postgres`, 'ecommerce_postgres:5432'), 'TARGET_DENIED_WORKING');
  for (const hp of ['localhost:5432', 'localhost:5433', '127.0.0.1:5433', '[::1]:5433', '0.0.0.0:5433', '127.0.0.2:5432', 'host.docker.internal:5432']) refuses(withUrl(`postgresql://u:${PW_ENC}@${hp}/postgres`, hp), 'TARGET_DENIED_WORKING');
  // a working target can not be smuggled in through the allowlist either
  refuses(withUrl(URL_OK, '127.0.0.1:55432,localhost:5433'), 'ALLOWLIST_INVALID');
  refuses(withUrl(URL_OK, '127.0.0.1:55432,postgres:5432'), 'ALLOWLIST_INVALID');
});

test('[pure] production-like targets are rejected: managed clouds, prod/staging names — even when allowlisted', () => {
  const hosts = ['ep-cool-123.us-east-2.aws.neon.tech:5432', 'mydb.abc123.us-east-1.rds.amazonaws.com:5432', 'db.abcdefgh.supabase.co:5432', 'prod-db.internal:5432', 'db.production.example.com:5432', 'pg.staging.corp:5432', 'x.render.com:5432', 'a.b.ondigitalocean.com:25060'];
  for (const hp of hosts) refuses(withUrl(`postgresql://u:${PW_ENC}@${hp}/postgres`, hp), 'TARGET_DENIED_PRODUCTION');
  for (const db of ['bikubuy_prod', 'bikubuy-production', 'live', 'staging_db', 'app_primary']) {
    const code = /^(live)$/.test(db) ? 'TARGET_DENIED_WORKING' : 'TARGET_DENIED_PRODUCTION';
    refuses(withUrl(`postgresql://u:${PW_ENC}@127.0.0.1:55432/${db}`), code);
  }
  refuses(withUrl(`postgresql://u:${PW_ENC}@127.0.0.1:55432/neondb`), 'TARGET_DENIED_WORKING');
  refuses(withUrl(URL_OK, '127.0.0.1:55432,x.neon.tech:5432'), 'ALLOWLIST_INVALID');
});

test('[pure] unknown targets are rejected: not allowlisted, missing/malformed/wildcard allowlist', () => {
  refuses(withUrl(`postgresql://u:${PW_ENC}@db.example.org:5432/postgres`), 'TARGET_NOT_ALLOWLISTED');
  refuses(withUrl(`postgresql://u:${PW_ENC}@127.0.0.1:55433/postgres`), 'TARGET_NOT_ALLOWLISTED'); // same host, other port
  refuses(env({ [ENV_NAMES.allowedTargets]: undefined }), 'ALLOWLIST_MISSING');
  refuses(env({ [ENV_NAMES.allowedTargets]: '   ' }), 'ALLOWLIST_MISSING');
  for (const bad of ['*', '*:55432', '127.0.0.1', '127.0.0.1:55432,', ',127.0.0.1:55432', 'postgresql://127.0.0.1:55432', '127.0.0.1:0', '127.0.0.1:70000', '0.0.0.0:55432', '[::]:55432', '127.0.0.1:55432/postgres', 'a b:1']) refuses(env({ [ENV_NAMES.allowedTargets]: bad }), 'ALLOWLIST_INVALID');
  refuses(env({ [ENV_NAMES.allowedTargets]: Array.from({ length: 11 }, (_, i) => `h${i}.ci.internal:6000`).join(',') }), 'ALLOWLIST_INVALID');
  for (const db of ['template1', 'other', 'bikubuy_restore_0123456789ab']) refuses(withUrl(`postgresql://u:${PW_ENC}@127.0.0.1:55432/${db}`), 'ADMIN_DATABASE_INVALID');
});

test('[pure] only an exact separately approved Neon recovery host can pass the managed-cloud deny rule', () => {
  const host = 'restore-project-123.neon.tech';
  const configured = withUrl(`postgresql://u:${PW_ENC}@${host}:5432/postgres?sslmode=require`, `${host}:5432`);
  refuses(configured, 'TARGET_DENIED_PRODUCTION');
  const approved = loadRestoreEnvConfig({ ...configured, [ENV_NAMES.neonApprovedHost]: host });
  assert.equal(approved.admin.host, host);
  refuses({ ...withUrl(`postgresql://u:${PW_ENC}@${host}:5432/postgres`, `${host}:5432`), [ENV_NAMES.neonApprovedHost]: host }, 'CONFIG_INVALID');
  refuses({ ...configured, [ENV_NAMES.neonApprovedHost]: 'other-project.neon.tech' }, 'TARGET_DENIED_PRODUCTION');
  refuses({ ...configured, [ENV_NAMES.neonApprovedHost]: host, [ENV_NAMES.allowedTargets]: 'other-project.neon.tech:5432' }, 'ALLOWLIST_INVALID');
  assert.throws(() => loadRestoreEnvConfig({ ...withUrl(URL_OK, `${host}:5432`), NODE_ENV: 'production', [ENV_NAMES.neonApprovedHost]: host }), (e) => e.code === 'CONFIG_INVALID');
  assert.equal(loadRestoreEnvConfig({ ...configured, NODE_ENV: 'production', [ENV_NAMES.neonApprovedHost]: host }).admin.host, host);
  const neonDefault = { ...withUrl(`postgresql://u:${PW_ENC}@${host}:5432/neondb?sslmode=require`, `${host}:5432`), [ENV_NAMES.neonApprovedHost]: host };
  assert.equal(loadRestoreEnvConfig(neonDefault).admin.database, 'neondb');
  refuses({ ...neonDefault, [ENV_NAMES.neonApprovedHost]: undefined }, 'TARGET_DENIED_WORKING');
});

test('[pure] a missing, empty or wrong safety marker is rejected', () => {
  refuses(env({ [ENV_NAMES.marker]: undefined }), 'MARKER_MISSING');
  refuses(env({ [ENV_NAMES.marker]: '' }), 'MARKER_MISSING');
  for (const bad of ['true', '1', 'yes', DISPOSABLE_MARKER_VALUE.toUpperCase(), `${DISPOSABLE_MARKER_VALUE} `, 'bikubuy-disposable-restore-env-v2', 'disposable']) refuses(env({ [ENV_NAMES.marker]: bad }), 'MARKER_INVALID');
  // the marker is checked FIRST: a bad target with no marker reports the marker, not the target
  refuses(env({ [ENV_NAMES.marker]: undefined, [ENV_NAMES.adminUrl]: 'postgresql://u:p@db.example.org/ecommerce' }), 'MARKER_MISSING');
});

test('[pure] invalid environment configuration is rejected with a stable code (nothing is silently defaulted)', () => {
  refuses(env({ [ENV_NAMES.adminUrl]: undefined }), 'ADMIN_URL_MISSING');
  refuses(env({ [ENV_NAMES.adminUrl]: '  ' }), 'ADMIN_URL_MISSING');
  const badUrls = ['not a url', 'mysql://u:p@127.0.0.1:55432/postgres', 'http://127.0.0.1:55432/postgres', `postgresql://u:p@127.0.0.1:55432/postgres?host=db.prod.example.com`, `postgresql://u:p@127.0.0.1:55432/postgres?dbname=ecommerce`,
    `postgresql://u:p@127.0.0.1:55432/postgres?service=prod`, `postgresql://u:p@127.0.0.1:55432/postgres?options=-c%20x`, 'postgresql://u:p@127.0.0.1:55432/postgres?sslmode=bogus', 'postgresql://u:p@127.0.0.1:55432/postgres?connect_timeout=999',
    'postgresql://u:p@a:1,b:2/postgres', 'postgresql:///postgres', 'postgresql://u:p@127.0.0.1:99999/postgres', 'postgresql://u:p@127.0.0.1:55432/postgres#frag', 'postgresql://u:%zz@127.0.0.1:55432/postgres',
    'postgresql://u:p@0x7f.1:55432/postgres', 'postgresql://u:p@2130706433:55432/postgres', 'postgresql://u:p@127.1:55432/postgres', 'postgresql://u:p@127.0.0.1:55432/postgres\nPGHOST=x', 'postgresql://:p@127.0.0.1:55432/postgres', 'postgresql://u:p@ho st:55432/postgres', 'a'.repeat(3000)];
  for (const u of badUrls) { const r = tryLoadRestoreEnvConfig(withUrl(u, '127.0.0.1:55432,0x7f.1:55432')); assert.equal(r.ok, false, u); assert.ok(['ADMIN_URL_INVALID', 'ALLOWLIST_INVALID'].includes(r.code), `${u} -> ${r.code}`); assert.ok(u.length < 10 || !r.message.includes(u.slice(0, 20)), 'input echoed'); }
  assert.equal(tryLoadRestoreEnvConfig(withUrl('postgresql://u:p@127.0.0.1:55432/')).code, 'ADMIN_DATABASE_INVALID');
  for (const t of ['abc', '5', '99999999', '-1', '1.5', '0', '10000000000']) refuses(env({ [ENV_NAMES.timeoutMs]: t }), 'CONFIG_INVALID');
  assert.equal(cfg({ [ENV_NAMES.timeoutMs]: '30000' }).timeoutMs, 30000);
  for (const p of ['psql; rm -rf /', '../psql', 'a b', 'relative/psql', '$(id)', '/usr/bin/']) refuses(env({ [ENV_NAMES.psqlPath]: p }), 'TOOL_PATH_INVALID');
  refuses(env({ [ENV_NAMES.pgRestorePath]: '`id`' }), 'TOOL_PATH_INVALID');
  assert.equal(cfg({ [ENV_NAMES.psqlPath]: '/usr/lib/postgresql/16/bin/psql' }).psqlPath, '/usr/lib/postgresql/16/bin/psql');
  assert.equal(toolPathProblem('/opt/pg/bin/pg_restore'), null);
  assert.equal(parseAdminUrl(`postgresql://u:${PW_ENC}@127.0.0.1:55432/postgres?sslmode=require&connect_timeout=5`).connectTimeout, 5);
});

test('[pure] NO fallback to DATABASE_URL (or any application database variable); the app server is refused as a restore server', () => {
  const only = { PATH: BASE.PATH, [ENV_NAMES.marker]: DISPOSABLE_MARKER_VALUE, [ENV_NAMES.allowedTargets]: '127.0.0.1:55432' };
  for (const v of ['DATABASE_URL', 'DIRECT_URL', 'SHADOW_DATABASE_URL', 'BACKUP_DATABASE_URL', 'DB_BACKUP_DATABASE_URL', 'PRODUCTION_DATABASE_URL', 'REHEARSAL_DATABASE_URL']) {
    refuses({ ...only, [v]: `postgresql://u:${PW_ENC}@127.0.0.1:55432/postgres` }, 'ADMIN_URL_MISSING'); // the value is perfectly usable — and still never used
    refuses({ ...BASE, [v]: `postgresql://app:${PW_ENC}@127.0.0.1:55432/app_db` }, 'TARGET_SAME_SERVER_AS_APP'); // same server as the app: refused
    refuses({ ...BASE, [v]: `postgresql://app:${PW_ENC}@localhost:55432/app_db` }, 'TARGET_SAME_SERVER_AS_APP'); // alias of the same server
    assert.ok(loadRestoreEnvConfig({ ...BASE, [v]: `postgresql://app:${PW_ENC}@127.0.0.1:5433/ecommerce` })); // another server: fine, and still not used
  }
  const c = loadRestoreEnvConfig({ ...BASE, DATABASE_URL: 'postgresql://app:zzz@127.0.0.1:5433/ecommerce' });
  assert.equal(c.admin.port, '55432'); assert.equal(c.admin.user, USER); assert.equal(c.admin.password, PW);
  refuses({ ...BASE, PGHOST: '127.0.0.1', PGPORT: '55432' }, 'TARGET_SAME_SERVER_AS_APP');
  assert.ok(loadRestoreEnvConfig({ ...BASE, PGHOST: 'db.other.internal', PGPORT: '5432' }));
  assert.equal(tryLoadRestoreEnvConfig({ PATH: BASE.PATH, DATABASE_URL: 'postgresql://u:p@127.0.0.1:55432/postgres' }).code, 'MARKER_MISSING');
});

test('[source] no fallback in the code: application database variables appear only as a deny-list; no Prisma / other-module imports; no shell', () => {
  const files = ['restore-env.config.ts', 'restore-env.tools.ts', 'restore-env.harness.ts', 'index.ts'];
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
  const code = Object.fromEntries(files.map((f) => [f, strip(readFileSync(join(HERE, f), 'utf8'))]));
  for (const [f, c] of Object.entries(code)) {
    assert.ok(!/process\.env\.(DATABASE_URL|DIRECT_URL|BACKUP_DATABASE_URL|DB_BACKUP_DATABASE_URL|PRODUCTION_DATABASE_URL|REHEARSAL_DATABASE_URL)/.test(c), `${f} reads an app database variable directly`);
    assert.ok(!/@prisma|PrismaClient|\.\.\/(backups|db-backup|csv-archive)|sourceUrlFromEnv|parseConnection/.test(c), `${f} imports application database code`);
    const imp = [...c.matchAll(/import\s*(type\s*)?\{([^}]*)\}\s*from\s*'(node:)?child_process'/g)].flatMap((m) => m[2].split(',').map((x) => x.trim()).filter(Boolean));
    assert.ok(imp.every((n) => n === 'spawn' || n === 'ChildProcess'), `${f} imports ${imp} from child_process`);
    assert.ok(!/require\(\s*'(node:)?child_process'|spawnSync|execSync|execFile|shell\s*:\s*true|\beval\s*\(|new Function\(/.test(c), `${f} can start a shell or evaluate code`);
    if (f !== 'restore-env.config.ts') assert.ok(!/DATABASE_URL/.test(c), `${f} mentions DATABASE_URL`);
  }
  assert.ok(/shell:\s*false/.test(code['restore-env.harness.ts']) && /shell:\s*false/.test(code['restore-env.tools.ts']));
  const uses = code['restore-env.config.ts'].match(/APP_DATABASE_ENV_NAMES/g) ?? [];
  assert.equal(uses.length, 2, 'declared once, used once (the comparison loop)');
  assert.ok(/appServerKey\(env\[name\]\)\s*===\s*mine/.test(code['restore-env.config.ts']));
  assert.ok(!/DROP\s+(TABLE|SCHEMA|OWNED)|TRUNCATE|DELETE\s+FROM|ALTER\s|DROP\s+DATABASE\s+IF|CREATE\s+EXTENSION|pg_terminate_backend/i.test(code['restore-env.harness.ts'].replace(/`DROP DATABASE \$\{quoteIdent\(name\)\} WITH \(FORCE\)`/g, '')), 'unexpected destructive SQL');
  // the only DROP in the harness is the one guarded by dropDatabase and the rollback of a database it just created
  assert.equal((code['restore-env.harness.ts'].match(/DROP DATABASE/g) ?? []).length, 2);
  assert.ok(!existsSync(join(ROOT, 'src/app.module.ts')) || !/restore-env/.test(read('src/app.module.ts')), 'app.module must not import the harness directly (09DBA: only src/modules/db-restore-rehearsal does)');
});

// ================================================================================================ 2 tools
test('[pure] tool version parsing', () => {
  assert.deepEqual(parseToolVersion('psql (PostgreSQL) 16.4'), { major: 16, minor: 4, text: '16.4' });
  assert.equal(parseToolVersion('pg_restore (PostgreSQL) 17.2 (Debian 17.2-1.pgdg120+1)').major, 17);
  assert.equal(parseToolVersion('pg_restore (PostgreSQL) 18beta1').major, 18);
  assert.equal(parseToolVersion('pg_restore (PostgreSQL) 13.12').minor, 12);
  for (const bad of ['', 'garbage', 'psql 16', null, undefined]) assert.equal(parseToolVersion(bad), null);
});

test('[mock process] missing / broken PostgreSQL tools are reported safely, never thrown, never a crash', async () => {
  const enoent = await probeTool('psql', '/opt/secret-dir/psql', { spawnFn: makeSpawn(() => ({ error: 'ENOENT' })) });
  assert.deepEqual([enoent.available, enoent.code], [false, 'TOOL_MISSING']);
  const thrown = await probeTool('psql', 'psql', { spawnFn: makeSpawn(() => ({ throw: 'ENOENT' })) });
  assert.equal(thrown.code, 'TOOL_MISSING');
  const eacces = await probeTool('psql', 'psql', { spawnFn: makeSpawn(() => ({ error: 'EACCES' })) });
  assert.equal(eacces.code, 'TOOL_UNUSABLE');
  const nonzero = await probeTool('pg_restore', 'pg_restore', { spawnFn: makeSpawn(() => ({ code: 1, stderr: `postgresql://u:${PW}@h/db` })) });
  assert.equal(nonzero.code, 'TOOL_UNUSABLE');
  const garbage = await probeTool('pg_restore', 'pg_restore', { spawnFn: makeSpawn(() => ({ stdout: 'hello world' })) });
  assert.equal(garbage.code, 'TOOL_UNUSABLE');
  const keep = setInterval(() => {}, 20); // the production timers are unref'd; keep the loop alive for the fake process
  const calls = []; const hang = await probeTool('psql', 'psql', { timeoutMs: 25, spawnFn: makeSpawn(() => ({ hang: true }), calls) }); clearInterval(keep);
  assert.equal(hang.code, 'TOOL_UNUSABLE'); assert.equal(calls.length, 1);
  const ok = await probeTool('psql', 'psql', { spawnFn: makeSpawn(() => ({ stdout: 'psql (PostgreSQL) 16.4\n' })) });
  assert.deepEqual([ok.available, ok.major, ok.minor], [true, 16, 4]);
  for (const p of [enoent, thrown, eacces, nonzero, garbage, hang]) for (const bad of ['secret-dir', PW, 'postgresql://']) assert.ok(!JSON.stringify(p).includes(bad), `probe leaks ${bad}`);
});

test('[mock process] requireRestoreTools names the missing tools and nothing else; discovery runs without a shell and with a scrubbed environment', async () => {
  const c = cfg({ [ENV_NAMES.psqlPath]: '/opt/secret-dir/psql' });
  await assert.rejects(() => requireRestoreTools(c, makeSpawn(() => ({ error: 'ENOENT' }))), (e) => {
    assert.ok(e instanceof RestoreEnvError); assert.equal(e.code, 'TOOL_MISSING'); assert.match(e.message, /psql, pg_restore/); assert.match(e.message, /Nothing was started/);
    for (const bad of ['secret-dir', PW, '127.0.0.1']) assert.ok(!e.message.includes(bad)); return true;
  });
  await assert.rejects(() => requireRestoreTools(c, makeSpawn((f) => (f.endsWith('psql') ? { stdout: 'psql (PostgreSQL) 16.4' } : { error: 'ENOENT' }))), (e) => e.code === 'TOOL_MISSING' && /pg_restore/.test(e.message) && !/\bpsql\b/.test(e.message.split('(')[1] ?? ''));
  const calls = [];
  const parent = { PATH: '/usr/bin', DATABASE_URL: 'postgresql://app:pw@db/ecommerce', PGPASSWORD: 'x', PGHOST: 'h', RESTORE_TEST_ADMIN_URL: URL_OK, LANG: 'C', HOME: '/root' };
  const rep = await discoverRestoreTools(c, makeSpawn((f) => ({ stdout: `${f.includes('restore') ? 'pg_restore' : 'psql'} (PostgreSQL) 17.2` }), calls), parent);
  assert.ok(rep.ok); assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.opts.shell, false); assert.deepEqual(call.args, ['--version']);
    assert.deepEqual(Object.keys(call.opts.env).sort(), ['LANG', 'LC_MESSAGES', 'PATH']);
  }
  assert.deepEqual(Object.keys(scrubbedEnv(parent)).sort(), ['LANG', 'LC_MESSAGES', 'PATH']);
});

test('[real process] a real missing executable is handled; a real stub executable is detected', async () => {
  const miss = await probeTool('psql', join(tmp, 'does-not-exist', 'psql'));
  assert.deepEqual([miss.available, miss.code], [false, 'TOOL_MISSING']);
  const stub = join(tmp, 'psql-stub'); writeFileSync(stub, '#!/bin/sh\necho "psql (PostgreSQL) 16.9"\n'); chmodSync(stub, 0o755);
  const ok = await probeTool('psql', stub);
  assert.deepEqual([ok.available, ok.major, ok.minor], [true, 16, 9]);
  const noexec = join(tmp, 'psql-noexec'); writeFileSync(noexec, '#!/bin/sh\necho x\n'); chmodSync(noexec, 0o644);
  assert.equal((await probeTool('psql', noexec)).available, false);
  const bad = join(tmp, 'psql-bad'); writeFileSync(bad, '#!/bin/sh\necho "not postgres"\n'); chmodSync(bad, 0o755);
  assert.equal((await probeTool('psql', bad)).code, 'TOOL_UNUSABLE');
});

// ================================================================================================ 3 compatibility
test('[pure] compatibility assessment: documented stack, older/newer pairs, unknowns', () => {
  const v = (o) => assessCompatibility({ dumpedByMajor: 16, dumpedFromMajor: 16, pgRestoreMajor: 16, targetServerMajor: 16, ...o });
  assert.equal(v({}).verdict, 'COMPATIBLE');
  assert.equal(v({ pgRestoreMajor: 18 }).verdict, 'COMPATIBLE'); // a newer client than dump tool and target is the recommended state
  assert.equal(v({ pgRestoreMajor: 16, targetServerMajor: 17, dumpedFromMajor: 17, dumpedByMajor: 16 }).findings.find((f) => f.code === 'PG_RESTORE_OLDER_THAN_TARGET').level, 'WARN');
  assert.equal(v({ pgRestoreMajor: 15 }).verdict, 'INCOMPATIBLE'); // client older than the dump tool
  assert.equal(v({ dumpedByMajor: 18, dumpedFromMajor: 16, pgRestoreMajor: 17 }).findings.find((f) => f.code === 'PG_RESTORE_OLDER_THAN_ARCHIVE').level, 'BLOCK');
  assert.equal(v({ dumpedFromMajor: 17, targetServerMajor: 16 }).verdict, 'INCOMPATIBLE'); // target older than source
  assert.equal(v({ dumpedFromMajor: 15, targetServerMajor: 16 }).findings.find((f) => f.code === 'TARGET_NEWER_THAN_SOURCE').level, 'WARN');
  assert.equal(v({ targetServerMajor: 12, dumpedFromMajor: 12, dumpedByMajor: 12, pgRestoreMajor: 12 }).verdict, 'INCOMPATIBLE'); // below gen_random_uuid() minimum
  assert.equal(v({ targetServerMajor: 17, dumpedFromMajor: 17, dumpedByMajor: 17, pgRestoreMajor: 17 }).verdict, 'COMPATIBLE_WITH_WARNINGS'); // not the documented major
  assert.equal(v({ dumpedByMajor: null }).verdict, 'INCONCLUSIVE');
  assert.equal(v({ targetServerMajor: null }).verdict, 'INCONCLUSIVE');
  assert.equal(v({ pgRestoreMajor: null }).verdict, 'INCONCLUSIVE');
  assert.equal(MIN_TARGET_MAJOR, 13); assert.equal(DOCUMENTED_SERVER_MAJOR, 16);
  assert.equal(assessCompatibility({ dumpedByMajor: 18, dumpedFromMajor: 16, pgRestoreMajor: 15, targetServerMajor: null }).verdict, 'INCOMPATIBLE'); // a block beats unknowns
});

// ================================================================================================ 4 psql invocation / runner
test('[pure] psql invocation: no password in argv, password only in the child env, parent app variables not inherited', () => {
  const c = cfg();
  const parent = { PATH: '/usr/bin', DATABASE_URL: 'postgresql://app:appsecret@db/ecommerce', PGSERVICE: 'prod', PGPASSFILE: '/root/.pgpass', PGPASSWORD: 'parentpw', PGHOST: 'prod.example.com', HOME: '/root' };
  const inv = buildPsqlInvocation(c, 'postgres', 'SHOW server_version_num', parent);
  assert.ok(!inv.args.join(' ').includes(PW)); assert.ok(!inv.args.join(' ').includes('127.0.0.1')); assert.ok(!inv.args.some((a) => /postgres(ql)?:\/\//.test(a)));
  assert.deepEqual(inv.args.slice(0, 7), ['-X', '--no-password', '-v', 'ON_ERROR_STOP=1', '-A', '-t', '-F']);
  assert.equal(inv.env.PGPASSWORD, PW); assert.equal(inv.env.PGHOST, '127.0.0.1'); assert.equal(inv.env.PGPORT, '55432'); assert.equal(inv.env.PGDATABASE, 'postgres'); assert.equal(inv.env.PGUSER, USER);
  for (const k of ['DATABASE_URL', 'PGSERVICE', 'PGPASSFILE', 'HOME']) assert.ok(!(k in inv.env), `${k} inherited`);
  assert.notEqual(inv.env.PGPASSWORD, 'parentpw');
  assert.ok(inv.secrets.includes(PW));
  assert.equal(buildLibpqEnv(c, 'bikubuy_restore_0123456789ab', parent).PGDATABASE, 'bikubuy_restore_0123456789ab');
});

test('[pure] the runner refuses to connect to ecommerce, postgres lookalikes or any non-harness database; unsafe SQL never reaches a process', () => {
  const c = cfg();
  for (const db of ['ecommerce', 'bikubuy_prod', 'template1', 'postgres2', 'bikubuy_restore_ZZZZZZZZZZZZ', 'bikubuy_restore_0123456789a', `bikubuy_restore_0123456789ab"`, '', undefined, null, 5]) {
    assert.throws(() => assertConnectableDatabase(c, db), (e) => e.code === 'DATABASE_NAME_INVALID', String(db));
    assert.throws(() => buildPsqlInvocation(c, db, 'SELECT 1'), (e) => e instanceof RestoreEnvError);
  }
  assert.equal(assertConnectableDatabase(c, 'postgres'), 'postgres');
  assert.equal(assertConnectableDatabase(c, 'bikubuy_restore_0123456789ab'), 'bikubuy_restore_0123456789ab');
  for (const sql of ['', '  ', '\\c ecommerce', 'SELECT 1;\nDROP DATABASE ecommerce', 'SELECT 1\u0000', 'x'.repeat(2001), 5, null]) assert.throws(() => buildPsqlInvocation(c, 'postgres', sql), (e) => e.code === 'SQL_FAILED', String(sql).slice(0, 20));
  const calls = []; const r = new PsqlRunner(c, makeSpawn(() => ({ stdout: '' }), calls));
  assert.throws(() => r.query('ecommerce', 'SELECT 1'));
  assert.equal(calls.length, 0, 'no process may exist for a refused request');
  assert.ok(!isHarnessDatabaseName('ecommerce'));
  assert.throws(() => assertRestoreTargetDatabase(c, 'postgres'), (e) => e.code === 'DATABASE_NAME_INVALID');
  assert.equal(assertRestoreTargetDatabase(c, 'bikubuy_restore_0123456789ab'), 'bikubuy_restore_0123456789ab');
});

test('[mock process] PsqlRunner: no shell, parsed rows, failures are classified and redacted (no URL, password, host, user)', async () => {
  const c = cfg(); const calls = [];
  const rows = await new PsqlRunner(c, makeSpawn(() => ({ stdout: 'a\tb\n\nc\t\n' }), calls), { PATH: '/usr/bin', DATABASE_URL: 'x' }).query('postgres', 'SELECT 1');
  assert.deepEqual(rows, [['a', 'b'], ['c', '']]);
  assert.equal(calls[0].opts.shell, false); assert.equal(calls[0].file, 'psql'); assert.ok(!('DATABASE_URL' in calls[0].opts.env)); assert.equal(calls[0].opts.stdio[0], 'ignore');
  const failing = (stderr, code = 2) => new PsqlRunner(c, makeSpawn(() => ({ code, stderr }))).query('postgres', 'SELECT 1');
  const leaky = `psql: error: connection to server at "127.0.0.1", port 55432 failed: FATAL:  password authentication failed for user "rt_user_77" postgresql://restore_admin:${PW}@127.0.0.1:55432/postgres PGPASSWORD=${PW}`;
  for (const [stderr, code] of [[leaky, 'SQL_FAILED'], ['psql: error: connection refused 127.0.0.1', 'SERVER_UNREACHABLE'], [`ERROR:  syntax error near ${PW} at 127.0.0.1 rt_user_77`, 'SQL_FAILED'], ['ERROR:  permission denied to create database', 'SQL_FAILED'], ['', 'SQL_FAILED']]) {
    await assert.rejects(() => failing(stderr), (e) => { assert.equal(e.code, code); for (const bad of [PW, PW_ENC, '127.0.0.1', USER, '://']) assert.ok(!e.message.includes(bad), `leaks ${bad}: ${e.message}`); return true; });
  }
  await assert.rejects(() => new PsqlRunner(c, makeSpawn(() => ({ error: 'ENOENT' }))).query('postgres', 'SELECT 1'), (e) => e.code === 'TOOL_MISSING' && !e.message.includes('psql:'));
  await assert.rejects(() => new PsqlRunner(c, makeSpawn(() => ({ throw: 'ENOENT' }))).query('postgres', 'SELECT 1'), (e) => e.code === 'TOOL_MISSING');
  const quick = { ...c, timeoutMs: 20 }; const hc = []; const keep2 = setInterval(() => {}, 20);
  await assert.rejects(() => new PsqlRunner(quick, makeSpawn(() => ({ hang: true }), hc)).query('postgres', 'SELECT 1'), (e) => e.code === 'SQL_FAILED' && /in time/.test(e.message)); clearInterval(keep2);
  assert.equal(hc.length, 1);
  assert.equal(classifyPsqlFailure('x', []).code, 'SQL_FAILED');
  assert.ok(!redact(`see postgresql://u:${PW}@h/db and ${PW} password=abc`, [PW]).match(/S3cret|postgresql:|abc/));
});

test('[real process] the real PsqlRunner talks to a stub psql: argv/env reaching a REAL child, parent secrets absent', async () => {
  const log = join(tmp, 'stub-env.log'); const stub = join(tmp, 'psql-sql');
  writeFileSync(stub, `#!/bin/sh\nenv | sort > '${log}'\nprintf '%s\\n' "$*" >> '${log}.args'\nfor last; do :; done\ncase "$last" in\n 'SHOW server_version_num') echo 160004;;\n SELECT*) printf 'postgres\\t\\n${SERVER_MARKER_DATABASE}\\t${SERVER_MARKER_COMMENT}\\n';;\nesac\n`); chmodSync(stub, 0o755);
  const c = cfg({ [ENV_NAMES.psqlPath]: stub });
  const prev = { ...process.env }; process.env.DATABASE_URL = 'postgresql://app:appsecret@127.0.0.1:5433/ecommerce'; process.env.PGSERVICE = 'prod';
  try {
    const facts = await assertServerIsDisposable(new PsqlRunner(c), c);
    assert.deepEqual(facts, { serverMajor: 16, databases: 2 });
  } finally { delete process.env.DATABASE_URL; delete process.env.PGSERVICE; Object.assign(process.env, prev); }
  const childEnv = readFileSync(log, 'utf8');
  assert.match(childEnv, /^PGDATABASE=postgres$/m); assert.match(childEnv, /^PGPASSWORD=S3cretPw!x$/m); assert.match(childEnv, /^PGHOST=127\.0\.0\.1$/m);
  assert.ok(!/DATABASE_URL|appsecret|PGSERVICE/.test(childEnv), 'application variables reached the child');
  assert.ok(!readFileSync(`${log}.args`, 'utf8').includes(PW), 'password in argv');
});

// ================================================================================================ 5 server proof + harness
test('[mock sql] the server must prove it is disposable: marker database, no working database, supported version', async () => {
  const ok = fakeServer(); const h = await open(ok);
  assert.equal(h.serverMajor, 16); assert.equal(h.createdCount, 0);
  const noMarker = fakeServer({ marker: false });
  await assert.rejects(() => open(noMarker), (e) => e.code === 'SERVER_MARKER_MISSING');
  await assert.rejects(() => open(fakeServer({ markerComment: 'something-else' })), (e) => e.code === 'SERVER_MARKER_MISSING');
  for (const extra of ['ecommerce', 'ecommerce_dev', 'bikubuy_prod', 'prod', 'neondb', 'app_staging']) {
    const s = fakeServer({ extra: { [extra]: '' } });
    await assert.rejects(() => open(s), (e) => e.code === 'SERVER_HOSTS_WORKING_DB', extra);
    assert.deepEqual(s.drops(), [], 'refusal must not send any DROP');
    assert.ok(s.log.every((l) => /^(SHOW|SELECT)/.test(l.sql)), 'only read-only statements before the server is proven');
  }
  const neonHost = 'restore-project-123.neon.tech';
  const neonConfig = loadRestoreEnvConfig({ ...env({ [ENV_NAMES.adminUrl]: `postgresql://${USER}:${PW_ENC}@${neonHost}:5432/neondb?sslmode=require`, [ENV_NAMES.allowedTargets]: `${neonHost}:5432`, [ENV_NAMES.neonApprovedHost]: neonHost }) });
  const neonServer = fakeServer({ maintenance: 'neondb', extra: { [SERVER_MARKER_DATABASE]: SERVER_MARKER_COMMENT, postgres: '' } });
  assert.equal((await assertServerIsDisposable(neonServer.runner, neonConfig)).serverMajor, 16);
  await assert.rejects(() => open(fakeServer({ version: '120015' })), (e) => e.code === 'VERSION_INCOMPATIBLE');
  await assert.rejects(() => open(fakeServer({ version: 'abc' })), (e) => e.code === 'SQL_FAILED');
  const unreachable = { query: async () => { throw new RestoreEnvError('SERVER_UNREACHABLE', 'The disposable PostgreSQL server could not be reached.'); } };
  await assert.rejects(() => RestoreHarness.open({ config: cfg(), runner: unreachable }), (e) => e.code === 'SERVER_UNREACHABLE');
  const marked = await assertServerIsDisposable(fakeServer({ extra: { bikubuy_restore_0123456789ab: 'x' } }).runner, cfg());
  assert.equal(marked.databases, 3);
});

test('[mock sql] a forged or edited config is re-checked and refused before ANY statement; the harness cannot be constructed directly', async () => {
  const c = cfg(); const s = fakeServer();
  const forged = [
    { ...c, marker: 'nope' }, { ...c, admin: { ...c.admin, database: 'ecommerce' } }, { ...c, admin: { ...c.admin, database: 'postgres', host: 'db.example.org' } }, { ...c, allowedTargets: [] }, { ...c, admin: undefined },
  ];
  for (const f of forged) { await assert.rejects(() => RestoreHarness.open({ config: f, runner: s.runner }), (e) => e instanceof RestoreEnvError, JSON.stringify(Object.keys(f))); }
  assert.equal(s.log.length, 0);
  assert.throws(() => assertConfigStillSafe({ ...c, admin: { ...c.admin, database: 'bikubuy_prod' } }), (e) => e.code === 'TARGET_DENIED_WORKING');
  assert.throws(() => new RestoreHarness(Symbol('x'), { config: c, runner: s.runner }, { serverMajor: 16, databases: 1 }), (e) => e.code === 'CONFIG_INVALID');
  assert.throws(() => new RestoreHarness(undefined, { config: c, runner: s.runner }, { serverMajor: 16, databases: 1 }));
});

test('[mock sql] createDatabase: harness-named scratch database with an ownership marker; only whitelisted SQL; bounded count', async () => {
  const s = fakeServer(); const h = await open(s, { maxDatabases: 2, now: () => new Date('2026-12-06T10:00:00Z') });
  const a = await h.createDatabase();
  assert.match(a.name, /^bikubuy_restore_[0-9a-f]{12}$/); assert.equal(a.runId, a.name.slice(HARNESS_DB_PREFIX.length)); assert.equal(a.createdAt, '2026-12-06T10:00:00.000Z'); assert.ok(Object.isFrozen(a));
  assert.ok(s.dbs.get(a.name).startsWith(OWNERSHIP_COMMENT_PREFIX));
  assert.ok(s.log.some((l) => /TEMPLATE template0$/.test(l.sql)));
  const b = await h.createDatabase(); assert.notEqual(a.name, b.name);
  await assert.rejects(() => h.createDatabase(), (e) => e.code === 'LIMIT_REACHED');
  assert.equal(h.createdCount, 2);
  const env1 = h.libpqEnvFor(a); assert.equal(env1.PGDATABASE, a.name); assert.equal(env1.PGPASSWORD, PW); assert.ok(!('DATABASE_URL' in env1));
  assert.throws(() => h.libpqEnvFor('ecommerce'), (e) => e.code === 'DATABASE_NAME_INVALID');
  assert.throws(() => h.libpqEnvFor('postgres'), (e) => e.code === 'DATABASE_NAME_INVALID');
  assert.throws(() => h.libpqEnvFor('bikubuy_restore_ffffffffffff'), (e) => e.code === 'DATABASE_NAME_INVALID');
  assert.deepEqual((await h.listHarnessDatabases()).map((x) => [x.name, x.ownedByThisInstance]).sort(), [[a.name, true], [b.name, true]].sort());
  assert.equal(JSON.stringify(h).includes(PW), false);
});

test('[mock sql] creation edge cases: name collision with an external database never drops it; a failed COMMENT rolls back only the new database', async () => {
  const s = fakeServer({ extra: { bikubuy_restore_0a0a0a0a0a0a: '' } }); // an EXTERNAL database that happens to use a harness-looking name
  const h = await open(s, { rnd: (n) => Buffer.alloc(n, 0x0a) });
  await assert.rejects(() => h.createDatabase(), (e) => e.code === 'SQL_FAILED');
  assert.deepEqual(s.drops(), []); assert.ok(s.dbs.has('bikubuy_restore_0a0a0a0a0a0a')); assert.equal(h.createdCount, 0);
  await assert.rejects(() => h.dropDatabase('bikubuy_restore_0a0a0a0a0a0a'), (e) => e.code === 'CLEANUP_REFUSED');
  assert.deepEqual(s.drops(), []);

  const s2 = fakeServer(); const h2 = await open(s2); s2.failComment = true;
  await assert.rejects(() => h2.createDatabase(), (e) => e.code === 'SQL_FAILED' && /comment failed/.test(e.message));
  assert.equal(h2.createdCount, 0); assert.equal(s2.drops().length, 1); assert.ok(isHarnessDatabaseName(s2.drops()[0]));
  assert.deepEqual([...s2.dbs.keys()].sort(), ['bikubuy_disposable_marker', 'postgres']);
  const dup = await open(fakeServer(), { rnd: (n) => Buffer.alloc(n, 7) }); await dup.createDatabase();
  await assert.rejects(() => dup.createDatabase(), (e) => e.code === 'DATABASE_NAME_INVALID');
});

test('[mock sql] cleanup can only target databases this harness created: external, protected and forged targets are refused with NO DROP sent', async () => {
  const external = { ecommerce: 'app data', bikubuy_restore_aaaaaaaaaaaa: '', bikubuy_restore_bbbbbbbbbbbb: `${OWNERSHIP_COMMENT_PREFIX}someone-else:bbbbbbbbbbbb` };
  const s = fakeServer({ extra: {} }); const h = await open(s);
  const mine = await h.createDatabase();
  const other = await open(s); // a second harness instance on the same (still clean) server
  // other databases appear later (after the server proof) — an external operator's work
  for (const [k, v] of Object.entries(external)) s.dbs.set(k, v);
  const refusals = ['ecommerce', 'postgres', 'template1', SERVER_MARKER_DATABASE, 'bikubuy_restore_aaaaaaaaaaaa', 'bikubuy_restore_bbbbbbbbbbbb', 'bikubuy_restore_cccccccccccc', 'bikubuy_prod',
    'bikubuy_restore_0123456789ab"; DROP DATABASE ecommerce; --', "bikubuy_restore_0123456789ab'--", '', 'BIKUBUY_RESTORE_AAAAAAAAAAAA', undefined, null, 42, {}, { name: 'ecommerce' }, { name: mine.name }, { ...mine }];
  for (const target of refusals) await assert.rejects(() => h.dropDatabase(target), (e) => e instanceof RestoreEnvError && e.code === 'CLEANUP_REFUSED', inspect(target));
  assert.deepEqual(s.drops(), [], 'no DROP statement may have been sent for any refused target');
  for (const k of Object.keys(external)) assert.ok(s.dbs.has(k), `${k} must still exist`);
  // another harness instance on the same server cannot drop what this one made, and sees it as foreign
  await assert.rejects(() => other.dropDatabase(mine.name), (e) => e.code === 'CLEANUP_REFUSED');
  await assert.rejects(() => other.dropDatabase(mine), (e) => e.code === 'CLEANUP_REFUSED');
  assert.deepEqual((await other.listHarnessDatabases()).filter((x) => x.name === mine.name).map((x) => x.ownedByThisInstance), [false]);
  assert.deepEqual(s.drops(), []);
  // a tampered ownership marker on the server blocks even the owner
  s.dbs.set(mine.name, `${OWNERSHIP_COMMENT_PREFIX}tampered`);
  await assert.rejects(() => h.dropDatabase(mine), (e) => e.code === 'CLEANUP_REFUSED' && /marker/.test(e.message));
  assert.deepEqual(s.drops(), []);
  // an honest drop works, exactly once and only for the owned name
  const t = await h.createDatabase();
  assert.equal(await h.dropDatabase(t), 'DROPPED');
  assert.deepEqual(s.drops(), [t.name]);
  s.dbs.delete(mine.name); assert.equal(await h.dropDatabase(mine.name), 'ALREADY_GONE'); assert.equal(h.createdCount, 0);
  assert.deepEqual(s.drops(), [t.name]);
  assert.ok(s.dbs.has('ecommerce'));
});

test('[mock sql] dropAllCreated drops only registered databases, continues after a failure and never throws', async () => {
  const s = fakeServer(); const h = await open(s, { maxDatabases: 3 });
  const [a, b, c] = [await h.createDatabase(), await h.createDatabase(), await h.createDatabase()];
  s.dbs.set('ecommerce', 'x'); s.dbs.set('bikubuy_restore_eeeeeeeeeeee', '');
  s.dbs.set(b.name, 'tampered');
  const r = await h.dropAllCreated();
  assert.deepEqual(r.dropped.sort(), [a.name, c.name].sort()); assert.deepEqual(r.failed, [{ name: b.name, code: 'CLEANUP_REFUSED' }]);
  assert.deepEqual(s.drops().sort(), [a.name, c.name].sort());
  assert.ok(s.dbs.has('ecommerce') && s.dbs.has('bikubuy_restore_eeeeeeeeeeee') && s.dbs.has(b.name));
  assert.equal(h.createdCount, 1);
});

test('[source] the harness has no way to drop by URL or arbitrary name: the only DROP paths are guarded', () => {
  const src = readFileSync(join(HERE, 'restore-env.harness.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
  const drops = [...src.matchAll(/DROP DATABASE/g)].length;
  assert.equal(drops, 2);
  assert.ok(/async dropDatabase\(db: RestoreDatabase \| string\)/.test(src));
  assert.ok(/this\.created\.get\(name\)/.test(src) && /entry\.token/.test(src));
  assert.ok(!/dropDatabaseByUrl|dropExternal|force\s*:\s*true|resetDatabase|truncate/i.test(src));
});

// ================================================================================================ 6 repo files
test('[static] docker-compose.restore-test.yml is isolated from the working stack', () => {
  const y = read('docker-compose.restore-test.yml');
  const code = y.replace(/^\s*#.*$/gm, '');
  assert.match(code, /^name: bikubuy-restore-test$/m);
  assert.match(code, /"127\.0\.0\.1:55432:5432"/);
  assert.ok(!/(^|[^.\d])0\.0\.0\.0|"5432:5432"|5433/.test(code), 'must not publish on the default or working ports / all interfaces');
  assert.ok(/tmpfs:\s*\n\s*- \/var\/lib\/postgresql\/data/.test(code));
  assert.ok(!/pgdata|backups|redisdata|app-network|external:|env_file|ecommerce|DATABASE_URL/i.test(code), 'must not share volumes/networks/env with the working stack');
  assert.match(code, /POSTGRES_PASSWORD: \$\{RESTORE_TEST_PG_PASSWORD:\?/); assert.ok(!/POSTGRES_PASSWORD:\s*[^$\s]/.test(code), 'no default password');
  assert.match(code, /container_name: bikubuy_restore_test_pg/); assert.match(code, /POSTGRES_DB: postgres/); assert.match(code, /image: postgres:16-alpine/);
  assert.match(code, /10-disposable-marker\.sql:\/docker-entrypoint-initdb\.d\/10-disposable-marker\.sql:ro/);
  const working = read('docker-compose.yml'); assert.ok(!/restore/i.test(working), 'the working compose file is untouched');
  assert.ok(/RESTORE_TEST_NEON_APPROVED_HOST/.test(read('.env.example')), 'production config documents the explicit Neon approval');
});

test('[static] marker SQL, env example and ignore rules agree with the code', () => {
  const sql = read('docker/restore-test/10-disposable-marker.sql');
  assert.ok(sql.includes(`CREATE DATABASE ${SERVER_MARKER_DATABASE};`)); assert.ok(sql.includes(`'${SERVER_MARKER_COMMENT}'`));
  const ex = read('restore-test.env.example');
  const lines = ex.split('\n').filter((l) => /^[A-Z_]+=/.test(l));
  for (const n of [ENV_NAMES.marker, ENV_NAMES.adminUrl, ENV_NAMES.allowedTargets, 'RESTORE_TEST_PG_PASSWORD']) assert.ok(lines.some((l) => l.startsWith(`${n}=`)), n);
  assert.ok(ex.includes(DISPOSABLE_MARKER_VALUE)); assert.ok(!/DATABASE_URL=/.test(ex));
  const e = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).replace(/<[^>]+>/g, 'Throwaway9')]));
  assert.ok(loadRestoreEnvConfig({ PATH: BASE.PATH, ...e }), 'the documented example configuration must itself pass validation');
  assert.match(ex, /<generate-a-new-throwaway-password>/); // a placeholder, not a usable secret
  assert.match(read('.gitignore'), /^restore-test\.env$/m); assert.match(read('.dockerignore'), /^restore-test\.env$/m);
  assert.ok(ADMIN_DB_RE.test('postgres'));
});

test('[static] documentation covers the required sections and the archive facts it relies on', () => {
  const d = read('docs/09DA-restore-environment-and-compatibility.md');
  for (const h of ['Disposable environment architecture', 'Safety controls', 'What each archive contains', 'Required tools and versions', 'Required environment variables', 'PostgreSQL compatibility', 'Extensions and prerequisites', 'What can be validated without restoring', 'What requires an actual disposable restore', 'Known limitations', 'Tests']) assert.ok(d.includes(h), `missing section: ${h}`);
  for (const k of ['DBB-', 'CSVA-', 'pg_dump-custom', 'PGDMP', 'manifest.json', '.integrity.json', 'gen_random_uuid', 'RESTORE_TEST_MARKER', 'bikubuy_disposable_marker', 'not started', '09DB', '09DC']) assert.ok(d.includes(k), `doc must mention ${k}`);
  const pkg = JSON.parse(read('package.json'));
  assert.ok(/restore-env\.test\.mjs/.test(pkg.scripts['test:restore-env'])); assert.ok(/check\.mjs/.test(pkg.scripts['restore-env:check']));
});

test('[static] the claims about the existing formats are true in the code (no format was changed)', () => {
  const util = read('src/modules/db-backup/db-backup.util.ts');
  assert.ok(/BACKUP_FORMAT = 'pg_dump-custom'/.test(util) && /DUMP_FILE_NAME = 'database\.dump'/.test(util) && /'--format=custom'/.test(util));
  const csv = read('src/modules/csv-archive/csv-archive.format.ts') + read('src/modules/csv-archive/csv-archive.engine.ts');
  assert.ok(/CSVA-/.test(csv) || /CSVA-/.test(read('src/modules/csv-archive/csv-archive.storage.ts')));
  const mig = require_migrations();
  assert.equal(mig.extensions, 0, 'no migration creates an extension'); assert.ok(mig.uuid > 0, 'migrations use gen_random_uuid()');
});
function require_migrations() {
  const dir = join(ROOT, 'prisma/migrations'); let extensions = 0; let uuid = 0;
  for (const n of readdirSyncSafe(dir)) { const f = join(dir, n, 'migration.sql'); if (!existsSync(f)) continue; const t = readFileSync(f, 'utf8'); extensions += (t.match(/CREATE\s+EXTENSION/gi) ?? []).length; uuid += (t.match(/gen_random_uuid\(/g) ?? []).length; }
  return { extensions, uuid };
}
import { readdirSync } from 'node:fs';
function readdirSyncSafe(d) { try { return readdirSync(d); } catch { return []; } }

// ================================================================================================ 7 CLI preflight
const runCli = (envObj, args = []) => spawnSync(process.execPath, ['--import', './scripts/lib/register-ts-resolver.mjs', 'scripts/restore-env/check.mjs', ...args], { cwd: ROOT, env: envObj, encoding: 'utf8', timeout: 30000 });
const noLeak = (r) => { for (const bad of [PW, PW_ENC, '127.0.0.1', USER]) assert.ok(!(r.stdout + r.stderr).includes(bad), `CLI leaks ${bad}`); };

test('[real process] CLI preflight refuses without a marker / without the dedicated URL / with working targets, and never prints secrets', () => {
  const run = (e, a) => { const r = runCli(e, a); noLeak(r); return r; };
  let r = run({ PATH: BASE.PATH }); assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).error.code, 'MARKER_MISSING');
  r = run({ PATH: BASE.PATH, [ENV_NAMES.marker]: DISPOSABLE_MARKER_VALUE, DATABASE_URL: `postgresql://u:${PW_ENC}@127.0.0.1:55432/postgres`, [ENV_NAMES.allowedTargets]: '127.0.0.1:55432' }); assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).error.code, 'ADMIN_URL_MISSING');
  r = run({ ...BASE, [ENV_NAMES.adminUrl]: `postgresql://u:${PW_ENC}@127.0.0.1:5433/ecommerce` }); assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).error.code, 'TARGET_DENIED_WORKING');
  r = run({ ...BASE, PATH: '/nonexistent-dir' }); assert.equal(r.status, 1); assert.equal(JSON.parse(r.stdout).error.code, 'TOOL_MISSING'); // tools unavailable: clear failure
  r = run(BASE, ['--bogus']); assert.equal(r.status, 2);
});

test('[real process] CLI preflight succeeds with stub tools and (with --server) proves the server through a REAL child process', () => {
  const dir = join(tmp, 'bin'); writeFileSync(join(tmp, 'mk'), ''); rmSync(join(tmp, 'mk'));
  const mk = (name, body) => { const p = join(tmp, name); writeFileSync(p, body); chmodSync(p, 0o755); return p; };
  const psql = mk('cli-psql', `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "psql (PostgreSQL) 16.4"; exit 0; fi\nfor last; do :; done\ncase "$last" in\n 'SHOW server_version_num') echo 160004;;\n SELECT*) printf 'postgres\\t\\n${SERVER_MARKER_DATABASE}\\t${SERVER_MARKER_COMMENT}\\n';;\nesac\n`);
  const restore = mk('cli-pg_restore', '#!/bin/sh\necho "pg_restore (PostgreSQL) 16.4"\n');
  const e = { ...BASE, [ENV_NAMES.psqlPath]: psql, [ENV_NAMES.pgRestorePath]: restore, DATABASE_URL: 'postgresql://app:appsecret@127.0.0.1:5433/ecommerce' };
  let r = runCli(e); noLeak(r); assert.equal(r.status, 0, r.stdout + r.stderr);
  let o = JSON.parse(r.stdout); assert.equal(o.ok, true); assert.equal(o.tools.psql.version, '16.4'); assert.equal(o.server, undefined);
  r = runCli(e, ['--server']); noLeak(r); assert.equal(r.status, 0, r.stdout + r.stderr);
  o = JSON.parse(r.stdout); assert.deepEqual(o.server, { disposable: true, major: 16, databases: 2 });
  assert.ok(!r.stdout.includes('appsecret'));
  assert.ok(dir);
});

// ================================================================================================ 8 real PostgreSQL (skipped here)
test('[real postgres] create / verify / drop a scratch database on a DISPOSABLE server (skipped unless RESTORE_TEST_* is configured and psql/pg_restore exist)', async (t) => {
  const r = tryLoadRestoreEnvConfig(process.env);
  if (!r.ok) return t.skip(`not configured (${r.code})`);
  const tools = await discoverRestoreTools(r.config);
  if (!tools.ok) return t.skip('psql / pg_restore not available');
  const h = await RestoreHarness.open({ config: r.config, runner: new PsqlRunner(r.config) });
  try {
    const db = await h.createDatabase();
    const rows = await new PsqlRunner(r.config).query(db.name, 'SELECT current_database()');
    assert.equal(rows[0][0], db.name);
    assert.deepEqual((await h.listHarnessDatabases()).filter((x) => x.name === db.name).map((x) => x.ownedByThisInstance), [true]);
    assert.equal(await h.dropDatabase(db), 'DROPPED');
  } finally { await h.dropAllCreated(); }
  assert.equal(h.createdCount, 0);
});
