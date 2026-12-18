import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PermissionsGuard } from '../../../common/guards/permissions.guard';
import { PERMISSIONS_KEY } from '../../../common/decorators/require-permissions.decorator';
import { OrderCustomerHistoryController } from './customer-order-history.controller';

// Mini Phase 05: the customer order history is as restricted as the order list. These tests run the REAL PermissionsGuard against
// the REAL decorators of the new controller (same helper shape as orders.permissions.spec.ts).
function runGuard(handlerName: string, owned: string[]) {
  const perms: any = { userHasAnyPermission: async (_u: string, keys: string[]) => keys.some((k) => owned.includes(k)) };
  const guard = new PermissionsGuard(new Reflector(), perms);
  const ctx: any = {
    getHandler: () => (OrderCustomerHistoryController.prototype as any)[handlerName],
    getClass: () => OrderCustomerHistoryController,
    switchToHttp: () => ({ getRequest: () => ({ user: { id: 'u1' } }) }),
  };
  return guard.canActivate(ctx);
}

describe('customer order history RBAC (Mini Phase 05)', () => {
  const handlers = ['summary', 'list'];

  it.each(handlers)('%s requires orders.view and nothing weaker', (fn) => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, (OrderCustomerHistoryController.prototype as any)[fn])).toEqual(['orders.view']);
  });

  it.each(handlers)('%s: a user WITHOUT orders.view is refused (403), even holding other order permissions', async (fn) => {
    await expect(runGuard(fn, ['orders.update', 'orders.export', 'orders.print', 'customers.view'])).rejects.toBeInstanceOf(ForbiddenException);
    await expect(runGuard(fn, [])).rejects.toBeInstanceOf(ForbiddenException);
  });

  it.each(handlers)('%s: a user WITH orders.view is allowed', async (fn) => {
    await expect(runGuard(fn, ['orders.view'])).resolves.toBe(true);
  });

  it('is anchored on an order id, so no phone number or customer id is accepted from the URL', () => {
    expect(Reflect.getMetadata('path', (OrderCustomerHistoryController.prototype as any).summary)).toBe(':id/customer-summary');
    expect(Reflect.getMetadata('path', (OrderCustomerHistoryController.prototype as any).list)).toBe(':id/customer-orders');
  });
});
