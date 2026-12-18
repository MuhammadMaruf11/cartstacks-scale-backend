// PHASE 09CB — tests of the CSV archive verification engine. Pure Node: no database, no Nest, no network.
// Run: npm run test:verify-csv
//   [real fs]  real archives produced by the real 09A engine (over the in-memory fake store), real ZIP bytes, real SHA-256, real streams;
//              tampering is done on the actual files on disk
//   [crafted]  hand-built ZIP bytes for cases the 09A writer can never produce (unsafe names, symlink entries, bombs)
//   [runner]   the real VerificationRunner + store around the real engine
//   [source]   assertions about the source text
import test from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { generateArchive, DEFAULT_ENGINE_CONFIG } from './csv-archive.engine.ts';
import { CsvArchiveStorage } from './csv-archive.storage.ts';
import { ZipFileWriter } from './csv-archive.zip.ts';
import { buildDataset, makeFakeStore } from './csv-archive.testkit.ts';
import { csvVerifyConfigFromEnv, verifyCsvArchive } from './csv-archive.verify.ts';
import { inspectZip, DEFAULT_ZIP_LIMITS } from './csv-archive.verify-zip.ts';
import { crc32, createZip, readZip } from '../order-offloading/offload.zip.ts';
import { generated } from '../../common/integrity/archive-integrity.ts';
import { assertConsistentResult, buildResult, fingerprintOf } from '../../common/integrity/archive-verification.ts';
import { VerificationRunner } from '../../common/integrity/verification-runner.ts';
import { VerificationStore, effectiveFor } from '../../common/integrity/verification-store.ts';
import { openRegularFile, stillSameFile } from '../../common/integrity/safe-file.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const tmp = () => mkdtempSync(join(tmpdir(), 'csvverify-'));
const sha = (b) => createHash('sha256').update(b).digest('hex');
const NOW = new Date('2026-12-04T10:00:00.000Z');
const CFG = csvVerifyConfigFromEnv({});
const codes = (out) => out.failures.map((f) => f.code);
const ctxFor = (root, signal = new AbortController().signal) => ({ runId: 'VRF-20261206-AAAAAAAA', targetId: 'x', signal, workDir: root, now: () => new Date(), addSecret() {} });
const verify = (fx, cfg = CFG, signal) => verifyCsvArchive({ storage: fx.storage, cfg }, fx.code, ctxFor(fx.root, signal));

async function fixture(n = 25) {
  const root = tmp();
  const storage = new CsvArchiveStorage(root);
  const r = await generateArchive({ store: makeFakeStore(buildDataset(n)), storage, now: () => NOW, cfg: DEFAULT_ENGINE_CONFIG, source: { environment: 'test', database: 'bikubuy_test' } }, { selection: { mode: 'FILTER', createdFrom: '2026-01-01', createdTo: '2026-01-31' }, actorId: 'admin-1' });
  return { root, storage, code: r.code, zipPath: storage.pathOf(r.code), recPath: storage.integrityPathOf(r.code), result: r };
}
const tree = (dir) => { const out = []; const walk = (d) => { for (const n of readdirSync(d).sort()) { const p = join(d, n); const st = lstatSync(p); out.push(`${p.slice(dir.length)}:${st.isFile() ? `${st.size}:${st.mtimeMs}` : 'd'}`); if (st.isDirectory()) walk(p); } }; walk(dir); return out; };
const entriesOf = (fx) => [...readZip(readFileSync(fx.zipPath))].map(([name, data]) => ({ name, data: Buffer.from(data) }));
function overwrite(path, buf) { try { chmodSync(path, 0o644); } catch { /* ignore */ } writeFileSync(path, buf); }
function writeRecord(fx, { zip = readFileSync(fx.zipPath), manifestSha, code = fx.code } = {}) {
  let ms = manifestSha;
  if (ms === undefined) { try { ms = sha(readZip(zip).get('manifest.json')); } catch { ms = sha(''); } }
  const integrity = generated({ value: sha(zip), bytes: zip.length, at: NOW, scope: 'the final archive file' });
  overwrite(fx.recPath, JSON.stringify({ contractVersion: 1, archiveCode: code, file: `${code}.zip`, manifestSha256: ms, integrity }, null, 2));
}
/** Rebuilds the ZIP after `mutate(list)` and (by default) refreshes the checksum record, so ONLY the content problem remains. */
function rebuild(fx, mutate, { record = true } = {}) {
  const list = entriesOf(fx); const next = mutate(list) ?? list;
  const zip = createZip(next);
  overwrite(fx.zipPath, zip);
  if (record) writeRecord(fx, { zip });
}
const manifestOf = (list) => JSON.parse(list.find((e) => e.name === 'manifest.json').data.toString('utf8'));
const setManifest = (list, m) => { list.find((e) => e.name === 'manifest.json').data = Buffer.from(JSON.stringify(m, null, 2) + '\n'); };

/** A ZIP built byte by byte: entries the 09A writer could never produce. */
function rawZip(entries, { eocdComment = Buffer.alloc(0) } = {}) {
  const locals = []; const centrals = []; let off = 0;
  for (const e of entries) {
    const name = Buffer.isBuffer(e.name) ? e.name : Buffer.from(e.name, 'utf8'); const raw = Buffer.from(e.data ?? 'x'); const method = e.method ?? 0;
    const body = method === 8 ? deflateRawSync(raw) : raw;
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(e.flags ?? 0, 6); lh.writeUInt16LE(method, 8);
    lh.writeUInt32LE(crc32(raw), 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(raw.length, 22); lh.writeUInt16LE(name.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(e.madeBy ?? 20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(e.flags ?? 0, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc32(raw), 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(name.length, 28); ch.writeUInt32LE(e.ext ?? 0, 38); ch.writeUInt32LE(off, 42);
    locals.push(lh, name, body); centrals.push(ch, name); off += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(off, 16); eocd.writeUInt16LE(eocdComment.length, 20);
  return Buffer.concat([...locals, cd, eocd, eocdComment]);
}
const withRawZip = async (entries, opts) => { const fx = await fixture(5); const zip = rawZip(entries, opts); overwrite(fx.zipPath, zip); writeRecord(fx, { zip, manifestSha: sha('x') }); return fx; };

// ================================================================================================ valid
test('[real fs] valid archive and valid manifest: VERIFIED, every check passed, bound to the exact bytes, archive untouched', async () => {
  const fx = await fixture();
  const before = tree(fx.root); const zipBefore = readFileSync(fx.zipPath);
  const out = await verify(fx);
  assert.equal(out.outcome, 'VERIFIED'); assert.deepEqual(out.failures, []);
  assert.ok(out.checks.length >= 9 && out.checks.every((c) => c.status === 'PASSED'), JSON.stringify(out.checks.filter((c) => c.status !== 'PASSED')));
  for (const code of ['ARCHIVE_CHECKSUM', 'ZIP_STRUCTURE', 'ZIP_ENTRIES', 'MANIFEST_CHECKSUM', 'MANIFEST_ENTRIES', 'MANIFEST_DIGEST', 'ARCHIVE_UNCHANGED']) assert.ok(out.checks.some((c) => c.code === code && c.status === 'PASSED'), code);
  assert.equal(out.binding.checksumSha256, sha(zipBefore)); assert.equal(out.binding.fileBytes, zipBefore.length);
  assert.ok(out.details.entryCount >= 10 && out.details.manifestFiles >= 10);
  assert.ok(Buffer.compare(zipBefore, readFileSync(fx.zipPath)) === 0, 'archive bytes unchanged');
  assert.deepEqual(tree(fx.root), before, 'nothing was created, changed or deleted next to the archive');
  const r = buildResult({ kind: 'CSV_ARCHIVE', targetId: fx.code, runId: 'VRF-20261206-AAAAAAAA', startedAt: NOW, finishedAt: NOW, engine: out });
  assert.doesNotThrow(() => assertConsistentResult(r));
});
test('[real fs] verification is repeatable and does not trust any earlier result (same input, same verdict, two runs)', async () => {
  const fx = await fixture(); assert.equal((await verify(fx)).outcome, 'VERIFIED'); assert.equal((await verify(fx)).outcome, 'VERIFIED');
});

// ================================================================================================ archive checksum
test('[real fs] archive checksum mismatch (one flipped byte): VERIFICATION_FAILED with CHECKSUM_MISMATCH, never VERIFIED', async () => {
  const fx = await fixture(); const buf = readFileSync(fx.zipPath); buf[Math.floor(buf.length / 3)] ^= 0xff; overwrite(fx.zipPath, buf);
  const out = await verify(fx);
  assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('CHECKSUM_MISMATCH'));
  assert.ok(out.checks.some((c) => c.code === 'ARCHIVE_SIZE' && c.status === 'PASSED'));
  assert.equal(out.checks.filter((c) => c.status === 'FAILED').length, out.failures.length);
});
test('[real fs] a size change is reported as SIZE_MISMATCH together with the checksum mismatch', async () => {
  const fx = await fixture(); overwrite(fx.zipPath, Buffer.concat([readFileSync(fx.zipPath), Buffer.from('tail')]));
  const out = await verify(fx);
  assert.ok(codes(out).includes('SIZE_MISMATCH') && codes(out).includes('CHECKSUM_MISMATCH')); assert.equal(out.outcome, 'VERIFICATION_FAILED');
});

// ================================================================================================ checksum alone is not enough
test('[real fs] a matching ARCHIVE checksum is not proof: a modified file inside (record refreshed to match) fails the per-file SHA-256', async () => {
  const fx = await fixture();
  rebuild(fx, (list) => { const e = list.find((x) => x.name === 'csv/orders.csv'); e.data = Buffer.concat([e.data.subarray(0, e.data.length - 5), Buffer.from('HACK\n')]); });
  const out = await verify(fx);
  assert.ok(out.checks.some((c) => c.code === 'ARCHIVE_CHECKSUM' && c.status === 'PASSED'), 'the archive checksum itself matches');
  assert.equal(out.outcome, 'VERIFICATION_FAILED');
  assert.ok(codes(out).includes('MANIFEST_ENTRY_CHECKSUM_MISMATCH'), codes(out).join());
  assert.ok(codes(out).includes('MANIFEST_DIGEST_MISMATCH'));
});
test('[real fs] a modified entry with the SAME size and a fixed-up manifest checksum still fails the manifest checksum of the integrity record', async () => {
  const fx = await fixture();
  rebuild(fx, (list) => {
    const m = manifestOf(list); const e = list.find((x) => x.name === 'csv/orders.csv');
    const data = Buffer.from(e.data); data[data.length - 3] ^= 0x01; e.data = data;
    m.files.find((f) => f.name === 'csv/orders.csv').sha256 = sha(data); setManifest(list, m);
  }, { record: false });
  writeRecord(fx, { manifestSha: JSON.parse(readFileSync(fx.recPath, 'utf8')).manifestSha256 });
  const out = await verify(fx);
  assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('MANIFEST_CHECKSUM_MISMATCH'), codes(out).join());
});

// ================================================================================================ missing / extra / renamed
test('[real fs] missing manifest.json', async () => {
  const fx = await fixture(); rebuild(fx, (l) => l.filter((e) => e.name !== 'manifest.json'));
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('MANIFEST_MISSING'));
});
test('[real fs] missing integrity record on an archive that was made with checksums: VERIFICATION_FAILED (INTEGRITY_RECORD_MISSING), not "legacy"', async () => {
  const fx = await fixture(); unlinkSync(fx.recPath);
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('INTEGRITY_RECORD_MISSING')); assert.equal(out.binding, null);
});
test('[real fs] unreadable / foreign / malformed integrity records fail with INTEGRITY_RECORD_INVALID', async () => {
  for (const content of ['{ not json', JSON.stringify({ contractVersion: 1, archiveCode: 'CSVA-20261204-FFFFFF', file: 'x.zip', manifestSha256: sha('x'), integrity: {} }), 'null', JSON.stringify({ archiveCode: 'x' })]) {
    const fx = await fixture(5); overwrite(fx.recPath, content);
    const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('INTEGRITY_RECORD_INVALID'), content);
  }
  const fx = await fixture(5); unlinkSync(fx.recPath); symlinkSync(fx.zipPath, fx.recPath);
  assert.ok(codes(await verify(fx)).includes('INTEGRITY_RECORD_INVALID'), 'a symlinked record is refused');
});
test('[real fs] missing ZIP entry (listed in the manifest)', async () => {
  const fx = await fixture(); rebuild(fx, (l) => l.filter((e) => e.name !== 'csv/payments.csv'));
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('MANIFEST_ENTRY_MISSING'));
  assert.ok(out.failures.find((f) => f.code === 'MANIFEST_ENTRY_MISSING').message.includes('csv/payments.csv'));
});
test('[real fs] extra (unexpected) ZIP entry', async () => {
  const fx = await fixture(); rebuild(fx, (l) => { l.push({ name: 'csv/extra.csv', data: Buffer.from('a,b\n1,2\n') }); });
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('MANIFEST_ENTRY_UNEXPECTED'));
});
test('[real fs] renamed ZIP entry is reported as ENTRY_RENAMED (not just "missing")', async () => {
  const fx = await fixture(); rebuild(fx, (l) => { l.find((e) => e.name === 'csv/orders.csv').name = 'csv/orders-renamed.csv'; });
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('ENTRY_RENAMED'), codes(out).join());
  assert.ok(!codes(out).includes('MANIFEST_ENTRY_MISSING') && !codes(out).includes('MANIFEST_ENTRY_UNEXPECTED'));
});
test('[real fs] modified entry with a wrong size in the manifest, and manifest listing a file with a different type/code', async () => {
  const fx = await fixture(); rebuild(fx, (l) => { const m = manifestOf(l); m.files[0].bytes += 1; setManifest(l, m); });
  assert.ok(codes(await verify(fx)).includes('MANIFEST_ENTRY_SIZE_MISMATCH'));
  const fy = await fixture(5); rebuild(fy, (l) => { const m = manifestOf(l); m.archiveCode = 'CSVA-20990101-ABCDEF'; setManifest(l, m); });
  assert.ok(codes(await verify(fy)).includes('MANIFEST_INVALID'));
  const fz = await fixture(5); rebuild(fz, (l) => { const m = manifestOf(l); delete m.files; setManifest(l, m); });
  assert.ok(codes(await verify(fz)).includes('MANIFEST_INVALID'));
  const fw = await fixture(5); rebuild(fw, (l) => { l.find((e) => e.name === 'manifest.json').data = Buffer.from('{ broken'); });
  assert.ok(codes(await verify(fw)).includes('MANIFEST_INVALID'));
});
test('[real fs] a manifest without per-file checksums in an archive that has a checksum is a failure (MANIFEST_ENTRY_CHECKSUM_MISSING)', async () => {
  const fx = await fixture(); rebuild(fx, (l) => { const m = manifestOf(l); m.files.forEach((f) => { f.sha256 = null; }); setManifest(l, m); });
  assert.ok(codes(await verify(fx)).includes('MANIFEST_ENTRY_CHECKSUM_MISSING'));
});

// ================================================================================================ truncated / malformed ZIP
test('[real fs] truncated ZIP (record untouched): checksum, size and structure all fail', async () => {
  const fx = await fixture(); const buf = readFileSync(fx.zipPath); overwrite(fx.zipPath, buf.subarray(0, buf.length - 60));
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED');
  for (const c of ['SIZE_MISMATCH', 'CHECKSUM_MISMATCH', 'ZIP_INVALID']) assert.ok(codes(out).includes(c), `${c}: ${codes(out)}`);
});
test('[real fs] truncated or garbage ZIP with a REFRESHED checksum record: the structure check alone catches it', async () => {
  for (const make of [(b) => b.subarray(0, b.length - 40), (b) => b.subarray(0, Math.floor(b.length / 2)), () => Buffer.from('this is not a zip file at all, just text'), () => Buffer.alloc(10), () => Buffer.concat([readFileSync(new URL('./csv-archive.verify.ts', import.meta.url)).subarray(0, 4000)])]) {
    const fx = await fixture(8); const zip = make(readFileSync(fx.zipPath)); overwrite(fx.zipPath, zip); writeRecord(fx, { zip, manifestSha: sha('x') });
    const out = await verify(fx);
    assert.ok(out.checks.some((c) => c.code === 'ARCHIVE_CHECKSUM' && c.status === 'PASSED'));
    assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('ZIP_INVALID'), codes(out).join());
  }
});
test('[real fs] data appended after the end record is not silently accepted', async () => {
  const fx = await fixture(8); const zip = Buffer.concat([readFileSync(fx.zipPath), Buffer.from('PK-garbage')]); overwrite(fx.zipPath, zip); writeRecord(fx, { zip });
  assert.ok(codes(await verify(fx)).includes('ZIP_INVALID'));
});
test('[real fs] corrupted entry data (record refreshed): ZIP_ENTRY_CORRUPT names the damaged entry; the other entries are still reported', async () => {
  const fx = await fixture(); const zip = readFileSync(fx.zipPath);
  const at = zip.indexOf(Buffer.from('csv/orders.csv')) + 'csv/orders.csv'.length + 20; zip[at] ^= 0xff;
  overwrite(fx.zipPath, zip); writeRecord(fx, { zip });
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('ZIP_ENTRY_CORRUPT'));
  assert.ok(out.failures.some((f) => f.message.includes('csv/orders.csv')));
});
test('[crafted] a stored entry whose bytes differ from its CRC-32 fails (modified content, same size)', async () => {
  const entries = [{ name: 'manifest.json', data: '{}' }, { name: 'a.csv', data: 'hello world' }];
  const zip = rawZip(entries); const i = zip.indexOf(Buffer.from('hello world')); zip[i] = 0x48;
  const fx = await fixture(3); overwrite(fx.zipPath, zip); writeRecord(fx, { zip, manifestSha: sha('x') });
  assert.ok(codes(await verify(fx)).includes('ZIP_ENTRY_CORRUPT'));
});

// ================================================================================================ unsafe names
test('[crafted] unsafe ZIP names are rejected before anything is read and nothing is ever written outside the archive folder', async () => {
  for (const name of ['../evil.csv', '/etc/evil.csv', 'csv/../../evil.csv', 'a\\b.csv', 'C:evil.csv', 'csv//x.csv', './x.csv', 'dir/', 'bad\u0001name.csv', 'x'.repeat(300)]) {
    const fx = await withRawZip([{ name: 'manifest.json', data: '{}' }, { name, data: 'boom' }]);
    const parentBefore = tree(join(fx.root, '..')).length;
    const out = await verify(fx);
    assert.equal(out.outcome, 'VERIFICATION_FAILED', name); assert.ok(codes(out).includes('ZIP_UNSAFE_ENTRY_NAME'), `${JSON.stringify(name)} -> ${codes(out)}`);
    assert.ok(!out.failures.some((f) => f.message.includes('boom')));
    assert.equal(tree(join(fx.root, '..')).length, parentBefore, 'no file appeared anywhere');
    assert.ok(!existsSync(join(fx.root, '..', 'evil.csv')) && !existsSync('/etc/evil.csv') && !existsSync(join(fx.root, 'evil.csv')));
  }
});
test('[crafted] invalid UTF-8 names, case-insensitive duplicates, encryption, zip64 markers and symlink entries are refused', async () => {
  const cases = [
    ['ZIP_UNSAFE_ENTRY_NAME', [{ name: Buffer.from([0x61, 0xff, 0xfe]), data: 'x' }]],
    ['ZIP_DUPLICATE_ENTRY', [{ name: 'csv/a.csv', data: 'x' }, { name: 'CSV/A.csv', data: 'y' }]],
    ['ZIP_DUPLICATE_ENTRY', [{ name: 'csv/a.csv', data: 'x' }, { name: 'csv/a.csv', data: 'y' }]],
    ['ZIP_UNSUPPORTED', [{ name: 'csv/a.csv', data: 'x', flags: 1 }]],
    ['ZIP_UNSAFE_ENTRY', [{ name: 'csv/link', data: '/etc/passwd', madeBy: 3 << 8 | 20, ext: (0o120777 << 16) >>> 0 }]],
  ];
  for (const [want, entries] of cases) { const fx = await withRawZip(entries); assert.ok(codes(await verify(fx)).includes(want), `${want}: ${codes(await verify(fx))}`); }
  const fx = await withRawZip([{ name: 'a.csv', data: 'x' }]); const z = readFileSync(fx.zipPath); z.writeUInt16LE(0xffff, z.length - 22 + 10); overwrite(fx.zipPath, z); writeRecord(fx, { zip: z });
  assert.ok(codes(await verify(fx)).includes('ZIP_UNSUPPORTED'));
});
test('[crafted] decompression-bomb guards: ratio, per-entry size, total size and entry count are enforced before inflating', async () => {
  const big = Buffer.alloc(8 * 1024 * 1024);
  const bombZip = rawZip([{ name: 'manifest.json', data: '{}' }, { name: 'csv/bomb.csv', data: big, method: 8 }]);
  const fx = await fixture(3); overwrite(fx.zipPath, bombZip); writeRecord(fx, { zip: bombZip, manifestSha: sha('x') });
  const tight = (o) => ({ ...CFG, zip: { ...CFG.zip, ...o } });
  assert.ok(codes(await verify(fx, tight({ maxRatio: 50 }))).includes('ZIP_LIMIT_EXCEEDED'));
  assert.ok(codes(await verify(fx, tight({ maxEntryBytes: 1024 * 1024 }))).includes('ZIP_LIMIT_EXCEEDED'));
  assert.ok(codes(await verify(fx, tight({ maxTotalBytes: 1024 * 1024 }))).includes('ZIP_LIMIT_EXCEEDED'));
  assert.ok(codes(await verify(fx, tight({ maxEntries: 1 }))).includes('ZIP_LIMIT_EXCEEDED'));
  assert.ok(codes(await verify(fx, { ...CFG, maxArchiveBytes: 100 })).includes('FILE_TOO_LARGE'));
});
test('[crafted] an entry that inflates to MORE than it declares is stopped and reported, not buffered', async () => {
  const zip = rawZip([{ name: 'a.csv', data: Buffer.alloc(100000, 7), method: 8 }]);
  const i = zip.indexOf(Buffer.from('PK\x01\x02', 'latin1')); zip.writeUInt32LE(10, i + 24); // declared usize 10
  const fx = await fixture(3); overwrite(fx.zipPath, zip); writeRecord(fx, { zip, manifestSha: sha('x') });
  const out = await verify(fx); assert.ok(codes(out).includes('ZIP_ENTRY_CORRUPT'));
});

// ================================================================================================ locating
test('[real fs] missing archive, invalid code, symlinked archive and directory-in-place-of-archive are all failures, without touching anything', async () => {
  const fx = await fixture(5);
  const bad = await verifyCsvArchive({ storage: fx.storage, cfg: CFG }, '../../etc/passwd', ctxFor(fx.root)); assert.ok(codes(bad).includes('ARCHIVE_NOT_FOUND'));
  const missing = await verifyCsvArchive({ storage: fx.storage, cfg: CFG }, 'CSVA-20261204-FFFFFF', ctxFor(fx.root)); assert.ok(codes(missing).includes('ARCHIVE_NOT_FOUND'));
  const real = fx.zipPath + '.real'; renameSync(fx.zipPath, real); symlinkSync(real, fx.zipPath);
  assert.ok(codes(await verify(fx)).includes('ARCHIVE_NOT_A_FILE'));
  unlinkSync(fx.zipPath); mkdirSync(fx.zipPath);
  assert.ok(codes(await verify(fx)).includes('ARCHIVE_NOT_A_FILE'));
  assert.equal((await verify(fx)).outcome, 'VERIFICATION_FAILED');
});
test('[real fs] an aborted run stops with AbortedError (the runner turns that into timeout / interrupted)', async () => {
  const fx = await fixture(5); const ac = new AbortController(); ac.abort();
  await assert.rejects(() => verify(fx, CFG, ac.signal), (e) => e.name === 'AbortedError');
});
test('[real fs] stillSameFile notices a modification made while a verification was running', async () => {
  const fx = await fixture(5); const f = await openRegularFile(fx.zipPath);
  assert.equal(await stillSameFile(fx.zipPath, f), true);
  overwrite(fx.zipPath, Buffer.concat([readFileSync(fx.zipPath), Buffer.from('x')]));
  assert.equal(await stillSameFile(fx.zipPath, f), false); await f.fh.close();
});

// ================================================================================================ legacy
function legacyFixture(fx) {
  rebuild(fx, (l) => {
    const m = manifestOf(l);
    m.files.forEach((f) => { f.sha256 = null; }); m.otherFiles = m.otherFiles.map((o) => ({ name: o.name, bytes: o.bytes })); m.integrity = { checksums: false, verified: false, note: 'old' }; m.generator = { app: 'bikubuy-backend', phase: '09A' };
    setManifest(l, m);
  }, { record: false });
  unlinkSync(fx.recPath);
}
test('[real fs] legacy archive without a checksum (09A, pre-09CA): structure is checked, result is NOT_AVAILABLE and never VERIFIED', async () => {
  const fx = await fixture(); legacyFixture(fx);
  const out = await verify(fx);
  assert.equal(out.outcome, 'NOT_AVAILABLE'); assert.deepEqual(out.failures, []); assert.equal(out.binding, null);
  assert.ok(out.checks.some((c) => c.code === 'ZIP_STRUCTURE' && c.status === 'PASSED')); assert.ok(out.checks.some((c) => c.status === 'SKIPPED'));
  const r = buildResult({ kind: 'CSV_ARCHIVE', targetId: fx.code, runId: 'VRF-20261206-AAAAAAAA', startedAt: NOW, finishedAt: NOW, engine: { ...out, outcome: 'VERIFIED' } });
  assert.throws(() => assertConsistentResult(r), 'even a forced VERIFIED is refused for a legacy archive');
  assert.ok(existsSync(fx.zipPath), 'still present, listable and downloadable');
  assert.ok((await fx.storage.list(1, 10)).items.some((i) => i.code === fx.code));
  assert.ok((await fx.storage.openDownload(fx.code)).bytes > 0);
});
test('[real fs] a legacy archive that is structurally corrupt fails (positive evidence of damage), it is not just "not available"', async () => {
  const fx = await fixture(); legacyFixture(fx); const z = readFileSync(fx.zipPath); overwrite(fx.zipPath, z.subarray(0, z.length - 30));
  const out = await verify(fx); assert.equal(out.outcome, 'VERIFICATION_FAILED'); assert.ok(codes(out).includes('ZIP_INVALID'));
});

// ================================================================================================ memory and limits
test('[real fs] a large archive is verified with flat memory (128 MiB entry streamed through inflate + CRC + SHA-256, never buffered)', async () => {
  const dir = tmp(); const src = join(dir, 'zeros.bin'); writeFileSync(src, ''); truncateSync(src, 128 * 1024 * 1024);
  const zp = join(dir, 'big.zip'); const w = new ZipFileWriter(zp, NOW); await w.open(); await w.addBuffer('manifest.json', '{}'); await w.addFile('csv/zeros.csv', src); await w.finish();
  const f = await openRegularFile(zp);
  global.gc?.(); const before = process.memoryUsage().rss; let peak = before;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
  const z = await inspectZip(f.fh, f.size, { ...DEFAULT_ZIP_LIMITS, keep: (n) => (n === 'manifest.json' ? 1024 : 0) });
  clearInterval(timer); await f.fh.close();
  assert.equal(z.problems.length, 0); assert.equal(z.entries.find((e) => e.name === 'csv/zeros.csv').uncompressedBytes, 128 * 1024 * 1024);
  assert.equal(z.entries.find((e) => e.name === 'csv/zeros.csv').data, null, 'large entries are hashed, not kept');
  assert.ok(peak - before < 96 * 1024 * 1024, `rss grew by ${((peak - before) / 1048576).toFixed(1)} MiB`);
});

// ================================================================================================ runner integration
test('[runner] full flow over the real engine: VERIFIED -> tampered (stored VERIFIED no longer trusted) -> failed -> restored -> new run VERIFIED; archive never modified by the runs', async () => {
  const fx = await fixture(); const store = new VerificationStore(join(fx.root, '.verification'));
  const events = [];
  const runner = new VerificationRunner({ kind: 'CSV_ARCHIVE', store, now: () => new Date(), cfg: { timeoutMs: 60000, staleAfterMs: 120000, heartbeatMs: 1000, maxConcurrent: 2 }, verify: (code) => (ctx) => verifyCsvArchive({ storage: fx.storage, cfg: CFG }, code, ctx), onEvent: (e) => { events.push(e.type); }, log: { warn() {}, error() {} } });
  const integrityNow = async () => (await fx.storage.readIntegrity(fx.code)).integrity;
  const fp = () => { const st = statSync(fx.zipPath); return fingerprintOf(st); };
  const original = readFileSync(fx.zipPath); const originalRec = readFileSync(fx.recPath);
  const archiveTree = () => tree(join(fx.root, '2026'));

  assert.equal((await effectiveFor(store, fx.code, await integrityNow(), fp())).verification.status, 'NOT_VERIFIED');
  const a = await runner.start(fx.code, 'admin-1'); await runner.idle();
  assert.equal((await store.readRun(a.runId)).outcome, 'VERIFIED');
  let eff = await effectiveFor(store, fx.code, await integrityNow(), fp());
  assert.equal(eff.verification.status, 'VERIFIED'); assert.equal(eff.integrity.verified, true); assert.ok(eff.verification.verifiedAt);
  const stable = archiveTree();

  // modify the archive WITHOUT re-running: the stored VERIFIED must not be trusted any more
  const tampered = Buffer.from(original); tampered[100] ^= 1; overwrite(fx.zipPath, tampered);
  eff = await effectiveFor(store, fx.code, await integrityNow(), fp());
  assert.equal(eff.verification.status, 'NOT_VERIFIED'); assert.equal(eff.verification.changedSinceVerified, true); assert.equal(eff.integrity.verified, false);

  const b = await runner.start(fx.code, 'admin-1'); await runner.idle();
  const rb = await store.readRun(b.runId);
  assert.equal(rb.outcome, 'VERIFICATION_FAILED'); assert.ok(rb.failureCode); assert.ok(rb.result.verifiedAt);
  assert.ok(!JSON.stringify(rb).includes(fx.root), 'no internal path in the stored run');
  eff = await effectiveFor(store, fx.code, await integrityNow(), fp());
  assert.equal(eff.verification.status, 'VERIFICATION_FAILED');

  // restoring the original bytes does NOT clear the failure by itself ...
  overwrite(fx.zipPath, original);
  eff = await effectiveFor(store, fx.code, await integrityNow(), fp());
  assert.equal(eff.verification.status, 'VERIFICATION_FAILED');
  // ... only a new, complete, successful run does
  const c = await runner.start(fx.code, 'admin-1'); await runner.idle();
  assert.equal((await store.readRun(c.runId)).outcome, 'VERIFIED');
  eff = await effectiveFor(store, fx.code, await integrityNow(), fp());
  assert.equal(eff.verification.status, 'VERIFIED');
  assert.deepEqual(events, ['started', 'completed', 'started', 'failed', 'started', 'completed']);
  assert.deepEqual(readFileSync(fx.recPath), originalRec, 'the 09CA integrity record was never rewritten');
  assert.deepEqual(archiveTree().map((x) => x.split(':').slice(0, 2).join(':')), stable.map((x) => x.split(':').slice(0, 2).join(':')));
  assert.deepEqual(readdirSync(join(store.root, 'work')), [], 'temporary folders are gone');
  assert.deepEqual(readdirSync(join(store.root, 'locks')), []);
});
test('[runner] two simultaneous requests for the same archive: one runs, the other is refused with the running run id', async () => {
  const fx = await fixture(); const store = new VerificationStore(join(fx.root, '.verification'));
  const runner = new VerificationRunner({ kind: 'CSV_ARCHIVE', store, now: () => new Date(), cfg: { timeoutMs: 60000, staleAfterMs: 120000, heartbeatMs: 1000, maxConcurrent: 4 }, verify: (code) => (ctx) => verifyCsvArchive({ storage: fx.storage, cfg: CFG }, code, ctx), log: { warn() {}, error() {} } });
  const rs = await Promise.allSettled([runner.start(fx.code, 'a'), runner.start(fx.code, 'b'), runner.start(fx.code, 'c')]);
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(rs.filter((r) => r.status === 'rejected').every((r) => r.reason.kind === 'ALREADY_RUNNING' && r.reason.existingRunId));
  await runner.idle();
});
test('[runner] a run of a legacy archive completes as NOT_AVAILABLE and the archive stays NOT_AVAILABLE (never VERIFIED)', async () => {
  const fx = await fixture(); legacyFixture(fx); const store = new VerificationStore(join(fx.root, '.verification'));
  const runner = new VerificationRunner({ kind: 'CSV_ARCHIVE', store, now: () => new Date(), cfg: { timeoutMs: 60000, staleAfterMs: 120000, heartbeatMs: 1000, maxConcurrent: 2 }, verify: (code) => (ctx) => verifyCsvArchive({ storage: fx.storage, cfg: CFG }, code, ctx), log: { warn() {}, error() {} } });
  const run = await runner.start(fx.code, 'a'); await runner.idle();
  assert.equal((await store.readRun(run.runId)).outcome, 'NOT_AVAILABLE');
  const st = statSync(fx.zipPath);
  const eff = await effectiveFor(store, fx.code, (await fx.storage.readIntegrity(fx.code)).integrity, fingerprintOf(st));
  assert.equal(eff.verification.status, 'NOT_AVAILABLE'); assert.equal(eff.integrity.verified, false);
});

// ================================================================================================ source
test('[source] the CSV verification code is read-only: no write, delete, rename, extract or exec call on archive paths', () => {
  for (const f of ['./csv-archive.verify.ts', './csv-archive.verify-zip.ts', '../../common/integrity/safe-file.ts']) {
    const src = strip(read(f));
    assert.ok(!/(?<![.\w])(writeFile|writeFileSync|appendFile|unlink|rmSync|rm|rename|renameSync|copyFile|truncate|chmod|mkdir|createWriteStream|execFile|spawn|exec)\(/.test(src), `${f} must not write, delete or execute anything`);
    assert.ok(!/O_WRONLY|O_RDWR|'w'|'r\+'|'a'/.test(src), `${f} must open files read-only`);
  }
  assert.match(strip(read('../../common/integrity/safe-file.ts')), /O_NOFOLLOW/);
});


// ================================================================================================ PHASE 09CD hardening (regression)
const mkRunner09cd = (fx, over = {}) => {
  const store = new VerificationStore(join(fx.root, '.verification')); const events = [];
  const runner = new VerificationRunner({ kind: 'CSV_ARCHIVE', store, now: () => new Date(), cfg: { timeoutMs: 60000, staleAfterMs: 120000, heartbeatMs: 1000, maxConcurrent: 2, ...over }, verify: (code) => (ctx) => verifyCsvArchive({ storage: fx.storage, cfg: CFG }, code, ctx), onEvent: (e) => { events.push(e); }, log: { warn() {}, error() {} } });
  return { store, runner, events };
};
const effNow = async (fx, store) => effectiveFor(store, fx.code, (await fx.storage.readIntegrity(fx.code)).integrity, fingerprintOf(statSync(fx.zipPath)));

test('[09CD] DEFECT FIXED: a same-size edit with the modification time put back no longer keeps a stored VERIFIED (ctime is bound)', async () => {
  const fx = await fixture(); const { store, runner } = mkRunner09cd(fx);
  const run = await runner.start(fx.code, 'a'); await runner.idle();
  const res = (await store.readRun(run.runId)).result;
  assert.equal(res.outcome, 'VERIFIED'); assert.ok(Number.isFinite(res.binding.fileCtimeMs), 'the run bound the change time');
  assert.equal((await effNow(fx, store)).verification.status, 'VERIFIED');
  const st0 = statSync(fx.zipPath); const buf = readFileSync(fx.zipPath); buf[buf.length >> 1] ^= 0x55; // same size
  await new Promise((r) => setTimeout(r, 20)); overwrite(fx.zipPath, buf); utimesSync(fx.zipPath, st0.atimeMs / 1000, (Math.trunc(st0.mtimeMs) + 0.5) / 1000); // mtime put back (same millisecond)
  const st1 = statSync(fx.zipPath);
  assert.equal(st1.size, st0.size); assert.equal(Math.trunc(st1.mtimeMs), Math.trunc(st0.mtimeMs), 'precondition: size and mtime identical to the verified file');
  const eff = await effNow(fx, store);
  assert.equal(eff.verification.status, 'NOT_VERIFIED'); assert.equal(eff.verification.changedSinceVerified, true); assert.equal(eff.integrity.verified, false);
  const again = await runner.start(fx.code, 'a'); await runner.idle();
  assert.equal((await store.readRun(again.runId)).outcome, 'VERIFICATION_FAILED', 'a new run catches the corruption');
});
test('[09CD] a caller that cannot present the current change time never gets VERIFIED for a ctime-bound result; a 09CB binding (no ctime) keeps the old rule', async () => {
  const fx = await fixture(); const { store, runner } = mkRunner09cd(fx);
  await runner.start(fx.code, 'a'); await runner.idle();
  const integ = (await fx.storage.readIntegrity(fx.code)).integrity; const st = statSync(fx.zipPath);
  assert.equal((await effectiveFor(store, fx.code, integ, { bytes: st.size, mtimeMs: Math.trunc(st.mtimeMs) })).verification.status, 'NOT_VERIFIED');
  assert.equal((await effectiveFor(store, fx.code, integ, { bytes: st.size, mtimeMs: Math.trunc(st.mtimeMs), ctimeMs: null })).verification.status, 'NOT_VERIFIED');
  assert.equal((await effectiveFor(store, fx.code, integ, fingerprintOf(st))).verification.status, 'VERIFIED');
  // 09CB-era result (binding without ctime): still honoured while size+mtime match
  const doc = JSON.parse(readFileSync(join(store.root, 'latest', `${fx.code}.json`), 'utf8')); delete doc.latest.binding.fileCtimeMs;
  overwrite(join(store.root, 'latest', `${fx.code}.json`), JSON.stringify(doc));
  assert.equal((await effectiveFor(store, fx.code, integ, { bytes: st.size, mtimeMs: Math.trunc(st.mtimeMs) })).verification.status, 'VERIFIED');
});
test('[09CD] stillSameFile notices a content rewrite that restores size and mtime', async () => {
  const fx = await fixture(3); const f = await openRegularFile(fx.zipPath); await f.fh.close();
  assert.equal(await stillSameFile(fx.zipPath, f), true);
  const st0 = statSync(fx.zipPath); const buf = readFileSync(fx.zipPath); buf[10] ^= 1;
  await new Promise((r) => setTimeout(r, 20)); overwrite(fx.zipPath, buf); utimesSync(fx.zipPath, st0.atimeMs / 1000, st0.mtimeMs / 1000);
  assert.equal(await stillSameFile(fx.zipPath, f), false);
});
test('[09CD] tamper matrix: no corrupted or inconsistent archive reaches VERIFIED, and no result leaks the storage path', async () => {
  const cases = {
    'archive byte flipped': async (fx) => { const b = readFileSync(fx.zipPath); b[200] ^= 1; overwrite(fx.zipPath, b); },
    'archive truncated, record refreshed': async (fx) => { const z = readFileSync(fx.zipPath).subarray(0, 300); overwrite(fx.zipPath, z); writeRecord(fx, { zip: z }); },
    'archive truncated, record NOT refreshed': async (fx) => { overwrite(fx.zipPath, readFileSync(fx.zipPath).subarray(0, 500)); },
    'integrity record deleted': async (fx) => { unlinkSync(fx.recPath); },
    'integrity record malformed JSON': async (fx) => { overwrite(fx.recPath, '{not json'); },
    'integrity record belongs to another archive': async (fx) => { writeRecord(fx, { code: 'CSVA-20260101-ABCDEF' }); },
    'integrity record checksum altered (archive intact)': async (fx) => { const d = JSON.parse(readFileSync(fx.recPath, 'utf8')); d.integrity.checksum.value = 'f'.repeat(64); overwrite(fx.recPath, JSON.stringify(d)); },
    'integrity record size altered (archive intact)': async (fx) => { const d = JSON.parse(readFileSync(fx.recPath, 'utf8')); d.integrity.checksum.bytes += 1; overwrite(fx.recPath, JSON.stringify(d)); },
    'manifest altered; archive checksum refreshed but the manifest checksum is stale': async (fx) => { const orig = sha(entriesOf(fx).find((e) => e.name === 'manifest.json').data); rebuild(fx, (l) => { const m = manifestOf(l); m.totals = { ...m.totals, orders: (m.totals?.orders ?? 0) + 1 }; setManifest(l, m); }, { record: false }); writeRecord(fx, { manifestSha: orig }); },
    'entry removed (record refreshed)': async (fx) => rebuild(fx, (l) => l.filter((e) => e.name !== l.find((x) => x.name !== 'manifest.json').name)),
    'unexpected entry added (record refreshed)': async (fx) => rebuild(fx, (l) => [...l, { name: 'csv/extra.csv', data: Buffer.from('a,b\n') }]),
    'entry content changed, manifest unchanged (record refreshed)': async (fx) => rebuild(fx, (l) => { const e = l.find((x) => x.name !== 'manifest.json'); e.data = Buffer.concat([e.data, Buffer.from('x')]); }),
    'archive replaced by a symlink to an identical copy': async (fx) => { const copy = fx.zipPath + '.copy'; writeFileSync(copy, readFileSync(fx.zipPath)); unlinkSync(fx.zipPath); symlinkSync(copy, fx.zipPath); },
    'archive replaced by a directory': async (fx) => { unlinkSync(fx.zipPath); mkdirSync(fx.zipPath); },
    'duplicate entry names': async (fx) => { const z = rawZip([{ name: 'manifest.json', data: '{}' }, { name: 'manifest.json', data: '{}' }]); overwrite(fx.zipPath, z); writeRecord(fx, { zip: z, manifestSha: sha('{}') }); },
    'path traversal entry name': async (fx) => { const z = rawZip([{ name: '../../etc/passwd', data: 'x' }, { name: 'manifest.json', data: '{}' }]); overwrite(fx.zipPath, z); writeRecord(fx, { zip: z, manifestSha: sha('{}') }); },
    'absolute entry name': async (fx) => { const z = rawZip([{ name: '/etc/passwd', data: 'x' }, { name: 'manifest.json', data: '{}' }]); overwrite(fx.zipPath, z); writeRecord(fx, { zip: z, manifestSha: sha('{}') }); },
  };
  for (const [name, tamper] of Object.entries(cases)) {
    const fx = await fixture(8); await tamper(fx);
    let out; try { out = await verify(fx); } catch (e) { assert.fail(`${name}: the engine must report, not throw (${e?.message})`); }
    assert.notEqual(out.outcome, 'VERIFIED', name);
    assert.ok(out.failures.length > 0 || out.outcome === 'NOT_AVAILABLE', `${name}: a problem is reported`);
    assert.ok(!out.checks.every((c) => c.status === 'PASSED') || out.outcome !== 'VERIFIED', name);
    const text = JSON.stringify(out); assert.ok(!text.includes(fx.root) && !text.includes(tmpdir()), `${name}: no filesystem path in the result`);
    assert.ok(!/\n\s+at /.test(text), `${name}: no stack trace`);
  }
});
test('[09CD] CRC failure inside an entry (record refreshed) is reported as a corrupt entry, never VERIFIED', async () => {
  const fx = await fixture(8); const z = Buffer.from(readFileSync(fx.zipPath));
  const i = z.indexOf(Buffer.from('PK\x03\x04')); const nameLen = z.readUInt16LE(i + 26), extra = z.readUInt16LE(i + 28), comp = z.readUInt32LE(i + 18); const dataAt = i + 30 + nameLen + extra;
  z[dataAt + Math.max(0, Math.floor(comp / 2))] ^= 0xff; overwrite(fx.zipPath, z); writeRecord(fx, { zip: z });
  const out = await verify(fx); assert.notEqual(out.outcome, 'VERIFIED'); assert.equal(out.outcome, 'VERIFICATION_FAILED');
});
test('[09CD] stale RUNNING run (crashed process): reported INTERRUPTED, lock and work folder cleared, earlier verdict untouched, retry works, and it is never shown as a success', async () => {
  const fx = await fixture(); const a = mkRunner09cd(fx);
  await a.runner.start(fx.code, 'a'); await a.runner.idle();
  const before = readFileSync(join(a.store.root, 'latest', `${fx.code}.json`), 'utf8');
  // a run that was RUNNING when its process died: record + lock + work folder, heartbeat long ago
  const { newRunRecord, newRunId } = await import('../../common/integrity/verification-store.ts');
  const old = new Date(Date.now() - 3600_000); const runId = newRunId(old);
  await a.store.createRun(newRunRecord({ runId, kind: 'CSV_ARCHIVE', targetId: fx.code, requestedBy: 'a', now: old }));
  await a.store.updateRun(runId, { status: 'RUNNING', startedAt: old.toISOString(), heartbeatAt: old.toISOString() });
  mkdirSync(join(a.store.root, 'locks'), { recursive: true }); const lockPath = join(a.store.root, 'locks', `${fx.code}.lock`); writeFileSync(lockPath, JSON.stringify({ runId })); utimesSync(lockPath, old, old);
  await a.store.makeWorkDir(runId);
  const b = mkRunner09cd(fx); // "restarted backend"
  const recovered = await b.runner.recover();
  assert.deepEqual(recovered.map((r) => r.runId), [runId]);
  const rec = await b.store.readRun(runId);
  assert.equal(rec.status, 'INTERRUPTED'); assert.equal(rec.outcome, null); assert.equal(rec.result, null); assert.match(rec.interruptedReason, /No verdict was recorded/);
  assert.equal(existsSync(lockPath), false); assert.deepEqual(readdirSync(join(b.store.root, 'work')), []);
  assert.equal(readFileSync(join(b.store.root, 'latest', `${fx.code}.json`), 'utf8'), before, 'the earlier verdict is not changed by an interrupted run');
  assert.ok(b.events.some((e) => e.type === 'interrupted'), 'audit event for the interruption');
  await assert.rejects(() => b.store.updateRun(runId, { status: 'COMPLETED' }), /final/, 'an interrupted run can never be revived into a success');
  const retry = await b.runner.start(fx.code, 'a'); await b.runner.idle();
  assert.equal((await b.store.readRun(retry.runId)).outcome, 'VERIFIED');
});
test('[09CD] a RUNNING run with a fresh heartbeat is not recovered; its lock refuses a second admin with the run id (no duplicate run)', async () => {
  const fx = await fixture(); const { runner, store } = mkRunner09cd(fx, {});
  const first = await runner.start(fx.code, 'admin-1');
  await assert.rejects(() => runner.start(fx.code, 'admin-2'), (e) => e.kind === 'ALREADY_RUNNING' && e.existingRunId === first.runId);
  assert.deepEqual(await runner.recover(), []); await runner.idle();
  assert.equal((await store.readRun(first.runId)).status, 'COMPLETED');
  const next = await runner.start(fx.code, 'admin-2'); await runner.idle(); assert.equal((await store.readRun(next.runId)).status, 'COMPLETED');
});
test('[09CD] a failed verdict is not washed out by a later NOT_AVAILABLE or by restoring the bytes; only a full new passing run clears it', async () => {
  const fx = await fixture(); const { runner, store } = mkRunner09cd(fx); const orig = readFileSync(fx.zipPath);
  const bad = Buffer.from(orig); bad[300] ^= 1; overwrite(fx.zipPath, bad);
  await runner.start(fx.code, 'a'); await runner.idle(); assert.equal((await effNow(fx, store)).verification.status, 'VERIFICATION_FAILED');
  overwrite(fx.zipPath, orig); assert.equal((await effNow(fx, store)).verification.status, 'VERIFICATION_FAILED');
  unlinkSync(fx.recPath); await runner.start(fx.code, 'a'); await runner.idle(); // record gone: NOT_AVAILABLE-type run
  assert.equal((await effNow(fx, store)).verification.status, 'VERIFICATION_FAILED', 'record removal cannot launder a failure');
});
test('[09CD] source: engines stay read-only and path-safe (O_NOFOLLOW, no write/delete of archive files, no path in thrown messages)', () => {
  for (const f of ['csv-archive.verify.ts', 'csv-archive.verify-zip.ts']) { const src = strip(read(f)); assert.ok(!/\b(unlink|rmSync|rm\(|writeFile|rename|truncate|chmod|appendFile|copyFile)\b/.test(src), `${f} never writes or deletes`); }
  const sf = strip(readFileSync(new URL('../../common/integrity/safe-file.ts', import.meta.url), 'utf8')); assert.match(sf, /O_NOFOLLOW/); assert.match(sf, /O_RDONLY/);
  assert.ok(!/O_WRONLY|O_RDWR|O_CREAT|O_TRUNC/.test(sf));
});
