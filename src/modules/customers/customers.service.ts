import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  CustomersError,
  escapeLike,
  getCustomer,
  getCustomerOrders,
  listCustomers,
  type CustomerListQuery,
  type CustomerOrdersQuery,
  type CustomersStore,
} from './customer-orders.core';

// MINI PHASE 00C: counting / history rules live in customer-orders.core.ts (see the rule at its top). This class only plugs Prisma in.
// Visible orders = the same predicate as All Orders (OrdersService.buildListWhere default): deletedAt IS NULL AND offloadedAt IS NULL.
const VISIBLE: Prisma.OrderWhereInput = { deletedAt: null, offloadedAt: null };

@Injectable()
export class CustomersService {
  constructor(private readonly prisma: PrismaService) {}

  findAll(query: CustomerListQuery) {
    return this.run(() => listCustomers(this.store(), query));
  }

  findOne(id: string) {
    return this.run(() => getCustomer(this.store(), id));
  }

  orders(id: string, query: CustomerOrdersQuery) {
    return this.run(() => getCustomerOrders(this.store(), id, query));
  }

  private async run<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof CustomersError) {
        throw e.code === 'NOT_FOUND' ? new NotFoundException(e.message) : new BadRequestException(e.message);
      }
      throw e;
    }
  }

  private store(): CustomersStore {
    const prisma = this.prisma;
    const profileSelect = {
      id: true, name: true, email: true, phone: true, image: true, address: true, isActive: true, createdAt: true, // 00F: image added (existing users.image)
    } satisfies Prisma.UserSelect;

    const searchWhere = (search?: string): Prisma.UserWhereInput =>
      search
        ? {
            OR: [
              { name: { contains: search, mode: 'insensitive' } },
              { email: { contains: search, mode: 'insensitive' } },
              { phone: { contains: search, mode: 'insensitive' } },
            ],
          }
        : {};

    return {
      async findCustomerPage({ search, sortBy, sortOrder, hasOrders, skip, take }) {
        if (sortBy !== 'orderCount' && hasOrders === undefined) {
          // default path: plain indexed query, order counts are fetched afterwards for this page only
          const where: Prisma.UserWhereInput = { role: Role.CUSTOMER, ...searchWhere(search) };
          const orderBy: Prisma.UserOrderByWithRelationInput[] =
            sortBy === 'name' ? [{ name: sortOrder }, { id: 'asc' }] : [{ createdAt: sortOrder }, { id: 'asc' }];
          const [rows, total] = await prisma.$transaction([
            prisma.user.findMany({ where, select: { id: true }, orderBy, skip, take }),
            prisma.user.count({ where }),
          ]);
          return { ids: rows.map((r) => r.id), total };
        }
        // order-count sort / has-orders filter: one SQL statement with a grouped visible-order count (not one query per customer)
        const like = search ? `%${escapeLike(search)}%` : null;
        const searchSql = like
          ? Prisma.sql`AND (u."name" ILIKE ${like} OR u."email" ILIKE ${like} OR COALESCE(u."phone", '') ILIKE ${like})`
          : Prisma.empty;
        const hasSql =
          hasOrders === undefined ? Prisma.empty : hasOrders ? Prisma.sql`AND COALESCE(c.n, 0) > 0` : Prisma.sql`AND COALESCE(c.n, 0) = 0`;
        const dir = sortOrder === 'asc' ? Prisma.sql`ASC` : Prisma.sql`DESC`;
        const orderSql =
          sortBy === 'orderCount'
            ? Prisma.sql`COALESCE(c.n, 0) ${dir}, u."createdAt" DESC, u."id" ASC`
            : sortBy === 'name'
              ? Prisma.sql`u."name" ${dir}, u."id" ASC`
              : Prisma.sql`u."createdAt" ${dir}, u."id" ASC`;
        const rows = await prisma.$queryRaw<Array<{ id: string; total: number }>>(Prisma.sql`
          SELECT u."id" AS id, COUNT(*) OVER()::int AS total
            FROM "users" u
            LEFT JOIN (
              SELECT o."customerId" AS cid, COUNT(*)::int AS n
                FROM "orders" o
               WHERE o."customerId" IS NOT NULL AND o."deletedAt" IS NULL AND o."offloadedAt" IS NULL
               GROUP BY o."customerId"
            ) c ON c.cid = u."id"
           WHERE u."role" = 'CUSTOMER'::"Role" ${searchSql} ${hasSql}
           ORDER BY ${orderSql}
           LIMIT ${take}::int OFFSET ${skip}::int`);
        if (rows.length) return { ids: rows.map((r) => r.id), total: Number(rows[0].total) };
        // empty page: still report the real total (a page beyond the end)
        const [{ total }] = await prisma.$queryRaw<Array<{ total: number }>>(Prisma.sql`
          SELECT COUNT(*)::int AS total
            FROM "users" u
            LEFT JOIN (
              SELECT o."customerId" AS cid, COUNT(*)::int AS n
                FROM "orders" o
               WHERE o."customerId" IS NOT NULL AND o."deletedAt" IS NULL AND o."offloadedAt" IS NULL
               GROUP BY o."customerId"
            ) c ON c.cid = u."id"
           WHERE u."role" = 'CUSTOMER'::"Role" ${searchSql} ${hasSql}`);
        return { ids: [], total: Number(total) };
      },

      loadProfiles(ids) {
        return prisma.user.findMany({ where: { id: { in: ids }, role: Role.CUSTOMER }, select: profileSelect });
      },

      async countByCustomerStatus(ids) {
        const rows = await prisma.order.groupBy({
          by: ['customerId', 'status'],
          where: { ...VISIBLE, customerId: { in: ids } },
          _count: { _all: true },
        });
        return rows.map((r) => ({ customerId: r.customerId as string, status: r.status as string, n: r._count._all }));
      },

      async paidSpendingByCustomer(ids) {
        const rows = await prisma.order.groupBy({
          by: ['customerId'],
          where: { ...VISIBLE, customerId: { in: ids }, paymentStatus: 'PAID' },
          _sum: { total: true },
        });
        return rows.map((r) => ({ customerId: r.customerId as string, amount: Number(r._sum.total ?? 0) }));
      },

      findCustomer(id) {
        return prisma.user.findFirst({ where: { id, role: Role.CUSTOMER }, select: profileSelect });
      },

      async findOrdersPage({ customerId, status, paymentStatus, skip, take }) {
        const where: Prisma.OrderWhereInput = {
          ...VISIBLE,
          customerId, // the real relationship; never name / phone / e-mail text
          ...(status ? { status: status as any } : {}),
          ...(paymentStatus ? { paymentStatus: paymentStatus as any } : {}),
        };
        const [rows, total] = await Promise.all([
          prisma.order.findMany({
            where,
            select: {
              id: true, orderNumber: true, createdAt: true, status: true, paymentStatus: true, total: true,
              courierName: true, courierConsignmentId: true, trackingNumber: true, trackingUrl: true, courierStatus: true,
              payments: { select: { amount: true, status: true } },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip,
            take,
          }),
          prisma.order.count({ where }),
        ]);
        return { rows, total };
      },
    };
  }
}
