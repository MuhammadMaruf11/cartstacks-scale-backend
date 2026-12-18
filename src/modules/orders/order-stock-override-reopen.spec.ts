import assert from 'node:assert/strict';
import { InsufficientStockError, deductStockForReopen, restoreStockForStatusChange, deductStockForNewOrder, totalUnitsMoved } from './order-stock.tx';
import { buildStatusOperationKey, sumUnitsByVariation } from './order-stock-delta.util';
import { ORDER_STATUSES, stockEffectOfStatusChange } from './order-stock-policy.util';
import type { OrderStatusName } from './order-stock-policy.util';
import { decideProcessingOverride } from './order-processing-override.util';

/**
 * MINI PHASE 00G - stock safety of the Super Admin override, through the REAL helpers OrdersService.updateStatus() uses
 * (stockEffectOfStatusChange + restoreStockForStatusChange / deductStockForReopen) on an in-memory inventory + ledger double
 * with snapshot rollback (the same harness shape as order-stock-reopen.spec.ts).
 * VERIFICATION KIND: custom harness executed with the Jest shim. NOT Jest-through-Nest, NOT PostgreSQL. It proves: the stock
 * RULE the override reuses, exactly-once deduction, and all-or-nothing behaviour of the stock step. It does not prove the
 * surrounding Prisma transaction (that the order status and event roll back together with the stock) - that is the NOT RUN spec.
 */
function makeDb(stock: Record<string, number>) {
  const state = {
    inventory: Object.entries(stock).map(([v, quantity], n) => ({ id: `inv-${n + 1}`, productVariationId: v, quantity })),
    ledger: [] as any[],
    orderStatus: 'PENDING' as OrderStatusName,
    events: [] as any[],
  };
  const tx: any = {
    inventory: {
      findUnique: async ({ where }: any) => {
        const r = state.inventory.find((i) => (where.id ? i.id === where.id : i.productVariationId === where.productVariationId));
        return r ? { ...r } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const inv = state.inventory.find((i) => i.id === where.id);
        if (!inv || (where.quantity?.gte !== undefined && inv.quantity < where.quantity.gte)) return { count: 0 };
        inv.quantity -= data.quantity.decrement;
        return { count: 1 };
      },
      update: async ({ where, data }: any) => {
        const inv = state.inventory.find((i) => i.id === where.id)!;
        inv.quantity += data.quantity.increment;
        return inv;
      },
    },
    stockLedger: {
      findUnique: async ({ where }: any) => state.ledger.find((l) => l.dedupeKey === where.dedupeKey) ?? null,
      findMany: async ({ where }: any) => state.ledger.filter((l) => l.refOrderId === where.refOrderId && l.inventoryId === where.inventoryId && where.type.in.includes(l.type)),
      create: async ({ data }: any) => {
        if (data.dedupeKey && state.ledger.some((l) => l.dedupeKey === data.dedupeKey)) throw new Error('Unique constraint failed');
        state.ledger.push({ ...data });
        return data;
      },
    },
  };
  // Transactions run ONE AT A TIME (a promise-chain mutex). This models the order row lock that updateStatus()'s guarded
  // updateMany takes first: a concurrent second transaction waits, then sees the committed status and fails its compare-and-swap.
  // It is a model of that serialisation, not Postgres itself.
  let chain: Promise<unknown> = Promise.resolve();
  const transaction = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(async () => {
      const snap = JSON.parse(JSON.stringify(state));
      try { return await fn(); } catch (e) { Object.assign(state, snap); throw e; }
    }) as Promise<T>;
    chain = run.catch(() => undefined);
    return run;
  };
  const qty = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.quantity;
  const invId = (v: string) => state.inventory.find((i) => i.productVariationId === v)?.id ?? null;
  return { state, tx, transaction, qty, invId };
}
type Db = ReturnType<typeof makeDb>;

const ITEMS = [
  { productVariationId: 'v1', quantity: 3, productNameSnapshot: 'Helmet' },
  { productVariationId: 'v2', quantity: 2, productNameSnapshot: 'Gloves' },
];
const units = () => [...sumUnitsByVariation(ITEMS)].sort(([a], [b]) => (a < b ? -1 : 1)) as [string, { quantity: number; name?: string }][];

const place = (db: Db) =>
  db.transaction(() =>
    deductStockForNewOrder(
      db.tx,
      ITEMS.map((i) => ({ variationId: i.productVariationId, inventoryId: db.invId(i.productVariationId), quantity: i.quantity, productName: i.productNameSnapshot })),
      { orderId: 'o1', reason: 'Order BK-1' },
    ),
  );

/**
 * One status change as updateStatus() does it, stock part + event, all inside ONE db.transaction: the planned effect comes from
 * the stock policy for (from -> to). The event is written AFTER the stock step (as in the service), so a stock failure leaves
 * neither a status change nor an event behind.
 */
async function move(db: Db, from: OrderStatusName, to: OrderStatusName, override: boolean) {
  const rev = db.state.events.length;
  return db.transaction(async () => {
    if (db.state.orderStatus !== from) throw new Error('CONFLICT: status changed by another request');
    const effect = stockEffectOfStatusChange(from, to);
    const key = buildStatusOperationKey('o1', rev);
    if (effect === 'RESTORE') await restoreStockForStatusChange(db.tx, units(), { orderId: 'o1', operationKey: key, reason: `${from}->${to}` });
    else if (effect === 'DEDUCT') await deductStockForReopen(db.tx, units(), { orderId: 'o1', orderNumber: 'BK-1', operationKey: key, reason: `reopened ${from}->${to}` });
    db.state.orderStatus = to;
    db.state.events.push({ type: 'STATUS_CHANGED', from, to, override });
  });
}
/** The override request: the pure verdict first (as the service does), then the same move. */
async function overrideToProcessing(db: Db, actorIsSuperAdmin: boolean) {
  const from = db.state.orderStatus;
  const v = decideProcessingOverride({ status: from, actorIsSuperAdmin, windowOpen: from === 'PROCESSING' && db.state.events.at(-1)?.override === true });
  if (!v.ok) throw new Error(v.code);
  if (v.kind === 'ALREADY_UNLOCKED') return 'NOOP';
  await move(db, from, 'PROCESSING', true);
  return 'MOVED';
}
const held = (db: Db) => ({ v1: 10 - db.qty('v1'), v2: 5 - db.qty('v2') });

describe('override reopen from a stock-RELEASED status (00G)', () => {
  for (const released of ['CANCELLED', 'RETURNED', 'FAILED_DELIVERY'] as OrderStatusName[]) {
    it(`${released} -> PROCESSING (override) deducts the order units exactly once`, async () => {
      const db = makeDb({ v1: 10, v2: 5 });
      await place(db); // 7 / 3
      db.state.orderStatus = 'PROCESSING';
      await move(db, 'PROCESSING', released, false); // released: units back
      assert.deepEqual([db.qty('v1'), db.qty('v2')], [10, 5]);
      assert.equal(await overrideToProcessing(db, true), 'MOVED');
      assert.deepEqual([db.qty('v1'), db.qty('v2')], [7, 3], 'deducted once');
      assert.equal(db.state.orderStatus, 'PROCESSING');
    });
  }

  it('repeating the override (double click) never deducts a second time', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    db.state.orderStatus = 'PROCESSING';
    await move(db, 'PROCESSING', 'CANCELLED', false);
    assert.equal(await overrideToProcessing(db, true), 'MOVED');
    assert.equal(await overrideToProcessing(db, true), 'NOOP');
    assert.equal(await overrideToProcessing(db, true), 'NOOP');
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [7, 3]);
    assert.equal(db.state.events.filter((e) => e.override).length, 1);
  });

  it('concurrent overrides: one wins, the other fails on the stale status and moves nothing', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    db.state.orderStatus = 'PROCESSING';
    await move(db, 'PROCESSING', 'RETURNED', false);
    const results = await Promise.allSettled([overrideToProcessing(db, true), overrideToProcessing(db, true)]);
    // both read RETURNED before either committed would be a race; the status guard (CAS) makes the second a no-op/conflict
    assert.ok(results.some((r) => r.status === 'fulfilled' && r.value === 'MOVED'));
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [7, 3], 'deducted once, not twice');
    assert.equal(db.state.events.filter((e) => e.override).length, 1);
  });

  it('insufficient stock: the whole override fails - status stays, no event, no partial deduction (even for lines that had enough)', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    db.state.orderStatus = 'PROCESSING';
    await move(db, 'PROCESSING', 'FAILED_DELIVERY', false);
    db.state.inventory.find((i) => i.productVariationId === 'v2')!.quantity = 1; // sold elsewhere; the order needs 2
    const before = JSON.stringify(db.state);
    await assert.rejects(() => overrideToProcessing(db, true), (e: any) => e instanceof InsufficientStockError && e.productName === 'Gloves' && e.available === 1 && e.required === 2);
    assert.equal(JSON.stringify(db.state), before, 'nothing changed: status, events, inventory and ledger are all as before');
    assert.equal(db.state.orderStatus, 'FAILED_DELIVERY');
  });

  it('after a failed attempt, once stock is available again the override succeeds and deducts once', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    db.state.orderStatus = 'PROCESSING';
    await move(db, 'PROCESSING', 'CANCELLED', false);
    db.state.inventory[1].quantity = 0;
    await assert.rejects(() => overrideToProcessing(db, true), InsufficientStockError);
    db.state.inventory[1].quantity = 5;
    assert.equal(await overrideToProcessing(db, true), 'MOVED');
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [7, 3]);
  });

  it('a non-Super-Admin override attempt changes nothing (no status, no stock, no event)', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    db.state.orderStatus = 'PROCESSING';
    await move(db, 'PROCESSING', 'CANCELLED', false);
    const before = JSON.stringify(db.state);
    await assert.rejects(() => overrideToProcessing(db, false), /NOT_SUPER_ADMIN/);
    assert.equal(JSON.stringify(db.state), before);
  });
});

describe('override from a stock-HELD status moves no stock (00G)', () => {
  for (const heldStatus of ['PENDING', 'CONFIRMED', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'REFUNDED'] as OrderStatusName[]) {
    it(`${heldStatus} -> PROCESSING (override) leaves inventory and ledger untouched`, async () => {
      const db = makeDb({ v1: 10, v2: 5 });
      await place(db);
      const ledgerBefore = db.state.ledger.length;
      db.state.orderStatus = heldStatus;
      await overrideToProcessing(db, true);
      assert.deepEqual([db.qty('v1'), db.qty('v2')], [7, 3]);
      assert.equal(db.state.ledger.length, ledgerBefore);
    });
  }

  it('Cancelled -> Processing (override) -> Cancelled -> Processing (override) keeps inventory + held == initial at every step', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    db.state.orderStatus = 'PROCESSING';
    for (let i = 0; i < 3; i++) {
      await move(db, 'PROCESSING', 'CANCELLED', false);
      assert.deepEqual(held(db), { v1: 0, v2: 0 });
      await overrideToProcessing(db, true);
      assert.deepEqual(held(db), { v1: 3, v2: 2 });
    }
  });
});

describe('policy facts the override relies on (00G)', () => {
  it('every origin status is classified: only the three released statuses deduct on the way into PROCESSING', () => {
    const deducting = ORDER_STATUSES.filter((s) => s !== 'PROCESSING' && stockEffectOfStatusChange(s, 'PROCESSING') === 'DEDUCT');
    assert.deepEqual([...deducting].sort(), ['CANCELLED', 'FAILED_DELIVERY', 'RETURNED']);
  });
  it('the override units match what the restore returned (totalUnitsMoved is symmetric)', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    const restored = await db.transaction(() => restoreStockForStatusChange(db.tx, units(), { orderId: 'o1', operationKey: 'status:o1:0', reason: 'c' }));
    const deducted = await db.transaction(() => deductStockForReopen(db.tx, units(), { orderId: 'o1', orderNumber: 'BK-1', operationKey: 'status:o1:1', reason: 'r' }));
    assert.equal(totalUnitsMoved(restored), totalUnitsMoved(deducted));
  });
});
