process.env.JWT_ACCESS_SECRET ??= 'test-only-secret-at-least-16-chars';
import { parseByteRange } from '../../common/utils/http-range.util';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { OrderStatus, Prisma, Role } from '@prisma/client';
import { InvoicesService } from './invoices.service';
import { InvoicesController } from './invoices.controller';
import { InvoiceDownloadController } from './invoice-download.controller';
import {
  applySnapshotToOrder,
  buildInvoiceSnapshot,
} from './invoice-snapshot.util';
import { PERMISSIONS_KEY } from '../../common/decorators/require-permissions.decorator';
import { ROLES_KEY } from '../../common/decorators/roles.decorator';

// In-memory stand-in for the two tables InvoicesService touches. Verifies the
// service's own logic (ownership, eligibility, idempotency, tokens); it does
// not prove Postgres behaviour (unique constraints, transactions).
function harness() {
  const orders: any[] = [
    {
      id: 'o-mine-confirmed',
      customerId: 'cust1',
      status: OrderStatus.CONFIRMED,
      customerName: 'Rahim',
      customerPhone: '01712345678',
      shippingAddress: 'House 1, Dhaka',
      subtotal: 2000,
      discountAmount: 0,
      deliveryCharge: 60,
      total: 2060,
      paymentStatus: 'UNPAID',
      items: [
        {
          productNameSnapshot: 'Helmet',
          skuSnapshot: 'H1',
          unitPrice: 1000,
          quantity: 2,
          lineTotal: 2000,
        },
      ],
      coupon: null,
    },
    {
      id: 'o-mine-pending',
      customerId: 'cust1',
      status: OrderStatus.PENDING,
      items: [],
      customerName: 'Rahim',
      customerPhone: '1',
      shippingAddress: 'x',
      subtotal: 0,
      discountAmount: 0,
      deliveryCharge: 0,
      total: 0,
    },
    {
      id: 'o-mine-cancelled',
      customerId: 'cust1',
      status: OrderStatus.CANCELLED,
      items: [],
      customerName: 'Rahim',
      customerPhone: '1',
      shippingAddress: 'x',
      subtotal: 0,
      discountAmount: 0,
      deliveryCharge: 0,
      total: 0,
    },
    {
      id: 'o-other',
      customerId: 'cust2',
      status: OrderStatus.CONFIRMED,
      items: [],
      customerName: 'Other',
      customerPhone: '2',
      shippingAddress: 'y',
      subtotal: 10,
      discountAmount: 0,
      deliveryCharge: 0,
      total: 10,
    },
  ];
  const invoices: any[] = [
    {
      id: 'inv-other',
      orderId: 'o-other',
      invoiceNumber: 'INV-202610-OTHER',
      snapshot: null,
      createdAt: new Date(),
    },
  ];
  let failNextCreateWithConflict = false;
  const withOrder = (i: any) => ({
    ...i,
    order: orders.find((o) => o.id === i.orderId),
  });

  const prisma: any = {
    order: {
      findUnique: jest.fn(async ({ where }: any) => {
        const o = orders.find((x) => x.id === where.id);
        return o
          ? { ...o, invoice: invoices.find((i) => i.orderId === o.id) ?? null }
          : null;
      }),
      findFirst: jest.fn(
        async ({ where }: any) =>
          orders.find(
            (o) => o.id === where.id && o.customerId === where.customerId,
          ) ?? null,
      ),
    },
    invoice: {
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.OR) {
          const k = where.OR[0].id;
          const i = invoices.find(
            (x) => x.id === k || x.invoiceNumber === k || x.orderId === k,
          );
          return i ? withOrder(i) : null;
        }
        const i = invoices.find(
          (x) =>
            x.orderId === where.orderId &&
            orders.find((o) => o.id === x.orderId)?.customerId ===
              where.order.customerId,
        );
        return i ? withOrder(i) : null;
      }),
      findUnique: jest.fn(
        async ({ where }: any) =>
          invoices.find((i) => i.orderId === where.orderId) ?? null,
      ),
      // 12C-A-F3: issuing is INSERT ... ON CONFLICT DO NOTHING (createMany + skipDuplicates). Models both unique constraints.
      createMany: jest.fn(async ({ data, skipDuplicates }: any) => {
        expect(skipDuplicates).toBe(true);
        let count = 0;
        for (const d of data) {
          if (failNextCreateWithConflict) {
            failNextCreateWithConflict = false;
            // a concurrent request issued it first
            invoices.push({
              id: 'inv-winner',
              orderId: d.orderId,
              invoiceNumber: 'INV-WINNER',
              snapshot: null,
              createdAt: new Date(),
            });
          }
          if (invoices.some((i) => i.orderId === d.orderId || i.invoiceNumber === d.invoiceNumber)) continue;
          invoices.push({ id: `inv-${invoices.length + 1}`, createdAt: new Date(), ...d });
          count++;
        }
        return { count };
      }),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(
          invoices.find((i) => i.id === where.id),
          data,
        ),
      ),
    },
  };
  const service = new InvoicesService(prisma);
  return {
    service,
    prisma,
    invoices,
    orders,
    raceOnNextCreate: () => {
      failNextCreateWithConflict = true;
    },
  };
}

describe('InvoicesService — customer access', () => {
  it('a confirmed order lazily gets exactly one invoice, with a frozen snapshot, and reuses it', async () => {
    const h = harness();
    const a: any = await h.service.findMyInvoiceByOrder(
      'cust1',
      'o-mine-confirmed',
    );
    const b: any = await h.service.findMyInvoiceByOrder(
      'cust1',
      'o-mine-confirmed',
    );
    expect(a.invoiceNumber).toMatch(/^INV-\d{6}-/);
    expect(b.id).toBe(a.id);
    expect(
      h.invoices.filter((i) => i.orderId === 'o-mine-confirmed'),
    ).toHaveLength(1);
    expect(
      h.invoices.find((i) => i.orderId === 'o-mine-confirmed').snapshot,
    ).toMatchObject({ total: 2060, customerName: 'Rahim' });
  });

  it('a pending order has no invoice and none is created', async () => {
    const h = harness();
    await expect(
      h.service.findMyInvoiceByOrder('cust1', 'o-mine-pending'),
    ).rejects.toThrow(/once the order is confirmed/);
    expect(h.invoices.some((i) => i.orderId === 'o-mine-pending')).toBe(false);
  });

  it('a cancelled order that never had an invoice does not get one', async () => {
    const h = harness();
    await expect(
      h.service.findMyInvoiceByOrder('cust1', 'o-mine-cancelled'),
    ).rejects.toThrow(NotFoundException);
    expect(h.invoices.some((i) => i.orderId === 'o-mine-cancelled')).toBe(
      false,
    );
  });

  it('an already-issued invoice stays downloadable after the order is later cancelled', async () => {
    const h = harness();
    const first: any = await h.service.findMyInvoiceByOrder(
      'cust1',
      'o-mine-confirmed',
    );
    h.orders[0].status = OrderStatus.CANCELLED;
    const again: any = await h.service.findMyInvoiceByOrder(
      'cust1',
      'o-mine-confirmed',
    );
    expect(again.id).toBe(first.id);
  });

  it("a customer cannot reach another customer's invoice (404, no token minted)", async () => {
    const h = harness();
    await expect(
      h.service.findMyInvoiceByOrder('cust1', 'o-other'),
    ).rejects.toThrow(NotFoundException);
    await expect(h.service.getMyPdfBuffer('cust1', 'o-other')).rejects.toThrow(
      NotFoundException,
    );
    await expect(
      h.service.createMyDownloadToken('cust1', 'o-other'),
    ).rejects.toThrow(NotFoundException);
    // and the other customer's invoice was not touched / duplicated
    expect(h.invoices).toHaveLength(1);
  });

  it.each(['undefined', 'null', '', 'not-a-real-id', '../../etc/passwd'])(
    'invalid order id %s → 404',
    async (id) => {
      const h = harness();
      await expect(h.service.findMyInvoiceByOrder('cust1', id)).rejects.toThrow(
        NotFoundException,
      );
    },
  );

  it('two concurrent first-access requests end with a single invoice (loser reuses the winner)', async () => {
    const h = harness();
    h.raceOnNextCreate();
    const inv: any = await h.service.findMyInvoiceByOrder(
      'cust1',
      'o-mine-confirmed',
    );
    expect(inv.invoiceNumber).toBe('INV-WINNER');
    expect(
      h.invoices.filter((i) => i.orderId === 'o-mine-confirmed'),
    ).toHaveLength(1);
  });
});

describe('InvoicesService — admin access and manual issue', () => {
  it('admin can open an invoice by invoice id, invoice number or order id; unknown ids are 404', async () => {
    const h = harness();
    await expect(h.service.findOne('inv-other')).resolves.toMatchObject({
      invoiceNumber: 'INV-202610-OTHER',
    });
    await expect(h.service.findOne('INV-202610-OTHER')).resolves.toMatchObject({
      id: 'inv-other',
    });
    await expect(h.service.findOne('o-other')).resolves.toMatchObject({
      id: 'inv-other',
    });
    await expect(h.service.findOne('undefined')).rejects.toThrow(
      NotFoundException,
    );
  });

  it('manual issue: refuses a PENDING order, refuses a duplicate, issues for a confirmed order', async () => {
    const h = harness();
    await expect(
      h.service.create({ orderId: 'o-mine-pending' } as any),
    ).rejects.toThrow(/once the order has been confirmed/);
    await expect(h.service.create({ orderId: 'nope' } as any)).rejects.toThrow(
      BadRequestException,
    );
    const inv: any = await h.service.create({
      orderId: 'o-mine-confirmed',
    } as any);
    expect(inv.orderId).toBe('o-mine-confirmed');
    await expect(
      h.service.create({ orderId: 'o-mine-confirmed' } as any),
    ).rejects.toThrow(ConflictException);
    expect(
      h.invoices.filter((i) => i.orderId === 'o-mine-confirmed'),
    ).toHaveLength(1);
  });

  it('PDF rendering returns a PDF buffer for admin and customer paths', async () => {
    const h = harness();
    const adminBuf = await h.service.getPdfBuffer('inv-other');
    expect(adminBuf.subarray(0, 4).toString()).toBe('%PDF');
    const myBuf = await h.service.getMyPdfBuffer('cust1', 'o-mine-confirmed');
    expect(myBuf.subarray(0, 4).toString()).toBe('%PDF');
  });
});

describe('Invoice snapshot is frozen', () => {
  it('later edits to the order do not change what the invoice renders; payment state stays live', () => {
    const live = {
      customerName: 'EDITED',
      shippingAddress: 'NEW',
      total: 9999,
      paymentStatus: 'PAID',
      items: [] as any[],
    };
    const snap = buildInvoiceSnapshot({
      customerName: 'Rahim',
      customerPhone: '1',
      shippingAddress: 'House 1',
      subtotal: 2000,
      discountAmount: 0,
      deliveryCharge: 60,
      total: 2060,
      items: [
        {
          productNameSnapshot: 'Helmet',
          unitPrice: 1000,
          quantity: 2,
          lineTotal: 2000,
        },
      ],
    });
    const out = applySnapshotToOrder(live, snap);
    expect(out).toMatchObject({
      customerName: 'Rahim',
      shippingAddress: 'House 1',
      total: 2060,
      paymentStatus: 'PAID',
    });
    expect(out.items).toHaveLength(1);
  });
  it('an invoice without a snapshot (issued before this release) renders from the live order unchanged', () => {
    const live = { customerName: 'A', total: 5 };
    expect(applySnapshotToOrder(live, null)).toBe(live);
  });
});

describe('Invoice download tokens and endpoints', () => {
  it('mint → resolve works within the window, and returns the right invoice', async () => {
    const h = harness();
    const { token } = await h.service.createMyDownloadToken(
      'cust1',
      'o-mine-confirmed',
    );
    expect(token).toBeDefined();
    const { invoice, buffer } = await h.service.resolveDownloadToken(token);
    expect(invoice.orderId).toBe('o-mine-confirmed');
    expect(buffer.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('an unknown / expired / "undefined" token is a clear 404, not a server error', async () => {
    const h = harness();
    await expect(h.service.resolveDownloadToken('undefined')).rejects.toThrow(
      /expired/,
    );
    await expect(
      h.service.resolveDownloadToken('11111111-1111-4111-8111-111111111111'),
    ).rejects.toThrow(NotFoundException);
    // tampered signature / another invoice id / expired expiry are all rejected
    const { token } = await h.service.createMyDownloadToken(
      'cust1',
      'o-mine-confirmed',
    );
    const [v, id, exp, sig] = token.split('.');
    await expect(
      h.service.resolveDownloadToken(
        [v, id, exp, sig.slice(0, -1) + (sig.endsWith('A') ? 'B' : 'A')].join(
          '.',
        ),
      ),
    ).rejects.toThrow(NotFoundException);
    await expect(
      h.service.resolveDownloadToken([v, 'inv-other', exp, sig].join('.')),
    ).rejects.toThrow(NotFoundException);
    await expect(
      h.service.resolveDownloadToken(
        [v, id, String(Number(exp) - 3600), sig].join('.'),
      ),
    ).rejects.toThrow(NotFoundException);
  });

  it('the public download route is a GET that returns application/pdf named after the invoice number', async () => {
    const h = harness();
    const { token } = await h.service.createDownloadToken('inv-other');
    const controller = new InvoiceDownloadController(h.service);
    const headers: Record<string, string> = {};
    let sent: any;
    const res: any = {
      set: (v: any, value?: any) => {
        if (typeof v === 'string') headers[v] = value;
        else Object.assign(headers, v);
        return res;
      },
      status: (_code: number) => res,
      end: (b: any) => { sent = b; },
      send: (b: any) => {
        sent = b;
      },
    };
    await controller.download(token, { headers: {} } as any, res);
    expect(headers['Content-Type']).toBe('application/pdf');
    expect(headers['Content-Disposition']).toBe(
      'attachment; filename="INV-202610-OTHER.pdf"',
    );
    expect(headers['Cache-Control']).toBe('no-store');
    expect(sent.subarray(0, 4).toString()).toBe('%PDF');
  });

  it('customer download/token routes are customer-only; admin invoice routes need permissions', () => {
    const meta = (k: string, f: any) => (Reflect as any).getMetadata(k, f);
    const proto: any = InvoicesController.prototype;
    for (const n of [
      'findMyInvoice',
      'downloadMyInvoicePdf',
      'createMyPdfToken',
    ]) {
      expect(meta(ROLES_KEY, proto[n])).toEqual([Role.CUSTOMER]);
    }
    for (const n of [
      'findAll',
      'findOne',
      'downloadPdf',
      'createPdfToken',
      'create',
      'update',
    ]) {
      expect(meta(PERMISSIONS_KEY, proto[n])?.length).toBeGreaterThan(0);
    }
  });
});

describe('parseByteRange (invoice download resume)', () => {
  it('handles partial, open-ended, suffix, clamped, malformed and unsatisfiable ranges', () => {
    expect(parseByteRange(undefined, 1000)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=0-99', 1000)).toEqual({
      kind: 'partial',
      start: 0,
      end: 99,
    });
    expect(parseByteRange('bytes=500-', 1000)).toEqual({
      kind: 'partial',
      start: 500,
      end: 999,
    });
    expect(parseByteRange('bytes=-100', 1000)).toEqual({
      kind: 'partial',
      start: 900,
      end: 999,
    });
    expect(parseByteRange('bytes=900-5000', 1000)).toEqual({
      kind: 'partial',
      start: 900,
      end: 999,
    });
    expect(parseByteRange('bytes=1000-', 1000)).toEqual({
      kind: 'unsatisfiable',
    });
    expect(parseByteRange('bytes=-0', 1000)).toEqual({ kind: 'unsatisfiable' });
    expect(parseByteRange('bytes=50-10', 1000)).toEqual({ kind: 'none' });
    expect(parseByteRange('bytes=0-1,5-9', 1000)).toEqual({ kind: 'none' });
    expect(parseByteRange('items=0-5', 1000)).toEqual({ kind: 'none' });
  });
});
