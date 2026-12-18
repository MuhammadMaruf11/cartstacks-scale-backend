import { BadRequestException } from '@nestjs/common';
import { AccountingService } from './accounting.service';
import { CSV_BOM } from './csv.util';
import { EXPORT_BATCH, EXPORT_ROW_CAP } from './expense.constants';

// Fake of only the calls the export path makes. findMany honours cursor+skip+take
// like Prisma, so the keyset batching is really exercised.
function txRows(n: number, over: (i: number) => object = () => ({})) {
  return Array.from({ length: n }, (_, i) => ({
    id: `p${String(i).padStart(5, '0')}`,
    createdAt: new Date('2026-10-10T05:00:00Z'),
    gateway: 'cod', amount: 100 + i, status: i % 10 === 0 ? 'REFUNDED' : 'PAID', txnId: null, reason: null, source: 'ADMIN_PAYMENTS',
    platformFeeAmount: i % 10 === 0 ? 0 : null,
    order: { id: `o${i}`, orderNumber: `BK-${i}`, total: 5000 },
    recordedBy: { id: 'u1', name: 'Rahim' },
    ...over(i),
  }));
}
function service(rows: any[], opts: { count?: number; expenseRows?: any[]; expenseCount?: number } = {}) {
  const calls = { findMany: 0 };
  const prisma: any = {
    payment: {
      count: async () => opts.count ?? rows.length,
      findMany: async ({ take, cursor, skip }: any) => {
        calls.findMany++;
        let start = 0;
        if (cursor) start = rows.findIndex((r) => r.id === cursor.id) + (skip ?? 0);
        return rows.slice(start, start + take);
      },
    },
  };
  const expenses: any = {
    countForExport: async () => opts.expenseCount ?? (opts.expenseRows ?? []).length,
    exportBatch: async (_q: any, after: string | undefined, take: number) => {
      const r = opts.expenseRows ?? [];
      const start = after ? r.findIndex((x) => x.id === after) + 1 : 0;
      return r.slice(start, start + take);
    },
  };
  return { svc: new AccountingService(prisma, expenses), calls };
}
async function collect(gen: AsyncGenerator<string>) {
  let s = '';
  for await (const c of gen) s += c;
  return s;
}
const Q = { from: '2026-10-01', to: '2026-10-31' };

describe('CSV export', () => {
  it('starts with the UTF-8 BOM and a header, one line per transaction, CRLF endings', async () => {
    const { svc } = service(txRows(3));
    const out = await collect(svc.exportCsv('transactions', Q));
    expect(out.startsWith(CSV_BOM)).toBe(true);
    const lines = out.slice(1).split('\r\n').filter(Boolean);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toBe('Recorded at (Asia/Dhaka),Order,Type,Method,Amount,Counted amount,Platform fee portion,COD fee portion,Status,Reference,Reason,Source,Recorded by');
    expect(lines[1]).toContain('2026-10-10 11:00,BK-0,REFUND,COD,100,100,0,,REFUNDED');
  });
  it('batches by keyset: 2,500 rows come out exactly once, in order, over 3 queries', async () => {
    const { svc, calls } = service(txRows(2500));
    const out = await collect(svc.exportCsv('transactions', Q));
    const orders = out.split('\r\n').filter(Boolean).slice(1).map((l) => l.split(',')[1]);
    expect(orders).toHaveLength(2500);
    expect(new Set(orders).size).toBe(2500);
    expect(orders[0]).toBe('BK-0'); expect(orders[2499]).toBe('BK-2499');
    expect(calls.findMany).toBe(Math.ceil(2500 / EXPORT_BATCH));
  });
  it('an exact multiple of the batch size does not loop forever or drop the last row', async () => {
    const { svc } = service(txRows(EXPORT_BATCH * 2));
    const out = await collect(svc.exportCsv('transactions', Q));
    expect(out.split('\r\n').filter(Boolean).length).toBe(EXPORT_BATCH * 2 + 1);
  });
  it('spreadsheet formulas in free text (reason/reference) are neutralised', async () => {
    const { svc } = service(txRows(1, () => ({ reason: '=HYPERLINK("http://evil","x")', txnId: '+8801000000000' })));
    const out = await collect(svc.exportCsv('transactions', Q));
    expect(out).toContain(`"'=HYPERLINK(""http://evil"",""x"")"`);
    expect(out).toContain(`'+8801000000000`);
  });
  it('never exports personal customer data columns', async () => {
    const { svc } = service(txRows(2));
    const out = await collect(svc.exportCsv('transactions', Q));
    expect(/phone|address|email|customer/i.test(out.split('\r\n')[0])).toBe(false);
    const orders = await collect(service([]).svc.exportCsv('expenses', Q));
    expect(/phone|address|email|customer/i.test(orders)).toBe(false);
  });
  it('an export above the row cap is refused BEFORE anything is streamed (no silent truncation)', async () => {
    const { svc } = service([], { count: EXPORT_ROW_CAP + 1 });
    await expect(svc.assertExportable('transactions', Q)).rejects.toThrow(/exceed 50000 rows/);
    expect((await service([], { count: EXPORT_ROW_CAP }).svc.assertExportable('transactions', Q))).toBe(EXPORT_ROW_CAP);
  });
  it('bad dates are refused before streaming', async () => {
    const { svc } = service([]);
    await expect(svc.assertExportable('transactions', { from: '2026-13-01', to: '2026-13-02' })).rejects.toThrow(BadRequestException);
  });
  it('expenses export writes real numbers and the void reason', async () => {
    const e = { id: 'e1', expenseDate: new Date('2026-10-02T00:00:00Z'), category: 'PACKAGING', method: 'CASH', amount: '1250.50', description: 'Boxes, tape', reference: null, status: 'VOIDED', version: 2, createdBy: { name: 'Admin' }, voidReason: 'duplicate' };
    const { svc } = service([], { expenseRows: [e] });
    const out = await collect(svc.exportCsv('expenses', Q));
    expect(out).toContain('2026-10-02,PACKAGING,CASH,1250.5,"Boxes, tape",,VOIDED,2,Admin,duplicate');
  });
});
