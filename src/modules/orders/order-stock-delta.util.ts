import { createHash } from 'crypto';

/**
 * PHASE 11CB — SAFE STOCK-DELTA FOUNDATION. Pure helpers (no Prisma / Nest imports) so they run under plain Node.
 *
 * One rule covers every order edit: the stock effect of a change is `new quantity - old quantity` per variation.
 *   - quantity goes up      -> deduct only the difference           (delta > 0)
 *   - quantity goes down    -> restore only the difference          (delta < 0)
 *   - a line is removed     -> restore its whole old quantity       (new = 0)
 *   - a line is added       -> deduct its whole new quantity        (old = 0)
 *   - a line swapped for another variation -> restore the old variation, deduct the new one (two moves)
 *   - nothing changed       -> no move at all
 * "Reverse the old effect, apply the new effect" therefore needs no separate reverse step: the two are netted per
 * variation, so a variation that appears on both sides moves once by the difference only.
 *
 * Sign convention (matches the existing code base): `delta > 0` takes stock OUT of inventory (ledger type OUT, negative
 * quantity); `delta < 0` puts stock back (ledger type RETURN, positive quantity).
 */

export interface StockLine {
  /** Lines without a variation carry no inventory and never move stock (same as order creation). */
  productVariationId?: string | null;
  quantity: number;
}

export interface PlannedStockMove {
  variationId: string;
  /** Quantity before / after the change (duplicate lines of one variation are summed). */
  oldQty: number;
  newQty: number;
  /** newQty - oldQty, never 0. Positive = deduct from inventory, negative = restore to inventory. */
  delta: number;
}

/** True for orders that never deducted Bikubuy stock and must therefore never move it (see isStockNeutralOrder). */
export interface StockNeutralSource {
  importSource?: string | null;
  creationChannel?: string | null;
}

/**
 * The approved import policy (orders/import/order-import.service.ts): an imported order never deducted Bikubuy stock, so
 * nothing about it may restore or deduct stock later. The legacy marker is `importSource`; a stored CSV_IMPORT creation
 * channel means the same thing. Every stock-moving code path asks this one function.
 */
export function isStockNeutralOrder(o: StockNeutralSource | null | undefined): boolean {
  if (!o) return false;
  // 11EB: THIRD_PARTY (an order pushed through the third-party order API) is stock-neutral exactly like CSV_IMPORT.
  return !!o.importSource || o.creationChannel === 'CSV_IMPORT' || o.creationChannel === 'THIRD_PARTY';
}

function totalsByVariation(lines: StockLine[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const l of lines) {
    if (!l.productVariationId) continue;
    const q = Number(l.quantity);
    if (!Number.isInteger(q) || q < 0) {
      throw new Error(`invalid stock quantity ${String(l.quantity)} for variation ${l.productVariationId}`);
    }
    m.set(l.productVariationId, (m.get(l.productVariationId) ?? 0) + q);
  }
  return m;
}

/**
 * Net stock moves needed to turn the old item list into the new one. Deterministic order: releases (delta < 0) first,
 * then by variation id, so concurrent edits that touch the same variations always lock inventory rows in the same
 * order (no deadlock between two edits). A stock-neutral order plans no moves at all.
 */
export function planOrderStockDelta(
  oldLines: StockLine[],
  newLines: StockLine[],
  opts?: { stockNeutral?: boolean },
): PlannedStockMove[] {
  if (opts?.stockNeutral) return [];
  const before = totalsByVariation(oldLines);
  const after = totalsByVariation(newLines);
  const ids = new Set<string>([...before.keys(), ...after.keys()]);
  const moves: PlannedStockMove[] = [];
  for (const variationId of ids) {
    const oldQty = before.get(variationId) ?? 0;
    const newQty = after.get(variationId) ?? 0;
    const delta = newQty - oldQty;
    if (delta !== 0) moves.push({ variationId, oldQty, newQty, delta });
  }
  moves.sort((a, b) => a.delta - b.delta || (a.variationId < b.variationId ? -1 : a.variationId > b.variationId ? 1 : 0));
  return moves;
}

/** Ledger shape of one move: OUT rows carry a negative quantity, RETURN rows a positive one. */
export function ledgerEntryForDelta(delta: number): { type: 'OUT' | 'RETURN'; quantity: number } {
  if (!Number.isInteger(delta) || delta === 0) throw new Error('a stock move needs a non-zero integer delta');
  return delta > 0 ? { type: 'OUT', quantity: -delta } : { type: 'RETURN', quantity: -delta };
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/**
 * Operation key of one order edit. A client-supplied Idempotency-Key makes a retry of the SAME request recognisable;
 * without one the key is derived from the order and its edit revision (the number of item edits already recorded), which
 * still gives every committed edit its own key. Always scoped to the order, so one client key can never collide across
 * orders.
 */
export function buildEditOperationKey(orderId: string, opts: { clientKey?: string | null; revision: number }): string {
  return opts.clientKey ? `edit:${orderId}:k:${opts.clientKey}` : `edit:${orderId}:r${opts.revision}`;
}

/** Fixed-length (<= 80 chars) replay key of ONE stock movement: one operation x one inventory row. */
export function buildStockMoveDedupeKey(operationKey: string, inventoryId: string): string {
  return `os:${sha(`${operationKey}|${inventoryId}`).slice(0, 48)}`;
}

/** Fixed-length (<= 120 chars) replay key of the order-history event written by an operation. */
export function buildOrderEventDedupeKey(kind: string, operationKey: string): string {
  return `${kind}:${sha(operationKey).slice(0, 48)}`;
}

/**
 * Fixed-length replay-key base of ONE status transition (cancel / return / reopen). `revision` is the number of
 * STATUS_CHANGED events already recorded for the order, read under the order row lock, so every committed transition
 * of an order gets its own key while a replay computed from the same state gets the same one.
 */
export function buildStatusOperationKey(orderId: string, revision: number): string {
  return `status:${orderId}:r${revision}`;
}

/**
 * Units per variation of an order's item list (duplicate lines of one variation summed; lines without a variation
 * skipped). Status transitions move stock once per inventory row, so duplicate lines must be netted first.
 */
export function sumUnitsByVariation(
  items: { productVariationId?: string | null; quantity: number; productNameSnapshot?: string | null }[],
): Map<string, { quantity: number; name: string }> {
  const m = new Map<string, { quantity: number; name: string }>();
  for (const it of items) {
    if (!it.productVariationId) continue;
    const cur = m.get(it.productVariationId);
    m.set(it.productVariationId, {
      quantity: (cur?.quantity ?? 0) + it.quantity,
      name: cur?.name ?? it.productNameSnapshot ?? it.productVariationId,
    });
  }
  return m;
}
