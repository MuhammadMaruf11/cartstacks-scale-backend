/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, Injectable } from '@nestjs/common';
import { PaymentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { buildSalesReport, EXCLUDED_ORDER_STATUSES, SalesRow } from './accounting-rules';
import { formatDhaka, Period, resolvePeriod } from './accounting-period.util';
import { CollectionsQueryDto, ExportQueryDto, TransactionsQueryDto } from './dto/accounting-query.dto';
import { csvRow, CSV_BOM } from './csv.util';
import { EXPORT_BATCH, EXPORT_ROW_CAP } from './expense.constants';
import { ExpensesService } from './expenses.service';

// Every formula here is documented in docs/ACCOUNTING_DESIGN.md. Aggregation
// happens in PostgreSQL (one query per metric group); money is summed as NUMERIC
// and returned as text, so nothing is accumulated in floating point.

const money = (v: unknown) => Math.round(Number(v ?? 0) * 100) / 100;
const EXCLUDED_SQL = Prisma.join([...EXCLUDED_ORDER_STATUSES]);

// A row counts as RECEIVED money when it is PAID, or PARTIALLY_PAID with a
// quantified amount (< order total; amount >= total is the legacy "amount not
// recorded" marker and counts 0). Mirrors summarisePayments() in
// payments/payment-ledger.util.ts — the parity is covered by a real-PostgreSQL test.
const RECEIVED_ROW = Prisma.sql`(p.status = 'PAID' OR (p.status = 'PARTIALLY_PAID' AND p.amount < o.total))`;

/**
 * One row per order in the period, with its ledger totals (shared by outstanding + collections).
 * `due` = money the customer still has to PAY = max(0, total − received). A refund never
 * creates a receivable (unlike the invoice's net-based "due", which shows total − net).
 */
function ordersWithLedger(p: Period) {
  return Prisma.sql`
    SELECT o.id, o."orderNumber", o.status::text AS status, o."paymentStatus"::text AS payment_status,
           o."createdAt", o.subtotal, o."discountAmount" AS discount, o."deliveryCharge" AS delivery,
           o."platformFee" AS fee, o."feeKind" AS fee_kind, o.total,
           COALESCE(l.received, 0) AS received, COALESCE(l.refunded, 0) AS refunded,
           GREATEST(0, o.total - COALESCE(l.received, 0)) AS due,
           (o."feeKind" = 'COD') AS has_cod, l.methods
    FROM orders o
    LEFT JOIN LATERAL (
      SELECT SUM(p.amount) FILTER (WHERE ${RECEIVED_ROW}) AS received,
             SUM(p.amount) FILTER (WHERE p.status = 'REFUNDED') AS refunded,
             STRING_AGG(DISTINCT UPPER(p.gateway), ', ') FILTER (WHERE p.status IN ('PAID','PARTIALLY_PAID','REFUNDED')) AS methods
      FROM payments p WHERE p."orderId" = o.id
    ) l ON true
    WHERE o."createdAt" >= ${p.from} AND o."createdAt" < ${p.toExclusive}
      AND o."deletedAt" IS NULL`;
}

function viewFilter(view: CollectionsQueryDto['view']) {
  if (view === 'OUTSTANDING') return Prisma.sql`WHERE status NOT IN (${EXCLUDED_SQL}) AND due > 0`;
  if (view === 'SETTLED') return Prisma.sql`WHERE status NOT IN (${EXCLUDED_SQL}) AND due = 0`;
  return Prisma.empty;
}

const TYPE_STATUSES: Record<string, PaymentStatus[]> = {
  ALL: [PaymentStatus.PAID, PaymentStatus.PARTIALLY_PAID, PaymentStatus.REFUNDED],
  RECEIPT: [PaymentStatus.PAID, PaymentStatus.PARTIALLY_PAID],
  REFUND: [PaymentStatus.REFUNDED],
};

@Injectable()
export class AccountingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly expenses: ExpensesService,
  ) {}

  // ------------------------------------------------------------------ sales
  async sales(from?: string, to?: string) {
    const p = resolvePeriod(from, to);
    const rows = await this.prisma.$queryRaw<SalesRow[]>(Prisma.sql`
      SELECT o.status::text AS status, COUNT(*)::int AS orders,
             COALESCE(SUM(o.subtotal), 0)::text AS gross,
             COALESCE(SUM(o."discountAmount"), 0)::text AS discounts,
             COALESCE(SUM(o."discountAmount") FILTER (WHERE o."couponId" IS NOT NULL), 0)::text AS "couponDiscounts",
             COALESCE(SUM(o."deliveryCharge"), 0)::text AS delivery,
             COALESCE(SUM(o."platformFee") FILTER (WHERE o."feeKind" <> 'COD'), 0)::text AS fees,
             COALESCE(SUM(o."platformFee") FILTER (WHERE o."feeKind" = 'COD'), 0)::text AS "codFees",
             COALESCE(SUM(o.total), 0)::text AS total
      FROM orders o
      WHERE o."createdAt" >= ${p.from} AND o."createdAt" < ${p.toExclusive}
        AND o."deletedAt" IS NULL
      GROUP BY o.status`);
    return { period: { from: p.fromDate, to: p.toDate, timezone: 'Asia/Dhaka' }, ...buildSalesReport(rows) };
  }

  // ------------------------------------------------------------ money (ledger)
  private async moneyByMethod(p: Period) {
    const rows = await this.prisma.$queryRaw<
      { method: string; received: string; refunded: string; fee_refunded: string; cod_fee_refunded: string; receipts: number; refunds: number }[]
    >(Prisma.sql`
      SELECT UPPER(p.gateway) AS method,
             COALESCE(SUM(p.amount) FILTER (WHERE ${RECEIVED_ROW}), 0)::text AS received,
             COALESCE(SUM(p.amount) FILTER (WHERE p.status = 'REFUNDED'), 0)::text AS refunded,
             COALESCE(SUM(p."platformFeeAmount") FILTER (WHERE p.status = 'REFUNDED' AND o."feeKind" <> 'COD'), 0)::text AS fee_refunded,
             COALESCE(SUM(p."platformFeeAmount") FILTER (WHERE p.status = 'REFUNDED' AND o."feeKind" = 'COD'), 0)::text AS cod_fee_refunded,
             (COUNT(*) FILTER (WHERE ${RECEIVED_ROW}))::int AS receipts,
             (COUNT(*) FILTER (WHERE p.status = 'REFUNDED'))::int AS refunds
      FROM payments p JOIN orders o ON o.id = p."orderId"
      WHERE p."createdAt" >= ${p.from} AND p."createdAt" < ${p.toExclusive}
        AND p.status IN ('PAID', 'PARTIALLY_PAID', 'REFUNDED')
      GROUP BY 1 ORDER BY 1`);
    return rows.map((r) => ({
      method: r.method, received: money(r.received), refunded: money(r.refunded),
      platformFeeRefunded: money(r.fee_refunded), codFeeRefunded: money(r.cod_fee_refunded), receipts: r.receipts, refunds: r.refunds,
    }));
  }

  private async outstanding(p: Period) {
    const [r] = await this.prisma.$queryRaw<{ orders: number; due: string; cod_due: string; cod_orders: number }[]>(Prisma.sql`
      SELECT COUNT(*)::int AS orders, COALESCE(SUM(due), 0)::text AS due,
             COALESCE(SUM(due) FILTER (WHERE has_cod), 0)::text AS cod_due,
             (COUNT(*) FILTER (WHERE has_cod))::int AS cod_orders
      FROM (${ordersWithLedger(p)}) x
      WHERE status NOT IN (${EXCLUDED_SQL}) AND due > 0`);
    return { orders: r?.orders ?? 0, amount: money(r?.due), codOrders: r?.cod_orders ?? 0, codAmount: money(r?.cod_due) };
  }

  // ----------------------------------------------------------------- summary
  async summary(from?: string, to?: string) {
    const p = resolvePeriod(from, to);
    const [sales, money_, outstanding, expenseRows] = await Promise.all([
      this.sales(from, to),
      this.moneyByMethod(p),
      this.outstanding(p),
      this.expenses.totalsByMethod(p),
    ]);
    const received = money(money_.reduce((n, r) => n + r.received * 100, 0) / 100);
    const refunded = money(money_.reduce((n, r) => n + r.refunded * 100, 0) / 100);
    const feeRefunded = money(money_.reduce((n, r) => n + r.platformFeeRefunded * 100, 0) / 100);
    const codFeeRefunded = money(money_.reduce((n, r) => n + r.codFeeRefunded * 100, 0) / 100);
    const expenseTotal = money(expenseRows.reduce((n, r) => n + r.amount * 100, 0) / 100);
    return {
      period: sales.period,
      sales: { completed: sales.completed, booked: sales.booked, excluded: sales.excluded },
      collections: { received, refunded, netCollected: money(received - refunded), platformFeeRefunded: feeRefunded, codFeeRefunded },
      outstanding,
      expenses: { amount: expenseTotal },
      platformFees: {
        onCompletedOrders: sales.completed.platformFees,
        onBookedOrders: sales.booked.platformFees,
        refunded: feeRefunded,
      },
      // MP11: the COD fee is reported apart from the historical Platform Fee (platformFees above keeps its old meaning).
      codFees: {
        onCompletedOrders: sales.completed.codFees,
        onBookedOrders: sales.booked.codFees,
        refunded: codFeeRefunded,
      },
      // Money in minus money out as recorded — NOT a bank balance (see design doc).
      netCashMovement: money(received - refunded - expenseTotal),
    };
  }

  // ------------------------------------------------------------- collections
  private mapLedgerRow(r: any) {
    return {
      orderId: r.id, orderNumber: r.orderNumber, status: r.status, paymentStatus: r.payment_status,
      createdAt: r.createdAt,
      productSubtotal: money(r.subtotal), discount: money(r.discount), delivery: money(r.delivery),
      // the order's fee slot, split by kind: a COD order's fee is a codFee, never a platformFee (platformFee + codFee = the slot)
      platformFee: r.fee_kind === 'COD' ? 0 : money(r.fee), codFee: r.fee_kind === 'COD' ? money(r.fee) : 0,
      feeKind: r.fee_kind === 'COD' ? 'COD' : 'PLATFORM', total: money(r.total),
      received: money(r.received), refunded: money(r.refunded),
      net: money(Number(r.received) - Number(r.refunded)), outstanding: money(r.due),
      isCod: Boolean(r.has_cod), methods: r.methods ?? null,
    };
  }

  async collections(q: CollectionsQueryDto) {
    const p = resolvePeriod(q.from, q.to);
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
      SELECT *, COUNT(*) OVER()::int AS full_count
      FROM (${ordersWithLedger(p)}) x ${viewFilter(q.view)}
      ORDER BY "createdAt" DESC, id DESC
      LIMIT ${limit} OFFSET ${(page - 1) * limit}`);
    const total = rows[0]?.full_count ?? 0;
    return {
      data: rows.map((r) => this.mapLedgerRow(r)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      period: { from: p.fromDate, to: p.toDate },
    };
  }

  // ------------------------------------------------------------ transactions
  private txWhere(q: { type?: string; method?: string }, p: Period): Prisma.PaymentWhereInput {
    return {
      createdAt: { gte: p.from, lt: p.toExclusive },
      status: { in: TYPE_STATUSES[q.type ?? 'ALL'] ?? TYPE_STATUSES.ALL },
      ...(q.method && { gateway: { equals: q.method, mode: 'insensitive' as const } }),
    };
  }

  private static readonly TX_SELECT = {
    id: true, createdAt: true, gateway: true, amount: true, status: true, txnId: true, reason: true, source: true,
    platformFeeAmount: true,
    order: { select: { id: true, orderNumber: true, total: true, feeKind: true } },
    recordedBy: { select: { id: true, name: true } },
  } as const;

  private mapTx(t: any) {
    const isRefund = t.status === 'REFUNDED';
    // legacy "partially paid, amount not recorded" marker: shown, but counts 0
    const legacyMarker = t.status === 'PARTIALLY_PAID' && Number(t.amount) >= Number(t.order.total);
    return {
      id: t.id, at: t.createdAt, orderId: t.order.id, orderNumber: t.order.orderNumber,
      type: isRefund ? 'REFUND' : 'RECEIPT', method: String(t.gateway).toUpperCase(),
      amount: money(t.amount), countedAmount: legacyMarker ? 0 : money(t.amount),
      // the refunded part of the order's fee slot, under the right name (COD orders: codFeeAmount; everything else, incl. every historical row: platformFeeAmount)
      platformFeeAmount: isRefund && t.platformFeeAmount != null && t.order.feeKind !== 'COD' ? money(t.platformFeeAmount) : null,
      codFeeAmount: isRefund && t.platformFeeAmount != null && t.order.feeKind === 'COD' ? money(t.platformFeeAmount) : null,
      status: t.status, reference: t.txnId ?? null, reason: t.reason ?? null, source: t.source ?? null,
      recordedBy: t.recordedBy?.name ?? null, recordedById: t.recordedBy?.id ?? null,
    };
  }

  async transactions(q: TransactionsQueryDto) {
    const p = resolvePeriod(q.from, q.to);
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const where = this.txWhere(q, p);
    const [rows, total] = await Promise.all([
      this.prisma.payment.findMany({
        where, select: AccountingService.TX_SELECT, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit, take: limit,
      }),
      this.prisma.payment.count({ where }),
    ]);
    return {
      data: rows.map((r) => this.mapTx(r)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
      period: { from: p.fromDate, to: p.toDate },
    };
  }

  // -------------------------------------------------------------- cash / bank
  async cashBank(from?: string, to?: string) {
    const p = resolvePeriod(from, to);
    const [pay, exp] = await Promise.all([this.moneyByMethod(p), this.expenses.totalsByMethod(p)]);
    const byMethod = new Map<string, { method: string; inflow: number; refunds: number; expenses: number }>();
    const slot = (m: string) => {
      if (!byMethod.has(m)) byMethod.set(m, { method: m, inflow: 0, refunds: 0, expenses: 0 });
      return byMethod.get(m)!;
    };
    for (const r of pay) { slot(r.method).inflow += r.received; slot(r.method).refunds += r.refunded; }
    for (const r of exp) slot(r.method).expenses += r.amount;
    const methods = [...byMethod.values()]
      .map((m) => ({ ...m, inflow: money(m.inflow), refunds: money(m.refunds), expenses: money(m.expenses), net: money(m.inflow - m.refunds - m.expenses) }))
      .sort((a, b) => a.method.localeCompare(b.method));
    const sum = (k: 'inflow' | 'refunds' | 'expenses' | 'net') => money(methods.reduce((n, m) => n + m[k] * 100, 0) / 100);
    return {
      period: { from: p.fromDate, to: p.toDate, timezone: 'Asia/Dhaka' },
      methods,
      totals: { inflow: sum('inflow'), refunds: sum('refunds'), expenses: sum('expenses'), net: sum('net') },
      // No opening balance, bank statement or courier-remittance record exists, so
      // opening/closing balances would be invented. They are deliberately absent.
      balances: null,
      note:
        'Movement of recorded transactions only. Opening/closing balances are not available (no opening balance or bank statement is recorded) and this is not a bank reconciliation. COD amounts are shown as collected when an admin recorded them; courier remittance is not tracked.',
    };
  }

  // ------------------------------------------------------------------ export
  /** Rows the export would contain (same filters as the on-screen list). */
  async exportRowCount(dataset: 'transactions' | 'expenses' | 'orders', q: ExportQueryDto): Promise<number> {
    const p = resolvePeriod(q.from, q.to);
    if (dataset === 'transactions') return this.prisma.payment.count({ where: this.txWhere(q, p) });
    if (dataset === 'expenses') return this.expenses.countForExport(q);
    const [{ n }] = await this.prisma.$queryRaw<{ n: number }[]>(
      Prisma.sql`SELECT COUNT(*)::int AS n FROM (${ordersWithLedger(p)}) x ${viewFilter(q.view)}`,
    );
    return n;
  }

  /**
   * Validates the request BEFORE any byte is streamed (bad dates, oversized result),
   * so the client receives a normal JSON error instead of a half-written file.
   * Refuses rather than silently truncating above EXPORT_ROW_CAP.
   */
  async assertExportable(dataset: 'transactions' | 'expenses' | 'orders', q: ExportQueryDto): Promise<number> {
    const n = await this.exportRowCount(dataset, q);
    if (n > EXPORT_ROW_CAP) this.tooBig();
    return n;
  }

  /**
   * CSV chunks for an export, using the SAME filters/period as the on-screen list,
   * in keyset/offset batches of EXPORT_BATCH. Call assertExportable() first.
   * Personal customer data (names, phones, addresses) is never exported.
   */
  async *exportCsv(dataset: 'transactions' | 'expenses' | 'orders', q: ExportQueryDto): AsyncGenerator<string> {
    const p = resolvePeriod(q.from, q.to);
    yield CSV_BOM;
    if (dataset === 'transactions') {
      const where = this.txWhere(q, p);
      yield csvRow(['Recorded at (Asia/Dhaka)', 'Order', 'Type', 'Method', 'Amount', 'Counted amount', 'Platform fee portion', 'COD fee portion', 'Status', 'Reference', 'Reason', 'Source', 'Recorded by']);
      let after: string | undefined;
      for (;;) {
        const rows = await this.prisma.payment.findMany({
          where, select: AccountingService.TX_SELECT, take: EXPORT_BATCH,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], ...(after && { cursor: { id: after }, skip: 1 }),
        });
        for (const r of rows) {
          const t = this.mapTx(r);
          yield csvRow([formatDhaka(t.at), t.orderNumber, t.type, t.method, t.amount, t.countedAmount, t.platformFeeAmount, t.codFeeAmount, t.status, t.reference, t.reason, t.source, t.recordedBy]);
        }
        if (rows.length < EXPORT_BATCH) return;
        after = rows[rows.length - 1].id;
      }
    }
    if (dataset === 'expenses') {
      yield csvRow(['Date', 'Category', 'Method', 'Amount', 'Description', 'Reference', 'Status', 'Version', 'Recorded by', 'Void reason']);
      let after: string | undefined;
      for (;;) {
        const rows = await this.expenses.exportBatch(q, after, EXPORT_BATCH);
        for (const e of rows) {
          yield csvRow([e.expenseDate.toISOString().slice(0, 10), e.category, e.method, Number(e.amount), e.description, e.reference, e.status, e.version, e.createdBy?.name ?? null, e.voidReason]);
        }
        if (rows.length < EXPORT_BATCH) return;
        after = rows[rows.length - 1].id;
      }
    }
    // orders: the collections ledger, one row per order
    const n = await this.exportRowCount('orders', q);
    yield csvRow(['Created (Asia/Dhaka)', 'Order', 'Order status', 'Payment status', 'Product subtotal', 'Discount', 'Delivery', 'Platform fee', 'COD fee', 'Total', 'Received', 'Refunded', 'Net received', 'Outstanding', 'COD', 'Methods']);
    for (let offset = 0; offset < n; offset += EXPORT_BATCH) {
      const rows = await this.prisma.$queryRaw<any[]>(Prisma.sql`
        SELECT * FROM (${ordersWithLedger(p)}) x ${viewFilter(q.view)}
        ORDER BY "createdAt" DESC, id DESC LIMIT ${EXPORT_BATCH} OFFSET ${offset}`);
      for (const r of rows) {
        const o = this.mapLedgerRow(r);
        yield csvRow([formatDhaka(o.createdAt), o.orderNumber, o.status, o.paymentStatus, o.productSubtotal, o.discount, o.delivery, o.platformFee, o.codFee, o.total, o.received, o.refunded, o.net, o.outstanding, o.isCod ? 'yes' : 'no', o.methods]);
      }
    }
  }

  private tooBig(): never {
    throw new BadRequestException(`This export would exceed ${EXPORT_ROW_CAP} rows. Narrow the date range or filters.`);
  }
}
