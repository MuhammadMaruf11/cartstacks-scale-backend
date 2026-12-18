process.env.JWT_ACCESS_SECRET ??= 'test-only-secret-at-least-16-chars';
import 'reflect-metadata';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { InvoicesService } from './invoices.service';
import { InvoicesController } from './invoices.controller';
import { EligibleOrdersQueryDto, InvoiceListQueryDto } from './dto/invoice-list-query.dto';
import { GenerateInvoicesDto } from './dto/generate-invoices.dto';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { buildInvoiceSnapshot } from './invoice-snapshot.util';

// PHASE 12C-A-F1 - service / controller wiring for the server-side invoice list, the eligible-order picker and bulk generation.
// The decision logic itself (view, query, plan) is covered by invoice-f1.test.mjs under plain Node; these specs cover the
// glue: what is passed to Prisma, the response shapes, per-order isolation and the route metadata.

const orderRow = (over: any = {}) => ({
  id: 'o1', orderNumber: 'BK-1001', status: 'CONFIRMED', paymentStatus: 'UNPAID',
  customerName: 'Rahim', customerPhone: '01712345678', customerEmail: null, shippingAddress: 'Dhaka',
  subtotal: 2000, discountAmount: 0, deliveryCharge: 60, platformFee: 0, total: 2060,
  paymentMethodSnapshot: 'cod', importSource: null, creationChannel: 'WEBSITE', platform: null,
  items: [{ productNameSnapshot: 'Helmet', skuSnapshot: 'H1', variationLabelSnapshot: 'Black', unitPrice: 1000, quantity: 2, lineTotal: 2000 }],
  payments: [{ amount: 2060, status: 'UNPAID', gateway: 'cod' }],
  ...over,
});

function harness() {
  const prisma: any = {
    invoice: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0), findUnique: jest.fn(async () => null), createMany: jest.fn() },
    order: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0), findUnique: jest.fn(async () => null) },
  };
  return { prisma, service: new InvoicesService(prisma) };
}

describe('InvoicesService.findAll (server-side list)', () => {
  it('passes a normalised where / orderBy / skip / take to Prisma and counts with the SAME where', async () => {
    const h = harness();
    h.prisma.invoice.count.mockResolvedValueOnce(45);
    const res: any = await h.service.findAll({ page: 3, limit: 10, search: 'BK-10', sortBy: 'total', sortOrder: 'asc', paymentStatus: 'PAID' });
    const args = h.prisma.invoice.findMany.mock.calls[0][0];
    expect(args.skip).toBe(20);
    expect(args.take).toBe(10);
    expect(args.orderBy).toEqual([{ order: { total: 'asc' } }, { id: 'asc' }]);
    expect(h.prisma.invoice.count).toHaveBeenCalledWith({ where: args.where });
    expect(JSON.stringify(args.where)).toContain('"deletedAt":null');
    expect(res.meta).toMatchObject({ total: 45, page: 3, limit: 10, totalPages: 5, sortBy: 'total', sortOrder: 'asc' });
  });

  it('clamps hostile paging / sort input instead of passing it through', async () => {
    const h = harness();
    await h.service.findAll({ page: -4, limit: 99999, sortBy: 'passwordHash' as any });
    const args = h.prisma.invoice.findMany.mock.calls[0][0];
    expect(args.take).toBe(100);
    expect(args.skip).toBe(0);
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  it('never selects item rows or payment secrets for the list (explicit select)', async () => {
    const h = harness();
    await h.service.findAll({});
    const sel = h.prisma.invoice.findMany.mock.calls[0][0].select.order.select;
    expect(sel.items).toBeUndefined();
    expect(sel.payments.select).toEqual({ amount: true, status: true, gateway: true });
  });

  it('rows are the shared view: total / paid / due / payment status come from one calculation', async () => {
    const h = harness();
    const order = orderRow({ paymentStatus: 'PARTIALLY_PAID', payments: [{ amount: 500, status: 'PARTIALLY_PAID', gateway: 'bkash' }] });
    h.prisma.invoice.findMany.mockResolvedValueOnce([
      { id: 'i1', orderId: 'o1', invoiceNumber: 'INV-1', pdfUrl: null, createdAt: new Date('2026-11-24T10:00:00Z'), snapshot: buildInvoiceSnapshot(order), order },
    ]);
    const res: any = await h.service.findAll({});
    expect(res.data[0]).toMatchObject({
      invoiceNumber: 'INV-1', orderNumber: 'BK-1001',
      totals: { totalCents: 206000, paidCents: 50000, dueCents: 156000, amountKnown: true },
      payment: { method: 'bKash', statusLabel: 'Partially paid' },
      platform: { name: 'CartStacks Scale', orderId: 'BK-1001' },
    });
  });
});

describe('InvoicesService.findEligibleOrders', () => {
  it('asks only for live, non-offloaded, invoice-issuing orders without an invoice', async () => {
    const h = harness();
    await h.service.findEligibleOrders({ search: 'Rahim', limit: 5 });
    const where = JSON.stringify(h.prisma.order.findMany.mock.calls[0][0].where);
    expect(where).toContain('"deletedAt":null');
    expect(where).toContain('"offloadedAt":null');
    expect(where).toContain('"invoice":{"is":null}');
    expect(where).not.toContain('PENDING');
    expect(h.prisma.order.findMany.mock.calls[0][0].take).toBe(5);
  });

  it('returns the platform identity and a numeric total', async () => {
    const h = harness();
    h.prisma.order.findMany.mockResolvedValueOnce([
      { id: 'o9', orderNumber: 'BK-9', createdAt: new Date(), status: 'CONFIRMED', paymentStatus: 'UNPAID', customerName: 'A', customerPhone: '1', total: '120.50',
        importSource: 'Daraz', externalOrderId: 'DZ-1', platformOrderId: 'DZ-1', platformId: 'p', creationChannel: 'CSV_IMPORT', platform: { name: 'Daraz' } },
    ]);
    const res: any = await h.service.findEligibleOrders({});
    expect(res.data[0]).toMatchObject({ total: 120.5, platform: { name: 'Daraz', orderId: 'DZ-1' } });
  });
});

describe('InvoicesService.generateForOrders', () => {
  const orderLite = (over: any = {}) => ({ id: 'a', orderNumber: 'BK-1', status: 'CONFIRMED', deletedAt: null, offloadedAt: null, invoice: null, ...over });

  it('rejects an empty selection and more than 50 orders', async () => {
    const h = harness();
    await expect(h.service.generateForOrders([])).rejects.toBeInstanceOf(BadRequestException);
    await expect(h.service.generateForOrders(Array.from({ length: 51 }, (_, i) => `o${i}`))).rejects.toBeInstanceOf(BadRequestException);
    expect(h.prisma.order.findMany).not.toHaveBeenCalled();
  });

  it('creates for eligible, reports existing / skipped / unknown, and one failure does not stop the rest', async () => {
    const h = harness();
    h.prisma.order.findMany.mockResolvedValueOnce([
      orderLite({ id: 'a' }),
      orderLite({ id: 'b', orderNumber: 'BK-2', invoice: { id: 'inv-b', invoiceNumber: 'INV-B' } }),
      orderLite({ id: 'c', orderNumber: 'BK-3', status: 'PENDING' }),
      orderLite({ id: 'd', orderNumber: 'BK-4' }),
    ]);
    const issue = jest.spyOn(h.service, 'issueForOrder').mockImplementation(async (id: string) => {
      if (id === 'd') throw new ConflictException('This order is deleted');
      return { id: `inv-${id}`, invoiceNumber: `INV-${id.toUpperCase()}` } as any;
    });
    const res = await h.service.generateForOrders(['a', 'b', 'c', 'd', 'zz', 'a']);
    expect(issue.mock.calls.map((c) => c[0])).toEqual(['a', 'd']); // b already has one, c is pending, zz unknown, a only once
    expect(res).toMatchObject({ requested: 5, created: 1, existing: 1, skipped: 2, failed: 1 });
    expect(res.results.map((r) => [r.orderId, r.outcome])).toEqual([
      ['a', 'CREATED'], ['b', 'EXISTS'], ['c', 'SKIPPED'], ['d', 'FAILED'], ['zz', 'SKIPPED'],
    ]);
    expect(res.results[1]).toMatchObject({ invoiceNumber: 'INV-B' });
    expect(res.results[3].reason).toBe('This order is deleted');
  });

  it('an unexpected error is reported generically (no internals leak)', async () => {
    const h = harness();
    h.prisma.order.findMany.mockResolvedValueOnce([orderLite()]);
    jest.spyOn(h.service, 'issueForOrder').mockRejectedValue(new Error('connection to 10.0.0.5 refused'));
    const res = await h.service.generateForOrders(['a']);
    expect(res.failed).toBe(1);
    expect(res.results[0].reason).toBe('Could not issue the invoice, please retry');
  });
});

describe('InvoicesController (12C-A-F1 routes)', () => {
  const meta = (k: string, f: any) => (Reflect as any).getMetadata(k, f);
  const proto: any = InvoicesController.prototype;

  it('new routes carry invoice permissions for listing and generation', () => {
    expect(meta(PERMISSIONS_KEY, proto.findEligibleOrders)).toEqual(['invoices.view']);
    expect(meta(PERMISSIONS_KEY, proto.generate)).toEqual(['invoices.manage']);
    expect(meta(PERMISSIONS_KEY, proto.findAll)).toEqual(['invoices.view']);
  });

  it("literal routes are declared before ':id' so 'eligible-orders' / 'generate' are never read as an invoice id", () => {
    const order = Object.getOwnPropertyNames(proto);
    expect(order.indexOf('findEligibleOrders')).toBeLessThan(order.indexOf('findOne'));
    expect(order.indexOf('generate')).toBeLessThan(order.indexOf('update'));
  });
});

describe('query / body DTOs (global pipe is whitelist + forbidNonWhitelisted)', () => {
  const check = async (cls: any, plain: any) => validate(plainToInstance(cls, plain, { enableImplicitConversion: true }), { whitelist: true, forbidNonWhitelisted: true });

  it('accepts a full valid list query', async () => {
    expect(await check(InvoiceListQueryDto, { page: '2', limit: '50', search: 'x', paymentStatus: 'PAID', orderStatus: 'CONFIRMED', platform: 'daraz', dateFrom: '2026-11-01', dateTo: '2026-11-24', minTotal: '10', maxTotal: '999', sortBy: 'total', sortOrder: 'asc' })).toHaveLength(0);
  });
  it('rejects unknown keys, bad enums, bad dates and oversized pages', async () => {
    expect((await check(InvoiceListQueryDto, { bogus: 1 })).length).toBeGreaterThan(0);
    expect((await check(InvoiceListQueryDto, { sortBy: 'passwordHash' })).length).toBeGreaterThan(0);
    expect((await check(InvoiceListQueryDto, { paymentStatus: 'NOPE' })).length).toBeGreaterThan(0);
    expect((await check(InvoiceListQueryDto, { dateFrom: '24/11/2026' })).length).toBeGreaterThan(0);
    expect((await check(InvoiceListQueryDto, { limit: '101' })).length).toBeGreaterThan(0);
    expect((await check(EligibleOrdersQueryDto, { sortBy: 'paymentStatus' })).length).toBeGreaterThan(0);
  });
  it('generate body: 1..50 string ids only', async () => {
    expect(await check(GenerateInvoicesDto, { orderIds: ['a'] })).toHaveLength(0);
    expect((await check(GenerateInvoicesDto, { orderIds: [] })).length).toBeGreaterThan(0);
    expect((await check(GenerateInvoicesDto, { orderIds: Array.from({ length: 51 }, (_, i) => `o${i}`) })).length).toBeGreaterThan(0);
    expect((await check(GenerateInvoicesDto, { orderIds: [''] })).length).toBeGreaterThan(0);
    expect((await check(GenerateInvoicesDto, { orderIds: ['a'], extra: true })).length).toBeGreaterThan(0);
  });
});
