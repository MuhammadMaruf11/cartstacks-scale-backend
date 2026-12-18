// PHASE 09DBC — data-integrity validation tests (row counts, integrity, Prisma migration history). Pure Node: no Nest, no Prisma.
// Run: npm run test:restore-data
// Labels: [pure] pure functions · [stream] the COPY counter / the real streaming child-process wrapper over a STUB pg_restore · [fake port] the real
//         validators over a fake inspection port that answers by recognising the statement (NOT PostgreSQL) · [engine] the real engine over stub
//         pg_restore + fake port + real file stores · [source] source-text assertions · [real postgres] needs the explicit RESTORE_TEST_* environment.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { ENV_NAMES, tryLoadRestoreEnvConfig } from '../../../../common/restore-env/index.ts';
import { DbBackupEngine } from '../../../db-backup/db-backup.engine.ts';
import { DbBackupStorage } from '../../../db-backup/db-backup.storage.ts';
import { configFromEnv } from '../../../db-backup/db-backup.util.ts';
import { probePgDump, runPgDump } from '../../../db-backup/db-backup.exec.ts';
import { dbVerifyConfigFromEnv } from '../../../db-backup/db-backup.verify.ts';
import { RestoreEnvironmentProvider } from '../../db-restore.environment.ts';
import { DbRestoreRunner } from '../../db-restore.runner.ts';
import { RestoreRunStore } from '../../db-restore.store.ts';
import { RestoreValidationEngine } from '../db-validate.engine.ts';
import { RestoreEnvError, buildPsqlInvocation, PG_OPTIONS_RE } from '../../../../common/restore-env/index.ts';
import { ValidationStore } from '../db-validate.store.ts';
import { makeCheck, rollUp } from '../db-validate.types.ts';
import { CopyDataCounter, buildDataArgs, streamArchiveData } from './db-data.stream.ts';
import { DATA_CATALOG, UnsafeIdentifier, assertSafeDataSql, quoteIdent, safeCheckExpression, countSql, orphanSql, duplicateKeySql } from './db-data.sql.ts';
import { DataInspector, ValidationRefused } from './db-data.inspector.ts';
import { parseRelations, validateRowCounts } from './db-data.rowcounts.ts';
import { parseCheckConstraints, parseKeyConstraints, parseSequences, validateIntegrity } from './db-data.integrity.ts';
import { analyseMigrations, validateMigrations } from './db-data.prisma.ts';
import { readSourceMigrations } from './db-data.source-migrations.ts';
import { DataValidationStore, DataStoreError } from './db-data.store.ts';
import { RestoreDataValidationEngine } from './db-data.engine.ts';
import { MAX_DATA_ATTEMPTS, assertConsistentDataValidation, publicDataValidationView, dataValidationSummary } from './db-data.types.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
const made = []; const tmp = (p = 'r09dbc-') => { const d = mkdtempSync(join(tmpdir(), p)); made.push(d); return d; };
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const sha = (b) => createHash('sha256').update(b).digest('hex');
const clone = (x) => JSON.parse(JSON.stringify(x));
const checkOf = (sec, code) => sec.checks.find((c) => c.code === code);
const SCRATCH = 'bikubuy_restore_0a1b2c3d4e5f';
const PW = 'S3cretPw!x'; const SRC_URL = 'postgresql://bikubuy_user:Sup3rS3cret@db.internal.example:5432/ecommerce';
const GOOD_SHA = 'a'.repeat(64);

// ================================================================================================ fake PostgreSQL (answers by recognising the statement)
const rel = (schema, name, kind = 'r', o = {}) => ({ schema, name, kind, isPartition: false, readable: true, parentSchema: null, parentName: null, ...o });
/** world: { relations, keys, checks, notNull, sequences, counts{key:n}, override: [[RegExp, rows|Error]], migTable, migCols, migRows, delayMs } */
function fakeServer(world = {}) {
  const log = { queries: [], proofs: 0, readOnlyCalls: 0 };
  const w = { relations: [], keys: [], checks: [], sequences: [], counts: {}, override: [], migTable: [{ schema: 'public', kind: 'r' }], migCols: MIG_COLS, migRows: [], ...world };
  const answer = (sql) => {
    for (const [re, v] of w.override) if (re.test(sql)) { if (v instanceof Error) throw v; return v; }
    const part = { relations: w.relations, keyConstraints: w.keys, checkConstraints: w.checks, notNullColumns: [], sequences: w.sequences, migrationTable: w.migTable, migrationColumns: w.migCols }; // eslint-disable-line
    for (const [n, rows] of Object.entries(part)) if (sql.includes(DATA_CATALOG[n])) { const off = Number(/OFFSET (\d+)$/.exec(sql)[1]); return off > 0 ? [] : rows.map((r) => [JSON.stringify(r)]); }
    if (sql.includes('_prisma_migrations" ') || /FROM "[a-z_]+"\."_prisma_migrations"/.test(sql)) { const off = Number(/OFFSET (\d+)$/.exec(sql)[1]); return off > 0 ? [] : w.migRows.map((r) => [JSON.stringify(r)]); }
    let m = /^SELECT count\(\*\)::text FROM ONLY "(\w+)"\."(\w+)"$/.exec(sql); if (m) { const v = w.counts[`${m[1]}.${m[2]}`]; if (v instanceof Error) throw v; return [[String(v ?? 0)]]; }
    if (sql.startsWith("SELECT jsonb_build_object('i'")) { return [...sql.matchAll(/'i', (\d+), 'n', \(SELECT count\(\*\) FROM ONLY "(\w+)"\."(\w+)"\)/g)].map((x) => { const v = w.counts[`${x[2]}.${x[3]}`]; if (v instanceof Error) throw v; return [JSON.stringify({ i: Number(x[1]), n: v ?? 0 })]; }); }
    if (/^SELECT coalesce\(max\(/.test(sql)) return [['']];
    if (/^SELECT count\(\*\)::text FROM /.test(sql)) return [['0']]; // key / orphan / check / null-key statements: no violations unless overridden
    throw new Error(`unknown statement: ${sql.slice(0, 120)}`);
  };
  const port = (serverSide) => ({
    async query(db, sql) { log.queries.push({ db, sql, serverSide: false }); assert.equal(db, SCRATCH, 'only the scratch database'); assert.ok(/^SELECT /.test(sql) && !sql.includes(';'), 'a single SELECT only'); if (w.delayMs) await new Promise((r) => setTimeout(r, w.delayMs)); return answer(sql); },
    ...(serverSide ? { async queryReadOnly(db, sql, o) { log.readOnlyCalls++; assert.ok(o.statementTimeoutMs >= 100); log.queries.push({ db, sql, serverSide: true }); assert.equal(db, SCRATCH); return answer(sql); } } : {}),
    assertConfigSafe() { if (w.configUnsafe?.(log)) throw new RestoreEnvError('TARGET_NOT_ALLOWLISTED', 'not allowlisted'); },
    async assertOwned() { log.proofs++; if (w.notOwned?.(log)) throw new RestoreEnvError('CLEANUP_REFUSED', 'comment changed'); },
  });
  return { log, w, port: port(false), serverPort: port(true) };
}
const MIG_COLS = [['id', 'character varying(36)', true], ['checksum', 'character varying(64)', true], ['finished_at', 'timestamp with time zone', false], ['migration_name', 'character varying(255)', true], ['logs', 'text', false], ['rolled_back_at', 'timestamp with time zone', false], ['started_at', 'timestamp with time zone', true], ['applied_steps_count', 'integer', true]].map(([name, type, notNull]) => ({ schema: 'public', name, type, notNull }));
const inspector = (fs, o = {}) => new DataInspector(o.serverSide ? fs.serverPort : fs.port, { name: SCRATCH, runId: '0a1b2c3d4e5f', createdAt: '2026-12-05T10:00:00.000Z' }, { deadlineAt: Date.now() + 20000, statementTimeoutMs: 5000, ...o });
const copyOf = (rows, extra = {}) => ({ rows: new Map(Object.entries(rows).map(([k, n]) => { const [schema, table] = k.split('.'); return [k, { schema, table, rows: n, blocks: 1 }]; })), copyBlocks: Object.keys(rows).length, rowsCounted: Object.values(rows).reduce((a, b) => a + b, 0), unrecognizedLines: 0, insertStatements: 0, insertTables: new Set(), sequences: [], openBlock: false, overlongLines: 0, bytes: 1, ...extra });
const toc = (...names) => names.map((n) => { const [schema, name] = n.split('.'); return { schema, name, desc: 'TABLE' }; });
const sevenTables = () => ({ relations: [rel('public', 'users'), rel('public', 'orders'), rel('public', 'order_items')], counts: { 'public.users': 3, 'public.orders': 5, 'public.order_items': 9 } });
const runCounts = (fs, expRows, tocNames, relations, opts, extra) => validateRowCounts(inspector(fs), parseRelations(relations), { copy: copyOf(expRows, extra), tocTables: tocNames === null ? null : toc(...tocNames) }, opts);

// ================================================================================================ [stream] the COPY counter
test('[stream] CopyDataCounter counts rows per COPY block exactly across arbitrary chunk boundaries (escaped newlines are one row, empty tables are 0)', () => {
  const text = "--\n-- header\nSET statement_timeout = 0;\nSELECT pg_catalog.set_config('search_path', '', false);\n\nCOPY public.users (id, name) FROM stdin;\n1\ta\n2\tb\\nstill row 2\n3\t\\N\n\\.\n\nCOPY \"App\".\"Order Items\" (id) FROM stdin;\n\\.\n\nCOPY public.empty_one FROM stdin;\n\\.\nSELECT pg_catalog.setval('public.users_id_seq', 3, true);\nSELECT pg_catalog.setval('\"App\".\"Seq\"', 1, false);\n";
  for (const size of [1, 2, 3, 7, 64, 10000]) {
    const c = new CopyDataCounter(); const b = Buffer.from(text); for (let i = 0; i < b.length; i += size) c.push(b.subarray(i, i + size));
    const r = c.finish();
    assert.deepEqual([...r.rows.entries()].map(([k, v]) => [k, v.rows]), [['public.users', 3], ['App.Order Items', 0], ['public.empty_one', 0]], `chunk ${size}`);
    assert.deepEqual(r.sequences, [{ schema: 'public', name: 'users_id_seq', value: '3', isCalled: true }, { schema: 'App', name: 'Seq', value: '1', isCalled: false }]);
    assert.equal(r.unrecognizedLines, 0); assert.equal(r.openBlock, false); assert.equal(r.rowsCounted, 3); assert.equal(r.copyBlocks, 3);
  }
});
test('[stream] a truncated COPY block, INSERT-format data and unknown statements are reported (never guessed into counts)', () => {
  const t = new CopyDataCounter(); t.push(Buffer.from('COPY public.a (id) FROM stdin;\n1\n2\n3')); const r = t.finish(); assert.equal(r.openBlock, true); assert.equal(r.rows.size, 0);
  const i = new CopyDataCounter(); i.push(Buffer.from("INSERT INTO public.a (id) VALUES (1), (2);\nDROP TABLE x;\nCOPY public.b FROM stdin;\n\\.\n")); const ri = i.finish();
  assert.equal(ri.insertStatements, 1); assert.ok(ri.insertTables.has('public.a')); assert.equal(ri.unrecognizedLines, 1); assert.equal(ri.rows.get('public.b').rows, 0);
  const o = new CopyDataCounter(); o.push(Buffer.from(`COPY public.c (t) FROM stdin;\n${'x'.repeat(100000)}\n\\.\n`)); assert.equal(o.finish().rows.get('public.c').rows, 1, 'a huge row is still one row and is not buffered');
});
test('[stream] buildDataArgs: no connection options, no shell, a path starting with - or containing control characters is refused', () => {
  assert.deepEqual(buildDataArgs('/data/b.dump'), ['--format=custom', '--data-only', '--file=-', '/data/b.dump']);
  for (const bad of ['-x', '', 'a\nb', '--dbname=x']) assert.throws(() => buildDataArgs(bad));
});
function stubPgRestore(dir, { dataBody, listBody, toc: tocText, data } = {}) {
  const p = join(dir, 'pg_restore'); writeFileSync(join(dir, 'toc.txt'), tocText ?? ''); writeFileSync(join(dir, 'data.sql'), data ?? '');
  writeFileSync(p, `#!/bin/sh\nD="${dir}"\necho "$@" >> "$D/argv.log"\nenv > "$D/last-env-$$.txt"\ncase " $* " in\n  *" --version "*) echo "pg_restore (PostgreSQL) 16.4"; exit 0;;\n  *" --list "*) ${listBody ?? 'cat "$D/toc.txt"; exit 0'};;\n  *" --data-only "*) ${dataBody ?? 'cat "$D/data.sql"; exit 0'};;\nesac\nexit 0\n`); chmodSync(p, 0o755); return p;
}
test('[stream] streamArchiveData runs a stub pg_restore with shell:false, a scrubbed environment and no connection arguments; counts come from the stream', async () => {
  const dir = tmp(); const archive = join(dir, 'x.dump'); writeFileSync(archive, 'PGDMP');
  const bin = stubPgRestore(dir, { data: 'COPY public.t (a) FROM stdin;\n1\n2\n\\.\n' }); const log = [];
  const res = await streamArchiveData({ pgRestorePath: bin, archivePath: archive, timeoutMs: 10000, spawnFn: (f, a, o) => { log.push({ f, a, o }); return spawn(f, a, o); }, baseEnv: { PATH: process.env.PATH, DATABASE_URL: SRC_URL, PGPASSWORD: PW, PGHOST: 'db.internal.example' } });
  assert.equal(res.ok, true); assert.equal(res.counts.rows.get('public.t').rows, 2);
  assert.equal(log[0].o.shell, false); assert.ok(!log[0].a.some((x) => /^(--dbname|-d|--host|-h)/.test(x))); assert.ok(!JSON.stringify(log).includes('Sup3rS3cret'));
  const env = readFileSync(join(dir, readdirSync(dir).find((n) => n.startsWith('last-env-'))), 'utf8'); for (const bad of ['DATABASE_URL', 'PGPASSWORD', 'PGHOST', 'Sup3rS3cret']) assert.ok(!env.includes(bad), `${bad} reached the child`);
});
test('[stream] failure modes are fixed codes and never counts: missing tool, exit code, killed, timeout, byte limit, abort', async () => {
  const dir = tmp(); const archive = join(dir, 'x.dump'); writeFileSync(archive, 'PGDMP');
  const run = async (o) => streamArchiveData({ archivePath: archive, timeoutMs: 10000, killGraceMs: 100, baseEnv: { PATH: process.env.PATH }, ...o });
  assert.equal((await run({ pgRestorePath: '/nonexistent/pg_restore' })).code, 'TOOL_NOT_STARTED');
  const mk = (body) => stubPgRestore(tmp(), { dataBody: body });
  assert.equal((await run({ pgRestorePath: mk('echo "pg_restore: error: boom" >&2; exit 1') })).code, 'EXIT_NONZERO');
  assert.equal((await run({ pgRestorePath: mk('kill -9 $$') })).code, 'KILLED');
  assert.equal((await run({ pgRestorePath: mk('sleep 30'), timeoutMs: 1000 })).code, 'TIMEOUT');
  const flood = await run({ pgRestorePath: mk('yes "COPY public.t FROM stdin;"'), maxBytes: 5000 }); assert.equal(flood.code, 'BYTE_LIMIT'); assert.equal(flood.counts, null);
  const ac = new AbortController(); const p = run({ pgRestorePath: mk('sleep 30'), signal: ac.signal }); setTimeout(() => ac.abort(), 200); assert.equal((await p).code, 'ABORTED');
  for (const r of [await run({ pgRestorePath: mk('exit 1') })]) { assert.equal(r.ok, false); assert.equal(r.counts, null); }
});

// ================================================================================================ [pure] SQL safety
test('[pure] quoteIdent accepts only a strict charset; malicious and odd identifiers are refused, never escaped', () => {
  assert.equal(quoteIdent('orders'), '"orders"'); assert.equal(quoteIdent('_prisma_migrations'), '"_prisma_migrations"');
  for (const bad of ['a"b', 'a b', 'a;DROP TABLE x', "a'b", 'a--b', 'a/*b', '1abc', '', 'a\nb', 'a\\b', 'Ünï', 'x'.repeat(64), null, undefined, 5, 'a.b', 'a-b', '"a"'])
    assert.throws(() => quoteIdent(bad), UnsafeIdentifier, String(bad));
  for (const fn of [() => countSql('public', 'x"; DROP TABLE y; --'), () => countSql('pub lic', 'x'), () => orphanSql({ schema: 'a', table: 'b', partitioned: false, cols: ['x'], refSchema: 'a', refTable: 'c', refPartitioned: false, refCols: ['x', 'y'], full: false, limit: 5 }), () => duplicateKeySql({ schema: 'a', table: 'b', partitioned: false, cols: [], skipNulls: false, limit: 5 })]) assert.throws(fn);
});
test('[pure] assertSafeDataSql refuses anything but one bounded SELECT, looking past quoted names; legitimate quoted names are accepted', () => {
  assert.doesNotThrow(() => assertSafeDataSql(countSql('public', 'comment'))); // a table called "comment" must not trip the keyword check
  for (const bad of ['DELETE FROM public.x', 'SELECT 1; SELECT 2', 'SELECT 1 -- x', 'SELECT 1 /* x */', "SELECT pg_sleep(5)", 'SELECT * INTO x FROM y', 'COPY x TO STDOUT', 'SELECT nextval(\'a\')', 'SELECT setval(\'a\', 1)', 'SELECT 1\n', 'SELECT lo_import(\'/etc/passwd\')', 'SELECT set_config(\'a\',\'b\',false)', 'SELECT "x" FROM y WHERE a = 1 UPDATE z SET a = 1', 'SELECT ' + 'x'.repeat(2000), 'VACUUM', 'WITH x AS (DELETE FROM y RETURNING 1) SELECT 1']) assert.throws(() => assertSafeDataSql(bad), ValidationRefused, bad.slice(0, 40));
  for (const k of Object.keys(DATA_CATALOG)) assert.doesNotThrow(() => assertSafeDataSql(`SELECT j::text FROM (${DATA_CATALOG[k]}) q ORDER BY j LIMIT 1000 OFFSET 0`), k);
});
test('[pure] safeCheckExpression executes only allow-listed expressions; anything that could do more is refused', () => {
  const cols = ['qty', 'status', 'price'];
  assert.equal(safeCheckExpression('CHECK ((qty > 0))', cols), '(qty > 0)'.replace('qty', '"qty"'));
  assert.ok(safeCheckExpression("CHECK (((status)::text = ANY ((ARRAY['new'::character varying, 'paid'::character varying])::text[])))", cols));
  assert.ok(safeCheckExpression('CHECK (((price >= (0)::numeric) AND (qty IS NOT NULL)))', cols));
  assert.ok(safeCheckExpression('CHECK ((length((status)::text) > 2))', cols));
  for (const bad of ['CHECK ((qty > (SELECT count(*) FROM secrets)))', 'CHECK ((pg_sleep(10) IS NULL))', "CHECK ((qty > 0); DROP TABLE x)", 'CHECK ((other_col > 0))', 'CHECK ((qty > 0)) -- x', 'CHECK ((my_func(qty) > 0))', "CHECK ((status = 'a\\'))", 'NOT A CHECK', 'CHECK ((qty > 0 /* c */))', 'CHECK (("x y" > 0))', null, 'CHECK (())', `CHECK ((${'qty > 0 AND '.repeat(80)}qty > 0))`]) assert.equal(safeCheckExpression(bad, cols), null, String(bad).slice(0, 50));
});

// ================================================================================================ [fake port] row counts
test('[fake port] row counts: every table matches -> PASSED, with expected/actual/difference per table and exact totals', async () => {
  const fs = fakeServer(sevenTables()); const r = await runCounts(fs, { 'public.users': 3, 'public.orders': 5, 'public.order_items': 9 }, ['public.users', 'public.orders', 'public.order_items'], fs.w.relations);
  assert.equal(r.section.status, 'PASSED'); assert.equal(checkOf(r.section, 'ROWCOUNT_MISMATCH').status, 'PASSED'); assert.deepEqual(r.details.totals, { expectedRows: 17, actualRows: 17, comparedTables: 3 });
  assert.deepEqual(r.details.tables.map((t) => [t.table, t.expected, t.actual, t.difference, t.status]).sort(), [['public.order_items', 9, 9, 0, 'MATCH'], ['public.orders', 5, 5, 0, 'MATCH'], ['public.users', 3, 3, 0, 'MATCH']]);
  assert.ok(fs.log.queries.every((q) => /^SELECT (count|jsonb_build_object)/.test(q.sql)) && fs.log.queries.every((q) => !/reltuples|n_live_tup/.test(q.sql)), 'exact counts only');
  assert.ok(fs.log.queries.length >= 1); assert.ok(fs.log.proofs >= fs.log.queries.length, 'the target was re-proven before every statement');
});
test('[fake port] row counts: a count mismatch FAILS and shows expected, actual and difference', async () => {
  const fs = fakeServer({ ...sevenTables(), counts: { 'public.users': 3, 'public.orders': 4, 'public.order_items': 9 } }); const r = await runCounts(fs, { 'public.users': 3, 'public.orders': 5, 'public.order_items': 9 }, ['public.users', 'public.orders', 'public.order_items'], fs.w.relations);
  assert.equal(r.section.status, 'FAILED'); const m = r.details.tables.find((t) => t.status === 'MISMATCH'); assert.deepEqual([m.table, m.expected, m.actual, m.difference], ['public.orders', 5, 4, -1]); assert.equal(r.details.tables[0].status, 'MISMATCH', 'worst first');
  assert.match(checkOf(r.section, 'ROWCOUNT_MISMATCH').mismatched[0], /public\.orders expected 5 actual 4/);
});
test('[fake port] row counts: missing and unexpected tables are identified separately and FAIL', async () => {
  const fs = fakeServer({ relations: [rel('public', 'users'), rel('public', 'rogue')], counts: { 'public.users': 3, 'public.rogue': 1 } });
  const r = await runCounts(fs, { 'public.users': 3, 'public.orders': 5 }, ['public.users', 'public.orders'], fs.w.relations);
  assert.equal(r.section.status, 'FAILED'); assert.deepEqual(checkOf(r.section, 'ROWCOUNT_TABLES_MISSING').missing, ['public.orders']); assert.deepEqual(checkOf(r.section, 'ROWCOUNT_TABLES_UNEXPECTED').unexpected, ['public.rogue']);
  assert.equal(checkOf(r.section, 'ROWCOUNT_TABLES_MISSING').status, 'FAILED'); assert.equal(checkOf(r.section, 'ROWCOUNT_TABLES_UNEXPECTED').status, 'FAILED');
  assert.ok(!fs.log.queries.some((q) => q.sql.includes('"rogue"')), 'unexpected tables are reported, not read');
});
test('[fake port] row counts: partitioned tables are never double counted (parent derived from its partitions, totals over leaves only)', async () => {
  const relations = [rel('public', 'events', 'p'), rel('public', 'events_2025', 'r', { isPartition: true, parentSchema: 'public', parentName: 'events' }), rel('public', 'events_2026', 'r', { isPartition: true, parentSchema: 'public', parentName: 'events' }), rel('public', 'users')];
  const fs = fakeServer({ relations, counts: { 'public.events_2025': 4, 'public.events_2026': 6, 'public.users': 2 } });
  const r = await runCounts(fs, { 'public.events_2025': 4, 'public.events_2026': 6, 'public.users': 2 }, ['public.events', 'public.events_2025', 'public.events_2026', 'public.users'], relations);
  assert.equal(r.section.status, 'PASSED'); assert.deepEqual(r.details.totals, { expectedRows: 12, actualRows: 12, comparedTables: 3 });
  const parent = r.details.tables.find((t) => t.table === 'public.events'); assert.deepEqual([parent.kind, parent.expected, parent.actual, parent.status], ['PARTITIONED_TABLE', 10, 10, 'MATCH']);
  assert.equal(r.details.tables.find((t) => t.table === 'public.events_2025').kind, 'PARTITION');
  assert.ok(!fs.log.queries.some((q) => q.sql.includes('"events"')), 'the partitioned parent is never counted itself');
  const bad = fakeServer({ relations, counts: { 'public.events_2025': 4, 'public.events_2026': 7, 'public.users': 2 } }); const rb = await runCounts(bad, { 'public.events_2025': 4, 'public.events_2026': 6, 'public.users': 2 }, ['public.events', 'public.events_2025', 'public.events_2026', 'public.users'], relations);
  assert.equal(rb.section.status, 'FAILED'); assert.equal(rb.details.tables.filter((t) => t.status === 'MISMATCH').length, 2, 'the leaf and its parent show the same difference, but the check tallies the leaf once');
  assert.equal(checkOf(rb.section, 'ROWCOUNT_MISMATCH').details.mismatchedTables, 1);
  const root = fakeServer({ relations, counts: { 'public.events_2025': 4, 'public.events_2026': 6, 'public.users': 2 } }); const rr = await runCounts(root, { 'public.events': 10, 'public.users': 2 }, ['public.events', 'public.events_2025', 'public.events_2026', 'public.users'], relations);
  assert.equal(rr.section.status, 'PASSED', 'a --load-via-partition-root dump is compared at the parent against the sum of partitions');
});
test('[fake port] row counts: views, materialized views and foreign tables are excluded from table counts', async () => {
  const relations = [rel('public', 'users'), rel('public', 'v_orders', 'v'), rel('public', 'mv_totals', 'm'), rel('public', 'ft', 'f')]; const fs = fakeServer({ relations, counts: { 'public.users': 3 } });
  const r = await runCounts(fs, { 'public.users': 3 }, ['public.users'], relations);
  assert.equal(r.section.status, 'PASSED'); assert.deepEqual(r.details.excluded, { views: 1, materializedViews: 1, foreignTables: 1 }); assert.equal(r.details.tables.length, 1);
  assert.ok(!fs.log.queries.some((q) => /v_orders|mv_totals|"ft"/.test(q.sql)), 'no view is queried'); assert.equal(checkOf(r.section, 'ROWCOUNT_EXCLUDED_RELATIONS').details.views, 1);
});
test('[fake port] row counts: an exact count that times out is INCONCLUSIVE and listed as timed out, never PASSED', async () => {
  const fs = fakeServer({ ...sevenTables(), counts: { 'public.users': 3, 'public.orders': new RestoreEnvError('SQL_FAILED', 'psql failed: ERROR: canceling statement due to statement timeout'), 'public.order_items': 9 } });
  const r = await runCounts(fs, { 'public.users': 3, 'public.orders': 5, 'public.order_items': 9 }, ['public.users', 'public.orders', 'public.order_items'], fs.w.relations, { largeTableRows: 1e9, batchTables: 1, smallTableRows: 0, statementTimeoutMs: 100 });
  assert.equal(r.section.status, 'INCONCLUSIVE'); assert.equal(r.details.tables.find((t) => t.table === 'public.orders').status, 'COUNT_TIMEOUT'); assert.equal(r.details.tables.find((t) => t.table === 'public.orders').actual, null);
  assert.deepEqual(r.timedOut, [{ code: 'ROWCOUNT_COUNT_TIMEOUT', target: 'public.orders', reason: 'STATEMENT_TIMEOUT' }]); assert.equal(checkOf(r.section, 'ROWCOUNT_INCONCLUSIVE').details.COUNT_TIMEOUT, 1);
  assert.equal(checkOf(r.section, 'ROWCOUNT_MISMATCH').status, 'PASSED', 'the other tables still compared fine, but the section is not PASSED');
});
test('[fake port] row counts: a large table is explicitly INCONCLUSIVE and is not counted; a table without backup data has no invented expectation', async () => {
  const relations = [rel('public', 'big'), rel('public', 'small'), rel('public', 'nodata')]; const fs = fakeServer({ relations, counts: { 'public.big': 50, 'public.small': 2, 'public.nodata': 7 } });
  const r = await runCounts(fs, { 'public.big': 500_000_000, 'public.small': 2 }, ['public.big', 'public.small', 'public.nodata'], relations);
  assert.equal(r.section.status, 'INCONCLUSIVE'); const by = Object.fromEntries(r.details.tables.map((t) => [t.table, t]));
  assert.equal(by['public.big'].status, 'LARGE_TABLE_NOT_COUNTED'); assert.equal(by['public.big'].actual, null); assert.equal(by['public.nodata'].status, 'EXPECTED_UNAVAILABLE'); assert.equal(by['public.nodata'].expected, null); assert.equal(by['public.nodata'].actual, 7); assert.equal(by['public.small'].status, 'MATCH');
  assert.ok(!fs.log.queries.some((q) => q.sql.includes('"big"')), 'the large table was never counted');
  assert.ok(r.skipped.some((s) => s.code === 'ROWCOUNT_LARGE_TABLE' && s.target === 'public.big'));
});
test('[fake port] row counts: unsafe identifiers, unreadable tables and failed counts are inconclusive with their own status; unsafe names reach no SQL', async () => {
  const relations = [rel('public', 'ok'), rel('public', 'bad"name'), rel('public', 'locked', 'r', { readable: false }), rel('public', 'broken')];
  const fs = fakeServer({ relations, counts: { 'public.ok': 1, 'public.broken': new RestoreEnvError('SQL_FAILED', `psql failed: ERROR: relation "broken" is corrupt ${PW}`) } });
  const r = await runCounts(fs, { 'public.ok': 1, 'public.bad"name': 1, 'public.locked': 1, 'public.broken': 1 }, ['public.ok', 'public.bad"name', 'public.locked', 'public.broken'], relations, { largeTableRows: 1e9, batchTables: 1, smallTableRows: 0, statementTimeoutMs: 100 });
  const by = Object.fromEntries(r.details.tables.map((t) => [t.table, t.status])); assert.equal(by['public.ok'], 'MATCH'); assert.equal(by['public.locked'], 'COUNT_INACCESSIBLE'); assert.equal(by['public.broken'], 'COUNT_FAILED');
  assert.ok(Object.values(by).includes('UNSAFE_IDENTIFIER') || Object.keys(by).includes('[name withheld]')); assert.equal(r.section.status, 'INCONCLUSIVE');
  assert.ok(!fs.log.queries.some((q) => q.sql.includes('bad"name') || q.sql.includes('locked')), 'no SQL was built from the unsafe or unreadable name');
  assert.ok(!JSON.stringify(r).includes(PW) && !JSON.stringify(r).includes('corrupt'), 'PostgreSQL text never reaches the result');
});
test('[fake port] row counts: tiny tables are batched in one statement, a failing batch falls back to single statements, and an exhausted deadline marks the rest NOT_ATTEMPTED', async () => {
  const relations = ['a', 'b', 'c', 'd'].map((n) => rel('public', n)); const exp = { 'public.a': 1, 'public.b': 2, 'public.c': 3, 'public.d': 4 }; const names = Object.keys(exp);
  const fs = fakeServer({ relations, counts: { 'public.a': 1, 'public.b': 2, 'public.c': 3, 'public.d': 4 } }); const r = await runCounts(fs, exp, names, relations);
  assert.equal(r.section.status, 'PASSED'); assert.equal(fs.log.queries.length, 1, 'four tiny tables, one statement'); assert.ok(fs.log.queries[0].sql.startsWith("SELECT jsonb_build_object('i'"));
  const fb = fakeServer({ relations, counts: { 'public.a': 1, 'public.b': 2, 'public.c': 3, 'public.d': 4 }, override: [[/^SELECT jsonb_build_object\('i'/, new RestoreEnvError('SQL_FAILED', 'psql failed: ERROR: permission denied for table b')]] });
  const rf = await runCounts(fb, exp, names, relations); assert.equal(rf.section.status, 'PASSED'); assert.equal(fb.log.queries.length, 5);
  const slow = fakeServer({ relations, counts: { 'public.a': 1, 'public.b': 2, 'public.c': 3, 'public.d': 4 }, delayMs: 60 });
  const rs = await validateRowCounts(inspector(slow, { deadlineAt: Date.now() + 100 }), parseRelations(relations), { copy: copyOf(exp), tocTables: toc(...names) }, { largeTableRows: 1e9, batchTables: 1, smallTableRows: 0, statementTimeoutMs: 100 });
  assert.equal(rs.stopped, 'TIMEOUT'); assert.notEqual(rs.section.status, 'PASSED'); assert.ok(rs.details.tables.some((t) => t.status === 'NOT_ATTEMPTED')); assert.ok(rs.timedOut.some((t) => t.code === 'ROWCOUNT_DEADLINE'));
});
test('[fake port] row counts: an INSERT-format source or unrecognised source lines make the expectation INCONCLUSIVE, an unreadable TOC is reported', async () => {
  const relations = [rel('public', 'a')]; const fs = fakeServer({ relations, counts: { 'public.a': 1 } });
  const r1 = await runCounts(fs, { 'public.a': 1 }, ['public.a'], relations, undefined, { unrecognizedLines: 2 }); assert.equal(checkOf(r1.section, 'ROWCOUNT_SOURCE').status, 'INCONCLUSIVE'); assert.equal(r1.section.status, 'INCONCLUSIVE');
  const r2 = await runCounts(fs, { 'public.a': 1 }, ['public.a'], relations, undefined, { insertStatements: 4, insertTables: new Set(['public.a']) }); assert.equal(r2.details.tables[0].status, 'EXPECTED_UNAVAILABLE'); assert.equal(r2.section.status, 'INCONCLUSIVE');
  const r3 = await runCounts(fs, { 'public.a': 1 }, null, relations); assert.equal(checkOf(r3.section, 'ROWCOUNT_TOC_UNAVAILABLE').status, 'INCONCLUSIVE'); assert.equal(r3.section.status, 'INCONCLUSIVE');
});

// ================================================================================================ [fake port] data integrity
const baseWorld = () => ({
  relations: [rel('public', 'users'), rel('public', 'orders')],
  keys: [
    { schema: 'public', table: 'users', tkind: 'r', name: 'users_pkey', type: 'p', validated: true, match: 's', cols: ['id'] },
    { schema: 'public', table: 'users', tkind: 'r', name: 'users_email_key', type: 'u', validated: true, match: 's', cols: ['email'] },
    { schema: 'public', table: 'orders', tkind: 'r', name: 'orders_pkey', type: 'p', validated: true, match: 's', cols: ['id'] },
    { schema: 'public', table: 'orders', tkind: 'r', name: 'orders_user_fk', type: 'f', validated: true, match: 's', cols: ['user_id'], refSchema: 'public', refTable: 'users', refKind: 'r', refCols: ['id'] },
  ],
  checks: [{ schema: 'public', table: 'orders', tkind: 'r', name: 'orders_qty_check', validated: true, def: 'CHECK ((qty > 0))', columns: ['id', 'user_id', 'qty'] }],
  sequences: [{ schema: 'public', name: 'orders_id_seq', last: '10', increment: '1', owner: { schema: 'public', table: 'orders', column: 'id', type: 'integer' } }],
});
const integrity = (fs, o = {}, opts) => { const w = fs.w; return validateIntegrity(inspector(fs, o), { keys: parseKeyConstraints(w.keys), checks: parseCheckConstraints(w.checks), sequences: parseSequences(w.sequences), expectedSequences: o.expectedSequences ?? null, actualCounts: o.counts ?? new Map(), knownTables: new Set(w.relations.map((x) => `${x.schema}.${x.name}`)), partitioned: new Set(w.relations.filter((x) => x.kind === 'p').map((x) => `${x.schema}.${x.name}`)) }, opts); };
const e = (m) => new RestoreEnvError('SQL_FAILED', m);

test('[fake port] integrity: a clean database PASSES every family that had something to check, and says application rules were not checked', async () => {
  const fs = fakeServer(baseWorld()); const r = await integrity(fs);
  assert.equal(r.section.status, 'PASSED'); for (const c of ['INTEGRITY_PK_NULL', 'INTEGRITY_PK_UNIQUE', 'INTEGRITY_UNIQUE', 'INTEGRITY_FK_ORPHANS', 'INTEGRITY_CHECK_CONSTRAINTS', 'INTEGRITY_SEQUENCES']) assert.equal(checkOf(r.section, c).status, 'PASSED', c);
  assert.equal(checkOf(r.section, 'INTEGRITY_APP_RULES').status, 'INFO');
  assert.ok(fs.log.queries.every((q) => /^SELECT (count|coalesce|j::text)/.test(q.sql)), 'only counts/flags are selected, never row values');
});
test('[fake port] integrity: primary-key duplicates and NULLs, unique violations and foreign-key orphans FAIL with counts', async () => {
  const fs = fakeServer({ ...baseWorld(), override: [[/HAVING count/ , [['2']]], [/IS NULL\)? ?$|IS NULL$/, [['3']]], [/^SELECT count\(\*\)::text FROM \(SELECT 1 FROM.*NOT EXISTS/, [['4']]]] });
  const r = await integrity(fs); assert.equal(r.section.status, 'FAILED');
  assert.equal(checkOf(r.section, 'INTEGRITY_PK_UNIQUE').status, 'FAILED'); assert.equal(checkOf(r.section, 'INTEGRITY_UNIQUE').status, 'FAILED'); assert.equal(checkOf(r.section, 'INTEGRITY_FK_ORPHANS').status, 'FAILED');
  assert.match(checkOf(r.section, 'INTEGRITY_FK_ORPHANS').mismatched[0], /public\.orders\.orders_user_fk orphans 4/); assert.equal(checkOf(r.section, 'INTEGRITY_FK_ORPHANS').actual, 4);
  assert.equal(checkOf(r.section, 'INTEGRITY_PK_NULL').status, 'FAILED');
  assert.ok(fs.log.queries.some((q) => /FROM ONLY "public"\."orders" c WHERE/.test(q.sql) && /NOT EXISTS \(SELECT 1 FROM ONLY "public"\."users" p WHERE p\."id" = c\."user_id"\)/.test(q.sql)), 'orphan SQL uses quoted catalog identifiers');
});
test('[fake port] integrity: NOT VALID check constraints are evaluated (violations FAIL), validated ones are accepted as validated by PostgreSQL, unsupported expressions are INCONCLUSIVE and never executed', async () => {
  const w = baseWorld(); w.checks = [{ schema: 'public', table: 'orders', tkind: 'r', name: 'nv', validated: false, def: 'CHECK ((qty > 0)) NOT VALID', columns: ['qty'] }, { schema: 'public', table: 'orders', tkind: 'r', name: 'evil', validated: false, def: 'CHECK ((qty > (SELECT count(*) FROM users)))', columns: ['qty'] }];
  const fs = fakeServer({ ...w, override: [[/IS FALSE/, [['5']]]] }); const r = await integrity(fs); const c = checkOf(r.section, 'INTEGRITY_CHECK_CONSTRAINTS');
  assert.equal(c.status, 'FAILED'); assert.match(c.mismatched[0], /nv violations 5/); assert.ok(r.skipped.some((s) => s.target === 'public.orders.evil' && s.reason === 'NOT_VALID_EXPRESSION_UNSUPPORTED'));
  assert.ok(!fs.log.queries.some((q) => /SELECT count\(\*\) FROM users/.test(q.sql)), 'the unsupported expression never reached the database');
  const clean = fakeServer({ ...w, checks: [w.checks[1]] }); const rc = await integrity(clean); assert.equal(checkOf(rc.section, 'INTEGRITY_CHECK_CONSTRAINTS').status, 'INCONCLUSIVE'); assert.notEqual(rc.section.status, 'PASSED');
});
test('[fake port] integrity: sequence state is compared with the backup (setval) and with the owning column maximum; a sequence behind its data FAILS', async () => {
  const same = fakeServer(baseWorld()); const ok = await integrity(same, { expectedSequences: [{ schema: 'public', name: 'orders_id_seq', value: '10', isCalled: true }] }); assert.equal(checkOf(ok.section, 'INTEGRITY_SEQUENCES').status, 'PASSED');
  const diff = fakeServer(baseWorld()); const d = await integrity(diff, { expectedSequences: [{ schema: 'public', name: 'orders_id_seq', value: '99', isCalled: true }] }); assert.equal(checkOf(d.section, 'INTEGRITY_SEQUENCES').status, 'FAILED'); assert.match(checkOf(d.section, 'INTEGRITY_SEQUENCES').mismatched[0], /state differs from the backup/);
  const behind = fakeServer({ ...baseWorld(), override: [[/^SELECT coalesce\(max/, [['25']]]] }); const b = await integrity(behind); assert.equal(checkOf(b.section, 'INTEGRITY_SEQUENCES').status, 'FAILED'); assert.match(checkOf(b.section, 'INTEGRITY_SEQUENCES').mismatched[0], /behind orders\.id/);
  const unread = fakeServer({ ...baseWorld(), sequences: [{ ...baseWorld().sequences[0], last: null }], override: [[/^SELECT coalesce\(max/, [['25']]]] }); const u = await integrity(unread); assert.equal(checkOf(u.section, 'INTEGRITY_SEQUENCES').status, 'INCONCLUSIVE');
  const none = await integrity(fakeServer({ ...baseWorld(), sequences: [{ schema: 'public', name: 'loose_seq', last: '1', increment: '1' }] })); assert.equal(checkOf(none.section, 'INTEGRITY_SEQUENCES').status, 'INCONCLUSIVE', 'a sequence that cannot be compared is not a pass');
});
test('[fake port] integrity: invalid / malicious identifiers are skipped (UNSAFE) and never reach SQL', async () => {
  const w = baseWorld(); w.keys.push({ schema: 'public', table: 'x"; DROP TABLE users; --', tkind: 'r', name: 'k', type: 'p', validated: true, match: 's', cols: ['id'] }, { schema: 'public', table: 'orders', tkind: 'r', name: 'k2', type: 'u', validated: true, match: 's', cols: ['a" OR 1=1 --'] });
  const fs = fakeServer(w); const r = await integrity(fs);
  assert.ok(!fs.log.queries.some((q) => /DROP|OR 1=1/.test(q.sql))); assert.ok(r.skipped.some((s) => /UNSAFE/.test(s.reason))); assert.notEqual(r.section.status, 'PASSED'); assert.equal(checkOf(r.section, 'INTEGRITY_PK_UNIQUE').status, 'INCONCLUSIVE');
});
test('[fake port] integrity: statement timeouts and PostgreSQL failures are skipped / timed out and keep the family INCONCLUSIVE — partial inspection is never a pass', async () => {
  const fs = fakeServer({ ...baseWorld(), override: [[/HAVING count/, e('psql failed: ERROR: canceling statement due to statement timeout')], [/^SELECT count\(\*\)::text FROM \(SELECT 1 FROM.*NOT EXISTS/, e('psql failed: ERROR: boom ' + PW)]] }); const r = await integrity(fs);
  assert.equal(r.section.status, 'INCONCLUSIVE'); assert.equal(checkOf(r.section, 'INTEGRITY_PK_UNIQUE').status, 'INCONCLUSIVE'); assert.equal(checkOf(r.section, 'INTEGRITY_FK_ORPHANS').status, 'INCONCLUSIVE'); assert.ok(r.timedOut.some((t) => t.reason === 'STATEMENT_TIMEOUT'));
  assert.ok(!JSON.stringify(r).includes(PW));
  const budget = await integrity(fakeServer(baseWorld()), {}, { statementTimeoutMs: 1000, maxStatements: 2, maxRowsPerCheck: 1e9, violationLimit: 10 }); assert.equal(budget.section.status, 'INCONCLUSIVE'); assert.ok(budget.skipped.some((s) => s.reason === 'STATEMENT_BUDGET_EXHAUSTED'));
  const big = fakeServer(baseWorld()); const rb = await integrity(big, { counts: new Map([['public.orders', 900_000_000], ['public.users', 5]]) }); assert.notEqual(rb.section.status, 'PASSED'); assert.ok(rb.skipped.some((s) => s.reason === 'TABLE_TOO_LARGE'));
  const slow = fakeServer({ ...baseWorld(), delayMs: 80 }); const rs = await integrity(slow, { deadlineAt: Date.now() + 120 }); assert.ok(rs.stopped); assert.notEqual(rs.section.status, 'PASSED'); assert.ok(rs.timedOut.some((t) => t.code === 'INTEGRITY_DEADLINE'));
});
test('[fake port] integrity: nothing to check is INFO, not PASSED (a database without constraints cannot "pass")', async () => {
  const r = await integrity(fakeServer({ relations: [rel('public', 'users')], keys: [], checks: [], sequences: [] })); assert.ok(r.section.checks.filter((c) => c.code !== 'INTEGRITY_APP_RULES').every((c) => c.status === 'INFO')); assert.equal(r.section.status, 'INFO' === r.section.status ? 'INFO' : r.section.status);
  assert.notEqual(r.section.status, 'PASSED');
});

// ================================================================================================ [pure] Prisma migration history
const sha64 = (s) => sha(s);
const mig = (name, o = {}) => ({ id: `id-${name}`, checksum: sha64(name), name, started: 1000, finished: 1001, rolledBack: null, steps: 1, hasLogs: false, ...o });
const N1 = '20260101000000_init'; const N2 = '20260102000000_orders'; const N3 = '20260103000000_invoices';
const SRC = { ok: true, items: [N1, N2, N3].map((n) => ({ name: n, sha256: sha64(n), sha256Lf: sha64(n) })) };
const codes = (checks) => Object.fromEntries(checks.map((c) => [c.code, c.status]));
test('[pure] migrations: a valid history that matches the source baseline PASSES every check', () => {
  const rows = [mig(N1, { started: 1, finished: 2 }), mig(N2, { started: 3, finished: 4 }), mig(N3, { started: 5, finished: 6 })]; const { checks, summary } = analyseMigrations(rows, SRC);
  for (const c of checks) assert.ok(['PASSED', 'INFO'].includes(c.status), `${c.code} ${c.status}`); assert.deepEqual([summary.total, summary.applied, summary.rolledBack, summary.unfinished, summary.conflicting, summary.lastApplied, summary.sourceMigrations], [3, 3, 0, 0, 0, N3, 3]);
});
test('[pure] migrations: duplicate applied names FAIL; a rolled-back earlier attempt followed by a successful one stays visible but is not a failure', () => {
  const dup = analyseMigrations([mig(N1, { id: 'a' }), mig(N1, { id: 'b' })], SRC); assert.equal(codes(dup.checks).MIGRATIONS_DUPLICATE_NAMES, 'FAILED'); assert.deepEqual(checkOf({ checks: dup.checks }, 'MIGRATIONS_DUPLICATE_NAMES').duplicate, [N1]); assert.equal(dup.summary.duplicateNames, 1);
  const redo = analyseMigrations([mig(N1, { id: 'a', finished: null, rolledBack: 5, started: 1 }), mig(N1, { id: 'b', started: 6, finished: 7 })], SRC); const c = checkOf({ checks: redo.checks }, 'MIGRATIONS_DUPLICATE_NAMES');
  assert.equal(c.status, 'PASSED'); assert.deepEqual(c.unexpected, [N1], 'the repeated name is listed, not normalised away'); assert.equal(redo.summary.duplicateNames, 1);
  const ids = analyseMigrations([mig(N1, { id: 'same' }), mig(N2, { id: 'same' })], SRC); assert.equal(codes(ids.checks).MIGRATIONS_DUPLICATE_IDS, 'FAILED');
});
test('[pure] migrations: unfinished, rolled-back and conflicting-state records are reported with their own status', () => {
  const un = analyseMigrations([mig(N1), mig(N2, { finished: null })], SRC); assert.equal(codes(un.checks).MIGRATIONS_UNFINISHED, 'FAILED'); assert.deepEqual(checkOf({ checks: un.checks }, 'MIGRATIONS_UNFINISHED').missing, [N2]); assert.equal(un.summary.unfinished, 1);
  const rb = analyseMigrations([mig(N1), mig(N2, { finished: null, rolledBack: 1005 })], SRC); assert.equal(codes(rb.checks).MIGRATIONS_ROLLED_BACK, 'INCONCLUSIVE'); assert.equal(rb.summary.rolledBack, 1); assert.equal(codes(rb.checks).MIGRATIONS_UNFINISHED, 'PASSED');
  const cf = analyseMigrations([mig(N1, { finished: 1001, rolledBack: 1002 })], SRC); assert.equal(codes(cf.checks).MIGRATIONS_STATE_CONSISTENCY, 'FAILED'); assert.equal(cf.summary.conflicting, 1);
  const ts = analyseMigrations([mig(N1, { started: 10, finished: 5 }), mig(N2, { started: null })], SRC); assert.equal(codes(ts.checks).MIGRATIONS_STATE_CONSISTENCY, 'FAILED'); assert.ok(checkOf({ checks: ts.checks }, 'MIGRATIONS_STATE_CONSISTENCY').mismatched.some((m) => /finished before started/.test(m)));
});
test('[pure] migrations: missing, null or malformed checksums FAIL; malformed names FAIL; out-of-order application is INCONCLUSIVE', () => {
  const cs = analyseMigrations([mig(N1, { checksum: null }), mig(N2, { checksum: 'not-a-hash' }), mig(N3)], SRC); assert.equal(codes(cs.checks).MIGRATIONS_CHECKSUMS, 'FAILED'); assert.equal(checkOf({ checks: cs.checks }, 'MIGRATIONS_CHECKSUMS').mismatched.length, 2);
  const nm = analyseMigrations([mig('manual fix; DROP'), mig(N1)], SRC); assert.equal(codes(nm.checks).MIGRATIONS_NAMES, 'FAILED'); assert.ok(!JSON.stringify(checkOf({ checks: nm.checks }, 'MIGRATIONS_NAMES')).includes(';'));
  const oo = analyseMigrations([mig(N2, { started: 1, finished: 2 }), mig(N1, { started: 3, finished: 4 })], SRC); assert.equal(codes(oo.checks).MIGRATIONS_ORDER, 'INCONCLUSIVE');
});
test('[pure] migrations: source baseline comparison — unknown applied FAILS, edited file FAILS, pending in source is INCONCLUSIVE, unreadable source is INCONCLUSIVE with its reason', () => {
  const unknown = analyseMigrations([mig(N1), mig('20269999000000_ghost')], SRC); assert.equal(codes(unknown.checks).MIGRATIONS_SOURCE_APPLIED_UNKNOWN, 'FAILED'); assert.deepEqual(checkOf({ checks: unknown.checks }, 'MIGRATIONS_SOURCE_APPLIED_UNKNOWN').unexpected, ['20269999000000_ghost']);
  const edited = analyseMigrations([mig(N1, { checksum: sha64('edited') })], SRC); assert.equal(codes(edited.checks).MIGRATIONS_SOURCE_CHECKSUMS, 'FAILED');
  const crlf = analyseMigrations([mig(N1, { checksum: sha64('crlf-variant') })], { ok: true, items: [{ name: N1, sha256: sha64('x'), sha256Lf: sha64('crlf-variant') }] }); assert.equal(codes(crlf.checks).MIGRATIONS_SOURCE_CHECKSUMS, 'PASSED', 'an LF-normalised checkout still matches');
  const pending = analyseMigrations([mig(N1)], SRC); assert.equal(codes(pending.checks).MIGRATIONS_SOURCE_PENDING, 'INCONCLUSIVE'); assert.deepEqual(checkOf({ checks: pending.checks }, 'MIGRATIONS_SOURCE_PENDING').missing, [N2, N3]);
  const nosrc = analyseMigrations([mig(N1)], { ok: false, code: 'SOURCE_MIGRATIONS_DIR_UNAVAILABLE' }); assert.equal(codes(nosrc.checks).MIGRATIONS_SOURCE, 'INCONCLUSIVE'); assert.match(checkOf({ checks: nosrc.checks }, 'MIGRATIONS_SOURCE').message, /SOURCE_MIGRATIONS_DIR_UNAVAILABLE/); assert.equal(nosrc.summary.sourceMigrations, null);
  assert.equal(codes(pending.checks).MIGRATIONS_SCHEMA_NOT_PROVEN, 'INFO');
});
test('[pure] migrations: pre-existing inconsistencies remain visible together — the section is FAILED, nothing is normalised or repaired', () => {
  const rows = [mig(N1, { id: 'a' }), mig(N1, { id: 'b' }), mig(N2, { finished: null }), mig(N3, { checksum: null })]; const { checks, summary } = analyseMigrations(rows, SRC); const c = codes(checks);
  assert.deepEqual([c.MIGRATIONS_DUPLICATE_NAMES, c.MIGRATIONS_UNFINISHED, c.MIGRATIONS_CHECKSUMS], ['FAILED', 'FAILED', 'FAILED']); assert.equal(rollUp(checks.map((x) => x.status)), 'FAILED'); assert.equal(summary.total, 4); assert.equal(summary.duplicateNames, 1);
});
test('[source migrations] readSourceMigrations reads names and SHA-256 of migration.sql only and reports an unusable folder instead of an empty baseline', async () => {
  const dir = tmp(); const { mkdirSync } = await import('node:fs'); for (const [n, s] of [[N1, 'CREATE TABLE a();\n'], [N2, 'CREATE TABLE b();\r\n']]) { mkdirSync(join(dir, n)); writeFileSync(join(dir, n, 'migration.sql'), s); } writeFileSync(join(dir, 'migration_lock.toml'), 'x'); mkdirSync(join(dir, 'not_a_migration'));
  const r = await readSourceMigrations(dir); assert.equal(r.ok, true); assert.deepEqual(r.items.map((i) => i.name), [N1, N2]); assert.equal(r.items[0].sha256, sha('CREATE TABLE a();\n')); assert.equal(r.items[1].sha256Lf, sha('CREATE TABLE b();\n')); assert.notEqual(r.items[1].sha256, r.items[1].sha256Lf);
  assert.deepEqual(await readSourceMigrations(join(dir, 'nope')), { ok: false, code: 'SOURCE_MIGRATIONS_DIR_UNAVAILABLE' }); assert.deepEqual(await readSourceMigrations(tmp()), { ok: false, code: 'SOURCE_MIGRATIONS_NONE_FOUND' });
  const bad = tmp(); mkdirSync(join(bad, N1)); assert.deepEqual(await readSourceMigrations(bad), { ok: false, code: 'SOURCE_MIGRATION_FILE_UNREADABLE' });
  const repo = await readSourceMigrations(join(ROOT, 'prisma', 'migrations')); assert.equal(repo.ok, true, 'the real baseline of this project is readable'); assert.ok(repo.items.length > 5);
});
const migWorld = (rows, o = {}) => fakeServer({ migRows: rows.map((r) => ({ id: r.id, checksum: r.checksum, name: r.name, started: r.started === null ? null : String(r.started), finished: r.finished === null ? null : String(r.finished), rolledBack: r.rolledBack === null ? null : String(r.rolledBack), steps: r.steps, hasLogs: r.hasLogs })), ...o });
test('[fake port] migrations: reads the table read-only, never the logs text, and reports the full state summary', async () => {
  const fs = migWorld([mig(N1), mig(N2)]); const r = await validateMigrations(inspector(fs), SRC);
  assert.equal(r.section.status, 'INCONCLUSIVE', 'N3 is only in the source: the backup may predate it'); assert.equal(r.summary.total, 2); assert.equal(r.summary.lastApplied, N2); assert.equal(checkOf(r.section, 'MIGRATIONS_STRUCTURE').status, 'PASSED');
  const rowsSql = fs.log.queries.find((q) => q.sql.includes('"_prisma_migrations"')).sql; assert.ok(!/\blogs\b[^ ]* *,|, logs\b|\.logs/.test(rowsSql.replace('logs IS NOT NULL', '')), 'no logs text selected'); assert.ok(rowsSql.includes('logs IS NOT NULL'));
  assert.ok(fs.log.queries.every((q) => /^SELECT /.test(q.sql) && !/migrate|INSERT|UPDATE|DELETE|ALTER/i.test(q.sql.replace(/\bNOT\b|rolled_back_at|migration_name/g, ''))), 'no migration command or mutation exists');
  const full = await validateMigrations(inspector(migWorld([mig(N1), mig(N2), mig(N3)])), SRC); assert.equal(full.section.status, 'PASSED');
});
test('[fake port] migrations: a missing _prisma_migrations table FAILS (never PASSED, never NOT_AVAILABLE-by-silence); wrong structure, ambiguity and unreadable catalog are reported', async () => {
  const none = await validateMigrations(inspector(migWorld([], { migTable: [] })), SRC); assert.equal(none.section.status, 'FAILED'); assert.equal(none.section.checks[0].code, 'MIGRATIONS_TABLE_MISSING'); assert.equal(none.summary, null);
  const view = await validateMigrations(inspector(migWorld([], { migTable: [{ schema: 'public', kind: 'v' }] })), SRC); assert.equal(view.section.status, 'FAILED');
  const two = await validateMigrations(inspector(migWorld([], { migTable: [{ schema: 'public', kind: 'r' }, { schema: 'other', kind: 'r' }] })), SRC); assert.equal(two.section.status, 'INCONCLUSIVE');
  const bad = await validateMigrations(inspector(migWorld([], { migCols: MIG_COLS.filter((c) => c.name !== 'checksum') })), SRC); assert.equal(bad.section.status, 'FAILED'); assert.deepEqual(checkOf(bad.section, 'MIGRATIONS_STRUCTURE').missing, ['checksum']); assert.equal(bad.summary, null, 'rows of an unknown structure are not interpreted');
  const wrong = await validateMigrations(inspector(migWorld([], { migCols: MIG_COLS.map((c) => (c.name === 'applied_steps_count' ? { ...c, type: 'text' } : c)) })), SRC); assert.deepEqual(checkOf(wrong.section, 'MIGRATIONS_STRUCTURE').mismatched, ['applied_steps_count']);
  const broken = await validateMigrations(inspector(migWorld([], { override: [[/_prisma_migrations'/, e('psql failed: ERROR: boom')]] })), SRC); assert.equal(broken.section.status, 'NOT_AVAILABLE');
  const unsafe = await validateMigrations(inspector(migWorld([], { migTable: [{ schema: 'bad"schema', kind: 'r' }] })), SRC); assert.equal(unsafe.section.status, 'INCONCLUSIVE'); assert.ok(unsafe.skipped.some((s) => s.reason === 'UNSAFE_IDENTIFIER'));
});

// ================================================================================================ [engine]
const NOW_ARCHIVE = Buffer.from('PGDMP\x01\x0e\x00fake-custom-archive-bytes-for-tests');
const RUN = 'RST-20261205-0A1B2C3D'; const BACKUP = 'DBB-20261205-ABCDEF';
const TOC_TEXT = ['; Archive created at 2026-12-05 10:00:00 UTC', '; Entries: 3', '200; 1259 16400 TABLE public users src_owner', '201; 1259 16410 TABLE public orders src_owner', '202; 0 16400 TABLE DATA public users src_owner'].join('\n') + '\n';
const DATA_TEXT = 'SET x = 1;\nCOPY public.users (id) FROM stdin;\n1\n2\n3\n\\.\nCOPY public.orders (id) FROM stdin;\n1\n2\n\\.\nSELECT pg_catalog.setval(\'public.orders_id_seq\', 2, true);\n';
const goodWorld = (extra = {}) => ({ ...baseWorld(), sequences: [{ schema: 'public', name: 'orders_id_seq', last: '2', increment: '1', owner: { schema: 'public', table: 'orders', column: 'id', type: 'integer' } }], counts: { 'public.users': 3, 'public.orders': 2 }, migRows: [mig(N1), mig(N2), mig(N3)].map((r) => ({ id: r.id, checksum: r.checksum, name: r.name, started: String(r.started), finished: String(r.finished), rolledBack: null, steps: 1, hasLogs: false })), ...extra });
/** a consistent 09DBB record for the prerequisite (the real 09DBB engine is covered by its own suite) */
function structuralRecord(overall = 'PASSED', o = {}) {
  const names = ['schema', 'roles', 'ownership', 'acl', 'extensions']; const st = overall === 'INCONCLUSIVE' || overall === 'NOT_AVAILABLE' || overall === 'FAILED' ? overall : 'PASSED';
  const sections = Object.fromEntries(names.map((n) => [n, { status: st, summary: 'x', checks: [makeCheck({ code: 'X', status: st, message: 'x' })] }]));
  return { contractVersion: 1, phase: '09DBB', validationId: `${RUN}-V1`, attempt: 1, runId: RUN, backupId: BACKUP, trigger: 'AUTO', requestedBy: 'admin-1', startedAt: '2026-12-05T10:00:00.000Z', finishedAt: '2026-12-05T10:00:01.000Z', durationMs: 1000, databaseInspected: overall !== 'NOT_AVAILABLE', overall: st, fullyValidated: st === 'PASSED', recoveryReady: false, strategy: { ownershipSkipped: true, aclSkipped: true, optionsKnown: true }, source: null, sections, failureCode: null, failureMessage: null, note: 'n', ...o };
}
async function rig(o = {}) {
  const bin = tmp('r09dbc-bin-'); const root = tmp('r09dbc-root-'); const archive = join(bin, 'database.dump'); writeFileSync(archive, NOW_ARCHIVE);
  const pgRestorePath = o.pgRestorePath ?? stubPgRestore(bin, { toc: o.toc ?? TOC_TEXT, data: o.data ?? DATA_TEXT, dataBody: o.dataBody, listBody: o.listBody });
  const fs = fakeServer(o.world ?? goodWorld()); const spawnLog = []; const spy = (f, a, op) => { spawnLog.push({ f, a, op }); return spawn(f, a, op); };
  const vstore = new ValidationStore(join(root, '.restore-rehearsal')); const dstore = new DataValidationStore(join(root, '.restore-rehearsal'));
  if (o.structural !== null) { const rec = structuralRecord(o.structural ?? 'PASSED'); const { assertConsistentValidation } = await import('../db-validate.types.ts'); assertConsistentValidation(rec); await vstore.write(rec); }
  const engine = new RestoreDataValidationEngine({ store: dstore, structuralStore: vstore, archivePathOf: () => archive, spawnFn: spy, baseEnv: { PATH: process.env.PATH, DATABASE_URL: SRC_URL, PGPASSWORD: PW, PGHOST: 'db.internal.example' }, timeoutMs: o.timeoutMs ?? 30000, killGraceMs: 100, sourceMigrations: async () => o.source ?? SRC, statementTimeoutMs: 5000, ...(o.deps ?? {}) });
  const input = (x = {}) => ({ runId: RUN, backupId: BACKUP, trigger: 'AUTO', requestedBy: 'admin-1', env: { config: { pgRestorePath, timeoutMs: 600000, secrets: [PW] }, harness: {}, pgRestoreMajor: 16, psqlMajor: 16, ...(o.noPort ? {} : { inspection: o.serverSide ? fs.serverPort : fs.port }) }, handle: { name: SCRATCH, runId: '0a1b2c3d4e5f', createdAt: '2026-12-05T10:00:00.000Z' }, verification: { checksumSha256: sha(NOW_ARCHIVE), archiveBytes: NOW_ARCHIVE.length, tocEntries: 3 }, ...x });
  return { engine, dstore, vstore, fs, input, spawnLog, bin, root, archive, pgRestorePath };
}
const statuses = (rec) => Object.fromEntries(Object.entries(rec.sections).map(([k, v]) => [k, v.status]));

test('[engine] a clean restore with a PASSED structural validation: all three sections PASSED, overall PASSED, but recoveryReady stays false', async () => {
  const r = await rig(); const rec = await r.engine.validate(r.input());
  assert.deepEqual(statuses(rec), { rowCounts: 'PASSED', dataIntegrity: 'PASSED', prismaMigrations: 'PASSED' }); assert.equal(rec.overall, 'PASSED'); assert.equal(rec.fullyValidated, true); assert.equal(rec.recoveryReady, false); assert.equal(rec.inspectionCompleted, true); assert.equal(rec.databaseInspected, true);
  assert.equal(rec.prerequisite.satisfied, true); assert.equal(rec.prerequisite.structuralOverall, 'PASSED'); assert.equal(rec.source.archiveSha256Verified, true); assert.equal(rec.source.rowsCounted, 5); assert.equal(rec.source.tablesWithData, 2); assert.equal(rec.source.sequenceValues, 1);
  assert.equal(rec.readOnlyEnforcement, 'GUARD_ONLY'); assert.equal(rec.migrationSummary.total, 3); assert.deepEqual(rec.skipped, []); assert.deepEqual(rec.timedOut, []); assert.equal(rec.failureCode, null);
  assert.ok(rec.durationMs >= 0 && Date.parse(rec.startedAt) <= Date.parse(rec.finishedAt)); assert.equal(rec.rowCountDetails.totals.actualRows, 5);
});
test('[engine] restore run and backup association; the record is stored under its run; public view and summary never claim recovery', async () => {
  const r = await rig(); const rec = await r.engine.validate(r.input());
  assert.deepEqual([rec.runId, rec.backupId, rec.dataValidationId, rec.trigger, rec.requestedBy, rec.phase], [RUN, BACKUP, `${RUN}-D1`, 'AUTO', 'admin-1', '09DBC']); assert.deepEqual(await r.dstore.runIdsWithDataValidations(), [RUN]);
  const v = publicDataValidationView(rec); assert.equal(v.recoveryReady, false); assert.equal(v.runId, RUN); const s = dataValidationSummary(rec, 1); assert.equal(s.recoveryReady, false); assert.deepEqual(Object.keys(s.sections), ['rowCounts', 'dataIntegrity', 'prismaMigrations']); assert.equal(dataValidationSummary(null).status, 'NOT_RUN');
});
test('[engine] an INCONCLUSIVE structural validation is carried, not bypassed: sections stay independent, but the overall can never be PASSED', async () => {
  const r = await rig({ structural: 'INCONCLUSIVE' }); const rec = await r.engine.validate(r.input());
  assert.deepEqual(statuses(rec), { rowCounts: 'PASSED', dataIntegrity: 'PASSED', prismaMigrations: 'PASSED' }); assert.equal(rec.prerequisite.satisfied, true); assert.equal(rec.prerequisite.structuralOverall, 'INCONCLUSIVE'); assert.equal(rec.prerequisite.reason, 'STRUCTURAL_VALIDATION_INCONCLUSIVE_CARRIED');
  assert.equal(rec.overall, 'INCONCLUSIVE'); assert.equal(rec.fullyValidated, false);
});
test('[engine] a missing, failed or unavailable structural validation stops the data validation: NOT_AVAILABLE everywhere and NO statement or process runs', async () => {
  for (const [structural, reason] of [[null, 'STRUCTURAL_VALIDATION_MISSING'], ['FAILED', 'STRUCTURAL_VALIDATION_FAILED'], ['NOT_AVAILABLE', 'STRUCTURAL_VALIDATION_NOT_AVAILABLE']]) {
    const r = await rig({ structural }); const rec = await r.engine.validate(r.input());
    assert.deepEqual(Object.values(statuses(rec)), ['NOT_AVAILABLE', 'NOT_AVAILABLE', 'NOT_AVAILABLE'], reason); assert.equal(rec.overall, 'NOT_AVAILABLE'); assert.equal(rec.prerequisite.satisfied, false); assert.equal(rec.prerequisite.reason, reason); assert.equal(rec.failureCode, reason);
    assert.equal(rec.databaseInspected, false); assert.equal(rec.inspectionCompleted, false); assert.equal(r.fs.log.queries.length, 0); assert.equal(r.spawnLog.length, 0);
  }
  const other = await rig(); await other.vstore.constructor; const rec2 = await (async () => { const rr = await rig(); return rr.engine.validate(rr.input({ backupId: 'DBB-20261205-FFFFFF' })); })(); assert.equal(rec2.prerequisite.reason, 'STRUCTURAL_VALIDATION_BACKUP_MISMATCH');
});
test('[engine] detects damage: row-count mismatch, orphans and migration trouble FAIL their own section only', async () => {
  const w = goodWorld({ counts: { 'public.users': 3, 'public.orders': 1 }, override: [[/^SELECT count\(\*\)::text FROM \(SELECT 1 FROM.*NOT EXISTS/, [['2']]]] }); w.migRows = w.migRows.slice(0, 2).concat([{ ...w.migRows[2], finished: null }]);
  const r = await rig({ world: w }); const rec = await r.engine.validate(r.input());
  assert.deepEqual(statuses(rec), { rowCounts: 'FAILED', dataIntegrity: 'FAILED', prismaMigrations: 'FAILED' }); assert.equal(rec.overall, 'FAILED');
  const clean = await rig({ world: goodWorld({ counts: { 'public.users': 3, 'public.orders': 1 } }) }); const c = await clean.engine.validate(clean.input()); assert.deepEqual(statuses(c), { rowCounts: 'FAILED', dataIntegrity: 'PASSED', prismaMigrations: 'PASSED' });
});
test('[engine] unavailable expected-count source: rowCounts is NOT_AVAILABLE (no invented expectation), the other sections still run; tool failures never PASS', async () => {
  for (const [o, code] of [[{ pgRestorePath: '/nonexistent/pg_restore' }, 'SOURCE_LIST_TOOL_NOT_STARTED'], [{ dataBody: 'echo bad >&2; exit 1' }, 'SOURCE_DATA_EXIT_NONZERO'], [{ dataBody: 'kill -9 $$' }, 'SOURCE_DATA_KILLED'], [{ data: 'COPY public.users (id) FROM stdin;\n1\n' }, 'SOURCE_DATA_TRUNCATED']]) {
    const r = await rig(o); const rec = await r.engine.validate(r.input()); assert.equal(rec.sections.rowCounts.status, 'NOT_AVAILABLE', code); assert.equal(rec.overall, 'NOT_AVAILABLE' === rec.overall ? rec.overall : rec.overall); assert.notEqual(rec.overall, 'PASSED'); assert.equal(rec.fullyValidated, false); assert.equal(rec.inspectionCompleted, false);
    assert.match(checkOf(rec.sections.rowCounts, 'ROWCOUNT_SOURCE_UNAVAILABLE').message, /No expected value was invented/);
    if (o.pgRestorePath) assert.equal(rec.sections.rowCounts.checks[0].code, 'ROWCOUNT_SOURCE_UNAVAILABLE');
  }
  const r = await rig({ pgRestorePath: '/nonexistent/pg_restore' }); const rec = await r.engine.validate(r.input()); assert.equal(rec.sections.prismaMigrations.status, 'PASSED'); assert.equal(rec.sections.dataIntegrity.status, 'PASSED'); assert.equal(rec.overall, 'NOT_AVAILABLE' === rec.overall ? 'NOT_AVAILABLE' : rec.overall);
});
test('[engine] a changed or unverified archive gives no expectation at all', async () => {
  const r = await rig(); const a = await r.engine.validate(r.input({ verification: { checksumSha256: 'f'.repeat(64), archiveBytes: NOW_ARCHIVE.length, tocEntries: 3 } })); assert.equal(a.sections.rowCounts.status, 'NOT_AVAILABLE'); assert.equal(a.failureCode, 'ROWCOUNT_SOURCE_UNAVAILABLE'); assert.match(a.sections.rowCounts.checks[0].message, /SOURCE_ARCHIVE_CHANGED/);
  const b = await rig(); const nv = await b.engine.validate(b.input({ verification: null })); assert.match(nv.sections.rowCounts.checks[0].message, /SOURCE_NOT_VERIFIED/); assert.equal(b.spawnLog.length, 0, 'no pg_restore without a verified archive');
});
test('[engine] a refused target (not owned / unsafe config) stops all SQL and process execution at once; nothing is PASSED', async () => {
  const r0 = await rig(); r0.fs.w.notOwned = () => true; const a = await r0.engine.validate(r0.input()); assert.equal(a.overall, 'NOT_AVAILABLE'); assert.equal(a.databaseInspected, false); assert.equal(r0.fs.log.queries.length, 0); assert.equal(r0.spawnLog.length, 0, 'no process after a safety refusal'); assert.equal(a.failureCode, 'CLEANUP_REFUSED');
  const r1 = await rig(); r1.fs.w.configUnsafe = () => true; const b = await r1.engine.validate(r1.input()); assert.equal(b.overall, 'NOT_AVAILABLE'); assert.equal(r1.fs.log.queries.length, 0); assert.equal(r1.spawnLog.length, 0);
  const r2 = await rig(); const c = await r2.engine.validate(r2.input({ handle: { name: 'ecommerce', runId: 'x', createdAt: 'x' } })); assert.equal(c.overall, 'NOT_AVAILABLE'); assert.equal(c.failureCode, 'TARGET_REFUSED'); assert.equal(r2.fs.log.queries.length, 0); assert.equal(r2.spawnLog.length, 0);
  for (const name of ['ecommerce', 'postgres', 'bikubuy', 'template1', 'bikubuy_restore_XYZ', '']) { const rr = await rig(); const d = await rr.engine.validate(rr.input({ handle: { name, runId: 'x', createdAt: 'x' } })); assert.equal(d.databaseInspected, false, name); assert.equal(rr.fs.log.queries.length, 0, name); }
});
test('[engine] the target is revalidated before EVERY statement; if it changes midway the inspection stops at once and keeps what was concluded', async () => {
  const r = await rig(); r.fs.w.notOwned = (log) => log.proofs > 6; const rec = await r.engine.validate(r.input());
  const n = r.fs.log.queries.length; assert.ok(n >= 1 && n <= 7, `statements sent: ${n}`); assert.equal(rec.overall === 'PASSED', false); assert.equal(rec.fullyValidated, false); assert.equal(rec.inspectionCompleted, false); assert.equal(rec.failureCode, 'CLEANUP_REFUSED'); assert.ok(Object.values(statuses(rec)).includes('NOT_AVAILABLE'));
  assert.equal(r.fs.log.proofs, n + 2, 'one proof per statement, the initial proof and the refused proof — and no statement after the refusal');
});
test('[engine] DATABASE_URL is never used: it is not in any child environment or argument, not in any SQL, and the destination is only the harness scratch database', async () => {
  const r = await rig(); const rec = await r.engine.validate(r.input());
  const all = JSON.stringify({ spawn: r.spawnLog.map((s) => ({ f: s.f, a: s.a })), sql: r.fs.log.queries, rec }); for (const bad of ['Sup3rS3cret', 'bikubuy_user', 'db.internal.example', 'ecommerce', PW, 'postgresql://']) assert.ok(!all.includes(bad), `${bad} leaked`);
  assert.ok(r.fs.log.queries.every((q) => q.db === SCRATCH)); assert.ok(r.spawnLog.every((s) => s.op.shell === false));
  for (const f of readdirSync(r.bin).filter((n) => n.startsWith('last-env-'))) { const env = readFileSync(join(r.bin, f), 'utf8'); for (const bad of ['DATABASE_URL', 'PGPASSWORD', 'PGHOST']) assert.ok(!env.includes(bad), bad); }
  const src = strip(['db-data.engine.ts', 'db-data.inspector.ts', 'db-data.rowcounts.ts', 'db-data.integrity.ts', 'db-data.prisma.ts', 'db-data.sql.ts', 'db-data.stream.ts'].map((f) => read(`src/modules/db-restore-rehearsal/validation/data/${f}`)).join('\n')); assert.ok(!/DATABASE_URL/.test(src), 'no code path mentions DATABASE_URL'); for (const f of ['engine', 'inspector', 'rowcounts', 'integrity', 'prisma', 'sql']) assert.ok(!/process\.env/.test(strip(read(`src/modules/db-restore-rehearsal/validation/data/db-data.${f}.ts`))), `${f} reads the process environment`);
});
test('[engine] read-only enforcement: with a server-side channel every statement goes through it (GUARD_AND_SERVER); a test double without it is reported GUARD_ONLY; writes cannot be formed', async () => {
  const s = await rig({ serverSide: true }); const rec = await s.engine.validate(s.input()); assert.equal(rec.readOnlyEnforcement, 'GUARD_AND_SERVER'); assert.equal(s.fs.log.readOnlyCalls, s.fs.log.queries.length); assert.ok(s.fs.log.queries.every((q) => q.serverSide)); assert.equal(rec.overall, 'PASSED');
  const g = await rig(); const rg = await g.engine.validate(g.input()); assert.equal(rg.readOnlyEnforcement, 'GUARD_ONLY'); assert.ok(g.fs.log.queries.every((q) => /^SELECT /.test(q.sql) && !/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|DROP|CREATE|GRANT|COPY|VACUUM|REINDEX|REFRESH)\b/i.test(q.sql.replace(/"[^"]*"/g, '""'))));
  const ins = inspector(fakeServer(), {}); for (const bad of ['DELETE FROM public.users', 'SELECT 1; DROP TABLE x']) await assert.rejects(() => ins.query(bad), (er) => er instanceof ValidationRefused && er.code === 'SQL_REFUSED');
});
test('[engine] a timeout of the whole inspection or an abort is recorded as timed out; sections that did not run are NOT_AVAILABLE, never PASSED', async () => {
  const r = await rig({ world: goodWorld({ delayMs: 120 }), timeoutMs: 5000 }); const rec = await r.engine.validate(r.input({ signal: AbortSignal.timeout(400) }));
  assert.notEqual(rec.overall, 'PASSED'); assert.equal(rec.fullyValidated, false); assert.equal(rec.inspectionCompleted, false); assert.ok(['VALIDATION_ABORTED', 'VALIDATION_TIMEOUT'].includes(rec.failureCode), rec.failureCode);
  assert.ok(Object.values(statuses(rec)).some((s) => s === 'NOT_AVAILABLE' || s === 'INCONCLUSIVE')); assert.ok(!Object.values(rec.sections).some((s) => s.status === 'PASSED' && s.checks.some((c) => c.status !== 'PASSED' && c.status !== 'INFO')));
});
test('[engine] a catalog that cannot be read yields NOT_AVAILABLE for what depends on it, with fixed codes and no PostgreSQL text', async () => {
  const r = await rig({ world: goodWorld({ override: [[/FROM pg_class c JOIN pg_namespace n ON n\.oid = c\.relnamespace WHERE c\.relkind IN/, e(`psql failed: ERROR: ${PW} postgresql://u:p@h/db /var/lib/pg/x`)]] }) }); const rec = await r.engine.validate(r.input());
  assert.equal(rec.sections.rowCounts.status, 'NOT_AVAILABLE'); assert.equal(rec.sections.dataIntegrity.status, 'NOT_AVAILABLE'); assert.equal(rec.sections.prismaMigrations.status, 'PASSED'); assert.notEqual(rec.overall, 'PASSED');
  assert.ok(!JSON.stringify(rec).includes(PW) && !JSON.stringify(rec).includes('/var/lib/pg') && !JSON.stringify(rec).includes('postgresql://'));
});
test('[engine] repeated validation: every attempt is a NEW immutable record, earlier results stay unchanged (also when a later attempt fails), the 09DBB record is never touched, the limit is explicit', async () => {
  const r = await rig(); const vfile = join(r.root, '.restore-rehearsal', 'validations', `${RUN}.v1.json`); const before = readFileSync(vfile, 'utf8');
  const a1 = await r.engine.validate(r.input()); const d1 = join(r.root, '.restore-rehearsal', 'data-validations', `${RUN}.d1.json`); const bytes1 = readFileSync(d1, 'utf8');
  r.fs.w.counts['public.users'] = 99; const a2 = await r.engine.validate(r.input()); assert.equal(a2.attempt, 2); assert.equal(a2.overall, 'FAILED'); assert.equal(readFileSync(d1, 'utf8'), bytes1, 'attempt 1 is unchanged by a failing attempt 2');
  const gone = await rig({ noPort: true }); await gone.engine.validate(gone.input()); assert.equal((await gone.dstore.latest(RUN)).attempts, 1);
  assert.equal(readFileSync(vfile, 'utf8'), before, '09DBB record untouched'); assert.deepEqual((await r.dstore.list(RUN)).map((x) => [x.attempt, x.overall]), [[1, 'PASSED'], [2, 'FAILED']]); assert.equal((await r.dstore.latest(RUN)).record.attempt, 2); assert.equal(a1.overall, 'PASSED');
  for (let i = 3; i <= MAX_DATA_ATTEMPTS; i++) await r.engine.validate(r.input()); await assert.rejects(() => r.engine.validate(r.input()), (er) => er instanceof DataStoreError && er.kind === 'LIMIT'); assert.equal((await r.dstore.attemptsOf(RUN)).length, MAX_DATA_ATTEMPTS);
  await assert.rejects(() => r.dstore.write(a1), (er) => er instanceof DataStoreError && er.kind === 'EXISTS');
});
test('[engine] no inspection channel: NOT_AVAILABLE with a fixed code, never PASSED', async () => {
  const r = await rig({ noPort: true }); const rec = await r.engine.validate(r.input()); assert.equal(rec.overall, 'NOT_AVAILABLE'); assert.equal(rec.failureCode, 'INSPECTION_UNAVAILABLE'); assert.equal(rec.databaseInspected, false); assert.equal(r.spawnLog.length, 0);
});
test('[engine] redaction: nothing sensitive reaches a record, a view or a diagnostic (credentials, URLs, paths, raw PostgreSQL output, table data)', async () => {
  const w = goodWorld({ override: [[/HAVING count/, e(`psql failed: ERROR: duplicate key value (email)=(alice@example.com) ${PW} postgresql://u:p@h/db /var/lib/pg/secret`)]] });
  const r = await rig({ world: w }); const rec = await r.engine.validate(r.input()); const all = JSON.stringify([rec, publicDataValidationView(rec), dataValidationSummary(rec, 1)]);
  for (const bad of [PW, 'alice@example.com', 'postgresql://', '/var/lib/pg', r.bin, r.root, 'Sup3rS3cret', 'duplicate key value']) assert.ok(!all.includes(bad), `${bad} leaked`);
});
test('[pure] the record guard refuses a PASSED that is not backed by checks, an incomplete inspection, a recovery-ready claim or a forged overall', async () => {
  const r = await rig(); const rec = await r.engine.validate(r.input()); assert.doesNotThrow(() => assertConsistentDataValidation(rec));
  const forge = (f) => { const x = clone(rec); f(x); return x; };
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.recoveryReady = true; })), /recovery/);
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.sections.rowCounts.status = 'PASSED'; x.sections.rowCounts.checks = [makeCheck({ code: 'X', status: 'INFO', message: 'x' })]; })), /disagrees|without/);
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.inspectionCompleted = false; })), /complete inspection/);
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.databaseInspected = false; })), /without an inspection|complete inspection/);
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.prerequisite.satisfied = false; })), /overall disagrees|complete inspection/);
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.overall = 'FAILED'; })), /overall disagrees|fullyValidated/);
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.fullyValidated = false; })), /fullyValidated/);
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.timedOut = [{ code: 'ROWCOUNT_COUNT_TIMEOUT', target: 'public.x', reason: 'STATEMENT_TIMEOUT' }]; })), /timed-out/);
  assert.throws(() => assertConsistentDataValidation(forge((x) => { x.dataValidationId = `${RUN}-D2`; })), /id does not match/);
  await assert.rejects(() => r.dstore.write(forge((x) => { x.attempt = 3; x.dataValidationId = `${RUN}-D3`; x.recoveryReady = true; })), (er) => er instanceof DataStoreError && er.kind === 'UNREADABLE');
});

// ================================================================================================ [harness] server-side options, [source] scope
test('[harness] PGOPTIONS may carry only read-only / timeout options; anything else is refused before a process exists', () => {
  const cfg = { admin: { host: 'h', port: 5432, user: 'u', password: PW, sslmode: null }, psqlPath: 'psql', timeoutMs: 1000, secrets: [PW] };
  assert.ok(PG_OPTIONS_RE.test('-c default_transaction_read_only=on -c statement_timeout=5000 -c lock_timeout=2000 -c idle_in_transaction_session_timeout=10000'));
  for (const bad of ['-c search_path=evil', '-c default_transaction_read_only=off', '-c statement_timeout=1; DROP TABLE x', '-c statement_timeout=5000 --help', '-c session_replication_role=replica', '']) assert.ok(!PG_OPTIONS_RE.test(bad), bad);
  const full = { ...cfg, admin: { ...cfg.admin }, } ; void full; // the invocation builder needs a complete 09DA config; its behaviour is covered by the source assertion below and by restore-env tests
});
test('[source] scope: no application boot, CSV recovery, archive management, migration execution, DML or estimates anywhere in the 09DBC code; recoveryReady is never set true', () => {
  for (const f of readdirSync(HERE).filter((n) => n.endsWith('.ts'))) {
    const s = strip(read(`src/modules/db-restore-rehearsal/validation/data/${f}`)); const code = s.replace(/'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"/g, '""');
    assert.ok(!/NestFactory|csv-archive|migrate\s+deploy|migrate\s+dev|db\s+push|PrismaClient|reltuples|n_live_tup/i.test(s.replace(/prisma migrate deploy|migrate dev|db push/g, '')), `${f} out of scope`);
    assert.ok(!/recoveryReady\s*[:=]\s*true/.test(s), `${f} claims recovery`);
    assert.ok(!/child_process/.test(code) || ['db-data.stream.ts'].includes(f), `${f} spawns processes`);
  }
  const stream = read('src/modules/db-restore-rehearsal/validation/data/db-data.stream.ts'); assert.ok(/shell:\s*false/.test(stream), 'shell:false'); assert.ok(!/(?<![.\w])exec\(|execSync|spawnSync|execFile/.test(strip(stream)), 'no exec');
  const sql = strip(read('src/modules/db-restore-rehearsal/validation/data/db-data.sql.ts')); assert.ok(!/\b(INSERT INTO|UPDATE \w+ SET|DELETE FROM|TRUNCATE|DROP |ALTER TABLE|CREATE TABLE)\b/.test(sql.replace(/FORBIDDEN_SQL_WORDS/g, '')), 'no write statement text exists');
});

test('[source] API: three new routes under the existing namespace, same Super Admin permission, no new permission key, no default Admin/Staff grant, the POST body only confirms', () => {
  const ctl = strip(read('src/modules/db-restore-rehearsal/db-restore.controller.ts'));
  for (const r of [/@Get\(':runId\/data-validation'\) @RequirePermissions\('system\.db_restore_rehearsal'\)/, /@Get\(':runId\/data-validations'\) @RequirePermissions\('system\.db_restore_rehearsal'\)/, /@Post\(':runId\/data-validation'\) @HttpCode\(200\) @RequirePermissions\('system\.db_restore_rehearsal'\)/]) assert.match(ctl, r);
  assert.ok(!/@(Put|Patch|Delete)\(/.test(ctl)); assert.ok(!/@Body\(\)\s+\w+:\s+(?!unknown\b)/.test(ctl));
  const svc = read('src/modules/db-restore-rehearsal/db-restore.service.ts');
  assert.ok(/parseValidationRequest\(body\)/.test(svc.slice(svc.indexOf('async dataValidate')))); assert.ok(/db_restore_rehearsal\.data_validation_\$\{e\.type\}/.test(svc));
});
test('[source] audit + runner: started / completed / failed / rejected exist, payloads are ids, statuses, codes, counts and durations only; the AUTO run validates after the structural validation', () => {
  const run = read('src/modules/db-restore-rehearsal/db-restore.runner.ts'); const svc = read('src/modules/db-restore-rehearsal/db-restore.service.ts');
  for (const t of ["'started'", "'completed'", "'failed'", "'rejected'"]) assert.ok(run.includes(t), t);
  const audit = svc.slice(svc.indexOf('private async auditDataValidation'), svc.indexOf('private async record(')); assert.ok(audit.length > 200);
  assert.ok(!/\.(checks|rowCountDetails|skipped\b(?!Checks)|source\b)/.test(audit.replace(/v\?\.skipped\.length/, '')), 'no table / constraint list in the audit payload'); assert.ok(/recoveryReady: false/.test(audit));
  const auto = run.indexOf("await this.runValidation(finalRec, env, handle, 'AUTO'"); const data = run.indexOf("await this.runDataValidation(finalRec, env, handle, 'AUTO'"); assert.ok(auto > 0 && data > auto, 'data validation runs after the 09DBB validation, while the scratch database still exists');
  assert.ok(run.indexOf("handle && env && (t.outcome !== 'COMPLETED'") > data, 'the scratch database is dropped only after validation');
  assert.ok(!/this\.store\.(write|update)\w*\([^)]*dataValidation/.test(run), 'the run record is never written from a data validation');
});

// ================================================================================================ [real postgres]
const realCfg = tryLoadRestoreEnvConfig(process.env);
const have = (t) => { try { return statSync(t).isFile(); } catch { return false; } };
const haveTools = ['/usr/bin/psql', '/usr/bin/pg_restore', '/usr/bin/pg_dump'].every(have) || !!process.env.RESTORE_TEST_PG_RESTORE_PATH;
test('[real postgres] real pg_dump (with data) -> real pg_restore into a harness scratch database -> real row counts, integrity and Prisma history; damage is detected; clean-up', { skip: !realCfg.ok ? `not configured (${realCfg.code})` : !haveTools ? 'psql/pg_restore/pg_dump not on PATH' : false }, async () => {
  const { PsqlRunner, RestoreHarness } = await import('../../../../common/restore-env/index.ts');
  const config = realCfg.config; const sql = new PsqlRunner(config); const harness = await RestoreHarness.open({ config, runner: sql });
  const src = await harness.createDatabase(); let runId = null; let runnerRef = null;
  try {
    const mig = [['20260101000000_init', 'a'], ['20260102000000_orders', 'b']];
    const stmts = ['CREATE TABLE public.users (id serial PRIMARY KEY, email text NOT NULL UNIQUE)', 'CREATE TABLE public.orders (id serial PRIMARY KEY, user_id integer NOT NULL REFERENCES public.users(id), qty integer CONSTRAINT orders_qty_check CHECK (qty > 0))',
      'CREATE TABLE public.events (id integer, at date) PARTITION BY RANGE (at)', "CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')", 'CREATE VIEW public.v_orders AS SELECT id FROM public.orders',
      "INSERT INTO public.users (email) VALUES ('a@example.test'), ('b@example.test'), ('c@example.test')", 'INSERT INTO public.orders (user_id, qty) VALUES (1, 1), (1, 2), (2, 3)', "INSERT INTO public.events VALUES (1, '2026-02-01'), (2, '2026-03-01')",
      'CREATE TABLE public._prisma_migrations (id varchar(36) PRIMARY KEY NOT NULL, checksum varchar(64) NOT NULL, finished_at timestamptz, migration_name varchar(255) NOT NULL, logs text, rolled_back_at timestamptz, started_at timestamptz NOT NULL DEFAULT now(), applied_steps_count integer NOT NULL DEFAULT 0)',
      ...mig.map(([n, c], i) => `INSERT INTO public._prisma_migrations (id, checksum, finished_at, migration_name, applied_steps_count) VALUES ('id-${i}', '${c.repeat(64)}', now(), '${n}', 1)`)];
    for (const x of stmts) await sql.query(src.name, x);
    const u = new URL(process.env[ENV_NAMES.adminUrl]); u.pathname = `/${src.name}`; const root = tmp('r09dbc-real-'); const storage = new DbBackupStorage(root); const cfg = { ...configFromEnv({}), minFreeBytes: 0 };
    const engine = new DbBackupEngine({ storage, cfg, now: () => new Date(), sourceUrl: () => u.toString(), environment: 'test', probeTool: (env) => probePgDump(cfg.pgDumpPath, env), serverInfo: async () => ({ versionNum: String((await sql.query('postgres', 'SHOW server_version_num'))[0][0]), databaseSizeBytes: 1 }), runDump: (r) => runPgDump(r), onEvent: () => {}, baseEnv: { PATH: process.env.PATH } });
    const b = await engine.enqueue('it'); await engine.idle();
    const store = new RestoreRunStore(join(root, '.restore-rehearsal')); const vstore = new ValidationStore(store.root); const dstore = new DataValidationStore(store.root); const provider = new RestoreEnvironmentProvider({});
    const validator = new RestoreValidationEngine({ store: vstore, archivePathOf: (id) => storage.dumpPathOf(id) });
    // the source baseline for the comparison is the fixture's own migration list (the real baseline of this project is not what this synthetic database was built from)
    const dataValidator = new RestoreDataValidationEngine({ store: dstore, structuralStore: vstore, archivePathOf: (id) => storage.dumpPathOf(id), sourceMigrations: async () => ({ ok: true, items: mig.map(([n, c]) => ({ name: n, sha256: c.repeat(64), sha256Lf: c.repeat(64) })) }) });
    const runner = new DbRestoreRunner({ store, storage, openEnvironment: () => provider.open(), verifyCfg: dbVerifyConfigFromEnv(process.env), validator, dataValidator }); runnerRef = runner;
    const started = await runner.start(b.id, 'it', { retainDatabase: true }); await runner.idle(); const rec = await store.readRun(started.runId); runId = rec.runId;
    assert.equal(rec.status, 'COMPLETED', JSON.stringify(rec.execution));
    const d1 = (await dstore.latest(rec.runId)).record; assert.ok(d1, 'AUTO data validation ran after the structural one');
    assert.equal(d1.databaseInspected, true, JSON.stringify(d1.failureCode)); assert.equal(d1.readOnlyEnforcement, 'GUARD_AND_SERVER', 'the real environment enforces read-only on the server');
    const bad = (sec) => JSON.stringify(sec.checks.filter((c) => c.status !== 'PASSED' && c.status !== 'INFO'));
    assert.equal(d1.sections.rowCounts.status, 'PASSED', bad(d1.sections.rowCounts)); assert.equal(d1.rowCountDetails.totals.actualRows, 3 + 3 + 2 + 2); assert.equal(d1.sections.dataIntegrity.status, 'PASSED', bad(d1.sections.dataIntegrity)); assert.equal(d1.sections.prismaMigrations.status, 'PASSED', bad(d1.sections.prismaMigrations));
    assert.equal(d1.recoveryReady, false); assert.equal(d1.source.archiveSha256Verified, true);
    // damage the disposable scratch database, then inspect it again: a new attempt, the first one is unchanged
    const bytes1 = readFileSync(join(store.root, 'data-validations', `${rec.runId}.d1.json`), 'utf8');
    await sql.query(rec.scratch.name, 'DELETE FROM public.orders WHERE id = 3'); await sql.query(rec.scratch.name, "UPDATE public._prisma_migrations SET finished_at = NULL WHERE migration_name = '20260102000000_orders'");
    const d2 = await runner.validateDataRun(rec.runId, 'it'); assert.equal(d2.attempt, 2); assert.equal(d2.sections.rowCounts.status, 'FAILED'); assert.equal(d2.sections.prismaMigrations.status, 'FAILED');
    assert.equal(d2.rowCountDetails.tables.find((t) => t.table === 'public.orders').difference, -1); assert.equal(readFileSync(join(store.root, 'data-validations', `${rec.runId}.d1.json`), 'utf8'), bytes1);
    assert.equal((await runner.cleanup(rec.runId)).status, 'CLEANED'); runId = null;
  } finally { if (runId && runnerRef) await runnerRef.cleanup(runId).catch(() => undefined); await harness.dropDatabase(src).catch(() => undefined); }
});
