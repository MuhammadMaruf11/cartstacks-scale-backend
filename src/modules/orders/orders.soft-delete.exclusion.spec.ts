/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException } from '@nestjs/common';
import { DashboardService } from '../dashboard/dashboard.service';
import { ReportsService } from '../reports/reports.service';
import { AccountingService } from '../accounting/accounting.service';
import { InvoicesService } from '../invoices/invoices.service';
import { OrdersBulkService } from './orders-bulk.service';
import { lockOrder } from '../payments/payment-ledger.tx';

// PHASE 11ED-A — deleted orders are out of dashboards, reports, accounting order ledgers, invoices lists, bulk actions and
// the payment ledger lock. MOCKED with recording fakes: proves the filters/guards are present, not PostgreSQL results.
const wheres = (calls: any[]) => calls.map((c) => JSON.stringify(c.where ?? c));

describe('dashboard / reports exclude deleted orders (11ED-A)', () => {
  function fakePrisma(rec: any[]) {
    const r = (v: any) => async (a: any) => (rec.push(a), v);
    return {
      order: { aggregate: r({ _sum: { total: 0 }, _count: 0 }), count: r(0), findMany: r([]), groupBy: r([]) },
      orderItem: { groupBy: r([]) },
      product: { count: r(0), findMany: r([]) },
      user: { count: r(0), findMany: r([]) },
      $queryRaw: async (strings: any) => (rec.push({ raw: Array.isArray(strings) ? strings.join('?') : String(strings?.sql ?? strings) }), []),
    } as any;
  }

  it('DashboardService: overview, recent orders, status breakdown, revenue trend and top sellers all filter deletedAt', async () => {
    const rec: any[] = [];
    const d = new DashboardService(fakePrisma(rec));
    await d.getOverview();
    await d.getRecentOrders(5);
    await d.getOrderStatusBreakdown();
    await d.getRevenueTrend(7);
    await d.getTopSellingProducts(3);
    const orderQueries = rec.filter((a) => a.where || a.raw);
    const text = orderQueries.map((a) => (a.raw ? a.raw : JSON.stringify(a.where)));
    // products.count has no order filter; every order/orderItem/raw query must carry the deleted filter
    const needing = text.filter((t) => !t.includes('isActive') && !t.includes('"in":[]') && !t.includes('"role"'));
    expect(needing.length).toBe(6);
    for (const t of needing) expect(t.includes('"deletedAt":null') || t.includes('"deletedAt" IS NULL')).toBe(true);
  });

  it('ReportsService: sales, order and customer reports filter deletedAt on every order aggregate', async () => {
    const rec: any[] = [];
    const p = fakePrisma(rec);
    const r = new ReportsService(p, new DashboardService(p));
    await r.getSalesReport();
    await r.getOrderReport().catch(() => undefined);
    await r.getCustomerReport().catch(() => undefined);
    for (const a of rec.filter((x) => x.where && !('role' in x.where) && !('isActive' in x.where) && !('id' in x.where))) {
      expect(JSON.stringify(a.where)).toContain('"deletedAt":null');
    }
    const grouped = rec.filter((a) => a.by);
    expect(grouped.length).toBeGreaterThan(0);
    for (const g of grouped) expect(JSON.stringify(g.where)).toContain('"deletedAt":null');
  });
});

describe('accounting order ledger excludes deleted orders; cash facts stay untouched (11ED-A)', () => {
  it('sales() and the collections/outstanding ledger carry o."deletedAt" IS NULL; payment transactions are not filtered', async () => {
    const sql: string[] = [];
    const prisma: any = {
      $queryRaw: async (q: any) => (sql.push(String(q?.sql ?? q)), []),
      payment: { findMany: async (a: any) => (sql.push('PAYMENT:' + JSON.stringify(a.where)), []), count: async () => 0 },
    };
    const acc = new AccountingService(prisma, { totalsByMethod: async () => [] } as any);
    await acc.sales();
    await acc.collections({} as any);
    await acc.transactions({} as any);
    const orderSql = sql.filter((s) => !s.startsWith('PAYMENT:'));
    expect(orderSql.length).toBeGreaterThanOrEqual(2);
    for (const s of orderSql) expect(s).toContain('"deletedAt" IS NULL');
    // money actually received is a ledger fact: payment transactions are NOT hidden by an order's soft delete
    expect(sql.find((s) => s.startsWith('PAYMENT:'))).not.toContain('deletedAt');
  });
});

describe('invoices of deleted orders (11ED-A)', () => {
  it('no new invoice is issued for a deleted order (409), an existing invoice is still returned untouched', async () => {
    let created = 0;
    const base: any = { id: 'o1', status: 'CONFIRMED', items: [], coupon: null, deletedAt: new Date() };
    const prisma = (invoice: any): any => ({
      order: { findUnique: async () => ({ ...base, invoice }) },
      invoice: { createMany: async () => (created++, { count: 0 }), findUnique: async () => null },
      $transaction: async () => (created++, {}),
    });
    await expect(new InvoicesService(prisma(null)).issueForOrder('o1')).rejects.toBeInstanceOf(ConflictException);
    expect(created).toBe(0);
    const existing = { id: 'inv1' };
    await expect(new InvoicesService(prisma(existing)).issueForOrder('o1')).resolves.toBe(existing);
  });

  it('the admin invoice list excludes deleted orders and an invoice of a deleted order cannot be edited', async () => {
    const calls: any[] = [];
    let updated = 0;
    const prisma: any = {
      invoice: {
        findMany: async (a: any) => (calls.push(a), []),
        count: async (a: any) => (calls.push(a), 0),
        findFirst: async () => ({ id: 'inv1', order: { deletedAt: new Date() } }),
        update: async () => (updated++, {}),
      },
    };
    const s = new InvoicesService(prisma);
    await s.findAll();
    for (const c of calls) expect(JSON.stringify(c.where)).toContain('"deletedAt":null');
    await expect(s.update('inv1', { pdfUrl: 'x' } as any)).rejects.toBeInstanceOf(ConflictException);
    expect(updated).toBe(0);
  });

  it('a customer cannot fetch the invoice of a deleted order', async () => {
    const wheresSeen: any[] = [];
    const prisma: any = {
      invoice: { findFirst: async (a: any) => (wheresSeen.push(a.where), null) },
      order: { findFirst: async (a: any) => (wheresSeen.push(a.where), null) },
    };
    await expect(new InvoicesService(prisma).findMyInvoiceByOrder('c1', 'o1')).rejects.toBeDefined();
    for (const w of wheresSeen) expect(JSON.stringify(w)).toContain('"deletedAt":null');
  });
});

describe('payment ledger lock refuses deleted orders (11ED-A)', () => {
  const tx = (row: any): any => ({ $queryRaw: async () => [{ id: 'o1' }], order: { findUnique: async () => row } });

  it('lockOrder throws 409 for a soft-deleted order, so /payments and PATCH payment-status both stop before any write', async () => {
    await expect(lockOrder(tx({ id: 'o1', orderNumber: 'BK-1', deletedAt: new Date() }), 'o1')).rejects.toBeInstanceOf(ConflictException);
  });

  it('lockOrder still returns a live order and null for a missing one', async () => {
    const live = { id: 'o1', orderNumber: 'BK-1', deletedAt: null };
    await expect(lockOrder(tx(live), 'o1')).resolves.toBe(live);
    await expect(lockOrder(tx(null), 'o1')).resolves.toBeNull();
  });
});

describe('bulk actions skip deleted orders (11ED-A)', () => {
  it('the bulk lookup only loads live orders, so a deleted id reports "Order not found" and updateStatus is never called', async () => {
    const seen: any[] = [];
    const prisma: any = { order: { findMany: async (a: any) => (seen.push(a), []) } };
    const orders: any = { updateStatus: jest.fn() };
    const perms: any = { userHasPermission: async () => true };
    const svc: any = new (OrdersBulkService as any)(prisma, orders, perms, { record: async () => undefined });
    const res: any = await svc.advanceStatus({ ids: ['o1'], status: 'CANCELLED' } as any, 'admin1');
    expect(JSON.stringify(seen[0]?.where)).toContain('"deletedAt":null');
    expect(orders.updateStatus).not.toHaveBeenCalled();
    expect(res.results[0]).toMatchObject({ id: 'o1', outcome: 'failed', reason: 'Order not found' });
  });
});
