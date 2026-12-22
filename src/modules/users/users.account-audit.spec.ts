import { Role } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { captureLogs } from '../../common/testing/capture-logs';
import { UsersService } from './users.service';
import { AuditLogService } from '../rbac/audit-log.service';

const captured = captureLogs();

// V1.1.0 Task 04 - account-management audit. Runs the REAL UsersService and the REAL AuditLogService against in-memory fakes.
type U = { id: string; name: string; email: string; phone: string | null; address: string | null; role: string; isActive: boolean; passwordHash: string };

function make(opts: { withAudit?: boolean; auditFails?: boolean } = {}) {
  const users: Record<string, U> = {
    t1: { id: 't1', name: 'Target', email: 'target@example.com', phone: '0170000000', address: 'Road 1', role: 'STAFF', isActive: true, passwordHash: 'stub-hash:old-pass' },
    off: { id: 'off', name: 'Off', email: 'off@example.com', phone: null, address: null, role: 'STAFF', isActive: false, passwordHash: 'x' },
  };
  const safe = (u: U) => { const rest: Partial<U> = { ...u }; delete rest.passwordHash; return rest; };
  const stored: any[] = [];
  const prisma: any = {
    user: {
      findUnique: jest.fn(async ({ where }: any) => { await Promise.resolve();
        const u = where.id ? users[where.id] : Object.values(users).find((x) => x.email === where.email);
        return u ? (u as any) : null;
      }),
      create: jest.fn(async ({ data }: any) => { await Promise.resolve(); const u = { id: 'new1', phone: null, address: null, isActive: true, ...data } as U; users[u.id] = u; return safe(u); }),
      update: jest.fn(async ({ where, data }: any) => { await Promise.resolve(); if (!users[where.id]) throw new Error('P2025 record not found'); Object.assign(users[where.id], data); return safe(users[where.id]); }),
    },
    refreshToken: { updateMany: jest.fn(() => Promise.resolve(({ count: 1 }))) },
    auditLog: { create: jest.fn(async ({ data }: any) => { await Promise.resolve(); if (opts.auditFails) throw new Error('audit db down'); stored.push(data); return data; }) },
  };
  // findUnique with `select` must hide passwordHash like Prisma would
  const rawFind = prisma.user.findUnique;
  prisma.user.findUnique = jest.fn(async (args: any) => { const u = await rawFind(args); return u && args.select ? safe(u) : u; });
  const audit = opts.withAudit === false ? undefined : new AuditLogService(prisma);
  const service = new UsersService(prisma, {} as any, {} as any, audit);
  return { service, prisma, stored, users };
}

describe('account audit - create', () => {
  it('records actor, action, resource and masked/limited metadata', async () => {
    const { service, stored } = make();
    await service.create({ name: 'New Admin', email: 'new@example.com', password: 'S3cret!!', role: Role.ADMIN }, 'actor-1');
    expect(stored).toHaveLength(1);
    expect(stored[0].actorId).toBe('actor-1');
    expect(stored[0].action).toBe('account.create');
    expect(stored[0].module).toBe('accounts');
    expect(stored[0].entityId).toBe('new1');
    expect(stored[0].after.role).toBe('ADMIN');
    expect(stored[0].after.emailMasked).toBe('n***@example.com');
    const json = JSON.stringify(stored[0]);
    expect(json.includes('S3cret!!')).toBe(false);
    expect(json.includes('passwordHash')).toBe(false);
    expect(json.includes('new@example.com')).toBe(false);
  });
  it('actor can never come from the request payload', async () => {
    const { service, stored } = make();
    await service.create({ name: 'N', email: 'n@example.com', password: 'abcdef', actorId: 'forged', actor: 'forged' } as any, 'real-actor');
    expect(stored[0].actorId).toBe('real-actor');
  });
  it('a failed create (duplicate email) writes no audit row', async () => {
    const { service, stored } = make();
    let err: any = null;
    try { await service.create({ name: 'Dup', email: 'target@example.com', password: 'abcdef' }, 'a'); } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(stored).toHaveLength(0);
  });
});

describe('account audit - update / deactivate', () => {
  it('records before/after for role + isActive and only field NAMES for PII', async () => {
    const { service, stored } = make();
    await service.update('t1', { role: Role.ADMIN, isActive: false, phone: '0199999999' }, 'actor-1');
    expect(stored).toHaveLength(1);
    const e = stored[0];
    expect(e.action).toBe('account.update');
    expect(e.entityId).toBe('t1');
    expect(e.before.role).toBe('STAFF');
    expect(e.after.role).toBe('ADMIN');
    expect(e.after.changedFields).toContain('phone');
    const json = JSON.stringify(e);
    expect(json.includes('0199999999')).toBe(false);
    expect(json.includes('0170000000')).toBe(false);
  });
  it('a no-op update does not create a duplicate/empty audit row', async () => {
    const { service, stored } = make();
    await service.update('t1', { name: 'Target', role: Role.STAFF }, 'actor-1');
    expect(stored).toHaveLength(0);
  });
  it('update of a missing user fails as before and records nothing', async () => {
    const { service, stored } = make();
    let err: any = null;
    try { await service.update('nope', { name: 'x' }, 'a'); } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(stored).toHaveLength(0);
  });
  it('a failing business write is not recorded as success', async () => {
    const { service, stored, prisma } = make();
    prisma.user.update.mockImplementation(async () => { await Promise.resolve(); throw new Error('db error'); });
    let err: any = null;
    try { await service.update('t1', { role: Role.ADMIN }, 'a'); } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(stored).toHaveLength(0);
  });
  it('remove (soft delete) records account.deactivate once; an already inactive account records nothing', async () => {
    const { service, stored } = make();
    const r: any = await service.remove('t1', 'actor-1');
    expect(r.isActive).toBe(false);
    expect(stored).toHaveLength(1);
    expect(stored[0].action).toBe('account.deactivate');
    expect(stored[0].before.isActive).toBe(true);
    expect(stored[0].after.isActive).toBe(false);
    await service.remove('off', 'actor-1');
    expect(stored).toHaveLength(1);
  });
  it('remove of an unknown user still throws NotFound and records nothing', async () => {
    const { service, stored } = make();
    let err: any = null;
    try { await service.remove('nope', 'a'); } catch (e) { err = e; }
    expect(err instanceof NotFoundException).toBe(true);
    expect(stored).toHaveLength(0);
  });
});

describe('account audit - password change', () => {
  it('success: audited without any password value; sessions revoked as before', async () => {
    const { users, service, stored, prisma } = make();
    users.t1.passwordHash = await bcrypt.hash('old-pass', 4);
    const r: any = await service.changePassword('t1', { currentPassword: 'old-pass', newPassword: 'brand-new-pass' });
    expect(r.success).toBe(true);
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledTimes(1);
    expect(stored).toHaveLength(1);
    expect(stored[0].action).toBe('account.password_change');
    expect(stored[0].actorId).toBe('t1');
    expect(stored[0].after.outcome).toBe('SUCCESS');
    const json = JSON.stringify(stored[0]);
    expect(json.includes('old-pass')).toBe(false);
    expect(json.includes('brand-new-pass')).toBe(false);
    expect(json.includes('stub-hash')).toBe(false);
  });
  it('wrong current password: still Unauthorized, recorded as FAILED (never as success), nothing revoked', async () => {
    const { service, stored, prisma } = make();
    let err: any = null;
    try { await service.changePassword('t1', { currentPassword: 'WRONG', newPassword: 'x-new-pass' }); } catch (e) { err = e; }
    expect(err instanceof UnauthorizedException).toBe(true);
    expect(stored).toHaveLength(1);
    expect(stored[0].action).toBe('account.password_change_failed');
    expect(stored[0].after.outcome).toBe('FAILED');
    expect(prisma.refreshToken.updateMany).toHaveBeenCalledTimes(0);
    expect(JSON.stringify(stored[0]).includes('WRONG')).toBe(false);
  });
});

describe('account audit - failure handling', () => {
  it('audit persistence failure does not fail (or hide) the business operation, and is logged', async () => {
    captured.errors.length = 0;
    const { service, users } = make({ auditFails: true });
    users.t1.passwordHash = await bcrypt.hash('old-pass', 4);
    const created: any = await service.create({ name: 'N', email: 'n@example.com', password: 'abcdef' }, 'a');
    expect(created.id).toBe('new1');
    expect(users['new1']).toBeDefined();
    const r: any = await service.changePassword('t1', { currentPassword: 'old-pass', newPassword: 'another-pass' });
    expect(r.success).toBe(true);
    expect(captured.errors.length).toBeGreaterThan(0);
  });
  it('without an AuditLogService (legacy 3-arg construction) everything works unchanged', async () => {
    const { service } = make({ withAudit: false });
    const u: any = await service.update('t1', { name: 'Renamed' });
    expect(u.name).toBe('Renamed');
  });
});

describe('AuditLogService.record redaction (shared by every producer)', () => {
  function svc() {
    const stored: any[] = [];
    const prisma: any = { auditLog: { create: jest.fn(async ({ data }: any) => { await Promise.resolve(); stored.push(data); }) } };
    return { audit: new AuditLogService(prisma), stored };
  }
  it('masks credential-like keys deeply, keeps everything else, and does not mutate the caller object', async () => {
    const { audit, stored } = svc();
    const before = { role: 'STAFF', passwordHash: 'abc', nested: { refreshToken: 't', list: [{ apiKey: 'k', ok: 1 }] } };
    await audit.record({ actorId: 'a', action: 'x.y', module: 'm', entityId: 'e', before, after: { accessToken: 'tok', total: 5 } });
    expect(stored[0].before.passwordHash).toBe('[REDACTED]');
    expect(stored[0].before.nested.refreshToken).toBe('[REDACTED]');
    expect(stored[0].before.nested.list[0].apiKey).toBe('[REDACTED]');
    expect(stored[0].before.nested.list[0].ok).toBe(1);
    expect(stored[0].before.role).toBe('STAFF');
    expect(stored[0].after.total).toBe(5);
    expect(before.passwordHash).toBe('abc');
  });
  it('existing payload shapes (status, money, arrays, null/undefined) are stored unchanged', async () => {
    const { audit, stored } = svc();
    const payload = { status: 'CONFIRMED', total: 120.5, items: [{ sku: 'A', qty: 2 }], source: { via: 'BULK_ACTION', runId: 'r1' }, note: null };
    await audit.record({ actorId: null, action: 'order.status', module: 'orders', entityId: 'o1', before: payload, after: undefined });
    expect(stored[0].before).toEqual(payload);
    expect(stored[0].after).toBeUndefined();
    expect(stored[0].actorId).toBeNull();
  });
  it('a persistence error still propagates from record() itself (callers keep their existing try/catch policy)', async () => {
    const prisma: any = { auditLog: { create: jest.fn(async () => { await Promise.resolve(); throw new Error('boom'); }) } };
    let err: any = null;
    try { await new AuditLogService(prisma).record({ actorId: 'a', action: 'a', module: 'm' }); } catch (e) { err = e; }
    expect(err).toBeTruthy();
  });
});
