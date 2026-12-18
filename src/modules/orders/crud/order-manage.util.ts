// PHASE 11EK - pure helpers of the unified order create / edit (OrderManageService). No Nest / Prisma imports.
//
// The edit form always re-submits EVERY field it shows. What the server must act on is what really CHANGED: a pure address
// correction must not demand the pricing permission or the "PENDING only" item rules just because the form also carried the
// unchanged item list. These helpers decide that, in exact integer cents, in one place that the unit test covers.

import { importCents } from '../import/order-import-financial.util';
import { importSkuKey } from '../import/order-import-sku.util';

export interface CurrentItem {
  productId?: string | null;
  productVariationId?: string | null;
  skuSnapshot?: string | null;
  quantity: number;
  unitPrice: unknown;
}

export interface IncomingLine {
  productId?: string | null;
  productVariationId?: string | null;
  sku?: string | null;
  quantity: number;
  /** undefined = "keep the price the line was sold at" (website orders) */
  unitPrice?: number | null;
}

const cents = (v: unknown): number | null => importCents(Number(v));

/**
 * true when the incoming list is not the same order lines as the current ones. Lines are matched by variation id, or - for a
 * line the form identified by SKU only - by the SKU the line was recorded with. Quantity must match; a price only counts
 * when it was sent (an omitted price means "keep").
 */
export function itemsChanged(current: CurrentItem[], incoming: IncomingLine[]): boolean {
  if (current.length !== incoming.length) return true;
  const used = new Set<number>();
  for (const line of incoming) {
    const at = current.findIndex((c, i) => {
      if (used.has(i)) return false;
      if (line.productVariationId) return c.productVariationId === line.productVariationId;
      if (line.sku) return importSkuKey(c.skuSnapshot) === importSkuKey(line.sku);
      return false;
    });
    if (at < 0) return true;
    used.add(at);
    const c = current[at];
    if (c.quantity !== line.quantity) return true;
    if (line.unitPrice !== undefined && line.unitPrice !== null) {
      const a = cents(c.unitPrice);
      const b = cents(line.unitPrice);
      if (a === null || b === null || a !== b) return true;
    }
  }
  return false;
}

export interface MoneyCurrent {
  discountAmount: unknown;
  deliveryCharge: unknown;
  platformFee: unknown;
}
export interface MoneyIncoming {
  discountAmount?: number | null;
  deliveryCharge?: number | null;
  platformFee?: number | null;
}

/** Only the money fields whose value really differs from the order (absent / equal values are not changes). */
export function changedMoneyFields(current: MoneyCurrent, incoming: MoneyIncoming): Partial<Record<'discountAmount' | 'deliveryCharge' | 'platformFee', number>> {
  const out: Partial<Record<'discountAmount' | 'deliveryCharge' | 'platformFee', number>> = {};
  for (const k of ['discountAmount', 'deliveryCharge', 'platformFee'] as const) {
    const v = incoming[k];
    if (v === undefined || v === null) continue;
    const a = cents(current[k] ?? 0);
    const b = cents(v);
    if (a === null || b === null || a !== b) out[k] = v;
  }
  return out;
}

/** The detail (non-money) fields of a request that differ from the order, trimmed the way they are stored. */
export function changedDetailFields(
  current: Record<string, unknown>,
  incoming: Record<string, unknown>,
  keys: readonly string[],
): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  for (const k of keys) {
    if (incoming[k] === undefined) continue;
    const next = incoming[k] === null ? null : String(incoming[k]).trim();
    const normalizedNext = next === '' ? null : next;
    const cur = current[k] === undefined || current[k] === null ? null : String(current[k]).trim();
    if ((cur === '' ? null : cur) !== normalizedNext) out[k] = normalizedNext;
  }
  return out;
}

/** Fields of the unified edit that a request must never carry: status and payment status have their own actions. */
export const EDIT_FORBIDDEN_FIELDS = ['status', 'paymentStatus', 'orderNumber', 'id', 'subtotal', 'total', 'createdById', 'customerId', 'importSource', 'externalOrderId', 'creationChannel', 'storeId'] as const;

/** Which forbidden field names are present (the DTO whitelist already rejects them; this is the readable service-level answer). */
export function forbiddenEditFields(body: Record<string, unknown> | null | undefined): string[] {
  if (!body) return [];
  return EDIT_FORBIDDEN_FIELDS.filter((k) => k !== 'total' && body[k] !== undefined);
}

/** Human summary of what an edit touched, for the response / audit trail (field names only - never customer values). */
export function summarizeEdit(parts: {
  details: string[];
  items: boolean;
  money: string[];
  platform: 'NONE' | 'RETARGET' | 'CONVERT_TO_WEBSITE';
}): string[] {
  return [
    ...parts.details,
    ...(parts.items ? ['items'] : []),
    ...parts.money,
    ...(parts.platform === 'NONE' ? [] : [parts.platform === 'CONVERT_TO_WEBSITE' ? 'platform:convertedToWebsite' : 'platform']),
  ].sort();
}

/** A website order's unit price may only be overridden when it differs from what the line was sold at. */
export function priceOverrideFor(current: CurrentItem[], line: IncomingLine): number | undefined {
  if (line.unitPrice === undefined || line.unitPrice === null) return undefined;
  const c = current.find((x) => (line.productVariationId ? x.productVariationId === line.productVariationId : importSkuKey(x.skuSnapshot) === importSkuKey(line.sku)));
  if (!c) return line.unitPrice; // a new line: the typed price is an override of the catalogue price
  return cents(c.unitPrice) === cents(line.unitPrice) ? undefined : line.unitPrice;
}
