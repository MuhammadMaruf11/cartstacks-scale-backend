import { BadRequestException } from '@nestjs/common';
import { PrintService } from './print.service';

// PHASE 12C-A - PrintService orchestration with a mocked database and mocked renderers: eligibility is reported per order,
// only printable orders are rendered, every print is logged exactly once per printed order, and a failed log fails the print.
// 12CB: the renderers are the canvas-based template renderers; images are never fetched in this spec.
jest.mock('./pdf/template-renderers', () => ({
  renderPackingChecklistPdf: jest.fn(async () => Buffer.from('%PDF-checklist')),
  renderCourierLabelsPdf: jest.fn(async () => Buffer.from('%PDF-labels')),
  renderMarketplaceSummaryPdf: jest.fn(async () => Buffer.from('%PDF-summary')),
}));
jest.mock('./pdf/product-images.util', () => ({ loadProductImages: jest.fn(async () => new Map()) }));

const order = (id: string, over: Record<string, unknown> = {}) => ({
  id, orderNumber: `BKB-${id}`, status: 'CONFIRMED', deletedAt: null, offloadedAt: null, invoice: null, paymentStatus: 'UNPAID', total: 100,
  customerName: 'A', customerPhone: '01', shippingAddress: 'X', createdAt: new Date(), items: [{ productNameSnapshot: 'P', skuSnapshot: 'S', variationLabelSnapshot: null, quantity: 2 }],
  payments: [], store: { name: 'Shop', phone: null, address: null }, ...over,
});

function make(orders: any[], logFails = false) {
  const prisma: any = {
    order: { findMany: jest.fn(async () => orders) },
    orderPrintLog: {
      groupBy: jest.fn(async () => [{ orderId: 'a', _count: { _all: 2 }, _max: { printedAt: new Date('2026-11-01') } }]),
      createMany: jest.fn(async () => { if (logFails) throw new Error('db down'); return { count: 1 }; }),
      findMany: jest.fn(async () => []),
    },
    user: { findMany: jest.fn(async () => []) },
  };
  const invoices: any = { issueForOrder: jest.fn(), findOne: jest.fn(async (id: string) => ({ id })), renderBatch: jest.fn(async () => Buffer.from('%PDF-inv')), prepareBatch: jest.fn(async (r: any[]) => ({ views: r.map((x) => ({ invoiceNumber: `INV-${x.id}` })), logo: null, storeName: 'Shop' })) };
  return { svc: new PrintService(prisma, invoices), prisma, invoices };
}

describe('PrintService', () => {
  it('rejects unknown types and empty / oversized selections', async () => {
    const { svc } = make([]);
    await expect(svc.check('NOPE', ['a'])).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.check('INVOICE', [])).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.check('INVOICE', Array.from({ length: 51 }, (_, i) => `o${i}`))).rejects.toBeInstanceOf(BadRequestException);
  });

  it('check reports printable and skipped orders with reasons and print history, and writes nothing', async () => {
    const { svc, prisma } = make([order('a'), order('b', { status: 'COMPLETED' }), order('c', { offloadedAt: new Date() })]);
    const res = await svc.check('PICKING_LIST', ['a', 'b', 'c', 'missing']);
    expect(res.printableCount).toBe(1);
    const by = Object.fromEntries(res.rows.map((r) => [r.id, r]));
    expect(by.a).toMatchObject({ printable: true, printCount: 2 });
    expect(by.b.reason).toMatch(/Completed/);
    expect(by.c.reason).toMatch(/offloaded/i);
    expect(by.missing).toMatchObject({ printable: false, reason: 'Order not found' });
    expect(prisma.orderPrintLog.createMany).not.toHaveBeenCalled();
  });

  it('print renders only printable orders and logs one row per printed order with the actor', async () => {
    const { svc, prisma } = make([order('a'), order('b', { status: 'PENDING' })]);
    const res = await svc.print('SHIPPING_LABEL', ['a', 'b'], 'user-1');
    expect(res.printedCount).toBe(1);
    expect(res.skipped).toEqual([expect.objectContaining({ id: 'b' })]);
    expect(res.filename).toBe('shipping-label-BKB-a.pdf');
    expect(prisma.orderPrintLog.createMany).toHaveBeenCalledTimes(1);
    const rows = prisma.orderPrintLog.createMany.mock.calls[0][0].data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ documentType: 'SHIPPING_LABEL', orderId: 'a', orderNumber: 'BKB-a', printedById: 'user-1' });
    expect(rows[0].batchId).toBe(res.batchId);
  });

  it('print fails with the skip reasons when nothing is printable, and logs nothing', async () => {
    const { svc, prisma } = make([order('a', { status: 'PENDING' })]);
    await expect(svc.print('PICKING_LIST', ['a'], 'u')).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.orderPrintLog.createMany).not.toHaveBeenCalled();
  });

  it('a failed audit write fails the print instead of handing out an unlogged document', async () => {
    const { svc } = make([order('a')], true);
    await expect(svc.print('PICKING_LIST', ['a'], 'u')).rejects.toThrow('db down');
  });

  it('invoice print issues a missing invoice through InvoicesService and reuses the single-invoice renderer', async () => {
    const { svc, invoices } = make([order('a'), order('b', { invoice: { id: 'inv-b' } })]);
    await svc.print('INVOICE', ['a', 'b'], 'u');
    expect(invoices.issueForOrder).toHaveBeenCalledTimes(1);
    expect(invoices.issueForOrder).toHaveBeenCalledWith('a', {
      actorId: 'u',
      via: 'PRINT',
    });
    expect(invoices.renderBatch).toHaveBeenCalledTimes(1);
    expect(invoices.renderBatch.mock.calls[0][0]).toHaveLength(2);
  });

  // ---------------------------------------------------------------------------------------------- 12CB templates / preview
  it('12CB: the default template of each document type is used when none is chosen', async () => {
    const { svc } = make([order('a')]);
    expect((await svc.print('PICKING_LIST', ['a'], 'u')) as any).toMatchObject({ templateId: 'PACKING_CHECKLIST', paper: 'A4', filename: expect.stringMatching(/^packing-checklist-\d{12}\.pdf$/) });
    expect((await svc.print('SHIPPING_LABEL', ['a'], 'u')) as any).toMatchObject({ templateId: 'COURIER_LABEL', paper: 'LABEL_4X6' });
  });

  it('12CB: the chosen template and paper are used, and the marketplace summary renders through the invoice views', async () => {
    const { svc, invoices } = make([order('a')]);
    const res: any = await svc.print('INVOICE', ['a'], 'u', { template: { templateId: 'MARKETPLACE_SUMMARY', paper: 'A5' } });
    expect(res).toMatchObject({ templateId: 'MARKETPLACE_SUMMARY', paper: 'A5', filename: 'purchase-summary-BKB-a.pdf' });
    expect(invoices.prepareBatch).toHaveBeenCalledTimes(1);
    expect(invoices.renderBatch).not.toHaveBeenCalled();
    const lab: any = await svc.print('SHIPPING_LABEL', ['a'], 'u', { template: { templateId: 'COURIER_LABEL', paper: 'THERMAL_58' } });
    expect(lab.paper).toBe('THERMAL_58');
  });

  it('12CB: a template of another document type, an unsupported paper or a bad custom size is a 400 and nothing is logged', async () => {
    const { svc, prisma } = make([order('a')]);
    await expect(svc.print('INVOICE', ['a'], 'u', { template: { templateId: 'COURIER_LABEL' } })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.print('PICKING_LIST', ['a'], 'u', { template: { paper: 'LABEL_4X6' } })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.print('SHIPPING_LABEL', ['a'], 'u', { template: { paper: 'CUSTOM', customWidthMm: 10, customHeightMm: 10 } })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.orderPrintLog.createMany).not.toHaveBeenCalled();
  });

  it('12CB: preview renders without writing a print log row and without issuing an invoice', async () => {
    const { svc, prisma, invoices } = make([order('a'), order('b', { invoice: { id: 'inv-b' } })]);
    const res: any = await svc.preview('INVOICE', ['a', 'b'], { template: { templateId: 'MARKETPLACE_SUMMARY' } });
    expect(res.previewedCount).toBe(1);
    expect(res.skipped).toEqual([expect.objectContaining({ id: 'a', reason: expect.stringMatching(/No invoice/) })]);
    expect(invoices.issueForOrder).not.toHaveBeenCalled();
    expect(prisma.orderPrintLog.createMany).not.toHaveBeenCalled();
    const lab: any = await svc.preview('SHIPPING_LABEL', ['a'], {});
    expect(lab.previewedCount).toBe(1);
    expect(prisma.orderPrintLog.createMany).not.toHaveBeenCalled();
  });

  it('12CB: a preview renders at most PREVIEW_MAX_ORDERS orders but reports how many were selected', async () => {
    const many = Array.from({ length: 14 }, (_, i) => order(`o${i}`));
    const { svc } = make(many);
    const res: any = await svc.preview('PICKING_LIST', many.map((o) => o.id), {});
    expect(res.previewedCount).toBe(10);
    expect(res.selectedCount).toBe(14);
  });

  it('12CB: templates() lists every template with its papers', () => {
    const { svc } = make([]);
    const t = svc.templates();
    expect(t.map((x) => x.id).sort()).toEqual(['COURIER_LABEL', 'MARKETPLACE_SUMMARY', 'PACKING_CHECKLIST', 'STANDARD_INVOICE']);
  });
});
