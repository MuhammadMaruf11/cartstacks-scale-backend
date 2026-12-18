import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../common/guards/permissions.guard';
import { CustomersController } from './customers.controller';

// Mini Phase 00C: runs the REAL PermissionsGuard against the REAL decorators of CustomersController.
function runGuard(handlerName: string, owned: string[]) {
  const perms: any = { userHasAnyPermission: async (_u: string, keys: string[]) => keys.some((k) => owned.includes(k)) };
  const guard = new PermissionsGuard(new Reflector(), perms);
  const ctx: any = {
    getHandler: () => (CustomersController.prototype as any)[handlerName],
    getClass: () => CustomersController,
    switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1' } }) }),
  };
  return guard.canActivate(ctx);
}

describe('customers RBAC (Mini Phase 00C)', () => {
  it.each(['findAll', 'findOne'])('%s needs customers.view', async (fn) => {
    await expect(runGuard(fn, ['orders.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(fn, [])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(fn, ['customers.view'])).resolves.toBe(true);
  });

  it('order history needs BOTH customers.view and orders.view', async () => {
    await expect(runGuard('orders', ['customers.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard('orders', ['orders.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard('orders', [])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard('orders', ['customers.view', 'orders.view'])).resolves.toBe(true);
  });
});
