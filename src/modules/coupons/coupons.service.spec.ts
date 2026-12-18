import { ConflictException } from '@nestjs/common';
import { CouponsService } from './coupons.service';

describe('CouponsService.create — code normalisation', () => {
  const base = { discountType: 'PERCENTAGE', discountValue: 10 } as any;

  function make(existing: unknown = null) {
    const prisma = {
      coupon: {
        findUnique: jest.fn().mockResolvedValue(existing),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 'c1', ...data })),
      },
    };
    return { prisma, service: new CouponsService(prisma as any) };
  }

  it('looks up the UPPER-CASED code before checking for an existing coupon', async () => {
    const { prisma, service } = make();
    await service.create({ ...base, code: 'save10' });
    expect(prisma.coupon.findUnique).toHaveBeenCalledWith({ where: { code: 'SAVE10' } });
    expect(prisma.coupon.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ code: 'SAVE10' }),
      include: { sourceOrder: { select: { orderNumber: true, customerName: true } } },
    });
  });

  it('rejects a lowercase duplicate with ConflictException instead of reaching create()', async () => {
    const { prisma, service } = make({ id: 'x', code: 'SAVE10' });
    await expect(service.create({ ...base, code: 'save10' })).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.coupon.create).not.toHaveBeenCalled();
  });

  it('trims surrounding whitespace the same way order creation does', async () => {
    const { prisma, service } = make();
    await service.create({ ...base, code: '  Save10 ' });
    expect(prisma.coupon.findUnique).toHaveBeenCalledWith({ where: { code: 'SAVE10' } });
  });
});
