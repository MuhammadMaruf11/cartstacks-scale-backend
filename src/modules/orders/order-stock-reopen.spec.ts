import assert from 'node:assert/strict';
import {
  InsufficientStockError,
  deductStockForNewOrder,
  deductStockForReopen,
  restoreStockForStatusChange,
  totalUnitsMoved,
} from './order-stock.tx';
import { buildStatusOperationKey, sumUnitsByVariation } from './order-stock-delta.util';

/**
 * 11EC-F — reopen regression (cancelled / returned / failed-delivery -> live) through the REAL helpers used by
 * OrdersService.updateStatus, on an in-memory inventory + ledger double with snapshot rollback.
 * VERIFICATION KIND: custom harness (node:assert + describe/it shim). NOT Jest-through-Nest, NOT PostgreSQL.
 */
function makeDb(stock: Record<string, number>) {
  const state = {
    inventory: Object.entries(stock).map(([v, quantity], n) => ({ id: `inv-${n + 1}`, productVariationId: v, quantity })),
    ledger: [] as any[],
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
      findMany: async ({ where }: any) =>
        state.ledger.filter((l) => l.refOrderId === where.refOrderId && l.inventoryId === where.inventoryId && where.type.in.includes(l.type)),
      create: async ({ data }: any) => {
        if (data.dedupeKey && state.ledger.some((l) => l.dedupeKey === data.dedupeKey)) throw new Error('Unique constraint failed');
        state.ledger.push({ ...data });
        return data;
      },
    },
  };
  const transaction = async <T,>(fn: () => Promise<T>): Promise<T> => {
    const snap = JSON.parse(JSON.stringify(state));
    try { return await fn(); } catch (e) { state.inventory = snap.inventory; state.ledger = snap.ledger; throw e; }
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
const units = (items = ITEMS) =>
  [...sumUnitsByVariation(items)].sort(([a], [b]) => (a < b ? -1 : 1)) as [string, { quantity: number; name?: string }][];

const place = (db: Db, items = ITEMS) =>
  db.transaction(() =>
    deductStockForNewOrder(
      db.tx,
      items.map((i) => ({ variationId: i.productVariationId, inventoryId: db.invId(i.productVariationId), quantity: i.quantity, productName: i.productNameSnapshot })),
      { orderId: 'o1', reason: 'Order BK-1' },
    ),
  );
const release = (db: Db, rev: number) =>
  db.transaction(() => restoreStockForStatusChange(db.tx, units(), { orderId: 'o1', operationKey: buildStatusOperationKey('o1', rev), reason: 'cancelled' }));
const reopen = (db: Db, rev: number) =>
  db.transaction(() => deductStockForReopen(db.tx, units(), { orderId: 'o1', orderNumber: 'BK-1', operationKey: buildStatusOperationKey('o1', rev), reason: 'reopened' }));

describe('reopen after cancel / return (11EC-F)', () => {
  it('cancel then reopen deducts exactly what the cancel restored; stock returns to its post-order level', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db); // 7 / 3
    const restored = await release(db, 0);
    assert.equal(totalUnitsMoved(restored), 5);
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [10, 5]);
    const deducted = await reopen(db, 1);
    assert.equal(totalUnitsMoved(deducted), 5);
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [7, 3]);
    assert.deepEqual(db.state.ledger.slice(2).map((l) => [l.type, l.quantity]), [['RETURN', 3], ['RETURN', 2], ['OUT', -3], ['OUT', -2]]);
  });

  it('cancel -> reopen -> cancel -> reopen keeps the conservation invariant (inventory + held == initial) every step', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    for (let rev = 0; rev < 6; rev++) {
      if (rev % 2 === 0) await release(db, rev); else await reopen(db, rev);
      const held = rev % 2 === 0 ? 0 : 1;
      assert.equal(db.qty('v1'), 10 - 3 * held);
      assert.equal(db.qty('v2'), 5 - 2 * held);
    }
  });

  it('a variation WITHOUT an inventory row is skipped: reopen succeeds and the other lines are deducted', async () => {
    const db = makeDb({ v1: 10 }); // v2 has no inventory row
    await place(db, [ITEMS[0]]);
    await release(db, 0);
    const out = await reopen(db, 1);
    assert.equal(db.qty('v1'), 7);
    assert.equal(db.state.inventory.length, 1); // no inventory row was invented
    assert.equal(totalUnitsMoved(out), 3);
  });

  it('an order made ONLY of variations without inventory rows reopens as a no-op (no error, no ledger, no rows)', async () => {
    const db = makeDb({});
    const out = await reopen(db, 1);
    assert.deepEqual(out, []);
    assert.equal(db.state.ledger.length, 0);
    assert.equal(db.state.inventory.length, 0);
  });

  it('insufficient stock is rejected with InsufficientStockError and NOTHING changes (all-or-nothing, even for lines that had enough)', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    await release(db, 0);
    db.state.inventory.find((i) => i.productVariationId === 'v2')!.quantity = 1; // sold elsewhere meanwhile; needs 2
    const before = JSON.stringify(db.state);
    await assert.rejects(() => reopen(db, 1), (e: any) => {
      assert.ok(e instanceof InsufficientStockError);
      assert.equal(e.productName, 'Gloves');
      assert.equal(e.available, 1);
      assert.equal(e.required, 2);
      return true;
    });
    assert.equal(JSON.stringify(db.state), before);
  });

  it('exactly enough stock reopens (boundary), one unit short does not', async () => {
    const ok = makeDb({ v1: 10, v2: 5 });
    await place(ok); await release(ok, 0);
    ok.state.inventory[0].quantity = 3; ok.state.inventory[1].quantity = 2;
    await reopen(ok, 1);
    assert.deepEqual([ok.qty('v1'), ok.qty('v2')], [0, 0]);

    const short = makeDb({ v1: 10, v2: 5 });
    await place(short); await release(short, 0);
    short.state.inventory[0].quantity = 2;
    await assert.rejects(() => reopen(short, 1), InsufficientStockError);
    assert.equal(short.qty('v1'), 2);
  });

  it('a concurrent consumer between the check and the write cannot push stock negative (guarded UPDATE fails the whole reopen)', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db); await release(db, 0);
    // another order drains v2 AFTER pass 1 read it: intercept the first guarded update on v1 to do that
    const realUpdateMany = db.tx.inventory.updateMany;
    let first = true;
    db.tx.inventory.updateMany = async (args: any) => {
      if (first) { first = false; db.state.inventory.find((i) => i.productVariationId === 'v2')!.quantity = 0; }
      return realUpdateMany(args);
    };
    await assert.rejects(() => reopen(db, 1), InsufficientStockError);
    assert.equal(db.qty('v1'), 10); // rolled back
    assert.ok(db.qty('v2') >= 0);
  });

  it('replaying the same reopen operation key deducts nothing the second time', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db); await release(db, 0);
    await reopen(db, 1);
    const again = await reopen(db, 1);
    assert.equal(totalUnitsMoved(again), 0);
    assert.ok(again.every((m) => m.skipped && m.skipReason === 'REPLAY'));
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [7, 3]);
  });

  it('does not deduct again if the ledger says the order already holds its units (double reopen with different keys)', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db); await release(db, 0); await reopen(db, 1);
    const again = await reopen(db, 2); // order is live and holds 3 / 2 already
    assert.equal(totalUnitsMoved(again), 0);
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [7, 3]);
  });

  it('duplicate lines of one variation are netted into one deduction', async () => {
    const db = makeDb({ v1: 10 });
    const items = [{ productVariationId: 'v1', quantity: 2, productNameSnapshot: 'Helmet' }, { productVariationId: 'v1', quantity: 1, productNameSnapshot: 'Helmet' }];
    await place(db, items);
    const u = units(items);
    await db.transaction(() => restoreStockForStatusChange(db.tx, u, { orderId: 'o1', operationKey: 'status:o1:0', reason: 'c' }));
    const out = await db.transaction(() => deductStockForReopen(db.tx, u, { orderId: 'o1', orderNumber: 'BK-1', operationKey: 'status:o1:1', reason: 'r' }));
    assert.equal(out.length, 1);
    assert.equal(db.qty('v1'), 7);
  });
});

describe('legacy orders without stock-ledger history (11EC-F policy: never fabricate stock movements)', () => {
  it('cancelling a legacy order restores NOTHING, writes NO ledger row, and reports 0 units', async () => {
    const db = makeDb({ v1: 10, v2: 5 }); // order o1 exists but has no OUT rows
    const out = await release(db, 0);
    assert.equal(totalUnitsMoved(out), 0);
    assert.ok(out.every((m) => m.skipped && m.skipReason === 'NO_LEDGER_HISTORY'));
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [10, 5]);
    assert.equal(db.state.ledger.length, 0);
  });

  it('reopening a legacy order deducts NOTHING either (symmetric: it never received a restore, so it must not pay one back)', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await release(db, 0);
    const out = await reopen(db, 1);
    assert.equal(totalUnitsMoved(out), 0);
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [10, 5]);
    assert.equal(db.state.ledger.length, 0);
  });

  it('a legacy order is not rejected for "insufficient stock" on reopen even when inventory is 0', async () => {
    const db = makeDb({ v1: 0, v2: 0 });
    await release(db, 0);
    const out = await reopen(db, 1);
    assert.equal(totalUnitsMoved(out), 0);
  });

  it('ledger history of ANOTHER order never makes a legacy order restorable', async () => {
    const db = makeDb({ v1: 10 });
    db.state.ledger.push({ inventoryId: db.invId('v1'), type: 'OUT', quantity: -4, refOrderId: 'other-order' });
    const out = await release(db, 0);
    assert.equal(totalUnitsMoved(out), 0);
    assert.equal(db.qty('v1'), 10);
  });

  it('manual IN / ADJUSTMENT ledger rows on the row do not count as order history', async () => {
    const db = makeDb({ v1: 10 });
    db.state.ledger.push({ inventoryId: db.invId('v1'), type: 'IN', quantity: 50, refOrderId: 'o1' });
    db.state.ledger.push({ inventoryId: db.invId('v1'), type: 'ADJUSTMENT', quantity: 5, refOrderId: 'o1' });
    assert.equal(totalUnitsMoved(await release(db, 0)), 0);
    assert.equal(db.qty('v1'), 10);
  });

  it('partial history: restores/deducts only what the ledger proves (order edited after the ledger started)', async () => {
    const db = makeDb({ v1: 10 });
    db.state.ledger.push({ inventoryId: db.invId('v1'), type: 'OUT', quantity: -2, refOrderId: 'o1' }); // only 2 of the 3 units are on record
    const items = [{ productVariationId: 'v1', quantity: 3, productNameSnapshot: 'Helmet' }];
    const u = units(items);
    const r = await db.transaction(() => restoreStockForStatusChange(db.tx, u, { orderId: 'o1', operationKey: 'status:o1:0', reason: 'c' }));
    assert.equal(totalUnitsMoved(r), 2);
    assert.equal(db.qty('v1'), 12);
    const d = await db.transaction(() => deductStockForReopen(db.tx, u, { orderId: 'o1', orderNumber: 'BK-1', operationKey: 'status:o1:1', reason: 'r' }));
    assert.equal(totalUnitsMoved(d), 2);
    assert.equal(db.qty('v1'), 10);
  });
});

describe('accurate stock outcome for the API (11EC-F: stockRestored reflects the quantity actually restored)', () => {
  it('stockRestored basis: restored units are > 0 only when inventory really received units', async () => {
    const normal = makeDb({ v1: 10, v2: 5 });
    await place(normal);
    assert.equal(totalUnitsMoved(await release(normal, 0)), 5);

    const legacy = makeDb({ v1: 10, v2: 5 });
    assert.equal(totalUnitsMoved(await release(legacy, 0)), 0);

    const noRows = makeDb({});
    assert.equal(totalUnitsMoved(await release(noRows, 0)), 0);
  });

  it('a repeat of an already-applied cancel reports 0 units (replay)', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await place(db);
    await release(db, 0);
    assert.equal(totalUnitsMoved(await release(db, 0)), 0);
  });

  it('a partly-restorable order reports the real, smaller quantity', async () => {
    const db = makeDb({ v1: 10 });
    db.state.ledger.push({ inventoryId: db.invId('v1'), type: 'OUT', quantity: -1, refOrderId: 'o1' });
    const out = await db.transaction(() => restoreStockForStatusChange(db.tx, [['v1', { quantity: 4 }]], { orderId: 'o1', operationKey: 'status:o1:0', reason: 'c' }));
    assert.equal(totalUnitsMoved(out), 1);
  });
});
