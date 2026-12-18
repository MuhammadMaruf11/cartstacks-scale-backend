/**
 * Order-import SKU matching (Phase 09, aligned with the Phase 11A case-insensitive SKU policy).
 *
 *  - An imported line SKU is compared to ProductVariation.sku after trim + case-folding. "abc", "ABC" and " abc "
 *    are the same SKU.
 *  - Preview and the real import use THESE helpers, so both paths always agree.
 *  - If legacy data holds several variations whose SKUs fold to the same value (the database UNIQUE index is
 *    case-sensitive), the line is AMBIGUOUS: nothing is picked, the row is rejected.
 *  - Matching never changes anything that is stored: the stored variation SKU is untouched and the order item's
 *    skuSnapshot keeps the value exactly as it came from the file.
 *
 * Pure functions only (no database), so they are unit-testable without Prisma.
 */

/** trim + case-fold. Blank / null / undefined -> ''. */
export function importSkuKey(raw: unknown): string {
  return raw === undefined || raw === null ? '' : String(raw).trim().toLowerCase();
}

/** One entry per distinct key, keeping the first original spelling. Blank SKUs are dropped. */
export function distinctImportSkus(skus: unknown[]): string[] {
  const byKey = new Map<string, string>();
  for (const s of skus) {
    const k = importSkuKey(s);
    if (k && !byKey.has(k)) byKey.set(k, String(s).trim());
  }
  return [...byKey.values()];
}

/** Prisma `where` for a case-insensitive lookup of the given (already distinct) SKUs. */
export function importSkuWhere(skus: string[]) {
  return { OR: skus.map((s) => ({ sku: { equals: s, mode: 'insensitive' as const } })) };
}

export interface SkuCandidate {
  id: string;
  sku: string | null;
}

export interface SkuIndex<T extends SkuCandidate> {
  /** key -> the single matching variation. Ambiguous keys are NOT in here. */
  byKey: Map<string, T>;
  /** keys that matched two or more different variations. */
  ambiguous: Set<string>;
}

/**
 * Builds the lookup from the rows the database returned. Candidates whose SKU does not fold to one of the requested
 * keys are ignored (the database filter is only a pre-selection), and the same variation seen twice counts once.
 */
export function buildSkuIndex<T extends SkuCandidate>(candidates: T[], requestedSkus: string[]): SkuIndex<T> {
  const wanted = new Set(requestedSkus.map(importSkuKey).filter(Boolean));
  const groups = new Map<string, Map<string, T>>();
  for (const c of candidates) {
    const k = importSkuKey(c.sku);
    if (!k || !wanted.has(k)) continue;
    let g = groups.get(k);
    if (!g) groups.set(k, (g = new Map()));
    g.set(c.id, c);
  }
  const byKey = new Map<string, T>();
  const ambiguous = new Set<string>();
  for (const [k, g] of groups) {
    if (g.size === 1) byKey.set(k, [...g.values()][0]);
    else ambiguous.add(k);
  }
  return { byKey, ambiguous };
}

export type LineSkuProblem = { kind: 'blank' } | { kind: 'missing'; sku: string } | { kind: 'ambiguous'; sku: string };

/** Classifies one line SKU against the index; null = resolved. */
export function lineSkuProblem(sku: unknown, index: SkuIndex<SkuCandidate>): LineSkuProblem | null {
  const k = importSkuKey(sku);
  if (!k) return { kind: 'blank' };
  if (index.ambiguous.has(k)) return { kind: 'ambiguous', sku: String(sku).trim() };
  if (!index.byKey.has(k)) return { kind: 'missing', sku: String(sku).trim() };
  return null;
}

/** Safe, PII-free message (no ids, no product names). */
export function skuProblemMessage(p: LineSkuProblem): string {
  switch (p.kind) {
    case 'blank':
      return 'Order line has no SKU';
    case 'ambiguous':
      return `SKU "${p.sku.slice(0, 60)}" matches more than one catalog variation (letter case ignored). Fix the duplicate variation SKUs, then upload again`;
    default:
      return `SKU "${p.sku.slice(0, 60)}" does not match any catalog product variation`;
  }
}
