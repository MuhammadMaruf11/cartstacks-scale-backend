import assert from 'node:assert/strict';
import { applyOrderStockMoves, deductStockForNewOrder, unitsHeldByOrder } from './order-stock.tx';
import { planOrderStockDelta } from './order-stock-delta.util';

// 11EC-C regression tests: restoration on quantity reduction / item removal. In-memory inventory + ledger double
// (the ledger supports findMany, as the Prisma client does).
function makeDb(stock: Record<string, number>) {
  const state = {
    inventory: Object.entries(stock).map(([v, quantity], n) => ({ id: `inv-${n + 1}`, productVariationId: v, quantity })),
    ledger: [] as any[],
  };
  const tx: any = {
    inventory: {
      findUnique: async ({ where }: any) =>
        state.inventory.find((i) => (where.id ? i.id === where.id : i.productVariationId === where.productVariationId)) ?? null,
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
  // The order row lock: edits of ONE order run one after another, as under SELECT ... FOR UPDATE.
  let lock: Promise<unknown> = Promise.resolve();
  const transaction = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(async () => {
      const snap = JSON.parse(JSON.stringify(state));
      try {
        return await fn();
      } catch (e) {
        state.inventory = snap.inventory;
        state.ledger = snap.ledger;
        throw e;
      }
    });
    lock = run.catch(() => undefined);
    return run;
  };
  const qty = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.quantity;
  const inv = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.id;
  return { state, tx, transaction, qty, inv };
}

const L = (productVariationId: string, quantity: number) => ({ productVariationId, quantity });
const edit = (db: ReturnType<typeof makeDb>, from: any[], to: any[], key: string) =>
  db.transaction(() => applyOrderStockMoves(db.tx, planOrderStockDelta(from, to), { orderId: 'o1', operationKey: key, reason: 'edit' }));
/** The order was created with these lines (deduction through the real create helper). */
const place = (db: ReturnType<typeof makeDb>, lines: [string, number][]) =>
  deductStockForNewOrder(db.tx, lines.map(([v, q]) => ({ variationId: v, inventoryId: db.inv(v), quantity: q, productName: v })), { orderId: 'o1', reason: 'Order BK-1' });

describe('stock restoration on reduction / removal (11EC-C)', () => {
  it('quantity reduction restores exactly the reduction, not the whole line', async () => {
    const db = makeDb({ v1: 10 });
    await place(db, [['v1', 5]]); // stock 5
    await edit(db, [L('v1', 5)], [L('v1', 3)], 'edit:o1:r0');
    assert.equal(db.qty('v1'), 7);
    const last = db.state.ledger[db.state.ledger.length - 1];
    assert.deepEqual([last.type, last.quantity], ['RETURN', 2]);
  });

  it('removing one line of several restores only that line (partial removal)', async () => {
    const db = makeDb({ v1: 10, v2: 10 });
    await place(db, [['v1', 4], ['v2', 6]]);
    await edit(db, [L('v1', 4), L('v2', 6)], [L('v1', 4)], 'edit:o1:r0');
    assert.equal(db.qty('v1'), 6);
    assert.equal(db.qty('v2'), 10);
  });

  it('removing every item restores all deducted units', async () => {
    const db = makeDb({ v1: 10 });
    await place(db, [['v1', 4]]);
    await edit(db, [L('v1', 4)], [], 'edit:o1:r0');
    assert.equal(db.qty('v1'), 10);
  });

  it('a retried reduction (same operation key) restores once', async () => {
    const db = makeDb({ v1: 10 });
    await place(db, [['v1', 5]]);
    await edit(db, [L('v1', 5)], [L('v1', 3)], 'edit:o1:k:same');
    const retry = await edit(db, [L('v1', 5)], [L('v1', 3)], 'edit:o1:k:same');
    assert.equal(retry[0].skipped, true);
    assert.equal(db.qty('v1'), 7);
  });

  it('even a replay under a NEW key cannot restore more than the order still holds', async () => {
    const db = makeDb({ v1: 10 });
    await place(db, [['v1', 5]]); // holds 5
    await edit(db, [L('v1', 5)], [], 'edit:o1:r0'); // restores 5 -> holds 0
    await edit(db, [L('v1', 5)], [], 'edit:o1:r1'); // stale duplicate with another key
    assert.equal(db.qty('v1'), 10);
    assert.equal(db.state.ledger.filter((l) => l.type === 'RETURN').length, 1);
  });

  it('an order that never deducted (no OUT rows) restores nothing', async () => {
    const db = makeDb({ v1: 10 });
    const applied = await edit(db, [L('v1', 5)], [L('v1', 1)], 'edit:o1:r0');
    assert.equal(db.qty('v1'), 10);
    assert.equal(applied[0].skipped, true);
    assert.equal(db.state.ledger.length, 0);
  });

  it('a reduction larger than what was deducted is capped at the deducted units', async () => {
    const db = makeDb({ v1: 10 });
    await place(db, [['v1', 2]]); // stock 8, order holds 2
    await edit(db, [L('v1', 5)], [L('v1', 0)], 'edit:o1:r0'); // claims 5, only 2 were deducted
    assert.equal(db.qty('v1'), 10);
  });

  it('manual IN / ADJUSTMENT ledger rows do not count as order-held units', async () => {
    const db = makeDb({ v1: 10 });
    db.state.ledger.push({ inventoryId: db.inv('v1'), type: 'IN', quantity: 50 }, { inventoryId: db.inv('v1'), type: 'ADJUSTMENT', quantity: 7, refOrderId: 'o1' });
    assert.equal(await unitsHeldByOrder(db.tx, 'o1', db.inv('v1')), 0);
    await edit(db, [L('v1', 5)], [L('v1', 1)], 'edit:o1:r0');
    assert.equal(db.qty('v1'), 10);
  });

  it('legacy OUT rows stored with a positive sign still count correctly', async () => {
    const db = makeDb({ v1: 10 });
    db.state.ledger.push({ inventoryId: db.inv('v1'), type: 'OUT', quantity: 3, refOrderId: 'o1' });
    await edit(db, [L('v1', 3)], [L('v1', 1)], 'edit:o1:r0');
    assert.equal(db.qty('v1'), 12);
  });

  it('concurrent identical removals of one order restore once', async () => {
    const db = makeDb({ v1: 10 });
    await place(db, [['v1', 5]]);
    const r = await Promise.allSettled([1, 2, 3].map((n) => edit(db, [L('v1', 5)], [L('v1', 2)], `edit:o1:k:c${n}`)));
    assert.ok(r.every((x) => x.status === 'fulfilled'));
    // each request had its own key, but every one claims the same 3-unit reduction from 5 -> 2: the first restores 3,
    // the order then holds 2, the next claims 3 and is capped at 2, the last gets 0. Total never exceeds 5 deducted.
    assert.equal(db.qty('v1'), 10);
    assert.ok(db.qty('v1') <= 10);
  });

  it('reduce then increase again deducts only the increase and never double-restores', async () => {
    const db = makeDb({ v1: 10 });
    await place(db, [['v1', 5]]); // 5 left
    await edit(db, [L('v1', 5)], [L('v1', 2)], 'edit:o1:r0'); // 8 left
    await edit(db, [L('v1', 2)], [L('v1', 4)], 'edit:o1:r1'); // 6 left
    assert.equal(db.qty('v1'), 6);
    assert.equal(await unitsHeldByOrder(db.tx, 'o1', db.inv('v1')), 4);
  });

  it('a failure after the restore rolls it back', async () => {
    const db = makeDb({ v1: 10 });
    await place(db, [['v1', 5]]);
    await assert.rejects(
      db.transaction(async () => {
        await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 5)], []), { orderId: 'o1', operationKey: 'edit:o1:r0', reason: 'edit' });
        throw new Error('order update failed');
      }),
      /order update failed/,
    );
    assert.equal(db.qty('v1'), 5);
    assert.equal(db.state.ledger.length, 1);
  });
});
