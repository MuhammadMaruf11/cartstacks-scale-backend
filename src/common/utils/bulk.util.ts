// ============================================================================
// Bulk-operation primitives (P7). Dependency-free so the rules are unit-testable.
//
// CONSISTENCY STRATEGY (deliberately NOT one generic transaction):
//  * Products (flags / category): independent, idempotent field updates ->
//    PARTIAL SUCCESS. Each record is validated on its own; valid records are
//    written together in one set-based statement; invalid ones are reported.
//  * Orders (status): every order carries financial/inventory side effects
//    (stock, invoice, audit) that already live in OrdersService.updateStatus,
//    with its own transaction + compare-and-swap. Bulk therefore calls that
//    SAME method once per order (sequentially) -> PER-ORDER atomicity with
//    PARTIAL SUCCESS. One giant transaction across orders is avoided on purpose:
//    it would hold locks on many orders at once and let one bad order roll back
//    the shipments of 49 good ones.
// ============================================================================

export const BULK_MAX_PRODUCTS = 100;
export const BULK_MAX_ORDERS = 50;

export type BulkOutcome = 'updated' | 'unchanged' | 'skipped' | 'failed';

export interface BulkItemResult {
  id: string;
  /** Human label that is safe to show (product name / order number). Never PII. */
  label?: string;
  outcome: BulkOutcome;
  /** Safe, human-readable reason for skipped / failed. */
  reason?: string;
  from?: string;
  to?: string;
}

export interface BulkResult {
  dryRun: boolean;
  requested: number;
  /** Unique ids actually evaluated. */
  processed: number;
  duplicatesIgnored: number;
  summary: Record<BulkOutcome, number>;
  results: BulkItemResult[];
}

/** Trims, drops empties, removes duplicates (keeping first-seen order). */
export function dedupeIds(ids: readonly string[]): { unique: string[]; duplicates: number } {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return { unique, duplicates: ids.length - unique.length };
}

export function buildBulkResult(args: {
  dryRun: boolean;
  requested: number;
  unique: number;
  results: BulkItemResult[];
}): BulkResult {
  const summary: Record<BulkOutcome, number> = { updated: 0, unchanged: 0, skipped: 0, failed: 0 };
  for (const r of args.results) summary[r.outcome]++;
  return {
    dryRun: args.dryRun,
    requested: args.requested,
    processed: args.unique,
    duplicatesIgnored: args.requested - args.unique,
    summary,
    results: args.results,
  };
}

// ---------------------------------------------------------------------------
// Orders: the ONLY bulk status policy is "advance one step along the normal
// fulfilment path". Cancel / complete(deliver) / return / refund / failed-
// delivery / reopen / payment-status are intentionally NOT bulkable: they move
// stock and/or money and need a human looking at that one order.
// ---------------------------------------------------------------------------
export const BULK_ORDER_FORWARD: Readonly<Record<string, string>> = {
  PENDING: 'CONFIRMED',
  CONFIRMED: 'PROCESSING',
  PROCESSING: 'READY_TO_SHIP',
  READY_TO_SHIP: 'SHIPPED',
};
export const BULK_ORDER_TARGETS: readonly string[] = Object.values(BULK_ORDER_FORWARD);

export type BulkOrderVerdict =
  | { kind: 'eligible' }
  | { kind: 'unchanged' }
  | { kind: 'skipped'; reason: string };

/** Pure classification of one order against the bulk policy. */
export function classifyOrderForBulk(current: string, target: string): BulkOrderVerdict {
  if (!BULK_ORDER_TARGETS.includes(target)) {
    return { kind: 'skipped', reason: `Bulk action does not support moving orders to ${target}` };
  }
  if (current === target) return { kind: 'unchanged' };
  const next = BULK_ORDER_FORWARD[current];
  if (next === target) return { kind: 'eligible' };
  return {
    kind: 'skipped',
    reason: next
      ? `Order is ${current}; bulk actions only advance one step (${current} → ${next}), not to ${target}`
      : `Order is ${current}; it cannot be advanced in bulk`,
  };
}
