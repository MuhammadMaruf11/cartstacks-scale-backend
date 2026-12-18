import assert from 'node:assert/strict';
import { deductStockForNewOrder, restoreStockForStatusChange } from './order-stock.tx';
import { buildStatusOperationKey, sumUnitsByVariation } from './order-stock-delta.util';
import {
  ALLOWED_STATUS_TRANSITIONS,
  ORDER_STATUSES,
  STOCK_RELEASED_STATUSES,
  holdsStock,
  stockEffectOfStatusChange,
} from './order-stock-policy.util';

// 11EC-D regression tests: status transitions and duplicate cancel requests. In-memory inventory + ledger double.
function makeDb(stock: Record<string, number>) {
  const state = {
    inventory: Object.entries(stock).map(([v, quantity], n) => ({ id: `inv-${n + 1}`, productVariationId: v, quantity })),
    ledger: [] as any[],
    touched: [] as string[], // every table written, to prove payment / invoice are never touched
  };
  const tx: any = {
    inventory: {
      findUnique: async ({ where }: any) =>
        state.inventory.find((i) => (where.id ? i.id === where.id : i.productVariationId === where.productVariationId)) ?? null,
      updateMany: async ({ where, data }: any) => {
        const inv = state.inventory.find((i) => i.id === where.id);
        if (!inv || (where.quantity?.gte !== undefined && inv.quantity < where.quantity.gte)) return { count: 0 };
        inv.quantity -= data.quantity.decrement;
        state.touched.push('inventory');
        return { count: 1 };
      },
      update: async ({ where, data }: any) => {
        const inv = state.inventory.find((i) => i.id === where.id)!;
        inv.quantity += data.quantity.increment;
        state.touched.push('inventory');
        return inv;
      },
    },
    stockLedger: {
      findUnique: async ({ where }: any) => state.ledger.find((l) => l.dedupeKey === where.dedupeKey) ?? null,
      findMany: async ({ where }: any) =>
        state.ledger.filter((l) => l.refOrderId === where.refOrderId && l.inventoryId === where.inventoryId && where.type.in.includes(l.type)),
      create: async ({ data }: any) => {
        if (data.dedupeKey && state.ledger.some((l) => l.dedupeKey === data.dedupeKey)) throw new Error('Unique constraint failed');
        state.ledger.push({ ...data });
        state.touched.push('stockLedger');
        return data;
      },
    },
    payment: new Proxy({}, { get: () => () => { throw new Error('payment must not be touched'); } }),
    invoice: new Proxy({}, { get: () => () => { throw new Error('invoice must not be touched'); } }),
  };
  const qty = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.quantity;
  const inv = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.id;
  return { state, tx, qty, inv };
}

const items = [{ productVariationId: 'v1', quantity: 4, productNameSnapshot: 'A' }, { productVariationId: 'v2', quantity: 2, productNameSnapshot: 'B' }];
const units = (): [string, { quantity: number }][] => [...sumUnitsByVariation(items)].sort(([a], [b]) => (a < b ? -1 : 1));
const place = (db: ReturnType<typeof makeDb>) =>
  deductStockForNewOrder(db.tx, items.map((i) => ({ variationId: i.productVariationId, inventoryId: db.state.inventory.find((x) => x.productVariationId === i.productVariationId)?.id ?? null, quantity: i.quantity, productName: i.productNameSnapshot })), { orderId: 'o1', reason: 'Order BK-1' });
const cancel = (db: ReturnType<typeof makeDb>, revision: number) =>
  restoreStockForStatusChange(db.tx, units(), { orderId: 'o1', operationKey: buildStatusOperationKey('o1', revision), reason: 'Order BK-1 cancelled' });

describe('status transition table vs stock (11EC-D)', () => {
  it('every Website transition restores only when entering a RELEASED status from a HELD one, once', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        const e = stockEffectOfStatusChange(from, to);
        const expected = holdsStock(from) && !holdsStock(to) ? 'RESTORE' : !holdsStock(from) && holdsStock(to) ? 'DEDUCT' : 'NONE';
        assert.equal(e, expected, `${from} -> ${to}`);
      }
    }
  });

  it('invalid transitions are not in the table, so they never reach the stock code (and none is a RELEASED -> RELEASED move)', () => {
    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        const allowed = ALLOWED_STATUS_TRANSITIONS[from].includes(to);
        if (allowed) assert.notEqual(from, to);
        if (STOCK_RELEASED_STATUSES.includes(from) && STOCK_RELEASED_STATUSES.includes(to)) assert.equal(allowed, false, `${from} -> ${to}`);
      }
    }
  });

  it('restoring transitions per existing status: cancel from PENDING/CONFIRMED/PROCESSING/READY_TO_SHIP, return/failed from SHIPPED', () => {
    const restoring = ORDER_STATUSES.flatMap((f) => ALLOWED_STATUS_TRANSITIONS[f].filter((t) => stockEffectOfStatusChange(f, t) === 'RESTORE').map((t) => `${f}>${t}`));
    assert.deepEqual(restoring.sort(), [
      'CONFIRMED>CANCELLED', 'PENDING>CANCELLED', 'PROCESSING>CANCELLED', 'READY_TO_SHIP>CANCELLED', 'SHIPPED>FAILED_DELIVERY', 'SHIPPED>RETURNED',
    ].sort());
  });

  it('COMPLETED (delivered), REFUNDED and paid-state changes never move stock; third-party orders never move it at all', () => {
    assert.equal(stockEffectOfStatusChange('SHIPPED', 'COMPLETED'), 'NONE');
    assert.equal(stockEffectOfStatusChange('PROCESSING', 'REFUNDED'), 'NONE');
    assert.equal(stockEffectOfStatusChange('COMPLETED', 'PROCESSING'), 'NONE');
    for (const from of ORDER_STATUSES) for (const to of ORDER_STATUSES) assert.equal(stockEffectOfStatusChange(from, to, { stockNeutral: true }), 'NEUTRAL');
  });
});

describe('restoreStockForStatusChange (11EC-D)', () => {
  it('cancelling restores exactly the deducted units, once, with RETURN ledger rows', async () => {
    const db = makeDb({ v1: 10, v2: 10 });
    await place(db);
    await cancel(db, 0);
    assert.equal(db.qty('v1'), 10);
    assert.equal(db.qty('v2'), 10);
    assert.equal(db.state.ledger.filter((l) => l.type === 'RETURN').length, 2);
  });

  it('a repeated cancellation (same transition key) restores nothing more', async () => {
    const db = makeDb({ v1: 10, v2: 10 });
    await place(db);
    await cancel(db, 0);
    const again = await cancel(db, 0);
    assert.ok(again.every((m) => m.skipped));
    assert.equal(db.qty('v1'), 10);
  });

  it('a repeated cancellation arriving under a new key is capped by the ledger (no over-restore)', async () => {
    const db = makeDb({ v1: 10, v2: 10 });
    await place(db);
    await cancel(db, 0);
    await cancel(db, 1);
    assert.equal(db.qty('v1'), 10);
    assert.equal(db.qty('v2'), 10);
    assert.equal(db.state.ledger.filter((l) => l.type === 'RETURN').length, 2);
  });

  it('an order that never deducted stock restores nothing', async () => {
    const db = makeDb({ v1: 10, v2: 10 });
    const r = await cancel(db, 0);
    assert.ok(r.every((m) => m.skipped));
    assert.equal(db.qty('v1'), 10);
    assert.equal(db.state.ledger.length, 0);
  });

  it('cancel -> reopen (re-deduct) -> cancel restores once per cycle', async () => {
    const db = makeDb({ v1: 10, v2: 10 });
    await place(db);
    await cancel(db, 0);
    // reopen deducts again, writing OUT rows tied to the order (as updateStatus does)
    for (const [v, u] of units()) {
      db.state.inventory.find((i) => i.productVariationId === v)!.quantity -= u.quantity;
      db.state.ledger.push({ inventoryId: db.inv(v), type: 'OUT', quantity: -u.quantity, refOrderId: 'o1', dedupeKey: `reopen-${v}` });
    }
    assert.equal(db.qty('v1'), 6);
    await cancel(db, 2);
    assert.equal(db.qty('v1'), 10);
    await cancel(db, 3);
    assert.equal(db.qty('v1'), 10);
  });

  it('lines without an inventory row are skipped; only inventory and ledger are written (payment / invoice untouched)', async () => {
    const db = makeDb({ v1: 10 }); // v2 has no inventory row
    await place(db);
    await cancel(db, 0); // the Proxy on payment/invoice would throw if used
    assert.equal(db.qty('v1'), 10);
    assert.ok(db.state.touched.every((t) => t === 'inventory' || t === 'stockLedger'));
  });

  it('a failure after the restore leaves the caller to roll back (helper throws nothing on its own for replays)', async () => {
    const db = makeDb({ v1: 10, v2: 10 });
    await place(db);
    const snap = JSON.parse(JSON.stringify({ i: db.state.inventory, l: db.state.ledger }));
    await cancel(db, 0);
    db.state.inventory = snap.i; db.state.ledger = snap.l; // transaction rollback
    await cancel(db, 0); // the retry then restores exactly once
    assert.equal(db.qty('v1'), 10);
    assert.equal(db.state.ledger.filter((l) => l.type === 'RETURN').length, 2);
  });
});
