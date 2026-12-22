import { NotFoundException } from '@nestjs/common';
import { NotificationsService } from './notifications.service';
import { NOTIFICATION_TYPES } from './notifications.contract';

function createMockPrisma() {
  return {
    adminNotification: { create: jest.fn(), findUnique: jest.fn() },
    notificationRecipient: {
      createMany: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      findUnique: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
    },
    user: { findMany: jest.fn() },
  } as any;
}

describe('NotificationsService', () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let service: NotificationsService;

  beforeEach(() => {
    prisma = createMockPrisma();
    service = new NotificationsService(prisma);
  });

  // "notification read/unread is isolated per recipient" (correction pass,
  // item 5)
  it('markRead only ever updates the calling user\'s own recipient row, not any other recipient\'s', async () => {
    prisma.notificationRecipient.findUnique.mockResolvedValue({
      notificationId: 'notif-1',
      userId: 'admin-a',
      isRead: false,
    });
    prisma.notificationRecipient.update.mockResolvedValue({});

    await service.markRead('admin-a', 'notif-1');

    expect(prisma.notificationRecipient.findUnique).toHaveBeenCalledWith({
      where: { notificationId_userId: { notificationId: 'notif-1', userId: 'admin-a' } },
    });
    expect(prisma.notificationRecipient.update).toHaveBeenCalledWith({
      where: { notificationId_userId: { notificationId: 'notif-1', userId: 'admin-a' } },
      data: { isRead: true, readAt: expect.any(Date) },
    });
    // Never touches a row scoped to any other user id.
    expect(prisma.notificationRecipient.update).not.toHaveBeenCalledWith(
      expect.objectContaining({
        where: { notificationId_userId: { notificationId: 'notif-1', userId: 'admin-b' } },
      }),
    );
  });

  // "non-recipient cannot manipulate another notification" (correction
  // pass, item 5) — this is the actual bug fix: setRead() used to `upsert`,
  // which meant a non-recipient calling markRead()/markUnread() with a
  // notification ID they merely knew about would silently CREATE a
  // recipient row for themselves. It must now reject instead.
  it('markRead rejects for a user who is not an actual recipient of the notification, without creating a row for them', async () => {
    prisma.notificationRecipient.findUnique.mockResolvedValue(null);

    await expect(service.markRead('not-a-recipient', 'notif-1')).rejects.toThrow(
      NotFoundException,
    );

    expect(prisma.notificationRecipient.update).not.toHaveBeenCalled();
    // If the old upsert-based bug were still present, this call would
    // either succeed (creating a row) or throw a different error (no
    // `upsert` on this mock) instead of the NotFoundException asserted
    // above — so the assertion above already proves upsert-style
    // "create a row just because I know the ID" behavior is gone.
  });

  it('markUnread rejects the same way for a non-recipient', async () => {
    prisma.notificationRecipient.findUnique.mockResolvedValue(null);

    await expect(service.markUnread('not-a-recipient', 'notif-1')).rejects.toThrow(
      NotFoundException,
    );
    expect(prisma.notificationRecipient.update).not.toHaveBeenCalled();
  });

  it('markAllRead only affects the calling user\'s own existing recipient rows', async () => {
    prisma.notificationRecipient.updateMany.mockResolvedValue({ count: 3 });

    await service.markAllRead('admin-a');

    expect(prisma.notificationRecipient.updateMany).toHaveBeenCalledWith({
      where: { userId: 'admin-a', isRead: false },
      data: { isRead: true, readAt: expect.any(Date) },
    });
  });

  it('findAll only ever queries recipient rows scoped to the requesting user', async () => {
    prisma.notificationRecipient.findMany.mockResolvedValue([]);
    prisma.notificationRecipient.count.mockResolvedValue(0);

    await service.findAll('admin-a', { page: 1, limit: 20 });

    expect(prisma.notificationRecipient.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'admin-a' } }),
    );
  });
});

describe('NotificationsService.create — the checkout 500 regression', () => {
  it('uses the real Prisma delegate (adminNotification) and persists link + dedupeKey; there is NO prisma.notification', async () => {
    const prisma = createMockPrisma();
    expect(prisma.notification).toBeUndefined(); // the old code called this and threw a TypeError on every order
    prisma.adminNotification.create.mockResolvedValue({ id: 'n1', type: 'ORDER_CREATED', message: 'm', relatedId: 'o1', relatedType: 'order', link: '/admin/sales/orders/o1', createdAt: new Date() });
    prisma.notificationRecipient.createMany.mockResolvedValue({ count: 1 });
    const svc = new NotificationsService(prisma);
    await svc.notify({ type: 'ORDER_CREATED', message: 'm', relatedType: 'order', relatedId: 'o1', link: '/admin/sales/orders/o1', userIds: ['u1'], dedupeKey: 'order:o1' });
    expect(prisma.adminNotification.create).toHaveBeenCalledWith({ data: expect.objectContaining({ link: '/admin/sales/orders/o1', dedupeKey: 'order:o1' }) });
    expect(prisma.notificationRecipient.createMany).toHaveBeenCalled();
  });

  it('a repeated dedupeKey (unique violation) returns the existing notification and does NOT fan out again', async () => {
    const prisma = createMockPrisma();
    const { Prisma } = jest.requireActual('@prisma/client');
    prisma.adminNotification.create.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 't' }));
    prisma.adminNotification.findUnique.mockResolvedValue({ id: 'n1', type: NOTIFICATION_TYPES.orderCreated, message: 'm', relatedId: null, relatedType: null, link: null, dedupeKey: 'order:o1', isRead: false, createdAt: new Date() });
    const svc = new NotificationsService(prisma);
    prisma.notificationRecipient.createMany.mockResolvedValue({ count: 1 });
    await expect(svc.notify({ type: NOTIFICATION_TYPES.orderCreated, message: 'm', userIds: ['u1'], dedupeKey: 'order:o1' })).resolves.toMatchObject({ id: 'n1' });
    expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({ data: [{ notificationId: 'n1', userId: 'u1', isRead: false }], skipDuplicates: true });
  });

  it('retry after recipient fan-out failure reuses the notification and completes recipient fan-out', async () => {
    const prisma = createMockPrisma();
    const { Prisma } = jest.requireActual('@prisma/client');
    const existing = { id: 'n1', type: NOTIFICATION_TYPES.orderCreated, message: 'm', relatedId: null, relatedType: null, link: null, dedupeKey: 'order:o1', isRead: false, createdAt: new Date() };
    prisma.adminNotification.create.mockResolvedValue(existing);
    prisma.notificationRecipient.createMany.mockRejectedValueOnce(new Error('temporary db failure')).mockResolvedValueOnce({ count: 1 });
    const svc = new NotificationsService(prisma);

    await expect(svc.create({ type: NOTIFICATION_TYPES.orderCreated, message: 'm', userIds: ['u1'], dedupeKey: 'order:o1' })).rejects.toThrow('temporary db failure');
    prisma.adminNotification.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 't' }));
    prisma.adminNotification.findUnique.mockResolvedValue(existing);
    await expect(svc.create({ type: NOTIFICATION_TYPES.orderCreated, message: 'm', userIds: ['u1'], dedupeKey: 'order:o1' })).resolves.toMatchObject({ id: 'n1' });
    expect(prisma.notificationRecipient.createMany).toHaveBeenCalledTimes(2);
  });

  it('notifyBestEffort NEVER throws: a database failure is logged and null returned (cannot fail a committed order)', async () => {
    const prisma = createMockPrisma();
    prisma.adminNotification.create.mockRejectedValue(new Error('db down'));
    const svc = new NotificationsService(prisma);
    await expect(svc.notifyBestEffort({ type: 'ORDER_CREATED', message: 'm', userIds: ['u1'] })).resolves.toBeNull();
  });

  // Recipients: permission-addressed and unaddressed notifications must reach permission holders
  // (findUsersWithPermission was previously missing, so nobody received them).
  it('create() fans out to holders of the requested permission, de-duplicated', async () => {
    const prisma = createMockPrisma();
    const permissions = {
      findUsersWithPermission: jest.fn().mockResolvedValue([{ id: 'a' }, { id: 'b' }, { id: 'a' }]),
    } as any;
    const svc = new NotificationsService(prisma, permissions);
    prisma.adminNotification.create.mockResolvedValue({
      id: 'n1', type: 'ORDER_CREATED', message: 'New order 1', relatedId: null, relatedType: null, link: null, createdAt: new Date(),
    });
    prisma.notificationRecipient.createMany.mockResolvedValue({ count: 2 });
    await svc.create({ type: 'ORDER_CREATED', message: 'New order 1', permission: 'orders.view' });
    expect(permissions.findUsersWithPermission).toHaveBeenCalledWith('orders.view');
    expect(prisma.notificationRecipient.createMany).toHaveBeenCalledWith({
      data: [
        { notificationId: 'n1', userId: 'a', isRead: false },
        { notificationId: 'n1', userId: 'b', isRead: false },
      ],
      skipDuplicates: true,
    });
  });

  it('create() without permission/userIds defaults to notifications.view holders', async () => {
    const prisma = createMockPrisma();
    const permissions = { findUsersWithPermission: jest.fn().mockResolvedValue([{ id: 'a' }]) } as any;
    const svc = new NotificationsService(prisma, permissions);
    prisma.adminNotification.create.mockResolvedValue({ id: 'n2', type: 'CONTACT_MESSAGE', message: 'm', createdAt: new Date() });
    prisma.notificationRecipient.createMany.mockResolvedValue({ count: 1 });
    await svc.create({ type: 'CONTACT_MESSAGE', message: 'm' });
    expect(permissions.findUsersWithPermission).toHaveBeenCalledWith('notifications.view');
  });
});
