// Unit test of the guard's any-of / all-of semantics with a fake PermissionsService (no database).
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from './permissions.guard';
import { RequireAllPermissions, RequirePermissions } from '../decorators/require-permissions.decorator';

class AnyRoute { @RequirePermissions('a', 'b') handler() { return 1; } }
class AllRoute { @RequireAllPermissions('view_audit', 'send') handler() { return 1; } }
class NoRoute { handler() { return 1; } }

const ctx = (cls: any, user: any): ExecutionContext =>
  ({
    getHandler: () => cls.prototype.handler,
    getClass: () => cls,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  }) as any;

const guardFor = (granted: string[]) => {
  const permissions: any = { userHasAnyPermission: jest.fn((_id: string, keys: string[]) => Promise.resolve(keys.some((k) => granted.includes(k)))) };
  return { guard: new PermissionsGuard(new Reflector(), permissions), permissions };
};

describe('PermissionsGuard', () => {
  it('@RequirePermissions keeps ANY-of semantics', async () => {
    expect(await guardFor(['b']).guard.canActivate(ctx(AnyRoute, { id: 'u1' }))).toBe(true);
    await expect(guardFor(['z']).guard.canActivate(ctx(AnyRoute, { id: 'u1' }))).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('@RequireAllPermissions needs EVERY listed permission', async () => {
    expect(await guardFor(['view_audit', 'send']).guard.canActivate(ctx(AllRoute, { id: 'u1' }))).toBe(true);
    await expect(guardFor(['view_audit']).guard.canActivate(ctx(AllRoute, { id: 'u1' }))).rejects.toThrow('missing [send]');
    await expect(guardFor(['send']).guard.canActivate(ctx(AllRoute, { id: 'u1' }))).rejects.toThrow('missing [view_audit]');
    await expect(guardFor([]).guard.canActivate(ctx(AllRoute, { id: 'u1' }))).rejects.toBeInstanceOf(ForbiddenException);
  });
  it('no decorator: allowed; decorator but no user: refused', async () => {
    expect(await guardFor([]).guard.canActivate(ctx(NoRoute, undefined))).toBe(true);
    await expect(guardFor(['view_audit', 'send']).guard.canActivate(ctx(AllRoute, undefined))).rejects.toBeInstanceOf(ForbiddenException);
  });
});
