import { ForbiddenException, ConflictException, BadRequestException } from '@nestjs/common';
import { InvoiceExportService } from './invoice-export.service';

// 12CC - the Nest adapter: permissions come from PermissionsService (backend), ExportError becomes the right HTTP error with its
// code + details in the body, and orders / invoices are loaded and issued through the existing services.
function build(opts: { perms?: string[]; orders?: any[]; invoices?: any[] } = {}) {
  const perms = new Set(opts.perms ?? ['invoices.export', 'invoices.view', 'invoices.print', 'invoices.manage', 'orders.view', 'orders.print']);
  const orders = opts.orders ?? [
    { id: 'o1', orderNumber: 'BK-1', status: 'CONFIRMED', deletedAt: null, offloadedAt: null, invoice: { id: 'i1', invoiceNumber: 'INV-1' } },
    { id: 'o2', orderNumber: 'BK-2', status: 'PENDING', deletedAt: null, offloadedAt: null, invoice: null },
  ];
  const prisma: any = {
    order: { findMany: jest.fn(async ({ where }: any) => orders.filter((o) => where.id.in.includes(o.id))) },
    invoice: { findMany: jest.fn(async () => []) },
    orderPrintLog: { createMany: jest.fn(async () => ({ count: 1 })) },
  };
  const permissions: any = { userHasAnyPermission: jest.fn(async (_u: string, keys: string[]) => keys.some((k) => perms.has(k))) };
  const ordersSvc: any = { findIdsForExport: jest.fn(async () => ({ ids: ['o1'], total: 1 })) };
  const invoices: any = {
    issueForOrderDetailed: jest.fn(async () => ({ invoice: { id: 'inew', invoiceNumber: 'INV-NEW' }, created: true })),
    findRecordsByIds: jest.fn(async (ids: string[]) => new Map(ids.map((id) => [id, { id, invoiceNumber: 'INV-1' }]))),
  };
  const documents: any = { renderCombined: jest.fn(async () => Buffer.from('%PDF-1.4 combined %%EOF')), renderOne: jest.fn(async () => Buffer.from('%PDF-1.4 one %%EOF')) };
  const audit: any = { record: jest.fn(async () => undefined) };
  const service = new InvoiceExportService(prisma, permissions, ordersSvc, invoices, documents, audit);
  return { service, prisma, ordersSvc, invoices, documents, audit };
}

describe('InvoiceExportService (12CC)', () => {
  it('rejects a caller without invoices.export with 403 and reads nothing', async () => {
    const { service, prisma } = build({ perms: ['orders.view'] });
    await expect(service.export({ source: 'ORDERS', ids: ['o1'], format: 'COMBINED_PDF' }, 'u1')).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.order.findMany).not.toHaveBeenCalled();
  });

  it('refuses an anonymous caller (no user id) even with a permissive PermissionsService', async () => {
    const { service } = build();
    await expect(service.check({ source: 'ORDERS', ids: ['o1'], format: 'COMBINED_PDF' }, null)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('exports an order that has an invoice, as a PDF, and audits it', async () => {
    const { service, documents, audit } = build();
    const r = await service.export({ source: 'ORDERS', ids: ['o1'], format: 'COMBINED_PDF' }, 'u1');
    expect(r.contentType).toBe('application/pdf');
    expect(r.summary).toMatchObject({ requested: 1, included: 1, skipped: 0 });
    expect(documents.renderCombined).toHaveBeenCalledTimes(1);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'invoice.bulk_export', module: 'invoices' }));
  });

  it('answers 409 with the problem list when a record cannot be exported and the user has not acknowledged it', async () => {
    const { service, invoices } = build();
    const err: any = await service.export({ source: 'ORDERS', ids: ['o1', 'o2'], format: 'COMBINED_PDF' }, 'u1').catch((e) => e);
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ code: 'PROBLEMS_UNACKNOWLEDGED', problems: [expect.objectContaining({ id: 'o2', code: 'NOT_INVOICEABLE' })] });
    expect(invoices.issueForOrderDetailed).not.toHaveBeenCalled();
  });

  it('resolves "all matching" through OrdersService.findIdsForExport and writes a print log only for PRINT', async () => {
    const { service, ordersSvc, prisma } = build();
    await service.export({ source: 'ORDERS', filter: { status: 'CONFIRMED' }, format: 'PRINT', expectedTotal: 1 }, 'u1');
    expect(ordersSvc.findIdsForExport).toHaveBeenCalledWith(expect.objectContaining({ status: 'CONFIRMED' }), 500);
    expect(prisma.orderPrintLog.createMany).toHaveBeenCalledTimes(1);
  });

  it('turns a changed matching count into 409 SELECTION_CHANGED', async () => {
    const { service } = build();
    const err: any = await service.export({ source: 'ORDERS', filter: { status: 'CONFIRMED' }, format: 'COMBINED_PDF', expectedTotal: 5 }, 'u1').catch((e) => e);
    expect(err.getResponse()).toMatchObject({ code: 'SELECTION_CHANGED', expected: 5, actual: 1 });
  });

  it('maps validation errors to 400 with a code', async () => {
    const { service } = build();
    const err: any = await service.export({ source: 'ORDERS', format: 'COMBINED_PDF' } as any, 'u1').catch((e) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect(err.getResponse()).toMatchObject({ code: 'NOTHING_SELECTED' });
  });

  it('only offers invoice templates', () => {
    const { service } = build();
    const ids = service.templates().map((t) => t.id);
    expect(ids).toEqual(expect.arrayContaining(['STANDARD_INVOICE']));
    expect(ids).not.toContain('PACKING_CHECKLIST');
  });
});
