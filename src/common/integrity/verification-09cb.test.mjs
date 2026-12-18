// PHASE 09CB — tests of the SHARED verification core: result contract, status derivation, redaction, file-based store and background runner.
// Pure Node: no Nest, no Prisma, no database, no network. Run: npm run test:verification-core
//   [pure]     pure functions
//   [real fs]  real temp directories, real files, real locks/renames
//   [runner]   the real VerificationRunner over the real store with a FAKE verify function (no archive involved)
//   [source]   assertions about the source text (wiring that cannot be exercised without Nest)
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generated, notAvailable } from './archive-integrity.ts';
import {
  CheckCollector, assertConsistentResult, buildResult, deriveVerification, failureResult, overlayVerification, parseStoredResult, redactSensitive,
} from './archive-verification.ts';
import { VerificationStore, VerificationStoreError, effectiveFor, newRunId, isValidRunId, newRunRecord } from './verification-store.ts';
import { RunnerError, VerificationRunner } from './verification-runner.ts';
import { sha256Handle, openRegularFile, readRange } from './safe-file.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const tmp = (p = 'v09cb-') => mkdtempSync(join(tmpdir(), p));
const NOW = new Date('2026-12-06T10:00:00.000Z');
const SHA = 'a'.repeat(64);
const goodIntegrity = (bytes = 100) => generated({ value: SHA, bytes, at: NOW, scope: 'test' });

function okEngine(bytes = 100, over = {}) {
  const c = new CheckCollector();
  c.pass('A', 'a'); c.pass('B', 'b');
  return { outcome: 'VERIFIED', failures: c.failures, checks: c.checks, details: { n: 1 }, binding: { checksumSha256: SHA, checksumBytes: bytes, fileBytes: bytes, fileMtimeMs: 5 }, limitations: ['x'], ...over };
}
function failEngine(code = 'CHECKSUM_MISMATCH') {
  const c = new CheckCollector(); c.fail(code, 'it failed');
  return { outcome: 'VERIFICATION_FAILED', failures: c.failures, checks: c.checks, details: {}, binding: null, limitations: [] };
}
const result = (engine, id = 'CSVA-20261206-AAAAAA', runId = 'VRF-20261206-AAAAAAAA') => buildResult({ kind: 'CSV_ARCHIVE', targetId: id, runId, startedAt: NOW, finishedAt: new Date(NOW.getTime() + 5), engine });

// ================================================================================================ [pure] redaction
test('[pure] redaction: URLs, passwords, known secrets/paths and absolute paths never survive', () => {
  const msg = 'failed: postgresql://bikubuy:S3cret@db.internal:5432/ecommerce password=hunter2 at /var/backups/bikubuy/db-backup/2026/12/DBB-1/database.dump and C:\\data\\x.dump tok=abc123XYZ';
  const out = redactSensitive(msg, ['abc123XYZ', '/var/backups/bikubuy']);
  for (const leak of ['S3cret', 'db.internal', 'hunter2', '/var/backups', 'database.dump', 'C:\\data', 'abc123XYZ', 'ecommerce']) assert.ok(!out.includes(leak), `leaked ${leak}: ${out}`);
  assert.match(out, /\[redacted-url\]/);
});
test('[pure] redaction: archive-internal names (csv/orders.csv) and dates are not mistaken for paths; control characters and length are bounded', () => {
  assert.equal(redactSensitive('entry csv/orders.csv on 2026/12/06 is 3/4 done'), 'entry csv/orders.csv on 2026/12/06 is 3/4 done');
  assert.ok(!/[\u0000-\u001f]/.test(redactSensitive('a\u0000b\u0007c')));
  assert.ok(redactSensitive('x'.repeat(5000)).length <= 601);
});

// ================================================================================================ [pure] contract
test('[pure] a VERIFIED result needs every check PASSED, a binding and no failures (otherwise refused)', () => {
  assert.doesNotThrow(() => assertConsistentResult(result(okEngine())));
  const skipped = okEngine(); skipped.checks.push({ code: 'S', status: 'SKIPPED', message: 'skipped' });
  assert.throws(() => assertConsistentResult(result(skipped)), /every check/);
  assert.throws(() => assertConsistentResult(result(okEngine(100, { binding: null }))), /checksum and size/);
  assert.throws(() => assertConsistentResult(result(okEngine(100, { checks: [] }))), /needs checks/);
  assert.throws(() => assertConsistentResult(result(okEngine(100, { binding: { checksumSha256: SHA, checksumBytes: 99, fileBytes: 100, fileMtimeMs: 1 } }))), /checksum and size/);
});
test('[pure] buildResult: any failure forces VERIFICATION_FAILED even if the engine said VERIFIED', () => {
  const e = okEngine(); e.failures.push({ code: 'CHECKSUM_MISMATCH', message: 'm' });
  const r = result(e);
  assert.equal(r.outcome, 'VERIFICATION_FAILED');
  assert.equal(r.failureCode, 'CHECKSUM_MISMATCH');
  assert.doesNotThrow(() => assertConsistentResult(r));
});
test('[pure] parseStoredResult rejects malformed or tampered stored results', () => {
  const r = result(okEngine());
  assert.ok(parseStoredResult(JSON.parse(JSON.stringify(r))));
  assert.equal(parseStoredResult({ ...r, outcome: 'GREAT' }), null);
  assert.equal(parseStoredResult({ ...r, binding: { ...r.binding, checksumSha256: 'zz' } }), null);
  assert.equal(parseStoredResult({ ...r, checks: [{ code: 1 }] }), null);
  assert.equal(parseStoredResult(null), null);
  assert.equal(parseStoredResult('VERIFIED'), null);
});

// ================================================================================================ [pure] effective status
const file = { bytes: 100, mtimeMs: 5 };
test('[pure] effective status: VERIFIED only when the checksum, size and mtime still match what the run examined', () => {
  const r = result(okEngine());
  assert.equal(deriveVerification(goodIntegrity(), r, file).status, 'VERIFIED');
  const changedSize = deriveVerification(goodIntegrity(), r, { bytes: 101, mtimeMs: 5 });
  assert.equal(changedSize.status, 'NOT_VERIFIED'); assert.equal(changedSize.changedSinceVerified, true);
  assert.equal(deriveVerification(goodIntegrity(), r, { bytes: 100, mtimeMs: 6 }).status, 'NOT_VERIFIED');
  assert.equal(deriveVerification(generated({ value: 'b'.repeat(64), bytes: 100, at: NOW, scope: 's' }), r, file).status, 'NOT_VERIFIED');
  assert.equal(deriveVerification(goodIntegrity(), r, null).status, 'NOT_VERIFIED');
});
test('[pure] effective status: never trusts a stored VERIFIED that is internally inconsistent', () => {
  const r = result(okEngine());
  r.checks[0].status = 'SKIPPED';
  assert.equal(deriveVerification(goodIntegrity(), r, file).status, 'NOT_VERIFIED');
});
test('[pure] effective status: a stored failure stays visible (file unchanged, changed, or checksum record gone)', () => {
  const r = result(failEngine());
  for (const [integ, f] of [[goodIntegrity(), file], [goodIntegrity(), { bytes: 1, mtimeMs: 1 }], [notAvailable('gone'), null]]) {
    const e = deriveVerification(integ, r, f);
    assert.equal(e.status, 'VERIFICATION_FAILED'); assert.equal(e.failureCode, 'CHECKSUM_MISMATCH'); assert.ok(e.verifiedAt);
  }
});
test('[pure] effective status: no checksum -> NOT_AVAILABLE (never VERIFIED); never verified -> NOT_VERIFIED', () => {
  assert.equal(deriveVerification(notAvailable('legacy'), null, file).status, 'NOT_AVAILABLE');
  assert.equal(deriveVerification(goodIntegrity(), null, file).status, 'NOT_VERIFIED');
  assert.equal(deriveVerification(goodIntegrity(), null, file, { resultUnreadable: true }).status, 'NOT_VERIFIED');
});
test('[pure] overlay keeps the 09CA fields and sets the legacy `verified` flag only for VERIFIED', () => {
  const i = goodIntegrity();
  const v = overlayVerification(i, deriveVerification(i, result(okEngine()), file));
  assert.equal(v.verified, true); assert.equal(v.verification.status, 'VERIFIED'); assert.equal(v.checksum.value, SHA); assert.equal(v.checksums, true);
  const n = overlayVerification(i, deriveVerification(i, null, file));
  assert.equal(n.verified, false); assert.equal(n.verification.status, 'NOT_VERIFIED');
  const f = overlayVerification(i, deriveVerification(i, result(failEngine()), file));
  assert.equal(f.verified, false); assert.equal(f.verification.status, 'VERIFICATION_FAILED');
  const na = overlayVerification(notAvailable('x'), deriveVerification(notAvailable('x'), null, file));
  assert.equal(na.verification.status, 'NOT_AVAILABLE'); assert.equal(na.verified, false); assert.equal(na.checksum.status, 'NOT_AVAILABLE');
});

// ================================================================================================ [real fs] safe file
test('[real fs] sha256Handle streams a large sparse file with flat memory and openRegularFile refuses symlinks', async () => {
  const dir = tmp(); const p = join(dir, 'big.bin');
  const { truncateSync, symlinkSync } = await import('node:fs');
  writeFileSync(p, ''); truncateSync(p, 192 * 1024 * 1024);
  const f = await openRegularFile(p);
  global.gc?.(); const before = process.memoryUsage().rss; let peak = before;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
  const h = await sha256Handle(f.fh);
  clearInterval(timer); await f.fh.close();
  assert.equal(h.bytes, 192 * 1024 * 1024);
  assert.ok(peak - before < 96 * 1024 * 1024, `rss grew by ${(peak - before) / 1048576} MiB`);
  const ln = join(dir, 'link.bin'); symlinkSync(p, ln);
  await assert.rejects(() => openRegularFile(ln), (e) => e.kind === 'NOT_A_FILE');
  await assert.rejects(() => openRegularFile(join(dir, 'nope')), (e) => e.kind === 'MISSING');
});
test('[real fs] readRange on a truncated range fails (never returns a short, silent read) and aborts promptly', async () => {
  const dir = tmp(); const p = join(dir, 'a.bin'); writeFileSync(p, Buffer.alloc(1000, 1));
  const f = await openRegularFile(p);
  await assert.rejects(async () => { for await (const _ of readRange(f.fh, 0, 5000)) { /* drain */ } }, (e) => e.kind === 'READ_FAILED');
  const ac = new AbortController(); ac.abort();
  await assert.rejects(async () => { for await (const _ of readRange(f.fh, 0, 1000, { signal: ac.signal })) { /* drain */ } }, (e) => e.name === 'AbortedError');
  await f.fh.close();
});

// ================================================================================================ [real fs] store
const mkStore = async () => { const s = new VerificationStore(join(tmp(), '.verification')); await s.ensure(); return s; };
test('[real fs] per-archive lock is exclusive, reports the holder, and an abandoned (stale) lock is taken over', async () => {
  const s = await mkStore();
  const a = await s.acquireLock('CSVA-20261206-AAAAAA', 'VRF-20261206-11111111', 120000, NOW);
  await assert.rejects(() => s.acquireLock('CSVA-20261206-AAAAAA', 'VRF-20261206-22222222', 120000, new Date()), (e) => e instanceof VerificationStoreError && e.kind === 'LOCKED' && e.existingRunId === 'VRF-20261206-11111111');
  const other = await s.acquireLock('CSVA-20261206-BBBBBB', 'VRF-20261206-33333333', 120000);
  await other.release();
  // age the lock beyond the lease
  const lock = join(s.root, 'locks', 'CSVA-20261206-AAAAAA.lock'); const old = new Date(Date.now() - 10 * 60 * 1000); utimesSync(lock, old, old);
  const b = await s.acquireLock('CSVA-20261206-AAAAAA', 'VRF-20261206-44444444', 120000);
  await b.release(); await a.release();
  assert.deepEqual(readdirSync(join(s.root, 'locks')), []);
});
test('[real fs] concurrent acquire: exactly one of many simultaneous attempts wins', async () => {
  const s = await mkStore();
  const rs = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => s.acquireLock('DBB-20261206-ABCDEF', `VRF-20261206-0000000${i.toString(16).toUpperCase().padStart(1, '0')}`.slice(0, 21), 120000)));
  assert.equal(rs.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(rs.filter((r) => r.status === 'rejected' && r.reason.kind === 'LOCKED').length, 11);
});
test('[real fs] run records are final once COMPLETED / INTERRUPTED; invalid ids never become paths', async () => {
  const s = await mkStore();
  const id = newRunId(NOW);
  assert.ok(isValidRunId(id));
  await s.createRun(newRunRecord({ runId: id, kind: 'CSV_ARCHIVE', targetId: 'CSVA-20261206-AAAAAA', requestedBy: 'u1', now: NOW }));
  await assert.rejects(() => s.createRun(newRunRecord({ runId: id, kind: 'CSV_ARCHIVE', targetId: 'CSVA-20261206-AAAAAA', requestedBy: 'u1', now: NOW })), (e) => e.kind === 'EXISTS');
  await s.updateRun(id, { status: 'RUNNING' });
  const done = await s.updateRun(id, { status: 'INTERRUPTED', interruptedReason: 'x' });
  assert.equal(done.status, 'INTERRUPTED');
  await assert.rejects(() => s.updateRun(id, { status: 'RUNNING' }), (e) => e.kind === 'BAD_TRANSITION');
  await assert.rejects(() => s.updateRun(id, { status: 'COMPLETED' }), (e) => e.kind === 'BAD_TRANSITION');
  for (const bad of ['../x', 'VRF-1', '', 'VRF-20261206-aaaaaaaa']) await assert.rejects(() => s.readRun(bad), (e) => e.kind === 'NOT_FOUND');
  await assert.rejects(() => s.readLatest('../../etc/passwd'), (e) => e.kind === 'NOT_FOUND');
});
test('[real fs] latest verdict: a failure is never washed out by a NOT_AVAILABLE run; only a new COMPLETE success replaces it', async () => {
  const s = await mkStore(); const id = 'CSVA-20261206-AAAAAA';
  await s.recordResult(result(failEngine(), id, 'VRF-20261206-00000001'));
  assert.equal((await s.readLatest(id)).latest.outcome, 'VERIFICATION_FAILED');
  await s.recordResult(result({ ...okEngine(), outcome: 'NOT_AVAILABLE', binding: null }, id, 'VRF-20261206-00000002'));
  let d = await s.readLatest(id);
  assert.equal(d.latest.outcome, 'VERIFICATION_FAILED'); assert.equal(d.history.length, 2); assert.equal(d.history[0].outcome, 'NOT_AVAILABLE');
  const eff = await effectiveFor(s, id, goodIntegrity(), file);
  assert.equal(eff.verification.status, 'VERIFICATION_FAILED'); assert.equal(eff.integrity.verified, false);
  await s.recordResult(result(okEngine(), id, 'VRF-20261206-00000003'));
  d = await s.readLatest(id);
  assert.equal(d.latest.outcome, 'VERIFIED');
  assert.equal((await effectiveFor(s, id, goodIntegrity(), file)).verification.status, 'VERIFIED');
  assert.equal(d.history.length, 3);
});
test('[real fs] a corrupted or hand-edited latest file reads as NOT_VERIFIED, never as verified', async () => {
  const s = await mkStore(); const id = 'CSVA-20261206-AAAAAA';
  await s.recordResult(result(okEngine(), id, 'VRF-20261206-00000001'));
  const p = join(s.root, 'latest', `${id}.json`);
  writeFileSync(p, '{"latest": {"outcome":"VERIFIED"}, truncated');
  let eff = await effectiveFor(s, id, goodIntegrity(), file);
  assert.equal(eff.verification.status, 'NOT_VERIFIED');
  writeFileSync(p, JSON.stringify({ latest: { ...JSON.parse(JSON.stringify(result(okEngine(), id))), binding: { checksumSha256: 'nothex', fileBytes: 100, fileMtimeMs: 5 } }, history: [] }));
  eff = await effectiveFor(s, id, goodIntegrity(), file);
  assert.equal(eff.verification.status, 'NOT_VERIFIED');
});
test('[real fs] recoverStale: a dead run becomes INTERRUPTED (no verdict invented, earlier verdict kept), its work folder and lock are removed', async () => {
  const s = await mkStore(); const id = 'CSVA-20261206-AAAAAA';
  await s.recordResult(result(failEngine(), id, 'VRF-20261206-00000001'));
  const runId = 'VRF-20261206-00000009';
  await s.createRun(newRunRecord({ runId, kind: 'CSV_ARCHIVE', targetId: id, requestedBy: 'u', now: new Date(Date.now() - 3600_000) }));
  await s.updateRun(runId, { status: 'RUNNING', heartbeatAt: new Date(Date.now() - 3600_000).toISOString() });
  const wd = await s.makeWorkDir(runId); writeFileSync(join(wd, 'junk'), 'x');
  await s.acquireLock(id, runId, 120000);
  const lock = join(s.root, 'locks', `${id}.lock`); const old = new Date(Date.now() - 3600_000); utimesSync(lock, old, old);
  const alive = await s.recoverStale(new Date(), 120000, (r) => r === runId);
  assert.equal(alive.length, 0, 'a run active in this process is never touched');
  const out = await s.recoverStale(new Date(), 120000);
  assert.equal(out.length, 1);
  const rec = await s.readRun(runId);
  assert.equal(rec.status, 'INTERRUPTED'); assert.equal(rec.outcome, null); assert.equal(rec.result, null); assert.match(rec.interruptedReason, /No verdict/);
  assert.ok(!existsSync(wd)); assert.ok(!existsSync(lock));
  assert.equal((await s.readLatest(id)).latest.outcome, 'VERIFICATION_FAILED');
});

// ================================================================================================ [runner]
async function mkRunner(verify, o = {}) {
  const store = await mkStore();
  const events = [];
  const queue = [];
  const runner = new VerificationRunner({
    kind: 'CSV_ARCHIVE', store, now: () => new Date(), verify: () => verify, onEvent: (e) => { events.push(e); },
    cfg: { timeoutMs: 5000, staleAfterMs: 120000, heartbeatMs: 1000, maxConcurrent: 1, abortGraceMs: 50, ...(o.cfg ?? {}) },
    schedule: o.manual ? (fn) => queue.push(fn) : undefined, log: { warn() {}, error() {} },
  });
  return { store, runner, events, queue };
}
const ID = 'CSVA-20261206-AAAAAA';

test('[runner] start returns QUEUED immediately without running the work (no blocking), then the run completes in the background', async () => {
  let ran = false;
  const { runner, store, events, queue } = await mkRunner(async () => { ran = true; return okEngine(); }, { manual: true });
  const rec = await runner.start(ID, 'admin-1');
  assert.equal(rec.status, 'QUEUED'); assert.equal(ran, false);
  assert.equal((await store.readRun(rec.runId)).status, 'QUEUED');
  queue.shift()(); await runner.idle();
  const done = await store.readRun(rec.runId);
  assert.equal(done.status, 'COMPLETED'); assert.equal(done.outcome, 'VERIFIED'); assert.equal(done.requestedBy, 'admin-1'); assert.ok(done.result.verifiedAt);
  assert.deepEqual(events.map((e) => e.type), ['started', 'completed']);
  assert.equal((await store.readLatest(ID)).latest.runId, rec.runId);
});
test('[runner] the same archive cannot be verified twice at once (ALREADY_RUNNING names the running run); the lock is released afterwards', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const { runner, store } = await mkRunner(async () => { await gate; return okEngine(); }, { cfg: { maxConcurrent: 5 } });
  const first = await runner.start(ID, 'a');
  await assert.rejects(() => runner.start(ID, 'b'), (e) => e instanceof RunnerError && e.kind === 'ALREADY_RUNNING' && e.existingRunId === first.runId);
  const parallel = await Promise.allSettled([runner.start(ID, 'c'), runner.start(ID, 'd'), runner.start(ID, 'e')]);
  assert.equal(parallel.filter((p) => p.status === 'fulfilled').length, 0);
  release(); await runner.idle();
  const again = await runner.start(ID, 'f'); await runner.idle();
  assert.notEqual(again.runId, first.runId);
  assert.deepEqual(readdirSync(join(store.root, 'locks')), []);
});
test('[runner] maxConcurrent caps simultaneous runs of different archives (BUSY)', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const { runner } = await mkRunner(async () => { await gate; return okEngine(); });
  await runner.start(ID, 'a');
  await assert.rejects(() => runner.start('CSVA-20261206-BBBBBB', 'a'), (e) => e instanceof RunnerError && e.kind === 'BUSY');
  release(); await runner.idle();
});
test('[runner] an engine that throws yields VERIFICATION_FAILED (never success), with a safe message and cleanup', async () => {
  const { runner, store } = await mkRunner(async (ctx) => { writeFileSync(join(ctx.workDir, 'scratch'), 'x'); throw new Error('boom at /var/secret/path password=hunter2'); });
  const rec = await runner.start(ID, 'a'); await runner.idle();
  const r = await store.readRun(rec.runId);
  assert.equal(r.status, 'COMPLETED'); assert.equal(r.outcome, 'VERIFICATION_FAILED'); assert.equal(r.failureCode, 'VERIFICATION_ERROR');
  assert.ok(!JSON.stringify(r).includes('hunter2') && !JSON.stringify(r).includes('/var/secret'));
  assert.ok(!existsSync(store.workDirOf(rec.runId)), 'work folder removed');
  assert.deepEqual(readdirSync(join(store.root, 'locks')), []);
});
test('[runner] timeout aborts the engine and records VERIFICATION_TIMEOUT; the work folder and lock are cleaned', async () => {
  let aborted = false;
  const { runner, store, events } = await mkRunner((ctx) => new Promise((_, rej) => { ctx.signal.addEventListener('abort', () => { aborted = true; rej(new Error('aborted')); }); }), { cfg: { timeoutMs: 80 } });
  const rec = await runner.start(ID, 'a'); await runner.idle();
  const r = await store.readRun(rec.runId);
  assert.equal(aborted, true); assert.equal(r.outcome, 'VERIFICATION_FAILED'); assert.equal(r.failureCode, 'VERIFICATION_TIMEOUT');
  assert.equal(events.at(-1).type, 'failed');
  assert.ok(!existsSync(store.workDirOf(rec.runId)));
  assert.equal((await store.readLatest(ID)).latest.failureCode, 'VERIFICATION_TIMEOUT');
});
test('[runner] an engine that ignores the abort signal is still cut off after the grace period', async () => {
  const { runner, store } = await mkRunner(() => new Promise(() => { /* never settles */ }), { cfg: { timeoutMs: 60, abortGraceMs: 40 } });
  const rec = await runner.start(ID, 'a'); await runner.idle();
  assert.equal((await store.readRun(rec.runId)).failureCode, 'VERIFICATION_TIMEOUT');
});
test('[runner] shutdown mid-run is reported honestly as INTERRUPTED with NO verdict; an earlier failure stays', async () => {
  let started; const go = new Promise((r) => { started = r; });
  const { runner, store, events } = await mkRunner((ctx) => new Promise((_, rej) => { started(); ctx.signal.addEventListener('abort', () => rej(new Error('stop'))); }));
  await store.recordResult(result(failEngine(), ID, 'VRF-20261206-00000001'));
  const rec = await runner.start(ID, 'a'); await go;
  runner.stop(); await runner.idle();
  const r = await store.readRun(rec.runId);
  assert.equal(r.status, 'INTERRUPTED'); assert.equal(r.outcome, null); assert.equal(r.result, null);
  assert.equal(events.at(-1).type, 'interrupted');
  assert.equal((await store.readLatest(ID)).latest.outcome, 'VERIFICATION_FAILED');
  assert.ok(!existsSync(store.workDirOf(rec.runId)));
});
test('[runner] an inconsistent engine answer (VERIFIED with a skipped check) is refused and recorded as a failure', async () => {
  const bad = okEngine(); bad.checks.push({ code: 'S', status: 'SKIPPED', message: 'skip' });
  const { runner, store } = await mkRunner(async () => bad);
  const rec = await runner.start(ID, 'a'); await runner.idle();
  const r = await store.readRun(rec.runId);
  assert.equal(r.outcome, 'VERIFICATION_FAILED'); assert.equal(r.failureCode, 'INCONSISTENT_RESULT');
});
test('[runner] status persistence and failure recovery: failed -> (failed again) -> only a new complete success makes it VERIFIED', async () => {
  let mode = 'fail';
  const { runner, store } = await mkRunner(async () => (mode === 'fail' ? failEngine() : okEngine()));
  await runner.start(ID, 'a'); await runner.idle();
  assert.equal((await effectiveFor(store, ID, goodIntegrity(), file)).verification.status, 'VERIFICATION_FAILED');
  // a run that cannot finish does not clear the failure
  const { runner: r2 } = { runner: new VerificationRunner({ kind: 'CSV_ARCHIVE', store, now: () => new Date(), verify: () => (ctx) => new Promise((_, rej) => { if (ctx.signal.aborted) rej(new Error('x')); else ctx.signal.addEventListener('abort', () => rej(new Error('x'))); }), cfg: { timeoutMs: 5000, staleAfterMs: 120000, heartbeatMs: 1000, maxConcurrent: 1, abortGraceMs: 20 }, log: { warn() {}, error() {} } }) };
  await r2.start(ID, 'a'); r2.stop(); await r2.idle();
  assert.equal((await effectiveFor(store, ID, goodIntegrity(), file)).verification.status, 'VERIFICATION_FAILED');
  mode = 'ok'; await runner.start(ID, 'a'); await runner.idle();
  const eff = await effectiveFor(store, ID, goodIntegrity(), file);
  assert.equal(eff.verification.status, 'VERIFIED'); assert.equal(eff.integrity.verified, true);
});
test('[runner] a result that cannot be stored leaves the run unfinished (reported INTERRUPTED later), never an unrecorded verdict', async () => {
  const { runner, store } = await mkRunner(async () => okEngine());
  const orig = store.recordResult.bind(store);
  store.recordResult = async () => { throw new VerificationStoreError('UNAVAILABLE', 'disk full'); };
  const rec = await runner.start(ID, 'a'); await runner.idle();
  const r = await store.readRun(rec.runId);
  assert.notEqual(r.status, 'COMPLETED');
  store.recordResult = orig;
  assert.equal((await store.readLatest(ID)).latest, null);
  const out = await store.recoverStale(new Date(Date.now() + 3600_000), 120000);
  assert.equal(out.length, 1);
});
test('[runner] events carry no secrets and the temporary folder of every run is gone afterwards', async () => {
  const { runner, store, events } = await mkRunner(async () => failEngine());
  await runner.start(ID, 'a'); await runner.idle();
  assert.equal(readdirSync(join(store.root, 'work')).length, 0);
  assert.ok(!JSON.stringify(events).includes(store.root));
});

// ================================================================================================ [source]
test('[source] verification services never touch Prisma or a connection string; controllers reuse the existing permission keys only', () => {
  for (const f of ['../../modules/db-backup/db-backup.verification.service.ts', '../../modules/db-backup/db-backup.verify.ts', '../../modules/db-backup/db-backup.verify-exec.ts', '../../modules/csv-archive/csv-archive.verification.service.ts', '../../modules/csv-archive/csv-archive.verify.ts']) {
    const src = strip(read(f));
    assert.ok(!/prisma|PrismaService|DATABASE_URL|sourceUrlFromEnv|\$queryRaw|\$executeRaw/i.test(src), `${f} must not reach a database`);
  }
  const db = read('../../modules/db-backup/db-backup-verification.controller.ts'); const csv = read('../../modules/csv-archive/csv-archive-verification.controller.ts');
  assert.deepEqual([...new Set([...db.matchAll(/RequirePermissions\('([^']+)'\)/g)].map((m) => m[1]))], ['system.db_backup']);
  assert.deepEqual([...new Set([...csv.matchAll(/RequirePermissions\('([^']+)'\)/g)].map((m) => m[1]))], ['orders.csv_archive']);
  assert.equal((db.match(/@(Get|Post)\(/g) ?? []).length, (db.match(/RequirePermissions\('/g) ?? []).length, 'every DB verification route is permission-guarded');
  assert.equal((csv.match(/@(Get|Post)\(/g) ?? []).length, (csv.match(/RequirePermissions\('/g) ?? []).length, 'every CSV verification route is permission-guarded');
  const cat = read('../../modules/rbac/permission-catalog.ts');
  assert.ok(![...cat.matchAll(/key: '([^']+)'/g)].some((m) => /verif/i.test(m[1])), 'no new permission key was added');
});
test('[source] the legacy backups module and the 09A/09B generation engines were not edited by 09CB', () => {
  for (const f of ['../../modules/csv-archive/csv-archive.engine.ts', '../../modules/db-backup/db-backup.engine.ts', '../../modules/db-backup/db-backup.exec.ts', '../../modules/csv-archive/csv-archive.zip.ts']) assert.ok(!/from '[^']*(verif|verification)[^']*'/.test(strip(read(f))), `${f} must stay a generation-only file (no import of a verification module)`);
  assert.ok(!/modules\/backups|BackupService\b/.test(strip(read('../../modules/db-backup/db-backup.verification.service.ts') + read('../../modules/csv-archive/csv-archive.verification.service.ts'))));
});
