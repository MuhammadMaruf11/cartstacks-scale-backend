import { buildStockMoveDedupeKey, ledgerEntryForDelta } from './order-stock-delta.util';
import type { PlannedStockMove } from './order-stock-delta.util';

/**
 * PHASE 11CB — applies planned stock moves (see planOrderStockDelta) inside the caller's transaction. No Nest/Prisma
 * imports, so it is testable with an in-memory double; the Prisma transaction client satisfies StockTx structurally.
 *
 * Safety properties:
 *  - Deductions are guarded in SQL (`quantity >= delta` inside the UPDATE), so stock can never go negative, even when
 *    another order consumes it between a check and this write.
 *  - Moves run in the plan's deterministic order (releases first, then by variation id), so two edits touching the same
 *    variations lock inventory rows in the same order.
 *  - Every movement carries a dedupeKey derived from (operation, inventory row). The key is looked up first: a movement
 *    that already exists is SKIPPED (the operation was already applied, so a retry is a no-op), and the UNIQUE index on
 *    StockLedger.dedupeKey is the database-level backstop that aborts the whole transaction if two writers ever race
 *    past that check. Either way the same operation cannot move the same inventory twice.
 *  - 11EC-C: a restore is capped by what the ledger says this order still holds on that row (unitsHeldByOrder).
 *  - Any failure throws and the caller's transaction rolls back every inventory change and ledger row of the operation.
 */

export interface StockTx {
  inventory: {
    findUnique: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<{ count: number }>;
    update: (args: any) => Promise<any>;
  };
  stockLedger: {
    findUnique: (args: any) => Promise<any>;
    create: (args: any) => Promise<any>;
    /**
     * 11EC-C / 11EC-F: REQUIRED. Every restoration is capped by what this order's ledger says it deducted. There is no
     * "ledger unavailable, assume it held the stock" fallback any more (11EC-F): an order without ledger history never
     * receives a restoration.
     */
    findMany: (args: any) => Promise<{ type: string; quantity: number }[]>;
  };
}

/**
 * 11EC-C — units this order currently holds out of ONE inventory row, according to the ledger: every OUT row minus every
 * RETURN row written for (order, inventory). Signs are taken from the row TYPE, not the stored sign, so legacy rows
 * with an inconsistent sign cannot corrupt the sum. IN / ADJUSTMENT rows (manual stock work, purchases) are never
 * counted, so those workflows cannot inflate or shrink what an order may restore.
 */
export async function unitsHeldByOrder(tx: StockTx, orderId: string, inventoryId: string): Promise<number> {
  return (await ledgerHistoryForOrder(tx, orderId, inventoryId)).held;
}

/**
 * 11EC-F — what the ledger records for (order, inventory row): `deducted` = sum of OUT rows, `returned` = sum of RETURN
 * rows, `held` = max(deducted - returned, 0), `hasHistory` = at least one OUT/RETURN row exists. An order whose ledger
 * has no OUT/RETURN row for a row is a LEGACY order for that row (see docs/11EC-F-final-stock-safety.md §2): stock
 * helpers never invent a movement for it.
 */
export async function ledgerHistoryForOrder(
  tx: StockTx,
  orderId: string,
  inventoryId: string,
): Promise<{ deducted: number; returned: number; held: number; hasHistory: boolean }> {
  const rows = await tx.stockLedger.findMany({
    where: { refOrderId: orderId, inventoryId, type: { in: ['OUT', 'RETURN'] } },
    select: { type: true, quantity: true },
  });
  let deducted = 0;
  let returned = 0;
  for (const r of rows) {
    if (r.type === 'OUT') deducted += Math.abs(r.quantity);
    else returned += Math.abs(r.quantity);
  }
  return { deducted, returned, held: Math.max(deducted - returned, 0), hasHistory: rows.length > 0 };
}

export interface ApplyStockContext {
  orderId: string;
  /** Identifies ONE logical operation (see buildEditOperationKey). */
  operationKey: string;
  /** Ledger reason text, e.g. "Order ORD-1 items edited". */
  reason: string;
  /** Display names by variation id, used only in the insufficient-stock message. */
  names?: Record<string, string>;
  createdById?: string | null;
}

export interface AppliedStockMove {
  variationId: string;
  inventoryId: string;
  delta: number;
  ledgerType: 'OUT' | 'RETURN';
  /** true when this operation had already applied the movement, so nothing was written this time. */
  skipped: boolean;
  /**
   * 11EC-F: units ACTUALLY moved by this call (>= 0). `delta` is what was requested; `units` is what happened: 0 when the
   * movement was skipped (replay, no inventory row, no ledger history, nothing held).
   */
  units: number;
  /** 11EC-F: why a movement moved nothing (absent when units > 0). */
  skipReason?: 'REPLAY' | 'NO_LEDGER_HISTORY' | 'NOTHING_HELD';
}

/** 11EC-F: total units actually moved by a set of applied moves. */
export function totalUnitsMoved(applied: AppliedStockMove[]): number {
  return applied.reduce((n, m) => n + (m.skipped ? 0 : m.units), 0);
}

/** Thrown when a deduction would take inventory below zero. The caller maps it to its own HTTP error. */
export class InsufficientStockError extends Error {
  readonly productName: string;
  readonly available: number;
  /** 11EC-F: units the operation needed (set by the reopen deduction; undefined for older callers). */
  readonly required?: number;
  constructor(productName: string, available: number, required?: number) {
    super(`Insufficient stock for "${productName}" (available: ${available})`);
    this.name = 'InsufficientStockError';
    this.productName = productName;
    this.available = available;
    this.required = required;
  }
}

export async function applyOrderStockMoves(
  tx: StockTx,
  moves: PlannedStockMove[],
  ctx: ApplyStockContext,
): Promise<AppliedStockMove[]> {
  const applied: AppliedStockMove[] = [];
  for (const m of moves) {
    if (!Number.isInteger(m.delta) || m.delta === 0) continue;
    // Items without an inventory row carry no stock (same rule as order creation): nothing to move.
    const inventory = await tx.inventory.findUnique({ where: { productVariationId: m.variationId } });
    if (!inventory) continue;

    const dedupeKey = buildStockMoveDedupeKey(ctx.operationKey, inventory.id);
    const ledger = ledgerEntryForDelta(m.delta);

    if (await tx.stockLedger.findUnique({ where: { dedupeKey } })) {
      applied.push({ variationId: m.variationId, inventoryId: inventory.id, delta: m.delta, ledgerType: ledger.type, skipped: true, units: 0, skipReason: 'REPLAY' });
      continue;
    }

    if (m.delta > 0) {
      const deducted = await tx.inventory.updateMany({
        where: { id: inventory.id, quantity: { gte: m.delta } },
        data: { quantity: { decrement: m.delta } },
      });
      if (deducted.count === 0) {
        const cur = await tx.inventory.findUnique({ where: { id: inventory.id }, select: { quantity: true } });
        throw new InsufficientStockError(ctx.names?.[m.variationId] ?? m.variationId, cur?.quantity ?? 0);
      }
    }
    let ledgerQty = ledger.quantity;
    if (m.delta < 0) {
      // 11EC-C / 11EC-F: restore only what this order really took out of this inventory row (never more than the
      // requested reduction). An order with no ledger history for this row (legacy) or nothing held restores 0.
      const history = await ledgerHistoryForOrder(tx, ctx.orderId, inventory.id);
      const restore = Math.min(-m.delta, history.held);
      if (restore <= 0) {
        applied.push({
          variationId: m.variationId, inventoryId: inventory.id, delta: m.delta, ledgerType: ledger.type, skipped: true, units: 0,
          skipReason: history.hasHistory ? 'NOTHING_HELD' : 'NO_LEDGER_HISTORY',
        });
        continue;
      }
      ledgerQty = restore;
      await tx.inventory.update({ where: { id: inventory.id }, data: { quantity: { increment: restore } } });
    }
    await tx.stockLedger.create({
      data: {
        inventoryId: inventory.id,
        type: ledger.type,
        quantity: ledgerQty,
        reason: ctx.reason,
        refOrderId: ctx.orderId,
        createdById: ctx.createdById ?? null,
        dedupeKey,
      },
    });
    applied.push({ variationId: m.variationId, inventoryId: inventory.id, delta: m.delta, ledgerType: ledger.type, skipped: false, units: Math.abs(ledgerQty) });
  }
  return applied;
}

/** One order line at creation time. `inventoryId` is null for lines that carry no inventory (no variation / no row). */
export interface CreateDeductionLine {
  variationId: string | null;
  inventoryId: string | null;
  quantity: number;
  productName: string;
}

export interface CreateDeductionContext {
  orderId: string;
  /** Ledger reason, e.g. "Order BK-1". */
  reason: string;
  createdById?: string | null;
}

/**
 * 11EC-B — deducts the stock of a NEWLY CREATED order inside the caller's order transaction.
 *
 *  - Each inventory row is taken in ascending variation-id order (same lock order as every other stock path).
 *  - The deduction is one guarded UPDATE (`quantity >= requested`), so two concurrent checkouts for the last units
 *    cannot both succeed and stock never goes below zero; the loser gets InsufficientStockError.
 *  - Each line is its own guarded UPDATE + ledger row (unchanged 11EB behaviour); duplicate lines of one variation
 *    therefore still cannot exceed stock, because every UPDATE sees the quantity left by the previous one.
 *  - Lines without a variation or without an inventory row carry no stock and are skipped.
 *  - Any throw leaves the transaction to roll back every inventory change and ledger row made so far.
 *  - Replays: this runs only for a newly inserted order (the order's unique idempotency key aborts a repeat checkout
 *    before this point), so a retry cannot deduct twice. Third-party orders never reach this function (they are
 *    created by OrderCrudService / the importer, which are stock-neutral — see isStockNeutralOrder).
 */
export async function deductStockForNewOrder(
  tx: StockTx,
  lines: CreateDeductionLine[],
  ctx: CreateDeductionContext,
): Promise<void> {
  const ordered = lines
    .filter((l): l is CreateDeductionLine & { inventoryId: string; variationId: string } => !!l.inventoryId && !!l.variationId)
    .map((l, n) => ({ ...l, n }))
    .sort((a, b) => (a.variationId < b.variationId ? -1 : a.variationId > b.variationId ? 1 : a.n - b.n));
  for (const d of ordered) {
    if (!Number.isInteger(d.quantity) || d.quantity <= 0) {
      throw new Error(`invalid stock quantity ${String(d.quantity)} for "${d.productName}"`);
    }
    const deducted = await tx.inventory.updateMany({
      where: { id: d.inventoryId, quantity: { gte: d.quantity } },
      data: { quantity: { decrement: d.quantity } },
    });
    if (deducted.count === 0) {
      const current = await tx.inventory.findUnique({ where: { id: d.inventoryId }, select: { quantity: true } });
      throw new InsufficientStockError(d.productName, current?.quantity ?? 0);
    }
    await tx.stockLedger.create({
      data: {
        inventoryId: d.inventoryId,
        type: 'OUT' as const,
        quantity: -d.quantity,
        reason: ctx.reason,
        refOrderId: ctx.orderId,
        createdById: ctx.createdById ?? null,
      },
    });
  }
}

export interface StatusRestoreContext {
  orderId: string;
  /** buildStatusOperationKey(orderId, revision): one key per status transition. */
  operationKey: string;
  reason: string;
}

/**
 * 11EC-D — restores the stock of an order entering a RELEASED status (cancel / return / failed delivery), inside the
 * caller's transaction (after its status compare-and-swap). `units` is the order's units per variation, already
 * netted and in lock order (sumUnitsByVariation + compareVariationIds).
 *
 *  - Restores min(order units, units this order still holds per the ledger): exactly what was deducted, never more.
 *    A cancellation of an order with no ledger history (legacy), or a repeat that arrives after the units were
 *    already returned, restores 0 and writes nothing (11EC-F: there is no "assume it held the stock" fallback).
 *  - The ledger row carries dedupeKey(operationKey, inventory row): a replay of the same transition is skipped and
 *    the UNIQUE index aborts the transaction if two writers race past the lookup.
 *  - Touches only inventory and stock-ledger rows: payment and invoice records are never read or written here.
 */
export async function restoreStockForStatusChange(
  tx: StockTx,
  units: [string, { quantity: number }][],
  ctx: StatusRestoreContext,
): Promise<AppliedStockMove[]> {
  const applied: AppliedStockMove[] = [];
  for (const [variationId, u] of units) {
    if (!Number.isInteger(u.quantity) || u.quantity <= 0) continue;
    const inventory = await tx.inventory.findUnique({ where: { productVariationId: variationId } });
    if (!inventory) continue;
    const dedupeKey = buildStockMoveDedupeKey(ctx.operationKey, inventory.id);
    const skip = (skipReason: AppliedStockMove['skipReason']) =>
      applied.push({ variationId, inventoryId: inventory.id, delta: -u.quantity, ledgerType: 'RETURN', skipped: true, units: 0, skipReason });
    if (await tx.stockLedger.findUnique({ where: { dedupeKey } })) {
      skip('REPLAY');
      continue;
    }
    // 11EC-F: ledger-strict. No OUT/RETURN history for this order on this row => legacy order => restore NOTHING.
    const history = await ledgerHistoryForOrder(tx, ctx.orderId, inventory.id);
    const restore = Math.min(u.quantity, history.held);
    if (restore <= 0) {
      skip(history.hasHistory ? 'NOTHING_HELD' : 'NO_LEDGER_HISTORY');
      continue;
    }
    await tx.inventory.update({ where: { id: inventory.id }, data: { quantity: { increment: restore } } });
    await tx.stockLedger.create({
      data: { inventoryId: inventory.id, type: 'RETURN' as const, quantity: restore, reason: ctx.reason, refOrderId: ctx.orderId, dedupeKey },
    });
    applied.push({ variationId, inventoryId: inventory.id, delta: -restore, ledgerType: 'RETURN', skipped: false, units: restore });
  }
  return applied;
}

export interface ReopenDeductionContext {
  orderId: string;
  orderNumber: string;
  /** buildStatusOperationKey(orderId, revision): one key per status transition. */
  operationKey: string;
  reason: string;
  createdById?: string | null;
}

/**
 * 11EC-F — re-deducts the stock of an order REOPENED from a RELEASED status (CANCELLED / RETURNED / FAILED_DELIVERY),
 * inside the caller's transaction (after its status compare-and-swap). `units` is the order's units per variation,
 * already netted and in lock order.
 *
 * It is the exact mirror of restoreStockForStatusChange and never invents stock movements:
 *  - variation without an inventory row            -> carries no stock, skipped (never rejects the reopen);
 *  - inventory row but NO OUT/RETURN history for this order (legacy order) -> nothing was ever deducted or restored,
 *    so nothing is deducted now (documented policy, see docs/11EC-F-final-stock-safety.md §2);
 *  - otherwise it deducts  min(order units - units the ledger says are still held, units this order ever deducted),
 *    i.e. at most what the release gave back, and never more than the order needs.
 *
 * ALL-OR-NOTHING: pass 1 checks every row; if any is short, InsufficientStockError is thrown BEFORE any write (and the
 * caller's transaction rolls back anyway). Pass 2 applies guarded decrements (`quantity >= needed` inside the UPDATE), so
 * a concurrent consumer between the check and the write still cannot push stock negative: the whole reopen fails.
 * Each ledger row is an OUT (stored negative) carrying dedupeKey(operationKey, inventory row); a replay is skipped.
 */
export async function deductStockForReopen(
  tx: StockTx,
  units: [string, { quantity: number; name?: string }][],
  ctx: ReopenDeductionContext,
): Promise<AppliedStockMove[]> {
  type Plan = { variationId: string; inventoryId: string; name: string; need: number; available: number; dedupeKey: string };
  const applied: AppliedStockMove[] = [];
  const plan: Plan[] = [];

  for (const [variationId, u] of units) {
    if (!Number.isInteger(u.quantity) || u.quantity <= 0) continue;
    const inventory = await tx.inventory.findUnique({ where: { productVariationId: variationId } });
    if (!inventory) continue; // no inventory row => no stock to move (same rule as create / edit / cancel)
    const dedupeKey = buildStockMoveDedupeKey(ctx.operationKey, inventory.id);
    const skip = (skipReason: AppliedStockMove['skipReason']) =>
      applied.push({ variationId, inventoryId: inventory.id, delta: u.quantity, ledgerType: 'OUT', skipped: true, units: 0, skipReason });
    if (await tx.stockLedger.findUnique({ where: { dedupeKey } })) {
      skip('REPLAY');
      continue;
    }
    const history = await ledgerHistoryForOrder(tx, ctx.orderId, inventory.id);
    if (!history.hasHistory || history.deducted === 0) {
      skip('NO_LEDGER_HISTORY');
      continue;
    }
    const need = Math.min(u.quantity - history.held, history.deducted);
    if (need <= 0) {
      skip('NOTHING_HELD');
      continue;
    }
    plan.push({ variationId, inventoryId: inventory.id, name: u.name ?? variationId, need, available: inventory.quantity ?? 0, dedupeKey });
  }

  // Pass 1 — verify everything first (nothing written yet).
  for (const p of plan) {
    if (p.available < p.need) throw new InsufficientStockError(p.name, p.available, p.need);
  }
  // Pass 2 — guarded decrements + ledger rows.
  for (const p of plan) {
    const done = await tx.inventory.updateMany({
      where: { id: p.inventoryId, quantity: { gte: p.need } },
      data: { quantity: { decrement: p.need } },
    });
    if (done.count === 0) {
      const cur = await tx.inventory.findUnique({ where: { id: p.inventoryId }, select: { quantity: true } });
      throw new InsufficientStockError(p.name, cur?.quantity ?? 0, p.need);
    }
    await tx.stockLedger.create({
      data: {
        inventoryId: p.inventoryId,
        type: 'OUT' as const,
        quantity: -p.need,
        reason: ctx.reason,
        refOrderId: ctx.orderId,
        createdById: ctx.createdById ?? null,
        dedupeKey: p.dedupeKey,
      },
    });
    applied.push({ variationId: p.variationId, inventoryId: p.inventoryId, delta: p.need, ledgerType: 'OUT', skipped: false, units: p.need });
  }
  return applied;
}
