// PHASE 09DBA — restore execution engine tests. Pure Node: no Nest, no Prisma, NO PostgreSQL unless the [real postgres] test is enabled.
// Run: npm run test:restore-exec
// Labels: [pure] pure functions · [real fs/process + stub] real temp files, real SHA-256, real child processes — the executables are small STUB
//         scripts standing in for pg_restore/psql/pg_dump · [mock sql] the REAL 09DA harness over an in-memory fake catalog (NOT PostgreSQL) ·
//         [source] source-text assertions · [static] repo files · [real postgres] needs a configured disposable server (skipped otherwise).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { DISPOSABLE_MARKER_VALUE, ENV_NAMES, RestoreEnvError, SERVER_MARKER_COMMENT, SERVER_MARKER_DATABASE, loadRestoreEnvConfig, tryLoadRestoreEnvConfig } from '../../common/restore-env/index.ts';
import { DbBackupEngine } from '../db-backup/db-backup.engine.ts';
import { DbBackupStorage } from '../db-backup/db-backup.storage.ts';
import { configFromEnv, newJobRecord } from '../db-backup/db-backup.util.ts';
import { probePgDump, runPgDump } from '../db-backup/db-backup.exec.ts';
import { dbVerifyConfigFromEnv } from '../db-backup/db-backup.verify.ts';
import { FORBIDDEN_FLAGS, PG_RESTORE_OPTION_SET, assertSafeArgs, buildPgRestoreArgs, buildRestoreChildEnv, classifyPgRestoreError, majorOfVersion, sanitizeRestoreStderr } from './db-restore.args.ts';
import { RestoreEnvironmentProvider } from './db-restore.environment.ts';
import { runPgRestore } from './db-restore.exec.ts';
import { DbRestoreRunner, RunnerBusyError, assertBackupEligible } from './db-restore.runner.ts';
import { RestoreRunStore, RestoreStoreError } from './db-restore.store.ts';
import { RestoreRunError, assertConsistentRecord, canTransition, newRestoreRunId, newRestoreRunRecord, parseCleanupRequest, parseStartRequest, publicRestoreView, RESTORE_STATUSES } from './db-restore.types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
const made = [];
const tmp = (p = 'r09dba-') => { const d = mkdtempSync(join(tmpdir(), p)); made.push(d); return d; };
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const sha = (b) => createHash('sha256').update(b).digest('hex');

const PW = 'S3cretPw!x'; const PW_ENC = 'S3cretPw%21x'; const USER = 'rt_user_77';
const SRC_URL = 'postgresql://bikubuy_user:Sup3rS3cret@db.internal.example:5432/ecommerce';
const TOC = (by = '16.4', from = '16.4') => `;\n; Archive created at 2026-12-05 10:00:00 UTC\n;     dbname: ecommerce\n;     TOC Entries: 3\n;     Compression: gzip\n;     Dump Version: 1.14-0\n;     Format: CUSTOM\n${from ? `;     Dumped from database version: ${from}\n` : ''}${by ? `;     Dumped by pg_dump version: ${by}\n` : ''};\n; Selected TOC Entries:\n;\n200; 1259 16401 TABLE public orders bikubuy\n201; 1259 16410 TABLE public users bikubuy\n202; 0 0 TABLE DATA public orders bikubuy\n`;

const OK = 'exit 0';
const FAIL = `echo 'pg_restore: error: could not execute query: ERROR:  relation "orders" already exists' >&2
echo 'DETAIL: Key (email)=(victim@example.com) already exists.' >&2
echo 'Command was: CREATE TABLE x; -- password=hunter2 postgresql://u:pw@h/db' >&2
echo "pg_restore: error: leaked $PGPASSWORD at 127.0.0.1 in /var/backups/secret/database.dump" >&2
exit 1`;
const HANG = 'echo $$ > "$D/pid.txt"\nexec sleep 30';
const KILL = 'kill -9 $$';
const MODIFY = 'for a in "$@"; do F="$a"; done\nchmod u+w "$F" 2>/dev/null\necho more >> "$F"\nexit 0';

/** STUB standing in for pg_restore: --version, --list (TOC), and a restore invocation that logs argv/env/cwd next to itself, then runs `body`. */
function stubs(dir, { body = OK, version = '16.4', toc = TOC(), listFails = false } = {}) {
  const pr = join(dir, 'pg_restore');
  writeFileSync(pr, `#!/bin/sh
D="${dir}"
if [ "$1" = "--version" ]; then echo "pg_restore (PostgreSQL) ${version}"; exit 0; fi
if [ "$1" = "--list" ]; then ${listFails ? 'echo "pg_restore: error: could not read from input file: end of file" >&2; exit 1' : `cat <<'EOF'\n${toc}EOF\nexit 0`}; fi
printf '%s\\n' "$@" > "$D/restore-argv.txt"
env > "$D/restore-env.txt"
pwd > "$D/restore-cwd.txt"
echo run >> "$D/restore-count.txt"
${body}
`);
  chmodSync(pr, 0o755);
  const ps = join(dir, 'psql'); writeFileSync(ps, '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "psql (PostgreSQL) 16.4"; exit 0; fi\nexit 1\n'); chmodSync(ps, 0o755);
  const pd = join(dir, 'pg_dump'); writeFileSync(pd, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 16.4"; exit 0; fi\nOUT=""\nfor a in "$@"; do case "$a" in --file=*) OUT="\${a#--file=}";; esac; done\nprintf 'PGDMP\\001\\016\\000fake-custom-archive-bytes-for-tests' > "$OUT"\nexit 0\n`); chmodSync(pd, 0o755);
  return { pr, ps, pd };
}
const rd = (dir, f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);

// fake server: the REAL 09DA harness talks to this in-memory catalog (NOT PostgreSQL) ----------------------------------------------------------
const ALLOWED_SQL = [
  /^SHOW server_version_num$/, /^SELECT datname, coalesce\(shobj_description\(oid, 'pg_database'\), ''\) FROM pg_database WHERE NOT datistemplate ORDER BY datname$/,
  /^CREATE DATABASE "bikubuy_restore_[0-9a-f]{12}" TEMPLATE template0$/, /^COMMENT ON DATABASE "bikubuy_restore_[0-9a-f]{12}" IS 'bikubuy-restore-harness:[0-9a-f]{16}:[0-9a-f]{12}'$/,
  /^SELECT coalesce\(shobj_description\(oid, 'pg_database'\), ''\) FROM pg_database WHERE datname = 'bikubuy_restore_[0-9a-f]{12}'$/, /^DROP DATABASE "bikubuy_restore_[0-9a-f]{12}" WITH \(FORCE\)$/,
];
function fakeServer({ version = '160004', extra = {}, marker = true, failCreate = false, failDrop = false } = {}) {
  const dbs = new Map([['postgres', '']]);
  if (marker) dbs.set(SERVER_MARKER_DATABASE, SERVER_MARKER_COMMENT);
  for (const [k, v] of Object.entries(extra)) dbs.set(k, v);
  const st = { dbs, log: [] };
  st.runner = { async query(database, sql) {
    st.log.push({ database, sql });
    assert.ok(ALLOWED_SQL.some((re) => re.test(sql)), `unexpected SQL sent: ${sql}`);
    assert.equal(database, 'postgres');
    let m;
    if (sql === 'SHOW server_version_num') return [[version]];
    if (/FROM pg_database WHERE NOT datistemplate/.test(sql)) return [...dbs].map(([n, c]) => [n, c]);
    if ((m = /^CREATE DATABASE "([^"]+)"/.exec(sql))) { if (failCreate) throw new RestoreEnvError('SQL_FAILED', 'create failed'); if (dbs.has(m[1])) throw new RestoreEnvError('SQL_FAILED', 'exists'); dbs.set(m[1], ''); return []; }
    if ((m = /^COMMENT ON DATABASE "([^"]+)" IS '([^']*)'$/.exec(sql))) { dbs.set(m[1], m[2]); return []; }
    if ((m = /WHERE datname = '([^']+)'$/.exec(sql))) return dbs.has(m[1]) ? [[dbs.get(m[1])]] : [];
    if ((m = /^DROP DATABASE "([^"]+)" WITH \(FORCE\)$/.exec(sql))) { if (failDrop) throw new RestoreEnvError('SQL_FAILED', 'drop failed'); dbs.delete(m[1]); return []; }
    throw new Error('unreachable');
  } };
  st.drops = () => st.log.filter((l) => l.sql.startsWith('DROP')).map((l) => /"([^"]+)"/.exec(l.sql)[1]);
  st.creates = () => st.log.filter((l) => l.sql.startsWith('CREATE')).map((l) => /"([^"]+)"/.exec(l.sql)[1]);
  st.scratch = () => [...dbs.keys()].filter((n) => /^bikubuy_restore_[0-9a-f]{12}$/.test(n));
  return st;
}
let ctr = 1; const rnd = (n) => Buffer.alloc(n, ctr++ % 250);

// real 09B backup (stub pg_dump) ----------------------------------------------------------------------------------------------------------------
async function backup(bin) {
  const root = tmp('r09dba-root-'); const storage = new DbBackupStorage(root); const s = stubs(bin);
  const cfg = { ...configFromEnv({}), pgDumpPath: s.pd, minFreeBytes: 0, staleAfterMs: 120000 };
  const engine = new DbBackupEngine({ storage, cfg, now: () => new Date(), sourceUrl: () => SRC_URL, environment: 'test', probeTool: (env) => probePgDump(s.pd, env), serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 1234 }), runDump: (r) => runPgDump(r), onEvent: () => {}, baseEnv: { PATH: process.env.PATH } });
  const rec = await engine.enqueue('admin-1'); await engine.idle();
  return { root, storage, id: rec.id, dumpPath: storage.dumpPathOf(rec.id), jobPath: storage.jobPathOf(rec.id), manifestPath: storage.manifestPathOf(rec.id) };
}
const snapshot = (fx) => {
  const out = {}; const walk = (d) => { for (const n of readdirSync(d).sort()) { if (n.startsWith('.restore-rehearsal') || n.startsWith('.verification') || n === '.work') continue; const p = join(d, n); const st = lstatSync(p); if (st.isDirectory()) walk(p); else out[p.slice(fx.root.length)] = `${st.size}:${st.mtimeMs}:${st.mode}:${sha(readFileSync(p))}`; } };
  walk(fx.root); return out;
};
const baseEnv = (bin, o = {}) => { const e = { PATH: process.env.PATH, [ENV_NAMES.marker]: DISPOSABLE_MARKER_VALUE, [ENV_NAMES.adminUrl]: `postgresql://${USER}:${PW_ENC}@127.0.0.1:55432/postgres`, [ENV_NAMES.allowedTargets]: '127.0.0.1:55432', [ENV_NAMES.psqlPath]: join(bin, 'psql'), [ENV_NAMES.pgRestorePath]: join(bin, 'pg_restore'), ...o }; for (const k of Object.keys(e)) if (e[k] === undefined) delete e[k]; return e; };

/** everything wired with the real engine, the real harness, the real store and real child processes */
async function rig(o = {}) {
  const bin = tmp('r09dba-bin-'); const fx = await backup(bin); const s = stubs(bin, o.stub ?? {});
  const server = fakeServer(o.server); const spawnLog = []; const events = []; const logs = [];
  const spy = (file, args, opts) => { spawnLog.push({ file, args, opts }); return spawn(file, args, opts); };
  const envObj = baseEnv(bin, o.env ?? {});
  const provider = new RestoreEnvironmentProvider({ env: () => envObj, spawnFn: spy, sqlRunner: () => server.runner, harnessOptions: { rnd } });
  const store = new RestoreRunStore(join(fx.root, '.restore-rehearsal'));
  const openEnvironment = async () => { const e = await provider.open(); if (o.timeoutMs) e.config.timeoutMs = o.timeoutMs; return e; };
  const mk = () => new DbRestoreRunner({ store, storage: fx.storage, openEnvironment, verifyCfg: { ...dbVerifyConfigFromEnv({}), killGraceMs: 100 }, cfg: { heartbeatMs: 100, killGraceMs: 100, staleAfterMs: 120000, ...(o.cfg ?? {}) }, spawnFn: spy, baseEnv: { PATH: process.env.PATH, DATABASE_URL: SRC_URL, PGPASSWORD: 'parent-secret' }, onEvent: (e) => events.push(`${e.type}:${e.run.status}`), log: { warn: (m) => logs.push(m), error: (m) => logs.push(m) } });
  const r = { bin, fx, s, server, spawnLog, events, logs, envObj, provider, store, openEnvironment, runner: mk(), mk };
  r.restoreCalls = () => spawnLog.filter((c) => c.args.some((a) => a.startsWith('--dbname=')));
  r.run = async (opts = {}) => { const rec = await r.runner.start(fx.id, 'admin-1', opts); await r.runner.idle(); return r.store.readRun(rec.runId); };
  return r;
}
const leakScan = (r, texts) => {
  const bad = [PW, PW_ENC, USER, '127.0.0.1', 'hunter2', 'victim@example.com', 'postgresql://', 'Sup3rS3cret', 'parent-secret', r.fx.root, r.bin, tmpdir()];
  for (const t of texts) for (const b of bad) assert.ok(!String(t).includes(b), `leaks ${b}: ${String(t).slice(0, 300)}`);
};
const noWork = (r) => { assert.equal(r.restoreCalls().length, 0, 'pg_restore must not have been started'); assert.deepEqual(r.server.creates(), [], 'no CREATE DATABASE'); assert.deepEqual(r.server.drops(), [], 'no DROP DATABASE'); };

// ================================================================================================ [pure]
const CFG = () => loadRestoreEnvConfig({ PATH: '/usr/bin', [ENV_NAMES.marker]: DISPOSABLE_MARKER_VALUE, [ENV_NAMES.adminUrl]: `postgresql://${USER}:${PW_ENC}@127.0.0.1:55432/postgres`, [ENV_NAMES.allowedTargets]: '127.0.0.1:55432' });
const SCRATCH = 'bikubuy_restore_0a1b2c3d4e5f';
const ARCHIVE = '/var/backups/bikubuy/db-backup/2026/12/DBB-20261205-ABCDEF/database.dump';

test('[pure] pg_restore arguments: the exact, conservative option set; only the harness scratch database; archive last', () => {
  const inv = buildPgRestoreArgs(CFG(), SCRATCH, ARCHIVE);
  assert.deepEqual(inv.args, ['--format=custom', `--dbname=${SCRATCH}`, '--single-transaction', '--exit-on-error', '--no-owner', '--no-acl', '--no-tablespaces', '--no-subscriptions', '--no-password', ARCHIVE]);
  for (const f of FORBIDDEN_FLAGS) assert.ok(!inv.args.some((a) => a.split('=')[0] === f), `forbidden flag ${f}`);
  for (const f of ['--clean', '--if-exists', '--create', '--jobs']) assert.ok(!inv.args.includes(f));
  assert.deepEqual(inv.recorded.args, ['--format=custom', '--dbname=<scratch-database>', '--single-transaction', '--exit-on-error', '--no-owner', '--no-acl', '--no-tablespaces', '--no-subscriptions', '--no-password', '<archive>']);
  assert.match(inv.recorded.ownership, /NOT RESTORED/); assert.match(inv.recorded.acl, /NOT RESTORED/);
  assert.equal(inv.recorded.parallel, false); assert.equal(inv.recorded.clean, false);
  assert.equal(PG_RESTORE_OPTION_SET.noOwner, true); assert.equal(PG_RESTORE_OPTION_SET.parallel, false);
  assert.ok(!JSON.stringify(inv.recorded).includes('/var/backups'), 'the record never carries a path');
  assert.doesNotThrow(() => assertSafeArgs(inv.args, SCRATCH));
  assert.throws(() => assertSafeArgs([...inv.args.slice(0, -1), '--clean', ARCHIVE], SCRATCH), RestoreRunError);
});

test('[pure] preserved owner and ACL restore mode is explicit, safe, and still excludes destructive flags', () => {
  const inv = buildPgRestoreArgs(CFG(), SCRATCH, ARCHIVE, { preserveRolesOwnershipAcl: true });
  assert.deepEqual(inv.args, ['--format=custom', `--dbname=${SCRATCH}`, '--single-transaction', '--exit-on-error', '--no-tablespaces', '--no-subscriptions', '--no-password', ARCHIVE]);
  assert.doesNotThrow(() => assertSafeArgs(inv.args, SCRATCH));
  assert.match(inv.recorded.ownership, /PRESERVED/); assert.match(inv.recorded.acl, /PRESERVED/);
  assert.ok(!inv.args.includes('--clean') && !inv.args.includes('--if-exists') && !inv.args.includes('--create'));
});

test('[pure] working, production, unknown and malformed targets are refused when building the arguments', () => {
  for (const bad of ['ecommerce', 'Ecommerce_Backup', 'postgres', 'bikubuy_prod', 'production', 'live', 'staging_db', 'mydb', 'template1', SERVER_MARKER_DATABASE, '', null, undefined, 42, {},
    'bikubuy_restore_0A1B2C3D4E5F', 'bikubuy_restore_0a1b2c3d4e5', 'bikubuy_restore_0a1b2c3d4e5f0', 'bikubuy_restore_0a1b2c3d4e5f"; DROP DATABASE x; --', `${SCRATCH} host=evil`, `postgresql://u:p@h/${SCRATCH}`, '-d', '--dbname=ecommerce']) {
    assert.throws(() => buildPgRestoreArgs(CFG(), bad, ARCHIVE), (e) => e instanceof RestoreRunError && e.code === 'TARGET_REFUSED', `accepted ${String(bad)}`);
  }
  for (const badPath of ['', 'relative/database.dump', '/x/other.file', '/x/database.dump\n--clean', null]) assert.throws(() => buildPgRestoreArgs(CFG(), SCRATCH, badPath), RestoreRunError);
});

test('[pure] child environment: only harness-issued libpq variables; DATABASE_URL and unknown keys refused; PGDATABASE must be the scratch database', () => {
  const lib = { PATH: '/usr/bin', LANG: 'C', PGHOST: 'h', PGPORT: '1', PGUSER: 'u', PGPASSWORD: 'p', PGDATABASE: SCRATCH, PGCONNECT_TIMEOUT: '15', PGAPPNAME: 'x' };
  const env = buildRestoreChildEnv(lib, SCRATCH, '/w'); assert.equal(env.TMPDIR, '/w'); assert.equal(env.PGDATABASE, SCRATCH); assert.equal(env.PGAPPNAME, 'bikubuy-restore-rehearsal');
  for (const k of ['DATABASE_URL', 'PGSERVICE', 'PGPASSFILE', 'HOME', 'JWT_SECRET', 'PGOPTIONS']) assert.throws(() => buildRestoreChildEnv({ ...lib, [k]: 'x' }, SCRATCH, '/w'), RestoreRunError, k);
  assert.throws(() => buildRestoreChildEnv({ ...lib, PGDATABASE: 'ecommerce' }, SCRATCH, '/w'), RestoreRunError);
  assert.throws(() => buildRestoreChildEnv({ ...lib, PGHOST: '' }, SCRATCH, '/w'), RestoreRunError);
});

test('[pure] diagnostics: only pg_restore messages survive; data, credentials, URLs and paths are removed; errors are classified', () => {
  const raw = ['pg_restore: connecting to database for restore', 'pg_restore: error: could not execute query: ERROR:  duplicate key value violates unique constraint "users_email_key"', 'DETAIL:  Key (email)=(victim@example.com) already exists.', 'CONTEXT:  COPY users, line 3: "victim@example.com\t$2b$10$hash"',
    'Command was: INSERT INTO t VALUES (\'secret-value\')', 'pg_restore: error: invalid input syntax for type integer: "SECRET-ROW-VALUE"', `pg_restore: error: password=hunter2 postgresql://u:pw@h/db ${PW} /var/backups/x/database.dump`, 'some random line'].join('\n');
  const out = sanitizeRestoreStderr(raw, [PW]).join('\n');
  for (const bad of ['victim@example.com', '$2b$10', 'secret-value', 'SECRET-ROW-VALUE', 'hunter2', 'postgresql://', PW, '/var/backups', 'random line', 'DETAIL', 'CONTEXT']) assert.ok(!out.includes(bad), `kept ${bad}`);
  assert.ok(/duplicate key/.test(out));
  assert.equal(classifyPgRestoreError('pg_restore: error: role "bikubuy_user" does not exist').errorClass, 'ROLE_MISSING');
  assert.equal(classifyPgRestoreError('FATAL:  password authentication failed for user').errorClass, 'AUTHENTICATION');
  assert.equal(classifyPgRestoreError('relation "x" already exists').errorClass, 'OBJECT_EXISTS');
  assert.equal(classifyPgRestoreError('???').errorClass, 'UNKNOWN');
  assert.equal(majorOfVersion('16.4 (Debian 16.4-1)'), 16); assert.equal(majorOfVersion(null), null);
  assert.ok(sanitizeRestoreStderr('pg_restore: error: x\n'.repeat(50)).length <= 8);
});

test('[pure] a request can only name a backup: no database, URL, host, path or tool option is accepted', () => {
  assert.deepEqual(parseStartRequest({ backupId: 'DBB-20261205-ABCDEF', confirm: true }), { backupId: 'DBB-20261205-ABCDEF', retainDatabase: false });
  assert.equal(parseStartRequest({ backupId: 'DBB-20261205-ABCDEF', confirm: true, retainDatabase: true }).retainDatabase, true);
  for (const extra of ['databaseUrl', 'database', 'dbname', 'url', 'target', 'host', 'port', 'user', 'password', 'path', 'archivePath', 'args', 'options', 'clean', 'jobs', 'DATABASE_URL', 'x-y']) {
    assert.throws(() => parseStartRequest({ backupId: 'DBB-20261205-ABCDEF', confirm: true, [extra]: 'ecommerce' }), (e) => e instanceof RestoreRunError && e.code === 'REQUEST_INVALID', extra);
  }
  assert.throws(() => parseStartRequest({ backupId: 'DBB-20261205-ABCDEF' }), (e) => e.code === 'CONFIRMATION_REQUIRED');
  assert.throws(() => parseStartRequest({ backupId: 'DBB-20261205-ABCDEF', confirm: 'true' }), (e) => e.code === 'CONFIRMATION_REQUIRED');
  for (const id of ['../../etc/passwd', 'DBB-2026-1', '', 5, null, 'dbb-20261205-abcdef', 'ecommerce']) assert.throws(() => parseStartRequest({ backupId: id, confirm: true }), (e) => e.code === 'REQUEST_INVALID');
  for (const b of [null, [], 'x', 5]) assert.throws(() => parseStartRequest(b), RestoreRunError);
  assert.throws(() => parseStartRequest({ backupId: 'DBB-20261205-ABCDEF', confirm: true, retainDatabase: 'yes' }), RestoreRunError);
  assert.doesNotThrow(() => parseCleanupRequest({ confirm: true })); assert.throws(() => parseCleanupRequest({ confirm: true, database: 'ecommerce' }), RestoreRunError); assert.throws(() => parseCleanupRequest({}), RestoreRunError);
});

test('[pure] lifecycle and consistency guard: an interrupted or failed run can never become COMPLETED; validation is never claimed', () => {
  assert.deepEqual([...RESTORE_STATUSES], ['QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'INTERRUPTED', 'CLEANUP_PENDING', 'CLEANED']);
  const ok = [['QUEUED', 'RUNNING'], ['RUNNING', 'COMPLETED'], ['RUNNING', 'FAILED'], ['RUNNING', 'INTERRUPTED'], ['COMPLETED', 'CLEANUP_PENDING'], ['FAILED', 'CLEANUP_PENDING'], ['INTERRUPTED', 'CLEANUP_PENDING'], ['CLEANUP_PENDING', 'CLEANED']];
  for (const [a, b] of ok) assert.ok(canTransition(a, b), `${a}->${b}`);
  for (const [a, b] of [['INTERRUPTED', 'COMPLETED'], ['FAILED', 'COMPLETED'], ['INTERRUPTED', 'RUNNING'], ['CLEANED', 'RUNNING'], ['CLEANED', 'CLEANUP_PENDING'], ['COMPLETED', 'CLEANED'], ['QUEUED', 'COMPLETED'], ['FAILED', 'RUNNING'], ['RUNNING', 'CLEANED']]) assert.ok(!canTransition(a, b), `${a}->${b}`);
  const base = newRestoreRunRecord({ runId: 'RST-20261205-AABBCCDD', backupId: 'DBB-20261205-ABCDEF', requestedBy: 'u', retainDatabase: false, now: new Date() });
  assert.doesNotThrow(() => assertConsistentRecord(base));
  const completed = { ...base, status: 'COMPLETED', executionOutcome: 'COMPLETED', scratch: { name: SCRATCH, state: 'PRESENT', createdAt: 'x', droppedAt: null }, verification: { outcome: 'VERIFIED', failureCodes: [] }, execution: { exitCode: 0, signal: null, timedOut: false } };
  assert.doesNotThrow(() => assertConsistentRecord(completed));
  for (const mut of [{ execution: { exitCode: 1, signal: null, timedOut: false } }, { execution: { exitCode: 0, signal: 'SIGTERM', timedOut: false } }, { execution: { exitCode: 0, signal: null, timedOut: true } }, { execution: null }, { failureCode: 'PG_RESTORE_FAILED' }, { interruptedReason: 'x' }, { verification: null },
    { scratch: { name: null, state: 'NOT_CREATED' } }, { scratch: { name: 'ecommerce', state: 'PRESENT' } }, { validation: { performed: true, note: '' } }]) assert.throws(() => assertConsistentRecord({ ...completed, ...mut }), /inconsistent/, JSON.stringify(mut));
  assert.throws(() => assertConsistentRecord({ ...completed, status: 'INTERRUPTED' }), /inconsistent/);
  assert.throws(() => assertConsistentRecord({ ...base, status: 'INTERRUPTED', executionOutcome: 'COMPLETED' }), /inconsistent/);
  assert.throws(() => assertConsistentRecord({ ...base, status: 'RUNNING', executionOutcome: 'COMPLETED' }), /inconsistent/);
  const v = publicRestoreView(completed); assert.equal(v.validated, false); assert.equal(v.recoveryReady, false); assert.equal(v.executionOnly, true); assert.match(v.summary, /NOT been validated/);
  assert.match(newRestoreRunId(new Date('2026-12-05T00:00:00Z'), (n) => Buffer.alloc(n, 0xab)), /^RST-20261205-ABABABAB$/);
});

// ================================================================================================ [real fs/process + stub + mock sql]
test('[real fs/process + stub + mock sql] a valid, verified backup restores into a harness scratch database: COMPLETED, executionOnly, original untouched', async () => {
  const r = await rig(); const before = snapshot(r.fx);
  const rec = await r.run({ retainDatabase: true });
  assert.equal(rec.status, 'COMPLETED'); assert.equal(rec.executionOutcome, 'COMPLETED'); assert.equal(rec.stage, 'FINISHED');
  assert.equal(rec.verification.outcome, 'VERIFIED'); assert.equal(rec.verification.checksumSha256, sha(readFileSync(r.fx.dumpPath))); assert.equal(rec.verification.tocEntries, 3);
  assert.equal(rec.compatibility.verdict, 'COMPATIBLE'); assert.equal(rec.execution.exitCode, 0); assert.equal(rec.execution.timedOut, false);
  assert.equal(rec.scratch.state, 'PRESENT'); assert.match(rec.scratch.name, /^bikubuy_restore_[0-9a-f]{12}$/);
  assert.equal(rec.validation.performed, false); const v = publicRestoreView(rec); assert.equal(v.validated, false); assert.equal(v.recoveryReady, false);
  // the exact argv, no shell
  const calls = r.restoreCalls(); assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.shell, false); assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe']); assert.equal(calls[0].file, r.s.pr);
  assert.deepEqual(calls[0].args, ['--format=custom', `--dbname=${rec.scratch.name}`, '--single-transaction', '--exit-on-error', '--no-owner', '--no-acl', '--no-tablespaces', '--no-subscriptions', '--no-password', r.fx.dumpPath]);
  assert.deepEqual(rd(r.bin, 'restore-argv.txt').trim().split('\n'), calls[0].args);
  for (const c of r.spawnLog) assert.equal(c.opts.shell, false);
  // the child environment: harness-issued libpq variables, nothing from the parent
  const env = rd(r.bin, 'restore-env.txt');
  assert.match(env, new RegExp(`^PGDATABASE=${rec.scratch.name}$`, 'm')); assert.match(env, /^PGHOST=127\.0\.0\.1$/m); assert.match(env, /^PGPORT=55432$/m); assert.match(env, new RegExp(`^PGPASSWORD=${PW.replace(/[!]/g, '\\!')}$`, 'm'));
  for (const bad of ['DATABASE_URL', 'parent-secret', 'Sup3rS3cret', 'ecommerce', 'db.internal.example', 'PGSERVICE', 'PGPASSFILE', 'JWT_SECRET']) assert.ok(!env.includes(bad), `child env leaks ${bad}`);
  assert.ok(!r.events.includes('failed:FAILED')); assert.deepEqual(r.events, ['started:QUEUED', 'completed:COMPLETED']);
  // only whitelisted SQL, only against the one scratch database
  assert.deepEqual(r.server.creates(), [rec.scratch.name]); assert.deepEqual(r.server.drops(), []);
  assert.deepEqual(r.server.scratch(), [rec.scratch.name]);
  // the original backup is unchanged
  assert.deepEqual(snapshot(r.fx), before);
  leakScan(r, [readFileSync(r.store.workDirOf ? join(r.fx.root, '.restore-rehearsal', 'runs', `${rec.runId}.json`) : '', 'utf8'), JSON.stringify(v), r.events.join(), r.logs.join()]);
  assert.ok(!existsSync(r.store.workDirOf(rec.runId)), 'the private work folder is removed');
});

test('[real fs/process + stub + mock sql] default policy: the scratch database is dropped when the execution ends (COMPLETED -> CLEANUP_PENDING -> CLEANED)', async () => {
  const r = await rig(); const rec = await r.run();
  assert.equal(rec.status, 'CLEANED'); assert.equal(rec.executionOutcome, 'COMPLETED', 'cleanup does not rewrite the execution result'); assert.equal(rec.scratch.state, 'DROPPED');
  assert.deepEqual(r.server.drops(), r.server.creates()); assert.deepEqual(r.server.scratch(), []);
  assert.deepEqual(r.events, ['started:QUEUED', 'completed:COMPLETED', 'cleanup_pending:CLEANUP_PENDING', 'cleaned:CLEANED']);
  assert.equal(rec.cleanup.attempts, 1); assert.ok(rec.cleanup.cleanedAt);
});

test('[real fs/process + stub] missing, malformed, incomplete and legacy (no checksum) backups are rejected before anything starts', async () => {
  const r = await rig();
  await assert.rejects(r.runner.start('DBB-20260101-ABCDEF', 'a'), (e) => e instanceof RestoreRunError && e.code === 'BACKUP_NOT_FOUND');
  for (const id of ['../x', 'ecommerce', '', 'DBB-1']) await assert.rejects(r.runner.start(id, 'a'), (e) => e instanceof RestoreRunError && e.code === 'REQUEST_INVALID');
  // incomplete: a QUEUED / FAILED / RUNNING job record is not a backup
  for (const [status, id] of [['QUEUED', 'DBB-20261206-AAAAAA'], ['RUNNING', 'DBB-20261206-BBBBBB'], ['FAILED', 'DBB-20261206-CCCCCC']]) {
    await r.fx.storage.createJob({ ...newJobRecord({ id, now: new Date(), database: 'ecommerce', environment: 'test', requestedBy: 'a' }), status });
    await assert.rejects(r.runner.start(id, 'a'), (e) => e.code === 'BACKUP_NOT_COMPLETE', status);
  }
  // COMPLETED flag without complete:true
  const j = JSON.parse(readFileSync(r.fx.jobPath, 'utf8')); j.complete = false; chmodSync(r.fx.jobPath, 0o644); writeFileSync(r.fx.jobPath, JSON.stringify(j));
  await assert.rejects(r.runner.start(r.fx.id, 'a'), (e) => e.code === 'BACKUP_NOT_COMPLETE');
  j.complete = true; j.integrity = { checksum: false, verified: false, note: 'legacy' }; writeFileSync(r.fx.jobPath, JSON.stringify(j));
  await assert.rejects(r.runner.start(r.fx.id, 'a'), (e) => e.code === 'BACKUP_NOT_CHECKSUMMED');
  assert.equal((await r.store.listRuns(1, 10)).total, 0, 'no run was created'); noWork(r); assert.equal(r.spawnLog.length, 0);
});

test('[real fs/process + stub + mock sql] failed verification stops the run before any scratch database exists (checksum mismatch, damaged TOC, missing file, wrong format)', async () => {
  // checksum mismatch although the size is unchanged
  let r = await rig(); let buf = readFileSync(r.fx.dumpPath); buf[buf.length - 3] ^= 0xff; chmodSync(r.fx.dumpPath, 0o644); writeFileSync(r.fx.dumpPath, buf);
  let rec = await r.run(); assert.equal(rec.status, 'FAILED'); assert.equal(rec.failureCode, 'VERIFICATION_FAILED'); assert.ok(rec.verification.failureCodes.includes('CHECKSUM_MISMATCH')); assert.equal(rec.scratch.state, 'NOT_CREATED'); noWork(r);
  // pg_restore --list fails
  r = await rig({ stub: { listFails: true } }); rec = await r.run(); assert.equal(rec.failureCode, 'VERIFICATION_FAILED'); noWork(r);
  // file removed after the record was made
  r = await rig(); rmSync(r.fx.dumpPath); await assert.rejects(r.runner.start(r.fx.id, 'a'), (e) => e.code === 'BACKUP_NOT_FOUND'); noWork(r);
  // not a custom-format header
  r = await rig(); const b2 = readFileSync(r.fx.dumpPath); b2[0] = 0x58; chmodSync(r.fx.dumpPath, 0o644); writeFileSync(r.fx.dumpPath, b2);
  rec = await r.run(); assert.equal(rec.failureCode, 'VERIFICATION_FAILED'); noWork(r);
  assert.ok(['FAILED'].includes(rec.status) && rec.executionOutcome === 'FAILED');
});

test('[real fs/process + stub + mock sql] unsafe environments are refused with nothing executed: working ecommerce, production, unknown target, missing marker, no DATABASE_URL fallback', async () => {
  const cases = [
    ['working ecommerce database', { [ENV_NAMES.adminUrl]: `postgresql://${USER}:${PW_ENC}@127.0.0.1:55432/ecommerce` }, 'TARGET_DENIED_WORKING'],
    ['working compose port 5433', { [ENV_NAMES.adminUrl]: `postgresql://${USER}:${PW_ENC}@127.0.0.1:5433/postgres`, [ENV_NAMES.allowedTargets]: '127.0.0.1:55432' }, 'TARGET_DENIED_WORKING'],
    ['production database name', { [ENV_NAMES.adminUrl]: `postgresql://${USER}:${PW_ENC}@127.0.0.1:55432/bikubuy_prod` }, 'TARGET_DENIED_PRODUCTION'],
    ['managed cloud host', { [ENV_NAMES.adminUrl]: `postgresql://${USER}:${PW_ENC}@ep-x.us-east-2.aws.neon.tech:5432/postgres`, [ENV_NAMES.allowedTargets]: '127.0.0.1:55432' }, 'TARGET_DENIED_PRODUCTION'],
    ['unknown target (not allowlisted)', { [ENV_NAMES.adminUrl]: `postgresql://${USER}:${PW_ENC}@10.9.8.7:6000/postgres` }, 'TARGET_NOT_ALLOWLISTED'],
    ['missing marker', { [ENV_NAMES.marker]: undefined }, 'MARKER_MISSING'],
    ['wrong marker', { [ENV_NAMES.marker]: 'yes' }, 'MARKER_INVALID'],
    ['no dedicated URL and DATABASE_URL set (no fallback)', { [ENV_NAMES.adminUrl]: undefined, DATABASE_URL: 'postgresql://u:p@127.0.0.1:55432/postgres' }, 'ADMIN_URL_MISSING'],
    ['same server as the application', { DATABASE_URL: 'postgresql://app:pw@127.0.0.1:55432/ecommerce' }, 'TARGET_SAME_SERVER_AS_APP'],
  ];
  for (const [name, env, code] of cases) {
    const r = await rig({ env }); const rec = await r.run();
    assert.equal(rec.status, 'FAILED', name); assert.equal(rec.failureCode, 'ENVIRONMENT_NOT_SAFE', name); assert.ok(rec.failureMessage.startsWith(`${code}:`), `${name}: ${rec.failureMessage}`);
    assert.equal(r.server.log.length, 0, `${name}: no SQL at all`); assert.equal(r.spawnLog.length, 0, `${name}: no process at all`); noWork(r);
    assert.equal(rec.scratch.state, 'NOT_CREATED'); leakScan(r, [JSON.stringify(publicRestoreView(rec)), r.logs.join()]);
  }
});

test('[real fs/process + stub + mock sql] a server that is not provably disposable is refused (no marker database, hosts a working database); tools missing', async () => {
  let r = await rig({ server: { marker: false } }); let rec = await r.run(); assert.match(rec.failureMessage, /^SERVER_MARKER_MISSING:/); assert.deepEqual(r.server.creates(), []); noWork(r);
  r = await rig({ server: { extra: { ecommerce: '' } } }); rec = await r.run(); assert.match(rec.failureMessage, /^SERVER_HOSTS_WORKING_DB:/); noWork(r);
  r = await rig({ server: { version: '120005' } }); rec = await r.run(); assert.match(rec.failureMessage, /^VERSION_INCOMPATIBLE:/); noWork(r);
  r = await rig({ env: { [ENV_NAMES.pgRestorePath]: '/nonexistent/pg_restore' } }); rec = await r.run(); assert.equal(rec.failureCode, 'TOOLS_UNAVAILABLE'); assert.equal(r.server.log.length, 0); noWork(r);
});

test('[real fs/process + stub + mock sql] compatibility is enforced: older pg_restore than the archive tool, or unknown versions, never restore', async () => {
  let r = await rig({ stub: { version: '15.4' } }); let rec = await r.run(); assert.equal(rec.failureCode, 'COMPATIBILITY_BLOCKED'); assert.equal(rec.compatibility.verdict, 'INCOMPATIBLE'); noWork(r);
  r = await rig({ stub: { toc: TOC('', '') } }); rec = await r.run(); assert.equal(rec.failureCode, 'COMPATIBILITY_INCONCLUSIVE'); noWork(r);
  r = await rig({ server: { version: '170002' } }); rec = await r.run({ retainDatabase: false }); assert.equal(rec.executionOutcome, 'COMPLETED'); assert.equal(rec.compatibility.verdict, 'COMPATIBLE_WITH_WARNINGS');
});

test('[real fs/process + stub + mock sql] the restore uses only the validated harness handle: every statement and the child target the same harness database', async () => {
  const r = await rig(); const rec = await r.run({ retainDatabase: true }); const name = rec.scratch.name;
  for (const l of r.server.log) { assert.equal(l.database, 'postgres'); assert.ok(!/ecommerce/.test(l.sql)); if (/DATABASE/.test(l.sql) && !/pg_database/.test(l.sql)) assert.ok(l.sql.includes(`"${name}"`), l.sql); }
  assert.deepEqual(r.restoreCalls().map((c) => c.args.find((a) => a.startsWith('--dbname='))), [`--dbname=${name}`]);
  assert.match(rd(r.bin, 'restore-env.txt'), new RegExp(`^PGDATABASE=${name}$`, 'm'));
  assert.equal(r.runner.hasHandle(rec.runId), true);
});

test('[real fs/process + stub + mock sql] non-zero pg_restore exit is FAILED (never retried); diagnostics are sanitised; the scratch database is removed', async () => {
  const r = await rig({ stub: { body: FAIL } }); const before = snapshot(r.fx); const rec = await r.run();
  assert.equal(rec.executionOutcome, 'FAILED'); assert.equal(rec.failureCode, 'PG_RESTORE_FAILED'); assert.equal(rec.execution.exitCode, 1); assert.equal(rec.execution.errorClass, 'OBJECT_EXISTS');
  assert.equal(r.restoreCalls().length, 1, 'a destructive restore is never retried automatically'); assert.equal((rd(r.bin, 'restore-count.txt').match(/run/g) ?? []).length, 1);
  assert.ok(rec.execution.diagnostics.length > 0 && rec.execution.diagnostics.some((l) => /already exists/.test(l)));
  assert.equal(rec.status, 'CLEANED'); assert.deepEqual(r.server.drops(), r.server.creates()); assert.deepEqual(r.server.scratch(), []);
  assert.deepEqual(r.events, ['started:QUEUED', 'failed:FAILED', 'cleanup_pending:CLEANUP_PENDING', 'cleaned:CLEANED']);
  leakScan(r, [JSON.stringify(rec), JSON.stringify(publicRestoreView(rec)), r.events.join(), r.logs.join()]);
  assert.deepEqual(snapshot(r.fx), before, 'the backup is unchanged after a failed restore');
});

test('[real fs/process + stub + mock sql] timeout is FAILED (the child is killed), never COMPLETED', async () => {
  const r = await rig({ stub: { body: HANG }, timeoutMs: 500 }); const t0 = Date.now(); const rec = await r.run();
  assert.equal(rec.executionOutcome, 'FAILED'); assert.equal(rec.failureCode, 'PG_RESTORE_TIMEOUT'); assert.equal(rec.execution.timedOut, true); assert.notEqual(rec.status, 'COMPLETED'); assert.ok(Date.now() - t0 < 15000);
  const pid = Number(rd(r.bin, 'pid.txt')); assert.throws(() => process.kill(pid, 0), 'the child process was killed');
  assert.equal(rec.status, 'CLEANED'); assert.deepEqual(r.server.scratch(), []);
});

test('[real fs/process + stub + mock sql] a signal-killed pg_restore is FAILED; a pg_restore that cannot start is FAILED', async () => {
  let r = await rig({ stub: { body: KILL } }); let rec = await r.run(); assert.equal(rec.failureCode, 'PG_RESTORE_KILLED'); assert.equal(rec.executionOutcome, 'FAILED'); assert.equal(rec.status, 'CLEANED');
  const res = await runPgRestore({ file: '/nonexistent/pg_restore', args: [], env: {}, timeoutMs: 5000, maxOutputBytes: 1000 });
  assert.ok(res.spawnError); assert.equal(res.exitCode, null);
  const thrower = await runPgRestore({ file: 'x', args: [], env: {}, timeoutMs: 5000, maxOutputBytes: 1000 }, () => { throw Object.assign(new Error('x'), { code: 'EACCES' }); });
  assert.equal(thrower.spawnError.code, 'EACCES');
  r = await rig({ server: { failCreate: true } }); rec = await r.run(); assert.equal(rec.failureCode, 'SCRATCH_CREATE_FAILED'); assert.equal(rec.scratch.state, 'NOT_CREATED'); assert.equal(r.restoreCalls().length, 0);
});

test('[real fs/process + stub + mock sql] a backup modified while it is restored is FAILED, not COMPLETED', async () => {
  const r = await rig({ stub: { body: MODIFY } }); const rec = await r.run();
  assert.equal(rec.executionOutcome, 'FAILED'); assert.equal(rec.failureCode, 'BACKUP_CHANGED'); assert.equal(rec.execution.exitCode, 0); assert.notEqual(rec.status, 'COMPLETED');
});

test('[real fs/process + stub + mock sql] backend shutdown during pg_restore: INTERRUPTED (never COMPLETED), the child is killed, the scratch database is cleaned', async () => {
  const r = await rig({ stub: { body: HANG } }); const rec0 = await r.runner.start(r.fx.id, 'admin-1');
  for (let i = 0; i < 200 && !existsSync(join(r.bin, 'pid.txt')); i++) await sleep(50);
  assert.ok(existsSync(join(r.bin, 'pid.txt')), 'pg_restore started'); r.runner.stop(); await r.runner.idle();
  const rec = await r.store.readRun(rec0.runId);
  assert.equal(rec.executionOutcome, 'INTERRUPTED'); assert.notEqual(rec.status, 'COMPLETED'); assert.ok(rec.interruptedReason); assert.equal(rec.failureCode, null);
  assert.throws(() => process.kill(Number(rd(r.bin, 'pid.txt')), 0)); assert.equal(rec.status, 'CLEANED'); assert.deepEqual(r.server.scratch(), []);
  assert.ok(r.events.includes('interrupted:INTERRUPTED')); assert.ok(!r.events.some((e) => e.startsWith('completed')));
});

test('[real fs/process + stub] one restore at a time: a second start is refused while one runs; the lock is released afterwards', async () => {
  const r = await rig({ stub: { body: HANG } }); await r.runner.start(r.fx.id, 'a');
  await assert.rejects(r.runner.start(r.fx.id, 'b'), (e) => e instanceof RunnerBusyError && e.kind === 'BUSY');
  const other = r.mk(); await assert.rejects(other.start(r.fx.id, 'b'), (e) => e instanceof RunnerBusyError && e.kind === 'ALREADY_RUNNING', 'another process is blocked by the lock file');
  r.runner.stop(); await r.runner.idle();
  assert.ok(!existsSync(join(r.fx.root, '.restore-rehearsal', 'lock')));
  const r2 = await r.runner.start(r.fx.id, 'a'); r.runner.stop(); await r.runner.idle(); assert.notEqual(r2.runId, undefined);
});

test('[real fs] backend restart recovery: a stale RUNNING run becomes INTERRUPTED (never COMPLETED); an orphaned scratch database is CLEANUP_PENDING and cannot be dropped by a new instance', async () => {
  const r = await rig(); await r.store.ensure(); const OLD = new Date(Date.now() - 10 * 60 * 1000).toISOString(); const orphan = 'bikubuy_restore_aaaaaaaaaaaa';
  const mkRun = async (id, scratch) => {
    await r.store.createRun(newRestoreRunRecord({ runId: id, backupId: r.fx.id, requestedBy: 'u', retainDatabase: false, now: new Date(OLD) }));
    await r.store.update(id, (x) => ({ ...x, status: 'RUNNING', startedAt: OLD, heartbeatAt: OLD, stage: 'PG_RESTORE', scratch }));
    return id;
  };
  const a = await mkRun('RST-20261205-00000001', { name: orphan, state: 'PRESENT', createdAt: OLD, droppedAt: null });
  const b = await mkRun('RST-20261205-00000002', { name: null, state: 'NOT_CREATED', createdAt: null, droppedAt: null });
  const c = await mkRun('RST-20261205-00000003', { name: null, state: 'CREATING', createdAt: null, droppedAt: null });
  r.server.dbs.set(orphan, 'bikubuy-restore-harness:0123456789abcdef:aaaaaaaaaaaa'); // exists on the server with a plausible ownership comment from a dead instance
  const recovered = await r.mk().recover(); assert.equal(recovered.length, 3);
  const ra = await r.store.readRun(a); const rb = await r.store.readRun(b); const rc = await r.store.readRun(c);
  for (const x of [ra, rb, rc]) { assert.equal(x.executionOutcome, 'INTERRUPTED'); assert.notEqual(x.status, 'COMPLETED'); assert.ok(x.interruptedReason); assert.equal(x.execution, null); }
  assert.equal(ra.status, 'CLEANUP_PENDING'); assert.equal(rb.status, 'INTERRUPTED'); assert.equal(rc.status, 'CLEANUP_PENDING'); assert.equal(ra.cleanup.lastErrorCode, 'OWNER_INSTANCE_LOST');
  // a fresh instance did not create it: the harness refuses and no DROP is sent
  const after1 = await r.mk().cleanup(a); assert.equal(after1.status, 'CLEANUP_PENDING'); assert.equal(after1.cleanup.lastErrorCode, 'CLEANUP_REFUSED'); assert.deepEqual(r.server.drops(), []); assert.ok(r.server.dbs.has(orphan));
  await assert.rejects(r.mk().cleanup(c), (e) => e instanceof RestoreRunError && e.code === 'SCRATCH_UNKNOWN');
  assert.equal((await r.mk().cleanup(b)).status, 'INTERRUPTED', 'nothing to clean: unchanged');
  // a run active in THIS process is never touched by recovery
  const live = await rig({ stub: { body: HANG } }); const rec = await live.runner.start(live.fx.id, 'a'); await sleep(100);
  assert.deepEqual(await live.runner.recover(), []); assert.ok(['QUEUED', 'RUNNING'].includes((await live.store.readRun(rec.runId)).status)); live.runner.stop(); await live.runner.idle();
});

test('[real fs/process + stub + mock sql] cleanup affects only the scratch database this harness instance created, after re-checking ownership', async () => {
  const r = await rig({ server: { extra: { bikubuy_restore_ffffffffffff: 'bikubuy-restore-harness:feedfeedfeedfeed:ffffffffffff', customer_data: '' } } });
  const rec = await r.run({ retainDatabase: true }); const name = rec.scratch.name; assert.equal(rec.status, 'COMPLETED');
  assert.ok(r.server.dbs.has('bikubuy_restore_ffffffffffff') && r.server.dbs.has('customer_data'));
  // ownership marker changed on the server: refused, nothing dropped
  const owned = r.server.dbs.get(name); r.server.dbs.set(name, 'someone-else');
  const refused = await r.runner.cleanup(rec.runId); assert.equal(refused.status, 'CLEANUP_PENDING'); assert.equal(refused.cleanup.lastErrorCode, 'CLEANUP_REFUSED'); assert.deepEqual(r.server.drops(), []); assert.ok(r.server.dbs.has(name));
  assert.equal(refused.executionOutcome, 'COMPLETED');
  // ownership restored: exactly that database is dropped, nothing else
  r.server.dbs.set(name, owned); const cleaned = await r.runner.cleanup(rec.runId);
  assert.equal(cleaned.status, 'CLEANED'); assert.deepEqual(r.server.drops(), [name]); assert.ok(r.server.dbs.has('bikubuy_restore_ffffffffffff') && r.server.dbs.has('customer_data') && r.server.dbs.has('postgres') && r.server.dbs.has(SERVER_MARKER_DATABASE));
  assert.equal(cleaned.cleanup.attempts, 2); assert.deepEqual(await r.runner.cleanup(rec.runId), cleaned, 'idempotent');
  assert.deepEqual(r.server.drops(), [name]);
  // a drop that fails on the server leaves the run CLEANUP_PENDING, honestly
  const f = await rig({ server: { failDrop: true } }); const fr = await f.run(); assert.equal(fr.status, 'CLEANUP_PENDING'); assert.equal(fr.cleanup.lastErrorCode, 'SQL_FAILED'); assert.equal(fr.executionOutcome, 'COMPLETED'); assert.ok(f.events.includes('cleanup_failed:CLEANUP_PENDING'));
});

test('[real fs] a forged record can never point cleanup at ecommerce, postgres, an external or look-alike database', async () => {
  const r = await rig({ server: { extra: { bikubuy_restore_eeeeeeeeeeee: 'bikubuy-restore-harness:feedfeedfeedfeed:eeeeeeeeeeee' } } }); await r.store.ensure();
  const id = 'RST-20261205-0000000F'; await r.store.createRun(newRestoreRunRecord({ runId: id, backupId: r.fx.id, requestedBy: 'u', retainDatabase: false, now: new Date() }));
  await assert.rejects(r.store.update(id, (x) => ({ ...x, scratch: { name: 'ecommerce', state: 'PRESENT', createdAt: null, droppedAt: null } })), (e) => e instanceof RestoreStoreError && e.kind === 'BAD_TRANSITION');
  // tampered on disk: unreadable, so cleanup cannot even start
  const p = join(r.fx.root, '.restore-rehearsal', 'runs', `${id}.json`); const j = JSON.parse(readFileSync(p, 'utf8'));
  for (const bad of ['ecommerce', 'postgres', SERVER_MARKER_DATABASE]) { j.scratch = { name: bad, state: 'PRESENT', createdAt: null, droppedAt: null }; j.status = 'CLEANUP_PENDING'; j.executionOutcome = 'FAILED'; j.failureCode = 'INTERNAL_ERROR'; writeFileSync(p, JSON.stringify(j)); await assert.rejects(r.runner.cleanup(id), (e) => e instanceof RestoreStoreError && e.kind === 'UNREADABLE', bad); }
  // a well-formed look-alike that THIS instance never created: the harness refuses, the database is untouched
  const id2 = 'RST-20261205-00000010'; await r.store.createRun(newRestoreRunRecord({ runId: id2, backupId: r.fx.id, requestedBy: 'u', retainDatabase: false, now: new Date() }));
  await r.store.update(id2, (x) => ({ ...x, status: 'RUNNING', startedAt: x.createdAt, scratch: { name: 'bikubuy_restore_eeeeeeeeeeee', state: 'PRESENT', createdAt: x.createdAt, droppedAt: null } }));
  await r.store.update(id2, (x) => ({ ...x, status: 'FAILED', executionOutcome: 'FAILED', failureCode: 'INTERNAL_ERROR', finishedAt: x.createdAt }));
  const res = await r.runner.cleanup(id2); assert.equal(res.cleanup.lastErrorCode, 'CLEANUP_REFUSED'); assert.deepEqual(r.server.drops(), []); assert.ok(r.server.dbs.has('bikubuy_restore_eeeeeeeeeeee'));
  await assert.rejects(r.runner.cleanup('RST-20261205-0000FFFF'), (e) => e instanceof RestoreStoreError && e.kind === 'NOT_FOUND');
});

test('[real fs/process + stub + mock sql] credentials, hosts, users and filesystem paths never reach a record, an API view, an audit event or a log', async () => {
  const runs = [await rig(), await rig({ stub: { body: FAIL } }), await rig({ env: { [ENV_NAMES.marker]: undefined } }), await rig({ stub: { body: HANG }, timeoutMs: 400 })];
  for (const r of runs) {
    const rec = await r.run({ retainDatabase: false });
    const file = readFileSync(join(r.fx.root, '.restore-rehearsal', 'runs', `${rec.runId}.json`), 'utf8');
    leakScan(r, [file, JSON.stringify(publicRestoreView(rec)), r.events.join('|'), r.logs.join('|')]);
    assert.ok(!/\/(var|tmp|home|usr)\//.test(file), 'no absolute path in the record');
  }
});

test('[real fs/process + stub] the original backup stays immutable across success, failure, timeout and interruption', async () => {
  for (const o of [{}, { stub: { body: FAIL } }, { stub: { body: HANG }, timeoutMs: 400 }]) {
    const r = await rig(o); const before = snapshot(r.fx); const dump = readFileSync(r.fx.dumpPath); const st = statSync(r.fx.dumpPath);
    await r.run(); assert.deepEqual(snapshot(r.fx), before); assert.ok(readFileSync(r.fx.dumpPath).equals(dump)); assert.equal(statSync(r.fx.dumpPath).mtimeMs, st.mtimeMs); assert.equal(statSync(r.fx.dumpPath).mode, st.mode);
  }
});

test('[real fs] assertBackupEligible accepts exactly the 09B backups it should', async () => {
  const bin = tmp('r09dba-bin-'); const fx = await backup(bin); const rec = await assertBackupEligible(fx.storage, fx.id); assert.equal(rec.id, fx.id);
});

// ================================================================================================ [source] / [static]
const MODULE_FILES = ['db-restore.types.ts', 'db-restore.args.ts', 'db-restore.exec.ts', 'db-restore.store.ts', 'db-restore.runner.ts', 'db-restore.environment.ts', 'db-restore.service.ts', 'db-restore.controller.ts', 'db-restore.module.ts'];
const code = Object.fromEntries(MODULE_FILES.map((f) => [f, strip(readFileSync(join(HERE, f), 'utf8'))]));

test('[source] no shell, no exec, no DATABASE_URL, no SQL of its own, no legacy rehearsal code, no destructive pg_restore flags in the running code', () => {
  for (const [f, c] of Object.entries(code)) {
    assert.ok(!/shell\s*:\s*true|(?<![.\w])exec\(|execSync|execFile|spawnSync|\beval\s*\(|new Function\(/.test(c), `${f} can start a shell`);
    assert.ok(!/DATABASE_URL|DIRECT_URL|BACKUP_DATABASE_URL|sourceUrlFromEnv|parseConnection/.test(c), `${f} touches an application database variable`);
    assert.ok(!/CREATE\s+DATABASE|DROP\s+DATABASE|DROP\s+TABLE|TRUNCATE|DELETE\s+FROM|\bpsql\b.*-c/i.test(c), `${f} contains SQL: all SQL belongs to the harness`);
    assert.ok(!/restore-rehearsal\.sh|rehearsalTargetProblem|modules\/backups|@prisma\/client['"]\s*;?\s*$/m.test(c.replace(/import \{ Role \} from '@prisma\/client';/, '')), `${f} uses the legacy rehearsal or Prisma`);
    assert.ok(!/PrismaService|PrismaClient/.test(c), `${f} uses Prisma`);
  }
  const cp = Object.entries(code).filter(([, c]) => /child_process/.test(c)).map(([f]) => f); assert.deepEqual(cp, ['db-restore.exec.ts']);
  assert.ok(/import \{ spawn \} from 'node:child_process'/.test(code['db-restore.exec.ts']) && /shell:\s*false/.test(code['db-restore.exec.ts']));
  const env = Object.entries(code).filter(([, c]) => /process\.env/.test(c)).map(([f]) => f).sort(); assert.deepEqual(env, ['db-restore.environment.ts', 'db-restore.service.ts']);
  for (const f of ['db-restore.runner.ts', 'db-restore.exec.ts', 'db-restore.args.ts']) for (const flag of ['--clean', '--if-exists', '--create', '--jobs', '-j', '--data-only', '--schema-only']) {
    if (f === 'db-restore.args.ts') continue; assert.ok(!code[f].includes(`'${flag}'`) && !code[f].includes(`"${flag}"`), `${f} mentions ${flag}`);
  }
  assert.ok(/harness\.createDatabase\(\)/.test(code['db-restore.runner.ts']) && /harness\.dropDatabase\(/.test(code['db-restore.runner.ts']));
  assert.ok(!/new PsqlRunner|query\(/.test(code['db-restore.runner.ts']), 'the runner has no SQL channel');
});

test('[source] only the restore rehearsal module imports the 09DA harness; the app registers it; nothing imports the legacy rehearsal script', () => {
  const importers = []; const walk = (d) => { for (const n of readdirSync(d, { withFileTypes: true })) { const p = join(d, n.name); if (n.isDirectory()) { if (n.name !== 'node_modules') walk(p); } else if (/\.ts$/.test(n.name)) { const src = readFileSync(p, 'utf8'); const refs = [...src.matchAll(/from\s+'([^']*restore-env[^']*)'/g)].map((m) => m[1]); for (const ref of refs) importers.push({ file: p.slice(ROOT.length + 1), ref }); } } };
  walk(join(ROOT, 'src')); assert.ok(importers.length > 0 && importers.every(({ file, ref }) => { const normalized = file.replaceAll('\\', '/'); return normalized.startsWith('src/modules/db-restore-rehearsal/') || normalized.startsWith('src/common/restore-env/') || ref.endsWith('/role-fidelity'); }), JSON.stringify(importers));
  const app = read('src/app.module.ts'); assert.ok(/DbRestoreRehearsalModule/.test(app)); assert.ok(!/restore-env/.test(app), 'app.module does not import the harness directly');
  assert.ok(!/restore-rehearsal\.sh|rehearsalTargetProblem/.test(Object.values(code).join('\n')));
});

test('[source] every route requires an admin-tier role and system.db_restore_rehearsal; the body is untyped and parsed strictly; no database/URL field exists', () => {
  const c = readFileSync(join(HERE, 'db-restore.controller.ts'), 'utf8');
  assert.match(c, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)\s*\n@Controller\('db-restore-rehearsals'\)/); assert.ok(!/Role\.STAFF/.test(strip(c)));
  const routes = [...strip(c).matchAll(/@(Get|Post)\([^)]*\)[^\n]*\n[^\n]*/g)]; assert.equal(routes.length, 15); // 09DBD: +4 (GET app-compat, GET app-compats, POST app-compat, GET recovery-report). 09DBB: +3 validation routes; 09DBC: +3 data-validation routes (GET :runId/data-validation, GET :runId/data-validations, POST :runId/data-validation), each with the same permission
  for (const m of routes) assert.match(m[0], /@RequirePermissions\('system\.db_restore_rehearsal'\)/, m[0]);
  assert.ok(/@UseGuards\(JwtAuthGuard\)/.test(c)); assert.ok(!/@Body\(\)\s+\w+:\s+(?!unknown\b)/.test(strip(c)), 'bodies are `unknown`, parsed by parseStartRequest');
  const svc = code['db-restore.service.ts']; assert.ok(/parseStartRequest\(body\)/.test(svc) && /parseCleanupRequest\(body\)/.test(svc));
  for (const a of ['started', 'completed', 'failed', 'interrupted', 'cleanup_pending', 'cleaned', 'cleanup_failed']) assert.ok(code['db-restore.runner.ts'].includes(`'${a}'`), a);
  assert.ok(/db_restore_rehearsal\.\$\{e\.type\}/.test(svc) && /db_restore_rehearsal\.rejected/.test(svc));
  assert.ok(svc.indexOf('this.runner.start(') > svc.indexOf('parseStartRequest') && /module: 'db-restore-rehearsal'/.test(svc));
});

test('[static] permission: defined once, sensitive and excluded from default Admin or Staff; the db_backup permission is unchanged', async () => {
  const C = await import('../rbac/permission-catalog.ts'); const keys = C.PERMISSION_CATALOG.map((p) => p.key);
  assert.equal(keys.filter((k) => k === 'system.db_restore_rehearsal').length, 1); assert.ok(keys.includes('system.db_backup'));
  assert.ok(!C.DEFAULT_ROLE_PERMISSIONS.admin.includes('system.db_restore_rehearsal') && !C.DEFAULT_ROLE_PERMISSIONS.staff.includes('system.db_restore_rehearsal'));
  assert.ok(!C.DEFAULT_ROLE_PERMISSIONS.admin.includes('system.db_backup'));
  assert.match(C.PERMISSION_CATALOG.find((p) => p.key === 'system.db_restore_rehearsal').description, /Super Admin/);
  assert.match(C.PERMISSION_CATALOG.find((p) => p.key === 'system.db_restore_rehearsal').description, /does not validate recovery readiness/i);
});

test('[static] docs, handover and scripts exist and state what 09DBA does and does not do', () => {
  const doc = read('docs/09DBA-restore-execution-engine.md'); const ho = read('HANDOVER-09DBA.md');
  for (const needle of ['--single-transaction', '--no-owner', '--no-acl', '--exit-on-error', 'CLEANUP_PENDING', 'INTERRUPTED', 'executionOnly', 'system.db_restore_rehearsal', '09DBB', 'Known limitations']) assert.ok(doc.includes(needle), `doc lacks ${needle}`);
  assert.match(ho, /09DBB/); assert.match(ho, /NOT started/i);
  assert.match(read('package.json'), /"test:restore-exec"/);
  assert.ok(existsSync(join(ROOT, 'restore-test.env.example')) && existsSync(join(ROOT, 'docker-compose.restore-test.yml')) && existsSync(join(ROOT, '.env.example')));
});

// ================================================================================================ [real postgres]
const realCfg = tryLoadRestoreEnvConfig(process.env);
import { spawnSync as realSpawnSync } from 'node:child_process';
const haveTools = ['psql', 'pg_restore', 'pg_dump'].every((t) => realSpawnSync(t, ['--version'], { encoding: 'utf8' }).status === 0);
test('[real postgres] dump a populated scratch database with real pg_dump, restore it with real pg_restore into a NEW harness scratch database, check a row, clean up', { skip: !realCfg.ok ? `not configured (${realCfg.code})` : !haveTools ? 'psql/pg_restore/pg_dump not on PATH' : false }, async () => {
  const { PsqlRunner, RestoreHarness } = await import('../../common/restore-env/index.ts');
  const config = realCfg.config; const sql = new PsqlRunner(config); const harness = await RestoreHarness.open({ config, runner: sql });
  const src = await harness.createDatabase();
  try {
    await sql.query(src.name, 'CREATE TABLE public.t09dba (id integer PRIMARY KEY, label text NOT NULL)');
    await sql.query(src.name, "INSERT INTO public.t09dba VALUES (1,'a'),(2,'b'),(3,'c')");
    const u = new URL(process.env[ENV_NAMES.adminUrl]); u.pathname = `/${src.name}`; const bin = tmp('r09dba-real-'); const root = tmp('r09dba-realroot-'); const storage = new DbBackupStorage(root);
    const cfg = { ...configFromEnv({}), minFreeBytes: 0 };
    const engine = new DbBackupEngine({ storage, cfg, now: () => new Date(), sourceUrl: () => u.toString(), environment: 'test', probeTool: (env) => probePgDump(cfg.pgDumpPath, env), serverInfo: async () => ({ versionNum: String((await sql.query('postgres', 'SHOW server_version_num'))[0][0]), databaseSizeBytes: 1 }), runDump: (r) => runPgDump(r), onEvent: () => {}, baseEnv: { PATH: process.env.PATH } });
    const b = await engine.enqueue('it'); await engine.idle();
    const store = new RestoreRunStore(join(root, '.restore-rehearsal')); const provider = new RestoreEnvironmentProvider({ harnessOptions: {} });
    const runner = new DbRestoreRunner({ store, storage, openEnvironment: () => provider.open(), verifyCfg: dbVerifyConfigFromEnv(process.env) });
    const started = await runner.start(b.id, 'it', { retainDatabase: true }); await runner.idle(); const rec = await store.readRun(started.runId);
    assert.equal(rec.status, 'COMPLETED', JSON.stringify(rec.execution)); assert.notEqual(rec.scratch.name, src.name);
    const rows = await sql.query(rec.scratch.name, 'SELECT count(*) FROM public.t09dba'); assert.equal(rows[0][0], '3');
    const cleaned = await runner.cleanup(rec.runId); assert.equal(cleaned.status, 'CLEANED');
  } finally { await harness.dropDatabase(src).catch(() => undefined); }
});
