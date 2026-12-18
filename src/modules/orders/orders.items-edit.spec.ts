/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException } from '@nestjs/common';
import { OrdersService } from './orders.service';

// MOCKED unit tests of the guard clauses that run BEFORE any transaction. The transactional stock/total maths needs a
// real Postgres (see the delivery report) and is NOT proven by these.
function svcWith(order: any) {
  const prisma: any = { $transaction: jest.fn() };
  const svc = new (OrdersService as any)(prisma, {}, {}, {}, {}, {}, { record: jest.fn() }) as OrdersService;
  jest.spyOn(svc, 'findOne').mockResolvedValue(order);
  return { svc, prisma };
}
const dto = { items: [{ productId: 'p1', quantity: 1 }] } as any;

describe('OrdersService.updateItems guards', () => {
  it('rejects non-PENDING orders', async () => {
    const { svc, prisma } = svcWith({ id: 'o', status: 'CONFIRMED', orderNumber: 'X', items: [], payments: [] });
    await expect(svc.updateItems('o', dto, 'a')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('rejects imported orders', async () => {
    const { svc, prisma } = svcWith({ id: 'o', status: 'PENDING', importSource: 'Shop X', orderNumber: 'X', items: [], payments: [] });
    await expect(svc.updateItems('o', dto, 'a')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
  it('rejects the same variation listed twice', async () => {
    const { svc } = svcWith({ id: 'o', status: 'PENDING', orderNumber: 'X', items: [], payments: [] });
    await expect(svc.updateItems('o', { items: [{ productId: 'p', quantity: 1 }, { productId: 'p', quantity: 2 }] } as any, 'a')).rejects.toBeInstanceOf(BadRequestException);
  });
  // 11EG: one delete rule. A third-party (imported) order may be soft-deleted only while Pending-unpaid or Cancelled; any other
  // status (stock-neutral or not) is refused with the rule's message.
  it('remove() refuses an imported order that is neither Pending-unpaid nor Cancelled', async () => {
    const { svc } = svcWith({ id: 'o', status: 'PROCESSING', paymentStatus: 'UNPAID', importSource: 'Shop X', orderNumber: 'X', items: [], payments: [] });
    await expect(svc.remove('o', 'a')).rejects.toBeInstanceOf(BadRequestException);
  });
});
