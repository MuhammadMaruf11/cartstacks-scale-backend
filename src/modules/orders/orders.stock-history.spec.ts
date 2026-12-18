/* eslint-disable @typescript-eslint/no-explicit-any */
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { OrdersService } from './orders.service';

// PHASE 11CB — MOCKED unit tests of the REAL OrdersService.updateItems / updateStatus wiring: net stock deltas, replay
// protection and the order-history events. The transaction is an in-memory double that snapshots state and restores it
// when the callback throws, so "rolled back" is observable. It verifies OrdersService's own logic; it does NOT prove
// PostgreSQL behaviour (row locks, the real UNIQUE indexes) — that needs the database-backed run.

const CLIENT_KEY = 'retry-key-0123456789abcdef';

function harness(opts?: { importSource?: string | null; items?: any[]; legacy?: boolean }) {
  const state: any = {
    order: {
      id: 'o1',
      orderNumber: 'BK-1',
      status: OrderStatus.PENDING,
      paymentStatus: 'UNPAID',
      importSource: opts?.importSource ?? null,
      couponId: null,
      deliveryZoneId: null,
      deliveryZoneNameSnapshot: null,
      subtotal: 2000,
      discountAmount: 0,
      deliveryCharge: 0,
      platformFee: 0,
      total: 2000,
      invoice: null,
      deletedAt: null,
      deletedById: null,
      deleteReason: null,
      payments: [{ id: 'pay1', status: 'UNPAID', txnId: null, amount: 2000 }],
      items: opts?.items ?? [
        { id: 'it0', productId: 'p1', productVariationId: 'v1', productNameSnapshot: 'Helmet', skuSnapshot: 'HEL-1', unitPrice: 1000, quantity: 2, campaignId: null },
      ],
    },
    products: {
      p1: { id: 'p1', name: 'Helmet', isActive: true, isPublished: true, campaigns: [], flashSales: [] },
      p2: { id: 'p2', name: 'Gloves', isActive: true, isPublished: true, campaigns: [], flashSales: [] },
    },
    variations: {
      v1: { id: 'v1', productId: 'p1', sku: 'HEL-1', price: 1000, salePrice: null, weight: 1 },
      v2: { id: 'v2', productId: 'p2', sku: 'GLV-1', price: 500, salePrice: null, weight: 0.5 },
    },
    inventory: {
      v1: { id: 'inv1', productVariationId: 'v1', quantity: 10 },
      v2: { id: 'inv2', productVariationId: 'v2', quantity: 5 },
    },
    ledger: [] as any[],
    // 11EC-F: ledger rows that already existed BEFORE the test started (the order's creation deduction). Kept apart from
    // `ledger` so the tests' own assertions only see movements made during the test. `legacy: true` = an order placed before
    // the ledger existed: no OUT history at all.
    priorLedger: [] as any[],
    events: [] as any[],
  };
  if (!opts?.legacy && !opts?.importSource) {
    for (const it of (opts?.items ?? state.order.items) as any[]) {
      const inv = it.productVariationId ? (state.inventory as any)[it.productVariationId] : null;
      if (inv) state.priorLedger.push({ inventoryId: inv.id, type: 'OUT', quantity: -it.quantity, refOrderId: 'o1' });
    }
  }
  const flags = { failEventWrite: false };
  let txChain: Promise<unknown> = Promise.resolve();
  const clone = (o: any) => JSON.parse(JSON.stringify(o));
  const uniqueError = (target: string) => Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { target: [target] } });

  const tx: any = {
    order: {
      updateMany: async ({ where, data }: any) => {
        if (state.order.id !== where.id || (where.status && state.order.status !== where.status)) return { count: 0 };
        // 11CC soft delete: `deletedAt: null` = live only, `{ not: null }` = deleted only
        if (where.deletedAt === null && state.order.deletedAt) return { count: 0 };
        if (where.deletedAt && where.deletedAt.not === null && !state.order.deletedAt) return { count: 0 };
        Object.assign(state.order, data);
        return { count: 1 };
      },
      findUniqueOrThrow: async () => clone(state.order),
      findUnique: async () => ({ ...clone(state.order), items: clone(state.order.items ?? []), coupon: null }), // ensureInvoice() re-reads the order
      update: async ({ data }: any) => Object.assign(state.order, data),
    },
    orderEvent: {
      count: async ({ where }: any) => state.events.filter((e: any) => e.orderId === where.orderId && e.type === where.type).length,
      findUnique: async ({ where }: any) => state.events.find((e: any) => e.dedupeKey === where.dedupeKey) ?? null,
      create: async ({ data }: any) => {
        if (flags.failEventWrite) throw new Error('simulated history failure');
        if (data.dedupeKey && state.events.some((e: any) => e.dedupeKey === data.dedupeKey)) throw uniqueError('dedupeKey');
        const row = { id: `ev${state.events.length + 1}`, createdAt: new Date(), ...data };
        state.events.push(row);
        return row;
      },
    },
    product: { findUnique: async ({ where }: any) => state.products[where.id] ?? null },
    productVariation: {
      findUnique: async ({ where }: any) => {
        const v = state.variations[where.id];
        return v ? { ...v, inventory: state.inventory[v.id] ?? null } : null;
      },
      findMany: async ({ where }: any) =>
        Object.values(state.variations)
          .filter((v: any) => v.productId === where.productId)
          .map((v: any) => ({ ...v, inventory: state.inventory[v.id] ?? null })),
    },
    inventory: {
      findUnique: async ({ where }: any) =>
        (Object.values(state.inventory) as any[]).find((i) => (where.id ? i.id === where.id : i.productVariationId === where.productVariationId)) ?? null,
      updateMany: async ({ where, data }: any) => {
        const inv: any = (Object.values(state.inventory) as any[]).find((i) => i.id === where.id);
        if (!inv || (where.quantity?.gte !== undefined && inv.quantity < where.quantity.gte)) return { count: 0 };
        inv.quantity -= data.quantity.decrement;
        return { count: 1 };
      },
      update: async ({ where, data }: any) => {
        const inv: any = (Object.values(state.inventory) as any[]).find((i) => i.id === where.id);
        inv.quantity += data.quantity.increment;
        return inv;
      },
    },
    stockLedger: {
      findUnique: async ({ where }: any) => state.ledger.find((l: any) => l.dedupeKey === where.dedupeKey) ?? null,
      findMany: async ({ where }: any) =>
        [...state.priorLedger, ...state.ledger].filter(
          (l: any) => l.refOrderId === where.refOrderId && l.inventoryId === where.inventoryId && where.type.in.includes(l.type),
        ),
      create: async ({ data }: any) => {
        if (data.dedupeKey && state.ledger.some((l: any) => l.dedupeKey === data.dedupeKey)) throw uniqueError('dedupeKey');
        state.ledger.push({ ...data });
        return data;
      },
    },
    orderItem: {
      deleteMany: async () => {
        state.order.items = [];
        return { count: 1 };
      },
      createMany: async ({ data }: any) => {
        state.order.items = data.map((d: any, n: number) => ({ id: `it-new-${n}`, ...d }));
        return { count: data.length };
      },
    },
    payment: {
      update: async ({ data }: any) => {
        state.order.payments[0].amount = data.amount;
        return state.order.payments[0];
      },
    },
    invoice: (() => {
      let row: any = null; // 12C-A-F3: issuing is createMany(skipDuplicates) + read-back
      return {
        findUnique: async () => row,
        createMany: async ({ data }: any) => ((row = { id: 'inv-doc', ...data[0] }), { count: 1 }),
      };
    })(),
    deliveryCharge: { findUnique: async () => null },
  };

  const prisma: any = {
    orderEvent: { findUnique: jest.fn(async ({ where }: any) => state.events.find((e: any) => e.dedupeKey === where.dedupeKey) ?? null) },
    auditLog: { findMany: jest.fn(async () => []) },
    // Transactions are serialised (a row lock): a rollback must only undo THIS transaction, never a concurrent winner's commit.
    $transaction: (cb: any) => {
      const run = async () => {
        const snapshot = clone({ order: state.order, inventory: state.inventory, ledger: state.ledger, events: state.events });
        try {
          return await cb(tx);
        } catch (e) {
          state.order = snapshot.order;
          state.inventory = snapshot.inventory;
          state.ledger = snapshot.ledger;
          state.events = snapshot.events;
          throw e;
        }
      };
      const result = txChain.then(run, run);
      txChain = result.catch(() => undefined);
      return result;
    },
  };
  const granted = new Set<string>(['*']);
  const permissions: any = { userHasPermission: jest.fn(async (_u: string, key: string) => granted.has('*') || granted.has(key)) };
  const auditLog: any = { record: jest.fn(async () => undefined) };
  const jobs: any = { enqueue: jest.fn(async () => 'job-1'), nudge: jest.fn() };
  const svc = new (OrdersService as any)(prisma, {}, {}, jobs, permissions, { publish: jest.fn() }, auditLog) as OrdersService;
  // findOne is the (unrelated) read path; here it just returns a fresh copy of the current state.
  const findOne = jest.spyOn(svc, 'findOne').mockImplementation(async (_id: string, o?: any) => {
    if (state.order.deletedAt && !o?.includeDeleted) throw new NotFoundException('Order not found');
    return clone(state.order);
  });
  const refresh = jest.spyOn(svc as any, 'refreshProductsAfterStockChange').mockResolvedValue(undefined);
  return { svc, state, prisma, auditLog, findOne, refresh, flags, granted, qty: (v: string) => state.inventory[v].quantity };
}

const edit = (items: { productId: string; productVariationId: string; quantity: number }[]) => ({ items }) as any;

describe('OrdersService.updateItems — stock deltas', () => {
  it('increasing a quantity deducts only the difference and records who/what in one ITEMS_EDITED event', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]), 'admin1');

    expect(h.qty('v1')).toBe(7); // 10 - (5 - 2)
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.ledger[0]).toMatchObject({ type: 'OUT', quantity: -3, refOrderId: 'o1', createdById: 'admin1' });
    expect(h.state.ledger[0].dedupeKey).toEqual(expect.any(String));

    expect(h.state.events).toHaveLength(1);
    expect(h.state.events[0]).toMatchObject({
      orderId: 'o1', orderNumberSnapshot: 'BK-1', type: 'ITEMS_EDITED', actorType: 'ADMIN', actorId: 'admin1',
      metadata: {
        changes: [{ variationId: 'v1', from: 2, to: 5, kind: 'QUANTITY_CHANGED' }],
        stockMoves: [{ variationId: 'v1', delta: 3, ledger: 'OUT' }],
        totals: { before: { total: 2000 }, after: { total: 5000 } },
      },
    });
    expect(h.state.order.total).toBe(5000);
    expect(h.state.order.payments[0].amount).toBe(5000);
    expect(h.auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'order.update_items', entityId: 'o1', actorId: 'admin1' }));
  });

  it('decreasing a quantity restores only the difference', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 1 }]), 'admin1');
    expect(h.qty('v1')).toBe(11); // 10 + (2 - 1)
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.ledger[0]).toMatchObject({ type: 'RETURN', quantity: 1 });
  });

  it('swapping a line reverses the old variation and applies the new one', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([{ productId: 'p2', productVariationId: 'v2', quantity: 3 }]), 'admin1');
    expect(h.qty('v1')).toBe(12); // the old 2 units are back
    expect(h.qty('v2')).toBe(2); // 5 - 3
    expect(h.state.ledger.map((l: any) => l.type)).toEqual(['RETURN', 'OUT']);
    expect(h.state.events[0].metadata.changes.map((c: any) => c.kind).sort()).toEqual(['ADDED', 'REMOVED']);
  });

  it('insufficient stock rejects the edit and rolls back stock, ledger and history together', async () => {
    const h = harness();
    await expect(h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 50 }]), 'admin1')).rejects.toBeInstanceOf(BadRequestException);
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger).toHaveLength(0);
    expect(h.state.events).toHaveLength(0);
    expect(h.state.order.items[0].quantity).toBe(2);
  });

  it('a history write that fails rolls the stock movement back (history and stock are one atomic fact)', async () => {
    const h = harness();
    h.flags.failEventWrite = true;
    await expect(h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]), 'admin1')).rejects.toThrow('simulated history failure');
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger).toHaveLength(0);
  });

  it('an edit that changes nothing moves no stock and records no event', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 2 }]), 'admin1');
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger).toHaveLength(0);
    expect(h.state.events).toHaveLength(0);
  });
});

describe('OrdersService.updateItems — repeated requests / retries', () => {
  it('a retry with the same Idempotency-Key returns the order without a second stock movement or event', async () => {
    const h = harness();
    const dto = edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]);
    await h.svc.updateItems('o1', dto, 'admin1', CLIENT_KEY);
    await h.svc.updateItems('o1', dto, 'admin1', CLIENT_KEY);
    await h.svc.updateItems('o1', dto, 'admin1', CLIENT_KEY);
    expect(h.qty('v1')).toBe(7); // deducted ONCE
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.events).toHaveLength(1);
  });

  it('a concurrent retry that slips past the first check is recognised under the order lock', async () => {
    const h = harness();
    const dto = edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]);
    await h.svc.updateItems('o1', dto, 'admin1', CLIENT_KEY);
    // the pre-transaction lookup misses (the first request had not committed when it ran) ...
    h.prisma.orderEvent.findUnique.mockResolvedValueOnce(null);
    // ... so the replay must be caught INSIDE the transaction
    await h.svc.updateItems('o1', dto, 'admin1', CLIENT_KEY);
    expect(h.qty('v1')).toBe(7);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.events).toHaveLength(1);
  });

  it('the same key reused for a DIFFERENT change is rejected, not treated as a retry', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]), 'admin1', CLIENT_KEY);
    await expect(
      h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 9 }]), 'admin1', CLIENT_KEY),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(h.qty('v1')).toBe(7);
    expect(h.state.ledger).toHaveLength(1);
  });

  it('a retry without a key is naturally idempotent: the second identical request has no difference to apply', async () => {
    const h = harness();
    const dto = edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]);
    await h.svc.updateItems('o1', dto, 'admin1');
    await h.svc.updateItems('o1', dto, 'admin1');
    expect(h.qty('v1')).toBe(7);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.events).toHaveLength(1);
  });

  it('successive different edits each record their own event and difference (up, then back down)', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]), 'admin1');
    await h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 2 }]), 'admin1');
    expect(h.qty('v1')).toBe(10); // back to where it started: no drift
    expect(h.state.ledger.map((l: any) => l.type)).toEqual(['OUT', 'RETURN']);
    expect(h.state.events).toHaveLength(2);
    expect(h.state.events[0].dedupeKey).not.toBe(h.state.events[1].dedupeKey);
  });

  it('rejects a malformed Idempotency-Key before touching anything', async () => {
    const h = harness();
    await expect(h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]), 'admin1', 'short')).rejects.toBeInstanceOf(BadRequestException);
    expect(h.qty('v1')).toBe(10);
  });
});

describe('imported orders stay stock-neutral', () => {
  it('items of an imported order cannot be edited, so no stock can move', async () => {
    const h = harness({ importSource: 'Shop X' });
    await expect(h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]), 'admin1')).rejects.toBeInstanceOf(BadRequestException);
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger).toHaveLength(0);
  });

  it('cancelling an imported order records the status change but neither restores nor deducts stock', async () => {
    const h = harness({ importSource: 'Shop X' });
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger).toHaveLength(0);
    expect(h.state.events).toHaveLength(1);
    expect(h.state.events[0]).toMatchObject({ type: 'STATUS_CHANGED', fromStatus: 'PENDING', toStatus: 'CANCELLED', actorId: 'admin1', metadata: { stock: 'NEUTRAL_IMPORTED' } });
  });
});

describe('OrdersService.updateStatus — history and existing stock policy', () => {
  it('cancelling a normal order restores its stock once and records who/when/from/to', async () => {
    const h = harness();
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(12);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.ledger[0]).toMatchObject({ type: 'RETURN', quantity: 2, refOrderId: 'o1' });
    expect(h.state.events).toHaveLength(1);
    expect(h.state.events[0]).toMatchObject({
      type: 'STATUS_CHANGED', fromStatus: 'PENDING', toStatus: 'CANCELLED', actorType: 'ADMIN', actorId: 'admin1',
      metadata: { stock: 'RESTORED', units: 2 },
    });
  });

  it('a repeated cancel request does not restore twice and records no second event', async () => {
    const h = harness();
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1'); // already CANCELLED: returns early
    expect(h.qty('v1')).toBe(12);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.events).toHaveLength(1);
  });

  it('a concurrent duplicate cancel that read the old status loses the compare-and-swap and changes nothing', async () => {
    const h = harness();
    const stale = JSON.parse(JSON.stringify(h.state.order)); // both requests read PENDING
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    h.findOne.mockResolvedValueOnce(stale);
    await expect(h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.qty('v1')).toBe(12);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.events).toHaveLength(1);
  });

  it('restocks the order\'s CURRENT items even if an item edit committed after the status request read the order', async () => {
    const h = harness();
    const stale = JSON.parse(JSON.stringify(h.state.order)); // the cancel request read quantity 2 ...
    await h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]), 'admin1'); // ... then the edit committed (stock 7)
    h.findOne.mockResolvedValueOnce(stale);
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(12); // 7 + 5 — not 7 + 2 (which would leak 3 units)
  });

  it('a failed history write rolls the status change and its restock back', async () => {
    const h = harness();
    h.flags.failEventWrite = true;
    await expect(h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1')).rejects.toThrow('simulated history failure');
    expect(h.state.order.status).toBe(OrderStatus.PENDING);
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger).toHaveLength(0);
  });
});

describe('OrdersService.updateStatus — cancel / return / reopen stock moves are replay-safe (11CB)', () => {
  const keys = (h: any) => h.state.ledger.map((l: any) => l.dedupeKey);

  it('cancel, reopen and cancel again each move stock once, with distinct replay keys', async () => {
    const h = harness();
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(12);
    await h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1'); // reopen: deducts the full quantity again
    expect(h.qty('v1')).toBe(10);
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(12);

    expect(h.state.ledger.map((l: any) => [l.type, l.quantity])).toEqual([['RETURN', 2], ['OUT', -2], ['RETURN', 2]]);
    expect(keys(h).every((k: any) => typeof k === 'string' && k.length <= 80)).toBe(true);
    expect(new Set(keys(h)).size).toBe(3);
    expect(h.state.events.map((e: any) => `${e.fromStatus}>${e.toStatus}`)).toEqual(['PENDING>CANCELLED', 'CANCELLED>PENDING', 'PENDING>CANCELLED']);
  });

  it('returning a shipped order restores its stock once, keyed and recorded', async () => {
    const h = harness();
    h.state.order.status = OrderStatus.SHIPPED;
    await h.svc.updateStatus('o1', OrderStatus.RETURNED, 'admin1');
    await h.svc.updateStatus('o1', OrderStatus.RETURNED, 'admin1'); // retry: already RETURNED, returns early
    expect(h.qty('v1')).toBe(12);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.ledger[0]).toMatchObject({ type: 'RETURN', quantity: 2, refOrderId: 'o1' });
    expect(h.state.ledger[0].dedupeKey).toEqual(expect.any(String));
    expect(h.state.events).toHaveLength(1);
  });

  it('a replay of the same transition cannot write the same stock movement twice (database backstop)', async () => {
    const h = harness();
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    // Forge the worst case: the order is PENDING again with the same transition revision (event rows lost).
    h.state.order.status = OrderStatus.PENDING;
    h.state.events.length = 0;
    // 11EC-D: the service looks the replay key up first, so the replay is a harmless no-op (the unique index stays the backstop
    // for a true race, covered by the ledger double's uniqueError). Either way: no second restore, one ledger row.
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1').catch((e: any) => expect(String(e.message)).toMatch(/Unique constraint/));
    expect(h.qty('v1')).toBe(12); // no second restore
    expect(h.state.ledger).toHaveLength(1);
  });

  it('duplicate lines of one variation are netted: one restore, one ledger row, one key', async () => {
    const h = harness({
      items: [
        { id: 'a', productId: 'p1', productVariationId: 'v1', productNameSnapshot: 'Helmet', unitPrice: 1000, quantity: 2, campaignId: null },
        { id: 'b', productId: 'p1', productVariationId: 'v1', productNameSnapshot: 'Helmet', unitPrice: 1000, quantity: 1, campaignId: null },
      ],
    });
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(13);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.ledger[0]).toMatchObject({ type: 'RETURN', quantity: 3 });
    expect(h.state.events[0].metadata).toMatchObject({ stock: 'RESTORED', units: 3 });
    await h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1');
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger[1]).toMatchObject({ type: 'OUT', quantity: -3 });
  });

  it('reopening with insufficient stock is rejected and leaves status, stock, ledger and history untouched', async () => {
    const h = harness();
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    h.state.inventory.v1.quantity = 1; // sold elsewhere meanwhile
    await expect(h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1')).rejects.toThrow(/Cannot reopen order BK-1: insufficient stock/);
    expect(h.state.order.status).toBe(OrderStatus.CANCELLED);
    expect(h.qty('v1')).toBe(1);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.events).toHaveLength(1);
  });

  it('an item edit followed by a cancel keeps every ledger key unique (edit keys and status keys never collide)', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 4 }]), 'admin1'); // OUT 2 -> stock 8
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1'); // RETURN 4 -> stock 12
    expect(h.qty('v1')).toBe(12);
    expect(new Set(keys(h)).size).toBe(2);
  });

  it('an imported order that is cancelled and reopened never touches stock or the ledger', async () => {
    const h = harness({ importSource: 'Shop X' });
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    await h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1');
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// PHASE 11CC — pricing overrides on the item edit, soft delete and restore
// ---------------------------------------------------------------------------------------------------------------------
describe('OrdersService.updateItems — pricing overrides (11CC)', () => {
  const sameItem = (extra: any = {}) => ({ productId: 'p1', productVariationId: 'v1', quantity: 2, ...extra });

  it('a unit-price override changes the line, subtotal and total; stock is untouched; the event records the price change', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([sameItem({ unitPrice: 800 })]), 'admin1');
    expect(h.qty('v1')).toBe(10); // same quantity: no stock move, no ledger row
    expect(h.state.ledger).toHaveLength(0);
    expect(h.state.order.items[0].unitPrice).toBe(800);
    expect(h.state.order.subtotal).toBe(1600);
    expect(h.state.order.total).toBe(1600);
    expect(h.state.order.payments[0].amount).toBe(1600);
    expect(h.state.events).toHaveLength(1);
    expect(h.state.events[0]).toMatchObject({
      type: 'ITEMS_EDITED', actorId: 'admin1',
      metadata: { priceChanges: [{ variationId: 'v1', from: 1000, to: 800 }], pricingOverrides: ['unitPrice'], stockMoves: [] },
    });
  });

  it('quantity AND price in one edit: only the quantity difference moves stock', async () => {
    const h = harness();
    await h.svc.updateItems('o1', edit([sameItem({ quantity: 3, unitPrice: 900 })]), 'admin1');
    expect(h.qty('v1')).toBe(9); // 10 - (3 - 2)
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.ledger[0]).toMatchObject({ type: 'OUT', quantity: -1 });
    expect(h.state.order.total).toBe(2700);
  });

  it('manual discount and delivery charge overrides follow total = subtotal - discount + delivery + platform fee', async () => {
    const h = harness();
    await h.svc.updateItems('o1', { ...edit([sameItem()]), discountAmount: 100, deliveryCharge: 60 }, 'admin1');
    expect(h.state.order.subtotal).toBe(2000);
    expect(h.state.order.discountAmount).toBe(100);
    expect(h.state.order.deliveryCharge).toBe(60);
    expect(h.state.order.total).toBe(1960);
    expect(h.state.events[0].metadata.pricingOverrides.sort()).toEqual(['deliveryCharge', 'discountAmount']);
    expect(h.state.events[0].metadata.totals).toMatchObject({ before: { total: 2000 }, after: { total: 1960 } });
  });

  it('a discount larger than the subtotal is rejected and nothing changes', async () => {
    const h = harness();
    await expect(h.svc.updateItems('o1', { ...edit([sameItem()]), discountAmount: 5000 }, 'admin1')).rejects.toBeInstanceOf(BadRequestException);
    expect(h.state.order.total).toBe(2000);
    expect(h.state.events).toHaveLength(0);
  });

  it('an unknown delivery zone is rejected', async () => {
    const h = harness();
    await expect(h.svc.updateItems('o1', { ...edit([sameItem()]), deliveryZoneId: 'nope' }, 'admin1')).rejects.toBeInstanceOf(BadRequestException);
    expect(h.state.order.total).toBe(2000);
  });

  it('price/discount/delivery overrides need orders.edit_pricing; without it nothing is read or written', async () => {
    const h = harness();
    h.granted.clear();
    h.granted.add('orders.update'); // staff-like: may edit quantities, NOT prices
    for (const dto of [
      edit([sameItem({ unitPrice: 1 })]),
      { ...edit([sameItem()]), discountAmount: 1 },
      { ...edit([sameItem()]), deliveryCharge: 1 },
      { ...edit([sameItem()]), deliveryZoneId: 'z1' },
    ]) {
      await expect(h.svc.updateItems('o1', dto as any, 'staff1')).rejects.toBeInstanceOf(ForbiddenException);
    }
    expect(h.state.order.total).toBe(2000);
    expect(h.state.ledger).toHaveLength(0);
    expect(h.state.events).toHaveLength(0);
    // a plain quantity edit still works without the pricing permission
    await h.svc.updateItems('o1', edit([sameItem({ quantity: 3 })]), 'staff1');
    expect(h.qty('v1')).toBe(9);
    // and with the permission the override goes through
    h.granted.add('orders.edit_pricing');
    await h.svc.updateItems('o1', edit([sameItem({ quantity: 3, unitPrice: 500 })]), 'staff1');
    expect(h.state.order.items[0].unitPrice).toBe(500);
  });

  it('the same Idempotency-Key reused with a different price is rejected, with the same price it is a harmless retry', async () => {
    const h = harness();
    const k = 'price-key-0123456789abcdef';
    await h.svc.updateItems('o1', edit([sameItem({ quantity: 3, unitPrice: 900 })]), 'admin1', k);
    await h.svc.updateItems('o1', edit([sameItem({ quantity: 3, unitPrice: 900 })]), 'admin1', k); // retry
    expect(h.qty('v1')).toBe(9);
    expect(h.state.ledger).toHaveLength(1);
    await expect(h.svc.updateItems('o1', edit([sameItem({ quantity: 3, unitPrice: 100 })]), 'admin1', k)).rejects.toBeInstanceOf(ConflictException);
    expect(h.state.order.items[0].unitPrice).toBe(900);
  });
});

describe('OrdersService.remove / restore — soft delete (11CC)', () => {
  const cancelled = async () => {
    const h = harness();
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1'); // stock 12, ledger 1, events 1
    return h;
  };

  it('deleting a cancelled order only flags it: row, items, ledger and history all remain, stock is untouched', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1', '  duplicate order  ');
    expect(h.state.order.deletedAt).toBeTruthy();
    expect(h.state.order).toMatchObject({ deletedById: 'admin1', deleteReason: 'duplicate order', status: OrderStatus.CANCELLED });
    expect(h.state.order.items).toHaveLength(1);
    expect(h.qty('v1')).toBe(12);
    expect(h.state.ledger).toHaveLength(1); // no new stock movement
    expect(h.state.events).toHaveLength(2);
    expect(h.state.events[1]).toMatchObject({
      type: 'DELETED', actorType: 'ADMIN', actorId: 'admin1', note: 'duplicate order', metadata: { softDelete: true, stock: 'UNCHANGED' },
    });
    expect(h.auditLog.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'order.delete', entityId: 'o1' }));
  });

  it('a deleted order disappears from normal reads and cannot be edited, re-statused or deleted again', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1');
    await expect(h.svc.findOne('o1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 1 }]), 'admin1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1')).rejects.toBeInstanceOf(NotFoundException);
    // 11ED-A: a repeated delete is a 409 conflict (the order exists, it is just already deleted), not a 404
    await expect(h.svc.remove('o1', 'admin1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.qty('v1')).toBe(12);
  });

  it('restore brings the order back as CANCELLED with no stock movement and records RESTORED', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1', 'oops');
    const restored: any = await h.svc.restore('o1', 'admin2');
    expect(restored.deletedAt).toBeNull();
    expect(h.state.order).toMatchObject({ deletedAt: null, deletedById: null, deleteReason: null, status: OrderStatus.CANCELLED });
    expect(h.qty('v1')).toBe(12);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.events.map((e: any) => e.type)).toEqual(['STATUS_CHANGED', 'DELETED', 'RESTORED']);
    expect(h.state.events[2]).toMatchObject({ actorType: 'ADMIN', actorId: 'admin2', metadata: { stock: 'UNCHANGED' } });
    // after restore the order is live again and can be reopened through the normal path (stock re-deducted once)
    await h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin2');
    expect(h.qty('v1')).toBe(10);
  });

  it('restoring an order that is not deleted is rejected and writes nothing', async () => {
    const h = await cancelled();
    // 11ED-A: restoring a live order is a state conflict (409), not a bad request
    await expect(h.svc.restore('o1', 'admin1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.state.events).toHaveLength(1);
  });

  it('delete rules: a pending / non-cancelled website order is refused (11EG: a cancelled imported order is now allowed, see below)', async () => {
    const pending = harness();
    await expect(pending.svc.remove('o1', 'admin1')).rejects.toThrow(/cancel the order first/i);
    const shipped = harness();
    shipped.state.order.status = OrderStatus.SHIPPED;
    await expect(shipped.svc.remove('o1', 'admin1')).rejects.toThrow('Only cancelled orders can be deleted');
    const importedShipped = harness({ importSource: 'Shop X' });
    importedShipped.state.order.status = OrderStatus.SHIPPED;
    await expect(importedShipped.svc.remove('o1', 'admin1')).rejects.toThrow(/Pending \(unpaid\) or Cancelled/);
    for (const h of [pending, shipped, importedShipped]) {
      expect(h.state.order.deletedAt).toBeNull();
      expect(h.state.events).toHaveLength(0);
    }
  });

  it('a concurrent reopen that wins the race makes the delete lose the compare-and-swap (no deleted order that holds stock)', async () => {
    const h = await cancelled();
    const stale = JSON.parse(JSON.stringify(h.state.order)); // the delete request read CANCELLED
    await h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1'); // reopen committed meanwhile
    h.findOne.mockResolvedValueOnce(stale);
    await expect(h.svc.remove('o1', 'admin1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.state.order.deletedAt).toBeNull();
    expect(h.qty('v1')).toBe(10);
  });

  it('a failed history write rolls the delete back', async () => {
    const h = await cancelled();
    h.flags.failEventWrite = true;
    await expect(h.svc.remove('o1', 'admin1')).rejects.toThrow('simulated history failure');
    expect(h.state.order.deletedAt).toBeNull();
  });

  it('change history of a deleted order is still readable (history is never deleted)', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1');
    h.prisma.orderEvent.findMany = jest.fn(async () => h.state.events);
    const rows: any = await h.svc.getChangeHistory('o1');
    expect(rows.map((e: any) => e.type)).toEqual(['DELETED', 'STATUS_CHANGED']);
    expect(h.findOne).toHaveBeenCalledWith('o1', { includeDeleted: true });
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// 11EC-F — reopen regression, legacy orders and the accurate stock outcome. Same MOCKED harness as above (Jest + Nest
// OrdersService wiring, in-memory inventory/ledger doubles). Not PostgreSQL.
// ---------------------------------------------------------------------------------------------------------------------
describe('OrdersService.updateStatus — reopen of cancelled / returned orders (11EC-F)', () => {
  it('cancel then reopen: stock returns, is deducted again exactly once, and the response/audit report the real units', async () => {
    const h = harness();
    const cancelled: any = await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(12);
    expect(cancelled).toMatchObject({ stockRestored: true, stockRestoredUnits: 2, stockDeductedUnits: 0 });

    const reopened: any = await h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1');
    expect(h.qty('v1')).toBe(10);
    expect(reopened).toMatchObject({ stockRestored: false, stockRestoredUnits: 0, stockDeductedUnits: 2 });
    expect(h.state.ledger.map((l: any) => [l.type, l.quantity])).toEqual([['RETURN', 2], ['OUT', -2]]);
    expect(h.state.events[1].metadata).toMatchObject({ stock: 'DEDUCTED', units: 2 });
  });

  it('a returned order (SHIPPED -> RETURNED) can be reopened to PROCESSING and re-deducts', async () => {
    const h = harness();
    h.state.order.status = OrderStatus.SHIPPED;
    await h.svc.updateStatus('o1', OrderStatus.RETURNED, 'admin1');
    expect(h.qty('v1')).toBe(12);
    await h.svc.updateStatus('o1', OrderStatus.PROCESSING, 'admin1');
    expect(h.qty('v1')).toBe(10);
  });

  it('reopening an order that contains a variation WITHOUT an inventory row succeeds and deducts only the lines that carry stock', async () => {
    const h = harness({
      items: [
        { id: 'a', productId: 'p1', productVariationId: 'v1', productNameSnapshot: 'Helmet', unitPrice: 1000, quantity: 2, campaignId: null },
        { id: 'b', productId: 'p2', productVariationId: 'v-ghost', productNameSnapshot: 'Ghost', unitPrice: 500, quantity: 4, campaignId: null },
      ],
    });
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(12);
    await expect(h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1')).resolves.toBeDefined();
    expect(h.qty('v1')).toBe(10);
    expect(h.state.order.status).toBe(OrderStatus.PENDING);
    expect(h.state.inventory['v-ghost']).toBeUndefined(); // no inventory row was invented
    expect(h.state.ledger).toHaveLength(2); // one RETURN + one OUT, none for the ghost
  });

  it('reopening with insufficient stock is rejected with a clear message and leaves status, stock, ledger and history untouched', async () => {
    const h = harness();
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    h.state.inventory.v1.quantity = 1;
    await expect(h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1')).rejects.toThrow(
      /Cannot reopen order BK-1: insufficient stock for "Helmet" \(available: 1, required: 2\)/,
    );
    expect(h.state.order.status).toBe(OrderStatus.CANCELLED);
    expect(h.qty('v1')).toBe(1);
    expect(h.state.ledger).toHaveLength(1);
    expect(h.state.events).toHaveLength(1);
  });

  it('one short line rejects the whole reopen: the line that had enough is not deducted either', async () => {
    const h = harness({
      items: [
        { id: 'a', productId: 'p1', productVariationId: 'v1', productNameSnapshot: 'Helmet', unitPrice: 1000, quantity: 2, campaignId: null },
        { id: 'b', productId: 'p2', productVariationId: 'v2', productNameSnapshot: 'Gloves', unitPrice: 500, quantity: 3, campaignId: null },
      ],
    });
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    h.state.inventory.v2.quantity = 1;
    const v1Before = h.qty('v1');
    await expect(h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1')).rejects.toThrow(/insufficient stock for "Gloves"/);
    expect(h.qty('v1')).toBe(v1Before);
    expect(h.state.ledger).toHaveLength(2); // only the two cancel RETURN rows
  });
});

describe('OrdersService.updateStatus — legacy orders without stock-ledger history (11EC-F)', () => {
  it('cancelling a legacy order restores NO stock, writes NO ledger row, and reports stockRestored=false / 0 units', async () => {
    const h = harness({ legacy: true });
    const res: any = await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(h.qty('v1')).toBe(10);
    expect(h.state.ledger).toHaveLength(0);
    expect(res).toMatchObject({ stockRestored: false, stockRestoredUnits: 0 });
    expect(h.state.events[0].metadata).toMatchObject({ stock: 'NONE' });
    expect(h.state.events[0].metadata.units).toBeUndefined();
    expect(h.auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'order.status_change', after: expect.objectContaining({ stockRestored: false, stockRestoredUnits: 0 }) }),
    );
  });

  it('reopening a legacy order deducts nothing (and is not rejected even when inventory is 0)', async () => {
    const h = harness({ legacy: true });
    h.state.inventory.v1.quantity = 0;
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    const res: any = await h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1');
    expect(h.qty('v1')).toBe(0);
    expect(h.state.ledger).toHaveLength(0);
    expect(res).toMatchObject({ stockDeductedUnits: 0 });
  });
});

describe('OrdersService.updateStatus — stockRestored is the ACTUAL quantity restored (11EC-F)', () => {
  it('a normal cancel reports the units that really went back in the audit entry and the response', async () => {
    const h = harness();
    const res: any = await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(res).toMatchObject({ stockRestored: true, stockRestoredUnits: 2 });
    expect(h.auditLog.record).toHaveBeenCalledWith(
      expect.objectContaining({ after: expect.objectContaining({ status: 'CANCELLED', stockRestored: true, stockRestoredUnits: 2 }) }),
    );
  });

  it('a non-restoring transition (PENDING -> CONFIRMED) reports stockRestored=false', async () => {
    const h = harness();
    const res: any = await h.svc.updateStatus('o1', OrderStatus.CONFIRMED, 'admin1');
    expect(res).toMatchObject({ stockRestored: false, stockRestoredUnits: 0, stockDeductedUnits: 0 });
  });

  it('a stock-neutral imported order reports stockRestored=false even though the target status is CANCELLED', async () => {
    const h = harness({ importSource: 'Shop X' });
    const res: any = await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(res.stockRestored).toBe(false);
  });

  it('a cancel whose variation has no inventory row restores 0 and reports false', async () => {
    const h = harness({
      items: [{ id: 'b', productId: 'p2', productVariationId: 'v-ghost', productNameSnapshot: 'Ghost', unitPrice: 500, quantity: 4, campaignId: null }],
    });
    const res: any = await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    expect(res.stockRestored).toBe(false);
    expect(h.state.ledger).toHaveLength(0);
  });
});


// ---------------------------------------------------------------------------------------------------------------------
// PHASE 11ED-A — soft delete / restore lifecycle protection. MOCKED (same in-memory transaction double as above): it
// verifies OrdersService's own logic and compare-and-swap wiring, NOT PostgreSQL row locks.
// ---------------------------------------------------------------------------------------------------------------------
describe('OrdersService soft delete lifecycle (11ED-A)', () => {
  const cancelled = async (opts?: Parameters<typeof harness>[0]) => {
    const h = harness(opts);
    await h.svc.updateStatus('o1', OrderStatus.CANCELLED, 'admin1');
    return h;
  };
  const snapshotMoney = (h: ReturnType<typeof harness>) =>
    JSON.stringify({
      payments: h.state.order.payments,
      invoice: h.state.order.invoice,
      paymentStatus: h.state.order.paymentStatus,
      total: h.state.order.total,
      inventory: h.state.inventory,
      ledger: h.state.ledger,
    });

  it('duplicate delete: the second call is a 409 and writes nothing (no second DELETED event, reason/deletedBy kept)', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1', 'first reason');
    const eventsBefore = h.state.events.length;
    await expect(h.svc.remove('o1', 'admin2', 'second reason')).rejects.toBeInstanceOf(ConflictException);
    expect(h.state.events).toHaveLength(eventsBefore);
    expect(h.state.order).toMatchObject({ deletedById: 'admin1', deleteReason: 'first reason' });
  });

  it('duplicate restore: the second call is a 409 and writes nothing', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1');
    await h.svc.restore('o1', 'admin2');
    const eventsBefore = h.state.events.length;
    await expect(h.svc.restore('o1', 'admin2')).rejects.toBeInstanceOf(ConflictException);
    expect(h.state.events).toHaveLength(eventsBefore);
    expect(h.state.order.deletedAt).toBeNull();
  });

  it('delete then restore leaves payments, invoice, paymentStatus, total, stock quantity and ledger byte-for-byte unchanged', async () => {
    const h = await cancelled();
    const before = snapshotMoney(h);
    await h.svc.remove('o1', 'admin1', 'cleanup');
    expect(snapshotMoney(h)).toBe(before);
    await h.svc.restore('o1', 'admin2');
    expect(snapshotMoney(h)).toBe(before);
  });

  it('restore keeps the original data and does NOT reopen the order or change its status', async () => {
    const h = await cancelled();
    const items = JSON.stringify(h.state.order.items);
    await h.svc.remove('o1', 'admin1');
    await h.svc.restore('o1', 'admin2');
    expect(h.state.order.status).toBe(OrderStatus.CANCELLED);
    expect(JSON.stringify(h.state.order.items)).toBe(items);
    expect(h.state.order.orderNumber).toBe('BK-1');
  });

  it('a deleted order rejects every operational update (items, status, payment status, details, failed-delivery receipt)', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1');
    const before = snapshotMoney(h);
    const eventsBefore = h.state.events.length;
    await expect(h.svc.updateItems('o1', edit([{ productId: 'p1', productVariationId: 'v1', quantity: 5 }]), 'admin1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.updatePaymentStatus('o1', 'PAID' as any, 'admin1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.update('o1', { customerName: 'X' } as any, 'admin1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(h.svc.setFailedDeliveryStatus('o1', 'RECEIVED' as any, 'admin1')).rejects.toBeInstanceOf(NotFoundException);
    expect(snapshotMoney(h)).toBe(before);
    expect(h.state.events).toHaveLength(eventsBefore);
  });

  it('RACE: a delete that commits AFTER the pre-read cannot be bypassed by a reopen (status CAS also requires deletedAt = null)', async () => {
    const h = await cancelled();
    // the reopen reads the order while it is still live ...
    const liveCopy = JSON.parse(JSON.stringify(h.state.order));
    // ... and the delete commits before the reopen's transaction runs (remove() reads first itself - 11ED-A - so the stale
    // copy is queued for the reopen's own read, AFTER the delete)
    await h.svc.remove('o1', 'admin1');
    h.findOne.mockResolvedValueOnce(liveCopy);
    const stockAfterDelete = h.qty('v1');
    await expect(h.svc.updateStatus('o1', OrderStatus.PENDING, 'admin1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.state.order.status).toBe(OrderStatus.CANCELLED);
    expect(h.state.order.deletedAt).toBeTruthy();
    expect(h.qty('v1')).toBe(stockAfterDelete); // the reopen never re-deducted stock
  });

  it('RACE: a detail edit that read the order before a delete committed is a 409 and changes nothing', async () => {
    const h = await cancelled();
    const staleCopy = JSON.parse(JSON.stringify(h.state.order));
    await h.svc.remove('o1', 'admin1');
    h.findOne.mockResolvedValueOnce(staleCopy); // the edit's read happened before the delete committed
    const eventsBefore = h.state.events.length;
    await expect(h.svc.update('o1', { customerName: 'Changed' } as any, 'admin1')).rejects.toBeInstanceOf(ConflictException);
    expect(h.state.order.customerName).toBeUndefined();
    expect(h.state.events).toHaveLength(eventsBefore);
  });

  it('CONCURRENT delete + delete: exactly one wins, the other is a 409, one DELETED event', async () => {
    const h = await cancelled();
    const results = await Promise.allSettled([h.svc.remove('o1', 'admin1', 'a'), h.svc.remove('o1', 'admin2', 'b')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ConflictException);
    expect(h.state.events.filter((e: any) => e.type === 'DELETED')).toHaveLength(1);
  });

  it('CONCURRENT restore + restore: exactly one wins, the other is a 409, one RESTORED event', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1');
    const results = await Promise.allSettled([h.svc.restore('o1', 'admin1'), h.svc.restore('o1', 'admin2')]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(ConflictException);
    expect(h.state.events.filter((e: any) => e.type === 'RESTORED')).toHaveLength(1);
  });

  it('CONCURRENT delete + restore never leaves the order in an inconsistent state', async () => {
    const h = await cancelled();
    await h.svc.remove('o1', 'admin1');
    const results = await Promise.allSettled([h.svc.restore('o1', 'admin1'), h.svc.remove('o1', 'admin2')]);
    // whatever the interleaving, no stock moved, status is untouched and deleted-ness matches the event trail
    expect(h.state.order.status).toBe(OrderStatus.CANCELLED);
    expect(h.qty('v1')).toBe(12);
    const deleted = h.state.events.filter((e: any) => e.type === 'DELETED').length;
    const restored = h.state.events.filter((e: any) => e.type === 'RESTORED').length;
    expect(!!h.state.order.deletedAt).toBe((deleted - restored) % 2 === 1);
    expect(results.every((r) => r.status === 'fulfilled' || (r as PromiseRejectedResult).reason instanceof ConflictException)).toBe(true);
  });

  it('a failed history write rolls the delete back (no deleted order without its event)', async () => {
    const h = await cancelled();
    h.flags.failEventWrite = true;
    await expect(h.svc.remove('o1', 'admin1')).rejects.toThrow('simulated history failure');
    expect(h.state.order.deletedAt).toBeNull();
  });

  it('Website and Third-party orders (11EG): both kinds soft-delete and restore; third-party also while PENDING+UNPAID; money and stock untouched', async () => {
    const web = await cancelled();
    await web.svc.remove('o1', 'admin1');
    await web.svc.restore('o1', 'admin1');
    expect(web.state.order.deletedAt).toBeNull();

    const cancelledImported = harness({ importSource: 'Daraz' });
    cancelledImported.state.order.status = OrderStatus.CANCELLED;
    const before = snapshotMoney(cancelledImported);
    await cancelledImported.svc.remove('o1', 'admin1', 'duplicate');
    expect(cancelledImported.state.order.deletedAt).not.toBeNull();
    expect(snapshotMoney(cancelledImported)).toBe(before);
    await cancelledImported.svc.restore('o1', 'admin1');
    expect(cancelledImported.state.order.deletedAt).toBeNull();

    // pending + unpaid third-party order holds no stock: deletable. A website PENDING order is still refused.
    const pendingImported = harness({ importSource: 'Daraz' });
    await pendingImported.svc.remove('o1', 'admin1');
    expect(pendingImported.state.order.deletedAt).not.toBeNull();
    const pendingWeb = harness();
    await expect(pendingWeb.svc.remove('o1', 'admin1')).rejects.toBeInstanceOf(BadRequestException);

    // a payment on the pending third-party order blocks the delete
    const paidImported = harness({ importSource: 'Daraz' });
    paidImported.state.order.paymentStatus = 'PAID';
    await expect(paidImported.svc.remove('o1', 'admin1')).rejects.toBeInstanceOf(BadRequestException);
    expect(paidImported.state.order.deletedAt).toBeNull();
  });
});
