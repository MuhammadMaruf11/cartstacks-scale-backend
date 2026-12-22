// V1.1.0 Task 04 - pure tests for the account audit builders + wiring guards (reads real source; no Nest / Prisma needed).
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/users/account-audit.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  accountCreatedAudit, accountUpdatedAudit, accountDeactivatedAudit, accountPasswordChangedAudit,
  accountPasswordChangeFailedAudit, recordAuditBestEffort, maskEmailForAudit, ACCOUNT_AUDIT_MODULE,
} from './account-audit.util.ts';

const base = { id: 'u1', name: 'A', email: 'alice@example.com', phone: '017', address: 'x', role: 'STAFF', isActive: true };

test('update: values for role/isActive/name, only field names for phone/address, masked preview for email', () => {
  const e = accountUpdatedAudit({ actorId: 'admin', before: base, after: { ...base, role: 'ADMIN', phone: '018', email: 'bob@example.com' } });
  assert.equal(e.actorId, 'admin'); assert.equal(e.module, ACCOUNT_AUDIT_MODULE); assert.equal(e.entityId, 'u1'); assert.equal(e.action, 'account.update');
  assert.deepEqual(e.before.role, 'STAFF'); assert.deepEqual(e.after.role, 'ADMIN');
  assert.deepEqual(e.after.changedFields.sort(), ['email', 'phone', 'role']);
  const j = JSON.stringify(e);
  for (const raw of ['017', '018', 'alice@example.com', 'bob@example.com']) assert.equal(j.includes(raw), false, raw);
  assert.equal(e.before.emailMasked, 'a***@example.com');
});
test('update with no audited change returns null (no duplicate / empty row)', () => {
  assert.equal(accountUpdatedAudit({ actorId: 'a', before: base, after: { ...base } }), null);
});
test('only isActive true->false is reported as account.deactivate; reactivation is an update', () => {
  assert.equal(accountUpdatedAudit({ actorId: 'a', before: base, after: { ...base, isActive: false } }).action, 'account.deactivate');
  assert.equal(accountUpdatedAudit({ actorId: 'a', before: { ...base, isActive: false }, after: { ...base, isActive: true } }).action, 'account.update');
  assert.equal(accountDeactivatedAudit({ actorId: 'a', before: { ...base, isActive: false }, after: { ...base, isActive: false } }), null);
  assert.equal(accountDeactivatedAudit({ actorId: 'a', before: base, after: { ...base, isActive: false } }).after.isActive, false);
});
test('create / password entries carry no secret material and state the real outcome', () => {
  const c = accountCreatedAudit({ actorId: 'a', user: { ...base, passwordHash: 'SHOULD-NOT-APPEAR', password: 'nope' } });
  assert.equal(JSON.stringify(c).includes('SHOULD-NOT-APPEAR'), false);
  assert.equal(JSON.stringify(c).includes('nope'), false);
  assert.equal(accountPasswordChangedAudit({ actorId: 'u1', userId: 'u1' }).after.outcome, 'SUCCESS');
  const f = accountPasswordChangeFailedAudit({ actorId: 'u1', userId: 'u1' });
  assert.equal(f.after.outcome, 'FAILED'); assert.equal(f.action, 'account.password_change_failed');
});
test('maskEmailForAudit', () => { assert.equal(maskEmailForAudit('a@b.co'), 'a***@b.co'); assert.equal(maskEmailForAudit(''), null); assert.equal(maskEmailForAudit(null), null); });
test('recordAuditBestEffort: writes when ok, swallows + reports a persistence failure, ignores null entry / missing service', async () => {
  const calls = []; const errs = [];
  assert.equal(await recordAuditBestEffort({ record: async (e) => { calls.push(e); } }, { actorId: 'a', action: 'x', module: 'm', entityId: 'e' }, (m) => errs.push(m)), true);
  assert.equal(calls.length, 1);
  assert.equal(await recordAuditBestEffort({ record: async () => { throw new Error('down'); } }, { actorId: 'a', action: 'x', module: 'm', entityId: 'e' }, (m) => errs.push(m)), false);
  assert.equal(errs.length, 1);
  assert.equal(await recordAuditBestEffort({ record: async () => { throw new Error('never called'); } }, null, (m) => errs.push(m)), false);
  assert.equal(await recordAuditBestEffort(undefined, { actorId: 'a', action: 'x', module: 'm', entityId: 'e' }, (m) => errs.push(m)), false);
  assert.equal(errs.length, 1);
});

// ---- wiring guards (source level) ----
const controller = readFileSync(new URL('./users.controller.ts', import.meta.url), 'utf8');
const service = readFileSync(new URL('./users.service.ts', import.meta.url), 'utf8');
const mod = readFileSync(new URL('./users.module.ts', import.meta.url), 'utf8');
test('controller passes the AUTHENTICATED user as actor on create / update / remove and keeps the original guards', () => {
  for (const name of ['create', 'update', 'remove']) {
    const re = new RegExp(`\\b${name}\\([\\s\\S]*?@CurrentUser\\('id'\\) actorId: string[\\s\\S]*?\\)\\s*\\{\\s*return this\\.usersService\\.${name}\\([^;]*actorId`);
    assert.match(controller, re, name);
  }
  for (const [perm, verb] of [['accounts.create', '@Post()'], ['accounts.update', "@Patch(':id')"], ['accounts.delete', "@Delete(':id')"]])
    assert.match(controller, new RegExp(`@Roles\\(Role\\.SUPER_ADMIN\\)\\s*@RequirePermissions\\('${perm}'\\)\\s*${verb.replace(/[()']/g, '\\$&')}`), perm);
});
test('service never takes the actor from a DTO and never logs password values', () => {
  assert.equal(/dto\.actor/i.test(service), false);
  const audited = service.match(/this\.audit\([^;]*\);/g) ?? [];
  assert.ok(audited.length >= 5, `expected audit calls, got ${audited.length}`);
  for (const c of audited) assert.equal(/dto\.(password|currentPassword|newPassword)|passwordHash/.test(c), false, c);
});
test('AuditLogService is optional in UsersService and provided by the module through RbacModule', () => {
  assert.match(service, /private readonly auditLog\?: AuditLogService/);
  assert.match(mod, /RbacModule/);
});
test('AuditLogService.record applies redaction and still has no update/delete path', () => {
  const svc = readFileSync(new URL('../rbac/audit-log.service.ts', import.meta.url), 'utf8');
  assert.match(svc, /redactAuditPayload\(entry\.before\)/);
  assert.match(svc, /redactAuditPayload\(entry\.after\)/);
  assert.equal(/auditLog\.(update|delete|upsert|deleteMany|updateMany)/.test(svc), false);
});
