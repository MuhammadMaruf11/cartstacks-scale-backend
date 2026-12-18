import {
  buildEditOperationKey,
  buildOrderEventDedupeKey,
  buildStatusOperationKey,
  sumUnitsByVariation,
  buildStockMoveDedupeKey,
  isStockNeutralOrder,
  ledgerEntryForDelta,
  planOrderStockDelta,
} from './order-stock-delta.util';

const L = (productVariationId: string | null, quantity: number) => ({ productVariationId, quantity });

describe('planOrderStockDelta — only the difference moves', () => {
  it('increasing a quantity deducts only the difference', () => {
    expect(planOrderStockDelta([L('v1', 2)], [L('v1', 5)])).toEqual([{ variationId: 'v1', oldQty: 2, newQty: 5, delta: 3 }]);
  });

  it('decreasing a quantity restores only the difference', () => {
    expect(planOrderStockDelta([L('v1', 5)], [L('v1', 2)])).toEqual([{ variationId: 'v1', oldQty: 5, newQty: 2, delta: -3 }]);
  });

  it('an unchanged quantity moves nothing', () => {
    expect(planOrderStockDelta([L('v1', 4), L('v2', 1)], [L('v2', 1), L('v1', 4)])).toEqual([]);
  });

  it('removing a line restores its whole old quantity; adding a line deducts its whole quantity', () => {
    expect(planOrderStockDelta([L('v1', 3)], [])).toEqual([{ variationId: 'v1', oldQty: 3, newQty: 0, delta: -3 }]);
    expect(planOrderStockDelta([], [L('v2', 2)])).toEqual([{ variationId: 'v2', oldQty: 0, newQty: 2, delta: 2 }]);
  });

  it('swapping one variation for another reverses the old effect and applies the new one (release listed first)', () => {
    const plan = planOrderStockDelta([L('v1', 3)], [L('v2', 2)]);
    expect(plan).toEqual([
      { variationId: 'v1', oldQty: 3, newQty: 0, delta: -3 },
      { variationId: 'v2', oldQty: 0, newQty: 2, delta: 2 },
    ]);
  });

  it('nets everything in one pass: the net of all moves equals new total minus old total', () => {
    const oldLines = [L('v1', 2), L('v2', 5), L('v3', 1)];
    const newLines = [L('v1', 4), L('v2', 1), L('v4', 7)];
    const plan = planOrderStockDelta(oldLines, newLines);
    const sum = (a: { quantity: number }[]) => a.reduce((n, x) => n + x.quantity, 0);
    expect(plan.reduce((n, m) => n + m.delta, 0)).toBe(sum(newLines) - sum(oldLines));
    expect(plan.map((m) => m.variationId).sort()).toEqual(['v1', 'v2', 'v3', 'v4']);
  });

  it('sums duplicate lines of one variation instead of letting the last one win', () => {
    expect(planOrderStockDelta([L('v1', 2), L('v1', 3)], [L('v1', 5)])).toEqual([]);
    expect(planOrderStockDelta([L('v1', 2), L('v1', 3)], [L('v1', 6)])).toEqual([{ variationId: 'v1', oldQty: 5, newQty: 6, delta: 1 }]);
  });

  it('ignores lines without a variation (they carry no inventory)', () => {
    expect(planOrderStockDelta([L(null, 4)], [L(null, 9)])).toEqual([]);
  });

  it('is deterministic: releases first, then by variation id', () => {
    const plan = planOrderStockDelta([L('b', 1), L('a', 1), L('c', 5)], [L('b', 3), L('a', 3), L('c', 1)]);
    expect(plan.map((m) => `${m.variationId}:${m.delta}`)).toEqual(['c:-4', 'a:2', 'b:2']);
  });

  it('rejects an invalid quantity instead of planning a nonsense move', () => {
    expect(() => planOrderStockDelta([L('v1', 1)], [L('v1', -1)])).toThrow();
    expect(() => planOrderStockDelta([L('v1', 1)], [L('v1', 1.5)])).toThrow();
  });
});

describe('stock-neutral (imported) orders', () => {
  it('isStockNeutralOrder recognises the approved import markers only', () => {
    expect(isStockNeutralOrder({ importSource: 'Shop X' })).toBe(true);
    expect(isStockNeutralOrder({ creationChannel: 'CSV_IMPORT' })).toBe(true);
    expect(isStockNeutralOrder({ importSource: null, creationChannel: 'WEBSITE' })).toBe(false);
    expect(isStockNeutralOrder({ creationChannel: 'ADMIN' })).toBe(false);
    expect(isStockNeutralOrder({})).toBe(false);
    expect(isStockNeutralOrder(null)).toBe(false);
  });

  it('plans no move at all for a stock-neutral order, whatever the change', () => {
    expect(planOrderStockDelta([L('v1', 1)], [L('v1', 50), L('v2', 3)], { stockNeutral: true })).toEqual([]);
    expect(planOrderStockDelta([L('v1', 9)], [], { stockNeutral: true })).toEqual([]);
  });
});

describe('ledger entry shape and replay keys', () => {
  it('uses the existing convention: OUT is negative, RETURN is positive', () => {
    expect(ledgerEntryForDelta(3)).toEqual({ type: 'OUT', quantity: -3 });
    expect(ledgerEntryForDelta(-3)).toEqual({ type: 'RETURN', quantity: 3 });
    expect(() => ledgerEntryForDelta(0)).toThrow();
  });

  it('operation keys: a client key wins, otherwise the edit revision; always scoped to the order', () => {
    expect(buildEditOperationKey('o1', { clientKey: 'abc', revision: 7 })).toBe('edit:o1:k:abc');
    expect(buildEditOperationKey('o1', { revision: 0 })).toBe('edit:o1:r0');
    expect(buildEditOperationKey('o1', { revision: 1 })).not.toBe(buildEditOperationKey('o1', { revision: 0 }));
    expect(buildEditOperationKey('o2', { clientKey: 'abc', revision: 0 })).not.toBe(buildEditOperationKey('o1', { clientKey: 'abc', revision: 0 }));
  });

  it('stock-move keys are stable, per inventory row, and fit VarChar(80); event keys fit VarChar(120)', () => {
    const op = buildEditOperationKey('0123456789abcdef0123456789abcdef0123', { clientKey: 'k'.repeat(100), revision: 0 });
    const a = buildStockMoveDedupeKey(op, 'inv-1');
    expect(a).toBe(buildStockMoveDedupeKey(op, 'inv-1'));
    expect(a).not.toBe(buildStockMoveDedupeKey(op, 'inv-2'));
    expect(a.length).toBeLessThanOrEqual(80);
    const e = buildOrderEventDedupeKey('items', op);
    expect(e).toBe(buildOrderEventDedupeKey('items', op));
    expect(e.length).toBeLessThanOrEqual(120);
  });
});

describe('status-transition helpers (cancel / return / reopen)', () => {
  it('buildStatusOperationKey is stable per (order, revision) and differs between transitions', () => {
    expect(buildStatusOperationKey('o1', 0)).toBe(buildStatusOperationKey('o1', 0));
    expect(buildStatusOperationKey('o1', 0)).not.toBe(buildStatusOperationKey('o1', 1));
    expect(buildStatusOperationKey('o1', 0)).not.toBe(buildStatusOperationKey('o2', 0));
  });

  it('status-move keys never collide with edit-move keys and stay within the 80-char column', () => {
    const a = buildStockMoveDedupeKey(buildStatusOperationKey('o1', 0), 'inv1');
    const b = buildStockMoveDedupeKey(buildEditOperationKey('o1', { revision: 0 }), 'inv1');
    expect(a).not.toBe(b);
    expect(a.length).toBeLessThanOrEqual(80);
  });

  it('sumUnitsByVariation nets duplicate lines and skips lines without a variation', () => {
    const m = sumUnitsByVariation([
      { productVariationId: 'v1', quantity: 2, productNameSnapshot: 'A' },
      { productVariationId: 'v1', quantity: 3, productNameSnapshot: 'A' },
      { productVariationId: null, quantity: 9 },
      { productVariationId: 'v2', quantity: 1 },
    ]);
    expect([...m.entries()]).toEqual([['v1', { quantity: 5, name: 'A' }], ['v2', { quantity: 1, name: 'v2' }]]);
  });
});
