import { buildVariantLabel } from '../attributes/attribute-engine.util';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { OrderStatus, Prisma, Role } from '@prisma/client';
import { EXCLUDED_FROM_SALES, EXCLUDED_PAYMENT_FROM_BEST_SELLING } from '../orders/order-reporting.constants';

@Injectable()
export class DashboardService {
  constructor(private readonly prisma: PrismaService) {}

  async getOverview() {
    const [salesAgg, totalOrders, totalProducts, registeredCustomers] =
      await Promise.all([
        this.prisma.order.aggregate({
          where: { status: { notIn: EXCLUDED_FROM_SALES }, deletedAt: null },
          _sum: { total: true },
        }),
        this.prisma.order.count({
          where: { status: { notIn: EXCLUDED_FROM_SALES }, deletedAt: null },
        }),
        this.prisma.product.count({ where: { isActive: true } }),
        this.prisma.user.count({ where: { role: Role.CUSTOMER } }),
      ]);

    return {
      totalSales: Number(salesAgg._sum.total ?? 0),
      totalOrders,
      totalProducts,
      totalCustomers: registeredCustomers,
    };
  }

  async getRecentOrders(limit = 10) {
    return this.prisma.order.findMany({
      where: { deletedAt: null },
      take: limit,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        orderNumber: true,
        customerName: true,
        status: true,
        paymentStatus: true,
        total: true,
        createdAt: true,
      },
    });
  }

  async getLowStockProducts(limit = 10) {
    const rows = await this.prisma.inventory.findMany({
      where: { quantity: { gt: 0 } },
      include: {
        productVariation: {
          include: {
            product: { select: { id: true, name: true, thumbnail: true } },
            attributeValues: {
              include: {
                option: { select: { label: true } },
                attribute: { select: { name: true, sortOrder: true } },
              },
            },
          },
        },
      },
      orderBy: { quantity: 'asc' },
      take: limit * 3, // over-fetch since threshold comparison happens in JS below
    });

    return rows
      .filter((r) => r.quantity <= r.lowStockThreshold)
      .slice(0, limit)
      .map((r) => ({
        inventoryId: r.id,
        productName: r.productVariation.product.name,
        variant: buildVariantLabel(r.productVariation.attributeValues),
        stockLeft: r.quantity,
        threshold: r.lowStockThreshold,
      }));
  }

  async getOrderStatusBreakdown() {
    const grouped = await this.prisma.order.groupBy({
      by: ['status'],
      where: { deletedAt: null },
      _count: { _all: true },
    });
    const breakdown: Record<string, number> = {};
    for (const status of Object.values(OrderStatus)) breakdown[status] = 0;
    for (const row of grouped) breakdown[row.status] = row._count._all;
    return breakdown;
  }

  // Daily revenue for the last N days.
  // FIX: Cast "status" to text ("status"::text) so PostgreSQL can safely execute NOT IN comparison.
  async getRevenueTrend(days = 30, range?: { from?: Date; to?: Date }) {
    const period = range && (range.from || range.to)
      ? Prisma.sql`${range.from ? Prisma.sql`"createdAt" >= ${range.from}` : Prisma.empty}${range.from && range.to ? Prisma.sql` AND ` : Prisma.empty}${range.to ? Prisma.sql`"createdAt" <= ${range.to}` : Prisma.empty}`
      : Prisma.sql`"createdAt" >= ${new Date(Date.now() - days * 86_400_000)} AND "createdAt" <= ${new Date()}`;
    const rows = await this.prisma.$queryRaw<
      { day: Date; revenue: string; orders: bigint }[]
    >`
      SELECT date_trunc('day', "createdAt") AS day,
             COALESCE(SUM("total"), 0) AS revenue,
             COUNT(*) AS orders
      FROM "orders"
      WHERE ${period}
        AND "deletedAt" IS NULL
        AND "status"::text NOT IN (${Prisma.join(EXCLUDED_FROM_SALES)})
      GROUP BY day
      ORDER BY day ASC;
    `;

    return rows.map((r) => ({
      date: r.day,
      revenue: Number(r.revenue),
      orders: Number(r.orders),
    }));
  }

  async getVisitorAnalytics() {
    const now = new Date();
    const dayAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const twoDaysAgo = new Date(now.getTime() - 48 * 60 * 60 * 1000);
    const weekAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const twoWeeksAgo = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
    const monthAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const twoMonthsAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

    const count = (gte: Date, lt?: Date) =>
      this.prisma.pageViewEvent.count({
        where: { createdAt: { gte, ...(lt && { lt }) } },
      });

    const pctChange = (current: number, previous: number) =>
      previous === 0
        ? current > 0
          ? 100
          : 0
        : Math.round(((current - previous) / previous) * 1000) / 10;

    const [
      dayVisitors,
      prevDayVisitors,
      weekVisitors,
      prevWeekVisitors,
      monthVisitors,
      prevMonthVisitors,
    ] = await Promise.all([
      count(dayAgo),
      count(twoDaysAgo, dayAgo),
      count(weekAgo),
      count(twoWeeksAgo, weekAgo),
      count(monthAgo),
      count(twoMonthsAgo, monthAgo),
    ]);

    return {
      last_day: {
        pageViews: dayVisitors,
        changePercent: pctChange(dayVisitors, prevDayVisitors),
      },
      last_week: {
        pageViews: weekVisitors,
        changePercent: pctChange(weekVisitors, prevWeekVisitors),
      },
      last_month: {
        pageViews: monthVisitors,
        changePercent: pctChange(monthVisitors, prevMonthVisitors),
      },
    };
  }

  async getTopViewedProducts(limit = 5) {
    const products = await this.prisma.product.findMany({
      select: { id: true, name: true, slug: true },
      take: 200,
    });

    const results = await Promise.all(
      products.map(async (p) => {
        const [views, orderItemCount] = await Promise.all([
          this.prisma.pageViewEvent.count({
            where: { path: { contains: p.slug } },
          }),
          this.prisma.orderItem.count({ where: { productId: p.id } }),
        ]);
        return {
          productId: p.id,
          productName: p.name,
          views,
          orders: orderItemCount,
          conversionRate:
            views === 0 ? 0 : Math.round((orderItemCount / views) * 1000) / 10,
        };
      }),
    );

    return results
      .filter((r) => r.views > 0)
      .sort((a, b) => b.views - a.views)
      .slice(0, limit);
  }

  async getTopSellingProducts(limit = 5) {
    const grouped = await this.prisma.orderItem.groupBy({
      by: ['productId'],
      where: {
        order: {
          deletedAt: null,
          status: { notIn: EXCLUDED_FROM_SALES },
          paymentStatus: { notIn: EXCLUDED_PAYMENT_FROM_BEST_SELLING },
        },
      },
      _sum: { quantity: true, lineTotal: true },
      orderBy: { _sum: { quantity: 'desc' } },
      take: limit,
    });

    const products = await this.prisma.product.findMany({
      where: { id: { in: grouped.map((g) => g.productId) } },
      select: { id: true, name: true, thumbnail: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    return grouped.map((g) => ({
      productId: g.productId,
      name: byId.get(g.productId)?.name ?? 'Unknown product',
      totalSold: g._sum.quantity ?? 0,
      revenue: Number(g._sum.lineTotal ?? 0),
    }));
  }
}
