import {
  ALLOWED_STATUS_TRANSITIONS,
  ORDER_STATUSES,
  ORDER_STOCK_RULES,
  STOCK_RELEASED_STATUSES,
  compareVariationIds,
  holdsStock,
  orderStockKind,
  stockEffectOfStatusChange,
} from './order-stock-policy.util';
import type { OrderStatusName } from './order-stock-policy.util';
import { applyOrderStockMoves, InsufficientStockError } from './order-stock.tx';
import { buildStatusOperationKey, planOrderStockDelta } from './order-stock-delta.util';

/**
 * PHASE 11EC-A — the stock rules as an executable specification (pure: no Nest, no Prisma, no database).
 * Part 1 pins the rule table. Part 2 walks EVERY status sequence the transition table allows (up to 7 moves from
 * PENDING) against an in-memory inventory and checks the invariant the rules exist to protect:
 *
 *     inventory === initial - units   while the order HOLDS stock (every status except CANCELLED/RETURNED/FAILED_DELIVERY)
 *     inventory === initial           while it is RELEASED
 *
 * i.e. no sequence of status changes can deduct twice, restore twice, or leave stock behind.
 */

describe('stock policy: rule table', () => {
  it('lists exactly the three released statuses, and every other status holds stock', () => {
    expect([...STOCK_RELEASED_STATUSES].sort()).toEqual(['CANCELLED', 'FAILED_DELIVERY', 'RETURNED']);
    for (const s of ORDER_STATUSES) expect(holdsStock(s)).toBe(!STOCK_RELEASED_STATUSES.includes(s));
    // REFUNDED never restocks (unchanged business rule).
    expect(holdsStock('REFUNDED')).toBe(true);
  });

  it('the transition table covers every status and only points at real statuses', () => {
    expect(Object.keys(ALLOWED_STATUS_TRANSITIONS).sort()).toEqual([...ORDER_STATUSES].sort());
    for (const [from, tos] of Object.entries(ALLOWED_STATUS_TRANSITIONS)) {
      expect(new Set(tos).size).toBe(tos.length); // no duplicate edge
      for (const to of tos) {
        expect(ORDER_STATUSES).toContain(to);
        expect(to).not.toBe(from);
      }
    }
  });

  it('classifies every allowed edge: restore when entering a released status, deduct when leaving one, else nothing', () => {
    const seen = { RESTORE: 0, DEDUCT: 0, NONE: 0 };
    for (const [from, tos] of Object.entries(ALLOWED_STATUS_TRANSITIONS) as [OrderStatusName, OrderStatusName[]][]) {
      for (const to of tos) {
        const effect = stockEffectOfStatusChange(from, to);
        const expected = !holdsStock(to) ? 'RESTORE' : !holdsStock(from) ? 'DEDUCT' : 'NONE';
        expect(effect).toBe(expected);
        seen[effect as 'RESTORE' | 'DEDUCT' | 'NONE']++;
      }
    }
    // Spot-check the business-critical edges by name.
    expect(stockEffectOfStatusChange('PENDING', 'CANCELLED')).toBe('RESTORE');
    expect(stockEffectOfStatusChange('SHIPPED', 'RETURNED')).toBe('RESTORE');
    expect(stockEffectOfStatusChange('SHIPPED', 'FAILED_DELIVERY')).toBe('RESTORE');
    expect(stockEffectOfStatusChange('CANCELLED', 'PENDING')).toBe('DEDUCT');
    expect(stockEffectOfStatusChange('RETURNED', 'PROCESSING')).toBe('DEDUCT');
    expect(stockEffectOfStatusChange('FAILED_DELIVERY', 'PROCESSING')).toBe('DEDUCT');
    expect(stockEffectOfStatusChange('PROCESSING', 'REFUNDED')).toBe('NONE');
    expect(stockEffectOfStatusChange('REFUNDED', 'PROCESSING')).toBe('NONE');
    expect(stockEffectOfStatusChange('SHIPPED', 'COMPLETED')).toBe('NONE');
    expect(stockEffectOfStatusChange('PENDING', 'CONFIRMED')).toBe('NONE');
    expect(seen.RESTORE).toBeGreaterThan(0);
    expect(seen.DEDUCT).toBeGreaterThan(0);
  });

  it('a released -> released move can never restore again (defence in depth, even though the table forbids it)', () => {
    for (const a of STOCK_RELEASED_STATUSES) {
      for (const b of STOCK_RELEASED_STATUSES) {
        if (a !== b) expect(stockEffectOfStatusChange(a, b)).toBe('NONE');
      }
    }
  });

  it('a stock-neutral (third-party) order is NEUTRAL for every status pair', () => {
    for (const a of ORDER_STATUSES) for (const b of ORDER_STATUSES) expect(stockEffectOfStatusChange(a, b, { stockNeutral: true })).toBe('NEUTRAL');
  });

  it('orderStockKind: import marker and the CSV_IMPORT / THIRD_PARTY channels are third-party, everything else is website', () => {
    expect(orderStockKind({})).toBe('WEBSITE');
    expect(orderStockKind(null)).toBe('WEBSITE');
    expect(orderStockKind({ creationChannel: 'WEBSITE' })).toBe('WEBSITE');
    expect(orderStockKind({ creationChannel: 'ADMIN' })).toBe('WEBSITE');
    expect(orderStockKind({ creationChannel: null })).toBe('WEBSITE');
    expect(orderStockKind({ creationChannel: 'CSV_IMPORT' })).toBe('THIRD_PARTY');
    expect(orderStockKind({ creationChannel: 'THIRD_PARTY' })).toBe('THIRD_PARTY');
    expect(orderStockKind({ importSource: 'csv' })).toBe('THIRD_PARTY');
  });

  it('the documented rule matrix has the same rows for both kinds, and third-party is neutral everywhere', () => {
    expect(Object.keys(ORDER_STOCK_RULES.WEBSITE).sort()).toEqual(Object.keys(ORDER_STOCK_RULES.THIRD_PARTY).sort());
    for (const text of Object.values(ORDER_STOCK_RULES.THIRD_PARTY)) expect(text.startsWith('NEUTRAL')).toBe(true);
  });

  it('compareVariationIds is a total order (used to lock inventory rows consistently)', () => {
    expect(['b', 'c', 'a'].sort(compareVariationIds)).toEqual(['a', 'b', 'c']);
    expect(compareVariationIds('a', 'a')).toBe(0);
  });
});

// --------------------------------------------------------------------------------------------- simulation (part 2)

/** In-memory transaction double: inventory rows + a stock ledger with a UNIQUE dedupeKey; snapshot/rollback on throw. */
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
        if (data.dedupeKey && state.ledger.some((l) => l.dedupeKey === data.dedupeKey)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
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

const LINES = [
  { productVariationId: 'v-b', quantity: 3 },
  { productVariationId: 'v-a', quantity: 2 },
  { productVariationId: 'v-b', quantity: 1 }, // duplicate line of v-b: units must be netted (4 in total)
];
const UNITS: Record<string, number> = { 'v-a': 2, 'v-b': 4 };
const INITIAL: Record<string, number> = { 'v-a': 10, 'v-b': 10 };

/** What the service does for one status change, expressed with the shared policy + planner (restore = negative delta). */
async function applyStatusChange(
  db: ReturnType<typeof makeDb>,
  orderId: string,
  revision: number,
  from: OrderStatusName,
  to: OrderStatusName,
) {
  const effect = stockEffectOfStatusChange(from, to);
  if (effect === 'NONE' || effect === 'NEUTRAL') return effect;
  const old = effect === 'DEDUCT' ? [] : LINES; // a restore turns the held lines into nothing; a deduct turns nothing into the lines
  const next = effect === 'DEDUCT' ? LINES : [];
  const plan = planOrderStockDelta(old, next);
  await db.transaction(() =>
    applyOrderStockMoves(db.tx, plan, { orderId, operationKey: buildStatusOperationKey(orderId, revision), reason: `${from}->${to}` }),
  );
  return effect;
}

describe('stock policy: exhaustive status-walk invariant', () => {
  function* walks(depth: number): Generator<OrderStatusName[]> {
    function* go(path: OrderStatusName[]): Generator<OrderStatusName[]> {
      yield path;
      if (path.length > depth) return;
      for (const to of ALLOWED_STATUS_TRANSITIONS[path[path.length - 1]]) yield* go([...path, to]);
    }
    yield* go(['PENDING']);
  }

  it('after ANY allowed sequence of status changes inventory equals initial minus units only while the order holds stock', async () => {
    let walkCount = 0;
    let transitions = 0;
    for (const path of walks(7)) {
      walkCount++;
      // Creation deducted the lines once (PENDING holds stock): model it with the same planner.
      const db = makeDb({ ...INITIAL });
      await db.transaction(() =>
        applyOrderStockMoves(db.tx, planOrderStockDelta([], LINES), { orderId: 'o1', operationKey: 'create:o1', reason: 'create' }),
      );
      expect([db.qty('v-a'), db.qty('v-b')]).toEqual([INITIAL['v-a'] - UNITS['v-a'], INITIAL['v-b'] - UNITS['v-b']]);

      for (let i = 1; i < path.length; i++) {
        await applyStatusChange(db, 'o1', i - 1, path[i - 1], path[i]);
        transitions++;
        for (const v of ['v-a', 'v-b']) {
          const expected = holdsStock(path[i]) ? INITIAL[v] - UNITS[v] : INITIAL[v];
          expect(db.qty(v)).toBe(expected); // never double-restored (would exceed), never double-deducted (would undershoot)
          expect(db.qty(v)).toBeGreaterThanOrEqual(0);
        }
      }
      // The ledger always nets to exactly what is outstanding: -units while held, 0 while released.
      const net = db.state.ledger.reduce((n, l) => n + l.quantity, 0);
      const held = holdsStock(path[path.length - 1]);
      expect(net).toBe(held ? -(UNITS['v-a'] + UNITS['v-b']) : 0);
    }
    expect(walkCount).toBeGreaterThan(100);
    expect(transitions).toBeGreaterThan(walkCount);
  });

  it('replaying the SAME status operation (same operation key) never moves stock a second time', async () => {
    const db = makeDb({ ...INITIAL });
    await db.transaction(() => applyOrderStockMoves(db.tx, planOrderStockDelta([], LINES), { orderId: 'o1', operationKey: 'create:o1', reason: 'create' }));
    await applyStatusChange(db, 'o1', 0, 'PENDING', 'CANCELLED');
    expect([db.qty('v-a'), db.qty('v-b')]).toEqual([10, 10]);
    const ledgerRows = db.state.ledger.length;
    await applyStatusChange(db, 'o1', 0, 'PENDING', 'CANCELLED'); // retry of the same transition (same revision)
    expect([db.qty('v-a'), db.qty('v-b')]).toEqual([10, 10]);
    expect(db.state.ledger.length).toBe(ledgerRows);
  });

  it('reopening a released order is all-or-nothing: if another order took the stock meanwhile, nothing is deducted', async () => {
    const db = makeDb({ ...INITIAL });
    await db.transaction(() => applyOrderStockMoves(db.tx, planOrderStockDelta([], LINES), { orderId: 'o1', operationKey: 'create:o1', reason: 'create' }));
    await applyStatusChange(db, 'o1', 0, 'PENDING', 'CANCELLED');
    // another order sells most of v-b while o1 is cancelled: only 2 left, o1 needs 4
    db.state.inventory.find((i) => i.productVariationId === 'v-b')!.quantity = 2;
    const before = JSON.stringify(db.state);
    await expect(applyStatusChange(db, 'o1', 1, 'CANCELLED', 'PENDING')).rejects.toBeInstanceOf(InsufficientStockError);
    expect(JSON.stringify(db.state)).toBe(before); // v-a (which had enough) was rolled back too
  });
});
