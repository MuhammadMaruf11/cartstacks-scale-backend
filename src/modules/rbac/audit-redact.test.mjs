// V1.1.0 Task 04 - pure tests for the shared audit redaction (executes the real src/modules/rbac/audit-redact.util.ts).
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/rbac/audit-redact.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { redactAuditPayload, isSensitiveAuditKey, AUDIT_REDACTED } from './audit-redact.util.ts';

test('credential-like keys are masked at any depth, in arrays too', () => {
  const out = redactAuditPayload({ a: { passwordHash: 'h', list: [{ refreshToken: 't' }, { fine: 1 }] }, apiKey: 'k', Authorization: 'Bearer x', 'x-api-key': 'k2' });
  assert.equal(out.a.passwordHash, AUDIT_REDACTED);
  assert.equal(out.a.list[0].refreshToken, AUDIT_REDACTED);
  assert.equal(out.a.list[1].fine, 1);
  assert.equal(out.apiKey, AUDIT_REDACTED);
  assert.equal(out.Authorization, AUDIT_REDACTED);
  assert.equal(out['x-api-key'], AUDIT_REDACTED);
});
test('suffix matching catches unsubscribeToken / smtpPassword / webhookSecret but not unrelated keys', () => {
  for (const k of ['unsubscribeToken', 'smtpPassword', 'webhookSecret', 'cardNumber', 'cvv', 'session', 'cookie']) assert.equal(isSensitiveAuditKey(k), true, k);
  for (const k of ['status', 'total', 'tokenExpiresAt', 'tokenExpiryDays', 'passwordChanged', 'sessionsRevoked', 'role', 'emailMasked', 'outcome']) assert.equal(isSensitiveAuditKey(k), false, k);
});
test('payloads without credentials are returned structurally identical (historical shapes keep working)', () => {
  const d = new Date('2026-01-01T00:00:00Z');
  const payload = { status: 'CONFIRMED', total: 10.5, at: d, items: [{ sku: 'A', qty: 1 }], source: { via: 'BULK_ACTION', runId: 'r' }, n: null, tokenExpiresAt: '2026-02-01' };
  const out = redactAuditPayload(payload);
  assert.deepStrictEqual(out, payload);
  assert.ok(out.at instanceof Date && out.at === d, 'Date instances pass through untouched');
  assert.notEqual(out, payload, 'a copy, not the same object');
});
test('input is never mutated; null / undefined / primitives pass through', () => {
  const input = { password: 'p', nested: { token: 't' } };
  redactAuditPayload(input);
  assert.equal(input.password, 'p');
  assert.equal(input.nested.token, 't');
  assert.equal(redactAuditPayload(undefined), undefined);
  assert.equal(redactAuditPayload(null), null);
  assert.equal(redactAuditPayload('x'), 'x');
  assert.deepEqual(redactAuditPayload({ password: null }), { password: null }, 'an empty credential field is not turned into a marker');
});
test('a very deep payload does not throw', () => {
  let o = { v: 1 };
  for (let i = 0; i < 50; i++) o = { c: o };
  assert.doesNotThrow(() => redactAuditPayload(o));
});

// ---- redactAuditData (direct tx.auditLog.create path) + repo-wide coverage guard ----
import { redactAuditData } from './audit-redact.util.ts';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

test('redactAuditData: only before/after are touched; other keys, undefined and non-sensitive structure pass through', () => {
  const data = { actorId: 'a', action: 'x', module: 'm', entityId: 'e', before: { n: 1, refreshToken: 't' }, after: { list: [{ password: 'p', ok: 2 }] } };
  const out = redactAuditData(data);
  assert.deepEqual(out, { actorId: 'a', action: 'x', module: 'm', entityId: 'e', before: { n: 1, refreshToken: AUDIT_REDACTED }, after: { list: [{ password: AUDIT_REDACTED, ok: 2 }] } });
  assert.equal(data.before.refreshToken, 't', 'input not mutated');
  const clean = { actorId: null, action: 'x', module: 'm', entityId: null, before: undefined, after: { status: 'S', total: 3 } };
  const o2 = redactAuditData(clean);
  assert.deepStrictEqual(o2, clean);
  assert.equal('before' in o2, true);
  assert.equal(o2.before, undefined);
  assert.deepStrictEqual(redactAuditData({ action: 'x' }), { action: 'x' }, 'absent before/after are not added');
});

test('COVERAGE GUARD: every direct auditLog.create( in non-test source goes through redaction', () => {
  const root = new URL('../../', import.meta.url).pathname; // .../src
  const files = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); statSync(p).isDirectory() ? walk(p) : /\.ts$/.test(n) && !/\.(spec|test)\.ts$/.test(n) && files.push(p); } };
  walk(root);
  const sites = [];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const m of src.matchAll(/\bauditLog\.create\(/g)) sites.push({ file: relative(root, f), window: src.slice(m.index, m.index + 160) });
  }
  const direct = sites.filter((s) => !s.file.endsWith('rbac/audit-log.service.ts') && !s.file.endsWith('rbac/audit-redact.util.ts')); // the util only mentions the call in a comment
  assert.ok(direct.length >= 6, `expected the known direct sites, found ${direct.length}`);
  for (const s of direct) assert.match(s.window, /data:\s*redactAuditData\(/, `unredacted direct audit write in ${s.file}`);
  const svc = sites.find((s) => s.file.endsWith('rbac/audit-log.service.ts'));
  assert.ok(svc, 'AuditLogService write present');
  assert.match(readFileSync(root + 'modules/rbac/audit-log.service.ts', 'utf8'), /redactAuditPayload\(entry\.before\)[\s\S]*redactAuditPayload\(entry\.after\)/);
});
