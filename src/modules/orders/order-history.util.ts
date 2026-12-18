/**
 * PHASE 11CB — pure helpers that shape order-history (OrderEvent) payloads. No Nest/Prisma imports.
 * History rules: who (actorType/actorId), when (createdAt), what (type + from/to + metadata). Metadata carries ids,
 * quantities, money figures and field NAMES — never customer name / phone / e-mail / address values (same PII rule as
 * the existing AuditLog entries).
 */

export interface HistoryLine {
  productId?: string | null;
  productVariationId?: string | null;
  quantity: number;
  /** Optional display name, kept only when present on the source row. */
  name?: string | null;
}

export interface LineChange {
  variationId: string;
  from: number;
  to: number;
  kind: 'ADDED' | 'REMOVED' | 'QUANTITY_CHANGED';
  name?: string | null;
}

/** Per-variation differences between two item lists (duplicate lines summed). Unchanged lines are omitted. */
export function diffOrderLines(before: HistoryLine[], after: HistoryLine[]): LineChange[] {
  const key = (l: HistoryLine) => l.productVariationId ?? `p:${l.productId ?? ''}`;
  const sum = (lines: HistoryLine[]) => {
    const m = new Map<string, { qty: number; name?: string | null }>();
    for (const l of lines) {
      const k = key(l);
      const cur = m.get(k);
      m.set(k, { qty: (cur?.qty ?? 0) + l.quantity, name: cur?.name ?? l.name ?? null });
    }
    return m;
  };
  const b = sum(before);
  const a = sum(after);
  const out: LineChange[] = [];
  for (const k of new Set<string>([...b.keys(), ...a.keys()])) {
    const from = b.get(k)?.qty ?? 0;
    const to = a.get(k)?.qty ?? 0;
    if (from === to) continue;
    out.push({
      variationId: k,
      from,
      to,
      kind: from === 0 ? 'ADDED' : to === 0 ? 'REMOVED' : 'QUANTITY_CHANGED',
      name: a.get(k)?.name ?? b.get(k)?.name ?? null,
    });
  }
  return out.sort((x, y) => (x.variationId < y.variationId ? -1 : x.variationId > y.variationId ? 1 : 0));
}

/** Names (not values) of the detail fields whose value really changed. */
export function changedDetailFields(current: Record<string, unknown>, patch: Record<string, unknown>): string[] {
  return Object.keys(patch)
    .filter((k) => patch[k] !== undefined && patch[k] !== current[k])
    .sort();
}

/** ADMIN when a staff user acted, SYSTEM when no actor id was supplied (trusted internal callers). */
export function staffActor(actorId?: string | null): { actorType: 'ADMIN' | 'SYSTEM'; actorId: string | null } {
  return actorId ? { actorType: 'ADMIN', actorId } : { actorType: 'SYSTEM', actorId: null };
}
