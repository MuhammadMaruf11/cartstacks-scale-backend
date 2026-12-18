import assert from 'node:assert/strict';
import { applyOrderStockMoves, deductStockForNewOrder, InsufficientStockError } from './order-stock.tx';
import { isStockNeutralOrder, planOrderStockDelta } from './order-stock-delta.util';

// 11EC-B regression tests. In-memory double of the inventory + ledger tables; `transaction()` snapshots and restores on
// throw, so "rolled back" is observable. updateMany is evaluated synchronously, like a row-locked PostgreSQL UPDATE.
function makeDb(stock: Record<string, number>) {
  const state = {
    inventory: Object.entries(stock).map(([variationId, quantity], n) => ({ id: `inv-${n + 1}`, productVariationId: variationId, quantity })),
    ledger: [] as any[],
    calls: [] as string[],
  };
  const tx: any = {
    inventory: {
      findUnique: async ({ where }: any) =>
        state.inventory.find((i) => (where.id ? i.id === where.id : i.productVariationId === where.productVariationId)) ?? null,
      updateMany: async ({ where, data }: any) => {
        const inv = state.inventory.find((i) => i.id === where.id);
        if (!inv || (where.quantity?.gte !== undefined && inv.quantity < where.quantity.gte)) return { count: 0 };
        state.calls.push(inv.productVariationId);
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
      create: async ({ data }: any) => {
        if (data.dedupeKey && state.ledger.some((l) => l.dedupeKey === data.dedupeKey)) throw new Error('Unique constraint failed');
        state.ledger.push({ ...data });
        return data;
      },
    },
  };
  const transaction = async <T>(fn: () => Promise<T>): Promise<T> => {
    const snap = JSON.parse(JSON.stringify(state));
    try {
      return await fn();
    } catch (e) {
      state.inventory = snap.inventory;
      state.ledger = snap.ledger;
      throw e;
    }
  };
  const qty = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.quantity;
  const inv = (v: string) => state.inventory.find((i) => i.productVariationId === v)!.id;
  return { state, tx, transaction, qty, inv };
}

const ctx = { orderId: 'o1', reason: 'Order BK-1' };

describe('deductStockForNewOrder (11EC-B)', () => {
  it('deducts each line once and writes one negative OUT ledger row per line', async () => {
    const db = makeDb({ v1: 10, v2: 5 });
    await deductStockForNewOrder(
      db.tx,
      [
        { variationId: 'v1', inventoryId: db.inv('v1'), quantity: 3, productName: 'A' },
        { variationId: 'v2', inventoryId: db.inv('v2'), quantity: 5, productName: 'B' },
      ],
      ctx,
    );
    assert.equal(db.qty('v1'), 7);
    assert.equal(db.qty('v2'), 0); // exactly the remaining stock is allowed
    assert.deepEqual(db.state.ledger.map((l) => [l.type, l.quantity, l.refOrderId]), [['OUT', -3, 'o1'], ['OUT', -5, 'o1']]);
  });

  it('lines without a variation or without an inventory row (products with no variations) move no stock', async () => {
    const db = makeDb({ v1: 4 });
    await deductStockForNewOrder(
      db.tx,
      [
        { variationId: null, inventoryId: null, quantity: 2, productName: 'No variation' },
        { variationId: 'vx', inventoryId: null, quantity: 2, productName: 'No inventory row' },
        { variationId: 'v1', inventoryId: db.inv('v1'), quantity: 1, productName: 'A' },
      ],
      ctx,
    );
    assert.equal(db.qty('v1'), 3);
    assert.equal(db.state.ledger.length, 1);
  });

  it('rejects insufficient stock with a clear message and does not change that row', async () => {
    const db = makeDb({ v1: 2 });
    await assert.rejects(
      deductStockForNewOrder(db.tx, [{ variationId: 'v1', inventoryId: db.inv('v1'), quantity: 3, productName: 'Red Shirt' }], ctx),
      (e: any) => e instanceof InsufficientStockError && e.message === 'Insufficient stock for "Red Shirt" (available: 2)' && e.available === 2,
    );
    assert.equal(db.qty('v1'), 2);
    assert.equal(db.state.ledger.length, 0);
  });

  it('a failing later line rolls back the earlier lines (no partial deduction, no ledger rows)', async () => {
    const db = makeDb({ v1: 10, v2: 1 });
    await assert.rejects(
      db.transaction(() =>
        deductStockForNewOrder(
          db.tx,
          [
            { variationId: 'v1', inventoryId: db.inv('v1'), quantity: 4, productName: 'A' },
            { variationId: 'v2', inventoryId: db.inv('v2'), quantity: 2, productName: 'B' },
          ],
          ctx,
        ),
      ),
      InsufficientStockError,
    );
    assert.equal(db.qty('v1'), 10);
    assert.equal(db.qty('v2'), 1);
    assert.equal(db.state.ledger.length, 0);
  });

  it('a failure after the deduction (e.g. a later order step) rolls the deduction back too', async () => {
    const db = makeDb({ v1: 10 });
    await assert.rejects(
      db.transaction(async () => {
        await deductStockForNewOrder(db.tx, [{ variationId: 'v1', inventoryId: db.inv('v1'), quantity: 4, productName: 'A' }], ctx);
        throw new Error('payment insert failed');
      }),
      /payment insert failed/,
    );
    assert.equal(db.qty('v1'), 10);
    assert.equal(db.state.ledger.length, 0);
  });

  it('concurrent checkouts for the last units cannot oversell (losers fail at the guard, before any write)', async () => {
    const db = makeDb({ v1: 5 });
    const line = [{ variationId: 'v1', inventoryId: db.inv('v1'), quantity: 3, productName: 'A' }];
    const results = await Promise.allSettled([1, 2, 3].map((n) => deductStockForNewOrder(db.tx, line, { ...ctx, orderId: `o${n}` })));
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(results.filter((r) => r.status === 'rejected').length, 2);
    assert.equal(db.qty('v1'), 2);
    assert.equal(db.state.ledger.length, 1);
  });

  it('duplicate lines of one variation cannot exceed stock together', async () => {
    const db = makeDb({ v1: 5 });
    const l = { variationId: 'v1', inventoryId: db.inv('v1'), quantity: 3, productName: 'A' };
    await assert.rejects(db.transaction(() => deductStockForNewOrder(db.tx, [l, l], ctx)), InsufficientStockError);
    assert.equal(db.qty('v1'), 5);
  });

  it('locks inventory rows in ascending variation-id order whatever the cart order', async () => {
    const db = makeDb({ va: 5, vb: 5 });
    await deductStockForNewOrder(
      db.tx,
      [
        { variationId: 'vb', inventoryId: db.inv('vb'), quantity: 1, productName: 'B' },
        { variationId: 'va', inventoryId: db.inv('va'), quantity: 1, productName: 'A' },
      ],
      ctx,
    );
    assert.deepEqual(db.state.calls, ['va', 'vb']);
  });
});

describe('quantity increase on an existing order (11EC-B)', () => {
  const L = (v: string, q: number) => ({ productVariationId: v, quantity: q });

  it('deducts only the increase, and a retry with the same operation key deducts nothing more', async () => {
    const db = makeDb({ v1: 10 });
    const moves = planOrderStockDelta([L('v1', 2)], [L('v1', 5)]);
    const c = { orderId: 'o1', operationKey: 'edit:o1:k:abc', reason: 'edit' };
    await applyOrderStockMoves(db.tx, moves, c);
    const retry = await applyOrderStockMoves(db.tx, moves, c);
    assert.equal(db.qty('v1'), 7);
    assert.equal(retry[0].skipped, true);
    assert.equal(db.state.ledger.length, 1);
  });

  it('an increase beyond available stock is rejected and nothing changes', async () => {
    const db = makeDb({ v1: 2 });
    await assert.rejects(
      db.transaction(() => applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 1)], [L('v1', 9)]), { orderId: 'o1', operationKey: 'edit:o1:r0', reason: 'edit', names: { v1: 'Red Shirt' } })),
      /Insufficient stock for "Red Shirt" \(available: 2\)/,
    );
    assert.equal(db.qty('v1'), 2);
    assert.equal(db.state.ledger.length, 0);
  });
});

describe('Third-party orders stay stock-neutral (11EC-A rule preserved)', () => {
  it('imported / third-party orders plan no stock moves at all', () => {
    for (const o of [{ importSource: 'daraz' }, { creationChannel: 'CSV_IMPORT' }, { creationChannel: 'THIRD_PARTY' }]) {
      assert.equal(isStockNeutralOrder(o), true);
      assert.deepEqual(planOrderStockDelta([{ productVariationId: 'v1', quantity: 1 }], [{ productVariationId: 'v1', quantity: 9 }], { stockNeutral: isStockNeutralOrder(o) }), []);
    }
    assert.equal(isStockNeutralOrder({ creationChannel: 'WEBSITE' }), false);
  });
});
