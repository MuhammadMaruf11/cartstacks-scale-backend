import {
  applyManualStockAdjustment,
  InsufficientOnHandError,
  InventoryRowNotFoundError,
  UnsupportedMovementTypeError,
} from './inventory-adjust.tx';

/**
 * PHASE 11EC-A — manual stock adjustments are atomic. The double below emulates what PostgreSQL guarantees: an UPDATE or
 * SELECT ... FOR UPDATE takes the row lock and holds it until the transaction ends (commit or rollback); another
 * transaction touching that row waits. Writes are undone on rollback, so "rolled back" is observable.
 */
function makeDb(initialQuantity: number, { failLedger = false } = {}) {
  const row = { id: 'inv-1', productVariationId: 'var-1', quantity: initialQuantity, lowStockThreshold: 5 };
  const ledger: any[] = [];
  // per-row async mutex
  let owner: number | null = null;
  const waiters: Array<() => void> = [];
  const acquire = async (txId: number) => {
    if (owner === txId) return;
    while (owner !== null) await new Promise<void>((r) => waiters.push(r));
    owner = txId;
  };
  const release = (txId: number) => {
    if (owner === txId) {
      owner = null;
      waiters.splice(0).forEach((w) => w());
    }
  };
  let nextTx = 1;

  async function transaction<T>(fn: (tx: any) => Promise<T>, hooks?: { afterFirstRead?: () => Promise<void> }): Promise<T> {
    const txId = nextTx++;
    const undo: Array<() => void> = [];
    const tx: any = {
      $queryRaw: async (_strings: TemplateStringsArray, id: string) => {
        if (id !== row.id) return [];
        await acquire(txId); // SELECT ... FOR UPDATE
        return [{ id: row.id }];
      },
      inventory: {
        findUnique: async () => ({ ...row }),
        updateMany: async ({ where, data }: any) => {
          await acquire(txId); // an UPDATE takes the row lock
          if (where.quantity?.gte !== undefined && row.quantity < where.quantity.gte) return { count: 0 };
          const before = row.quantity;
          row.quantity -= data.quantity.decrement;
          undo.push(() => (row.quantity = before));
          return { count: 1 };
        },
        update: async ({ data }: any) => {
          await acquire(txId);
          const before = row.quantity;
          row.quantity = data.quantity.increment !== undefined ? row.quantity + data.quantity.increment : data.quantity;
          undo.push(() => (row.quantity = before));
          return { ...row };
        },
      },
      stockLedger: {
        create: async ({ data }: any) => {
          if (failLedger) throw new Error('ledger write failed');
          ledger.push({ ...data });
          undo.push(() => ledger.pop());
        },
      },
    };
    try {
      return await fn(tx);
    } catch (e) {
      undo.reverse().forEach((u) => u());
      throw e;
    } finally {
      release(txId);
    }
  }
  return { row, ledger, transaction };
}

const adj = (db: ReturnType<typeof makeDb>, input: Parameters<typeof applyManualStockAdjustment>[2]) =>
  db.transaction((tx) => applyManualStockAdjustment(tx, 'inv-1', input));

describe('applyManualStockAdjustment: ledger conventions (unchanged)', () => {
  it('IN and RETURN add the quantity and log it positive', async () => {
    const db = makeDb(5);
    expect((await adj(db, { type: 'IN', quantity: 3, reason: 'restock', createdById: 'u1' })).quantity).toBe(8);
    expect((await adj(db, { type: 'RETURN', quantity: 2, refOrderId: 'o1' })).quantity).toBe(10);
    expect(db.ledger.map((l) => [l.type, l.quantity])).toEqual([['IN', 3], ['RETURN', 2]]);
    expect(db.ledger[0]).toEqual({ inventoryId: 'inv-1', type: 'IN', quantity: 3, reason: 'restock', refOrderId: undefined, createdById: 'u1' });
  });

  it('OUT removes the quantity and logs it NEGATIVE; removing exactly what is on hand is allowed', async () => {
    const db = makeDb(5);
    expect((await adj(db, { type: 'OUT', quantity: 5 })).quantity).toBe(0);
    expect(db.ledger[0].quantity).toBe(-5);
  });

  it('OUT of more than is on hand is rejected and changes nothing', async () => {
    const db = makeDb(5);
    await expect(adj(db, { type: 'OUT', quantity: 6 })).rejects.toBeInstanceOf(InsufficientOnHandError);
    expect(db.row.quantity).toBe(5);
    expect(db.ledger).toHaveLength(0);
  });

  it('ADJUSTMENT sets the absolute quantity and logs the DELTA', async () => {
    const db = makeDb(5);
    expect((await adj(db, { type: 'ADJUSTMENT', quantity: 12 })).quantity).toBe(12);
    expect((await adj(db, { type: 'ADJUSTMENT', quantity: 4 })).quantity).toBe(4);
    expect(db.ledger.map((l) => l.quantity)).toEqual([7, -8]);
  });

  it('unknown inventory row, unsupported type and invalid quantity are rejected', async () => {
    const db = makeDb(5);
    await expect(db.transaction((tx) => applyManualStockAdjustment(tx, 'nope', { type: 'IN', quantity: 1 }))).rejects.toBeInstanceOf(InventoryRowNotFoundError);
    await expect(adj(db, { type: 'SIDEWAYS' as any, quantity: 1 })).rejects.toBeInstanceOf(UnsupportedMovementTypeError);
    await expect(adj(db, { type: 'IN', quantity: -1 })).rejects.toThrow('non-negative integer');
    await expect(adj(db, { type: 'IN', quantity: 1.5 })).rejects.toThrow('non-negative integer');
    expect(db.row.quantity).toBe(5);
  });

  it('a failing ledger write rolls the quantity change back (quantity and ledger never disagree)', async () => {
    const db = makeDb(5, { failLedger: true });
    await expect(adj(db, { type: 'IN', quantity: 3 })).rejects.toThrow('ledger write failed');
    expect(db.row.quantity).toBe(5);
  });
});

describe('applyManualStockAdjustment: concurrency', () => {
  it('two concurrent OUT requests that together exceed the stock: exactly one succeeds, stock never goes negative', async () => {
    const db = makeDb(5);
    const results = await Promise.allSettled([adj(db, { type: 'OUT', quantity: 3 }), adj(db, { type: 'OUT', quantity: 3 })]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    expect(db.row.quantity).toBe(2);
    expect(db.ledger).toHaveLength(1);
  });

  it('many concurrent adjustments: the final quantity equals initial + sum of ledger rows (no lost update)', async () => {
    const db = makeDb(20);
    const ops = [
      adj(db, { type: 'IN', quantity: 5 }),
      adj(db, { type: 'OUT', quantity: 4 }),
      adj(db, { type: 'IN', quantity: 1 }),
      adj(db, { type: 'OUT', quantity: 7 }),
      adj(db, { type: 'RETURN', quantity: 2 }),
    ];
    await Promise.all(ops);
    expect(db.row.quantity).toBe(20 + db.ledger.reduce((n, l) => n + l.quantity, 0));
    expect(db.row.quantity).toBe(17);
  });

  it('an ADJUSTMENT running while an order deducts the same row logs a delta that matches what really changed', async () => {
    const db = makeDb(10);
    // order checkout: guarded decrement (what OrdersService does), concurrent with a manual stocktake to 20
    const orderDeduct = db.transaction(async (tx) => {
      const r = await tx.inventory.updateMany({ where: { id: 'inv-1', quantity: { gte: 4 } }, data: { quantity: { decrement: 4 } } });
      expect(r.count).toBe(1);
      await tx.stockLedger.create({ data: { type: 'OUT', quantity: -4 } });
    });
    const stocktake = adj(db, { type: 'ADJUSTMENT', quantity: 20 });
    await Promise.all([orderDeduct, stocktake]);
    // Either serial order is valid (stocktake last -> 20, order last -> 16); a lost update is not. Whatever the order,
    // the ledger explains every unit: the final quantity equals the start plus all ledger rows.
    expect([16, 20]).toContain(db.row.quantity);
    expect(10 + db.ledger.reduce((n, l) => n + l.quantity, 0)).toBe(db.row.quantity);
  });

  it('REGRESSION PROOF: the previous read-then-write approach loses a concurrent deduction; the locked one does not', async () => {
    // Previous implementation shape: read outside any lock, compute an absolute value, write it back later.
    const legacy = makeDb(10);
    const stale = (await legacy.transaction(async (tx) => tx.inventory.findUnique())).quantity; // read: 10
    await legacy.transaction(async (tx) => tx.inventory.updateMany({ where: { id: 'inv-1', quantity: { gte: 4 } }, data: { quantity: { decrement: 4 } } })); // an order sells 4 meanwhile
    await legacy.transaction(async (tx) => tx.inventory.update({ data: { quantity: stale + 5 } })); // adjustStock(IN 5) writes 15
    expect(legacy.row.quantity).toBe(15); // wrong: should be 11 - the order's 4 units reappeared

    const fixed = makeDb(10);
    await Promise.all([
      fixed.transaction(async (tx) => tx.inventory.updateMany({ where: { id: 'inv-1', quantity: { gte: 4 } }, data: { quantity: { decrement: 4 } } })),
      adj(fixed, { type: 'IN', quantity: 5 }),
    ]);
    expect(fixed.row.quantity).toBe(11);
  });
});
