import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  BIKUBUY_PLATFORM_KEY,
  BIKUBUY_PLATFORM_NAME,
  cleanPlatformName,
  normalizePlatformKey,
  normalizePlatformOrderId,
  withOrderIdentity,
} from './order-platform.util';

// PHASE 11EE — read side of the unified platform identity. Also the lookup the next phase's CSV bulk update / delete
// uses to match a file row to an existing order by (platform, platform order id). Read-only: no write happens here.
@Injectable()
export class OrderPlatformService {
  constructor(private readonly prisma: PrismaService) {}

  /** Registered platforms + any legacy third-party source names that have orders but no platform row yet. */
  async list() {
    const [platforms, legacy, bikubuyCount] = await Promise.all([
      this.prisma.orderPlatform.findMany({ orderBy: { name: 'asc' }, include: { _count: { select: { orders: true } } } }),
      this.prisma.order.groupBy({
        by: ['importSource'],
        where: { importSource: { not: null }, deletedAt: null },
        _count: { _all: true },
      }),
      this.prisma.order.count({ where: { importSource: null, platformId: null, deletedAt: null } }),
    ]);
    const rows = new Map<string, any>();
    rows.set(BIKUBUY_PLATFORM_KEY, {
      key: BIKUBUY_PLATFORM_KEY, name: BIKUBUY_PLATFORM_NAME, type: 'OWN_STORE', isSystem: true, registered: false, orderCount: bikubuyCount,
    });
    for (const l of legacy) {
      const key = normalizePlatformKey(l.importSource);
      if (!key) continue;
      const cur = rows.get(key);
      rows.set(key, {
        key, name: cur?.name ?? cleanPlatformName(l.importSource), type: 'MARKETPLACE', isSystem: false, registered: false,
        orderCount: (cur?.orderCount ?? 0) + l._count._all,
      });
    }
    for (const p of platforms) {
      const cur = rows.get(p.key);
      rows.set(p.key, {
        key: p.key, name: p.name, type: p.type, isSystem: p.isSystem, isActive: p.isActive, registered: true,
        orderCount: Math.max(cur?.orderCount ?? 0, p._count.orders),
      });
    }
    return { data: [...rows.values()].sort((a, b) => a.name.localeCompare(b.name)) };
  }

  /** Which order (if any) is platform + platform order id? Deleted orders report only "exists but deleted". */
  async lookup(platform: unknown, platformOrderId: unknown) {
    const key = normalizePlatformKey(platform);
    const orderId = normalizePlatformOrderId(platformOrderId);
    if (!key) throw new BadRequestException('platform is required');
    if (!orderId) throw new BadRequestException('platformOrderId is required');

    const select = {
      id: true, orderNumber: true, externalOrderNumber: true, status: true, paymentStatus: true, deletedAt: true,
      importSource: true, sourceName: true, externalOrderId: true, creationChannel: true, platformId: true, platformOrderId: true,
    } as const;

    let where: any;
    if (key === BIKUBUY_PLATFORM_KEY) {
      where = { importSource: null, platformId: null, orderNumber: orderId };
    } else {
      const row = await this.prisma.orderPlatform.findUnique({ where: { key } });
      const name = row?.name ?? cleanPlatformName(platform);
      where = {
        OR: [
          ...(row ? [{ platformId: row.id, platformOrderId: orderId }] : []),
          { importSource: { equals: name, mode: 'insensitive' }, externalOrderId: orderId },
        ],
      };
    }
    const order: any = await this.prisma.order.findFirst({ where, select });
    if (!order) return { found: false };
    if (order.deletedAt) return { found: true, deleted: true };
    const { deletedAt: _d, ...rest } = order;
    return { found: true, deleted: false, order: withOrderIdentity(rest) };
  }
}
