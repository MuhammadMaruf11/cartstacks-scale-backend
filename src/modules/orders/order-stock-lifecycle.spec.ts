import assert from 'node:assert/strict';
import { applyOrderStockMoves, deductStockForNewOrder, restoreStockForStatusChange, unitsHeldByOrder } from './order-stock.tx';
import { buildStatusOperationKey, isStockNeutralOrder, planOrderStockDelta, sumUnitsByVariation } from './order-stock-delta.util';

// 11EC-E: end-to-end stock lifecycle of ONE order through the real helpers (create -> edit -> cancel), checking the
// conservation invariant after every step:  inventory + units held by the order(ledger) == initial stock.
function makeDb(stock: Record<string, number>) {
  const state = {
    inventory: Object.entries(stock).map(([v, quantity], n) => ({ id: `inv-${n + 1}`, productVariationId: v, quantity })),
    ledger: [] as any[],
  };
  const tx: any = {
    inventory: {
      findUnique: async ({ where }: any) => state.inventory.find((i) => (where.id ? i.id === where.id : i.productVariationId === where.productVariationId)) ?? null,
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
  let lock: Promise<unknown> = Promise.resolve();
  const transaction = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = lock.then(async () => {
      const snap = JSON.parse(JSON.stringify(state));
      try { return await fn(); } catch (e) { state.inventory = snap.inventory; state.ledger = snap.ledger; throw e; }
    });
    lock = run.catch(() => undefined);
    return run;
  };
  const qty = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.quantity;
  const inv = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.id;
  return { state, tx, transaction, qty, inv };
}
type Db = ReturnType<typeof makeDb>;
const L = (productVariationId: string, quantity: number) => ({ productVariationId, quantity });

async function conserved(db: Db, initial: Record<string, number>) {
  for (const [v, start] of Object.entries(initial)) {
    assert.equal(db.qty(v) + (await unitsHeldByOrder(db.tx, 'o1', db.inv(v)))!, start, `conservation broken for ${v}`);
    assert.ok(db.qty(v) >= 0);
  }
}
const create = (db: Db, lines: [string, number][]) =>
  db.transaction(() => deductStockForNewOrder(db.tx, lines.map(([v, q]) => ({ variationId: v, inventoryId: db.inv(v), quantity: q, productName: v })), { orderId: 'o1', reason: 'Order BK-1' }));
const edit = (db: Db, from: any[], to: any[], key: string) =>
  db.transaction(() => applyOrderStockMoves(db.tx, planOrderStockDelta(from, to), { orderId: 'o1', operationKey: key, reason: 'edit' }));
const cancel = (db: Db, items: any[], rev: number) =>
  db.transaction(() => restoreStockForStatusChange(db.tx, [...sumUnitsByVariation(items)].sort(([a], [b]) => (a < b ? -1 : 1)), { orderId: 'o1', operationKey: buildStatusOperationKey('o1', rev), reason: 'cancelled' }));

describe('Website order stock lifecycle (11EC-E)', () => {
  const initial = { v1: 20, v2: 20 };

  it('create -> increase -> decrease -> remove -> cancel keeps stock conserved and ends at the initial stock', async () => {
    const db = makeDb(initial);
    await create(db, [['v1', 5], ['v2', 3]]);
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [15, 17]);
    await conserved(db, initial);

    await edit(db, [L('v1', 5), L('v2', 3)], [L('v1', 8), L('v2', 3)], 'edit:o1:r0'); // increase +3
    assert.equal(db.qty('v1'), 12);
    await conserved(db, initial);

    await edit(db, [L('v1', 8), L('v2', 3)], [L('v1', 6), L('v2', 3)], 'edit:o1:r1'); // decrease -2
    assert.equal(db.qty('v1'), 14);
    await conserved(db, initial);

    await edit(db, [L('v1', 6), L('v2', 3)], [L('v1', 6)], 'edit:o1:r2'); // remove v2 line
    assert.equal(db.qty('v2'), 20);
    await conserved(db, initial);

    await cancel(db, [L('v1', 6)], 0);
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [20, 20]);
    await conserved(db, initial);
  });

  it('retries and duplicate requests at every step move stock exactly once', async () => {
    const db = makeDb(initial);
    await create(db, [['v1', 5]]);
    await edit(db, [L('v1', 5)], [L('v1', 8)], 'edit:o1:k:a');
    await edit(db, [L('v1', 5)], [L('v1', 8)], 'edit:o1:k:a'); // retry
    assert.equal(db.qty('v1'), 12);
    await edit(db, [L('v1', 8)], [L('v1', 6)], 'edit:o1:k:b');
    await edit(db, [L('v1', 8)], [L('v1', 6)], 'edit:o1:k:b'); // retry
    assert.equal(db.qty('v1'), 14);
    await cancel(db, [L('v1', 6)], 0);
    await cancel(db, [L('v1', 6)], 0); // same transition replayed
    await cancel(db, [L('v1', 6)], 1); // stale second cancel
    assert.equal(db.qty('v1'), 20);
    await conserved(db, initial);
  });

  it('concurrent orders and edits never oversell or lose an update', async () => {
    const db = makeDb({ v1: 10 });
    // 6 orders of 3 race for 10 units; ledger rows are keyed per order via refOrderId
    const res = await Promise.allSettled(
      [1, 2, 3, 4, 5, 6].map((n) => deductStockForNewOrder(db.tx, [{ variationId: 'v1', inventoryId: db.inv('v1'), quantity: 3, productName: 'A' }], { orderId: `x${n}`, reason: 'r' })),
    );
    const ok = res.filter((r) => r.status === 'fulfilled').length;
    assert.equal(ok, 3);
    assert.equal(db.qty('v1'), 10 - 3 * ok);
    assert.equal(db.state.ledger.length, ok);
  });

  it('a failed edit (insufficient stock on a second line) leaves no partial stock change', async () => {
    const db = makeDb({ v1: 20, v2: 2 });
    await create(db, [['v1', 5], ['v2', 1]]);
    await assert.rejects(edit(db, [L('v1', 5), L('v2', 1)], [L('v1', 9), L('v2', 50)], 'edit:o1:r0'));
    assert.deepEqual([db.qty('v1'), db.qty('v2')], [15, 1]);
    await conserved(db, { v1: 20, v2: 2 });
  });
});

describe('Third-party orders differ from Website orders (11EC-E)', () => {
  it('a third-party order plans no edit moves, and a Website order with the same lines does', () => {
    const tp = { creationChannel: 'THIRD_PARTY' };
    assert.deepEqual(planOrderStockDelta([L('v1', 2)], [L('v1', 9)], { stockNeutral: isStockNeutralOrder(tp) }), []);
    assert.equal(planOrderStockDelta([L('v1', 2)], [L('v1', 9)], { stockNeutral: isStockNeutralOrder({ creationChannel: 'WEBSITE' }) }).length, 1);
  });
});
