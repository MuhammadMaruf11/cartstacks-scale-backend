import { AuditLogService } from './audit-log.service';
import { writeAuditTx } from '../payments/payment-ledger.tx';
import { applyInlinePrice } from '../products/product-inline-edit.tx';
import { VisitorManagementService } from '../analytics/visitor-reports/visitor-management.service';
import { VisitorRetentionService } from '../analytics/visitor-reports/visitor-retention.service';
import { VisitorDataExportService } from '../analytics/visitor-reports/visitor-data-export.service';

// V1.1.0 Task 04 review fix - every audit persistence path gets the same credential redaction. These run the REAL
// payment-ledger / product-inline-edit / visitor services against in-memory transaction fakes.
const R = '[REDACTED]';

describe('centralized path: AuditLogService.record', () => {
  it('redacts nested credential keys, leaves everything else identical', async () => {
    const rows: any[] = [];
    const svc = new AuditLogService({ auditLog: { create: ({ data }: any) => Promise.resolve(rows.push(data)) } } as any);
    await svc.record({ actorId: 'a', action: 'x', module: 'm', entityId: 'e', before: { ok: 1, list: [{ refresh_token: 't', n: 2 }] }, after: { passwordHash: 'h', status: 'S' } });
    expect(rows[0].before).toEqual({ ok: 1, list: [{ refresh_token: R, n: 2 }] });
    expect(rows[0].after).toEqual({ passwordHash: R, status: 'S' });
  });
});

describe('direct path: payment-ledger writeAuditTx (also used by accounting expenses)', () => {
  const mkTx = () => { const rows: any[] = []; return { rows, tx: { auditLog: { create: jest.fn(async ({ data }: any) => { await Promise.resolve(); rows.push(data); }) } } }; };
  it('redacts credential keys and writes on the caller\'s own tx client', async () => {
    const { tx, rows } = mkTx();
    await writeAuditTx(tx, { actorId: 'u', action: 'payment.receipt_recorded', module: 'payments', entityId: 'p1', before: { orderId: 'o' }, after: { gateway: 'bkash', apiKey: 'K', nested: { Authorization: 'Bearer z', amount: 10 } } });
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(rows[0].after).toEqual({ gateway: 'bkash', apiKey: R, nested: { Authorization: R, amount: 10 } });
    expect(rows[0].before).toEqual({ orderId: 'o' });
  });
  it('non-sensitive payloads keep exactly the same structure; missing before/after stay undefined; null actor stays null', async () => {
    const { tx, rows } = mkTx();
    const after = { orderId: 'o', gateway: 'cod', amount: 5, status: 'RECEIVED', platformFeeAmount: null, reason: 'x', hasReference: true, paymentStatus: 'PAID' };
    await writeAuditTx(tx, { actorId: null, action: 'a', module: 'payments', entityId: null, after });
    expect(rows[0]).toEqual({ actorId: null, action: 'a', module: 'payments', entityId: null, before: undefined, after });
    expect(rows[0].before).toBeUndefined();
  });
  it('atomic semantics unchanged: a failing audit write still rejects (so the caller\'s transaction rolls back)', async () => {
    const tx = { auditLog: { create: jest.fn(async () => { await Promise.resolve(); throw new Error('audit write failed'); }) } };
    let err: any = null;
    try { await writeAuditTx(tx, { action: 'a', module: 'payments' }); } catch (e) { err = e; }
    expect(err).toBeTruthy();
  });
});

describe('direct path: product inline price edit', () => {
  const mk = (discountType: unknown) => {
    const rows: any[] = [];
    const tx: any = {
      $queryRaw: jest.fn(() => Promise.resolve([{ id: 'v1' }])),
      productVariation: {
        findUnique: jest.fn(() => Promise.resolve(({ id: 'v1', price: 100, salePrice: null, discountType, discountValue: 0 }))),
        update: jest.fn(() => Promise.resolve(({}))),
      },
      auditLog: { create: jest.fn(async ({ data }: any) => { await Promise.resolve(); rows.push(data); }) },
    };
    return { tx, rows };
  };
  const input = { productId: 'p1', variationId: 'v1', price: 120, expectedPrice: 100, actorId: 'admin-1' };
  it('writes the same audit row as before for normal data', async () => {
    const { tx, rows } = mk('NONE');
    const r: any = await applyInlinePrice(tx, input);
    expect(r.changed).toBe(true);
    expect(rows).toHaveLength(1);
    expect(rows[0].actorId).toBe('admin-1');
    expect(rows[0].action).toBe('PRODUCT_VARIATION_PRICE_INLINE_UPDATE');
    expect(rows[0].module).toBe('products');
    expect(rows[0].entityId).toBe('v1');
    expect(rows[0].before).toEqual({ productId: 'p1', price: 100, salePrice: null, discountType: 'NONE', discountValue: 0 });
    expect(rows[0].after.price).toBe(120);
    expect(tx.productVariation.update).toHaveBeenCalledTimes(1);
  });
  it('credential-like data that reaches the payload is redacted on this direct path', async () => {
    // productId is copied verbatim into before/after; a structured value with credential keys stands in for "data that reached the payload".
    const { tx, rows } = mk('NONE');
    await applyInlinePrice(tx, { ...input, productId: { ref: 'p1', apiKey: 'sk_live_x', session: 'abc' } } as any);
    expect(rows[0].before.productId).toEqual({ ref: 'p1', apiKey: R, session: R });
    expect(rows[0].after.productId).toEqual({ ref: 'p1', apiKey: R, session: R });
    expect(JSON.stringify(rows[0]).includes('sk_live_x')).toBe(false);
  });
  it('a failing audit write still rejects (atomic with the price update)', async () => {
    const { tx } = mk('NONE');
    tx.auditLog.create = jest.fn(async () => { await Promise.resolve(); throw new Error('audit write failed'); });
    let err: any = null;
    try { await applyInlinePrice(tx, input); } catch (e) { err = e; }
    expect(err).toBeTruthy();
  });
});

describe('direct path: visitor analytics', () => {
  const counts = (v = 2, s = 3, p = 4, e = 5) => ({ visitors: v, sessions: s, pageViews: p, events: e });
  function fakePrisma(c = counts()) {
    const rows: any[] = [];
    const model = (n: number) => ({ count: jest.fn(() => Promise.resolve(n)), deleteMany: jest.fn(() => Promise.resolve(({ count: n }))) });
    const tx: any = {
      $queryRaw: jest.fn(() => Promise.resolve([])),
      analyticsVisitor: model(c.visitors), analyticsSession: model(c.sessions), analyticsPageView: model(c.pageViews), analyticsEvent: model(c.events),
      auditLog: { findFirst: jest.fn(() => Promise.resolve(null)), create: jest.fn(async ({ data }: any) => { await Promise.resolve(); rows.push(data); }) },
    };
    const prisma: any = { ...tx, $transaction: jest.fn((fn: any) => Promise.resolve(fn(tx))) };
    return { prisma, tx, rows };
  }
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];

  it('bulk delete: transaction preserved, audit row structure unchanged', async () => {
    const { prisma, tx, rows } = fakePrisma(counts(2, 3, 4, 5));
    const svc: any = new VisitorManagementService(prisma);
    const expected = counts(2, 3, 4, 5);
    const confirmation = svc.bulkDeleteConfirmation(ids, expected);
    const out: any = await svc.deleteSelectedVisitors({ visitorIds: ids, expectedVisitors: 2, expectedSessions: 3, expectedPageViews: 4, expectedEvents: 5, confirmation }, 'admin-1');
    expect(out.success).toBe(true);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(rows[0]).toEqual({ actorId: 'admin-1', action: 'visitor_analytics.visitor_bulk_delete', module: 'visitor_analytics', entityId: `visitor-bulk-delete:${confirmation}`, before: expected, after: expected });
  });
  it('bulk delete: a failing audit write still rejects inside the transaction (atomic, not best-effort)', async () => {
    const { prisma, tx } = fakePrisma();
    tx.auditLog.create = jest.fn(async () => { await Promise.resolve(); throw new Error('audit write failed'); });
    const svc: any = new VisitorManagementService(prisma);
    const confirmation = svc.bulkDeleteConfirmation(ids, counts());
    let err: any = null;
    try { await svc.deleteSelectedVisitors({ visitorIds: ids, expectedVisitors: 2, expectedSessions: 3, expectedPageViews: 4, expectedEvents: 5, confirmation }, 'admin-1'); } catch (e) { err = e; }
    expect(err).toBeTruthy();
  });
  it('retention cleanup: transaction preserved, audit row structure unchanged', async () => {
    const { prisma, tx, rows } = fakePrisma(counts(1, 1, 1, 1));
    const svc: any = new VisitorRetentionService(prisma);
    const now = new Date('2026-06-01T00:00:00.000Z'); // same clock for preview + cleanup (the confirmation token embeds the cutoff)
    const prev: any = await svc.preview({}, now);
    const out: any = await svc.cleanup({ confirm: true, confirmation: prev.confirmationToken, expectedVisitors: 1, expectedSessions: 1, expectedPageViews: 1, expectedEvents: 1 }, 'admin-1', now);
    expect(out.success).toBe(true);
    expect(tx.auditLog.create).toHaveBeenCalledTimes(1);
    expect(rows[0].action).toBe('visitor_analytics.retention_cleanup');
    expect(rows[0].actorId).toBe('admin-1');
    expect(Object.keys(rows[0].after).sort()).toEqual(['deletedEvents', 'deletedPageViews', 'deletedSessions', 'deletedVisitors', 'events', 'pageViews', 'sessions', 'visitors']);
    expect(Object.keys(rows[0].before).sort()).toEqual(['campaign', 'cutoff', 'retentionDays']);
  });
  it('data export audit: normal row unchanged; credential-like data in the payload is redacted', async () => {
    const rows: any[] = [];
    const svc: any = new VisitorDataExportService({ auditLog: { create: jest.fn(async ({ data }: any) => { await Promise.resolve(); rows.push(data); }) } } as any);
    await svc.audit({ dataset: 'page_views', format: 'csv', recordCount: 7, fromDate: '2026-01-01', toDate: '2026-01-31' }, 'admin-1');
    expect(rows[0].after).toEqual({ dataset: 'page_views', format: 'csv', recordCount: 7, fromDate: '2026-01-01', toDate: '2026-01-31', complete: true });
    await svc.audit({ dataset: 'page_views', format: { token: 'T', fmt: 'csv' }, recordCount: 1, fromDate: '2026-01-01', toDate: '2026-01-02' }, 'admin-1');
    expect(rows[1].after.format).toEqual({ token: R, fmt: 'csv' });
  });
});
