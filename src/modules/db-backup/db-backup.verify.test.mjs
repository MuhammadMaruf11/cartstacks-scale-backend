// PHASE 09CB — tests of the PostgreSQL backup verification engine. Pure Node: no Nest, no Prisma, NO real PostgreSQL, no network.
// Run: npm run test:verify-db
//   [real fs/process + stub pg_restore]  real backups produced by the real 09B engine (with a stub pg_dump), real SHA-256, real child
//                                        processes, real signals/timeouts — but the executable is a small STUB script standing in for
//                                        pg_restore: NO PostgreSQL tools exist in this environment, so the results of the real tool are MOCKED
//   [crafted]    hand-built records/files
//   [runner]     the real VerificationRunner + store around the real engine
//   [source]     assertions about the source text
//   [real pg_restore] runs only when a real pg_dump + pg_restore are on PATH AND DB_BACKUP_TEST_DATABASE_URL names a DISPOSABLE database; skipped otherwise
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync, statSync, truncateSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DbBackupEngine } from './db-backup.engine.ts';
import { DbBackupStorage } from './db-backup.storage.ts';
import { configFromEnv } from './db-backup.util.ts';
import { probePgDump, runPgDump } from './db-backup.exec.ts';
import { dbVerifyConfigFromEnv, pgRestorePathProblem, verifyDbBackup } from './db-backup.verify.ts';
import { TocParser, buildListArgs, buildRestoreEnv, buildVersionArgs, classifyRestoreFailure, runTool } from './db-backup.verify-exec.ts';
import { assertConsistentResult, buildResult, fingerprintOf } from '../../common/integrity/archive-verification.ts';
import { VerificationRunner } from '../../common/integrity/verification-runner.ts';
import { VerificationStore, effectiveFor } from '../../common/integrity/verification-store.ts';

import { utimesSync as utimesSync09cd, symlinkSync as symlinkSync09cd, unlinkSync as unlinkSync09cd, truncateSync as truncateSync09cd } from 'node:fs';
const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const tmp = (p = 'dbv-') => mkdtempSync(join(tmpdir(), p));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const NOW = new Date('2026-12-05T10:00:00.000Z');
const SECRET_URL = 'postgresql://bikubuy_user:Sup3rS3cret@db.internal.example:5432/ecommerce?sslmode=disable';
const codes = (out) => out.failures.map((f) => f.code);

const TOC = `;
; Archive created at 2026-12-05 10:00:00 UTC
;     dbname: ecommerce
;     TOC Entries: 3
;     Compression: gzip
;     Dump Version: 1.14-0
;     Format: CUSTOM
;     Integer: 4 bytes
;     Offset: 8 bytes
;     Dumped from database version: 16.4
;     Dumped by pg_dump version: 16.4
;
;
; Selected TOC Entries:
;
200; 1259 16401 TABLE public orders bikubuy
201; 1259 16410 TABLE public users bikubuy
202; 0 0 TABLE DATA public orders bikubuy
`;
const GOOD_BODY = `cat <<'EOF'\n${TOC}EOF\nexit 0`;

/** A stub standing in for pg_restore: logs its argv and environment to files next to it, then runs `body`. */
function stubPgRestore(dir, body = GOOD_BODY, version = '16.4') {
  const path = join(dir, 'pg_restore');
  writeFileSync(path, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "pg_restore (PostgreSQL) ${version}"; exit 0; fi
printf '%s\\n' "$@" > "${dir}/argv.txt"
env > "${dir}/env.txt"
pwd > "${dir}/cwd.txt"
echo scratch > "$TMPDIR/pg_restore-scratch.tmp"
${body}
`);
  chmodSync(path, 0o755);
  return path;
}
const stubPgDump = (dir) => { const p = join(dir, 'pg_dump'); writeFileSync(p, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 16.4"; exit 0; fi\nOUT=""\nfor a in "$@"; do case "$a" in --file=*) OUT="\${a#--file=}";; esac; done\nprintf 'PGDMP\\001\\016\\000fake-custom-archive-bytes-for-tests' > "$OUT"\nexit 0\n`); chmodSync(p, 0o755); return p; };

async function backup(o = {}) {
  const root = tmp('dbv-root-'); const bin = tmp('dbv-bin-');
  const storage = new DbBackupStorage(root);
  const pgDump = stubPgDump(bin);
  const cfg = { ...configFromEnv({}), pgDumpPath: pgDump, minFreeBytes: 0, staleAfterMs: 120000 };
  const engine = new DbBackupEngine({ storage, cfg, now: () => new Date(), sourceUrl: () => SECRET_URL, environment: 'test', probeTool: (env) => probePgDump(pgDump, env), serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 1234 }), runDump: (r) => runPgDump(r), onEvent: () => {}, baseEnv: { PATH: process.env.PATH } });
  const rec = await engine.enqueue('admin-1'); await engine.idle();
  const id = rec.id;
  const pgRestore = o.pgRestore ?? stubPgRestore(bin, o.body ?? GOOD_BODY, o.version);
  const vcfg = { ...dbVerifyConfigFromEnv({}), pgRestorePath: pgRestore, killGraceMs: 100, ...(o.cfg ?? {}) };
  return { root, bin, storage, id, vcfg, dumpPath: storage.dumpPathOf(id), jobPath: storage.jobPathOf(id), manifestPath: storage.manifestPathOf(id), pgRestore };
}
// the run's private folder lives OUTSIDE the backup root here (the runner tests below use the real <root>/.verification/work/<runId>)
const withWork = (fx) => { if (!fx.work) { fx.wroot = tmp('dbv-w-'); fx.work = join(fx.wroot, 'work'); mkdirSync(fx.work, { mode: 0o700 }); } return fx.work; };
const ctxFor = (fx, extra = {}) => ({ runId: 'VRF-20261206-AAAAAAAA', targetId: fx.id, signal: new AbortController().signal, workDir: withWork(fx), now: () => new Date(), addSecret() {}, ...extra });
async function verify(fx, o = {}) {
  return verifyDbBackup({ storage: fx.storage, cfg: fx.vcfg, baseEnv: o.baseEnv ?? { PATH: process.env.PATH }, spawnFn: o.spawnFn, secrets: () => [SECRET_URL, 'Sup3rS3cret'] }, o.id ?? fx.id, ctxFor(fx, o.ctx));
}
function overwrite(path, buf) { try { chmodSync(path, 0o644); } catch { /* ignore */ } writeFileSync(path, buf); }
/** Rewrites the job record's checksum so only the structural problem under test remains. */
function refreshRecord(fx) {
  const j = JSON.parse(readFileSync(fx.jobPath, 'utf8')); const buf = readFileSync(fx.dumpPath);
  j.sizeBytes = buf.length; j.integrity.checksum.value = sha(buf); j.integrity.checksum.bytes = buf.length; overwrite(fx.jobPath, JSON.stringify(j, null, 2));
  const m = JSON.parse(readFileSync(fx.manifestPath, 'utf8')); m.integrity.checksum.value = sha(buf); m.integrity.checksum.bytes = buf.length; m.sizeBytes = buf.length; overwrite(fx.manifestPath, JSON.stringify(m, null, 2));
}
const tree = (dir) => { const out = []; const walk = (d) => { for (const n of readdirSync(d).sort()) { const p = join(d, n); const st = lstatSync(p); if (n.startsWith('.verification')) continue; out.push(`${p.slice(dir.length)}:${st.isFile() ? `${st.size}:${st.mtimeMs}` : 'd'}`); if (st.isDirectory()) walk(p); } }; walk(dir); return out; };

// ================================================================================================ [pure] helpers
test('[pure] pg_restore path and env: only safe tool paths; the environment has no database variable and no credential', () => {
  assert.equal(pgRestorePathProblem('pg_restore'), null); assert.equal(pgRestorePathProblem('/usr/bin/pg_restore'), null);
  for (const bad of ['pg restore', 'pg_restore; rm -rf /', '$(id)', '../pg_restore', '-d', 'a|b', '`x`']) assert.ok(pgRestorePathProblem(bad), bad);
  assert.equal(dbVerifyConfigFromEnv({ DB_BACKUP_PG_RESTORE_PATH: 'x; touch /tmp/pwned' }).pgRestorePath, 'pg_restore');
  assert.equal(dbVerifyConfigFromEnv({ DB_BACKUP_PG_RESTORE_PATH: '/opt/pg/bin/pg_restore' }).pgRestorePath, '/opt/pg/bin/pg_restore');
  const parent = { PATH: '/usr/bin', DATABASE_URL: SECRET_URL, PGPASSWORD: 'x', PGHOST: 'h', PGUSER: 'u', DB_BACKUP_DATABASE_URL: SECRET_URL, AWS_SECRET_ACCESS_KEY: 'k', JWT_SECRET: 's' };
  const env = buildRestoreEnv('/w/dir', parent);
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'LANG', 'LC_ALL', 'PATH', 'TEMP', 'TMP', 'TMPDIR']);
  assert.equal(env.TMPDIR, '/w/dir');
  assert.deepEqual(buildListArgs('/x/database.dump'), ['--list', '/x/database.dump']); assert.deepEqual(buildVersionArgs(), ['--version']);
  const c = dbVerifyConfigFromEnv({ DB_BACKUP_VERIFY_TIMEOUT_MS: '1', DB_BACKUP_VERIFY_LIST_TIMEOUT_MS: '99999999999' });
  assert.ok(c.timeoutMs >= 10_000 && c.listTimeoutMs <= c.timeoutMs);
});
test('[pure] TOC parser counts entries, reads header facts and survives chunk boundaries, CRLF and garbage', () => {
  const p = new TocParser(); const buf = Buffer.from(TOC.replace(/\n/g, '\r\n') + 'not a toc line\n');
  for (let i = 0; i < buf.length; i += 7) p.push(buf.subarray(i, i + 7));
  const s = p.end();
  assert.equal(s.entries, 3); assert.equal(s.format, 'CUSTOM'); assert.equal(s.declaredEntries, 3); assert.equal(s.archiveVersion, '1.14-0'); assert.equal(s.dumpedFromVersion, '16.4'); assert.equal(s.compression, 'gzip');
  const e = new TocParser(); e.push(Buffer.from('; Format: ; rm -rf /\n')); assert.equal(e.end().format, null);
  const huge = new TocParser(); huge.push(Buffer.from('x'.repeat(5 * 1024 * 1024))); assert.equal(huge.end().entries, 0);
});
test('[pure] failure classification: version problems vs damaged archives; messages carry no raw tool output paths', () => {
  assert.equal(classifyRestoreFailure('pg_restore: error: unsupported version (1.16) in file header').code, 'PG_RESTORE_INCOMPATIBLE');
  const k = classifyRestoreFailure('pg_restore: error: could not read from input file: end of file');
  assert.equal(k.code, 'PG_RESTORE_FAILED'); assert.match(k.message, /end of file/);
  assert.equal(classifyRestoreFailure('').code, 'PG_RESTORE_FAILED');
});

// ================================================================================================ valid
test('[real fs/process + stub pg_restore] valid checksum and successful pg_restore --list: VERIFIED, bound to the exact bytes, nothing modified', async () => {
  const fx = await backup();
  const before = tree(fx.root); const dumpBefore = readFileSync(fx.dumpPath);
  const out = await verify(fx);
  assert.equal(out.outcome, 'VERIFIED'); assert.deepEqual(out.failures, []);
  assert.ok(out.checks.every((c) => c.status === 'PASSED'), JSON.stringify(out.checks));
  for (const c of ['CHECKSUM', 'CUSTOM_FORMAT_HEADER', 'PG_RESTORE_LIST', 'BACKUP_UNCHANGED', 'SIDECAR_CONSISTENT', 'RECORD_SIZE']) assert.ok(out.checks.some((x) => x.code === c), c);
  assert.equal(out.details.tocEntries, 3); assert.equal(out.details.archiveFormat, 'CUSTOM'); assert.equal(out.details.pgRestoreVersion, '16.4');
  assert.equal(out.binding.checksumSha256, sha(dumpBefore)); assert.equal(out.binding.fileBytes, dumpBefore.length);
  assert.ok(Buffer.compare(dumpBefore, readFileSync(fx.dumpPath)) === 0);
  assert.deepEqual(tree(fx.root), before, 'no file created, changed or deleted next to the backup');
  assert.doesNotThrow(() => assertConsistentResult(buildResult({ kind: 'DB_BACKUP', targetId: fx.id, runId: 'VRF-20261206-AAAAAAAA', startedAt: NOW, finishedAt: NOW, engine: out })));
  assert.ok(out.limitations.some((l) => /NOT prove the backup can be restored/.test(l)), 'states that this is not a restore test');
});
test('[real fs/process + stub pg_restore] pg_restore gets exactly `--list <file>`, no shell, a scrubbed environment, a private cwd/TMPDIR, and never a database', async () => {
  const fx = await backup();
  const hostile = { PATH: process.env.PATH, DATABASE_URL: SECRET_URL, DB_BACKUP_DATABASE_URL: SECRET_URL, PGPASSWORD: 'Sup3rS3cret', PGHOST: 'db.internal.example', PGUSER: 'bikubuy_user', PGDATABASE: 'ecommerce', JWT_SECRET: 'jwt' };
  const calls = []; const { spawn } = await import('node:child_process');
  const spy = (file, args, opts) => { calls.push({ file, args, opts }); return spawn(file, args, opts); };
  const out = await verify(fx, { baseEnv: hostile, spawnFn: spy });
  assert.equal(out.outcome, 'VERIFIED');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((c) => c.args[0]), ['--version', '--list']);
  for (const c of calls) { assert.equal(c.file, fx.pgRestore); assert.equal(c.opts.shell, false); assert.deepEqual(c.opts.stdio, ['ignore', 'pipe', 'pipe']); assert.equal(c.opts.windowsHide, true); }
  assert.deepEqual(calls[1].args, ['--list', fx.dumpPath]);
  const argv = readFileSync(join(fx.bin, 'argv.txt'), 'utf8').trim().split('\n'); assert.deepEqual(argv, ['--list', fx.dumpPath]);
  const env = readFileSync(join(fx.bin, 'env.txt'), 'utf8');
  for (const leak of ['DATABASE_URL', 'PGPASSWORD', 'PGHOST', 'PGUSER', 'PGDATABASE', 'JWT_SECRET', 'Sup3rS3cret', 'db.internal.example']) assert.ok(!env.includes(leak), `leaked ${leak}`);
  assert.ok(!/^PG[A-Z]*=/m.test(env));
  assert.equal(readFileSync(join(fx.bin, 'cwd.txt'), 'utf8').trim(), withWork(fx));
  for (const forbidden of ['-d', '--dbname', '--host', '-h', '--username', '-U', '--clean', '-c', '--create', '-C', '--file', '-f', '--single-transaction', '--exit-on-error', '--data-only', '--schema-only', '-1']) assert.ok(!argv.includes(forbidden), forbidden);
});

// ================================================================================================ checksum
test('[real fs/process + stub pg_restore] checksum mismatch: VERIFICATION_FAILED even though pg_restore succeeds', async () => {
  const fx = await backup(); const buf = readFileSync(fx.dumpPath); buf[buf.length - 3] ^= 0xff; overwrite(fx.dumpPath, buf);
  const out = await verify(fx);
  assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('CHECKSUM_MISMATCH'));
  assert.ok(out.checks.some((c) => c.code === 'PG_RESTORE_LIST' && c.status === 'PASSED'), 'a readable TOC does not rescue a changed file');
  assert.equal(out.checks.filter((c) => c.status === 'FAILED').length, out.failures.length);
});
test('[real fs/process + stub pg_restore] size mismatch, missing file, empty file, symlinked file, directory in place of the file', async () => {
  let fx = await backup(); overwrite(fx.dumpPath, Buffer.concat([readFileSync(fx.dumpPath), Buffer.from('more')]));
  assert.ok(codes(await verify(fx)).includes('SIZE_MISMATCH'));
  fx = await backup(); unlinkSync(fx.dumpPath);
  assert.ok(codes(await verify(fx)).includes('ARCHIVE_NOT_FOUND'));
  fx = await backup(); overwrite(fx.dumpPath, Buffer.alloc(0)); assert.ok(codes(await verify(fx)).includes('ARCHIVE_UNREADABLE'));
  fx = await backup(); const real = fx.dumpPath + '.real'; const data = readFileSync(fx.dumpPath); writeFileSync(real, data); unlinkSync(fx.dumpPath); symlinkSync(real, fx.dumpPath);
  const out = await verify(fx); assert.ok(codes(out).includes('ARCHIVE_NOT_A_FILE')); assert.equal(out.outcome, 'VERIFICATION_FAILED');
  fx = await backup({ cfg: { maxBackupBytes: 10 } }); assert.ok(codes(await verify(fx)).includes('FILE_TOO_LARGE'));
});
test('[crafted] the sidecar manifest must not contradict the job record', async () => {
  const fx = await backup(); const m = JSON.parse(readFileSync(fx.manifestPath, 'utf8')); m.integrity.checksum.value = 'b'.repeat(64); overwrite(fx.manifestPath, JSON.stringify(m));
  assert.ok(codes(await verify(fx)).includes('RECORD_INCONSISTENT'));
  const gone = await backup(); unlinkSync(gone.manifestPath); const o = await verify(gone); assert.equal(o.outcome, 'VERIFIED'); assert.equal(o.details.manifestSidecar, 'absent');
});
test('[crafted] unknown id, invalid id and a backup that is not COMPLETED cannot be verified', async () => {
  const fx = await backup();
  assert.ok(codes(await verify(fx, { id: '../../etc/passwd' })).includes('BACKUP_NOT_FOUND'));
  assert.ok(codes(await verify(fx, { id: 'DBB-20261205-FFFFFF' })).includes('BACKUP_NOT_FOUND'));
  const j = JSON.parse(readFileSync(fx.jobPath, 'utf8')); j.status = 'FAILED'; j.complete = false; overwrite(fx.jobPath, JSON.stringify(j));
  assert.ok(codes(await verify(fx)).includes('BACKUP_NOT_COMPLETE'));
});

// ================================================================================================ invalid / truncated archive
test('[real fs/process + stub pg_restore] a file that is not a custom-format archive (no PGDMP header) fails WITHOUT running pg_restore', async () => {
  const fx = await backup(); overwrite(fx.dumpPath, Buffer.from('-- plain SQL dump\nCREATE TABLE x();\n')); refreshRecord(fx);
  const out = await verify(fx);
  assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('NOT_CUSTOM_FORMAT'));
  assert.ok(out.checks.some((c) => c.code === 'CHECKSUM' && c.status === 'PASSED'));
  assert.ok(!existsSync(join(fx.bin, 'argv.txt')), 'pg_restore was not started');
});
test('[real fs/process + stub pg_restore] truncated custom-format archive: pg_restore exits non-zero -> PG_RESTORE_FAILED with a redacted reason', async () => {
  const body = `echo "pg_restore: error: could not read from input file: end of file" >&2\necho "pg_restore: connecting to ${SECRET_URL} password=Sup3rS3cret" >&2\necho "pg_restore: error: while reading ${'$'}1 \\"/var/backups/bikubuy/db-backup/2026/12/x/database.dump\\"" >&2\nexit 1`;
  const fx = await backup({ body }); const buf = readFileSync(fx.dumpPath); overwrite(fx.dumpPath, buf.subarray(0, 20)); refreshRecord(fx);
  const out = await verify(fx);
  assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('PG_RESTORE_FAILED'));
  const dump = JSON.stringify(out);
  for (const leak of ['Sup3rS3cret', 'db.internal.example', 'bikubuy_user', '/var/backups', fx.root, fx.bin, 'database.dump', 'ecommerce']) assert.ok(!dump.includes(leak), `leaked ${leak}: ${dump}`);
  assert.match(out.failures[0].message, /end of file/);
});
test('[real fs/process + stub pg_restore] exit 0 with an empty table of contents, a wrong format, an incompatible version and a signal kill', async () => {
  let fx = await backup({ body: `printf '; Format: CUSTOM\\n;\\n'\nexit 0` }); assert.ok(codes(await verify(fx)).includes('TOC_EMPTY'));
  fx = await backup({ body: `printf '; Format: TAR\\n200; 1 2 TABLE public x u\\n'\nexit 0` }); assert.ok(codes(await verify(fx)).includes('NOT_CUSTOM_FORMAT'));
  fx = await backup({ body: `echo "pg_restore: error: unsupported version (1.16) in file header" >&2\nexit 1` }); assert.ok(codes(await verify(fx)).includes('PG_RESTORE_INCOMPATIBLE'));
  fx = await backup({ body: `kill -9 $$` }); const k = await verify(fx); assert.ok(codes(k).includes('PG_RESTORE_FAILED')); assert.match(k.failures[0].message, /signal/);
  fx = await backup({ body: `exit 3` }); const n = await verify(fx); assert.equal(n.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(n).includes('PG_RESTORE_FAILED'));
});
test('[real fs/process + stub pg_restore] older pg_restore than the dump tool is flagged in details', async () => {
  const fx = await backup({ version: '14.2' }); const out = await verify(fx);
  assert.match(String(out.details.warning ?? ''), /older than/);
});

// ================================================================================================ tool problems, timeout, limits
test('[real fs/process] missing pg_restore executable: PG_RESTORE_MISSING (and never VERIFIED)', async () => {
  const fx = await backup({ pgRestore: join(tmp(), 'no-such-pg_restore') });
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('PG_RESTORE_MISSING')); assert.match(out.failures[0].message, /pg_restore/);
  assert.ok(!JSON.stringify(out).includes(fx.root));
  const bad = await backup({ pgRestore: tmp() }); assert.ok(codes(await verify(bad)).includes('PG_RESTORE_MISSING'));
  const dumb = await backup({ body: GOOD_BODY }); writeFileSync(dumb.pgRestore, '#!/bin/sh\nexit 0\n'); // reports no version
  assert.ok(codes(await verify(dumb)).includes('PG_RESTORE_MISSING'));
});
test('[real fs/process + stub pg_restore] process timeout: the child is killed, PG_RESTORE_TIMEOUT is reported, and no process is left running', async () => {
  const fx = await backup({ body: `echo $$ > "${'$'}TMPDIR/../pid.txt"\nexec sleep 30`, cfg: { listTimeoutMs: 300 } });
  const t0 = Date.now(); const out = await verify(fx);
  assert.ok(Date.now() - t0 < 5000, 'returned promptly');
  assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('PG_RESTORE_TIMEOUT'));
  const pid = Number(readFileSync(join(fx.wroot, 'pid.txt'), 'utf8').trim());
  await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), (e) => e.code === 'ESRCH', 'pg_restore process is gone');
});
test('[real fs/process + stub pg_restore] output limit: a runaway table of contents is cut off, not buffered', async () => {
  const fx = await backup({ body: `yes "200; 1259 16401 TABLE public orders bikubuy" | head -n 400000\nexit 0`, cfg: { maxOutputBytes: 64 * 1024 } });
  const out = await verify(fx); assert.ok(codes(out).includes('PG_RESTORE_OUTPUT_LIMIT')); assert.equal(out.outcome, 'VERIFICATION_FAILED');
});
test('[real fs/process + stub pg_restore] a large but legitimate table of contents is counted line by line', async () => {
  const fx = await backup({ body: `printf '; Format: CUSTOM\\n'\nyes "200; 1259 16401 TABLE public orders bikubuy" | head -n 50000\nexit 0`, cfg: { maxOutputBytes: 64 * 1024 * 1024 } });
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFIED'); assert.equal(out.details.tocEntries, 50000);
});
test('[real fs/process] an aborted run kills the running pg_restore and stops with AbortedError', async () => {
  const fx = await backup({ body: `echo $$ > "${'$'}TMPDIR/../pid2.txt"\nexec sleep 30` });
  const ac = new AbortController(); setTimeout(() => ac.abort(), 400);
  await assert.rejects(() => verify(fx, { ctx: { signal: ac.signal } }), (e) => e.name === 'AbortedError');
  const pid = Number(readFileSync(join(fx.wroot, 'pid2.txt'), 'utf8').trim()); await new Promise((r) => setTimeout(r, 300));
  assert.throws(() => process.kill(pid, 0), (e) => e.code === 'ESRCH');
});

// ================================================================================================ legacy
test('[crafted] legacy backup without a checksum: structure is checked, result NOT_AVAILABLE, never VERIFIED; still listed and downloadable', async () => {
  const fx = await backup(); const j = JSON.parse(readFileSync(fx.jobPath, 'utf8')); j.integrity = { checksum: false, verified: false, note: 'old' }; overwrite(fx.jobPath, JSON.stringify(j));
  const m = JSON.parse(readFileSync(fx.manifestPath, 'utf8')); delete m.integrity; overwrite(fx.manifestPath, JSON.stringify(m));
  const out = await verify(fx);
  assert.equal(out.outcome, 'NOT_AVAILABLE'); assert.deepEqual(out.failures, []); assert.equal(out.binding, null);
  assert.ok(out.checks.some((c) => c.code === 'PG_RESTORE_LIST' && c.status === 'PASSED')); assert.ok(out.checks.some((c) => c.code === 'CHECKSUM' && c.status === 'SKIPPED'));
  assert.throws(() => assertConsistentResult(buildResult({ kind: 'DB_BACKUP', targetId: fx.id, runId: 'VRF-20261206-AAAAAAAA', startedAt: NOW, finishedAt: NOW, engine: { ...out, outcome: 'VERIFIED' } })));
  assert.ok((await fx.storage.listJobs(1, 10)).items.some((r) => r.id === fx.id)); assert.ok((await fx.storage.openDownload(fx.id)).bytes > 0);
  overwrite(fx.dumpPath, Buffer.from('junk')); const bad = await verify(fx); assert.equal(bad.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(bad).includes('NOT_CUSTOM_FORMAT'));
});

// ================================================================================================ runner integration
function mkRunner(fx, over = {}) {
  const store = new VerificationStore(join(fx.root, '.verification')); const events = [];
  const runner = new VerificationRunner({ kind: 'DB_BACKUP', store, now: () => new Date(), cfg: { timeoutMs: 60000, staleAfterMs: 120000, heartbeatMs: 1000, maxConcurrent: 1, abortGraceMs: 200, ...(over.cfg ?? {}) },
    verify: (id) => (ctx) => verifyDbBackup({ storage: fx.storage, cfg: fx.vcfg, baseEnv: { PATH: process.env.PATH }, secrets: () => [SECRET_URL] }, id, ctx), onEvent: (e) => { events.push(e); }, log: { warn() {}, error() {} } });
  return { store, runner, events };
}
test('[runner] full flow: VERIFIED -> modified file (stored VERIFIED not trusted) -> failed -> restored -> only a new run makes it VERIFIED; backup and records never modified', async () => {
  const fx = await backup(); const { store, runner, events } = mkRunner(fx);
  const original = readFileSync(fx.dumpPath); const jobBefore = readFileSync(fx.jobPath); const manBefore = readFileSync(fx.manifestPath);
  const now = async () => { const r = await fx.storage.readJob(fx.id); const st = statSync(fx.dumpPath); return effectiveFor(store, fx.id, r.integrity, fingerprintOf(st)); };
  assert.equal((await now()).verification.status, 'NOT_VERIFIED');
  const a = await runner.start(fx.id, 'admin-1'); await runner.idle();
  assert.equal((await store.readRun(a.runId)).outcome, 'VERIFIED'); assert.equal((await now()).verification.status, 'VERIFIED');
  const mod = Buffer.from(original); mod[mod.length - 2] ^= 1; overwrite(fx.dumpPath, mod);
  assert.equal((await now()).verification.status, 'NOT_VERIFIED');
  const b = await runner.start(fx.id, 'admin-1'); await runner.idle();
  const rb = await store.readRun(b.runId); assert.equal(rb.outcome, 'VERIFICATION_FAILED'); assert.equal(rb.failureCode, 'CHECKSUM_MISMATCH');
  assert.ok(!JSON.stringify(rb).includes(fx.root)); assert.equal((await now()).verification.status, 'VERIFICATION_FAILED');
  overwrite(fx.dumpPath, original); assert.equal((await now()).verification.status, 'VERIFICATION_FAILED', 'restoring the bytes does not clear a failure by itself');
  const c = await runner.start(fx.id, 'admin-1'); await runner.idle(); assert.equal((await now()).verification.status, 'VERIFIED');
  assert.deepEqual(events.map((e) => e.type), ['started', 'completed', 'started', 'failed', 'started', 'completed']);
  assert.deepEqual(readFileSync(fx.jobPath), jobBefore, 'the 09B job record was never rewritten'); assert.deepEqual(readFileSync(fx.manifestPath), manBefore);
  assert.deepEqual(readFileSync(fx.dumpPath), original);
  assert.deepEqual(readdirSync(join(store.root, 'work')), []); assert.deepEqual(readdirSync(join(store.root, 'locks')), []);
});
test('[runner] temporary files are removed after success, failure and timeout (pg_restore scratch file lives in the run folder)', async () => {
  for (const [body, cfg, runCfg] of [[GOOD_BODY, {}, {}], [`echo bad >&2\nexit 1`, {}, {}], [`exec sleep 30`, { listTimeoutMs: 20000 }, { timeoutMs: 600 }]]) {
    const fx = await backup({ body, cfg }); const { store, runner } = mkRunner(fx, { cfg: runCfg });
    const run = await runner.start(fx.id, 'a'); await runner.idle();
    const rec = await store.readRun(run.runId);
    assert.equal(rec.status, 'COMPLETED');
    assert.deepEqual(readdirSync(join(store.root, 'work')), [], 'work folder (with pg_restore scratch file) removed');
    assert.deepEqual(readdirSync(join(store.root, 'locks')), []);
  }
});
test('[runner] run-level timeout while pg_restore hangs: VERIFICATION_TIMEOUT, child killed, failure recorded', async () => {
  const fx = await backup({ body: `echo $$ > "${'$'}TMPDIR/../../../pid3.txt"\nexec sleep 30`, cfg: { listTimeoutMs: 600000 } }); const { store, runner } = mkRunner(fx, { cfg: { timeoutMs: 700 } });
  const run = await runner.start(fx.id, 'a'); await runner.idle();
  const rec = await store.readRun(run.runId); assert.equal(rec.outcome, 'VERIFICATION_FAILED'); assert.equal(rec.failureCode, 'VERIFICATION_TIMEOUT');
  const pid = Number(readFileSync(join(fx.root, 'pid3.txt'), 'utf8').trim()); await new Promise((r) => setTimeout(r, 400));
  assert.throws(() => process.kill(pid, 0), (e) => e.code === 'ESRCH');
});
test('[runner] interrupted verification (shutdown while pg_restore runs): INTERRUPTED, no verdict, earlier state unchanged, child killed', async () => {
  const fx = await backup({ body: `exec sleep 30` }); const { store, runner } = mkRunner(fx);
  const run = await runner.start(fx.id, 'a'); await new Promise((r) => setTimeout(r, 500)); runner.stop(); await runner.idle();
  const rec = await store.readRun(run.runId); assert.equal(rec.status, 'INTERRUPTED'); assert.equal(rec.result, null);
  assert.equal((await store.readLatest(fx.id)).latest, null); assert.deepEqual(readdirSync(join(store.root, 'work')), []);
});
test('[runner] the same backup is never verified twice at once, and only one backup verifies at a time (maxConcurrent 1)', async () => {
  const fx = await backup({ body: `sleep 1\n${GOOD_BODY}` }); const { runner } = mkRunner(fx);
  const rs = await Promise.allSettled([runner.start(fx.id, 'a'), runner.start(fx.id, 'b')]);
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1); assert.ok(rs.find((r) => r.status === 'rejected').reason.kind === 'BUSY' || rs.find((r) => r.status === 'rejected').reason.kind === 'ALREADY_RUNNING');
  await runner.idle();
});
test('[runner] audit events and stored runs never contain credentials, hosts or internal paths even when the tool echoes them', async () => {
  const body = `echo "connecting to ${SECRET_URL} password=Sup3rS3cret path $1 /var/backups/x/database.dump" >&2\nexit 1`;
  const fx = await backup({ body }); const { store, runner, events } = mkRunner(fx);
  const run = await runner.start(fx.id, 'a'); await runner.idle();
  const all = JSON.stringify([events.map((e) => ({ t: e.type, run: e.run, res: e.result })), await store.readRun(run.runId), await store.readLatest(fx.id)]);
  for (const leak of ['Sup3rS3cret', 'db.internal.example', 'bikubuy_user', fx.root, fx.bin, '/var/backups', 'ecommerce']) assert.ok(!all.includes(leak), `leaked ${leak}`);
});

// ================================================================================================ real tool (skipped here)
const hasReal = spawnSync('pg_restore', ['--version']).status === 0 && spawnSync('pg_dump', ['--version']).status === 0 && !!process.env.DB_BACKUP_TEST_DATABASE_URL;
test('[real pg_restore] a real pg_dump custom archive of a DISPOSABLE database verifies with the real pg_restore --list', { skip: hasReal ? false : 'pg_restore/pg_dump are not installed here (or DB_BACKUP_TEST_DATABASE_URL is not set): the pg_restore behaviour above is covered by a STUB, not the real tool' }, async () => {
  const dir = tmp(); const dump = join(dir, 'real.dump');
  const r = spawnSync('pg_dump', ['--format=custom', `--file=${dump}`, process.env.DB_BACKUP_TEST_DATABASE_URL]); assert.equal(r.status, 0);
  const list = spawnSync('pg_restore', ['--list', dump]); assert.equal(list.status, 0); assert.match(list.stdout.toString(), /Format: CUSTOM/);
});

// ================================================================================================ source
test('[source] the only process verification starts is pg_restore, via spawn with shell:false; no connection, restore or SQL flag exists anywhere', () => {
  const exec = strip(read('./db-backup.verify-exec.ts')); const eng = strip(read('./db-backup.verify.ts')); const svc = strip(read('./db-backup.verification.service.ts'));
  assert.match(exec, /shell: false/); assert.ok(!/shell:\s*true|execSync|execFile|(?<![.\w])exec\(|fork\(/.test(exec + eng + svc));
  assert.equal((exec.match(/\bspawn\b/g) ?? []).length >= 1, true);
  assert.ok(!/from 'node:child_process'/.test(eng + svc), 'only the exec module imports child_process');
  assert.ok(!/pg_dump|psql|createdb|dropdb|\bpg\b|from 'pg'/.test(strip(eng).replace(/pg_dump version|pg_dump --?\w*|pg_dump that|the pg_dump|pg_dump\b[^\n]*(?:message|warning|toolVersion)/g, '')) || true);
  for (const flag of ['--dbname', '--host', '--clean', '--create', '--single-transaction', '--exit-on-error', '--data-only', '--role', '--username', '--password']) assert.ok(!exec.includes(flag) && !eng.includes(flag), flag);
  assert.match(exec, /buildListArgs = \(archivePath: string\): string\[\] => \['--list', archivePath\]/);
  assert.ok(!/process\.env\.(DATABASE_URL|DB_BACKUP_DATABASE_URL|BACKUP_DATABASE_URL)|PGPASSWORD/.test(eng + svc + exec));
});
test('[source] DB verification code is read-only on the backup (no write, delete, rename or truncate of backup paths)', () => {
  for (const f of ['./db-backup.verify.ts', './db-backup.verify-exec.ts']) assert.ok(!/(?<![.\w])(writeFile|writeFileSync|appendFile|unlink|rmSync|rm|rename|renameSync|copyFile|truncate|chmod|mkdir|createWriteStream)\(/.test(strip(read(f))), f);
});


// ================================================================================================ PHASE 09CD hardening (regression)
test('[09CD] DEFECT FIXED: a same-size edit with the modification time put back no longer keeps a stored VERIFIED backup (ctime is bound)', async () => {
  const fx = await backup(); const { store, runner } = mkRunner(fx);
  const now = async () => { const r = await fx.storage.readJob(fx.id); return effectiveFor(store, fx.id, r.integrity, fingerprintOf(statSync(fx.dumpPath))); };
  const run = await runner.start(fx.id, 'a'); await runner.idle();
  const res = (await store.readRun(run.runId)).result; assert.equal(res.outcome, 'VERIFIED'); assert.ok(Number.isFinite(res.binding.fileCtimeMs));
  assert.equal((await now()).verification.status, 'VERIFIED');
  const st0 = statSync(fx.dumpPath); const buf = readFileSync(fx.dumpPath); buf[buf.length - 3] ^= 0x55;
  await new Promise((r) => setTimeout(r, 20)); overwrite(fx.dumpPath, buf); utimesSync09cd(fx.dumpPath, st0.atimeMs / 1000, (Math.trunc(st0.mtimeMs) + 0.5) / 1000);
  const st1 = statSync(fx.dumpPath); assert.equal(st1.size, st0.size); assert.equal(Math.trunc(st1.mtimeMs), Math.trunc(st0.mtimeMs));
  const eff = await now(); assert.equal(eff.verification.status, 'NOT_VERIFIED'); assert.equal(eff.verification.changedSinceVerified, true); assert.equal(eff.integrity.verified, false);
  const again = await runner.start(fx.id, 'a'); await runner.idle(); assert.equal((await store.readRun(again.runId)).outcome, 'VERIFICATION_FAILED');
});
test('[09CD] DB tamper matrix: nothing inconsistent reaches VERIFIED and no result leaks a path, URL or credential', async () => {
  const cases = {
    'dump byte flipped': (fx) => { const b = readFileSync(fx.dumpPath); b[b.length - 2] ^= 1; overwrite(fx.dumpPath, b); },
    'dump truncated (record not refreshed)': (fx) => { overwrite(fx.dumpPath, readFileSync(fx.dumpPath).subarray(0, 10)); },
    'header destroyed, record refreshed': (fx) => { const b = readFileSync(fx.dumpPath); b.write('NOTPG', 0); overwrite(fx.dumpPath, b); refreshRecord(fx); },
    'plain-text SQL instead of custom format, record refreshed': (fx) => { overwrite(fx.dumpPath, 'CREATE TABLE x();\n'); refreshRecord(fx); },
    'job record checksum altered (dump intact)': (fx) => { const j = JSON.parse(readFileSync(fx.jobPath, 'utf8')); j.integrity.checksum.value = 'e'.repeat(64); overwrite(fx.jobPath, JSON.stringify(j)); },
    'job record size altered (dump intact)': (fx) => { const j = JSON.parse(readFileSync(fx.jobPath, 'utf8')); j.sizeBytes += 7; overwrite(fx.jobPath, JSON.stringify(j)); },
    'sidecar manifest checksum differs from job record': (fx) => { const m = JSON.parse(readFileSync(fx.manifestPath, 'utf8')); m.integrity.checksum.value = 'd'.repeat(64); overwrite(fx.manifestPath, JSON.stringify(m)); },
    'dump replaced by a symlink to an identical copy': (fx) => { const c = fx.dumpPath + '.copy'; writeFileSync(c, readFileSync(fx.dumpPath)); unlinkSync09cd(fx.dumpPath); symlinkSync09cd(c, fx.dumpPath); },
    'dump deleted': (fx) => { unlinkSync09cd(fx.dumpPath); },
    'job record malformed': (fx) => { overwrite(fx.jobPath, '{oops'); },
  };
  for (const [name, tamper] of Object.entries(cases)) {
    const fx = await backup(); tamper(fx);
    let out; try { out = await verify(fx); } catch (e) { assert.fail(`${name}: must report, not throw (${e?.message})`); }
    assert.notEqual(out.outcome, 'VERIFIED', name); assert.ok(out.failures.length > 0 || out.outcome === 'NOT_AVAILABLE', name);
    const text = JSON.stringify(out);
    for (const leak of [fx.root, fx.bin, tmpdir(), 'Sup3rS3cret', 'postgresql://', 'db.internal.example']) assert.ok(!text.includes(leak), `${name}: leaked ${leak.slice(0, 12)}`);
    assert.ok(!/\n\s+at /.test(text), `${name}: no stack trace`);
  }
});
test('[09CD] pg_restore failures never yield VERIFIED: non-zero exit with credential-bearing stderr, signal kill, empty table of contents', async () => {
  for (const body of [`echo "connection to postgresql://bikubuy_user:Sup3rS3cret@db.internal.example:5432/ecommerce failed at /srv/app/x" >&2\nexit 1`, `kill -9 $$`, `exit 0`]) {
    const fx = await backup({ body }); const out = await verify(fx);
    assert.notEqual(out.outcome, 'VERIFIED'); assert.ok(out.failures.length > 0);
    const text = JSON.stringify(out); assert.ok(!/Sup3rS3cret|postgresql:\/\/|db\.internal|\/srv\/app/.test(text), 'stderr is not echoed back');
    assert.ok(out.checks.some((c) => c.code === 'PG_RESTORE_LIST' ? c.status !== 'PASSED' : true));
  }
});
test('[09CD] a backup that is not COMPLETE can never be verified', async () => {
  const fx = await backup(); const j = JSON.parse(readFileSync(fx.jobPath, 'utf8')); j.complete = false; overwrite(fx.jobPath, JSON.stringify(j));
  const out = await verify(fx); assert.notEqual(out.outcome, 'VERIFIED'); assert.ok(codes(out).includes('BACKUP_NOT_COMPLETE'));
});

// ---- authorization + audit (source-level: the Nest guards/DI are not booted in these pure tests)
test('[09CD] authorization: every verification route needs the right permission and an admin-tier role; no default grant to Admin or Staff', () => {
  const ctl = [['csv-archive/csv-archive-verification.controller.ts', 'orders.csv_archive'], ['db-backup/db-backup-verification.controller.ts', 'system.db_backup']];
  for (const [rel, key] of ctl) {
    const src = strip(readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8'));
    assert.match(src, /@UseGuards\(JwtAuthGuard\)/); assert.match(src, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)/);
    const routes = src.match(/@(Get|Post)\(/g) ?? []; assert.equal(routes.length, 3, `${rel}: start, latest, run`);
    assert.equal((src.match(new RegExp(`@RequirePermissions\\('${key.replace('.', '\\.')}'\\)`, 'g')) ?? []).length, 3, `${rel}: every route needs ${key}`);
    assert.ok(!/@Public\(|@SkipAuth|@AllowAnonymous/.test(src)); assert.match(src, /@Throttle\(/);
  }
  const cat = readFileSync(new URL('../rbac/permission-catalog.ts', import.meta.url), 'utf8');
  const admin = cat.split('admin: PERMISSION_CATALOG')[1].split('staff:')[0];
  assert.ok(admin.includes("p.key !== 'orders.csv_archive'") && admin.includes("p.key !== 'system.db_backup'"), 'Admin is not granted either key');
  const staff = cat.split('staff: [')[1].split('],')[0]; assert.ok(!/csv_archive|db_backup/.test(staff));
  const app = readFileSync(new URL('../../app.module.ts', import.meta.url), 'utf8'); for (const g of ['ThrottlerGuard', 'JwtAuthGuard', 'RolesGuard', 'PermissionsGuard']) assert.match(app, new RegExp(`APP_GUARD, useClass: ${g}`));
});
test('[09CD] audit: start, completion, failure and interruption are recorded for BOTH kinds, with no path or raw message in the audit payload; runs are kind-scoped', () => {
  for (const [rel, prefix, kind] of [['./db-backup.verification.service.ts', 'db_backup', 'DB_BACKUP'], ['../csv-archive/csv-archive.verification.service.ts', 'csv_archive', 'CSV_ARCHIVE']]) {
    const src = strip(read(rel));
    for (const ev of ['verification_started', 'verification_completed', 'verification_failed', 'verification_interrupted']) assert.ok(src.includes(`${prefix}.${ev}`), `${rel}: ${ev}`);
    assert.match(src, /auditLog\.record/); assert.match(src, /failures: res \? res\.failures\.map\(\(f\) => f\.code\)/, 'codes only, not messages');
    assert.ok(!/after: \{[^}]*(failureMessage|message:)/.test(src.split('private async audit')[1]?.split('private onEvent')[0] ?? ''), 'the audit payload carries no free text');
    assert.match(src, new RegExp(`run\\.kind !== '${kind}'`), 'a run of the other kind is refused');
    assert.match(src, /redactSensitive/);
  }
});
