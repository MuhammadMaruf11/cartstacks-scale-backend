import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { OrderStatus, PaymentStatus, Role } from '@prisma/client';
import { EXCLUDED_FROM_SALES } from '../orders/order-reporting.constants';

interface DateRange {
  from?: Date;
  to?: Date;
}

@Injectable()
export class ReportsService {
  constructor(
    private readonly prisma: PrismaService,
    // Reused rather than duplicated: order-status breakdown, top-selling
    // products, and low-stock products are already computed correctly on
    // the dashboard, so the reports module calls back into it for those.
    private readonly dashboard: DashboardService,
  ) {}

  private dateFilter(range?: DateRange) {
    if (!range?.from && !range?.to) return undefined;
    return {
      ...(range.from && { gte: range.from }),
      ...(range.to && { lte: range.to }),
    };
  }

  // ---------------------------------------------------------------------
  // Sales Report
  // ---------------------------------------------------------------------
  async getSalesReport(range?: DateRange) {
    const createdAt = this.dateFilter(range);

    const [salesAgg, orderCount, deliveredAgg, cancelledAgg, refundedAgg] = await Promise.all([
      this.prisma.order.aggregate({
        where: { status: { notIn: EXCLUDED_FROM_SALES }, deletedAt: null, ...(createdAt && { createdAt }) },
        _sum: { total: true },
      }),
      this.prisma.order.count({
        where: { status: { notIn: EXCLUDED_FROM_SALES }, deletedAt: null, ...(createdAt && { createdAt }) },
      }),
      this.prisma.order.aggregate({
        where: { status: OrderStatus.COMPLETED, deletedAt: null, ...(createdAt && { createdAt }) },
        _sum: { total: true },
        _count: true,
      }),
      this.prisma.order.aggregate({
        where: { status: OrderStatus.CANCELLED, deletedAt: null, ...(createdAt && { createdAt }) },
        _sum: { total: true },
        _count: true,
      }),
      this.prisma.order.aggregate({
        where: { status: OrderStatus.REFUNDED, deletedAt: null, ...(createdAt && { createdAt }) },
        _sum: { total: true },
        _count: true,
      }),
    ]);

    const totalSales = Number(salesAgg._sum.total ?? 0);

    return {
      totalSales,
      orderCount,
      averageOrderValue: orderCount === 0 ? 0 : Math.round((totalSales / orderCount) * 100) / 100,
      deliveredSales: { amount: Number(deliveredAgg._sum.total ?? 0), count: deliveredAgg._count },
      cancelledSales: { amount: Number(cancelledAgg._sum.total ?? 0), count: cancelledAgg._count },
      refundedAmount: { amount: Number(refundedAgg._sum.total ?? 0), count: refundedAgg._count },
      revenueTrend: await this.dashboard.getRevenueTrend(30, range),
    };
  }

  // ---------------------------------------------------------------------
  // Order Report
  // ---------------------------------------------------------------------
  async getOrderReport() {
    const [byStatus, paymentGrouped, sourceGrouped] = await Promise.all([
      this.dashboard.getOrderStatusBreakdown(),
      this.prisma.order.groupBy({ by: ['paymentStatus'], where: { deletedAt: null }, _count: { _all: true } }),
      this.prisma.order.groupBy({ by: ['sourcePlatform'], where: { deletedAt: null }, _count: { _all: true } }),
    ]);
    // Orders per sales channel; "UNKNOWN" = channel never recorded (orders
    // created before source tracking existed).
    const bySource: Record<string, number> = {};
    for (const row of sourceGrouped) bySource[row.sourcePlatform ?? 'UNKNOWN'] = row._count._all;

    const paymentStatusBreakdown: Record<string, number> = {};
    for (const status of Object.values(PaymentStatus)) paymentStatusBreakdown[status] = 0;
    for (const row of paymentGrouped) paymentStatusBreakdown[row.paymentStatus] = row._count._all;

    return {
      byStatus,
      paymentStatusBreakdown,
      bySource,
      trend: await this.dashboard.getRevenueTrend(30),
    };
  }

  // ---------------------------------------------------------------------
  // Product Report
  // ---------------------------------------------------------------------
  async getProductReport(limit = 10) {
    return {
      bestSelling: await this.dashboard.getTopSellingProducts(limit),
    };
  }

  // ---------------------------------------------------------------------
  // Inventory Report
  // ---------------------------------------------------------------------
  async getInventoryReport() {
    const [lowStock, outOfStockCount, variations] = await Promise.all([
      this.dashboard.getLowStockProducts(20),
      this.prisma.inventory.count({ where: { quantity: { lte: 0 } } }),
      // Stock value = sum(current price * remaining stock) across every
      // variation — the only stock-value figure genuinely derivable from
      // the schema (there's no separate "cost price" field to value at cost).
      // Real stock value at cost: quantity comes from Inventory (the field
      // orders/purchases actually update), valued at each variant's real
      // purchase cost where one is known. ProductVariation.stock is a
      // separate, legacy field the order flow doesn't touch, so it was
      // wrongly used here before — corrected to the authoritative source.
      this.prisma.inventory.findMany({
        select: {
          quantity: true,
          productVariation: { select: { price: true, salePrice: true, purchasePrice: true } },
        },
      }),
      ]);

    const costed = variations.filter((v) => v.productVariation.purchasePrice !== null);
    const missingCost = variations.filter((v) => v.productVariation.purchasePrice === null);
    const stockValueAtCost = costed.reduce((sum, v) => sum + Number(v.productVariation.purchasePrice) * v.quantity, 0);
    const unitsMissingPurchaseCost = missingCost.reduce((sum, v) => sum + v.quantity, 0);

    const recentLedger = await this.prisma.stockLedger.findMany({
      take: 20,
      orderBy: { createdAt: 'desc' },
      include: {
        inventory: {
          include: {
            productVariation: { include: { product: { select: { name: true } } } },
          },
        },
      },
    });

    return {
      lowStock,
      outOfStockCount,
      stockValuation: {
        atCost: Math.round(stockValueAtCost * 100) / 100,
        basis: 'purchase_price_only',
        costedUnits: costed.reduce((sum, v) => sum + v.quantity, 0),
        unitsMissingPurchaseCost,
      },
      recentStockMovements: recentLedger.map((l) => ({
        id: l.id,
        productName: l.inventory.productVariation.product.name,
        type: l.type,
        quantity: l.quantity,
        reason: l.reason,
        createdAt: l.createdAt,
      })),
    };
  }

  // ---------------------------------------------------------------------
  // Customer Report
  // ---------------------------------------------------------------------
  async getCustomerReport(range?: DateRange) {
    const createdAt = this.dateFilter(range);

    const [totalCustomers, newCustomers, topByValue] = await Promise.all([
      this.prisma.user.count({ where: { role: Role.CUSTOMER } }),
      this.prisma.user.count({ where: { role: Role.CUSTOMER, ...(createdAt && { createdAt }) } }),
      this.prisma.order.groupBy({
        by: ['customerId'],
        where: { customerId: { not: null }, deletedAt: null, status: { notIn: EXCLUDED_FROM_SALES }, ...(createdAt && { createdAt }) },
        _sum: { total: true },
        _count: true,
        orderBy: { _sum: { total: 'desc' } },
        take: 10,
      }),
    ]);

    const customers = await this.prisma.user.findMany({
      where: { id: { in: topByValue.map((t) => t.customerId!) } },
      select: { id: true, name: true, email: true },
    });
    const byId = new Map(customers.map((c) => [c.id, c]));

    return {
      totalCustomers,
      newCustomers,
      topCustomers: topByValue.map((t) => ({
        customerId: t.customerId,
        name: byId.get(t.customerId!)?.name ?? 'Unknown',
        email: byId.get(t.customerId!)?.email,
        totalSpent: Number(t._sum.total ?? 0),
        orderCount: t._count,
      })),
    };
  }

  // ---------------------------------------------------------------------
  // Purchase Report
  // ---------------------------------------------------------------------
  async getPurchaseReport(range?: DateRange) {
    const createdAt = this.dateFilter(range);

    const [purchases, totalAgg] = await Promise.all([
      this.prisma.purchase.findMany({
        where: createdAt ? { createdAt } : undefined,
        include: {
          items: {
            include: { productVariation: { include: { product: { select: { name: true } } } } },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: 50,
      }),
      this.prisma.purchase.aggregate({
        where: createdAt ? { createdAt } : undefined,
        _sum: { totalAmount: true },
        _count: true,
      }),
    ]);

    return {
      totalPurchaseAmount: Number(totalAgg._sum.totalAmount ?? 0),
      purchaseCount: totalAgg._count,
      purchasesReturned: purchases.length,
      purchasesComplete: purchases.length === totalAgg._count,
      purchases: purchases.map((p) => ({
        id: p.id,
        purchaseNumber: p.purchaseNumber,
        supplierName: p.supplierName,
        totalAmount: Number(p.totalAmount),
        createdAt: p.createdAt,
        items: p.items.map((i) => ({
          productName: i.productVariation.product.name,
          quantity: i.quantity,
          purchasePrice: Number(i.purchasePrice),
          lineTotal: Number(i.lineTotal),
        })),
      })),
    };
  }
}
