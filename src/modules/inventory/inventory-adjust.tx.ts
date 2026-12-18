/**
 * PHASE 11EC-A — atomic manual stock adjustment (IN / OUT / RETURN / ADJUSTMENT) for ONE inventory row, run inside the
 * caller's interactive transaction. No Nest / Prisma imports, so it is testable with an in-memory double (the Prisma
 * transaction client satisfies AdjustTx structurally).
 *
 * WHY. InventoryService.adjustStock used to read the quantity, compute the new absolute value in the application and
 * write it back (two statements, no lock, and the ledger row computed from the stale read). An order deducting or
 * restoring the same row between the read and the write was silently overwritten: stock reappeared or vanished, the
 * "cannot remove more than on hand" check could be passed twice by two concurrent requests, and an ADJUSTMENT recorded a
 * ledger delta that did not match what actually changed.
 *
 * NOW, in one transaction:
 *   1. the inventory row is locked (SELECT ... FOR UPDATE), which serialises this adjustment with every other writer of
 *      the row (checkout, item edits, cancellations and reopenings all UPDATE the same row and queue behind the lock);
 *   2. IN / RETURN are a relative `increment`, OUT is a relative `decrement` guarded in SQL by `quantity >= requested`
 *      (never negative, even if a writer that does not take the lock ever races), ADJUSTMENT sets the absolute figure and
 *      its ledger delta is computed from the value read UNDER the lock;
 *   3. the ledger row is written in the same transaction, so quantity and ledger can never disagree.
 * Ledger conventions are unchanged: OUT is stored negative, ADJUSTMENT stores the delta, IN / RETURN positive.
 */

import { randomUUID } from 'crypto';

export type ManualStockMovementType = 'IN' | 'OUT' | 'ADJUSTMENT' | 'RETURN';

export interface AdjustTx {
  $queryRaw: (...args: any[]) => Promise<any>;
  inventory: {
    findUnique: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<{ count: number }>;
    update: (args: any) => Promise<any>;
  };
  stockLedger: { create: (args: any) => Promise<any> };
}

export interface ManualAdjustmentInput {
  /**
   * 11EC-F: ADJUSTMENT only. When the absolute quantity equals the value read UNDER the row lock, write nothing (no
   * inventory update, no zero-delta ledger row). Default false = unchanged 11EC-A behaviour (the manual endpoint still
   * records every ADJUSTMENT it is asked for).
   */
  skipLedgerIfUnchanged?: boolean;
  type: ManualStockMovementType;
  /** IN / OUT / RETURN: units moved (>= 0). ADJUSTMENT: the new absolute quantity on hand. */
  quantity: number;
  reason?: string | null;
  refOrderId?: string | null;
  createdById?: string | null;
  /**
   * MINI PHASE 10 (additive, optional): replay guard written to stockLedger.dedupeKey (UNIQUE) so one logical operation
   * can never write its movement twice. Absent = the ledger row is written exactly as before (key not even present).
   */
  dedupeKey?: string | null;
}

export class InventoryRowNotFoundError extends Error {
  constructor() {
    super('Inventory record not found');
    this.name = 'InventoryRowNotFoundError';
  }
}

export class InsufficientOnHandError extends Error {
  constructor() {
    super('Cannot remove more stock than is currently on hand');
    this.name = 'InsufficientOnHandError';
  }
}

export class UnsupportedMovementTypeError extends Error {
  constructor() {
    super('Unsupported stock movement type');
    this.name = 'UnsupportedMovementTypeError';
  }
}

/** Applies the adjustment and returns the inventory row as it is after the change. Throws; the caller's transaction rolls back. */
export async function applyManualStockAdjustment(tx: AdjustTx, inventoryId: string, input: ManualAdjustmentInput) {
  const { type, quantity } = input;
  if (!Number.isInteger(quantity) || quantity < 0) throw new Error('quantity must be a non-negative integer');
  if (type !== 'IN' && type !== 'OUT' && type !== 'RETURN' && type !== 'ADJUSTMENT') throw new UnsupportedMovementTypeError();

  // 1. Lock the row. Every other stock writer UPDATEs this row, so it waits here until we commit or roll back.
  const locked = await tx.$queryRaw`SELECT "id" FROM "inventory" WHERE "id" = ${inventoryId} FOR UPDATE`;
  if (!Array.isArray(locked) || locked.length === 0) throw new InventoryRowNotFoundError();

  let ledgerQuantity: number;
  let updated: any;
  if (type === 'IN' || type === 'RETURN') {
    updated = await tx.inventory.update({ where: { id: inventoryId }, data: { quantity: { increment: quantity } } });
    ledgerQuantity = quantity;
  } else if (type === 'OUT') {
    const done = await tx.inventory.updateMany({
      where: { id: inventoryId, quantity: { gte: quantity } },
      data: { quantity: { decrement: quantity } },
    });
    if (done.count === 0) throw new InsufficientOnHandError();
    updated = await tx.inventory.findUnique({ where: { id: inventoryId } });
    ledgerQuantity = -quantity;
  } else {
    const current = await tx.inventory.findUnique({ where: { id: inventoryId } });
    if (!current) throw new InventoryRowNotFoundError();
    ledgerQuantity = quantity - current.quantity;
    if (input.skipLedgerIfUnchanged && ledgerQuantity === 0) return current;
    updated = await tx.inventory.update({ where: { id: inventoryId }, data: { quantity } });
  }

  await tx.stockLedger.create({
    data: {
      inventoryId,
      type,
      quantity: ledgerQuantity,
      reason: input.reason,
      refOrderId: input.refOrderId,
      createdById: input.createdById,
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
    },
  });
  return updated;
}

/**
 * PHASE 11EC-F — creates the inventory row of ONE variation if (and only if) it does not exist yet, atomically.
 *
 * `INSERT ... ON CONFLICT ("productVariationId") DO NOTHING` rides the UNIQUE index on inventory.productVariationId, so two
 * concurrent callers (two product edits, or an edit racing a manual "create inventory") can never create two rows and the
 * loser never fails with a unique-violation: it simply gets `created: false` and the id of the row the winner made.
 * No schema change: the index and the column defaults (quantity 0, lowStockThreshold 5, updatedAt now) already exist.
 *
 * When this call creates the row it writes an ADJUSTMENT ledger row for the opening quantity (when > 0), so the ledger
 * explains every unit in the row. The caller's transaction rolls row + ledger back together on any failure.
 * When the row already exists nothing is written here; the caller then adjusts it through applyManualStockAdjustment.
 */
export interface EnsureInventoryTx {
  $queryRaw: (...args: any[]) => Promise<any>;
  stockLedger: { create: (args: any) => Promise<any> };
}

export async function ensureInventoryRow(
  tx: EnsureInventoryTx,
  productVariationId: string,
  openingQuantity: number,
  opts: { reason?: string; createdById?: string | null; newId?: string } = {},
): Promise<{ id: string; created: boolean }> {
  if (!Number.isInteger(openingQuantity) || openingQuantity < 0) throw new Error('quantity must be a non-negative integer');
  const newId = opts.newId ?? randomUUID();
  const inserted = await tx.$queryRaw`INSERT INTO "inventory" ("id", "productVariationId", "quantity") VALUES (${newId}, ${productVariationId}, ${openingQuantity}) ON CONFLICT ("productVariationId") DO NOTHING RETURNING "id"`;
  if (Array.isArray(inserted) && inserted.length > 0) {
    if (openingQuantity > 0) {
      await tx.stockLedger.create({
        data: {
          inventoryId: inserted[0].id,
          type: 'ADJUSTMENT',
          quantity: openingQuantity,
          reason: opts.reason ?? 'Opening stock',
          createdById: opts.createdById ?? null,
        },
      });
    }
    return { id: inserted[0].id, created: true };
  }
  const existing = await tx.$queryRaw`SELECT "id" FROM "inventory" WHERE "productVariationId" = ${productVariationId}`;
  if (!Array.isArray(existing) || existing.length === 0) throw new InventoryRowNotFoundError();
  return { id: existing[0].id, created: false };
}

/**
 * PHASE 11EC-F — the stock figure of the PRODUCT EDIT FORM for one existing variation, applied safely.
 *
 *  - `requested` undefined / null  -> the form did not send stock: an existing row is left exactly as it is (never zeroed).
 *    A missing row is created with 0 (unchanged historical behaviour).
 *  - row missing                   -> created atomically with the requested opening quantity (+ opening ADJUSTMENT ledger).
 *  - row exists                    -> locked (FOR UPDATE) and set to the requested figure; the ADJUSTMENT ledger delta is
 *                                     computed from the quantity read UNDER the lock, and nothing is written when the
 *                                     locked quantity already equals the requested one.
 * The form's figure is an explicit absolute instruction from the operator, so it wins over a sale that committed before the
 * lock was taken (last explicit instruction wins) — but it can never overwrite a change that commits AFTER it, never leaves
 * quantity and ledger disagreeing, and never creates a second inventory row.
 */
export async function applyProductFormStock(
  tx: AdjustTx & EnsureInventoryTx,
  productVariationId: string,
  requested: number | null | undefined,
  opts: { createdById?: string | null } = {},
): Promise<{ inventoryId: string; created: boolean; changed: boolean }> {
  const provided = requested !== undefined && requested !== null;
  const qty = provided ? Number(requested) : 0;
  if (provided && (!Number.isInteger(qty) || qty < 0)) throw new Error('stock must be a non-negative whole number');
  const row = await ensureInventoryRow(tx, productVariationId, qty, { reason: 'Product update: opening stock', createdById: opts.createdById });
  if (row.created || !provided) return { inventoryId: row.id, created: row.created, changed: row.created && qty > 0 };
  const before = await tx.inventory.findUnique({ where: { id: row.id } }); // plain read, only to report `changed`; the write below re-reads under the lock
  await applyManualStockAdjustment(tx, row.id, {
    type: 'ADJUSTMENT',
    quantity: qty,
    reason: 'Product update: stock adjustment',
    createdById: opts.createdById,
    skipLedgerIfUnchanged: true,
  });
  return { inventoryId: row.id, created: false, changed: before?.quantity !== qty };
}
