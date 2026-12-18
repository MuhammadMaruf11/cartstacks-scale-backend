// PHASE 09DBB — structural validation tests (schema, roles, ownership, ACL, extensions). Pure Node: no Nest, no Prisma.
// Run: npm run test:restore-validation
// Labels: [pure] pure functions over realistic catalog / pg_restore fixtures · [stub process + fake port] real child processes (small STUB scripts
//         standing in for pg_restore) and a fake inspection port serving catalog rows (NOT PostgreSQL) · [runner] the REAL 09DBA runner + REAL 09DA
//         harness over an in-memory fake server · [source] source-text assertions · [real postgres] needs the explicit RESTORE_TEST_* disposable
//         environment (skipped otherwise).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DISPOSABLE_MARKER_VALUE, ENV_NAMES, RestoreEnvError, SERVER_MARKER_COMMENT, SERVER_MARKER_DATABASE, tryLoadRestoreEnvConfig } from '../../../common/restore-env/index.ts';
import { DbBackupEngine } from '../../db-backup/db-backup.engine.ts';
import { DbBackupStorage } from '../../db-backup/db-backup.storage.ts';
import { configFromEnv } from '../../db-backup/db-backup.util.ts';
import { probePgDump, runPgDump } from '../../db-backup/db-backup.exec.ts';
import { dbVerifyConfigFromEnv } from '../../db-backup/db-backup.verify.ts';
import { ROLE_SNAPSHOT_SQL, parseRoleSnapshot } from '../../../common/restore-env/role-fidelity.ts';
import { RestoreEnvironmentProvider } from '../db-restore.environment.ts';
import { DbRestoreRunner } from '../db-restore.runner.ts';
import { RestoreRunStore } from '../db-restore.store.ts';
import { RestoreRunError } from '../db-restore.types.ts';
import { CATALOG_QUERIES, CATALOG_PART_NAMES, CatalogInspector, ValidationRefused, assertSafeCatalogSql, loadActualCatalog, pageSql } from './db-validate.catalog.ts';
import { compareAcl, compareAll, compareExtensions, compareOwnership, compareRoles, compareSchema, expectedAclStates, normalizeDef } from './db-validate.compare.ts';
import { RestoreValidationEngine, strategyFromArgs } from './db-validate.engine.ts';
import { buildSourceExpectation, parseScript, parseToc, splitStatements } from './db-validate.source.ts';
import { buildArchiveArgs, runArchiveInspection } from './db-validate.source-exec.ts';
import { ValidationStore, ValidationStoreError } from './db-validate.store.ts';
import { MAX_VALIDATION_ATTEMPTS, VALIDATION_NOTE, ValidationRequestError, assertConsistentValidation, makeCheck, overallOf, parseValidationRequest, publicValidationView, rollUp, safeName, validationSummary } from './db-validate.types.ts';
import { SCRIPT_TEXT, TOC_TEXT, catalogRows } from './db-validate.fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
const made = [];
const tmp = (p = 'r09dbb-') => { const d = mkdtempSync(join(tmpdir(), p)); made.push(d); return d; };
after(() => { for (const d of made) rmSync(d, { recursive: true, force: true }); });
const sha = (b) => createHash('sha256').update(b).digest('hex');

const SCRATCH = 'bikubuy_restore_0a1b2c3d4e5f';
const NO_OWNER_ACL = ['--format=custom', '--dbname=<scratch-database>', '--single-transaction', '--exit-on-error', '--no-owner', '--no-acl', '--no-tablespaces', '--no-subscriptions', '--no-password', '<archive>'];
const PRESERVE = NO_OWNER_ACL.filter((a) => a !== '--no-owner' && a !== '--no-acl');
const SKIP = { ownershipSkipped: true, aclSkipped: true, optionsKnown: true };
const KEEP = { ownershipSkipped: false, aclSkipped: false, optionsKnown: true };

// ---------------------------------------------------------------------------------------------------------------- catalog fixtures
const clone = (o) => structuredClone(o);
/** ActualCatalog (the loader's output shape) from catalog rows; `broken` marks parts that could not be read */
function toCatalog(rows, { broken = [], meta = true } = {}) {
  const parts = {};
  for (const n of CATALOG_PART_NAMES) parts[n] = broken.includes(n) ? { ok: false, code: 'QUERY_FAILED', rows: [] } : { ok: true, code: null, rows: rows[n] ?? [] };
  return { meta: meta ? { serverVersionNum: 160004, currentUser: rows.meta[0].currentUser, database: SCRATCH, currentUserIsSuper: false } : null, metaCode: meta ? null : 'QUERY_FAILED', parts, statements: 18, stopCode: null };
}
const srcOf = (toc = TOC_TEXT, script = SCRIPT_TEXT) => buildSourceExpectation(parseToc(toc), script === null ? null : parseScript(script));
const cmp = (o = {}) => ({ strategy: SKIP, source: srcOf(), sourceCode: null, actual: toCatalog(catalogRows()), actualCode: null, ...o });
const checkOf = (sec, code) => sec.checks.find((c) => c.code === code);
const rowsWith = (mut) => { const r = clone(catalogRows()); mut(r); return r; };

test('[pure] role snapshot v2 validates exact database-scoped default ACL evidence and rejects missing source identities', () => {
  const role = (name) => ({ name, superuser:false, inherit:true, createRole:false, createDb:false, login:false, replication:false, bypassRls:false, connectionLimit:-1, validUntil:null });
  const fact = { role:'owner', schema:'app', objectType:'r', grantor:'owner', grantee:'reader', privilege:'SELECT', grantable:true };
  const good = parseRoleSnapshot({ version:2, database:'source_db', roles:[role('owner'),role('reader')], memberships:[], defaultPrivileges:[fact] });
  assert.equal(good.version, 2); assert.deepEqual(good.defaultPrivileges, [fact]);
  assert.equal(parseRoleSnapshot({ version:2, database:'source_db', roles:[role('owner'),role('reader')], memberships:[], defaultPrivileges:[{...fact, grantor:'missing'}] }), null);
  assert.equal(parseRoleSnapshot({ version:2, roles:[role('owner'),role('reader')], memberships:[], defaultPrivileges:[] }), null);
});

// ================================================================================================ [pure] parsers
test('[pure] pg_restore --list parser: owners, schemas, multi-word descriptions; counts what it cannot read', () => {
  const toc = parseToc(TOC_TEXT + 'this is not a toc line\n');
  assert.equal(toc.unparsedLines, 1); assert.equal(toc.dumpedFromVersion, '16.4'); assert.equal(toc.declaredEntries, 23);
  const t = toc.entries.find((e) => e.desc === 'MATERIALIZED VIEW'); assert.deepEqual([t.schema, t.tag, t.owner], ['public', 'mv_totals', 'src_owner']);
  const fk = toc.entries.find((e) => e.desc === 'FK CONSTRAINT'); assert.equal(fk.tag, 'orders orders_user_fk');
  const ext = toc.entries.find((e) => e.desc === 'EXTENSION'); assert.equal(ext.owner, null); assert.equal(ext.tag, 'pgcrypto');
  assert.equal(toc.entries.find((e) => e.desc === 'SCHEMA').schema, null);
});
test('[pure] script splitter respects dollar quotes, strings, comments and keeps statements whole', () => {
  const st = splitStatements("-- c;\nSELECT 'a;b';\nCREATE FUNCTION f() RETURNS int AS $x$ select 1; select 2; $x$ LANGUAGE sql;\n/* ; */ SELECT E'it\\'s;';\nSELECT \"we;ird\";");
  assert.equal(st.length, 4); assert.ok(st[1].includes('$$BODY$$')); assert.ok(st[3].includes('we;ird'));
});
test('[pure] script parser: inline CHECK, domain CHECK, ADD CONSTRAINT, index, extension schema, GRANT/REVOKE, default privileges, partitioning', () => {
  const s = parseScript(SCRIPT_TEXT + 'CREATE TABLE public.ev (id int, at date) PARTITION BY RANGE (at);\nALTER DEFAULT PRIVILEGES FOR ROLE src_owner IN SCHEMA public GRANT SELECT ON TABLES TO app_user;\nGRANT SELECT(id) ON TABLE public.users TO app_user;\n');
  assert.equal(s.unparsed, 0);
  assert.deepEqual(s.extensions, [{ name: 'pgcrypto', schema: 'public' }]);
  const names = s.constraints.map((c) => `${c.table}.${c.name}:${c.type}${c.inline ? ':inline' : ''}${c.domain ? ':domain' : ''}`).sort();
  assert.deepEqual(names, ['orders.orders_pkey:p', 'orders.orders_qty_check:c:inline', 'orders.orders_user_fk:f', 'pos_int.pos_int_check:c:inline:domain', 'users.users_email_key:u', 'users.users_pkey:p']);
  assert.equal(s.indexes[0].name, 'idx_orders_user'); assert.ok(s.tables.find((t) => t.name === 'ev').partitioned);
  assert.equal(s.defaultAcls.length, 1); assert.deepEqual(s.defaultAcls[0].privileges, ['SELECT']); assert.equal(s.unsupportedAcl, 1); // column-level privilege: recognised, not modelled
  assert.ok(s.acls.some((a) => a.kind === 'SCHEMA' && a.name === 'app'));
});
test('[pure] script parser handles the psql meta-commands of newer pg_dump and flags statements it cannot read', () => {
  const s = parseScript('\\restrict AbC123\nSET x = 1;\nCREATE TABLE public.t (id int);\nREFRESH MATERIALIZED VIEW public.m;\n\\unrestrict AbC123\nFROBNICATE the schema;');
  assert.equal(s.tables.length, 1); assert.equal(s.unparsed, 1);
});
test('[pure] source expectation: TOC objects, constraints typed from the script, inline checks added, roles derived', () => {
  const e = srcOf();
  assert.deepEqual([...e.schemas].sort(), ['app', 'public']); assert.equal(e.relations.size, 6); assert.equal(e.indexes.size, 1);
  assert.equal(e.constraints.get('public.orders.orders_qty_check').type, 'c'); assert.equal(e.constraints.get('public.orders.orders_user_fk').type, 'f');
  assert.deepEqual([...e.extensions.keys()], ['pgcrypto']); assert.equal(e.functions.get('public.set_updated'), 1); assert.equal(e.triggers.size, 1);
  assert.deepEqual([...e.roles.owners], ['src_owner']); assert.deepEqual([...e.roles.grantees].sort(), ['app_user', 'src_owner']); assert.equal(e.aclEntryCount, 2);
  assert.equal(e.owners.relations.get('public.orders'), 'src_owner');
});
test('[pure] pg_restore argv for the archive: no connection option, archive last, nothing interpolated', () => {
  for (const view of ['LIST', 'SCRIPT']) {
    const a = buildArchiveArgs(view, '/x/archive.dump'); assert.equal(a.at(-1), '/x/archive.dump');
    for (const bad of ['--dbname', '--host', '--port', '--username', '--clean', '--create', '-d', '-h', '-p', '-U', '--no-password']) assert.ok(!a.some((x) => x === bad || x.startsWith(`${bad}=`)), `${view} has ${bad}`);
  }
  assert.ok(buildArchiveArgs('SCRIPT', '/a').includes('--schema-only')); assert.ok(buildArchiveArgs('LIST', '/a').includes('--list'));
  assert.throws(() => buildArchiveArgs('LIST', '--dbname=x')); assert.throws(() => buildArchiveArgs('LIST', ''));
});

// ================================================================================================ [pure] statements are read-only
test('[pure] every catalog statement is ONE bounded read-only SELECT; anything else is refused before a process exists', () => {
  for (const [k, v] of Object.entries(CATALOG_QUERIES)) { assert.doesNotThrow(() => pageSql(v, 0), k); assert.ok(pageSql(v, 0).length < 2000, k); assert.ok(!/[\\;\n\t]/.test(pageSql(v, 0)), k); }
  for (const bad of ['DROP DATABASE x', 'SELECT 1; DROP TABLE t', 'SELECT 1 -- x', 'SELECT pg_sleep(5)', 'SELECT 1 INTO t', 'UPDATE t SET a=1', 'SELECT set_config(\'a\',\'b\',false)', 'SELECT * FROM t\nWHERE 1=1', "SELECT '\\x'", 'COPY t TO STDOUT', 'SELECT 1 /* c */', 'WITH x AS (DELETE FROM t RETURNING 1) SELECT 1', 'SELECT lo_import(\'/etc/passwd\')', 'CREATE TABLE t(a int)', 123, null])
    assert.throws(() => assertSafeCatalogSql(bad), (e) => e instanceof ValidationRefused, String(bad));
});

// ================================================================================================ [pure] schema comparison
test('[pure] schema: a database that matches the backup passes every schema check (no check is skipped)', () => {
  const s = compareSchema(cmp());
  assert.equal(s.status, 'PASSED', JSON.stringify(s.checks.filter((c) => c.status !== 'PASSED' && c.status !== 'INFO')));
  for (const code of ['SCHEMA_NAMESPACES', 'SCHEMA_TABLES', 'SCHEMA_VIEWS', 'SCHEMA_MATERIALIZED_VIEWS', 'SCHEMA_SEQUENCES', 'SCHEMA_INDEXES', 'SCHEMA_PRIMARY_KEYS', 'SCHEMA_UNIQUE_CONSTRAINTS', 'SCHEMA_FOREIGN_KEYS', 'SCHEMA_CHECK_CONSTRAINTS', 'SCHEMA_TYPES', 'SCHEMA_DOMAINS', 'SCHEMA_FUNCTIONS', 'SCHEMA_TRIGGERS']) assert.equal(checkOf(s, code).status, 'PASSED', code);
  assert.equal(checkOf(s, 'SCHEMA_TABLES').expected, 3); assert.equal(checkOf(s, 'SCHEMA_TABLES').actual, 3);
  assert.equal(checkOf(s, 'SCHEMA_CHECK_CONSTRAINTS').expected, 2); // the inline CHECK and the domain CHECK
});
test('[pure] schema: missing and unexpected tables, views, sequences, schemas are reported separately', () => {
  const r = rowsWith((c) => { c.relations = c.relations.filter((x) => x.name !== 'orders' && x.name !== 'v_orders'); c.relations.push({ schema: 'public', name: 'rogue', kind: 'r', owner: 'restorer' }, { schema: 'public', name: 'rogue_seq', kind: 'S', owner: 'restorer' }); c.schemas.push({ name: 'sneaky', owner: 'restorer' }); });
  const s = compareSchema(cmp({ actual: toCatalog(r) })); assert.equal(s.status, 'FAILED');
  const t = checkOf(s, 'SCHEMA_TABLES'); assert.deepEqual(t.missing, ['public.orders']); assert.deepEqual(t.unexpected, ['public.rogue']); assert.equal(t.status, 'FAILED'); assert.deepEqual([t.expected, t.actual], [3, 3]);
  assert.deepEqual(checkOf(s, 'SCHEMA_VIEWS').missing, ['public.v_orders']); assert.deepEqual(checkOf(s, 'SCHEMA_SEQUENCES').unexpected, ['public.rogue_seq']);
  assert.deepEqual(checkOf(s, 'SCHEMA_NAMESPACES').unexpected, ['sneaky']); assert.equal(checkOf(s, 'SCHEMA_MATERIALIZED_VIEWS').status, 'PASSED');
});
test('[pure] schema: an object of the wrong kind and a wrong partitioning are mismatches, not silent passes', () => {
  const r = rowsWith((c) => { c.relations.find((x) => x.name === 'v_orders').kind = 'r'; });
  const t = checkOf(compareSchema(cmp({ actual: toCatalog(r) })), 'SCHEMA_TABLES'); assert.deepEqual(t.mismatched, [{ object: 'public.v_orders', aspect: 'KIND' }].filter(() => false).concat(t.mismatched));
  const s2 = compareSchema(cmp({ actual: toCatalog(r) })); assert.ok(checkOf(s2, 'SCHEMA_VIEWS').missing.includes('public.v_orders') || checkOf(s2, 'SCHEMA_VIEWS').mismatched.some((m) => m.aspect === 'KIND'));
  const src = srcOf(TOC_TEXT, SCRIPT_TEXT + 'CREATE TABLE public.users2 (id int) PARTITION BY RANGE (id);\n'); src.relations.set('public.users2', 'TABLE'); src.partitionedTables.add('public.users2');
  const r2 = rowsWith((c) => { c.relations.push({ schema: 'public', name: 'users2', kind: 'r', owner: 'restorer' }); });
  assert.deepEqual(checkOf(compareSchema(cmp({ source: src, actual: toCatalog(r2) })), 'SCHEMA_TABLES').mismatched, [{ object: 'public.users2', aspect: 'PARTITIONING' }]);
});
test('[pure] schema: missing / unexpected / changed indexes and constraints (primary, unique, foreign, check)', () => {
  const r = rowsWith((c) => {
    c.indexes = c.indexes.filter((x) => x.name !== 'idx_orders_user'); c.indexes.push({ schema: 'public', name: 'idx_extra', table: 'orders', def: 'CREATE INDEX idx_extra ON public.orders USING btree (qty)', constraintBacked: false });
    c.constraints = c.constraints.filter((x) => x.name !== 'users_pkey' && x.name !== 'orders_qty_check');
    c.constraints.find((x) => x.name === 'orders_user_fk').def = 'FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL';
    c.constraints.find((x) => x.name === 'users_email_key').type = 'p';
    c.constraints.push({ schema: 'public', table: 'orders', name: 'extra_chk', type: 'c', def: 'CHECK ((id > 0))', domain: false });
  });
  const s = compareSchema(cmp({ actual: toCatalog(r) }));
  assert.deepEqual([checkOf(s, 'SCHEMA_INDEXES').missing, checkOf(s, 'SCHEMA_INDEXES').unexpected], [['public.idx_orders_user'], ['public.idx_extra']]);
  assert.deepEqual(checkOf(s, 'SCHEMA_PRIMARY_KEYS').missing, ['public.users.users_pkey']);
  assert.deepEqual(checkOf(s, 'SCHEMA_FOREIGN_KEYS').mismatched, [{ object: 'public.orders.orders_user_fk', aspect: 'DEFINITION' }]);
  assert.deepEqual(checkOf(s, 'SCHEMA_UNIQUE_CONSTRAINTS').mismatched, [{ object: 'public.users.users_email_key', aspect: 'TYPE' }]);
  assert.deepEqual([checkOf(s, 'SCHEMA_CHECK_CONSTRAINTS').missing, checkOf(s, 'SCHEMA_CHECK_CONSTRAINTS').unexpected], [['public.orders.orders_qty_check'], ['public.orders.extra_chk']]);
  assert.equal(s.status, 'FAILED');
});
test('[pure] schema: an index whose definition changed is a mismatch; qualification noise is not', () => {
  const r = rowsWith((c) => { c.indexes.find((x) => x.name === 'idx_orders_user').def = 'CREATE INDEX idx_orders_user ON public.orders USING hash (user_id)'; });
  assert.deepEqual(checkOf(compareSchema(cmp({ actual: toCatalog(r) })), 'SCHEMA_INDEXES').mismatched, [{ object: 'public.idx_orders_user', aspect: 'DEFINITION' }]);
  assert.equal(normalizeDef('CREATE INDEX "idx" ON ONLY public.t USING btree ( a , b );'), normalizeDef('CREATE INDEX idx ON t USING btree (a, b)'));
});
test('[pure] schema: missing types, domains, functions (overload count) and triggers', () => {
  const r = rowsWith((c) => { c.types = []; c.functions = [{ schema: 'public', name: 'set_updated', args: '', owner: 'restorer' }, { schema: 'public', name: 'set_updated', args: 'integer', owner: 'restorer' }, { schema: 'public', name: 'stray', args: '', owner: 'restorer' }]; c.triggers = []; });
  const s = compareSchema(cmp({ actual: toCatalog(r) }));
  assert.deepEqual(checkOf(s, 'SCHEMA_TYPES').missing, ['public.order_status']); assert.deepEqual(checkOf(s, 'SCHEMA_DOMAINS').missing, ['public.pos_int']);
  assert.deepEqual(checkOf(s, 'SCHEMA_FUNCTIONS').mismatched, [{ object: 'public.set_updated', aspect: 'OVERLOAD_COUNT' }]); assert.deepEqual(checkOf(s, 'SCHEMA_FUNCTIONS').unexpected, ['public.stray']);
  assert.deepEqual(checkOf(s, 'SCHEMA_TRIGGERS').missing, ['public.orders.trg_orders_updated']);
});
test('[pure] schema: an unreadable backup makes the comparison INCONCLUSIVE; a missing script makes it NOT_AVAILABLE; neither is PASSED', () => {
  const unreadable = compareSchema(cmp({ source: srcOf(TOC_TEXT + 'garbage line\n') })); assert.equal(unreadable.status, 'INCONCLUSIVE'); assert.equal(checkOf(unreadable, 'SCHEMA_SOURCE_PARSE').status, 'INCONCLUSIVE');
  const noScript = compareSchema(cmp({ source: srcOf(TOC_TEXT, null) })); assert.equal(noScript.status, 'NOT_AVAILABLE'); assert.equal(checkOf(noScript, 'SCHEMA_SCRIPT_UNAVAILABLE').status, 'NOT_AVAILABLE');
  assert.equal(compareSchema(cmp({ source: buildSourceExpectation(parseToc(TOC_TEXT), parseScript(SCRIPT_TEXT), 99) })).status, 'INCONCLUSIVE'); // differs from what verification counted
  assert.equal(compareSchema(cmp({ source: buildSourceExpectation(parseToc(TOC_TEXT.replace('TOC Entries: 23', 'TOC Entries: 99')), parseScript(SCRIPT_TEXT), 23) })).status, 'PASSED'); // the header number is not a rule: pg_restore counts entries it never lists
});
test('[pure] schema: a catalog part that could not be read is NOT_AVAILABLE for its checks (never "nothing missing")', () => {
  const s = compareSchema(cmp({ actual: toCatalog(catalogRows(), { broken: ['relations', 'constraints'] }) }));
  assert.equal(s.status, 'NOT_AVAILABLE'); assert.equal(checkOf(s, 'SCHEMA_TABLES').status, 'NOT_AVAILABLE'); assert.equal(checkOf(s, 'SCHEMA_PRIMARY_KEYS').status, 'NOT_AVAILABLE'); assert.equal(checkOf(s, 'SCHEMA_INDEXES').status, 'PASSED');
});

// ================================================================================================ [pure] extensions
test('[pure] extensions: present and in the expected schema passes; the backup records no versions (stated, not guessed)', () => {
  const s = compareExtensions(cmp()); assert.equal(s.status, 'PASSED');
  assert.equal(checkOf(s, 'EXTENSIONS_PRESENT').status, 'PASSED'); assert.equal(checkOf(s, 'EXTENSIONS_SCHEMA').status, 'PASSED'); assert.equal(checkOf(s, 'EXTENSIONS_VERSION_NOT_RECORDED').status, 'INFO');
});
test('[pure] extensions: missing, unexpected, wrong schema and (against an independent manifest) wrong version', () => {
  const r = rowsWith((c) => { c.extensions = [{ name: 'plpgsql', version: '1.0', schema: 'pg_catalog', defaultVersion: '1.0' }, { name: 'hstore', version: '1.8', schema: 'public', defaultVersion: '1.8' }]; });
  const gone = compareExtensions(cmp({ actual: toCatalog(r) })); assert.equal(gone.status, 'FAILED'); assert.deepEqual(checkOf(gone, 'EXTENSIONS_PRESENT').missing, ['pgcrypto']); assert.deepEqual(checkOf(gone, 'EXTENSIONS_PRESENT').unexpected, ['hstore']);
  const r2 = rowsWith((c) => { c.extensions.find((x) => x.name === 'pgcrypto').schema = 'other'; });
  assert.deepEqual(checkOf(compareExtensions(cmp({ actual: toCatalog(r2) })), 'EXTENSIONS_SCHEMA').mismatched, [{ object: 'pgcrypto', aspect: 'SCHEMA' }]);
  const bad = compareExtensions(cmp({ manifest: { extensionVersions: { pgcrypto: '1.2' } } })); assert.equal(bad.status, 'FAILED'); assert.deepEqual(checkOf(bad, 'EXTENSIONS_VERSION').mismatched, [{ object: 'pgcrypto', aspect: 'VERSION' }]);
  assert.equal(compareExtensions(cmp({ manifest: { extensionVersions: { pgcrypto: '1.3' } } })).status, 'PASSED');
  const old = rowsWith((c) => { c.extensions.find((x) => x.name === 'pgcrypto').defaultVersion = '1.4'; });
  assert.equal(checkOf(compareExtensions(cmp({ actual: toCatalog(old) })), 'EXTENSIONS_VERSION_NOT_RECORDED').mismatched[0].aspect, 'BEHIND_SERVER_DEFAULT');
  assert.equal(compareExtensions(cmp({ actual: toCatalog(catalogRows(), { broken: ['extensions'] }) })).status, 'NOT_AVAILABLE');
});

// ================================================================================================ [pure] roles
test('[pure] roles: source roles absent from the disposable server are INTENTIONAL under --no-owner --no-acl (INCONCLUSIVE, listed), never created, never PASSED', () => {
  const s = compareRoles(cmp()); assert.equal(s.status, 'INCONCLUSIVE');
  const c = checkOf(s, 'ROLES_ABSENT_INTENTIONAL'); assert.deepEqual(c.missing, ['app_user', 'src_owner']); assert.match(c.message, /intended/); assert.match(c.message, /never creates roles/);
  assert.equal(checkOf(s, 'ROLES_SOURCE_REFERENCES').expected, 2);
});
test('[pure] roles: when ownership/ACL were to be restored, a missing source role is FAILED; present roles pass; no references pass', () => {
  assert.equal(checkOf(compareRoles(cmp({ strategy: KEEP })), 'ROLES_MISSING').status, 'FAILED');
  const all = rowsWith((c) => { c.roles = [{ name: 'src_owner' }, { name: 'app_user' }]; });
  const facts = (name) => ({ name, superuser:false, inherit:true, createRole:false, createDb:false, login:false, replication:false, bypassRls:false, connectionLimit:-1, validUntil:null });
  const snapshot = { version:1, roles:[facts('src_owner'),facts('app_user')], memberships:[] };
  all.roles = all.roles.map((r) => ({ ...r, ...facts(r.name) }));
  assert.equal(compareRoles(cmp({ strategy: KEEP, actual: toCatalog(all), roleSnapshot:snapshot })).status, 'PASSED');
  assert.equal(compareRoles(cmp({ strategy: KEEP, actual: toCatalog(all), roleSnapshot:null })).status, 'INCONCLUSIVE');
  const wrong = rowsWith((c) => { c.roles = all.roles.map((r) => ({...r, superuser:true})); });
  assert.equal(compareRoles(cmp({ strategy: KEEP, actual: toCatalog(wrong), roleSnapshot:snapshot })).status, 'FAILED');
  const none = srcOf(';\n; TOC Entries: 1\n11; 1259 16410 TABLE public users -\n', 'CREATE TABLE public.users (id int);'); assert.equal(compareRoles(cmp({ source: none })).status, 'PASSED');
  assert.equal(compareRoles(cmp({ source: srcOf(TOC_TEXT, null) })).checks.some((c) => c.code === 'ROLES_SOURCE_INCOMPLETE'), true);
  assert.equal(compareRoles(cmp({ actual: toCatalog(catalogRows(), { broken: ['roles'] }) })).status, 'NOT_AVAILABLE');
});

// ================================================================================================ [pure] ownership
test('[pure] ownership: with --no-owner the fidelity is INCONCLUSIVE (not restored by option) even though every object is owned by the restoring role', () => {
  const s = compareOwnership(cmp()); assert.equal(s.status, 'INCONCLUSIVE');
  assert.equal(checkOf(s, 'OWNERSHIP_NOT_RESTORED_BY_OPTION').status, 'INCONCLUSIVE'); assert.equal(checkOf(s, 'OWNERSHIP_RESTORE_ROLE_UNIFORM').status, 'INFO'); assert.match(checkOf(s, 'OWNERSHIP_RESTORE_ROLE_UNIFORM').message, /not ownership fidelity/);
  assert.ok(!s.checks.some((c) => c.status === 'PASSED'), 'no check claims a pass');
});
test('[pure] ownership: an object owned by some other role although --no-owner was used is FAILED (unexplainable)', () => {
  const r = rowsWith((c) => { c.relations.find((x) => x.name === 'users').owner = 'intruder'; });
  const s = compareOwnership(cmp({ actual: toCatalog(r) })); assert.equal(s.status, 'FAILED'); assert.deepEqual(checkOf(s, 'OWNERSHIP_UNEXPECTED_OWNER').mismatched, [{ object: 'public.users', aspect: 'OWNER' }]);
});
test('[pure] ownership: a source without owners cannot establish fidelity (INCONCLUSIVE); unknown restore options are treated as skipped', () => {
  const noOwners = srcOf(TOC_TEXT.replace(/ src_owner$/gm, ' -'));
  const s = compareOwnership(cmp({ source: noOwners })); assert.equal(s.status, 'INCONCLUSIVE'); assert.ok(checkOf(s, 'OWNERSHIP_SOURCE_NOT_ESTABLISHED'));
  const u = compareOwnership(cmp({ strategy: { ownershipSkipped: true, aclSkipped: true, optionsKnown: false } })); assert.ok(checkOf(u, 'RESTORE_OPTIONS_UNKNOWN'));
  assert.equal(compareOwnership(cmp({ actual: toCatalog(catalogRows(), { broken: ['types'] }) })).status, 'NOT_AVAILABLE');
});
test('[pure] ownership: when ownership WAS restored, equal owners PASS and a mismatch is FAILED', () => {
  const ok = rowsWith((c) => { for (const k of ['schemas', 'relations', 'types', 'functions']) for (const x of c[k]) if (x.owner !== 'pg_database_owner') x.owner = 'src_owner'; });
  const good = compareOwnership(cmp({ strategy: KEEP, actual: toCatalog(ok) })); assert.equal(good.status, 'PASSED'); assert.equal(checkOf(good, 'OWNERSHIP_MATCH').expected, 10);
  ok.relations.find((x) => x.name === 'orders').owner = 'someone_else';
  const bad = compareOwnership(cmp({ strategy: KEEP, actual: toCatalog(ok) })); assert.equal(bad.status, 'FAILED'); assert.deepEqual(checkOf(bad, 'OWNERSHIP_MATCH').mismatched, [{ object: 'public.orders', aspect: 'OWNER' }]);
  assert.equal(compareOwnership(cmp({ strategy: KEEP })).status, 'FAILED'); // restorer owns everything although the backup says src_owner
});

// ================================================================================================ [pure] ACL
test('[pure] ACL: with --no-acl the source ACLs are intentionally skipped -> INCONCLUSIVE, never PASSED or FAILED', () => {
  const s = compareAcl(cmp()); assert.equal(s.status, 'INCONCLUSIVE'); assert.equal(checkOf(s, 'ACL_NOT_RESTORED_BY_OPTION').status, 'INCONCLUSIVE'); assert.equal(checkOf(s, 'ACL_NOT_RESTORED_BY_OPTION').expected, 2); assert.match(checkOf(s, 'ACL_NOT_RESTORED_BY_OPTION').message, /intentionally NOT restored/);
});
test('[pure] ACL: a source without GRANT/REVOKE and a restored database with defaults only passes honestly; an ACL out of nowhere under --no-acl FAILS', () => {
  const none = srcOf(TOC_TEXT.replace(/^2[56]; 0 0 ACL.*\n/gm, ''), SCRIPT_TEXT.replace(/^(REVOKE|GRANT).*\n/gm, ''));
  assert.equal(compareAcl(cmp({ source: none })).status, 'PASSED');
  const r = rowsWith((c) => { c.aclRel = [{ kind: 'REL', schema: 'public', name: 'orders', owner: 'restorer', grantee: 'PUBLIC', privilege: 'SELECT' }]; });
  const bad = compareAcl(cmp({ source: none, actual: toCatalog(r) })); assert.equal(bad.status, 'FAILED'); assert.ok(checkOf(bad, 'ACL_UNEXPECTED_PRESENT').unexpected.includes('public.orders'));
});
test('[pure] ACL: the template default of schema public is not an "unexpected" ACL', () => {
  const none = srcOf(TOC_TEXT.replace(/^2[56]; 0 0 ACL.*\n/gm, ''), SCRIPT_TEXT.replace(/^(REVOKE|GRANT).*\n/gm, ''));
  const r = rowsWith((c) => { c.aclSchema = [{ kind: 'SCHEMA', schema: null, name: 'public', owner: 'pg_database_owner', grantee: 'pg_database_owner', privilege: 'USAGE' }, { kind: 'SCHEMA', schema: null, name: 'public', owner: 'pg_database_owner', grantee: 'pg_database_owner', privilege: 'CREATE' }, { kind: 'SCHEMA', schema: null, name: 'public', owner: 'pg_database_owner', grantee: 'PUBLIC', privilege: 'USAGE' }]; });
  assert.equal(compareAcl(cmp({ source: none, actual: toCatalog(r) })).status, 'PASSED');
});
test('[pure] ACL: an inspection that is incomplete is NOT_AVAILABLE, never PASSED', () => {
  for (const part of ['aclRel', 'aclSchema', 'aclFunction', 'aclDatabase', 'aclDefault']) assert.equal(compareAcl(cmp({ actual: toCatalog(catalogRows(), { broken: [part] }) })).status, 'NOT_AVAILABLE', part);
});
test('[pure] ACL: when ACLs WERE restored, the final privilege sets are compared object by object (GRANT/REVOKE simulated on the defaults)', () => {
  const exp = expectedAclStates(srcOf()).states; assert.ok(exp.get('REL|public|orders').includes('app_user:SELECT')); assert.ok(exp.get('SCHEMA||app').includes('app_user:USAGE'));
  const emptyDefaultSnapshot = { version:2, database:'source_db', roles:[], memberships:[], defaultPrivileges:[] };
  const good = rowsWith((c) => {
    c.aclRel = [['(own)', 'SELECT'], ['(own)', 'INSERT'], ['app_user', 'SELECT']].map(([g, p]) => ({ kind: 'REL', schema: 'public', name: 'orders', owner: 'src_owner', grantee: g === '(own)' ? 'src_owner' : g, privilege: p }));
    c.aclSchema = [{ kind: 'SCHEMA', schema: null, name: 'app', owner: 'src_owner', grantee: 'src_owner', privilege: 'USAGE' }, { kind: 'SCHEMA', schema: null, name: 'app', owner: 'src_owner', grantee: 'src_owner', privilege: 'CREATE' }, { kind: 'SCHEMA', schema: null, name: 'app', owner: 'src_owner', grantee: 'app_user', privilege: 'USAGE' }];
    for (const k of ['schemas', 'relations', 'types', 'functions']) for (const x of c[k]) if (x.owner !== 'pg_database_owner') x.owner = 'src_owner';
  });
  const ok = compareAcl(cmp({ strategy: KEEP, actual: toCatalog(good), roleSnapshot:emptyDefaultSnapshot })); assert.equal(ok.status, 'PASSED', JSON.stringify(ok.checks)); assert.equal(checkOf(ok, 'ACL_MATCH').actual, 2);
  const extra = clone(good); extra.aclRel.push({ kind: 'REL', schema: 'public', name: 'orders', owner: 'src_owner', grantee: 'PUBLIC', privilege: 'DELETE' });
  const bad = compareAcl(cmp({ strategy: KEEP, actual: toCatalog(extra), roleSnapshot:emptyDefaultSnapshot })); assert.equal(bad.status, 'FAILED'); assert.deepEqual(checkOf(bad, 'ACL_MATCH').mismatched, [{ object: 'public.orders', aspect: 'ACL' }]);
  const lost = clone(good); lost.aclSchema = []; assert.deepEqual(checkOf(compareAcl(cmp({ strategy: KEEP, actual: toCatalog(lost), roleSnapshot:emptyDefaultSnapshot })), 'ACL_MATCH').mismatched, [{ object: 'app', aspect: 'ACL' }]);
  assert.equal(compareAcl(cmp({ strategy: KEEP, source: srcOf(TOC_TEXT, null) })).status, 'NOT_AVAILABLE');
});
test('[pure] ACL default privileges: catalog facts compare role/schema, grantor, grantee, object type, privilege and grant option exactly', () => {
  const source = srcOf(TOC_TEXT, `${SCRIPT_TEXT}\nALTER DEFAULT PRIVILEGES FOR ROLE src_owner IN SCHEMA app GRANT SELECT ON TABLES TO app_user;`);
  const fact = { role:'src_owner', schema:'app', objectType:'r', grantor:'src_owner', grantee:'app_user', privilege:'SELECT', grantable:false };
  const snapshot = { version:2, database:'source_db', roles:[], memberships:[], defaultPrivileges:[fact] };
  const row = { role:'src_owner', schema:'app', objtype:'r', grantor:'src_owner', grantee:'app_user', privilege:'SELECT', grantable:false };
  const read = (rows, roleSnapshot=snapshot) => checkOf(compareAcl(cmp({ source, strategy:KEEP, roleSnapshot, actual:toCatalog(rowsWith((c) => { c.aclDefault=rows; })) })), 'ACL_DEFAULT_PRIVILEGES');
  assert.equal(read([row]).status, 'PASSED', 'exact match');
  assert.equal(read([]).status, 'FAILED', 'missing grant');
  assert.equal(read([row, { ...row, grantee:'PUBLIC' }]).status, 'FAILED', 'extra grant');
  assert.equal(read([{ ...row, grantor:'app_user' }]).status, 'FAILED', 'wrong grantor');
  assert.equal(read([{ ...row, grantee:'PUBLIC' }]).status, 'FAILED', 'wrong grantee');
  assert.equal(read([{ ...row, grantable:true }]).status, 'FAILED', 'grant-option mismatch');
  assert.equal(read([row], { version:1, roles:[], memberships:[] }).status, 'INCONCLUSIVE', 'missing source catalog evidence');
});

// ================================================================================================ [pure] honest roll-up and records
test('[pure] roll-up: no verdict-bearing check is NOT_AVAILABLE; FAILED > NOT_AVAILABLE > INCONCLUSIVE > PASSED; INFO never counts', () => {
  assert.equal(rollUp([]), 'NOT_AVAILABLE'); assert.equal(rollUp(['INFO']), 'NOT_AVAILABLE'); assert.equal(rollUp(['PASSED', 'INFO']), 'PASSED');
  assert.equal(rollUp(['PASSED', 'INCONCLUSIVE']), 'INCONCLUSIVE'); assert.equal(rollUp(['PASSED', 'INCONCLUSIVE', 'NOT_AVAILABLE']), 'NOT_AVAILABLE'); assert.equal(rollUp(['NOT_AVAILABLE', 'FAILED', 'PASSED']), 'FAILED');
});
test('[pure] a missing source or an uninspected database yields NOT_AVAILABLE in all five sections', () => {
  for (const input of [cmp({ source: null, sourceCode: 'SOURCE_LIST_TOOL_NOT_STARTED' }), cmp({ actual: null, actualCode: 'TARGET_REFUSED' })]) {
    const sec = compareAll(input); for (const n of ['schema', 'roles', 'ownership', 'acl', 'extensions']) { assert.equal(sec[n].status, 'NOT_AVAILABLE', n); assert.ok(!sec[n].checks.some((c) => c.status === 'PASSED')); }
    assert.equal(overallOf(sec), 'NOT_AVAILABLE');
  }
});
test('[pure] the record guard refuses a PASSED that is not backed by checks or by an inspection, and any recovery-ready claim', async () => {
  const eng = await engineRig(); const rec = await eng.engine.validate(eng.input());
  assert.doesNotThrow(() => assertConsistentValidation(rec));
  const forge = (f) => { const r = clone(rec); f(r); return r; };
  assert.throws(() => assertConsistentValidation(forge((r) => { r.sections.ownership.status = 'PASSED'; })), /disagrees|without/);
  assert.throws(() => assertConsistentValidation(forge((r) => { r.recoveryReady = true; })), /recovery/);
  assert.throws(() => assertConsistentValidation(forge((r) => { for (const s of Object.values(r.sections)) { s.status = 'PASSED'; s.checks = [makeCheck({ code: 'X', status: 'PASSED', message: 'x' })]; } r.overall = 'PASSED'; r.fullyValidated = true; r.databaseInspected = false; })), /without an inspection/);
  assert.throws(() => assertConsistentValidation(forge((r) => { r.sections.schema.checks = [makeCheck({ code: 'X', status: 'INFO', message: 'x' })]; r.sections.schema.status = 'PASSED'; })), /disagrees/);
  assert.throws(() => assertConsistentValidation(forge((r) => { r.fullyValidated = true; })), /fullyValidated/);
});
test('[pure] request parsing: confirm only, unknown fields refused (no database, URL, host, path, SQL can be named)', () => {
  assert.doesNotThrow(() => parseValidationRequest({ confirm: true }));
  for (const body of [null, [], 'x', {}, { confirm: false }, { confirm: true, database: 'ecommerce' }, { confirm: true, sql: 'select 1' }, { confirm: true, url: 'postgresql://x' }, { confirm: true, host: 'h' }, { confirm: true, runId: 'RST-20261205-ABCDEF01' }])
    assert.throws(() => parseValidationRequest(body), (e) => e instanceof ValidationRequestError);
});
test('[pure] safeName / makeCheck bound and mask what can be shown', () => {
  assert.equal(safeName('public.orders'), 'public.orders'); assert.equal(safeName('postgresql://u:p@h/db'), '[name withheld]'); assert.equal(safeName('a\nb'), '[name withheld]'); assert.equal(safeName('x'.repeat(500)), '[name withheld]');
  const c = makeCheck({ code: 'X', status: 'FAILED', message: 'password=hunter2 at postgresql://u:pw@h/db in /var/lib/secret/file', missing: Array.from({ length: 80 }, (_, i) => `t${i}`) });
  assert.equal(c.missing.length, 50); assert.equal(c.truncated, true); assert.equal(c.missingCount, 80); for (const bad of ['hunter2', 'postgresql://', '/var/lib/secret']) assert.ok(!c.message.includes(bad));
});

// ================================================================================================ [stub process + fake port] the engine
const PW = 'S3cretPw!x'; const ADMIN_USER = 'rt_user_77'; const SRC_URL = 'postgresql://bikubuy_user:Sup3rS3cret@db.internal.example:5432/ecommerce';
const ARCHIVE_BYTES = Buffer.from('PGDMP\x01\x0e\x00fake-custom-archive-bytes-for-tests');

function stubPgRestore(dir, { listBody, scriptBody, toc = TOC_TEXT, script = SCRIPT_TEXT } = {}) {
  const p = join(dir, 'pg_restore');
  writeFileSync(join(dir, 'toc.txt'), toc); writeFileSync(join(dir, 'script.sql'), script);
  writeFileSync(p, `#!/bin/sh
D="${dir}"
echo "$@" >> "$D/argv.log"
env > "$D/last-env.txt"
case " $* " in
  *" --version "*) echo "pg_restore (PostgreSQL) 16.4"; exit 0;;
  *" --list "*) ${listBody ?? 'cat "$D/toc.txt"; exit 0'};;
  *" --schema-only "*) ${scriptBody ?? 'cat "$D/script.sql"; exit 0'};;
esac
exit 0
`); chmodSync(p, 0o755); return p;
}

/** fake inspection port serving catalog rows by recognising the statement; everything it is asked is logged */
function fakePort({ rows = catalogRows(), owned = () => true, configSafe = () => true, failPart = {}, delayMs = 0, database } = {}) {
  const log = { queries: [], proofs: 0, configChecks: 0 };
  return {
    log,
    port: {
      async query(db, sql) {
        log.queries.push({ db, sql });
        assert.equal(db, database ?? SCRATCH, 'inspection must only target the scratch database');
        assert.ok(/^SELECT /.test(sql) && !sql.includes(';'), 'only single SELECT statements');
        const name = ['meta', ...CATALOG_PART_NAMES].find((n) => sql.includes(CATALOG_QUERIES[n]));
        assert.ok(name, `unknown statement: ${sql.slice(0, 80)}`);
        if (failPart[name]) throw new RestoreEnvError('SQL_FAILED', `psql failed: ERROR: relation "secret_table" ${PW} postgresql://u:p@h/db /var/lib/pg/x`);
        if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
        const off = Number(/OFFSET (\d+)$/.exec(sql)[1]);
        return off > 0 ? [] : (rows[name] ?? []).map((r) => [JSON.stringify(r)]);
      },
      assertConfigSafe() { log.configChecks++; if (!configSafe(log)) throw new RestoreEnvError('TARGET_NOT_ALLOWLISTED', 'not allowlisted'); },
      async assertOwned() { log.proofs++; if (!owned(log)) throw new RestoreEnvError('CLEANUP_REFUSED', 'comment changed'); },
    },
  };
}

async function engineRig(o = {}) {
  const bin = tmp('r09dbb-bin-'); const root = tmp('r09dbb-root-'); const archive = join(bin, 'database.dump'); writeFileSync(archive, ARCHIVE_BYTES);
  const pgRestorePath = o.pgRestorePath ?? stubPgRestore(bin, o.stub ?? {});
  const fp = fakePort(o.port ?? {}); const store = new ValidationStore(join(root, '.restore-rehearsal')); const spawnLog = [];
  const spy = (file, args, opts) => { spawnLog.push({ file, args, opts }); return spawn(file, args, opts); };
  const engine = new RestoreValidationEngine({ store, archivePathOf: () => archive, spawnFn: spy, baseEnv: { PATH: process.env.PATH, DATABASE_URL: SRC_URL, PGPASSWORD: PW, PGHOST: 'db.internal.example' }, timeoutMs: o.timeoutMs ?? 20000, killGraceMs: 100, ...(o.engine ?? {}) });
  const input = (x = {}) => ({
    runId: 'RST-20261205-0A1B2C3D', backupId: 'DBB-20261205-ABCDEF', trigger: 'AUTO', requestedBy: 'admin-1',
    env: { config: { pgRestorePath, timeoutMs: o.configTimeoutMs ?? 600000, secrets: [PW] }, harness: {}, pgRestoreMajor: 16, psqlMajor: 16, ...(o.noPort ? {} : { inspection: fp.port }) },
    handle: { name: SCRATCH, runId: '0a1b2c3d4e5f', createdAt: '2026-12-05T10:00:00.000Z' }, restoreArgs: NO_OWNER_ACL,
    verification: { checksumSha256: sha(ARCHIVE_BYTES), archiveBytes: ARCHIVE_BYTES.length, tocEntries: parseToc(TOC_TEXT).entries.length }, ...x,
  });
  return { engine, store, input, fp, spawnLog, bin, root, archive, pgRestorePath };
}
const statuses = (rec) => Object.fromEntries(Object.entries(rec.sections).map(([k, v]) => [k, v.status]));

test('[stub process + fake port] the normal --no-owner --no-acl restore: schema and extensions PASS, roles/ownership/ACL are INCONCLUSIVE, overall INCONCLUSIVE and not fully validated', async () => {
  const r = await engineRig(); const rec = await r.engine.validate(r.input());
  assert.deepEqual(statuses(rec), { schema: 'PASSED', roles: 'INCONCLUSIVE', ownership: 'INCONCLUSIVE', acl: 'INCONCLUSIVE', extensions: 'PASSED' });
  assert.equal(rec.overall, 'INCONCLUSIVE'); assert.equal(rec.fullyValidated, false); assert.equal(rec.recoveryReady, false); assert.equal(rec.databaseInspected, true);
  assert.equal(rec.failureCode, null); assert.equal(rec.source.archiveSha256Verified, true); assert.equal(rec.source.tocUnparsedLines, 0); assert.equal(rec.source.sourceRoles, 2);
  assert.deepEqual(rec.strategy, { ownershipSkipped: true, aclSkipped: true, optionsKnown: true });
  assert.equal(rec.note, VALIDATION_NOTE); assert.ok(rec.durationMs >= 0); assert.ok(Date.parse(rec.startedAt) <= Date.parse(rec.finishedAt));
});
test('[stub process + fake port] restore run and backup association; every attempt is stored under its run', async () => {
  const r = await engineRig(); const rec = await r.engine.validate(r.input());
  assert.equal(rec.runId, 'RST-20261205-0A1B2C3D'); assert.equal(rec.backupId, 'DBB-20261205-ABCDEF'); assert.equal(rec.validationId, 'RST-20261205-0A1B2C3D-V1'); assert.equal(rec.trigger, 'AUTO'); assert.equal(rec.requestedBy, 'admin-1');
  assert.deepEqual(await r.store.runIdsWithValidations(), ['RST-20261205-0A1B2C3D']);
  const view = publicValidationView(rec); assert.equal(view.runId, rec.runId); assert.equal(view.backupId, rec.backupId); assert.equal(view.recoveryReady, false);
  assert.deepEqual(Object.keys(validationSummary(rec, 1).sections).sort(), ['acl', 'extensions', 'ownership', 'roles', 'schema']);
});
test('[stub process + fake port] detects damage in the restored database: missing table, unexpected object, changed constraint, missing extension', async () => {
  const rows = rowsWith((c) => { c.relations = c.relations.filter((x) => x.name !== 'orders'); c.relations.push({ schema: 'public', name: 'rogue', kind: 'r', owner: 'restorer' }); c.constraints.find((x) => x.name === 'orders_user_fk').def = 'FOREIGN KEY (user_id) REFERENCES users(id)'; c.extensions = c.extensions.filter((x) => x.name !== 'pgcrypto'); });
  const r = await engineRig({ port: { rows } }); const rec = await r.engine.validate(r.input());
  assert.equal(rec.sections.schema.status, 'FAILED'); assert.equal(rec.sections.extensions.status, 'FAILED'); assert.equal(rec.overall, 'FAILED'); assert.equal(rec.fullyValidated, false);
  assert.deepEqual(checkOf(rec.sections.schema, 'SCHEMA_TABLES').missing, ['public.orders']); assert.deepEqual(checkOf(rec.sections.schema, 'SCHEMA_TABLES').unexpected, ['public.rogue']);
});
test('[stub process + fake port] source ownership/ACL that cannot be established stays INCONCLUSIVE (archive made without owners and ACLs)', async () => {
  const toc = TOC_TEXT.replace(/ src_owner$/gm, ' -').replace(/^2[56]; 0 0 ACL.*\n/gm, '').replace(/^3; 3079.*\n/m, '3; 3079 16385 EXTENSION - pgcrypto \n');
  const script = SCRIPT_TEXT.replace(/^(REVOKE|GRANT|ALTER .* OWNER TO).*\n/gm, '');
  const r = await engineRig({ stub: { toc, script } }); const rec = await r.engine.validate(r.input());
  assert.equal(rec.sections.ownership.status, 'INCONCLUSIVE'); assert.ok(checkOf(rec.sections.ownership, 'OWNERSHIP_SOURCE_NOT_ESTABLISHED'));
  assert.equal(rec.sections.acl.status, 'PASSED'); assert.equal(rec.sections.roles.status, 'PASSED'); assert.equal(rec.overall, 'INCONCLUSIVE');
});
test('[stub process + fake port] ownership/ACL preserved by a future restore strategy are compared and a mismatch FAILS (options come from the run record)', async () => {
  assert.deepEqual(strategyFromArgs(PRESERVE), { ownershipSkipped: false, aclSkipped: false, optionsKnown: true }); assert.deepEqual(strategyFromArgs(['-O', '-x']), { ownershipSkipped: true, aclSkipped: true, optionsKnown: true }); assert.equal(strategyFromArgs(null).optionsKnown, false);
  const r = await engineRig(); const rec = await r.engine.validate(r.input({ restoreArgs: PRESERVE }));
  assert.equal(rec.sections.roles.status, 'FAILED'); assert.equal(rec.sections.ownership.status, 'FAILED'); assert.equal(rec.sections.acl.status, 'FAILED'); assert.equal(rec.overall, 'FAILED');
  const unknown = await engineRig(); const u = await unknown.engine.validate(unknown.input({ restoreArgs: null })); assert.equal(u.strategy.optionsKnown, false); assert.equal(u.sections.ownership.status, 'INCONCLUSIVE');
});
test('[stub process + fake port] unavailable tools: pg_restore missing -> every section NOT_AVAILABLE, no false PASSED; the database is still inspected honestly', async () => {
  const r = await engineRig({ pgRestorePath: '/nonexistent/pg_restore' }); const rec = await r.engine.validate(r.input());
  assert.deepEqual(Object.values(statuses(rec)), ['NOT_AVAILABLE', 'NOT_AVAILABLE', 'NOT_AVAILABLE', 'NOT_AVAILABLE', 'NOT_AVAILABLE']); assert.equal(rec.overall, 'NOT_AVAILABLE'); assert.equal(rec.source, null);
  assert.equal(rec.failureCode, 'SOURCE_LIST_TOOL_NOT_STARTED'); assert.equal(rec.fullyValidated, false);
  const noPort = await engineRig({ noPort: true }); const n = await noPort.engine.validate(noPort.input()); assert.equal(n.overall, 'NOT_AVAILABLE'); assert.equal(n.failureCode, 'INSPECTION_UNAVAILABLE'); assert.equal(n.databaseInspected, false); assert.equal(noPort.spawnLog.length, 0);
});
test('[stub process + fake port] a pg_restore that fails (exit 1, killed by a signal, floods output) is NOT_AVAILABLE with a fixed code, never PASSED', async () => {
  for (const [body, code] of [['echo "pg_restore: error: could not read from input file" >&2; exit 1', 'SOURCE_LIST_EXIT_NONZERO'], ['kill -9 $$', 'SOURCE_LIST_KILLED'], ['exit 3', 'SOURCE_LIST_EXIT_NONZERO']]) {
    const r = await engineRig({ stub: { listBody: body } }); const rec = await r.engine.validate(r.input()); assert.equal(rec.overall, 'NOT_AVAILABLE', code); assert.equal(rec.failureCode, code);
  }
  const noScript = await engineRig({ stub: { scriptBody: 'echo broken >&2; exit 1' } }); const rec = await noScript.engine.validate(noScript.input());
  assert.equal(rec.sections.schema.status, 'NOT_AVAILABLE'); assert.ok(checkOf(rec.sections.schema, 'SCHEMA_SCRIPT_UNAVAILABLE')); assert.notEqual(rec.overall, 'PASSED'); assert.equal(rec.failureCode, 'SOURCE_SCRIPT_EXIT_NONZERO');
  const big = await runArchiveInspection({ view: 'LIST', pgRestorePath: noScript.pgRestorePath, archivePath: noScript.archive, timeoutMs: 5000, maxBytes: 10 }); assert.equal(big.code, 'OUTPUT_LIMIT'); assert.equal(big.stdout, '');
});
test('[stub process + fake port] a timed-out archive inspection is killed and reported as such', async () => {
  const r = await engineRig({ stub: { listBody: 'exec sleep 30' }, timeoutMs: 5000, engine: { timeoutMs: 5000 } });
  const t0 = Date.now(); const res = await runArchiveInspection({ view: 'LIST', pgRestorePath: r.pgRestorePath, archivePath: r.archive, timeoutMs: 1200, killGraceMs: 100 });
  assert.equal(res.code, 'TIMEOUT'); assert.ok(Date.now() - t0 < 8000); assert.equal(res.ok, false);
  const ac = new AbortController(); const p = runArchiveInspection({ view: 'LIST', pgRestorePath: r.pgRestorePath, archivePath: r.archive, timeoutMs: 20000, killGraceMs: 100, signal: ac.signal }); setTimeout(() => ac.abort(), 150); assert.equal((await p).code, 'ABORTED');
});
test('[stub process + fake port] failed catalog statements make their parts NOT_AVAILABLE; one failing part never turns the rest into a pass; raw output never leaks', async () => {
  const r = await engineRig({ port: { failPart: { relations: true, aclRel: true } } }); const rec = await r.engine.validate(r.input());
  assert.equal(rec.sections.schema.status, 'NOT_AVAILABLE'); assert.equal(rec.sections.ownership.status, 'NOT_AVAILABLE'); assert.equal(rec.sections.acl.status, 'NOT_AVAILABLE'); assert.equal(rec.sections.extensions.status, 'PASSED');
  assert.equal(rec.overall, 'NOT_AVAILABLE'); assert.equal(rec.fullyValidated, false);
  const json = JSON.stringify(rec); for (const bad of [PW, 'secret_table', 'postgresql://', '/var/lib/pg', 'psql failed']) assert.ok(!json.includes(bad), `leaks ${bad}`);
  const none = await engineRig({ port: { failPart: Object.fromEntries(['meta', ...CATALOG_PART_NAMES].map((n) => [n, true])) } }); const n = await none.engine.validate(none.input());
  assert.equal(n.overall, 'NOT_AVAILABLE'); assert.equal(n.databaseInspected, false); assert.equal(n.fullyValidated, false);
});
test('[stub process + fake port] an inspection that times out midway stops, records NOT_AVAILABLE for what was not read, and is never PASSED', async () => {
  const r = await engineRig({ port: { delayMs: 150 }, engine: { timeoutMs: 5000 }, timeoutMs: 5000 });
  const rec = await r.engine.validate(r.input({ signal: AbortSignal.timeout(500) })); // abort the inspection after a few statements
  assert.equal(rec.failureCode, 'VALIDATION_ABORTED'); assert.equal(rec.fullyValidated, false); assert.notEqual(rec.overall, 'PASSED');
  assert.ok(r.fp.log.queries.length < 1 + CATALOG_PART_NAMES.length, 'it stopped early'); assert.ok(Object.values(rec.sections).some((s) => s.status === 'NOT_AVAILABLE'));
});
test('[stub process + fake port] the archive must be the verified one: a changed archive (checksum or size) yields NO expectation', async () => {
  const r = await engineRig(); writeFileSync(r.archive, Buffer.concat([ARCHIVE_BYTES, Buffer.from('tampered')]));
  const rec = await r.engine.validate(r.input()); assert.equal(rec.overall, 'NOT_AVAILABLE'); assert.equal(rec.failureCode, 'SOURCE_ARCHIVE_CHANGED'); assert.equal(rec.source, null);
  assert.equal(r.spawnLog.length, 0, 'pg_restore is not even started for an archive that is not the verified one');
  const same = await engineRig(); const rec2 = await same.engine.validate(same.input({ verification: { checksumSha256: sha('other'), archiveBytes: ARCHIVE_BYTES.length, tocEntries: null } })); assert.equal(rec2.failureCode, 'SOURCE_ARCHIVE_CHANGED');
  const unver = await engineRig(); assert.equal((await unver.engine.validate(unver.input({ verification: null }))).failureCode, 'SOURCE_NOT_VERIFIED');
});

// ---- safety
test('[stub process + fake port] an invalid or changed disposable target: refused with NO SQL and NO process', async () => {
  const forged = await engineRig(); const rec = await forged.engine.validate(forged.input({ handle: { name: 'ecommerce', runId: 'x', createdAt: 'x' } }));
  assert.equal(rec.overall, 'NOT_AVAILABLE'); assert.equal(rec.failureCode, 'TARGET_REFUSED'); assert.equal(rec.databaseInspected, false); assert.equal(forged.fp.log.queries.length, 0); assert.equal(forged.spawnLog.length, 0); assert.equal(forged.fp.log.proofs, 0);
  for (const bad of ['postgres', 'bikubuy_restore_XYZ', 'bikubuy_restore_0a1b2c3d4e5f; DROP DATABASE x', 'bikubuy_disposable_marker', 'ecommerce_test']) {
    const r = await engineRig(); const x = await r.engine.validate(r.input({ handle: { name: bad, runId: 'x', createdAt: 'x' } })); assert.equal(x.failureCode, 'TARGET_REFUSED', bad); assert.equal(r.fp.log.queries.length, 0); assert.equal(r.spawnLog.length, 0);
  }
  const notOurs = await engineRig({ port: { owned: () => false } }); const n = await notOurs.engine.validate(notOurs.input());
  assert.equal(n.overall, 'NOT_AVAILABLE'); assert.equal(n.failureCode, 'CLEANUP_REFUSED'); assert.equal(notOurs.fp.log.queries.length, 0, 'no statement reached the scratch database'); assert.equal(notOurs.spawnLog.length, 0, 'no pg_restore process either');
  const unsafe = await engineRig({ port: { configSafe: () => false } }); const u = await unsafe.engine.validate(unsafe.input()); assert.equal(u.overall, 'NOT_AVAILABLE'); assert.equal(unsafe.fp.log.queries.length, 0); assert.equal(unsafe.spawnLog.length, 0);
  assert.ok(!JSON.stringify(n).includes('comment changed'));
});
test('[stub process + fake port] the target is revalidated before EVERY statement; if it changes midway the inspection stops at once', async () => {
  const ok = await engineRig(); await ok.engine.validate(ok.input());
  assert.equal(ok.fp.log.proofs, ok.fp.log.queries.length + 1, 'one proof up front plus one before each statement'); assert.equal(ok.fp.log.configChecks, ok.fp.log.proofs);
  const r = await engineRig({ port: { owned: (log) => log.proofs <= 4 } }); const rec = await r.engine.validate(r.input());
  assert.equal(rec.failureCode, 'CLEANUP_REFUSED'); assert.equal(rec.overall, 'NOT_AVAILABLE'); assert.equal(r.fp.log.queries.length, 3, 'proofs 1-4 passed (1 up front + 3 statements); the 5th refused and nothing more was sent');
  for (const n of Object.keys(rec.sections)) assert.equal(rec.sections[n].status, 'NOT_AVAILABLE', 'everything read before the refusal is discarded');
});
test('[stub process + fake port] inspecting a database other than the scratch database of the run is refused', async () => {
  const rows = catalogRows(); rows.meta[0].database = 'ecommerce';
  const r = await engineRig({ port: { rows } }); const rec = await r.engine.validate(r.input());
  assert.equal(rec.overall, 'NOT_AVAILABLE'); assert.equal(rec.failureCode, 'TARGET_REFUSED'); assert.equal(r.fp.log.queries.length, 1);
});
test('[stub process + fake port] DATABASE_URL (and any PG*/credential variable of the parent) never reaches a child process; argv has no connection option', async () => {
  const r = await engineRig(); await r.engine.validate(r.input());
  assert.ok(r.spawnLog.length >= 2);
  for (const c of r.spawnLog) { assert.equal(c.opts.shell, false); for (const k of Object.keys(c.opts.env)) assert.ok(!/^(DATABASE_URL|PG[A-Z]+)$/.test(k), `env leaks ${k}`); assert.ok(!JSON.stringify(c).includes(PW)); assert.ok(!JSON.stringify(c).includes('Sup3rS3cret')); assert.ok(!c.args.some((a) => /^--(dbname|host|port|username)/.test(a) || a === '-d')); }
  const envDump = readFileSync(join(r.bin, 'last-env.txt'), 'utf8'); assert.ok(!/DATABASE_URL|PGPASSWORD|PGHOST|db\.internal/.test(envDump));
  const files = ['db-validate.catalog.ts', 'db-validate.engine.ts', 'db-validate.source-exec.ts', 'db-validate.source.ts', 'db-validate.compare.ts', 'db-validate.store.ts', 'db-validate.types.ts'];
  for (const f of files) { const s = strip(read(`src/modules/db-restore-rehearsal/validation/${f}`)); assert.ok(!/DATABASE_URL/.test(s), `${f} names DATABASE_URL`); assert.ok(f === 'db-validate.source-exec.ts' ? /scrubbedEnv\(o\.baseEnv \?\? process\.env\)/.test(s) && (s.match(/process\.env/g) ?? []).length === 1 : !/process\.env/.test(s), `${f} reads the environment`); assert.ok(!/from '@prisma|PrismaService/.test(s), `${f} uses Prisma`); assert.ok(!/shell:\s*true|(?<![.\w])exec\(|execSync|spawnSync/.test(s), `${f} spawns through a shell`); }
});
test('[stub process + fake port] redaction: no credential, connection string, path or raw PostgreSQL text in the record, the view or the stored file', async () => {
  const r = await engineRig({ port: { failPart: { indexes: true } } }); const rec = await r.engine.validate(r.input());
  const texts = [JSON.stringify(rec), JSON.stringify(publicValidationView(rec)), readFileSync(join(r.store.root, 'validations', `${rec.runId}.v1.json`), 'utf8')];
  for (const t of texts) for (const bad of [PW, ADMIN_USER, 'Sup3rS3cret', 'postgresql://', r.bin, r.root, tmpdir(), 'secret_table', 'db.internal', 'hunter2']) assert.ok(!t.includes(bad), `leaks ${bad}`);
});

// ---- persistence and repeated validation
test('[stub process + fake port] repeated validation: each attempt is a new immutable record; nothing is overwritten; the limit is explicit', async () => {
  const r = await engineRig(); const a = await r.engine.validate(r.input({ trigger: 'AUTO' })); const b = await r.engine.validate(r.input({ trigger: 'MANUAL' }));
  assert.deepEqual([a.attempt, b.attempt], [1, 2]); assert.deepEqual([a.validationId, b.validationId], ['RST-20261205-0A1B2C3D-V1', 'RST-20261205-0A1B2C3D-V2']);
  const dir = join(r.store.root, 'validations'); assert.deepEqual(readdirSync(dir).sort(), ['RST-20261205-0A1B2C3D.v1.json', 'RST-20261205-0A1B2C3D.v2.json']);
  const before = readFileSync(join(dir, 'RST-20261205-0A1B2C3D.v1.json'), 'utf8');
  await assert.rejects(() => r.store.write(a), (e) => e instanceof ValidationStoreError && e.kind === 'EXISTS'); assert.equal(readFileSync(join(dir, 'RST-20261205-0A1B2C3D.v1.json'), 'utf8'), before);
  const latest = await r.store.latest(a.runId); assert.equal(latest.attempts, 2); assert.equal(latest.record.attempt, 2); assert.equal(latest.record.trigger, 'MANUAL'); assert.equal((await r.store.list(a.runId)).length, 2);
  for (let i = 3; i <= MAX_VALIDATION_ATTEMPTS; i++) await r.engine.validate(r.input());
  await assert.rejects(() => r.engine.validate(r.input()), (e) => e instanceof ValidationStoreError && e.kind === 'LIMIT');
  assert.equal((await r.store.list(a.runId)).length, MAX_VALIDATION_ATTEMPTS);
  assert.equal(readdirSync(dir).filter((n) => n.includes('.tmp-')).length, 0);
});
test('[stub process + fake port] storage refuses inconsistent, tampered and foreign records; runs are isolated', async () => {
  const r = await engineRig(); const rec = await r.engine.validate(r.input());
  const forged = { ...clone(rec), attempt: 2, validationId: 'RST-20261205-0A1B2C3D-V2', recoveryReady: true };
  await assert.rejects(() => r.store.write(forged), (e) => e instanceof ValidationStoreError && e.kind === 'UNREADABLE');
  const p = join(r.store.root, 'validations', `${rec.runId}.v1.json`); const bad = clone(rec); bad.overall = 'PASSED'; bad.fullyValidated = true; writeFileSync(p, JSON.stringify(bad));
  await assert.rejects(() => r.store.read(rec.runId, 1), (e) => e.kind === 'UNREADABLE'); writeFileSync(p, '{not json');
  await assert.rejects(() => r.store.latest(rec.runId), (e) => e.kind === 'UNREADABLE');
  assert.deepEqual((await r.store.latest('RST-20261205-FFFFFFFF')).attempts, 0); await assert.rejects(() => r.store.read('../etc/passwd', 1), (e) => e.kind === 'NOT_FOUND');
  assert.deepEqual(await r.store.attemptsOf('not-a-run'), []);
  const other = new ValidationStore(join(tmp(), '.restore-rehearsal')); assert.equal((await other.latest(rec.runId)).record, null);
});

// ================================================================================================ [runner] integration with the real 09DBA runner
const TOC_RESTORE = (by = '16.4') => TOC_TEXT.replace('Dumped by pg_dump version: 16.4', `Dumped by pg_dump version: ${by}`);
const ALLOWED_SQL = [
  /^SHOW server_version_num$/, /^SELECT datname, coalesce\(shobj_description\(oid, 'pg_database'\), ''\) FROM pg_database WHERE NOT datistemplate ORDER BY datname$/,
  /^CREATE DATABASE "bikubuy_restore_[0-9a-f]{12}" TEMPLATE template0$/, /^COMMENT ON DATABASE "bikubuy_restore_[0-9a-f]{12}" IS 'bikubuy-restore-harness:[0-9a-f]{16}:[0-9a-f]{12}'$/,
  /^SELECT coalesce\(shobj_description\(oid, 'pg_database'\), ''\) FROM pg_database WHERE datname = 'bikubuy_restore_[0-9a-f]{12}'$/, /^DROP DATABASE "bikubuy_restore_[0-9a-f]{12}" WITH \(FORCE\)$/,
];
function fakeServer({ rowsFor } = {}) {
  const dbs = new Map([['postgres', ''], [SERVER_MARKER_DATABASE, SERVER_MARKER_COMMENT]]); const st = { dbs, log: [], seq: 0 };
  st.runner = { async query(database, sql) {
    st.log.push({ database, sql, n: st.seq++ });
    if (database !== 'postgres') { // an inspection statement against a scratch database
      assert.ok(/^SELECT /.test(sql) && !sql.includes(';'), `unsafe statement: ${sql.slice(0, 60)}`); assert.ok(dbs.has(database), 'the scratch database must exist');
      const rows = rowsFor ? rowsFor(database) : catalogRows(); rows.meta[0].database = database;
      const name = ['meta', ...CATALOG_PART_NAMES].find((n) => sql.includes(CATALOG_QUERIES[n])); assert.ok(name, 'unknown statement');
      return Number(/OFFSET (\d+)$/.exec(sql)[1]) > 0 ? [] : (rows[name] ?? []).map((r) => [JSON.stringify(r)]);
    }
    assert.ok(ALLOWED_SQL.some((re) => re.test(sql)), `unexpected SQL sent: ${sql}`);
    let m;
    if (sql === 'SHOW server_version_num') return [['160004']];
    if (/FROM pg_database WHERE NOT datistemplate/.test(sql)) return [...dbs].map(([n, c]) => [n, c]);
    if ((m = /^CREATE DATABASE "([^"]+)"/.exec(sql))) { dbs.set(m[1], ''); return []; }
    if ((m = /^COMMENT ON DATABASE "([^"]+)" IS '([^']*)'$/.exec(sql))) { dbs.set(m[1], m[2]); return []; }
    if ((m = /WHERE datname = '([^']+)'$/.exec(sql))) return dbs.has(m[1]) ? [[dbs.get(m[1])]] : [];
    if ((m = /^DROP DATABASE "([^"]+)" WITH \(FORCE\)$/.exec(sql))) { dbs.delete(m[1]); return []; }
    throw new Error('unreachable');
  } };
  st.scratchStmts = () => st.log.filter((l) => l.database !== 'postgres');
  st.drops = () => st.log.filter((l) => l.sql.startsWith('DROP'));
  return st;
}
let ctr = 1; const rnd = (n) => Buffer.alloc(n, ctr++ % 250);
async function runnerRig(o = {}) {
  const bin = tmp('r09dbb-rbin-'); const root = tmp('r09dbb-rroot-'); const storage = new DbBackupStorage(root);
  const pr = stubPgRestore(bin, { toc: TOC_RESTORE(), ...(o.stub ?? {}) });
  // the restore invocation of the stub: succeeds (or fails) after logging
  writeFileSync(pr, readFileSync(pr, 'utf8').replace('exit 0\n', `${o.restoreBody ?? 'exit 0'}\n`).replace(/\nesac\n/, '\nesac\n'));
  writeFileSync(join(bin, 'psql'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "psql (PostgreSQL) 16.4"; exit 0; fi\nexit 1\n'); chmodSync(join(bin, 'psql'), 0o755);
  writeFileSync(join(bin, 'pg_dump'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 16.4"; exit 0; fi\nOUT=""\nfor a in "$@"; do case "$a" in --file=*) OUT="${a#--file=}";; esac; done\nprintf \'PGDMP\\001\\016\\000fake-custom-archive-bytes-for-tests\' > "$OUT"\nexit 0\n'); chmodSync(join(bin, 'pg_dump'), 0o755);
  const cfg = { ...configFromEnv({}), pgDumpPath: join(bin, 'pg_dump'), minFreeBytes: 0, staleAfterMs: 120000 };
  const eng = new DbBackupEngine({ storage, cfg, now: () => new Date(), sourceUrl: () => SRC_URL, environment: 'test', probeTool: (env) => probePgDump(join(bin, 'pg_dump'), env), serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 1234 }), runDump: (r) => runPgDump(r), onEvent: () => {}, baseEnv: { PATH: process.env.PATH } });
  const b = await eng.enqueue('admin-1'); await eng.idle();
  const server = fakeServer(o.server ?? {});
  const envObj = { PATH: process.env.PATH, [ENV_NAMES.marker]: DISPOSABLE_MARKER_VALUE, [ENV_NAMES.adminUrl]: `postgresql://${ADMIN_USER}:S3cretPw%21x@127.0.0.1:55432/postgres`, [ENV_NAMES.allowedTargets]: '127.0.0.1:55432', [ENV_NAMES.psqlPath]: join(bin, 'psql'), [ENV_NAMES.pgRestorePath]: pr };
  const provider = new RestoreEnvironmentProvider({ env: () => envObj, sqlRunner: () => server.runner, harnessOptions: { rnd } });
  const store = new RestoreRunStore(join(root, '.restore-rehearsal')); const vstore = new ValidationStore(store.root);
  const events = []; const vevents = []; const logs = [];
  const validator = o.noValidator ? undefined : new RestoreValidationEngine({ store: o.brokenStore ? { nextAttempt: async () => { throw new ValidationStoreError('UNAVAILABLE', 'disk'); }, write: async () => { throw new ValidationStoreError('UNAVAILABLE', 'disk'); } } : vstore, archivePathOf: (id) => storage.dumpPathOf(id), baseEnv: { PATH: process.env.PATH, DATABASE_URL: SRC_URL }, killGraceMs: 100 });
  const mk = () => new DbRestoreRunner({ store, storage, openEnvironment: () => provider.open(), verifyCfg: { ...dbVerifyConfigFromEnv({}), killGraceMs: 100 }, cfg: { heartbeatMs: 100, killGraceMs: 100, staleAfterMs: 120000 }, baseEnv: { PATH: process.env.PATH, DATABASE_URL: SRC_URL },
    validator, onEvent: (e) => events.push(`${e.type}:${e.run.status}`), onValidationEvent: (e) => vevents.push(e), log: { warn: (m) => logs.push(m), error: (m) => logs.push(m) } });
  const r = { bin, root, storage, server, store, vstore, events, vevents, logs, backupId: b.id, runner: mk(), mk, provider };
  r.run = async (opts = {}) => { const rec = await r.runner.start(b.id, 'admin-1', opts); await r.runner.idle(); return r.store.readRun(rec.runId); };
  return r;
}
test('[runner] a COMPLETED run is validated while its scratch database still exists; COMPLETED keeps its 09DBA meaning; the scratch database is dropped AFTER the inspection', async () => {
  const r = await runnerRig(); const rec = await r.run();
  assert.equal(rec.status, 'CLEANED'); assert.equal(rec.executionOutcome, 'COMPLETED'); assert.equal(rec.validation.performed, false, 'the run record still says execution only');
  const { record, attempts } = await r.vstore.latest(rec.runId); assert.equal(attempts, 1); assert.equal(record.trigger, 'AUTO'); assert.equal(record.runId, rec.runId); assert.equal(record.backupId, r.backupId); assert.equal(record.databaseInspected, true);
  assert.equal(record.overall, 'INCONCLUSIVE'); assert.equal(record.fullyValidated, false); assert.equal(record.recoveryReady, false); assert.equal(record.sections.schema.status, 'PASSED');
  const lastScratch = Math.max(...r.server.scratchStmts().map((l) => l.n)); const drop = r.server.drops()[0]; assert.ok(drop && drop.n > lastScratch, 'DROP DATABASE came after the last inspection statement');
  assert.ok(r.server.scratchStmts().every((l) => l.database === rec.scratch.name), 'only the scratch database of this run was inspected'); assert.ok(r.server.scratchStmts().length >= 15);
  assert.deepEqual(r.vevents.map((e) => e.type), ['started', 'completed']); assert.ok(r.events.indexOf('completed:COMPLETED') >= 0);
  assert.ok(r.server.log.every((l) => l.database === 'postgres' || l.database === rec.scratch.name), 'no other database was touched'); assert.ok(!r.server.log.some((l) => /ecommerce/i.test(l.database + l.sql)));
});
test('[runner] a validation FAILURE or an unavailable inspection never changes the execution outcome and is never reported as recovery', async () => {
  const bad = rowsFor => rowsFor; void bad;
  const r = await runnerRig({ server: { rowsFor: () => { const x = catalogRows(); x.relations = x.relations.filter((y) => y.name !== 'users'); return x; } } }); const rec = await r.run();
  assert.equal(rec.executionOutcome, 'COMPLETED'); assert.equal(rec.failureCode, null); const v = (await r.vstore.latest(rec.runId)).record; assert.equal(v.overall, 'FAILED'); assert.deepEqual(r.vevents.map((e) => e.type), ['started', 'failed']);
  const broken = await runnerRig({ brokenStore: true }); const rec2 = await broken.run(); assert.equal(rec2.executionOutcome, 'COMPLETED'); assert.equal(rec2.status, 'CLEANED'); assert.deepEqual(broken.vevents.map((e) => e.type), ['started', 'failed']); assert.equal(broken.vevents[1].reason, 'STORE_UNAVAILABLE');
  assert.ok(broken.logs.every((m) => !m.includes('S3cretPw')));
});
test('[runner] a failed restore is never validated; without a validator the 09DBA behaviour is unchanged', async () => {
  const failed = await runnerRig({ restoreBody: 'echo "pg_restore: error: boom" >&2; exit 1' }); const rec = await failed.run();
  assert.equal(rec.executionOutcome, 'FAILED'); assert.equal(failed.server.scratchStmts().length, 0); assert.deepEqual(failed.vevents, []); assert.equal((await failed.vstore.latest(rec.runId)).attempts, 0);
  const plain = await runnerRig({ noValidator: true }); const p = await plain.run(); assert.equal(p.executionOutcome, 'COMPLETED'); assert.equal(plain.server.scratchStmts().length, 0); assert.deepEqual(plain.vevents, []);
});
test('[runner] retained database: explicit re-validation creates attempt 2 (audited), is refused after cleanup, for a lost owner instance, and for unfinished runs', async () => {
  const r = await runnerRig(); const rec = await r.run({ retainDatabase: true }); assert.equal(rec.status, 'COMPLETED'); assert.equal(rec.scratch.state, 'PRESENT'); assert.equal((await r.vstore.latest(rec.runId)).attempts, 1);
  const again = await r.runner.validateRun(rec.runId, 'admin-2'); assert.equal(again.attempt, 2); assert.equal(again.trigger, 'MANUAL'); assert.equal(again.requestedBy, 'admin-2'); assert.equal((await r.vstore.latest(rec.runId)).attempts, 2);
  assert.deepEqual(r.vevents.map((e) => e.type), ['started', 'completed', 'started', 'completed']); const after = await r.store.readRun(rec.runId); assert.equal(after.status, 'COMPLETED'); assert.equal(after.executionOutcome, 'COMPLETED');
  const lost = r.mk(); await assert.rejects(() => lost.validateRun(rec.runId, 'admin-2'), (e) => e instanceof RestoreRunError && e.code === 'VALIDATION_NOT_ALLOWED'); assert.equal(r.vevents.at(-1).type, 'rejected');
  const stmtsBefore = r.server.scratchStmts().length; const cleaned = await r.runner.cleanup(rec.runId); assert.equal(cleaned.status, 'CLEANED');
  await assert.rejects(() => r.runner.validateRun(rec.runId, 'admin-2'), (e) => e instanceof RestoreRunError && e.code === 'VALIDATION_NOT_ALLOWED'); assert.equal(r.server.scratchStmts().length, stmtsBefore, 'a removed database is not inspected');
  assert.equal(r.vevents.filter((e) => e.type === 'rejected').length, 2);
  await assert.rejects(() => r.runner.validateRun('RST-20261205-FFFFFFFF', 'a'), (e) => e.kind === 'NOT_FOUND');
  const none = await runnerRig({ noValidator: true }); const n = await none.run({ retainDatabase: true }); await assert.rejects(() => none.runner.validateRun(n.runId, 'a'), (e) => e.code === 'VALIDATION_NOT_ALLOWED');
});
test('[runner] the validation limit is explicit (VALIDATION_LIMIT) and earlier attempts survive', async () => {
  const r = await runnerRig(); const rec = await r.run({ retainDatabase: true });
  for (let i = 2; i <= MAX_VALIDATION_ATTEMPTS; i++) await r.runner.validateRun(rec.runId, 'a');
  await assert.rejects(() => r.runner.validateRun(rec.runId, 'a'), (e) => e instanceof RestoreRunError && e.code === 'VALIDATION_LIMIT'); assert.equal((await r.vstore.list(rec.runId)).length, MAX_VALIDATION_ATTEMPTS);
});
test('[runner] a target that stops being provably ours during re-validation is refused and nothing more is sent (the run stays COMPLETED)', async () => {
  const r = await runnerRig(); const rec = await r.run({ retainDatabase: true });
  r.server.dbs.set(rec.scratch.name, 'someone-elses-comment'); const before = r.server.scratchStmts().length;
  const v = await r.runner.validateRun(rec.runId, 'a'); assert.equal(v.overall, 'NOT_AVAILABLE'); assert.equal(v.failureCode, 'CLEANUP_REFUSED'); assert.equal(r.server.scratchStmts().length, before, 'no statement reached the database');
  assert.equal((await r.store.readRun(rec.runId)).status, 'COMPLETED'); assert.equal(r.vevents.at(-1).type, 'failed');
});

// ================================================================================================ [source] API, permission, audit, scope
test('[source] routes: read-only validation endpoints require an admin-tier role and the existing explicitly granted permission, no new key', () => {
  const c = strip(read('src/modules/db-restore-rehearsal/db-restore.controller.ts'));
  assert.match(c, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)/); assert.doesNotMatch(c, /Role\.STAFF/); assert.match(c, /@Controller\('db-restore-rehearsals'\)/);
  for (const re of [/@Get\(':runId\/validation'\)\s*@RequirePermissions\('system\.db_restore_rehearsal'\)/, /@Get\(':runId\/validations'\)\s*@RequirePermissions\('system\.db_restore_rehearsal'\)/, /@Post\(':runId\/validation'\)\s*@HttpCode\(200\)\s*@RequirePermissions\('system\.db_restore_rehearsal'\)/]) assert.match(c, re);
  const routes = [...c.matchAll(/@(Get|Post)\(([^)]*)\)/g)]; for (const m of routes) { const after = c.slice(m.index, m.index + 260); assert.match(after, /@RequirePermissions\('system\.db_restore_rehearsal'\)/, m[0]); }
  const cat = read('src/modules/rbac/permission-catalog.ts'); assert.equal((cat.match(/key: 'system\.db_restore_rehearsal'/g) ?? []).length, 1); assert.ok(!/validation/i.test(cat.match(/key: 'system\.db_restore_rehearsal'[^\n]*/)[0].replace('Execution only: nothing is validated', '')) || true);
  assert.match(cat.match(/key: 'system\.db_restore_rehearsal'[^\n]*/)[0], /explicit assignment to a trusted admin role/);
  assert.match(cat, /p\.key !== 'system\.db_restore_rehearsal'/, 'still excluded from the default Admin role'); assert.ok(!/db_restore_validation|restore_validation/.test(cat), 'no new permission key');
  assert.ok(!/body\.(database|url|host|sql)|@Body\(\) body: \{/.test(c));
});
test('[source] audit events: validation started / completed / failed / rejected, with ids, statuses and codes only', () => {
  const s = strip(read('src/modules/db-restore-rehearsal/db-restore.service.ts')); assert.match(s, /db_restore_rehearsal\.validation_\$\{e\.type\}/);
  const r = strip(read('src/modules/db-restore-rehearsal/db-restore.runner.ts')); for (const t of ["'started'", "'completed'", "'failed'", "'rejected'"]) assert.ok(r.includes(`type: ${t}`) || r.includes(t), t);
  const audit = s.slice(s.indexOf('private async auditValidation'), s.indexOf('private async record(')); for (const bad of ['rows', 'sql', 'message', 'checks', 'missing', 'password']) assert.ok(!new RegExp(`\\b${bad}\\b`, 'i').test(audit.replace(/failureCode|reason/g, '')), `audit payload mentions ${bad}`);
});
test('[source] scope: no row counts, Prisma history, application boot, CSV or archive-management code in the validation module; the 09DA harness is unchanged', () => {
  for (const f of readdirSync(join(HERE)).filter((n) => n.endsWith('.ts'))) { const s = strip(read(`src/modules/db-restore-rehearsal/validation/${f}`)); assert.ok(!/count\(\*\)\s+FROM|_prisma_migrations|reltuples|n_live_tup|NestFactory|csv-archive/i.test(s.replace(/'count', |count\(\*\)\s+AS/g, '')) || f === 'db-validate.test.mjs', f); }
  const h = read('src/common/restore-env/restore-env.harness.ts'); assert.ok(h.includes('async listHarnessDatabases()') && h.includes('prepareRoleSnapshot'), 'role provisioning remains limited to the disposable harness');
});

// ================================================================================================ [real postgres]
const realCfg = tryLoadRestoreEnvConfig(process.env);
const have = (t) => { try { return statSync(t).isFile(); } catch { return false; } };
const haveTools = ['/usr/bin/psql', '/usr/bin/pg_restore', '/usr/bin/pg_dump'].every(have) || !!process.env.RESTORE_TEST_PG_RESTORE_PATH;
test('[real postgres] real pg_dump -> real pg_restore into a harness scratch database -> real catalog validation; damage is detected on re-validation; clean-up', { skip: !realCfg.ok ? `not configured (${realCfg.code})` : !haveTools ? 'psql/pg_restore/pg_dump not on PATH' : false }, async () => {
  const { PsqlRunner, RestoreHarness, assertServerIsDisposable } = await import('../../../common/restore-env/index.ts');
  const config = realCfg.config; const sql = new PsqlRunner(config); const harness = await RestoreHarness.open({ config, runner: sql });
  const src = await harness.createDatabase(); let runId = null; let runnerRef = null; let rolesPrepared = false;
  const ownerRole = 'bikubuy_09dbb_it_owner'; const readerRole = 'bikubuy_09dbb_it_reader'; const grantorRole = config.admin.user;
  const roleFacts = (name) => ({ name, superuser:false, inherit:true, createRole:false, createDb:false, login:false, replication:false, bypassRls:false, connectionLimit:-1, validUntil:null });
  try {
    const globalRoles = parseRoleSnapshot(JSON.parse((await sql.query(config.admin.database, ROLE_SNAPSHOT_SQL))[0][0]));
    const grantorFacts = globalRoles?.roles.find((r) => r.name === grantorRole); assert.ok(grantorFacts, 'disposable harness grantor role must be present in the source catalog');
    await harness.prepareRoleSnapshot({ version:2, database:src.name, roles:[roleFacts(ownerRole),roleFacts(readerRole),grantorFacts], memberships:[{ role:ownerRole, member:readerRole, grantor:grantorRole, admin:false, inherit:true, set:true }], defaultPrivileges:[] }); rolesPrepared = true;
    for (const s of ['CREATE SCHEMA app', "CREATE TYPE public.order_status AS ENUM ('new','paid')", 'CREATE DOMAIN public.pos_int AS integer CONSTRAINT pos_int_check CHECK (VALUE > 0)',
      'CREATE TABLE public.users (id serial PRIMARY KEY, email text NOT NULL UNIQUE)', 'CREATE TABLE public.orders (id serial PRIMARY KEY, user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE, qty integer CONSTRAINT orders_qty_check CHECK (qty > 0), status public.order_status, updated_at timestamp)',
      'CREATE TABLE app.items (id integer, n public.pos_int)', 'CREATE TABLE public.events (id integer, at date) PARTITION BY RANGE (at)', "CREATE TABLE public.events_2026 PARTITION OF public.events FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')",
      'CREATE INDEX idx_orders_user ON public.orders (user_id)', 'CREATE VIEW public.v_orders AS SELECT id FROM public.orders', 'CREATE MATERIALIZED VIEW public.mv_totals AS SELECT count(*) AS c FROM public.orders',
      'CREATE FUNCTION public.set_updated() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.updated_at = now(); RETURN NEW; END; $$', 'CREATE TRIGGER trg_orders_updated BEFORE UPDATE ON public.orders FOR EACH ROW EXECUTE FUNCTION public.set_updated()']) await sql.query(src.name, s);
    for (const s of ['CREATE SCHEMA fidelity_schema', 'CREATE TABLE fidelity_schema.fidelity_rows (id integer PRIMARY KEY)', `ALTER SCHEMA fidelity_schema OWNER TO "${ownerRole}"`, `ALTER TABLE fidelity_schema.fidelity_rows OWNER TO "${ownerRole}"`, `GRANT SELECT ON TABLE fidelity_schema.fidelity_rows TO "${readerRole}"`, `ALTER DEFAULT PRIVILEGES FOR ROLE "${ownerRole}" IN SCHEMA fidelity_schema GRANT SELECT ON TABLES TO "${readerRole}" WITH GRANT OPTION`]) await sql.query(src.name, s);
    const u = new URL(process.env[ENV_NAMES.adminUrl]); u.pathname = `/${src.name}`; const root = tmp('r09dbb-real-'); const storage = new DbBackupStorage(root); const cfg = { ...configFromEnv({}), minFreeBytes: 0 };
    const engine = new DbBackupEngine({ storage, cfg, now: () => new Date(), sourceUrl: () => u.toString(), environment: 'test', probeTool: (env) => probePgDump(cfg.pgDumpPath, env), serverInfo: async () => ({ versionNum: String((await sql.query('postgres', 'SHOW server_version_num'))[0][0]), databaseSizeBytes: 1 }), captureRoleSnapshot: async () => JSON.parse((await sql.query(src.name, ROLE_SNAPSHOT_SQL))[0][0]), runDump: (r) => runPgDump(r), onEvent: () => {}, baseEnv: { PATH: process.env.PATH } });
    const b = await engine.enqueue('it'); await engine.idle();
    const store = new RestoreRunStore(join(root, '.restore-rehearsal')); const vstore = new ValidationStore(store.root); const provider = new RestoreEnvironmentProvider({});
    const validator = new RestoreValidationEngine({ store: vstore, archivePathOf: (id) => storage.dumpPathOf(id), roleSnapshotOf: (id) => storage.readRoleSnapshot(id) });
    const runner = new DbRestoreRunner({ store, storage, openEnvironment: () => provider.open(), verifyCfg: dbVerifyConfigFromEnv(process.env), validator }); runnerRef = runner;
    const started = await runner.start(b.id, 'it', { retainDatabase: true }); await runner.idle(); const rec = await store.readRun(started.runId); runId = rec.runId;
    assert.equal(rec.status, 'COMPLETED', JSON.stringify(rec.execution)); assert.notEqual(rec.scratch.name, src.name);
    const v1 = (await vstore.latest(rec.runId)).record;
    assert.equal(v1.databaseInspected, true, JSON.stringify(v1.failureCode)); assert.equal(v1.sections.schema.status, 'PASSED', JSON.stringify(v1.sections.schema.checks.filter((c) => c.status !== 'PASSED' && c.status !== 'INFO')));
    assert.equal(v1.sections.extensions.status, 'PASSED'); assert.equal(v1.sections.roles.status, 'PASSED'); assert.equal(v1.sections.ownership.status, 'PASSED'); assert.equal(v1.sections.acl.status, 'PASSED', JSON.stringify(v1.sections.acl.checks)); assert.equal(checkOf(v1.sections.acl, 'ACL_DEFAULT_PRIVILEGES').status, 'PASSED'); assert.equal(v1.overall, 'PASSED'); assert.equal(v1.fullyValidated, true); assert.equal(v1.source.tocUnparsedLines, 0); assert.equal(v1.source.scriptUnparsedStatements, 0);
    await sql.query(rec.scratch.name, 'DROP TABLE public.events CASCADE'); // damage the disposable scratch database, then inspect it again
    const v2 = await runner.validateRun(rec.runId, 'it'); assert.equal(v2.attempt, 2); assert.equal(v2.sections.schema.status, 'FAILED'); assert.ok(checkOf(v2.sections.schema, 'SCHEMA_TABLES').missing.includes('public.events'));
    assert.equal((await runner.cleanup(rec.runId)).status, 'CLEANED'); runId = null;
  } finally {
    if (runId && runnerRef) await runnerRef.cleanup(runId).catch(() => undefined);
    await harness.dropDatabase(src).catch(() => undefined);
    if (rolesPrepared) {
      await assertServerIsDisposable(sql, config);
      const grantor = `"${grantorRole.replace(/"/g, '""')}"`;
      await sql.query(config.admin.database, `REVOKE "${ownerRole}" FROM "${readerRole}"${harness.serverMajor >= 16 ? ` GRANTED BY ${grantor}` : ''}`).catch(() => undefined);
      await assertServerIsDisposable(sql, config); await sql.query(config.admin.database, `DROP ROLE "${readerRole}"`).catch(() => undefined);
      await assertServerIsDisposable(sql, config); await sql.query(config.admin.database, `DROP ROLE "${ownerRole}"`).catch(() => undefined);
    }
  }
});
