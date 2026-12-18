// PHASE 09B — focused tests for the PostgreSQL backup engine. Pure Node: no Nest, no Prisma, no network, NO real PostgreSQL.
// Run: node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/db-backup/db-backup.test.mjs
//
// What kind of test is what (also stated in docs/09B-database-backup-engine.md):
//   [real fs/process]  real temp directories, real hard links, real child-process spawn, real signals/timeouts,
//                      BUT the executable is a small STUB script standing in for pg_dump (no PostgreSQL exists here).
//   [pure]             pure functions.
//   [source]           assertions about the source text (wiring that cannot be exercised without Nest).
//   [real pg_dump]     only runs when DB_BACKUP_TEST_DATABASE_URL points at a DISPOSABLE database AND pg_dump is on PATH; skipped here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BACKUP_ID_RE, DbBackupError, buildPgDumpInvocation, canTransition, classifyFailure, configFromEnv, downloadFileName, isStale, isValidBackupId, newBackupId,
  newJobRecord, parseServerVersion, parseToolVersion, pgDumpPathProblem, publicView, redactText, resolveRoot, retentionCandidates, safeDatabaseName, safeDiagnostic, sourceUrlFromEnv, versionCompatibility,
} from './db-backup.util.ts';
import { DbBackupStorage, StorageError } from './db-backup.storage.ts';
import { DbBackupEngine } from './db-backup.engine.ts';
import { probePgDump, runPgDump } from './db-backup.exec.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const tmp = (p = 'dbb-') => mkdtempSync(join(tmpdir(), p));
const NOW = new Date('2026-12-05T10:00:00.000Z');

const PASSWORD = 'S3cr;et$(touch /tmp/09b-pwned)"pass';
const URL_ = `postgresql://bikubuy_user:${encodeURIComponent(PASSWORD)}@db.internal.example:5432/ecommerce?schema=public&sslmode=disable`;

/** A stub standing in for pg_dump. `body` is the shell code run for the dump itself (the args are in "$@"). */
function stubPgDump(dir, body, version = '16.4') {
  const path = join(dir, 'pg_dump');
  writeFileSync(path, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) ${version}"; exit 0; fi
OUT=""
for a in "$@"; do case "$a" in --file=*) OUT="\${a#--file=}";; esac; done
${body}
`);
  chmodSync(path, 0o755);
  return path;
}
const GOOD = 'printf "PGDMP\\001\\016\\000fake-custom-archive-bytes" > "$OUT"; echo "pg_dump: dumping contents of table public.orders" >&2; exit 0';

function makeEngine(o = {}) {
  const root = o.root ?? tmp('dbb-root-');
  const bin = o.bin ?? tmp('dbb-bin-');
  const pgDump = o.pgDump ?? stubPgDump(bin, GOOD, o.version);
  const events = [];
  const storage = new DbBackupStorage(root);
  const cfg = { ...configFromEnv({}), pgDumpPath: pgDump, minFreeBytes: 0, staleAfterMs: 120000, ...(o.cfg ?? {}) };
  let clock = o.clock ?? null; // null = the real clock (lock staleness is compared with real file mtimes)
  const engine = new DbBackupEngine({
    storage, cfg, now: () => (clock ? new Date(clock) : new Date()), sourceUrl: () => (o.url === undefined ? URL_ : o.url), environment: 'test',
    probeTool: (env) => probePgDump(pgDump, env), serverInfo: o.serverInfo ?? (async () => ({ versionNum: '160004', databaseSizeBytes: 123456 })),
    runDump: o.runDump ?? ((r) => runPgDump(r)), onEvent: (e) => { events.push(e); }, schedule: o.schedule, baseEnv: { PATH: process.env.PATH },
  });
  return { engine, storage, root, bin, events, pgDump, setClock: (d) => { clock = d; } };
}
const listFinal = (root) => { const out = []; const walk = (d) => { for (const n of readdirSync(d)) { if (n.startsWith('.')) continue; const p = join(d, n); statSync(p).isDirectory() ? walk(p) : out.push(p); } }; walk(root); return out; };
const allFiles = (root) => { const out = []; const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : out.push(p); } }; walk(root); return out; };

// ================================================================================================ [pure] ids / config
test('[pure] backup ids: strict pattern, generated ids match, derived download name', () => {
  const id = newBackupId(NOW, () => Buffer.from([0xab, 0x01, 0xff]));
  assert.equal(id, 'DBB-20261205-AB01FF');
  assert.ok(BACKUP_ID_RE.test(id) && isValidBackupId(id));
  assert.equal(downloadFileName(id), 'DBB-20261205-AB01FF.dump');
  for (let i = 0; i < 200; i++) assert.ok(isValidBackupId(newBackupId(new Date(NOW.getTime() + i * 86400000))));
  assert.throws(() => downloadFileName('../etc/passwd'));
});

test('[pure] configuration: defaults, bounds, unsafe pg_dump path ignored, storage root convention', () => {
  const d = configFromEnv({});
  assert.equal(d.pgDumpPath, 'pg_dump'); assert.equal(d.compressLevel, 6); assert.ok(d.timeoutMs >= 60000);
  assert.equal(configFromEnv({ DB_BACKUP_TIMEOUT_MS: '5' }).timeoutMs, d.timeoutMs, 'below the minimum falls back to default');
  assert.equal(configFromEnv({ DB_BACKUP_TIMEOUT_MS: '999999999999' }).timeoutMs, 12 * 3600 * 1000, 'capped');
  assert.equal(configFromEnv({ DB_BACKUP_COMPRESSION: '99' }).compressLevel, 9);
  assert.equal(configFromEnv({ DB_BACKUP_PG_DUMP_PATH: '/usr/bin/pg_dump; rm -rf /' }).pgDumpPath, 'pg_dump', 'a path with shell characters is never used');
  assert.equal(configFromEnv({ DB_BACKUP_PG_DUMP_PATH: '/usr/libexec/postgresql18/pg_dump' }).pgDumpPath, '/usr/libexec/postgresql18/pg_dump');
  assert.ok(pgDumpPathProblem('pg dump') && pgDumpPathProblem('a$(b)') && pgDumpPathProblem('../x') && pgDumpPathProblem('pg_dump') === null);
  assert.equal(resolveRoot({ BACKUP_DIR: '/var/backups/bikubuy' }), '/var/backups/bikubuy/db-backup');
  assert.equal(resolveRoot({ BACKUP_DIR: '/var/backups/bikubuy/' }), '/var/backups/bikubuy/db-backup');
  assert.equal(resolveRoot({ DB_BACKUP_DIR: '/data/dbb', BACKUP_DIR: '/x' }), '/data/dbb');
  assert.equal(resolveRoot({}), '/var/backups/bikubuy/db-backup');
  assert.equal(sourceUrlFromEnv({ DATABASE_URL: 'a', BACKUP_DATABASE_URL: 'b', DB_BACKUP_DATABASE_URL: 'c' }), 'c');
  assert.equal(sourceUrlFromEnv({ DATABASE_URL: 'a', BACKUP_DATABASE_URL: 'b' }), 'b');
  assert.equal(sourceUrlFromEnv({}), null);
});

// ================================================================================================ [pure] secure argv
test('[pure] pg_dump invocation: argv is an array without credentials; the password lives only in the child environment', () => {
  const inv = buildPgDumpInvocation(URL_, '/var/backups/bikubuy/db-backup/.work/DBB-20261205-AB01FF/database.dump.partial', { compressLevel: 6, lockWaitTimeoutMs: 60000 }, { PATH: '/usr/bin', SECRET_APP_KEY: 'jwt-secret-123', DATABASE_URL: URL_ });
  assert.ok(Array.isArray(inv.args));
  assert.deepEqual(inv.args, ['--format=custom', '--compress=6', '--no-password', '--lock-wait-timeout=60000', '--verbose', '--file=/var/backups/bikubuy/db-backup/.work/DBB-20261205-AB01FF/database.dump.partial']);
  const argv = inv.args.join('\u0000');
  for (const bad of [PASSWORD, encodeURIComponent(PASSWORD), 'bikubuy_user', 'db.internal.example', 'postgresql://', 'ecommerce']) assert.ok(!argv.includes(bad), `argv must not contain ${bad}`);
  assert.equal(inv.env.PGPASSWORD, PASSWORD);
  assert.equal(inv.env.PGUSER, 'bikubuy_user'); assert.equal(inv.env.PGHOST, 'db.internal.example'); assert.equal(inv.env.PGDATABASE, 'ecommerce'); assert.equal(inv.env.PGSSLMODE, 'disable');
  assert.equal(inv.env.SECRET_APP_KEY, undefined, 'application secrets are not inherited by pg_dump');
  assert.equal(inv.env.DATABASE_URL, undefined);
  assert.equal(inv.env.PATH, '/usr/bin');
  assert.equal(inv.database, 'ecommerce');
  assert.ok(inv.secrets.includes(PASSWORD));
  // ownership/ACL are preserved, nothing destructive is requested, whole database
  for (const flag of ['--no-owner', '--no-acl', '--clean', '--create', '--schema', '--table', '--data-only', '--schema-only', '--exclude']) assert.ok(!inv.args.some((a) => a.startsWith(flag)), `${flag} must not be passed`);
});

test('[pure] pg_dump invocation rejects injection attempts in the connection string and the output path', () => {
  const cfg = { compressLevel: 6, lockWaitTimeoutMs: 60000 };
  const out = '/tmp/x/database.dump.partial';
  assert.throws(() => buildPgDumpInvocation('postgresql://u:p@h:5432/db;rm -rf /', out, cfg), (e) => e instanceof DbBackupError && e.code === 'CONFIG');
  assert.throws(() => buildPgDumpInvocation('postgresql://u:p@h:5432/$(id)', out, cfg), DbBackupError);
  assert.throws(() => buildPgDumpInvocation('postgresql://u:p@h:5432/db name', out, cfg), DbBackupError);
  assert.throws(() => buildPgDumpInvocation('not a url', out, cfg), DbBackupError);
  assert.throws(() => buildPgDumpInvocation('postgresql://u:p@h:5432/', out, cfg), DbBackupError);
  assert.throws(() => buildPgDumpInvocation(URL_, 'relative/path', cfg), DbBackupError);
  assert.throws(() => buildPgDumpInvocation(URL_, '/tmp/a\n--file=/etc/passwd', cfg), DbBackupError);
  assert.throws(() => buildPgDumpInvocation(URL_, '/tmp/a\0b', cfg), DbBackupError);
  // a database name that looks like an option is still harmless: it goes through PGDATABASE, never argv
  const inv = buildPgDumpInvocation('postgresql://u:pw123@h:5432/--help', out, cfg);
  assert.ok(!inv.args.includes('--help'));
});

test('[source] no shell is ever used: spawn with shell:false only; no exec/execSync/shell:true; argv is not built by string interpolation of input', () => {
  const files = ['db-backup.exec.ts', 'db-backup.engine.ts', 'db-backup.service.ts', 'db-backup.storage.ts', 'db-backup.util.ts', 'db-backup.controller.ts'].map((f) => [f, strip(read(`./${f}`))]);
  for (const [f, src] of files) {
    assert.ok(!/\bexecSync\b|\bexecFileSync\b|\bspawnSync\b/.test(src), `${f}: no synchronous process APIs`);
    assert.ok(!/(?<![.\w])exec\s*\(/.test(src), `${f}: no exec( (RegExp#exec is fine)`);
    assert.ok(!/shell\s*:\s*true/.test(src), `${f}: never shell:true`);
    assert.ok(!/child_process/.test(src.replace(/^import type .*$/gm, '')) || f === 'db-backup.exec.ts', `${f}: only db-backup.exec.ts may import child_process at runtime`);
  }
  const exec = files.find(([f]) => f === 'db-backup.exec.ts')[1];
  assert.equal((exec.match(/spawnFn\([^)]*\{ shell: false,/g) ?? []).length, 2, 'both spawn calls pass shell:false');
  assert.equal((exec.match(/spawnFn\(/g) ?? []).length, 2, 'there are exactly two spawn calls, both checked above');
  assert.ok(/import \{ spawn \} from 'node:child_process'/.test(exec));
});

test('[real fs/process] the stub pg_dump receives the argv unmodified and no shell expansion happens (the password with $(...) does not execute)', async () => {
  const bin = tmp('dbb-bin-'); const out = join(tmp('dbb-out-'), 'database.dump.partial');
  const argLog = join(bin, 'args.log'); const envLog = join(bin, 'env.log');
  const pg = stubPgDump(bin, `printf '%s\\n' "$@" > "${argLog}"; env > "${envLog}"; printf PGDMP > "$OUT"`);
  const inv = buildPgDumpInvocation(URL_, out, { compressLevel: 6, lockWaitTimeoutMs: 60000 }, { PATH: process.env.PATH });
  await runPgDump({ file: pg, args: inv.args, env: inv.env, timeoutMs: 20000, secrets: inv.secrets });
  assert.deepEqual(readFileSync(argLog, 'utf8').trim().split('\n'), inv.args);
  assert.ok(!existsSync('/tmp/09b-pwned'), 'the shell metacharacters in the password were never interpreted');
  const env = readFileSync(envLog, 'utf8');
  assert.ok(env.includes(`PGPASSWORD=${PASSWORD}`), 'password delivered through the environment');
  assert.ok(!env.includes('DATABASE_URL='));
  assert.equal(readFileSync(out, 'utf8'), 'PGDMP');
});

// ================================================================================================ [pure] redaction / errors
test('[pure] redaction removes connection URLs, passwords and explicit secrets from any text', () => {
  const raw = `pg_dump: error: connection to server at "db.internal.example" failed: postgresql://bikubuy_user:${PASSWORD}@db.internal.example:5432/ecommerce password=hunter22 PGPASSWORD: abc12345`;
  const r = redactText(raw, [PASSWORD, 'db.internal.example', 'bikubuy_user']);
  for (const bad of [PASSWORD, 'hunter22', 'abc12345', 'db.internal.example', 'bikubuy_user', 'postgresql://']) assert.ok(!r.includes(bad), `still contains ${bad}: ${r}`);
  assert.ok(!safeDiagnostic(raw, [PASSWORD]).includes(PASSWORD));
  assert.ok(safeDiagnostic('x'.repeat(5000) + '\nFATAL: boom', [], 300).length <= 301);
  assert.ok(!/[\u0000-\u0008]/.test(safeDiagnostic('a\u0000b\u0007c')));
  // verbose progress noise is dropped in favour of the error lines
  const d = safeDiagnostic('pg_dump: saving encoding\npg_dump: dumping contents of table "public.a"\npg_dump: error: query failed: ERROR: permission denied for table users');
  assert.match(d, /permission denied/); assert.ok(!/saving encoding/.test(d));
});

test('[pure] failure classification gives actionable messages that never echo raw output', () => {
  const cases = [
    ['pg_dump: error: aborting because of server version mismatch\npg_dump: detail: server version: 17.2; pg_dump version: 16.4', 'VERSION_MISMATCH'],
    ['FATAL:  password authentication failed for user "x"', 'AUTH'],
    ['connection to server at "h" (1.2.3.4), port 5432 failed: Connection refused', 'CONNECT'],
    ['could not translate host name "postgres" to address: Name or service not known', 'CONNECT'],
    ['FATAL:  database "nope" does not exist', 'DB_MISSING'],
    ['pg_dump: error: query failed: ERROR:  permission denied for table users', 'PERMISSION'],
    ['pg_dump: error: could not write to output file: No space left on device', 'DISK_FULL'],
    ['pg_dump: error: could not obtain lock on relation', 'LOCK_TIMEOUT'],
    ['connection requires SSL: no pg_hba.conf entry for host', 'SSL'],
    ['something unexpected', 'DUMP_FAILED'],
  ];
  for (const [raw, code] of cases) { const c = classifyFailure(raw); assert.equal(c.code, code, raw); assert.ok(!c.message.includes(raw.slice(0, 20)) || code === 'DUMP_FAILED'); }
  assert.equal(classifyFailure('spawn pg_dump ENOENT', 'ENOENT').code, 'TOOL_MISSING');
});

test('[pure] version parsing and compatibility: a client older than the server is refused, newer is fine', () => {
  assert.deepEqual(parseToolVersion('pg_dump (PostgreSQL) 18.1'), { major: 18, text: '18.1' });
  assert.deepEqual(parseToolVersion('pg_dump (PostgreSQL) 16.4 (Debian 16.4-1.pgdg120+2)'), { major: 16, text: '16.4' });
  assert.equal(parseToolVersion('garbage'), null);
  assert.deepEqual(parseServerVersion('160004'), { major: 16, text: '16.4' });
  assert.deepEqual(parseServerVersion(170002), { major: 17, text: '17.2' });
  assert.deepEqual(parseServerVersion('16.4'), { major: 16, text: '16.4' });
  assert.equal(parseServerVersion(null), null);
  assert.equal(versionCompatibility(18, 16).compatible, true); assert.equal(versionCompatibility(16, 16).compatible, true);
  const bad = versionCompatibility(16, 17); assert.equal(bad.compatible, false); assert.match(bad.message, /PG_CLIENT_VERSION=17/);
  assert.equal(versionCompatibility(16, null).compatible, null); assert.equal(versionCompatibility(null, 16).compatible, false);
  assert.equal(safeDatabaseName(URL_), 'ecommerce'); assert.equal(safeDatabaseName('nonsense'), null); assert.equal(safeDatabaseName(null), null);
});

// ================================================================================================ [pure] lifecycle rules
test('[pure] lifecycle: only QUEUED->RUNNING->COMPLETED/FAILED (and QUEUED->FAILED); terminal states are final', () => {
  assert.ok(canTransition('QUEUED', 'RUNNING') && canTransition('QUEUED', 'FAILED') && canTransition('RUNNING', 'COMPLETED') && canTransition('RUNNING', 'FAILED'));
  for (const [a, b] of [['QUEUED', 'COMPLETED'], ['COMPLETED', 'FAILED'], ['COMPLETED', 'RUNNING'], ['FAILED', 'COMPLETED'], ['FAILED', 'RUNNING'], ['RUNNING', 'QUEUED'], ['COMPLETED', 'QUEUED']]) assert.equal(canTransition(a, b), false, `${a}->${b}`);
});

test('[pure] stale detection: only QUEUED/RUNNING jobs with an old heartbeat are stale', () => {
  const base = { heartbeatAt: new Date(NOW.getTime() - 5 * 60000).toISOString() };
  assert.equal(isStale({ ...base, status: 'RUNNING' }, NOW, 120000), true);
  assert.equal(isStale({ ...base, status: 'QUEUED' }, NOW, 120000), true);
  assert.equal(isStale({ ...base, status: 'COMPLETED' }, NOW, 120000), false);
  assert.equal(isStale({ ...base, status: 'FAILED' }, NOW, 120000), false);
  assert.equal(isStale({ heartbeatAt: NOW.toISOString(), status: 'RUNNING' }, NOW, 120000), false);
  assert.equal(isStale({ heartbeatAt: 'garbage', status: 'RUNNING' }, NOW, 120000), true);
});

// ================================================================================================ [real fs/process] job lifecycle
test('[real fs/process] successful job: QUEUED is returned at once, then RUNNING, then COMPLETED with accurate metadata', async () => {
  let release; const gate = new Promise((r) => (release = r));
  const { engine, storage, events, root } = makeEngine({ runDump: async (o) => { await gate; return runPgDump(o); } });
  const rec = await engine.enqueue('admin-1');
  assert.equal(rec.status, 'QUEUED');
  assert.ok(isValidBackupId(rec.id));
  assert.equal(engine.busy, true);
  assert.equal((await storage.readJob(rec.id)).status === 'QUEUED' || (await storage.readJob(rec.id)).status === 'RUNNING', true);
  // wait until the background run reached RUNNING (it is blocked on the gate)
  for (let i = 0; i < 200 && (await storage.readJob(rec.id)).status !== 'RUNNING'; i++) await new Promise((r) => setTimeout(r, 10));
  const running = await storage.readJob(rec.id);
  assert.equal(running.status, 'RUNNING'); assert.ok(running.startedAt); assert.equal(running.complete, false); assert.equal(running.completedAt, null);
  assert.equal(listFinal(root).filter((f) => f.endsWith('.dump')).length, 0, 'nothing under a final name while running');
  await assert.rejects(() => storage.openDownload(rec.id), (e) => e instanceof StorageError && e.kind === 'NOT_FOUND', 'a running job cannot be downloaded');
  release(); await engine.idle();

  const done = await storage.readJob(rec.id);
  assert.equal(done.status, 'COMPLETED'); assert.equal(done.complete, true);
  assert.equal(done.backupType, 'FULL_DATABASE'); assert.equal(done.format, 'pg_dump-custom'); assert.equal(done.tool, 'pg_dump');
  assert.equal(done.database, 'ecommerce'); assert.equal(done.requestedBy, 'admin-1'); assert.equal(done.environment, 'test');
  assert.equal(done.toolVersion, '16.4'); assert.equal(done.serverVersion, '16.4'); assert.equal(done.databaseSizeBytes, 123456);
  assert.ok(done.createdAt && done.startedAt && done.completedAt && done.completedAt >= done.startedAt);
  const file = storage.dumpPathOf(rec.id);
  assert.equal(done.sizeBytes, statSync(file).size, 'recorded size equals the real file size');
  assert.ok(readFileSync(file).subarray(0, 5).toString() === 'PGDMP');
  assert.deepEqual(events.map((e) => e.type), ['created', 'completed']);
  // lifecycle ends with the lock released and no work folder left
  assert.equal(engine.busy, false);
  assert.equal(existsSync(join(root, '.work', '.lock')), false); assert.equal(existsSync(storage.workDirOf(rec.id)), false);
  // honest about verification
  // 09CA: a checksum was GENERATED from the final bytes, and the backup is still NOT verified
  assert.equal(done.integrity.checksum.status, 'GENERATED'); assert.equal(done.integrity.verification.status, 'NOT_VERIFIED'); assert.equal(done.integrity.verified, false);
  assert.equal(done.integrity.checksum.value, createHash('sha256').update(readFileSync(file)).digest('hex'), 'checksum equals the SHA-256 of the final file');
  assert.equal(done.integrity.checksum.bytes, done.sizeBytes);
  assert.match(done.integrity.note, /NOT been verified/);
  // sidecar manifest matches the record and holds no credentials
  const man = JSON.parse(readFileSync(storage.manifestPathOf(rec.id), 'utf8'));
  assert.equal(man.id, rec.id); assert.equal(man.status, 'COMPLETED'); assert.equal(man.sizeBytes, done.sizeBytes); assert.deepEqual(man.integrity.checksum, done.integrity.checksum, 'manifest and record agree');
  assert.ok(man.pgDumpOptions.includes('--format=custom') && !man.pgDumpOptions.some((a) => a.startsWith('--file')));
});

test('[real fs/process] a stored backup never contains credentials, host or user anywhere (job record, manifest, file names, paths)', async () => {
  const { engine, storage, root } = makeEngine();
  const rec = await engine.enqueue('admin-1'); await engine.idle();
  for (const f of allFiles(root)) {
    const name = f.slice(root.length);
    const text = f.endsWith('.dump') ? '' : readFileSync(f, 'utf8');
    for (const bad of [PASSWORD, encodeURIComponent(PASSWORD), 'bikubuy_user', 'db.internal.example', 'postgresql://', 'PGPASSWORD']) { assert.ok(!text.includes(bad), `${name} contains ${bad}`); assert.ok(!name.includes(bad), `file name contains ${bad}`); }
  }
  const view = JSON.stringify(publicView(await storage.readJob(rec.id)));
  for (const bad of [PASSWORD, 'bikubuy_user', 'db.internal.example', root]) assert.ok(!view.includes(bad));
});

test('[real fs/process] failed job: FAILED with a classified message, redacted diagnostic, no final file, work folder removed, never downloadable', async () => {
  const bin = tmp('dbb-bin-');
  const pg = stubPgDump(bin, `printf "PARTIAL-BYTES" > "$OUT"; echo 'pg_dump: error: connection to server at "db.internal.example" failed: FATAL: password authentication failed for user "bikubuy_user" postgresql://bikubuy_user:${encodeURIComponent(PASSWORD)}@db.internal.example/ecommerce' >&2; exit 1`);
  const { engine, storage, root, events } = makeEngine({ pgDump: pg, bin });
  const rec = await engine.enqueue('admin-1'); await engine.idle();
  const f = await storage.readJob(rec.id);
  assert.equal(f.status, 'FAILED'); assert.equal(f.complete, false); assert.equal(f.failureCode, 'AUTH'); assert.ok(f.failedAt); assert.equal(f.sizeBytes, null); assert.equal(f.completedAt, null);
  assert.match(f.failureMessage, /rejected the backup login/);
  const stored = JSON.stringify(f);
  for (const bad of [PASSWORD, encodeURIComponent(PASSWORD), 'bikubuy_user', 'db.internal.example', 'postgresql://']) assert.ok(!stored.includes(bad), `failure record leaks ${bad}`);
  assert.equal(listFinal(root).filter((p) => p.endsWith('.dump')).length, 0, 'no file under a final name');
  assert.equal(existsSync(storage.workDirOf(rec.id)), false, 'incomplete temporary file removed');
  assert.equal(allFiles(root).filter((p) => p.endsWith('.partial')).length, 0);
  assert.equal(existsSync(join(root, '.work', '.lock')), false, 'lock released after a failure');
  assert.equal(publicView(f).downloadable, false); assert.equal(publicView(f).complete, false);
  await assert.rejects(() => storage.openDownload(rec.id), (e) => e.kind === 'NOT_FOUND');
  assert.deepEqual(events.map((e) => e.type), ['created', 'failed']);
  // a failed job is final: it can never be turned into COMPLETED
  await assert.rejects(() => storage.updateJob(rec.id, { status: 'COMPLETED', complete: true }), (e) => e.kind === 'BAD_TRANSITION');
  // and a new backup can be started afterwards (retry)
  const again = await engine.enqueue('admin-1'); await engine.idle();
  assert.notEqual(again.id, rec.id);
});

test('[real fs/process] pg_dump that exits 0 but writes nothing is a failure (EMPTY_OUTPUT), never a completed backup', async () => {
  const bin = tmp('dbb-bin-');
  const { engine, storage, root } = makeEngine({ pgDump: stubPgDump(bin, 'exit 0'), bin });
  const rec = await engine.enqueue(null); await engine.idle();
  const f = await storage.readJob(rec.id);
  assert.equal(f.status, 'FAILED'); assert.equal(f.failureCode, 'EMPTY_OUTPUT');
  assert.equal(listFinal(root).length, 0);
  const bin2 = tmp('dbb-bin-');
  const e2 = makeEngine({ pgDump: stubPgDump(bin2, ': > "$OUT"; exit 0'), bin: bin2 });
  const r2 = await e2.engine.enqueue(null); await e2.engine.idle();
  assert.equal((await e2.storage.readJob(r2.id)).failureCode, 'EMPTY_OUTPUT', 'a zero-byte file is also refused');
});

test('[real fs/process] missing pg_dump binary: FAILED(TOOL_MISSING) before anything is written under a final name', async () => {
  const { engine, storage, root } = makeEngine({ pgDump: '/nonexistent/dir/pg_dump' });
  const rec = await engine.enqueue('a'); await engine.idle();
  const f = await storage.readJob(rec.id);
  assert.equal(f.status, 'FAILED'); assert.equal(f.failureCode, 'TOOL_MISSING'); assert.match(f.failureMessage, /pg_dump was not found/);
  assert.equal(listFinal(root).length, 0);
});

test('[real fs/process] client older than server is detected BEFORE dumping (no partial file is even created)', async () => {
  const { engine, storage, root } = makeEngine({ version: '16.4', serverInfo: async () => ({ versionNum: '170002', databaseSizeBytes: 1 }) });
  const rec = await engine.enqueue('a'); await engine.idle();
  const f = await storage.readJob(rec.id);
  assert.equal(f.failureCode, 'VERSION_MISMATCH'); assert.match(f.failureMessage, /PG_CLIENT_VERSION=17/);
  assert.equal(allFiles(root).filter((p) => /database\.dump/.test(p)).length, 0);
});

test('[real fs/process] unreadable server version only warns; the backup proceeds and records the warning', async () => {
  const { engine, storage } = makeEngine({ serverInfo: async () => { throw new Error('boom'); } });
  const rec = await engine.enqueue('a'); await engine.idle();
  const f = await storage.readJob(rec.id);
  assert.equal(f.status, 'COMPLETED'); assert.equal(f.serverVersion, null); assert.equal(f.databaseSizeBytes, null);
  assert.ok(f.warnings.some((w) => w.code === 'SERVER_VERSION_UNKNOWN'));
});

test('[real fs/process] low free space refuses to start the dump; the warning for free < database size is recorded when above the minimum', async () => {
  const s1 = makeEngine({ cfg: { minFreeBytes: Number.MAX_SAFE_INTEGER } });
  const r1 = await s1.engine.enqueue('a'); await s1.engine.idle();
  const f1 = await s1.storage.readJob(r1.id);
  if (await s1.storage.freeBytes() === null) return; // platform cannot report free space: nothing to assert
  assert.equal(f1.failureCode, 'DISK_FULL'); assert.equal(listFinal(s1.root).length, 0);
  const s2 = makeEngine({ serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: Number.MAX_SAFE_INTEGER }) });
  const r2 = await s2.engine.enqueue('a'); await s2.engine.idle();
  const f2 = await s2.storage.readJob(r2.id);
  assert.equal(f2.status, 'COMPLETED'); assert.ok(f2.warnings.some((w) => w.code === 'LOW_FREE_SPACE'));
});

test('[real fs/process] timeout: a pg_dump that hangs is killed, the job FAILS(TIMEOUT), the partial file is removed', async () => {
  const bin = tmp('dbb-bin-');
  const pg = stubPgDump(bin, 'printf "partial" > "$OUT"; sleep 30');
  const { engine, storage, root } = makeEngine({ pgDump: pg, bin, runDump: (o) => runPgDump({ ...o, timeoutMs: 400, killGraceMs: 200 }) });
  const t0 = Date.now(); const rec = await engine.enqueue('a'); await engine.idle();
  assert.ok(Date.now() - t0 < 15000, 'did not wait for the full sleep');
  const f = await storage.readJob(rec.id);
  assert.equal(f.status, 'FAILED'); assert.equal(f.failureCode, 'TIMEOUT');
  assert.equal(allFiles(root).filter((p) => /database\.dump/.test(p)).length, 0);
});

test('[real fs/process] stop(): a running pg_dump is terminated and the job ends FAILED(INTERRUPTED) with nothing kept', async () => {
  const bin = tmp('dbb-bin-');
  const pg = stubPgDump(bin, 'printf "partial" > "$OUT"; exec sleep 30');
  const { engine, storage, root } = makeEngine({ pgDump: pg, bin });
  const rec = await engine.enqueue('a');
  for (let i = 0; i < 300 && !existsSync(storage.partialPathOf(rec.id)); i++) await new Promise((r) => setTimeout(r, 10));
  assert.ok(existsSync(storage.partialPathOf(rec.id)), 'dump started');
  assert.ok((await storage.partialBytes(rec.id)) > 0, 'honest progress: bytes written so far');
  engine.stop(); await engine.idle();
  const f = await storage.readJob(rec.id);
  assert.equal(f.status, 'FAILED'); assert.equal(f.failureCode, 'INTERRUPTED');
  assert.equal(allFiles(root).filter((p) => /database\.dump/.test(p)).length, 0);
});

// ================================================================================================ [real fs] atomic finalisation / no overwrite
test('[real fs] commit is atomic and never overwrites: a second commit for the same id fails and the first backup is byte-identical', async () => {
  const root = tmp('dbb-root-'); const storage = new DbBackupStorage(root); await storage.ensureWritable();
  const id = 'DBB-20261205-0A0B0C';
  const t1 = join(root, '.work', 'one'); writeFileSync(t1, 'FIRST-BACKUP');
  const c = await storage.commit(id, t1, { id });
  assert.equal(c.bytes, 12); assert.equal(readFileSync(storage.dumpPathOf(id), 'utf8'), 'FIRST-BACKUP'); assert.equal(existsSync(t1), false, 'temporary name dropped after commit');
  const t2 = join(root, '.work', 'two'); writeFileSync(t2, 'SECOND-CONTENT-DIFFERENT');
  await assert.rejects(() => storage.commit(id, t2, { id }), (e) => e instanceof StorageError && e.kind === 'EXISTS');
  assert.equal(readFileSync(storage.dumpPathOf(id), 'utf8'), 'FIRST-BACKUP', 'existing backup untouched');
  assert.equal(JSON.parse(readFileSync(storage.manifestPathOf(id), 'utf8')).id, id);
  assert.equal(statSync(storage.dumpPathOf(id)).mode & 0o222, 0, 'finished dump is read-only');
  // a pre-existing folder (even empty) is also refused rather than reused
  const id2 = 'DBB-20261205-0D0E0F'; mkdirSync(storage.dirOf(id2), { recursive: true });
  writeFileSync(t2, 'x'); await assert.rejects(() => storage.commit(id2, t2, {}), (e) => e.kind === 'EXISTS');
  assert.deepEqual(readdirSync(storage.dirOf(id2)), [], 'foreign folder not modified');
});

test('[real fs] job records are created exclusively: an existing id is never overwritten', async () => {
  const root = tmp('dbb-root-'); const storage = new DbBackupStorage(root); await storage.ensureWritable();
  const rec = newJobRecord({ id: 'DBB-20261205-111111', now: NOW, database: 'db', environment: 'test', requestedBy: 'u' });
  await storage.createJob(rec);
  await assert.rejects(() => storage.createJob({ ...rec, requestedBy: 'attacker' }), (e) => e.kind === 'EXISTS');
  assert.equal((await storage.readJob(rec.id)).requestedBy, 'u');
});

test('[real fs/process] engine retries on an id collision instead of overwriting an existing record', async () => {
  const root = tmp('dbb-root-'); const storage = new DbBackupStorage(root); await storage.ensureWritable();
  // the same random bytes every time would collide; engine must pick another id after EXISTS (simulated by pre-creating many ids is impractical,
  // so assert the retry loop through a storage whose first createJob reports EXISTS)
  let calls = 0; const real = storage.createJob.bind(storage);
  storage.createJob = async (r) => { if (calls++ === 0) throw new StorageError('EXISTS', 'dup'); return real(r); };
  const { engine } = makeEngine({ root });
  // makeEngine builds its own storage; build one bound to ours instead
  const bin = tmp('dbb-bin-'); const pg = stubPgDump(bin, GOOD);
  const e2 = new DbBackupEngine({ storage, cfg: { ...configFromEnv({}), pgDumpPath: pg, minFreeBytes: 0 }, now: () => new Date(NOW), sourceUrl: () => URL_, environment: 'test', probeTool: (env) => probePgDump(pg, env), serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 1 }), runDump: (r) => runPgDump(r), baseEnv: { PATH: process.env.PATH } });
  void engine;
  const rec = await e2.enqueue('a'); await e2.idle();
  assert.ok(calls >= 2); assert.equal((await storage.readJob(rec.id)).status, 'COMPLETED');
});

// ================================================================================================ [real fs] concurrency
test('[real fs/process] concurrent start: of 15 simultaneous requests exactly one is accepted, the rest are refused as LOCKED', async () => {
  const bin = tmp('dbb-bin-'); const pg = stubPgDump(bin, 'sleep 0.3; printf PGDMP-x > "$OUT"');
  const { engine, root } = makeEngine({ pgDump: pg, bin });
  const results = await Promise.allSettled(Array.from({ length: 15 }, () => engine.enqueue('a')));
  const ok = results.filter((r) => r.status === 'fulfilled'); const no = results.filter((r) => r.status === 'rejected');
  assert.equal(ok.length, 1); assert.equal(no.length, 14);
  for (const r of no) assert.ok(r.reason instanceof StorageError && r.reason.kind === 'LOCKED', String(r.reason));
  await engine.idle();
  assert.equal(readdirSync(join(root, '.jobs')).length, 1, 'refused requests created no job record');
  // after it finished another can be started
  const next = await engine.enqueue('a'); await engine.idle();
  assert.equal(readdirSync(join(root, '.jobs')).length, 2); assert.ok(next.id);
});

test('[real fs] lock: a lock held by a live job refuses; a stale lock (crashed process) is taken over exactly once', async () => {
  const root = tmp('dbb-root-'); const s = new DbBackupStorage(root); await s.ensureWritable();
  const real = () => new Date();
  const a = await s.acquireLock('DBB-20261205-AAAAAA', 120000, real());
  await assert.rejects(() => s.acquireLock('DBB-20261205-BBBBBB', 120000, real()), (e) => e.kind === 'LOCKED');
  assert.equal((await s.lockInfo(real(), 120000)).stale, false);
  await a.release();
  const b = await s.acquireLock('DBB-20261205-BBBBBB', 120000, real()); // free again
  // age the lock: crashed holder
  const lock = join(root, '.work', '.lock'); const old = new Date(Date.now() - 10 * 60000);
  utimesSync(lock, old, old);
  assert.equal((await s.lockInfo(real(), 120000)).stale, true);
  const results = await Promise.allSettled([s.acquireLock('DBB-20261205-CCCCCC', 120000, real()), s.acquireLock('DBB-20261205-DDDDDD', 120000, real()), s.acquireLock('DBB-20261205-EEEEEE', 120000, real())]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1, 'only one racer wins the stale lock');
  void b;
});

test('[real fs] a stale former lock owner cannot touch or release its successor lock', async () => {
  const root = tmp('dbb-root-'); const s = new DbBackupStorage(root); await s.ensureWritable();
  const now = new Date(); const staleAfter = 120000;
  const oldOwner = await s.acquireLock('DBB-20261205-AAAAAA', staleAfter, now);
  const lock = join(root, '.work', '.lock'); const old = new Date(Date.now() - 10 * 60000);
  utimesSync(lock, old, old);
  const successor = await s.acquireLock('DBB-20261205-BBBBBB', staleAfter, new Date());
  await oldOwner.touch(); await oldOwner.release();
  assert.equal((await s.lockInfo(new Date(), staleAfter)).held, true);
  assert.equal((await s.lockInfo(new Date(), staleAfter)).stale, false);
  await successor.release();
});

// ================================================================================================ [real fs] crash recovery
test('[real fs] recovery: a job whose process died is marked FAILED(INTERRUPTED); a fresh job is left alone', async () => {
  const root = tmp('dbb-root-'); const s = new DbBackupStorage(root); await s.ensureWritable();
  const dead = newJobRecord({ id: 'DBB-20261205-DEAD01', now: new Date(NOW.getTime() - 3600000), database: 'db', environment: 't', requestedBy: 'u' });
  dead.status = 'RUNNING';
  await s.createJob(dead);
  mkdirSync(s.workDirOf(dead.id), { recursive: true }); writeFileSync(s.partialPathOf(dead.id), 'half');
  const live = newJobRecord({ id: 'DBB-20261205-11FE01', now: NOW, database: 'db', environment: 't', requestedBy: 'u' });
  await s.createJob(live);
  const r = await s.recoverStale(NOW, 120000);
  assert.deepEqual(r, { failed: [dead.id], completed: [] });
  const f = await s.readJob(dead.id);
  assert.equal(f.status, 'FAILED'); assert.equal(f.failureCode, 'INTERRUPTED'); assert.equal(f.complete, false);
  assert.equal(existsSync(s.workDirOf(dead.id)), false);
  assert.equal((await s.readJob(live.id)).status, 'QUEUED');
});

test('[real fs] recovery: a committed dump with an intact manifest is completed; a dump WITHOUT a manifest is quarantined and never offered', async () => {
  const root = tmp('dbb-root-'); const s = new DbBackupStorage(root); await s.ensureWritable();
  const mk = async (id) => { const r = newJobRecord({ id, now: new Date(NOW.getTime() - 3600000), database: 'db', environment: 't', requestedBy: 'u' }); r.status = 'RUNNING'; await s.createJob(r); return r; };
  const okRec = await mk('DBB-20261205-0C0001'); const t = join(root, '.work', 'tmp1'); writeFileSync(t, 'GOOD-DUMP');
  await s.commit(okRec.id, t, { id: okRec.id, status: 'COMPLETED', complete: true, sizeBytes: 9, completedAt: NOW.toISOString() });
  const badRec = await mk('DBB-20261205-0C0002'); mkdirSync(s.dirOf(badRec.id), { recursive: true }); writeFileSync(s.dumpPathOf(badRec.id), 'ORPHAN');
  const r = await s.recoverStale(NOW, 120000);
  assert.deepEqual(r.completed, [okRec.id]); assert.deepEqual(r.failed, [badRec.id]);
  assert.equal((await s.readJob(okRec.id)).status, 'COMPLETED');
  assert.ok((await s.readJob(okRec.id)).warnings.some((w) => w.code === 'RECOVERED_AFTER_RESTART'));
  assert.equal((await s.readJob(badRec.id)).status, 'FAILED');
  assert.equal(existsSync(s.dirOf(badRec.id)), false, 'orphan removed from the backup area');
  assert.equal(readFileSync(join(root, '.incomplete', badRec.id, 'database.dump'), 'utf8'), 'ORPHAN', 'kept for an operator, not deleted');
  await assert.rejects(() => s.openDownload(badRec.id), (e) => e.kind === 'NOT_FOUND');
});

// ================================================================================================ [real fs] path traversal / access
test('[real fs] only strictly valid ids resolve; every path is derived from the id; traversal attempts are NOT_FOUND', async () => {
  const root = tmp('dbb-root-'); const s = new DbBackupStorage(root); await s.ensureWritable();
  writeFileSync(join(root, 'secret.txt'), 'top secret');
  const evil = ['../secret.txt', '..', '../../etc/passwd', 'DBB-20261205-ZZZZZZ', 'dbb-20261205-0a0b0c', 'DBB-20261205-0A0B0C/../../x', 'DBB-20261205-0A0B0C\0', 'DBB-20261205-0A0B0C.dump', ' DBB-20261205-0A0B0C', 'DBB-2026120-0A0B0C', '', 'DBB-20261205-0A0B0C\n', '%2e%2e%2fsecret', 'C:\\Windows\\win.ini', 'DBB-99999999-0A0B0C'.replace('99999999', '2026120A')];
  for (const id of evil) {
    assert.equal(isValidBackupId(id), false, JSON.stringify(id));
    for (const fn of [() => s.dumpPathOf(id), () => s.jobPathOf(id), () => s.dirOf(id), () => s.workDirOf(id)]) assert.throws(fn, (e) => e instanceof StorageError && e.kind === 'NOT_FOUND', JSON.stringify(id));
    await assert.rejects(() => s.openDownload(id), (e) => e.kind === 'NOT_FOUND');
    await assert.rejects(() => s.readJob(id), (e) => e.kind === 'NOT_FOUND');
  }
  // a valid id never maps outside the root
  const id = 'DBB-20261205-0A0B0C';
  for (const p of [s.dumpPathOf(id), s.jobPathOf(id), s.manifestPathOf(id), s.workDirOf(id), s.partialPathOf(id)]) assert.ok(p.startsWith(root + '/'), p);
  assert.throws(() => downloadFileName('x'));
  assert.equal(downloadFileName(id), `${id}.dump`);
});

test('[real fs] download is offered only for a COMPLETED record whose real file matches: not FAILED, not RUNNING, not a symlink, not a resized file', async () => {
  const { engine, storage, root } = makeEngine();
  const rec = await engine.enqueue('a'); await engine.idle();
  const d = await storage.openDownload(rec.id);
  assert.equal(d.fileName, `${rec.id}.dump`); assert.equal(d.bytes, statSync(storage.dumpPathOf(rec.id)).size); d.stream.destroy();
  // stray files in the layout are never listed or downloadable
  writeFileSync(join(root, '.jobs', 'notes.json'), '{}'); writeFileSync(join(root, '.jobs', '../evil.json'), '{}');
  const list = await storage.listJobs(1, 50);
  assert.deepEqual(list.items.map((i) => i.id), [rec.id]);
  // file replaced by a symlink to something else: refused
  const target = join(root, 'secret.txt'); writeFileSync(target, 'top secret');
  const dump = storage.dumpPathOf(rec.id);
  rmSync(dump, { force: true }); symlinkSync(target, dump);
  await assert.rejects(() => storage.openDownload(rec.id), (e) => e.kind === 'NOT_FOUND');
  rmSync(dump, { force: true }); writeFileSync(dump, 'tampered-size-differs-from-record-xxxxxxxxxxxxxxxxxxxxxxxxxx');
  await assert.rejects(() => storage.openDownload(rec.id), (e) => e.kind === 'UNREADABLE');
  rmSync(dump, { force: true });
  await assert.rejects(() => storage.openDownload(rec.id), (e) => e.kind === 'NOT_FOUND');
});

test('[real fs] listing: newest first, paginated, unreadable records are counted not crashed on', async () => {
  const root = tmp('dbb-root-'); const s = new DbBackupStorage(root); await s.ensureWritable();
  for (let i = 0; i < 5; i++) await s.createJob(newJobRecord({ id: `DBB-2026120${i + 1}-00000${i}`, now: new Date(NOW.getTime() + i * 86400000), database: 'db', environment: 't', requestedBy: 'u' }));
  writeFileSync(join(root, '.jobs', 'DBB-20261209-AAAAAA.json'), '{not json');
  const p1 = await s.listJobs(1, 2); const p3 = await s.listJobs(3, 2);
  assert.equal(p1.total, 5); assert.equal(p1.unreadable, 1);
  assert.deepEqual(p1.items.map((r) => r.id), ['DBB-20261205-000004', 'DBB-20261204-000003']);
  assert.equal(p3.items.length, 1);
});

// ================================================================================================ [pure] API projection
test('[pure] public view is an allow-list: no unknown key (and nothing like a path or connection string) can leave the server', () => {
  const rec = { ...newJobRecord({ id: 'DBB-20261205-0A0B0C', now: NOW, database: 'db', environment: 'test', requestedBy: 'u' }), connectionString: 'postgresql://u:p@h/db', path: '/var/x', PGPASSWORD: 'x', extra: 1 };
  const v = publicView(rec);
  assert.deepEqual(Object.keys(v).sort(), ['backupType', 'complete', 'completedAt', 'createdAt', 'database', 'databaseSizeBytes', 'diagnostic', 'downloadable', 'environment', 'failedAt', 'failureCode', 'failureMessage', 'format', 'id', 'integrity', 'progress', 'remoteBackup', 'retention', 'scheduleType', 'requestedBy', 'serverVersion', 'sizeBytes', 'startedAt', 'status', 'tool', 'toolVersion', 'warnings'].sort());
  assert.ok(!JSON.stringify(v).includes('postgresql://'));
  assert.equal(v.progress, null);
  const running = publicView({ ...rec, status: 'RUNNING' }, { bytesWritten: 1234 });
  assert.deepEqual(running.progress, { kind: 'bytes-written', bytesWritten: 1234 });
  assert.ok(!('percent' in running.progress) && !('percentage' in running.progress), 'no percentage is ever reported');
  assert.equal(publicView({ ...rec, status: 'COMPLETED', complete: false }).downloadable, false, 'COMPLETED without the complete flag is not downloadable');
});

test('[pure] retention selects only excess completed artifacts by kind and never removes history twice', () => {
  const make = (id, type, day, extra = {}) => ({ ...newJobRecord({ id, scheduleType: type, now: new Date(`2026-12-${day}T00:00:00.000Z`), database: 'db', environment: 'test', requestedBy: null }), status: 'COMPLETED', complete: true, ...extra });
  const records = [
    make('DBB-20261201-000001', 'DAILY', '01'), make('DBB-20261202-000002', 'DAILY', '02'), make('DBB-20261203-000003', 'DAILY', '03'),
    make('DBB-20261204-000004', 'WEEKLY', '04'), make('DBB-20261205-000005', 'WEEKLY', '05'),
    make('DBB-20261206-000006', 'MANUAL', '06'), make('DBB-20261207-000007', 'MANUAL', '07'),
    make('DBB-20261208-000008', 'DAILY', '08', { status: 'FAILED', complete: false }),
    make('DBB-20261209-000009', 'DAILY', '09', { retention: { localDeletedAt: '2026-12-10T00:00:00.000Z', remoteDeletedAt: '2026-12-10T00:00:00.000Z' } }),
  ];
  assert.deepEqual(retentionCandidates(records, { DAILY: 1, WEEKLY: 1, MANUAL: 1 }).map((r) => r.id).sort(), ['DBB-20261201-000001', 'DBB-20261202-000002', 'DBB-20261204-000004', 'DBB-20261206-000006'].sort());
});

// ================================================================================================ [source] permissions / wiring
test('[source] every route requires JwtAuthGuard + admin-tier role + system.db_backup; downloads are audited before streaming', () => {
  const src = strip(read('./db-backup.controller.ts'));
  assert.match(src, /@UseGuards\(JwtAuthGuard\)/); assert.match(src, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)/);
  const routes = [...src.matchAll(/@(Get|Post|Put|Patch|Delete)\(([^)]*)\)([^\n]*)/g)];
  assert.equal(routes.length, 5, 'health, start, list, get, download');
  for (const m of routes) assert.match(m[0], /@RequirePermissions\('system\.db_backup'\)/, `route ${m[2]} lacks the permission`);
  assert.ok(!/@(Put|Patch|Delete)\(/.test(src), 'no update/delete routes exist');
  assert.match(src, /@HttpCode\(202\)/);
  const svc = strip(read('./db-backup.service.ts'));
  const dl = svc.slice(svc.indexOf('async download('));
  assert.ok(dl.indexOf('openDownload') < dl.indexOf("'db_backup.download'"), 'audit follows opening the file and precedes the controller streaming');
  assert.match(strip(read('./db-backup.controller.ts')), /Cache-Control', 'no-store'/);
  assert.match(strip(read('./db-backup.controller.ts')), /X-Content-Type-Options', 'nosniff'/);
});

test('[source] the permission is registered once, sensitive, and NOT granted to Admin or Staff; Super Admin keeps the wildcard', async () => {
  const C = await import('../rbac/permission-catalog.ts');
  const keys = C.PERMISSION_CATALOG.map((p) => p.key);
  assert.equal(keys.filter((k) => k === 'system.db_backup').length, 1);
  assert.equal(new Set(keys).size, keys.length);
  assert.ok(!C.DEFAULT_ROLE_PERMISSIONS.admin.includes('system.db_backup')); assert.ok(!C.DEFAULT_ROLE_PERMISSIONS.staff.includes('system.db_backup'));
  assert.equal(C.DEFAULT_ROLE_PERMISSIONS['super-admin'], '*');
  assert.match(C.PERMISSION_CATALOG.find((p) => p.key === 'system.db_backup').description, /Super Admin/);
  // no other default role gained anything compared with before this phase
  const before = ['media.force_delete', 'orders.audit', 'orders.csv_archive', 'orders.export_internal', 'orders.force_process', 'orders.offload', 'orders.offload_restore', 'roles.manage'];
  assert.deepEqual(keys.filter((k) => !C.DEFAULT_ROLE_PERMISSIONS.admin.includes(k)).sort(), [...before, 'system.db_backup', 'system.db_restore_rehearsal'].sort()); // 09DBA added system.db_restore_rehearsal (Super Admin only)
});

test('[source] the module is wired and does not touch legacy backups, 09A, Phase 07, migrations or the schema', () => {
  assert.match(read('../../app.module.ts'), /DbBackupModule/);
  const mod = strip(read('./db-backup.module.ts'));
  assert.match(mod, /controllers: \[DbBackupController(, DbBackupVerificationController)?\]/); // 09CB adds the read-only verification controller
  const all = ['db-backup.exec.ts', 'db-backup.engine.ts', 'db-backup.service.ts', 'db-backup.storage.ts', 'db-backup.util.ts', 'db-backup.controller.ts', 'db-backup.module.ts'].map((f) => strip(read(`./${f}`))).join('\n');
  assert.ok(!/csv-archive|order-offloading|\/orders\//.test(all), 'no coupling to 09A / Phase 07 / orders');
  assert.ok(!/BackupsService|backups\.service|BackupRecord|backupRecord/.test(all), 'does not use the legacy BackupsService or its table');
  assert.ok(!/from '\.\.\/backups\/(?!backup\.util|r2-backup\.storage|backup-crypto')/.test(all), 'only the pure connection parser, R2 adapter and crypto helper are reused');
  const util = strip(read('./db-backup.util.ts')); assert.match(util, /import \{ parseConnection \} from '\.\.\/backups\/backup\.util'/);
});

test('[source] backup-only: no restore tool, no destructive or write SQL, no Prisma writes anywhere in the module', () => {
  const files = ['db-backup.exec.ts', 'db-backup.engine.ts', 'db-backup.service.ts', 'db-backup.storage.ts', 'db-backup.util.ts', 'db-backup.controller.ts'];
  for (const f of files) {
    const src = strip(read(`./${f}`));
    assert.ok(!/pg_restore|\bpsql\b|createdb|dropdb|--clean|--create\b|DROP\s|TRUNCATE|DELETE\s+FROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|ALTER\s+(TABLE|DATABASE)/i.test(src.replace(/'--create'|\/\/.*$/gm, '')), `${f}: restore / destructive SQL`);
    const readOnlyRoleSnapshot = f === 'db-backup.service.ts' ? src.replace(/reader\.\$queryRawUnsafe<Array<\{ snapshot: string \}>>\(ROLE_SNAPSHOT_SQL\)/, '') : src;
    assert.ok(!/\$executeRaw|\$executeRawUnsafe|\$queryRawUnsafe|\.\$transaction|prisma\.\w+\.(create|update|upsert|delete|deleteMany|updateMany|createMany)\(/.test(readOnlyRoleSnapshot), `${f}: no Prisma writes / unsafe raw (the service has one constant read-only role snapshot query)`);
  }
  const svc = strip(read('./db-backup.service.ts'));
  const raws = [...svc.replace(/reader\.\$queryRawUnsafe<Array<\{ snapshot: string \}>>\(ROLE_SNAPSHOT_SQL\)/, '').matchAll(/\$queryRaw[^`]*`([^`]*)`/g)].map((m) => m[1]);
  assert.equal(raws.length, 1); assert.match(raws[0], /^SELECT current_setting\('server_version_num'\) AS v, pg_database_size\(current_database\(\)\) AS s$/);
  // the removal APIs of fs are only used on files this module created itself (work folder, locks, temp names, its own failed commit folder)
  const storage = strip(read('./db-backup.storage.ts'));
  const rms = [...storage.matchAll(/fs\.rm\((.+?),\s*\{ recursive/g)].map((m) => m[1].trim());
  assert.deepEqual(rms.sort(), ['dir', 'join(base, name)', 'target', 'this.workDirOf(id)'].sort());
});

// ================================================================================================ [source] Docker / deployment
test('[source] Docker: the backend image installs the PostgreSQL client and fails the BUILD when pg_dump is missing; the backups volume is persistent and mounted', () => {
  const df = read('../../../Dockerfile');
  assert.match(df, /ARG PG_CLIENT_VERSION=\d+/); assert.match(df, /apk add --no-cache "postgresql\$\{PG_CLIENT_VERSION\}-client"/); assert.match(df, /for tool in pg_dump pg_restore psql/);
  const compose = read('../../../docker-compose.yml');
  assert.match(compose, /BACKUP_DIR: "\/var\/backups\/bikubuy"/); assert.match(compose, /- backups:\/var\/backups\/bikubuy/);
  assert.match(compose, /\n  backups:\n/, 'named volume declared (survives container recreation)');
  assert.match(compose, /image: postgres:16-alpine/);
  const m = /ARG PG_CLIENT_VERSION=(\d+)/.exec(df); assert.ok(Number(m[1]) >= 16, 'client major >= compose server major (16)');
  assert.equal(versionCompatibility(Number(m[1]), 16).compatible, true);
  // default storage lives under the mounted volume
  assert.equal(resolveRoot({ BACKUP_DIR: '/var/backups/bikubuy' }), '/var/backups/bikubuy/db-backup');
  assert.match(read('../../../.env.example'), /DB_BACKUP_DIR/);
});

test('[real fs/process] tool availability probe: working stub reports its version; a missing/invalid binary is TOOL_MISSING (what /db-backup/health relies on)', async () => {
  const bin = tmp('dbb-bin-'); const pg = stubPgDump(bin, GOOD, '18.1');
  const ok = await probePgDump(pg, { PATH: process.env.PATH });
  assert.deepEqual({ major: ok.major, text: ok.text }, { major: 18, text: '18.1' });
  await assert.rejects(() => probePgDump('/nonexistent/pg_dump', { PATH: process.env.PATH }), (e) => e instanceof DbBackupError && e.code === 'TOOL_MISSING');
  const notPg = join(bin, 'fake'); writeFileSync(notPg, '#!/bin/sh\necho hello\n'); chmodSync(notPg, 0o755);
  await assert.rejects(() => probePgDump(notPg, { PATH: process.env.PATH }), (e) => e.code === 'TOOL_MISSING');
});

test('[real fs] health helpers on a real directory: writable check, free-space figure, ephemeral heuristic', async () => {
  const s = new DbBackupStorage(join(tmp('dbb-root-'), 'nested', 'db-backup'));
  await s.ensureWritable(); assert.ok(existsSync(join(s.root, '.work')) && existsSync(join(s.root, '.jobs')));
  const free = await s.freeBytes(); assert.ok(free === null || free > 0);
  const eph = await s.looksEphemeral(); assert.ok(eph === null || typeof eph === 'boolean');
  const blocker = join(tmp('dbb-root-'), 'a-file'); writeFileSync(blocker, 'x');
  const ro = new DbBackupStorage(join(blocker, 'db-backup'));
  await assert.rejects(() => ro.ensureWritable(), (e) => e.kind === 'UNAVAILABLE' && !e.message.includes(blocker), 'unwritable storage is reported without leaking the path');
});

// ================================================================================================ [real pg_dump] optional
const REAL_URL = process.env.DB_BACKUP_TEST_DATABASE_URL;
const realTool = spawnSync('pg_dump', ['--version']).status === 0;
test('[real pg_dump] produces a genuine custom-format archive from a DISPOSABLE database (skipped unless DB_BACKUP_TEST_DATABASE_URL is set and pg_dump is installed)', { skip: !REAL_URL || !realTool ? 'no disposable PostgreSQL / pg_dump in this environment' : false }, async () => {
  const root = tmp('dbb-real-'); const storage = new DbBackupStorage(root);
  const cfg = { ...configFromEnv({}), minFreeBytes: 0 };
  const engine = new DbBackupEngine({ storage, cfg, now: () => new Date(), sourceUrl: () => REAL_URL, environment: 'test', probeTool: (env) => probePgDump('pg_dump', env), serverInfo: async () => null, runDump: (r) => runPgDump(r), baseEnv: process.env });
  const rec = await engine.enqueue('tester'); await engine.idle();
  const f = await storage.readJob(rec.id);
  assert.equal(f.status, 'COMPLETED', f.failureMessage ?? '');
  assert.equal(readFileSync(storage.dumpPathOf(rec.id)).subarray(0, 5).toString(), 'PGDMP');
});
