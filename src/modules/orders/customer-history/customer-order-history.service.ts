import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { OrdersService } from '../orders.service';
import { withOrderIdentity } from '../platform/order-platform.util';
import {
  CustomerHistoryError,
  getCustomerOrderHistory,
  getCustomerOrderSummary,
  type HistoryAnchor,
  type HistoryQuery,
  type HistoryStore,
  type MatchedOrder,
} from './customer-order-history.core';

/**
 * MINI PHASE 05 - Customer Order History (read-only).
 *
 * Visibility is NOT re-invented here: every query goes through OrdersService.buildListWhere(), the same builder behind
 * GET /orders, so soft-deleted and offloaded orders are excluded exactly as in All Orders (and so any future change to that
 * rule applies to this view automatically). The raw SQL that finds a customer's orders repeats the same two conditions.
 */
@Injectable()
export class OrderCustomerHistoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
  ) {}

  summary(idOrNumber: string) {
    return this.run(() => getCustomerOrderSummary(this.store(), idOrNumber));
  }

  history(idOrNumber: string, query: HistoryQuery) {
    return this.run(() => getCustomerOrderHistory(this.store(), idOrNumber, query));
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof CustomerHistoryError) {
        throw e.code === 'NOT_FOUND' ? new NotFoundException(e.message) : new BadRequestException(e.message);
      }
      throw e;
    }
  }

  private store(): HistoryStore {
    const prisma = this.prisma;
    const orders = this.orders;
    // the shared "live orders only" rule of the All Orders list
    const visible = (): Prisma.OrderWhereInput => orders.buildListWhere();

    return {
      async findAnchor(idOrNumber): Promise<HistoryAnchor | null> {
        // same rule as OrdersService.findOne(): by id or order number, live orders only
        return prisma.order.findFirst({
          where: { AND: [visible(), { OR: [{ id: idOrNumber }, { orderNumber: idOrNumber }] }] },
          select: { id: true, orderNumber: true, customerId: true, customerName: true, customerPhone: true },
        });
      },

      async findMatches({ customerId, phoneKey, limit }): Promise<MatchedOrder[]> {
        // order_phone_key() = migration 20270120010000 (canonical phone, indexed). NULL never equals anything, so an
        // order without a usable phone / account can never be pulled in by the other side being NULL.
        const rows = await prisma.$queryRaw<Array<{ id: string; by_account: boolean; by_phone: boolean }>>(Prisma.sql`
          SELECT o."id" AS id,
                 COALESCE(o."customerId" = ${customerId}::text, false) AS by_account,
                 COALESCE(order_phone_key(o."customerPhone") = ${phoneKey}::text, false) AS by_phone
            FROM "orders" o
           WHERE o."deletedAt" IS NULL
             AND o."offloadedAt" IS NULL
             AND ( o."customerId" = ${customerId}::text
                   OR order_phone_key(o."customerPhone") = ${phoneKey}::text )
           ORDER BY o."createdAt" DESC, o."id" DESC
           LIMIT ${limit}::int`);
        return rows.map((r) => ({ id: r.id, byAccount: !!r.by_account, byPhone: !!r.by_phone }));
      },

      async findPage({ ids, query, skip, take }) {
        const where: Prisma.OrderWhereInput = {
          AND: [
            // status / payment / dates / free-text / platform: the All Orders filter rules (validates the dates too)
            orders.buildListWhere({
              search: query.search,
              status: query.status as any,
              paymentStatus: query.paymentStatus as any,
              dateFrom: query.dateFrom,
              dateTo: query.dateTo,
              platform: query.platform,
            }),
            { id: { in: ids } },
          ],
        };
        const [rows, total] = await Promise.all([
          prisma.order.findMany({
            where,
            select: {
              id: true,
              orderNumber: true,
              createdAt: true,
              status: true,
              paymentStatus: true,
              failedDeliveryStatus: true,
              failedDeliveryUpdatedAt: true,
              total: true,
              customerId: true,
              customerName: true,
              customerPhone: true,
              sourcePlatform: true,
              sourceName: true,
              importSource: true,
              creationChannel: true,
              externalOrderNumber: true,
              externalOrderId: true,
              platformId: true,
              platformOrderId: true,
              _count: { select: { items: true } },
              payments: { select: { gateway: true, status: true } },
            },
            orderBy: orders.buildListOrderBy({ sortBy: query.sortBy, sortOrder: query.sortOrder }),
            skip,
            take,
          }),
          prisma.order.count({ where }),
        ]);
        return {
          rows: rows.map((r: any) =>
            // identity = which platform the order came from; money is a plain number for the client
            withOrderIdentity({ ...r, total: Number(r.total), itemsCount: r._count?.items ?? 0 }),
          ),
          total,
        };
      },

      async countByStatus({ anchorId, customerId, phoneKey }) {
        // EXACT, UNCAPPED totals: one GROUP BY over the whole identity, answered from the same indexes as findMatches
        // (orders.customerId index + orders_customerPhoneKey_idx, combined as a BitmapOr). Nothing is loaded into memory and
        // no id list is built - the 5,000 cap of the detail list does not apply here. Same live-only conditions as everywhere.
        // No usable identity: only the anchor order itself.
        const identity =
          customerId || phoneKey
            ? Prisma.sql`( o."customerId" = ${customerId}::text OR order_phone_key(o."customerPhone") = ${phoneKey}::text )`
            : Prisma.sql`o."id" = ${anchorId}::text`;
        const rows = await prisma.$queryRaw<Array<{ status: string; n: number }>>(Prisma.sql`
          SELECT o."status"::text AS status, COUNT(*)::int AS n
            FROM "orders" o
           WHERE o."deletedAt" IS NULL
             AND o."offloadedAt" IS NULL
             AND ${identity}
           GROUP BY o."status"`);
        return Object.fromEntries(rows.map((r) => [r.status, Number(r.n)]));
      },
    };
  }
}
