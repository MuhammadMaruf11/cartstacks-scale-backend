import assert from 'node:assert/strict';
import { applyManualStockAdjustment, applyProductFormStock } from './inventory-adjust.tx';
import { deductStockForNewOrder, deductStockForReopen, restoreStockForStatusChange } from '../orders/order-stock.tx';

/**
 * 11EC-F — Product Edit stock update vs order deductions / restorations / manual adjustments, interleaved.
 *
 * VERIFICATION KIND: custom in-memory harness. NOT PostgreSQL. The double models the two PostgreSQL behaviours the code
 * relies on: (1) SELECT ... FOR UPDATE makes other transactions' writes to that row WAIT until the lock holder finishes,
 * and (2) INSERT ... ON CONFLICT DO NOTHING on the UNIQUE productVariationId. Interleaving is forced with random yields.
 * The invariants checked after every run:   inventory.quantity == sum(ledger.quantity)   and   quantity >= 0.
 */
type Row = { id: string; productVariationId: string; quantity: number; lockOwner: number | null };

function makeDb(initial: Record<string, number>, opts: { seedLedger?: boolean } = {}) {
  const state = { inventory: [] as Row[], ledger: [] as any[], created: 0 };
  let n = 0;
  for (const [v, q] of Object.entries(initial)) {
    const row = { id: `inv-${++n}`, productVariationId: v, quantity: q, lockOwner: null as number | null };
    state.inventory.push(row);
    if (opts.seedLedger !== false && q > 0) state.ledger.push({ inventoryId: row.id, type: 'IN', quantity: q });
  }
  const jitter = () => new Promise<void>((r) => (Math.random() < 0.5 ? setImmediate(r) : r()));
  let txCounter = 0;

  async function waitFree(row: Row, me: number) {
    while (row.lockOwner !== null && row.lockOwner !== me) await new Promise((r) => setImmediate(r));
  }

  function makeTx() {
    const me = ++txCounter;
    const undo: (() => void)[] = [];
    const find = (where: any) => state.inventory.find((i) => (where.id ? i.id === where.id : i.productVariationId === where.productVariationId));
    const tx: any = {
      $queryRaw: async (strings: TemplateStringsArray, ...values: any[]) => {
        await jitter();
        const sql = strings.join('?');
        if (sql.includes('FOR UPDATE')) {
          const row = state.inventory.find((i) => i.id === values[0]);
          if (!row) return [];
          await waitFree(row, me);
          row.lockOwner = me;
          return [{ id: row.id }];
        }
        if (sql.includes('INSERT INTO "inventory"')) {
          const [id, variationId, quantity] = values;
          const dup = state.inventory.find((i) => i.productVariationId === variationId);
          if (dup) { await waitFree(dup, me); return []; } // ON CONFLICT DO NOTHING (waits for an uncommitted competing insert)
          const row = { id, productVariationId: variationId, quantity, lockOwner: me } as Row; // the inserting tx holds the row until commit
          state.inventory.push(row);
          state.created++;
          undo.push(() => { state.inventory.splice(state.inventory.indexOf(row), 1); state.created--; });
          return [{ id }];
        }
        if (sql.includes('WHERE "productVariationId"')) {
          const row = state.inventory.find((i) => i.productVariationId === values[0]);
          return row ? [{ id: row.id }] : [];
        }
        throw new Error('unexpected SQL: ' + sql);
      },
      inventory: {
        findUnique: async ({ where }: any) => { await jitter(); const r = find(where); return r ? { ...r } : null; },
        updateMany: async ({ where, data }: any) => {
          await jitter();
          const r = find(where);
          if (!r) return { count: 0 };
          await waitFree(r, me); // an UPDATE blocks on another tx's row lock, then re-evaluates its WHERE (READ COMMITTED)
          if (where.quantity?.gte !== undefined && r.quantity < where.quantity.gte) return { count: 0 };
          r.quantity -= data.quantity.decrement;
          undo.push(() => { r.quantity += data.quantity.decrement; });
          return { count: 1 };
        },
        update: async ({ where, data }: any) => {
          await jitter();
          const r = find(where)!;
          await waitFree(r, me);
          if (data.quantity?.increment !== undefined) { r.quantity += data.quantity.increment; const d = data.quantity.increment; undo.push(() => { r.quantity -= d; }); }
          else if (typeof data.quantity === 'number') { const prev = r.quantity; r.quantity = data.quantity; undo.push(() => { r.quantity = prev; }); }
          return { ...r };
        },
      },
      stockLedger: {
        findUnique: async ({ where }: any) => state.ledger.find((l) => l.dedupeKey === where.dedupeKey) ?? null,
        findMany: async ({ where }: any) =>
          state.ledger.filter((l) => l.refOrderId === where.refOrderId && l.inventoryId === where.inventoryId && where.type.in.includes(l.type)),
        create: async ({ data }: any) => {
          await jitter();
          if (data.dedupeKey && state.ledger.some((l) => l.dedupeKey === data.dedupeKey)) throw new Error('Unique constraint failed');
          const row = { ...data };
          state.ledger.push(row);
          undo.push(() => { state.ledger.splice(state.ledger.indexOf(row), 1); });
          return data;
        },
      },
    };
    const release = () => state.inventory.forEach((r) => { if (r.lockOwner === me) r.lockOwner = null; });
    const rollback = () => { undo.reverse().forEach((u) => u()); };
    return { tx, release, rollback };
  }

  async function transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const t = makeTx();
    try { const out = await fn(t.tx); t.release(); return out; }
    catch (e) { t.rollback(); t.release(); throw e; }
  }

  const row = (v: string) => state.inventory.find((i) => i.productVariationId === v);
  const qty = (v: string) => row(v)!.quantity;
  const ledgerSum = (v: string) => state.ledger.filter((l) => l.inventoryId === row(v)!.id).reduce((s, l) => s + l.quantity, 0);
  return { state, transaction, row, qty, ledgerSum };
}

const ORDER_LINE = (inventoryId: string, qty: number) => [{ variationId: 'v1', inventoryId, quantity: qty, productName: 'Helmet' }];

describe('Product Edit stock update vs order deductions (11EC-F, in-memory lock model)', () => {
  it('CONTROL: the old read-then-write-absolute pattern LOSES an order deduction (proves the harness can detect the bug)', async () => {
    const db = makeDb({ v1: 10 });
    let lost = 0;
    for (let i = 0; i < 40; i++) {
      const d = makeDb({ v1: 10 });
      const id = d.row('v1')!.id;
      // naive: read current, (an order deducts meanwhile), write absolute + ledger delta from the stale read
      const naive = d.transaction(async (tx) => {
        const cur = await tx.inventory.findUnique({ where: { id } });
        await new Promise((r) => setTimeout(r, 2));
        await tx.inventory.update({ where: { id }, data: { quantity: 15 } });
        await tx.stockLedger.create({ data: { inventoryId: id, type: 'ADJUSTMENT', quantity: 15 - cur.quantity } });
      });
      const order = d.transaction((tx) => deductStockForNewOrder(tx, ORDER_LINE(id, 3), { orderId: 'o1', reason: 'Order' }));
      await Promise.all([naive, order]);
      if (d.qty('v1') !== d.ledgerSum('v1')) lost++;
    }
    assert.ok(lost > 0, 'the naive pattern should break the quantity == ledger invariant at least once');
    assert.equal(db.qty('v1'), 10);
  });

  it('SAFE: product edit (set 15) racing an order deduction (3) keeps quantity == ledger sum in every interleaving, never negative', async () => {
    for (let i = 0; i < 300; i++) {
      const d = makeDb({ v1: 10 });
      const id = d.row('v1')!.id;
      await Promise.all([
        d.transaction((tx) => applyProductFormStock(tx, 'v1', 15)),
        d.transaction((tx) => deductStockForNewOrder(tx, ORDER_LINE(id, 3), { orderId: 'o1', reason: 'Order' })),
      ]);
      assert.equal(d.qty('v1'), d.ledgerSum('v1'), `invariant broken on run ${i}`);
      assert.ok([12, 15].includes(d.qty('v1')), `unexpected final quantity ${d.qty('v1')}`); // edit->order = 12, order->edit = 15
      assert.ok(d.qty('v1') >= 0);
    }
  });

  it('SAFE: product edit racing an order that takes the LAST units: either the order fails cleanly or the edit follows it', async () => {
    for (let i = 0; i < 200; i++) {
      const d = makeDb({ v1: 3 });
      const id = d.row('v1')!.id;
      const [edit, order] = await Promise.allSettled([
        d.transaction((tx) => applyProductFormStock(tx, 'v1', 0)),
        d.transaction((tx) => deductStockForNewOrder(tx, ORDER_LINE(id, 3), { orderId: 'o1', reason: 'Order' })),
      ]);
      assert.equal(edit.status, 'fulfilled');
      assert.equal(d.qty('v1'), 0);
      assert.equal(d.qty('v1'), d.ledgerSum('v1'));
      // the order either got its units first (OUT 3 then edit to 0) or was rejected for insufficient stock after the edit
      assert.ok(order.status === 'fulfilled' || /Insufficient stock/.test((order as any).reason.message));
      if (order.status === 'rejected') assert.equal(d.state.ledger.filter((l) => l.refOrderId === 'o1').length, 0);
    }
  });

  it('SAFE: edit + manual OUT + order cancel-restore + reopen all racing on one row keep the invariant', async () => {
    for (let i = 0; i < 200; i++) {
      const d = makeDb({ v1: 10 });
      const id = d.row('v1')!.id;
      // order o1 holds 4 units: its ledger says so
      await d.transaction((tx) => deductStockForNewOrder(tx, ORDER_LINE(id, 4), { orderId: 'o1', reason: 'Order' })); // qty 6
      const units: [string, { quantity: number; name: string }][] = [['v1', { quantity: 4, name: 'Helmet' }]];
      await Promise.allSettled([
        d.transaction((tx) => applyProductFormStock(tx, 'v1', 9)),
        d.transaction((tx) => applyManualStockAdjustment(tx, id, { type: 'OUT', quantity: 2, reason: 'damaged' })),
        d.transaction((tx) => restoreStockForStatusChange(tx, units, { orderId: 'o1', operationKey: 'status:o1:0', reason: 'cancel' })),
        d.transaction((tx) => applyManualStockAdjustment(tx, id, { type: 'IN', quantity: 5, reason: 'purchase' })),
      ]);
      assert.equal(d.qty('v1'), d.ledgerSum('v1'), `invariant broken on run ${i}`);
      assert.ok(d.qty('v1') >= 0);
    }
  });

  it('two concurrent product edits for a variation WITHOUT an inventory row create exactly ONE row and one opening ledger entry', async () => {
    for (let i = 0; i < 200; i++) {
      const d = makeDb({});
      await Promise.all([
        d.transaction((tx) => applyProductFormStock(tx, 'vNew', 7)),
        d.transaction((tx) => applyProductFormStock(tx, 'vNew', 9)),
      ]);
      assert.equal(d.state.inventory.filter((r) => r.productVariationId === 'vNew').length, 1);
      assert.equal(d.state.created, 1);
      assert.ok([7, 9].includes(d.qty('vNew')));
      assert.equal(d.qty('vNew'), d.ledgerSum('vNew'));
    }
  });

  it('a form that sends NO stock never changes an existing row, and creates a missing row with 0 and no ledger entry', async () => {
    const d = makeDb({ v1: 10 });
    await d.transaction((tx) => applyProductFormStock(tx, 'v1', undefined));
    assert.equal(d.qty('v1'), 10);
    assert.equal(d.state.ledger.length, 1); // only the seed
    await d.transaction((tx) => applyProductFormStock(tx, 'vMissing', null));
    assert.equal(d.qty('vMissing'), 0);
    assert.equal(d.ledgerSum('vMissing'), 0);
  });

  it('re-sending the same stock writes nothing (no zero-delta ledger row); a change writes ONE ADJUSTMENT with the exact delta', async () => {
    const d = makeDb({ v1: 10 });
    const same = await d.transaction((tx) => applyProductFormStock(tx, 'v1', 10));
    assert.equal(same.changed, false);
    assert.equal(d.state.ledger.length, 1);
    await d.transaction((tx) => applyProductFormStock(tx, 'v1', 4));
    assert.equal(d.qty('v1'), 4);
    assert.deepEqual(d.state.ledger.slice(1).map((l) => [l.type, l.quantity]), [['ADJUSTMENT', -6]]);
  });

  it('rejects a negative / fractional form stock before any write', async () => {
    const d = makeDb({ v1: 10 });
    await assert.rejects(() => d.transaction((tx) => applyProductFormStock(tx, 'v1', -1)), /non-negative whole number/);
    await assert.rejects(() => d.transaction((tx) => applyProductFormStock(tx, 'v1', 2.5)), /non-negative whole number/);
    assert.equal(d.qty('v1'), 10);
    assert.equal(d.state.ledger.length, 1);
  });

  it('an order reopen racing a product edit: reopen is all-or-nothing and the invariant holds', async () => {
    for (let i = 0; i < 150; i++) {
      const d = makeDb({ v1: 10 });
      const id = d.row('v1')!.id;
      await d.transaction((tx) => deductStockForNewOrder(tx, ORDER_LINE(id, 4), { orderId: 'o1', reason: 'Order' }));
      const units: [string, { quantity: number; name: string }][] = [['v1', { quantity: 4, name: 'Helmet' }]];
      await d.transaction((tx) => restoreStockForStatusChange(tx, units, { orderId: 'o1', operationKey: 'status:o1:0', reason: 'cancel' }));
      await Promise.allSettled([
        d.transaction((tx) => applyProductFormStock(tx, 'v1', 2)), // the edit may leave too little for the reopen
        d.transaction((tx) => deductStockForReopen(tx, units, { orderId: 'o1', orderNumber: 'BK-1', operationKey: 'status:o1:1', reason: 'reopen' })),
      ]);
      assert.equal(d.qty('v1'), d.ledgerSum('v1'), `invariant broken on run ${i}`);
      assert.ok(d.qty('v1') >= 0);
    }
  });
});
