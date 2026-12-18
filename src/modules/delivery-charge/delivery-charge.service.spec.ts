import { ConflictException } from '@nestjs/common';
import { DeliveryChargeService } from './delivery-charge.service';

describe('DeliveryChargeService — one active charge per checkout area', () => {
  const makeService = (zone: Record<string, any> | null = null) => {
    const prisma = {
      deliveryCharge: {
        findUnique: jest.fn(async () => zone),
        findFirst: jest.fn(async () => null),
        create: jest.fn(async ({ data }: any) => data),
        update: jest.fn(async ({ data }: any) => data),
      },
    } as any;
    return { service: new DeliveryChargeService(prisma), prisma };
  };

  it('rejects creating a second active charge for the same area', async () => {
    const { service, prisma } = makeService();
    prisma.deliveryCharge.findFirst.mockResolvedValueOnce({ id: 'existing' });

    await expect(service.create({ zoneName: 'Inside Dhaka 2', charge: 60, isDhaka: true } as any))
      .rejects.toBeInstanceOf(ConflictException);
    expect(prisma.deliveryCharge.create).not.toHaveBeenCalled();
  });

  it('allows one active charge for each distinct area and keeps inactive alternatives editable', async () => {
    const { service, prisma } = makeService();
    await service.create({ zoneName: 'Outside Dhaka', charge: 120, isDhaka: false } as any);
    await service.create({ zoneName: 'Inactive inside option', charge: 60, isDhaka: true, isActive: false } as any);
    expect(prisma.deliveryCharge.create).toHaveBeenCalledTimes(2);
    expect(prisma.deliveryCharge.findFirst).toHaveBeenCalledTimes(1);
  });

  it('allows an existing active area charge to be edited without changing its category', async () => {
    const { service, prisma } = makeService({ id: 'inside', zoneName: 'Inside Dhaka', charge: 60, isActive: true, isDhaka: true });
    await service.update('inside', { charge: 70 } as any);
    expect(prisma.deliveryCharge.findFirst).not.toHaveBeenCalled();
    expect(prisma.deliveryCharge.update).toHaveBeenCalled();
  });

  it('rejects activating a duplicate category while allowing the duplicate to be deactivated', async () => {
    const zone = { id: 'outside-2', zoneName: 'Outside Dhaka 2', charge: 120, isActive: false, isDhaka: false };
    const { service, prisma } = makeService(zone);
    prisma.deliveryCharge.findFirst.mockResolvedValueOnce({ id: 'outside-1' });
    await expect(service.update(zone.id, { isActive: true } as any)).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.deliveryCharge.update).not.toHaveBeenCalled();
    await service.update(zone.id, { isActive: false } as any);
    expect(prisma.deliveryCharge.update).toHaveBeenCalledWith(expect.objectContaining({ data: { isActive: false } }));
  });
});
