import { ForbiddenException } from '@nestjs/common';
import { PaymentStatus, Role } from '@prisma/client';
import { OrdersService } from './orders.service';

const baseOrder = (over: Record<string, unknown> = {}) => ({
  id: 'order-1', orderNumber: 'BK000001', status: 'PENDING', paymentStatus: PaymentStatus.UNPAID,
  subtotal: 2000, discountAmount: 100, deliveryCharge: 60, platformFee: 37, feeKind: 'COD',
  codFeeSnapshot: 37, codFeeManual: true, paymentMethodSnapshot: 'cod', deletedAt: null,
  importSource: null, shippingAddressSnapshot: { divisionId: 'dhaka-division', districtId: 'dhaka', thanaId: 'dhaka.dhanmondi' },
  invoice: { id: 'invoice-1', total: 1997, snapshot: { total: 1997, platformFee: 37 } },
  payments: [{ id: 'payment-1', gateway: 'cod', amount: 1997, status: PaymentStatus.UNPAID, txnId: null, rawResponse: null, recordedById: null, source: null }],
  ...over,
});

function harness(order = baseOrder()) {
  const events: any[] = [];
  const audits: any[] = [];
  const tx: any = {
    $queryRaw: jest.fn(async () => [{ id: order.id }]),
    orderImportRow: { findFirst: jest.fn(async () => null) },
    order: {
      findUnique: jest.fn(async () => order),
      update: jest.fn(async ({ data }: any) => Object.assign(order, data)),
    },
    payment: {
      update: jest.fn(async ({ where, data }: any) => {
        const row = order.payments.find((p: any) => p.id === where.id);
        Object.assign(row, data);
        return row;
      }),
    },
    orderEvent: { create: jest.fn(async ({ data }: any) => { events.push(data); return { id: `event-${events.length}` }; }) },
  };
  const prisma: any = {
    user: { findUnique: jest.fn(async () => ({ id: 'super', role: Role.SUPER_ADMIN, isActive: true })) },
    $transaction: jest.fn(async (cb: any) => cb(tx)),
  };
  const audit = { record: jest.fn(async (entry: any) => { audits.push(entry); }) };
  const service = new (OrdersService as any)(prisma, {}, {}, {}, {}, {}, audit) as OrdersService;
  return { service, prisma, tx, order, events, audits };
}

describe('Super Admin payment method edit integration', () => {
  it.each(['bkash', 'nagad', 'bank'])('COD to %s zeros current COD fee and aligns only the untouched unpaid placeholder', async (method) => {
    const h = harness();
    await h.service.updatePaymentMethod('order-1', method, 'super');
    expect(h.order).toMatchObject({ paymentMethodSnapshot: method, platformFee: 0, feeKind: 'PLATFORM', total: 1960, codFeeSnapshot: 37, codFeeManual: true });
    expect(h.order.payments[0]).toMatchObject({ gateway: method, amount: 1960, status: PaymentStatus.UNPAID });
    expect(h.events).toHaveLength(1);
    expect(h.audits).toHaveLength(1);
  });

  it('switching back after service reconstruction restores the saved manual fee and total', async () => {
    const h = harness();
    await h.service.updatePaymentMethod('order-1', 'bkash', 'super');
    const reloaded = harness(h.order);
    await reloaded.service.updatePaymentMethod('order-1', 'cod', 'super');
    expect(reloaded.order).toMatchObject({ paymentMethodSnapshot: 'cod', platformFee: 37, feeKind: 'COD', total: 1997, codFeeSnapshot: 37 });
    expect(reloaded.order.payments[0]).toMatchObject({ gateway: 'cod', amount: 1997 });
  });

  it('never rewrites a payment with transaction, provider response, attribution, or paid status', async () => {
    const historic = { id: 'payment-1', gateway: 'cod', amount: 100, status: PaymentStatus.PAID, txnId: 'txn-9', rawResponse: { id: 'provider-9' }, recordedById: 'staff-1', source: 'ADMIN_PAYMENTS' };
    const h = harness(baseOrder({ paymentStatus: PaymentStatus.PAID, payments: [historic] }));
    await h.service.updatePaymentMethod('order-1', 'bank', 'super');
    expect(h.tx.payment.update).not.toHaveBeenCalled();
    expect(h.order.payments[0]).toEqual(historic);
    expect(h.events).toHaveLength(1);
  });

  it('keeps an issued invoice as its immutable historical snapshot while recording an auditable order change', async () => {
    const h = harness();
    const originalInvoice = structuredClone(h.order.invoice);
    await h.service.updatePaymentMethod('order-1', 'bank', 'super');
    expect(h.order.invoice).toEqual(originalInvoice);
    expect(h.events[0]).toMatchObject({ type: 'DETAILS_EDITED', metadata: { paymentMethodChanged: true, fields: ['paymentMethod', 'platformFee', 'total'] } });
    expect(h.audits[0]).toMatchObject({ action: 'order.payment_method_change', before: { paymentMethod: 'cod', platformFee: 37, total: 1997 }, after: { paymentMethod: 'bank', platformFee: 0, total: 1960 } });
  });

  it('rejects Admin and Staff actors even if their caller reaches the service', async () => {
    for (const role of [Role.ADMIN, Role.STAFF]) {
      const h = harness();
      h.prisma.user.findUnique.mockResolvedValueOnce({ id: 'lower-user', role, isActive: true });
      await expect(h.service.updatePaymentMethod('order-1', 'bkash', 'lower-user')).rejects.toBeInstanceOf(ForbiddenException);
      expect(h.prisma.$transaction).not.toHaveBeenCalled();
    }
  });
});
