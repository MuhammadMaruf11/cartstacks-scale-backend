// PHASE 09CA — integrity foundation tests. Pure Node: no Nest, no Prisma, no network, NO real PostgreSQL.
// Run: node --import ./scripts/lib/register-ts-resolver.mjs --test src/common/integrity/integrity-09ca.test.mjs
// Labels: [pure] pure functions · [real fs] real temp files/streams/hashing (REAL SHA-256, REAL files) ·
//         [real fs + fake store] CSV engine over the in-memory test store (no database) · [real fs/process + stub pg_dump] DB engine with a stub pg_dump script (NOT real PostgreSQL).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import {
  CHECKSUM_STATUSES, IntegrityError, VERIFICATION_STATUSES, generated, isChecksummed, mapFsError, normalizeIntegrity, notAvailable, sha256Buffer, sha256File, sha256Stream,
} from './archive-integrity.ts';
import { DEFAULT_ENGINE_CONFIG, CsvArchiveError, filesDigest, generateArchive } from '../../modules/csv-archive/csv-archive.engine.ts';
import { CsvArchiveStorage } from '../../modules/csv-archive/csv-archive.storage.ts';
import { buildDataset, makeFakeStore } from '../../modules/csv-archive/csv-archive.testkit.ts';
import { readZip } from '../../modules/order-offloading/offload.zip.ts';
import { DbBackupStorage, StorageError } from '../../modules/db-backup/db-backup.storage.ts';
import { DbBackupEngine } from '../../modules/db-backup/db-backup.engine.ts';
import { probePgDump, runPgDump } from '../../modules/db-backup/db-backup.exec.ts';
import { configFromEnv, newJobRecord, publicView } from '../../modules/db-backup/db-backup.util.ts';

const tmp = (p = 'i09ca-') => mkdtempSync(join(tmpdir(), p));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const NOW = new Date('2026-12-05T10:00:00.000Z');
const HEX = /^[0-9a-f]{64}$/;

// ================================================================================================ contract [pure]
test('[pure] contract: the five states are distinct and a fresh checksum is GENERATED + NOT_VERIFIED, never verified', () => {
  assert.deepEqual([...CHECKSUM_STATUSES], ['GENERATED', 'NOT_AVAILABLE']);
  assert.deepEqual([...VERIFICATION_STATUSES], ['NOT_VERIFIED', 'VERIFIED', 'VERIFICATION_FAILED']);
  const g = generated({ value: sha('x'), bytes: 1, at: NOW, scope: 's' });
  assert.equal(g.checksum.status, 'GENERATED'); assert.equal(g.verification.status, 'NOT_VERIFIED'); assert.equal(g.verified, false); assert.equal(g.verification.verifiedAt, null);
  assert.equal(g.checksum.algorithm, 'SHA-256'); assert.equal(g.checksum.generatedBy, '09CA'); assert.ok(isChecksummed(g));
  assert.match(g.note, /NOT been verified/); assert.match(g.note, /does not prove the archive is restorable/);
  const n = notAvailable('r');
  assert.equal(n.checksum.status, 'NOT_AVAILABLE'); assert.equal(n.checksum.value, null); assert.equal(n.verification.status, 'NOT_VERIFIED'); assert.ok(!isChecksummed(n));
  assert.throws(() => generated({ value: 'nothex', bytes: 1, at: NOW, scope: 's' }), IntegrityError);
  assert.throws(() => generated({ value: sha('x'), bytes: -1, at: NOW, scope: 's' }), IntegrityError);
  assert.throws(() => generated({ value: sha('x').toUpperCase(), bytes: 1, at: NOW, scope: 's' }), IntegrityError, 'lowercase hex only');
});

test('[pure] backward compatibility: every pre-09CA / malformed shape normalizes to NOT_AVAILABLE + NOT_VERIFIED (never valid)', () => {
  const legacy09A = { checksums: false, verified: false, note: 'old' };
  const legacy09B = { checksum: false, verified: false, note: 'old' };
  for (const raw of [legacy09A, legacy09B, null, undefined, 'x', 5, [], {}, { checksum: true, verified: true }, { checksums: true, verified: true }, { checksum: { status: 'GENERATED', value: 'zz', bytes: 1, algorithm: 'SHA-256' } }, { checksum: { status: 'GENERATED', value: sha('x'), bytes: -3, algorithm: 'SHA-256' } }, { checksum: { status: 'GENERATED', value: sha('x'), bytes: 1, algorithm: 'MD5' } }]) {
    const n = normalizeIntegrity(raw);
    assert.equal(n.checksum.status, 'NOT_AVAILABLE', JSON.stringify(raw)); assert.equal(n.verification.status, 'NOT_VERIFIED'); assert.equal(n.verified, false); assert.equal(n.checksum.value, null);
  }
  assert.match(normalizeIntegrity(legacy09A).checksum.reason, /before checksums were introduced/);
});

test('[pure] normalize: a stored VERIFIED is NOT trusted in 09CA, a stored VERIFICATION_FAILED stays visible, a valid GENERATED round-trips', () => {
  const g = generated({ value: sha('x'), bytes: 9, at: NOW, scope: 'scope' });
  const rt = normalizeIntegrity(JSON.parse(JSON.stringify(g)));
  assert.deepEqual(rt.checksum, g.checksum);
  const forged = normalizeIntegrity({ ...g, verification: { status: 'VERIFIED', verifiedAt: NOW.toISOString(), detail: null }, verified: true });
  assert.equal(forged.verification.status, 'NOT_VERIFIED'); assert.equal(forged.verified, false);
  const failed = normalizeIntegrity({ ...g, verification: { status: 'VERIFICATION_FAILED', verifiedAt: NOW.toISOString(), detail: 'mismatch' } });
  assert.equal(failed.verification.status, 'VERIFICATION_FAILED'); assert.equal(failed.checksum.status, 'GENERATED');
});

// ================================================================================================ hashing [real fs]
test('[real fs] SHA-256 is correct: known vectors, empty file, binary bytes, equal to the system sha256sum', async () => {
  const d = tmp(); const f = (n, c) => { const p = join(d, n); writeFileSync(p, c); return p; };
  assert.deepEqual(await sha256File(f('abc', 'abc')), { sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad', bytes: 3 });
  assert.deepEqual(await sha256File(f('empty', '')), { sha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', bytes: 0 });
  const bin = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 37) % 256));
  const h = await sha256File(f('bin', bin)); assert.equal(h.sha256, sha(bin)); assert.equal(h.bytes, 5000);
  const sys = spawnSync('sha256sum', [join(d, 'bin')]).stdout?.toString().split(' ')[0];
  if (sys) assert.equal(h.sha256, sys, 'matches the OS sha256sum');
  assert.equal(sha256Buffer('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});

test('[real fs] streaming: a 256 MiB file is hashed correctly with flat memory (never loaded whole)', async () => {
  const d = tmp(); const p = join(d, 'big.bin');
  const ws = createWriteStream(p); const chunk = Buffer.alloc(1024 * 1024, 7); const outer = createHash('sha256');
  for (let i = 0; i < 256; i++) { chunk[0] = i; outer.update(chunk); if (!ws.write(chunk)) await once(ws, 'drain'); }
  ws.end(); await once(ws, 'finish');
  const expected = outer.digest('hex');
  global.gc?.();
  const rssBefore = process.memoryUsage().rss; let peak = rssBefore;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
  const t0 = Date.now(); const h = await sha256File(p); clearInterval(timer);
  assert.equal(h.bytes, 256 * 1024 * 1024); assert.equal(h.sha256, expected);
  assert.ok(peak - rssBefore < 120 * 1024 * 1024, `RSS grew by ${Math.round((peak - rssBefore) / 1048576)} MiB while hashing 256 MiB`);
  assert.ok(Date.now() - t0 < 60000); rmSync(p);
});

test('[real fs] error handling: missing, directory, symlink and a stream that fails half way never yield a hash', async () => {
  const d = tmp();
  await assert.rejects(() => sha256File(join(d, 'nope')), (e) => e instanceof IntegrityError && e.kind === 'MISSING');
  await assert.rejects(() => sha256File(d), (e) => e.kind === 'NOT_A_FILE');
  writeFileSync(join(d, 't'), 'secret'); symlinkSync(join(d, 't'), join(d, 'link'));
  await assert.rejects(() => sha256File(join(d, 'link')), (e) => e.kind === 'NOT_A_FILE', 'a symlink is never followed');
  let n = 0;
  const failing = new Readable({ read() { if (n++ < 3) this.push(Buffer.alloc(1000, 1)); else this.destroy(Object.assign(new Error('boom'), { code: 'EIO' })); } });
  await assert.rejects(() => sha256Stream(failing), (e) => e.kind === 'READ_FAILED' && !/boom/.test(e.message));
  assert.equal(mapFsError({ code: 'EACCES' }).kind, 'UNREADABLE'); assert.equal(mapFsError({ code: 'EPERM' }).kind, 'UNREADABLE');
  assert.equal(mapFsError({ code: 'ENOENT' }).kind, 'MISSING'); assert.equal(mapFsError({ code: 'EISDIR' }).kind, 'NOT_A_FILE'); assert.equal(mapFsError({ code: 'EIO' }).kind, 'READ_FAILED');
  assert.ok(!mapFsError({ code: 'EACCES', message: `open '${d}/x'` }).message.includes(d), 'no path in the message');
});

// ================================================================================================ CSV [real fs + fake store]
async function genCsv(o = {}) {
  const root = o.root ?? tmp('i09ca-csv-'); const storage = o.storage ?? new CsvArchiveStorage(root); const ds = o.ds ?? buildDataset(25);
  const result = await generateArchive({ store: makeFakeStore(ds), storage, now: () => NOW, cfg: { ...DEFAULT_ENGINE_CONFIG }, source: { environment: 'test', database: 'bikubuy_test' }, hashFile: o.hashFile }, { selection: { mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31' }, actorId: 'admin-1' });
  return { root, storage, result };
}

test('[real fs + fake store] CSV: the manifest carries the true SHA-256 and size of every constituent file; no circular checksum', async () => {
  const { storage, result } = await genCsv();
  const entries = readZip(readFileSync(storage.pathOf(result.code)));
  const m = JSON.parse(entries.get('manifest.json').toString('utf8'));
  assert.equal(m.files.length, 16);
  for (const f of m.files) {
    const e = entries.get(f.name); assert.ok(e, f.name);
    assert.equal(f.sha256, sha(e), `${f.name} sha256`); assert.match(f.sha256, HEX); assert.equal(f.bytes, e.length);
  }
  assert.deepEqual(m.otherFiles, [{ name: 'README.txt', bytes: entries.get('README.txt').length, sha256: sha(entries.get('README.txt')) }]);
  // the manifest-level checksum is the digest of the sorted "<sha>  <name>" list, recomputable from the package alone
  const list = [...m.files.map((f) => ({ name: f.name, sha256: f.sha256 })), { name: 'README.txt', sha256: sha(entries.get('README.txt')) }];
  assert.equal(m.integrity.checksum.value, filesDigest(list));
  assert.equal(m.integrity.checksum.status, 'GENERATED'); assert.equal(m.integrity.verification.status, 'NOT_VERIFIED'); assert.equal(m.integrity.verified, false);
  assert.match(m.integrity.checksum.scope, /constituent files/);
  // not circular: neither the ZIP's checksum nor the manifest's own checksum is inside manifest.json
  const zipSha = sha(readFileSync(storage.pathOf(result.code)));
  assert.ok(!JSON.stringify(m).includes(zipSha), 'ZIP checksum is not inside the ZIP');
  assert.ok(!JSON.stringify(m).includes(sha(entries.get('manifest.json'))), 'manifest checksum is not inside itself');
  assert.ok(!entries.has('integrity.json') && entries.size === 18, 'package contents unchanged: manifest + README + 16 CSV files');
});

test('[real fs + fake store] CSV: the final ZIP checksum is stored next to the ZIP and equals the SHA-256 of the real stored file', async () => {
  const { storage, result } = await genCsv();
  const zip = readFileSync(storage.pathOf(result.code));
  assert.equal(result.integrity.checksum.status, 'GENERATED'); assert.equal(result.integrity.checksum.value, sha(zip)); assert.equal(result.integrity.checksum.bytes, zip.length); assert.equal(result.bytes, zip.length);
  assert.ok(existsSync(storage.integrityPathOf(result.code)) && storage.integrityPathOf(result.code).endsWith(`${result.code}.integrity.json`));
  const doc = JSON.parse(readFileSync(storage.integrityPathOf(result.code), 'utf8'));
  assert.deepEqual(Object.keys(doc).sort(), ['archiveCode', 'contractVersion', 'file', 'integrity', 'manifestSha256']);
  assert.equal(doc.archiveCode, result.code); assert.equal(doc.file, `${result.code}.zip`);
  assert.equal(doc.integrity.checksum.value, sha(zip)); assert.equal(doc.manifestSha256, sha(readZip(zip).get('manifest.json')));
  assert.equal(doc.integrity.verification.status, 'NOT_VERIFIED');
  const r = await storage.readIntegrity(result.code); assert.equal(r.present, true); assert.equal(r.integrity.checksum.value, sha(zip)); assert.equal(r.manifestSha256, doc.manifestSha256);
  // listing shows it; the sidecar does not appear as an archive
  const { items: list } = await storage.list(1, 50); assert.deepEqual(list.map((i) => i.code), [result.code]); assert.equal(list[0].integrity.checksum.value, sha(zip)); assert.equal(list[0].readable, true);
});

test('[real fs + fake store] CSV: CSV contents are unchanged by 09CA (same data -> byte-identical CSV files, identical per-file checksums)', async () => {
  const ds = buildDataset(25);
  const a = await genCsv({ ds }); const b = await genCsv({ ds });
  const ea = readZip(readFileSync(a.storage.pathOf(a.result.code))); const eb = readZip(readFileSync(b.storage.pathOf(b.result.code)));
  for (const [name, buf] of ea) if (name.startsWith('csv/')) assert.equal(sha(buf), sha(eb.get(name)), name);
  // README.txt and manifest.json embed the (random) archive code, so only the CSV files are expected to be identical
  assert.deepEqual(a.result.manifest.files.map((f) => f.sha256), b.result.manifest.files.map((f) => f.sha256));
  assert.ok(ea.get('csv/orders.csv').subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), 'UTF-8 BOM still there');
});

test('[real fs + fake store] CSV: no secrets or gateway payloads in the manifest, the sidecar or the checksum record', async () => {
  const ds = buildDataset(10); ds.payments.forEach((p) => { p.rawResponse = { card: '4111111111111111', secret: 'SK_LIVE_xyz' }; });
  const { storage, result } = await genCsv({ ds });
  const zip = readFileSync(storage.pathOf(result.code)); const entries = readZip(zip);
  const side = readFileSync(storage.integrityPathOf(result.code), 'utf8'); const man = entries.get('manifest.json').toString();
  for (const t of [side, man, JSON.stringify(result.integrity)]) for (const bad of ['4111111111111111', 'SK_LIVE', 'postgres://', 'postgresql://', 'password']) assert.ok(!t.includes(bad), `leaks ${bad}`);
  assert.ok(!entries.get('csv/payments.csv').toString().split('\n')[0].includes('rawResponse'), 'gateway payload column is not exported');
  assert.ok(!entries.get('csv/payments.csv').toString().includes('4111111111111111'));
});

test('[real fs + fake store] CSV: a checksum failure aborts generation; NOTHING is published and no temporary file is left', async () => {
  for (const kind of ['MISSING', 'UNREADABLE', 'READ_FAILED']) {
    const root = tmp('i09ca-csvf-'); let n = 0;
    await assert.rejects(() => genCsv({ root, hashFile: async () => { if (n++ === 2) throw new IntegrityError(kind, 'x'); return { sha256: sha('a'), bytes: 0 }; } }), (e) => e instanceof CsvArchiveError && /checksum/i.test(e.message));
    const left = []; const walk = (d) => { for (const x of readdirSync(d)) { const p = join(d, x); statSync(p).isDirectory() ? walk(p) : left.push(p); } }; walk(root);
    assert.deepEqual(left.filter((p) => !p.includes('.lock')), [], `${kind}: nothing stored`);
  }
  // failure only at the final ZIP step (the last hashFile call): still nothing is published
  const root = tmp('i09ca-csvf2-'); const real = (await import('./archive-integrity.ts')).sha256File; let calls = 0;
  await assert.rejects(() => genCsv({ root, hashFile: async (p) => { if (p.endsWith('.zip.part')) throw new IntegrityError('READ_FAILED', 'x'); calls++; return real(p); } }), (e) => e instanceof CsvArchiveError);
  assert.ok(calls >= 16); assert.deepEqual((await new CsvArchiveStorage(root).list(1, 50)).items, []);
});

test('[real fs + fake store] CSV: if only the checksum RECORD cannot be written, the valid archive is kept and reported without a checksum (nothing deleted)', async () => {
  const root = tmp('i09ca-csvs-'); const storage = new CsvArchiveStorage(root);
  storage.writeIntegrity = async () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  const { result } = await genCsv({ root, storage });
  assert.equal(result.integrity.checksum.status, 'NOT_AVAILABLE'); assert.match(result.integrityWarning, /archive is intact/); assert.ok(!/ENOSPC.*\//.test(result.integrityWarning));
  assert.ok(existsSync(storage.pathOf(result.code)) && statSync(storage.pathOf(result.code)).size === result.bytes, 'the archive is still there');
  const { items: [item] } = await storage.list(1, 50); assert.equal(item.readable, true); assert.equal(item.integrity.checksum.status, 'NOT_AVAILABLE'); assert.equal(item.integrity.verification.status, 'NOT_VERIFIED');
});

test('[real fs + fake store] CSV: older archives (no checksum record / unreadable / foreign record) stay discoverable and read NOT_AVAILABLE + NOT_VERIFIED', async () => {
  const { storage, result } = await genCsv();
  const cases = { missing: () => rmSync(storage.integrityPathOf(result.code)), garbage: () => { rmSync(storage.integrityPathOf(result.code), { force: true }); writeFileSync(storage.integrityPathOf(result.code), '{not json'); }, foreign: () => { rmSync(storage.integrityPathOf(result.code), { force: true }); writeFileSync(storage.integrityPathOf(result.code), JSON.stringify({ archiveCode: 'CSVA-20260101-000000-AAAAAA', integrity: { checksum: { status: 'GENERATED', value: sha('x'), bytes: 1, algorithm: 'SHA-256' } } })); } };
  for (const [name, mutate] of Object.entries(cases)) {
    mutate();
    const { items: [item] } = await storage.list(1, 50);
    assert.equal(item.code, result.code, name); assert.equal(item.readable, true, name);
    assert.equal(item.integrity.checksum.status, 'NOT_AVAILABLE', name); assert.equal(item.integrity.verification.status, 'NOT_VERIFIED', name); assert.equal(item.integrity.verified, false);
    assert.equal((await storage.readManifest(result.code)).archiveCode, result.code, 'manifest still readable');
  }
});

test('[real fs + fake store] CSV: no-overwrite — the checksum record and the archive can never be replaced', async () => {
  const { storage, result } = await genCsv();
  const before = readFileSync(storage.integrityPathOf(result.code), 'utf8'); const zipBefore = sha(readFileSync(storage.pathOf(result.code)));
  await assert.rejects(() => storage.writeIntegrity(result.code, { evil: true }), (e) => e.code === 'EEXIST');
  assert.equal(readFileSync(storage.integrityPathOf(result.code), 'utf8'), before);
  const tmpZip = join(storage.root, 'x.zip'); writeFileSync(tmpZip, 'different');
  await assert.rejects(() => storage.commit(result.code, tmpZip), (e) => e.kind === 'EXISTS' || /exist/i.test(e.message));
  assert.equal(sha(readFileSync(storage.pathOf(result.code))), zipBefore);
  assert.equal(statSync(storage.integrityPathOf(result.code)).mode & 0o222, 0, 'checksum record is read-only');
});

test('[source] CSV scope: the manifest never contains a ZIP checksum field; the engine hashes before commit and never deletes a published archive', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const eng = read('../../modules/csv-archive/csv-archive.engine.ts'); const iZip = eng.indexOf('zipHash = await'); const iCommit = eng.indexOf('await storage.commit(code, tmpZip)');
  assert.ok(iZip > 0 && iZip < iCommit, 'ZIP hashed before it is published');
  const after = eng.slice(iCommit, eng.indexOf('return { code, key: stored.key')).replace(/\/\/.*$/gm, '');
  assert.ok(!/unlink|rm\(|remove/.test(after), 'no deletion after publication');
});

// ================================================================================================ DB backup [real fs/process + stub pg_dump]
const PASSWORD = 'S3cr;et$(pw)';
const URL_ = `postgresql://bikubuy_user:${encodeURIComponent(PASSWORD)}@db.internal.example:5432/ecommerce?schema=public&sslmode=disable`;
function stub(dir, body) { const p = join(dir, 'pg_dump'); writeFileSync(p, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 16.4"; exit 0; fi\nOUT=""\nfor a in "$@"; do case "$a" in --file=*) OUT="\${a#--file=}";; esac; done\n${body}\n`); chmodSync(p, 0o755); return p; }
const GOOD = 'head -c 3000000 /dev/zero | tr "\\0" "x" > "$OUT"; printf PGDMP-tail >> "$OUT"; exit 0';
function makeDb(o = {}) {
  const root = o.root ?? tmp('i09ca-db-'); const bin = tmp('i09ca-bin-'); const pg = stub(bin, o.body ?? GOOD); const storage = o.storage ?? new DbBackupStorage(root);
  const engine = new DbBackupEngine({ storage, cfg: { ...configFromEnv({}), pgDumpPath: pg, minFreeBytes: 0 }, now: () => new Date(), sourceUrl: () => URL_, environment: 'test', probeTool: (env) => probePgDump(pg, env), serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 1 }), runDump: (r) => runPgDump(r), baseEnv: { PATH: process.env.PATH }, hashFile: o.hashFile });
  return { engine, storage, root };
}

test('[real fs/process + stub pg_dump] DB: the checksum equals the SHA-256 of the FINAL stored file; record and manifest agree; status is GENERATED + NOT_VERIFIED', async () => {
  const { engine, storage } = makeDb(); const rec = await engine.enqueue('a'); await engine.idle();
  const done = await storage.readJob(rec.id); const file = readFileSync(storage.dumpPathOf(rec.id));
  assert.equal(done.status, 'COMPLETED');
  assert.equal(done.integrity.checksum.status, 'GENERATED'); assert.equal(done.integrity.checksum.value, sha(file)); assert.equal(done.integrity.checksum.bytes, file.length); assert.equal(done.sizeBytes, file.length);
  assert.equal(done.integrity.checksum.algorithm, 'SHA-256'); assert.ok(done.integrity.checksum.generatedAt); assert.equal(done.integrity.checksum.generatedBy, '09CA');
  assert.equal(done.integrity.verification.status, 'NOT_VERIFIED'); assert.equal(done.integrity.verified, false);
  assert.match(done.integrity.note, /does not prove the archive is restorable/);
  const man = JSON.parse(readFileSync(storage.manifestPathOf(rec.id), 'utf8')); assert.deepEqual(man.integrity.checksum, done.integrity.checksum);
  assert.deepEqual(publicView(done).integrity.checksum, done.integrity.checksum);
  assert.equal(statSync(storage.dumpPathOf(rec.id)).mode & 0o222, 0, 'final file read-only');
});

test('[real fs/process + stub pg_dump] DB: a FAILED job is never checksummed — not by the engine, not by a forged update', async () => {
  const { engine, storage, root } = makeDb({ body: 'printf "PART" > "$OUT"; echo "pg_dump: error: FATAL: password authentication failed" >&2; exit 1' });
  const rec = await engine.enqueue('a'); await engine.idle();
  const f = await storage.readJob(rec.id);
  assert.equal(f.status, 'FAILED'); assert.equal(f.integrity.checksum.status, 'NOT_AVAILABLE'); assert.equal(f.integrity.checksum.value, null); assert.equal(f.integrity.verification.status, 'NOT_VERIFIED');
  assert.ok(!existsSync(storage.dumpPathOf(rec.id)));
  // forged: a record that claims a checksum while not COMPLETED is neutralised on write
  const r2 = newJobRecord({ id: 'DBB-20261205-00AA00', now: NOW, database: 'db', environment: 't', requestedBy: 'u' }); await storage.createJob(r2);
  await storage.updateJob(r2.id, { status: 'RUNNING' });
  const bad = await storage.updateJob(r2.id, { status: 'FAILED', integrity: generated({ value: sha('x'), bytes: 1, at: NOW, scope: 's' }) });
  assert.equal(bad.integrity.checksum.status, 'NOT_AVAILABLE'); assert.equal((await storage.readJob(r2.id)).integrity.checksum.value, null);
  // COMPLETED whose checksummed size disagrees with the stored size is refused
  const r3 = newJobRecord({ id: 'DBB-20261205-00AA01', now: NOW, database: 'db', environment: 't', requestedBy: 'u' }); await storage.createJob(r3); await storage.updateJob(r3.id, { status: 'RUNNING' });
  await assert.rejects(() => storage.updateJob(r3.id, { status: 'COMPLETED', complete: true, sizeBytes: 5, integrity: generated({ value: sha('x'), bytes: 6, at: NOW, scope: 's' }) }), (e) => e instanceof StorageError);
  assert.equal(readdirSync(root).filter((n) => /^\d{4}$/.test(n)).length, 0);
});

test('[real fs/process + stub pg_dump] DB: a checksum failure fails the job (CHECKSUM_FAILED), publishes nothing and leaves no temp file; a backup that changes while hashed is refused', async () => {
  for (const hashFile of [async () => { throw new IntegrityError('READ_FAILED', 'x'); }, async () => ({ sha256: sha('x'), bytes: 1 })]) {
    const { engine, storage, root } = makeDb({ hashFile }); const rec = await engine.enqueue('a'); await engine.idle();
    const f = await storage.readJob(rec.id);
    assert.equal(f.status, 'FAILED'); assert.equal(f.failureCode, 'CHECKSUM_FAILED'); assert.equal(f.integrity.checksum.status, 'NOT_AVAILABLE'); assert.equal(f.complete, false);
    const files = []; const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : files.push(p); } }; walk(root);
    assert.deepEqual(files.filter((p) => /database\.dump|manifest\.json|\.partial/.test(p)), []);
    assert.equal(publicView(f).downloadable, false);
  }
});

test('[real fs] DB commit: the final bytes must be the checksummed bytes; a mismatch publishes nothing and keeps the temp file; no overwrite', async () => {
  const root = tmp('i09ca-dbc-'); const s = new DbBackupStorage(root); await s.ensureWritable(); const id = 'DBB-20261205-0A0B0C';
  const t = join(root, '.work', 'one'); writeFileSync(t, 'HELLO-BACKUP');
  await assert.rejects(() => s.commit(id, t, { id }, { bytes: 999, sha256: sha('HELLO-BACKUP') }), (e) => e.kind === 'UNREADABLE');
  assert.equal(existsSync(s.dirOf(id)), false, 'folder removed'); assert.ok(existsSync(t), 'temp file untouched');
  await s.commit(id, t, { id }, { bytes: 12, sha256: sha('HELLO-BACKUP') });
  assert.equal(readFileSync(s.dumpPathOf(id), 'utf8'), 'HELLO-BACKUP');
  const t2 = join(root, '.work', 'two'); writeFileSync(t2, 'OTHER'); await assert.rejects(() => s.commit(id, t2, { id }, { bytes: 5, sha256: sha('OTHER') }), (e) => e.kind === 'EXISTS');
  assert.equal(readFileSync(s.dumpPathOf(id), 'utf8'), 'HELLO-BACKUP');
});

test('[real fs] DB: legacy (pre-09CA) job records stay listed but are not downloadable without a checksum', async () => {
  const root = tmp('i09ca-dbl-'); const s = new DbBackupStorage(root); await s.ensureWritable(); const id = 'DBB-20261201-0000AA';
  const legacy = { ...newJobRecord({ id, now: new Date('2026-12-01T00:00:00Z'), database: 'ecommerce', environment: 'production', requestedBy: 'u' }), status: 'COMPLETED', complete: true, sizeBytes: 4, integrity: { checksum: false, verified: false, note: 'This backup file has been generated but NOT integrity-verified' } };
  writeFileSync(join(root, '.jobs', `${id}.json`), JSON.stringify(legacy));
  mkdirSync(s.dirOf(id), { recursive: true }); writeFileSync(s.dumpPathOf(id), 'DUMP');
  const list = await s.listJobs(1, 10); assert.equal(list.total, 1); assert.equal(list.unreadable, 0);
  const v = publicView(list.items[0]); assert.equal(v.integrity.checksum.status, 'NOT_AVAILABLE'); assert.equal(v.integrity.verification.status, 'NOT_VERIFIED'); assert.equal(v.integrity.verified, false); assert.equal(v.downloadable, false);
  await assert.rejects(() => s.openDownload(id), (e) => e.kind === 'UNREADABLE');
});

test('[real fs] DB recovery: a committed dump is adopted WITH its checksum only when manifest checksum and file size agree; otherwise without one', async () => {
  const root = tmp('i09ca-dbr-'); const s = new DbBackupStorage(root); await s.ensureWritable(); const old = new Date(NOW.getTime() - 3600000);
  const mk = async (id) => { const r = newJobRecord({ id, now: old, database: 'db', environment: 't', requestedBy: 'u' }); r.status = 'RUNNING'; await s.createJob(r); };
  await mk('DBB-20261205-0C0001'); await mk('DBB-20261205-0C0002');
  for (const [id, integ] of [['DBB-20261205-0C0001', generated({ value: sha('GOOD-DUMP'), bytes: 9, at: NOW, scope: 's' })], ['DBB-20261205-0C0002', generated({ value: sha('GOOD-DUMP'), bytes: 7, at: NOW, scope: 's' })]]) {
    const t = join(root, '.work', `tmp-${id}`); writeFileSync(t, 'GOOD-DUMP');
    await s.commit(id, t, { id, status: 'COMPLETED', complete: true, sizeBytes: 9, completedAt: NOW.toISOString(), integrity: integ });
  }
  const r = await s.recoverStale(NOW, 120000); assert.deepEqual(r.completed.sort(), ['DBB-20261205-0C0001', 'DBB-20261205-0C0002']);
  const a = await s.readJob('DBB-20261205-0C0001'); const b = await s.readJob('DBB-20261205-0C0002');
  assert.equal(a.integrity.checksum.status, 'GENERATED'); assert.equal(a.integrity.checksum.value, sha('GOOD-DUMP')); assert.equal(a.integrity.verification.status, 'NOT_VERIFIED');
  assert.equal(b.integrity.checksum.status, 'NOT_AVAILABLE', 'inconsistent manifest checksum is not adopted');
});

test('[real fs/process + stub pg_dump] DB: no credentials anywhere in the checksum metadata; legacy backups module untouched', async () => {
  const { engine, storage, root } = makeDb(); const rec = await engine.enqueue('a'); await engine.idle();
  const meta = JSON.stringify((await storage.readJob(rec.id)).integrity) + readFileSync(storage.manifestPathOf(rec.id), 'utf8');
  for (const bad of [PASSWORD, encodeURIComponent(PASSWORD), 'bikubuy_user', 'db.internal.example', 'postgresql://', root]) assert.ok(!meta.includes(bad), `leaks ${bad}`);
  const src = readFileSync(new URL('../../modules/db-backup/db-backup.engine.ts', import.meta.url), 'utf8');
  assert.ok(!/from '\.\.\/backups\//.test(src));
});
