/**
 * MINI PHASE 10 - atomic helpers behind the Product List inline Price / Stock edit. No Nest / Prisma imports (the Prisma
 * transaction client satisfies the structural types), so they are testable with an in-memory double.
 *
 * STOCK. There is NO new inventory system and no direct write of Inventory.quantity. The edit is an absolute "set to N" typed by
 * the admin, applied EXACTLY like the Product Edit form's stock figure (applyProductFormStock): lock the inventory row
 * (SELECT ... FOR UPDATE) and run applyManualStockAdjustment(ADJUSTMENT) so quantity and the StockLedger row (type ADJUSTMENT,
 * signed delta, reason, createdById) are written in the SAME transaction, computed from the value read UNDER the lock. On top:
 *   - stale guard: the client sends the quantity it displayed (expectedQuantity). If the locked row differs (an order, restock or
 *     another admin changed it meanwhile) NOTHING is written and the caller gets 409 + the current quantity;
 *   - replay guard: the client sends one requestId per save. It is stored in stockLedger.dedupeKey (UNIQUE), so a retry or a
 *     double click of the SAME save returns the current state and never writes a second movement;
 *   - a no-op (requested == current) writes nothing (no zero-delta ledger row).
 * PRICE. Locks the variation row, compares the displayed price (expectedPrice), rewrites price AND the derived salePrice
 * (deriveSalePrice) and writes an audit_logs row (actor, before, after) in the same transaction. Orders / invoices / payments /
 * accounting rows are never touched (they snapshot their own prices).
 */

import { applyManualStockAdjustment, ensureInventoryRow } from '../inventory/inventory-adjust.tx';
import { deriveSalePrice, stockDedupeKey } from './product-inline-edit.util';
import { redactAuditData } from '../rbac/audit-redact.util';

export class InlineVariationNotFoundError extends Error {
  constructor() {
    super('Variation not found for this product');
    this.name = 'InlineVariationNotFoundError';
  }
}

export class InlineStaleError extends Error {
  readonly field: 'price' | 'stock';
  readonly current: number;
  constructor(field: 'price' | 'stock', current: number) {
    super(
      field === 'price'
        ? 'This price was changed by someone else. The list now shows the latest value; review it and save again.'
        : 'This stock quantity changed since you opened it (an order, restock or another admin). The list now shows the latest value; review it and save again.',
    );
    this.field = field;
    this.current = current;
    this.name = 'InlineStaleError';
  }
}

export class InlineRuleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InlineRuleError';
  }
}

export class InlineRequestIdConflictError extends Error {
  constructor() {
    super('This request id was already used for a different stock row');
    this.name = 'InlineRequestIdConflictError';
  }
}

export interface InlineTx {
  $queryRaw: (...args: any[]) => Promise<any>;
  productVariation: {
    findFirst: (args: any) => Promise<any>;
    findUnique: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
  };
  inventory: {
    findUnique: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<{ count: number }>;
    update: (args: any) => Promise<any>;
  };
  stockLedger: { create: (args: any) => Promise<any>; findUnique: (args: any) => Promise<any> };
  auditLog: { create: (args: any) => Promise<any> };
}

export interface InlinePriceInput {
  productId: string;
  variationId: string;
  /** Already validated whole, non-negative price. */
  price: number;
  /** The price the admin saw. */
  expectedPrice: number;
  /** Optional explicit final price from the full price modal. */
  finalPrice?: number;
  expectedFinalPrice?: number;
  actorId: string | null;
}

export async function applyInlinePrice(tx: InlineTx, input: InlinePriceInput) {
  const locked = await tx.$queryRaw`SELECT "id" FROM "product_variations" WHERE "id" = ${input.variationId} AND "productId" = ${input.productId} FOR UPDATE`;
  if (!Array.isArray(locked) || locked.length === 0) throw new InlineVariationNotFoundError();

  const cur = await tx.productVariation.findUnique({
    where: { id: input.variationId },
    select: { id: true, price: true, salePrice: true, discountType: true, discountValue: true },
  });
  if (!cur) throw new InlineVariationNotFoundError();
  const curPrice = Number(cur.price);

  // Already at the requested value (a retry of a save that succeeded, or a no-op): nothing to write, never an error.
  const curFinalPrice = cur.salePrice === null || cur.salePrice === undefined ? curPrice : Number(cur.salePrice);
  if (curPrice === input.price && (input.finalPrice === undefined || curFinalPrice === input.finalPrice)) return { changed: false, before: curPrice, after: curPrice };

  if (curPrice !== input.expectedPrice || (input.expectedFinalPrice !== undefined && curFinalPrice !== input.expectedFinalPrice)) throw new InlineStaleError('price', curPrice);

  const sale = input.finalPrice === undefined
    ? deriveSalePrice(cur, input.price)
    : input.finalPrice > input.price
      ? { ok: false as const, reason: 'Final selling price cannot exceed regular price.' }
      : { ok: true as const, salePrice: input.finalPrice };
  if (!sale.ok) throw new InlineRuleError(sale.reason);

  const data = input.finalPrice === undefined
    ? { price: input.price, salePrice: sale.salePrice }
    : { price: input.price, salePrice: sale.salePrice, discountType: input.finalPrice < input.price ? 'FLAT' : 'NONE', discountValue: input.price - input.finalPrice };
  await tx.productVariation.update({ where: { id: input.variationId }, data });
  await tx.auditLog.create({
    data: redactAuditData({
      actorId: input.actorId,
      action: 'PRODUCT_VARIATION_PRICE_INLINE_UPDATE',
      module: 'products',
      entityId: input.variationId,
      before: { productId: input.productId, price: curPrice, salePrice: cur.salePrice === null ? null : Number(cur.salePrice), discountType: cur.discountType, discountValue: Number(cur.discountValue ?? 0) },
      after: { productId: input.productId, ...data },
    }),
  });
  return { changed: true, before: curPrice, after: input.price };
}

export interface InlineStockInput {
  productId: string;
  variationId: string;
  /** Already validated whole, non-negative quantity (the new quantity on hand). */
  quantity: number;
  /** The quantity the admin saw. */
  expectedQuantity: number;
  /** One id per save click; reused verbatim on a retry. */
  requestId: string;
  note?: string | null;
  actorId: string | null;
}

export async function applyInlineStock(tx: InlineTx, input: InlineStockInput) {
  const owned = await tx.productVariation.findFirst({ where: { id: input.variationId, productId: input.productId }, select: { id: true } });
  if (!owned) throw new InlineVariationNotFoundError();

  // Atomic get-or-create (INSERT ... ON CONFLICT DO NOTHING): a variation that never had a stock row gets ONE row at 0; the
  // change to the requested figure then goes through the ledgered adjustment below, so the ledger explains every unit.
  const row = await ensureInventoryRow(tx as any, input.variationId, 0, { reason: 'Inline stock edit: row created', createdById: input.actorId });

  const locked = await tx.$queryRaw`SELECT "id" FROM "inventory" WHERE "id" = ${row.id} FOR UPDATE`;
  if (!Array.isArray(locked) || locked.length === 0) throw new InlineVariationNotFoundError();

  const key = stockDedupeKey(input.requestId);
  const replay = await tx.stockLedger.findUnique({ where: { dedupeKey: key }, select: { inventoryId: true } });
  const cur = await tx.inventory.findUnique({ where: { id: row.id } });
  if (!cur) throw new InlineVariationNotFoundError();
  if (replay) {
    if (replay.inventoryId !== row.id) throw new InlineRequestIdConflictError();
    return { changed: false, replayed: true, before: cur.quantity as number, after: cur.quantity as number, inventoryId: row.id };
  }

  if (cur.quantity === input.quantity) return { changed: false, replayed: false, before: cur.quantity as number, after: cur.quantity as number, inventoryId: row.id };
  if (cur.quantity !== input.expectedQuantity) throw new InlineStaleError('stock', cur.quantity);

  const note = (input.note ?? '').trim();
  const reason = `Product list inline stock edit: ${cur.quantity} -> ${input.quantity}${note ? ` (${note})` : ''}`;
  await applyManualStockAdjustment(tx as any, row.id, {
    type: 'ADJUSTMENT',
    quantity: input.quantity,
    reason,
    createdById: input.actorId,
    dedupeKey: key,
  });
  return { changed: true, replayed: false, before: cur.quantity as number, after: input.quantity, inventoryId: row.id };
}
