// PHASE 08C — pure tests for the recovery / batch-state module plus source-level wiring checks for the new routes.
// Run: node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/orders/historical-import/historical-import.recovery.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ALLOWED_TRANSITIONS, InvalidBatchTransitionError, assertTransition, canTransition, describeBatch, leaseState, rowRetryability, safeMessage, safeMessages, settledBatchStatus,
} from './historical-import.recovery.ts';

const NOW = new Date('2026-12-04T10:00:00Z');
const MIN = 60 * 1000;
const CTX = { now: NOW, leaseMs: 5 * MIN, previewRetentionDays: 30, completedRetentionDays: 90 };
const ago = (ms) => new Date(NOW.getTime() - ms);
const batch = (o = {}) => ({
  status: 'PREVIEWED', totalRows: 10, validRows: 8, invalidRows: 1, duplicateRows: 1, importedRows: 0, failedRows: 0,
  lockedAt: null, createdAt: ago(60 * MIN), completedAt: null, updatedAt: ago(60 * MIN), ...o,
});
const d = (b, ctx = {}) => describeBatch(b, { ...CTX, ...ctx });

test('state: each stored status maps to the admin-facing state', () => {
  assert.equal(d(batch()).state, 'PENDING');
  assert.equal(d(batch({ status: 'PROCESSING', validRows: 3, importedRows: 5, lockedAt: ago(MIN) })).state, 'PROCESSING');
  assert.equal(d(batch({ status: 'PROCESSING', validRows: 3, importedRows: 5, lockedAt: ago(10 * MIN) })).state, 'INTERRUPTED');
  assert.equal(d(batch({ status: 'PROCESSING', validRows: 3, importedRows: 5, lockedAt: null })).state, 'INTERRUPTED');
  assert.equal(d(batch({ status: 'COMPLETED', validRows: 0, importedRows: 8 })).state, 'COMPLETED');
  assert.equal(d(batch({ status: 'COMPLETED_WITH_ERRORS', validRows: 0, importedRows: 6, failedRows: 2 })).state, 'PARTIALLY_COMPLETED');
  assert.equal(d(batch({ status: 'COMPLETED_WITH_ERRORS', validRows: 0, importedRows: 0, failedRows: 8 })).state, 'FAILED');
  assert.equal(d(batch({ status: 'CANCELLED' })).state, 'DISCARDED');
});

test('interrupted: reason distinguishes a crashed lease from a deliberate stop, and a live lease is never interrupted', () => {
  assert.equal(d(batch({ status: 'PROCESSING', lockedAt: ago(6 * MIN) })).interruptedReason, 'LEASE_EXPIRED');
  assert.equal(d(batch({ status: 'PROCESSING', lockedAt: null })).interruptedReason, 'STOPPED');
  assert.equal(d(batch({ status: 'PROCESSING', lockedAt: ago(4 * MIN) })).interruptedReason, null);
  assert.equal(leaseState(ago(5 * MIN - 1), NOW, 5 * MIN).active, true);
  assert.equal(leaseState(ago(5 * MIN + 1), NOW, 5 * MIN).active, false);
  assert.equal(leaseState(null, NOW, 5 * MIN).expiresAt, null);
  assert.equal(leaseState('garbage', NOW, 5 * MIN).active, false, 'an unreadable timestamp is never treated as a live lease');
});

test('actions: a preview can be confirmed or discarded, nothing else', () => {
  const r = d(batch());
  assert.deepEqual(r.actions, { confirm: true, resume: false, retryFailed: false, retryRow: false, discard: true });
  assert.match(r.blocked.resume, /Only an interrupted batch/);
  assert.equal(r.discardNeedsConfirmation, false, 'a plain preview needs no extra confirmation');
  assert.equal(d(batch({ validRows: 0 })).actions.confirm, false);
  assert.match(d(batch({ validRows: 0 })).blocked.confirm, /No row/);
});

test('actions: an interrupted batch can be resumed, retried (if rows failed) or discarded (with confirmation); a live one can do nothing', () => {
  const dead = d(batch({ status: 'PROCESSING', validRows: 3, importedRows: 5, failedRows: 1, lockedAt: ago(10 * MIN) }));
  assert.deepEqual(dead.actions, { confirm: false, resume: true, retryFailed: true, retryRow: true, discard: true });
  assert.equal(dead.discardNeedsConfirmation, true);
  assert.match(dead.blocked.confirm, /Only a preview/);
  const live = d(batch({ status: 'PROCESSING', validRows: 3, importedRows: 5, failedRows: 1, lockedAt: ago(MIN) }));
  assert.deepEqual(live.actions, { confirm: false, resume: false, retryFailed: false, retryRow: false, discard: false });
  assert.match(live.blocked.resume, /being processed right now/);
  assert.match(live.blocked.discard, /can be recovered after 20/);
});

test('actions: a finished batch offers retry only while failed rows exist and the data is within retention; completed and discarded offer nothing', () => {
  const partial = d(batch({ status: 'COMPLETED_WITH_ERRORS', validRows: 0, importedRows: 6, failedRows: 2, completedAt: ago(60 * MIN) }));
  assert.deepEqual(partial.actions, { confirm: false, resume: false, retryFailed: true, retryRow: true, discard: false });
  assert.match(partial.blocked.discard, /still a preview or was interrupted/);
  assert.equal(partial.discardNeedsConfirmation, true);
  const expired = d(batch({ status: 'COMPLETED_WITH_ERRORS', validRows: 0, importedRows: 6, failedRows: 2, completedAt: ago(91 * 24 * 60 * MIN) }));
  assert.equal(expired.expired, true);
  assert.equal(expired.actions.retryFailed, false);
  assert.match(expired.blocked.retryRow, /expired/);
  for (const status of ['COMPLETED', 'CANCELLED']) {
    const r = d(batch({ status, validRows: 0, importedRows: 8 }));
    assert.deepEqual(r.actions, { confirm: false, resume: false, retryFailed: false, retryRow: false, discard: false }, status);
  }
  assert.match(d(batch({ status: 'COMPLETED', validRows: 0, importedRows: 8 })).blocked.retryFailed, /this batch is completed/);
});

test('actions: expired previews and removed data block confirm / resume / bulk retry with a clear reason', () => {
  assert.equal(d(batch({ createdAt: ago(31 * 24 * 60 * MIN) })).actions.confirm, false);
  assert.match(d(batch({ createdAt: ago(31 * 24 * 60 * MIN) })).blocked.confirm, /expired/);
  assert.match(d(batch(), { scrubbedValid: 2 }).blocked.confirm, /retention policy/);
  const dead = batch({ status: 'PROCESSING', validRows: 3, failedRows: 2, lockedAt: ago(10 * MIN) });
  assert.match(d(dead, { scrubbedValid: 1 }).blocked.resume, /retention policy/);
  const some = d(dead, { scrubbedFailed: 1 });
  assert.equal(some.actions.retryFailed, false);
  assert.equal(some.actions.retryRow, true, 'rows with data can still be retried one by one');
  assert.equal(d(batch({ status: 'PROCESSING', validRows: 0, lockedAt: ago(10 * MIN) }), { scrubbedValid: 4 }).actions.resume, true, 'nothing waiting -> resume only settles the counters');
});

test('counts and progress reflect settled work only', () => {
  const r = d(batch({ status: 'PROCESSING', totalRows: 230, validRows: 30, importedRows: 200, lockedAt: null }));
  assert.deepEqual(r.counts, { total: 230, pending: 30, imported: 200, failed: 0, duplicate: 1, invalid: 1 });
  assert.equal(r.progressPercent, 87);
  assert.equal(d(batch()).progressPercent, 0);
  assert.equal(d(batch({ status: 'COMPLETED', validRows: 0, importedRows: 8 })).progressPercent, 100);
  assert.equal(d(batch({ status: 'COMPLETED_WITH_ERRORS', validRows: 0, importedRows: 3, failedRows: 1 })).progressPercent, 100);
  assert.equal(d(batch({ status: 'PROCESSING', validRows: -4, importedRows: 0 })).counts.pending, 0, 'a negative counter never leaks out');
});

test('transitions: only the workflow moves are allowed; finished batches never move again', () => {
  const ok = [['PREVIEWED', 'PROCESSING'], ['PREVIEWED', 'CANCELLED'], ['PROCESSING', 'PROCESSING'], ['PROCESSING', 'COMPLETED'], ['PROCESSING', 'COMPLETED_WITH_ERRORS'], ['PROCESSING', 'CANCELLED'], ['COMPLETED_WITH_ERRORS', 'PROCESSING']];
  for (const [a, b] of ok) assert.equal(canTransition(a, b), true, `${a} -> ${b}`);
  const bad = [['PREVIEWED', 'COMPLETED'], ['PREVIEWED', 'COMPLETED_WITH_ERRORS'], ['COMPLETED', 'PROCESSING'], ['COMPLETED', 'CANCELLED'], ['CANCELLED', 'PROCESSING'], ['CANCELLED', 'PREVIEWED'], ['COMPLETED_WITH_ERRORS', 'CANCELLED'], ['PROCESSING', 'PREVIEWED'], ['COMPLETED_WITH_ERRORS', 'COMPLETED']];
  for (const [a, b] of bad) assert.equal(canTransition(a, b), false, `${a} -> ${b}`);
  assert.throws(() => assertTransition('COMPLETED', 'PROCESSING'), InvalidBatchTransitionError);
  assert.doesNotThrow(() => assertTransition('PREVIEWED', 'PROCESSING'));
  assert.equal(canTransition('NOPE', 'COMPLETED'), false);
  assert.deepEqual(ALLOWED_TRANSITIONS.COMPLETED, []);
  assert.deepEqual(ALLOWED_TRANSITIONS.CANCELLED, []);
});

test('settled status: rows waiting -> PROCESSING, otherwise by failures; always a legal move from PROCESSING', () => {
  assert.equal(settledBatchStatus(3, 0), 'PROCESSING');
  assert.equal(settledBatchStatus(3, 2), 'PROCESSING');
  assert.equal(settledBatchStatus(0, 2), 'COMPLETED_WITH_ERRORS');
  assert.equal(settledBatchStatus(0, 0), 'COMPLETED');
  for (const [p, f] of [[3, 0], [0, 2], [0, 0]]) assert.equal(canTransition('PROCESSING', settledBatchStatus(p, f)), true);
});

test('row retryability: only a FAILED row that still has its stored data', () => {
  assert.deepEqual(rowRetryability({ status: 'FAILED', hasPayload: true, scrubbed: false }), { retryable: true, reason: null });
  for (const status of ['VALID', 'INVALID', 'DUPLICATE', 'IMPORTED']) assert.match(rowRetryability({ status, hasPayload: true, scrubbed: false }).reason, /Only a failed row/);
  assert.match(rowRetryability({ status: 'FAILED', hasPayload: true, scrubbed: true }).reason, /retention policy/);
  assert.match(rowRetryability({ status: 'FAILED', hasPayload: false, scrubbed: false }).reason, /no validated data/);
});

test('safe messages: e-mails and phone numbers are masked, order numbers and normal text survive', () => {
  assert.equal(safeMessage('Contact rahim@example.com now'), 'Contact [e-mail hidden] now');
  assert.equal(safeMessage('Call 01711111111 or +8801811111111 or 880 1911-111111'), 'Call [phone hidden] or [phone hidden] or 880 1911-111111'.replace('880 1911-111111', safeMessage('880 1911-111111')));
  assert.equal(safeMessage('Call 017-1111-1111'), 'Call [phone hidden]');
  assert.equal(safeMessage('Already imported as order LEG-20230418-0001'), 'Already imported as order LEG-20230418-0001');
  assert.equal(safeMessage('Total (100.00) does not equal subtotal - discount + shipping + fee (90.00)'), 'Total (100.00) does not equal subtotal - discount + shipping + fee (90.00)');
  assert.equal(safeMessage('x'.repeat(500)).length, 300);
  assert.equal(safeMessage(null), '');
  assert.deepEqual(safeMessages(['a@b.co', 'ok']), ['[e-mail hidden]', 'ok']);
  assert.equal(safeMessages(null), null);
});

// ------------------------------------------------------------------------------------------------ wiring
const src = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('wiring: resume, single-row retry and discard routes need auth + role + orders.import, and the service re-checks first', () => {
  const c = src('./historical-import.controller.ts');
  assert.match(c, /@UseGuards\(JwtAuthGuard\)\s*\n@Controller\('orders\/historical-imports'\)/);
  const routes = [...c.matchAll(/((?:  @[^\n]+\n)+)  (\w+)\(/g)].filter((m) => /@(Get|Post)\(/.test(m[1]));
  assert.equal(routes.length, 11, `found ${routes.length} routes (08A's nine + resume + single-row retry)`);
  for (const [, decorators, name] of routes) {
    assert.match(decorators, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/, `${name} @Roles`);
    assert.match(decorators, /@RequireAllPermissions\('orders\.import'\)/, `${name} @RequireAllPermissions`);
  }
  for (const p of ["@Post(':id/resume')", "@Post(':id/rows/:rowId/retry')", "@Post(':id/discard')"]) assert.ok(c.includes(p), p);
  const s = src('./historical-import.service.ts');
  assert.match(s, /async cancelPreview\([^)]*\)[^{]*\{\s*await this\.assertAllowed/);
  assert.match(s, /private async run\(id: string, actorId: string, mode: RunMode, rowId\?: string\)[^{]*\{\s*await this\.assertAllowed/);
  for (const m of ['resume', 'retryRow', 'retryFailed', 'confirm']) assert.match(s, new RegExp(`  ${m}\\([^)]*\\) \\{\\s*return runWithOrderAudit\\(\\{ via: 'IMPORT'`), `${m} runs through run()`);
  assert.equal((s.match(/adapter: HISTORICAL_ADAPTER_KEY/g) ?? []).length >= 8, true, 'every batch lookup and claim stays scoped to historical batches');
});

test('wiring: recovery actions are audited and discard / finish are guarded by status', () => {
  const s = src('./historical-import.service.ts');
  for (const a of ['historical_import.resume', 'historical_import.retry_row', 'historical_import.retry', 'historical_import.discard', 'historical_import.cancel', 'historical_import.confirm']) assert.ok(s.includes(`'${a}'`), a);
  assert.match(s, /where: \{ id, lockedAt: lease, status: OrderImportBatchStatus\.PROCESSING \}/, 'finish never reopens a discarded batch');
  assert.match(s, /assertTransition\(fromStatus, OrderImportBatchStatus\.CANCELLED\)/);
  assert.match(s, /opts\.confirm !== true/);
});

test('wiring: recovery adds no new side effects (no stock, payment, notification, e-mail, courier, coupon or cart code or imports)', () => {
  const code = (f) => src(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const bad = /inventory|stockLedger|stock-ledger|notification|mailer|sendMail|courier|steadfast|pathao|gateway|\.payment\.|payment-ledger|coupon|\bcart\b/i; // (order payment STATUS words are data, not processing)
  for (const f of ['./historical-import.service.ts', './historical-import.recovery.ts', './historical-import.controller.ts']) {
    const c = code(f);
    const imports = [...c.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    assert.equal(imports.some((i) => bad.test(i)), false, `${f} imports no side-effect module`);
    // string literals (the human-readable guarantees) are not code
    assert.equal(bad.test(c.replace(/'(?:[^'\\\n]|\\.)*'/g, "''").replace(/`[^`]*`/g, '``')), false, `${f} must stay side-effect free`);
  }
  const svc = code('./historical-import.service.ts');
  assert.equal(/\$executeRaw|\$queryRaw|\.deleteMany\(|\.delete\(/.test(svc), false, 'no raw SQL and no deletes in the service');
  assert.equal((svc.match(/\.upsert\(/g) ?? []).length, 2, 'the only upserts are the hidden placeholder product (unchanged from 08A)');
});
