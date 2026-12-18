import { applyOrderStockMoves, InsufficientStockError } from './order-stock.tx';
import { planOrderStockDelta } from './order-stock-delta.util';

// In-memory transaction double: inventory rows + stock ledger with a UNIQUE dedupeKey (what PostgreSQL enforces).
// `transaction()` snapshots first and restores on throw, so "rolled back" is observable.
function makeDb(stock: Record<string, number>) {
  const state = {
    inventory: Object.entries(stock).map(([variationId, quantity], n) => ({ id: `inv-${n + 1}`, productVariationId: variationId, quantity })),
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
        if (data.dedupeKey && state.ledger.some((l) => l.dedupeKey === data.dedupeKey)) {
          throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
        }
        state.ledger.push({ ...data });
        return data;
      },
    },
  };
  const transaction = async <T,>(fn: () => Promise<T>): Promise<T> => {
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
  return { state, tx, transaction, qty };
}

const ctx = (operationKey: string) => ({ orderId: 'o1', operationKey, reason: 'Order BK-1 items edited', createdById: 'admin1' });
/** Writes the OUT ledger row order o1 would have from its creation / earlier edits (11EC-F: restores are ledger-capped). */
function seedHeld(db: ReturnType<typeof makeDb>, variationId: string, units: number, orderId = 'o1') {
  const inv = db.state.inventory.find((i) => i.productVariationId === variationId)!;
  db.state.ledger.push({ inventoryId: inv.id, type: 'OUT', quantity: -units, refOrderId: orderId });
}
const L = (productVariationId: string, quantity: number) => ({ productVariationId, quantity });

describe('applyOrderStockMoves — stock deltas', () => {
  it('increasing a quantity deducts only the difference and writes one OUT ledger row', async () => {
    const db = makeDb({ v1: 10 });
    await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 2)], [L('v1', 5)]), ctx('edit:o1:r0'));
    expect(db.qty('v1')).toBe(7); // 10 - (5 - 2)
    expect(db.state.ledger).toHaveLength(1);
    expect(db.state.ledger[0]).toMatchObject({ type: 'OUT', quantity: -3, refOrderId: 'o1', createdById: 'admin1' });
  });

  it('decreasing a quantity restores only the difference and writes one RETURN ledger row', async () => {
    const db = makeDb({ v1: 10 });
    seedHeld(db, 'v1', 5);
    await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 5)], [L('v1', 2)]), ctx('edit:o1:r0'));
    expect(db.qty('v1')).toBe(13);
    expect(db.state.ledger[1]).toMatchObject({ type: 'RETURN', quantity: 3 });
  });

  it('removing a line restores it fully; swapping restores the old variation and deducts the new one', async () => {
    const db = makeDb({ v1: 10, v2: 4 });
    seedHeld(db, 'v1', 3);
    await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 3)], [L('v2', 2)]), ctx('edit:o1:r0'));
    expect(db.qty('v1')).toBe(13);
    expect(db.qty('v2')).toBe(2);
    expect(db.state.ledger.slice(1).map((l) => l.type)).toEqual(['RETURN', 'OUT']); // release first
  });

  it('a swap whose new variation is short fails as a whole: the release of the old variation is rolled back too', async () => {
    const db = makeDb({ v1: 0, v2: 0 });
    await expect(
      db.transaction(() => applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 3)], [L('v2', 3)]), ctx('edit:o1:r0'))),
    ).rejects.toBeInstanceOf(InsufficientStockError);
    expect(db.qty('v1')).toBe(0);
    expect(db.qty('v2')).toBe(0);
    expect(db.state.ledger).toHaveLength(0);
  });

  it('an unchanged edit writes nothing', async () => {
    const db = makeDb({ v1: 10 });
    const out = await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 2)], [L('v1', 2)]), ctx('edit:o1:r0'));
    expect(out).toEqual([]);
    expect(db.qty('v1')).toBe(10);
    expect(db.state.ledger).toHaveLength(0);
  });

  it('never takes inventory below zero: insufficient stock throws and the whole edit rolls back', async () => {
    const db = makeDb({ v1: 10, v2: 1 });
    const plan = planOrderStockDelta([L('v1', 1)], [L('v1', 4), L('v2', 2)]); // v1 +3 fine, v2 +2 > 1
    await expect(
      db.transaction(() => applyOrderStockMoves(db.tx, plan, { ...ctx('edit:o1:r0'), names: { v2: 'Gloves' } })),
    ).rejects.toThrow('Insufficient stock for "Gloves" (available: 1)');
    expect(db.qty('v1')).toBe(10); // the v1 deduction that ran first was rolled back
    expect(db.qty('v2')).toBe(1);
    expect(db.state.ledger).toHaveLength(0);
  });

  it('a variation without an inventory row moves nothing', async () => {
    const db = makeDb({});
    const out = await applyOrderStockMoves(db.tx, planOrderStockDelta([], [L('ghost', 2)]), ctx('edit:o1:r0'));
    expect(out).toEqual([]);
    expect(db.state.ledger).toHaveLength(0);
  });

  it('a stock-neutral (imported) order plans no moves, so no inventory or ledger change can happen', async () => {
    const db = makeDb({ v1: 10 });
    const plan = planOrderStockDelta([L('v1', 1)], [L('v1', 9)], { stockNeutral: true });
    await applyOrderStockMoves(db.tx, plan, ctx('edit:o1:r0'));
    expect(db.qty('v1')).toBe(10);
    expect(db.state.ledger).toHaveLength(0);
  });
});

describe('applyOrderStockMoves — legacy orders (11EC-F)', () => {
  it('an order with NO ledger history restores nothing on a reduction / removal and reports 0 units moved', async () => {
    const db = makeDb({ v1: 10 });
    const out = await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 5)], [L('v1', 2)]), ctx('edit:o1:r0'));
    expect(db.qty('v1')).toBe(10);
    expect(db.state.ledger).toHaveLength(0);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ skipped: true, units: 0, skipReason: 'NO_LEDGER_HISTORY' });
  });

  it('another order\'s ledger rows never count as this order\'s history', async () => {
    const db = makeDb({ v1: 10 });
    seedHeld(db, 'v1', 5, 'o2');
    await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 5)], [L('v1', 0)]), ctx('edit:o1:r0'));
    expect(db.qty('v1')).toBe(10);
  });
});

describe('applyOrderStockMoves — duplicate retries cannot duplicate stock movements', () => {
  it('replaying the SAME operation applies nothing a second time', async () => {
    const db = makeDb({ v1: 10 });
    const plan = planOrderStockDelta([L('v1', 2)], [L('v1', 5)]);
    const first = await applyOrderStockMoves(db.tx, plan, ctx('edit:o1:k:retry-key-123456'));
    const second = await applyOrderStockMoves(db.tx, plan, ctx('edit:o1:k:retry-key-123456'));
    expect(first[0].skipped).toBe(false);
    expect(second[0].skipped).toBe(true);
    expect(db.qty('v1')).toBe(7); // deducted ONCE
    expect(db.state.ledger).toHaveLength(1);
  });

  it('many parallel retries of one operation still move stock once (the dedupe lookup runs under the order lock)', async () => {
    const db = makeDb({ v1: 10 });
    const plan = planOrderStockDelta([], [L('v1', 4)]);
    for (let i = 0; i < 5; i++) await applyOrderStockMoves(db.tx, plan, ctx('edit:o1:r0'));
    expect(db.qty('v1')).toBe(6);
    expect(db.state.ledger).toHaveLength(1);
  });

  it('two DIFFERENT edits (different revisions) each apply their own difference', async () => {
    const db = makeDb({ v1: 10 });
    seedHeld(db, 'v1', 1);
    await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 1)], [L('v1', 3)]), ctx('edit:o1:r0')); // +2
    await applyOrderStockMoves(db.tx, planOrderStockDelta([L('v1', 3)], [L('v1', 1)]), ctx('edit:o1:r1')); // -2
    expect(db.qty('v1')).toBe(10);
    expect(db.state.ledger).toHaveLength(3); // seed + OUT 2 + RETURN 2
  });

  it('the same key on a DIFFERENT order is a different operation', async () => {
    const db = makeDb({ v1: 10 });
    const plan = planOrderStockDelta([], [L('v1', 1)]);
    await applyOrderStockMoves(db.tx, plan, { ...ctx('edit:o1:k:same-client-key-xx'), orderId: 'o1' });
    await applyOrderStockMoves(db.tx, plan, { ...ctx('edit:o2:k:same-client-key-xx'), orderId: 'o2' });
    expect(db.qty('v1')).toBe(8);
  });

  it('the UNIQUE dedupeKey is the database backstop: a racing writer that passed the lookup cannot insert a second row', async () => {
    const db = makeDb({ v1: 10 });
    const plan = planOrderStockDelta([], [L('v1', 2)]);
    await applyOrderStockMoves(db.tx, plan, ctx('edit:o1:r0'));
    // simulate the race: the pre-insert lookup misses (another writer's row is not visible yet) ...
    const racing = { ...db.tx, stockLedger: { ...db.tx.stockLedger, findUnique: async () => null } };
    // ... but the unique index rejects the second insert, aborting the transaction (nothing is left half-applied)
    await expect(db.transaction(() => applyOrderStockMoves(racing, plan, ctx('edit:o1:r0')))).rejects.toMatchObject({ code: 'P2002' });
    expect(db.qty('v1')).toBe(8);
    expect(db.state.ledger).toHaveLength(1);
  });
});
