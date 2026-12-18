/**
 * PHASE 08A — resolves historical lines / customers against LIVE Bikubuy data (read-only lookups).
 *
 * Structural `db` (a PrismaService or a transaction client). PURE of Nest / Prisma imports. Matching reuses the Phase 09
 * SKU rules (trim + case-insensitive, an ambiguous match is never guessed) from orders/import/order-import-sku.util.
 */
import { buildSkuIndex, distinctImportSkus, importSkuKey, importSkuWhere } from '../import/order-import-sku.util';
import type { SkuIndex } from '../import/order-import-sku.util';
import type { HistoricalLine } from './historical-import.mapper';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

export type LineMatch =
  | { kind: 'VARIATION'; productId: string; variationId: string }
  | { kind: 'PRODUCT'; productId: string; variationId: null }
  | { kind: 'AMBIGUOUS' }
  | { kind: 'UNMATCHED' };

export interface SkuLookup {
  variations: SkuIndex<{ id: string; sku: string | null; productId: string }>;
  products: SkuIndex<{ id: string; sku: string | null }>;
}

const CHUNK = 400;

/** One lookup for many SKUs (chunked): used once per preview page and once per imported row. */
export async function loadSkuLookup(db: Db, skuInputs: string[]): Promise<SkuLookup> {
  const skus = distinctImportSkus(skuInputs);
  const variationRows: { id: string; sku: string | null; productId: string }[] = [];
  const productRows: { id: string; sku: string | null }[] = [];
  for (let i = 0; i < skus.length; i += CHUNK) {
    const part = skus.slice(i, i + CHUNK);
    variationRows.push(...(await db.productVariation.findMany({ where: importSkuWhere(part), select: { id: true, sku: true, productId: true } })));
    productRows.push(...(await db.product.findMany({ where: importSkuWhere(part), select: { id: true, sku: true } })));
  }
  return { variations: buildSkuIndex(variationRows, skus), products: buildSkuIndex(productRows, skus) };
}

/** Best match for one line. Variation SKU wins over product SKU; candidates are tried in order; ambiguity is never guessed. */
export function matchLine(line: Pick<HistoricalLine, 'skuCandidates'>, lookup: SkuLookup): LineMatch {
  let ambiguous = false;
  for (const cand of line.skuCandidates) {
    const k = importSkuKey(cand);
    if (!k) continue;
    if (lookup.variations.ambiguous.has(k)) { ambiguous = true; continue; }
    const v = lookup.variations.byKey.get(k);
    if (v) return { kind: 'VARIATION', productId: v.productId, variationId: v.id };
    if (lookup.products.ambiguous.has(k)) { ambiguous = true; continue; }
    const p = lookup.products.byKey.get(k);
    if (p) return { kind: 'PRODUCT', productId: p.id, variationId: null };
  }
  return ambiguous ? { kind: 'AMBIGUOUS' } : { kind: 'UNMATCHED' };
}

export function allLineSkus(orders: { lines: Pick<HistoricalLine, 'skuCandidates'>[] }[]): string[] {
  return orders.flatMap((o) => o.lines.flatMap((l) => l.skuCandidates));
}

export const LINE_MATCH_WARNING: Record<'AMBIGUOUS' | 'UNMATCHED', { code: string; message: string }> = {
  UNMATCHED: { code: 'PRODUCT_NOT_FOUND', message: 'An item does not match any current catalog product; the order keeps the legacy name, SKU and price and the item is not linked to a product' },
  AMBIGUOUS: { code: 'PRODUCT_AMBIGUOUS', message: 'An item SKU matches more than one catalog product or variation; nothing was guessed and the item is not linked to a product' },
};

/**
 * The single active customer account whose e-mail equals `email` (letter case ignored), or null when there is none or
 * more than one. Customers only; staff / admin accounts are never linked. NEVER creates or edits an account.
 */
export async function findCustomerLink(db: Db, email: string | null): Promise<string | null> {
  if (!email) return null;
  const rows: { id: string }[] = await db.user.findMany({
    where: { email: { equals: email, mode: 'insensitive' }, role: 'CUSTOMER', isActive: true },
    select: { id: true },
    take: 2,
  });
  return rows.length === 1 ? rows[0].id : null;
}
