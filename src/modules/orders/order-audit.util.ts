/**
 * PHASE 11EI — pure helpers for the order audit trail. No Nest/Prisma imports (runs under plain node tests).
 *
 *  - Audit CONTEXT (AsyncLocalStorage): lets a bulk / CSV / offload runner tag every history event written beneath it
 *    ("source.via") without changing any service signature. Outside a runner nothing is added, so existing events are unchanged.
 *  - Field diffs: old/new values for status-like and money fields verbatim; customer/address PII as a MASKED preview plus a
 *    short digest, so history proves WHAT changed without becoming a second copy of the customer's data.
 *  - redactAuditEvent: strips the old/new detail for callers without `orders.audit`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

export const AUDIT_VIA = ['ADMIN_UI', 'BULK_ACTION', 'BULK_CSV', 'IMPORT', 'OFFLOAD', 'SYSTEM'] as const;
export type AuditVia = (typeof AUDIT_VIA)[number];

export interface OrderAuditContext {
  via: AuditVia;
  /** Groups the events of one bulk run / batch / package. */
  runId?: string | null;
}

const storage = new AsyncLocalStorage<OrderAuditContext>();

export function runWithOrderAudit<T>(ctx: OrderAuditContext, fn: () => Promise<T> | T): Promise<T> | T {
  return storage.run(ctx, fn);
}
export function currentOrderAudit(): OrderAuditContext | undefined {
  return storage.getStore();
}

/** Metadata a recorder adds from the ambient context. Never overrides keys the caller set explicitly. */
export function withAuditSource(metadata: Record<string, unknown> | null | undefined): Record<string, unknown> | undefined {
  const ctx = currentOrderAudit();
  if (!ctx) return metadata ?? undefined;
  const src = { via: ctx.via, ...(ctx.runId ? { runId: ctx.runId } : {}) };
  const own = (metadata ?? {}) as any;
  // A caller-set object `source` wins key by key. A caller-set non-object `source` (the import recorder writes the platform name
  // there) is never dropped: it is kept as `source.name` next to the run tag, so history keeps both "who" and "via which run".
  const callerSource =
    own.source && typeof own.source === 'object'
      ? own.source
      : own.source !== undefined && own.source !== null && own.source !== ''
        ? { name: own.source }
        : {};
  return { ...own, source: { ...src, ...callerSource } };
}

// ------------------------------------------------------------------------------------------------ field diffs

export type FieldKind = 'VALUE' | 'MONEY' | 'PII';
export interface FieldSpec { kind: FieldKind; category: 'customer' | 'address' | 'pricing' | 'status' | 'payment' | 'delivery' | 'other' }

export const DETAIL_FIELDS: Record<string, FieldSpec> = {
  customerName: { kind: 'PII', category: 'customer' },
  customerPhone: { kind: 'PII', category: 'customer' },
  customerEmail: { kind: 'PII', category: 'customer' },
  shippingAddress: { kind: 'PII', category: 'address' },
  // third-party order detail (not PII): external platform references and the payment method snapshot
  sourcePlatform: { kind: 'VALUE', category: 'other' },
  sourceUrl: { kind: 'VALUE', category: 'other' },
  externalStatus: { kind: 'VALUE', category: 'status' },
  externalPaymentStatus: { kind: 'VALUE', category: 'payment' },
  paymentMethodSnapshot: { kind: 'VALUE', category: 'payment' },
};
export const PRICING_FIELDS: Record<string, FieldSpec> = {
  subtotal: { kind: 'MONEY', category: 'pricing' },
  discountAmount: { kind: 'MONEY', category: 'pricing' },
  deliveryCharge: { kind: 'MONEY', category: 'pricing' },
  platformFee: { kind: 'MONEY', category: 'pricing' },
  total: { kind: 'MONEY', category: 'pricing' },
};

export function digest(v: string): string {
  return createHash('sha256').update(v.trim().toLowerCase()).digest('hex').slice(0, 10);
}

/** Masked preview of a PII value. Short, stable, not reversible. */
export function maskPii(field: string, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const s = String(value).trim();
  if (s === '') return null;
  if (field === 'customerEmail') {
    const [l, d] = s.split('@');
    return d ? `${l.slice(0, 1)}***@${d}` : '***';
  }
  if (field === 'customerPhone') return `***${s.replace(/\D/g, '').slice(-3)}`;
  return `${s.slice(0, 1)}***(${s.length})`;
}

export interface FieldChange {
  field: string;
  category: FieldSpec['category'];
  from: unknown;
  to: unknown;
  /** Present for PII fields: digests of the old/new values. */
  fromDigest?: string | null;
  toDigest?: string | null;
}

const norm = (v: unknown) => (v === undefined || v === null ? null : typeof v === 'object' && v !== null && 'toString' in v ? String(v) : v);
const same = (spec: FieldSpec, a: unknown, b: unknown) => {
  const x = norm(a), y = norm(b);
  if (spec.kind === 'MONEY') return Number(x ?? 0) === Number(y ?? 0);
  return (x === null ? null : String(x).trim()) === (y === null ? null : String(y).trim());
};

/** Real old/new differences for the listed fields. `patch` undefined values are "not edited" and skipped. */
export function diffFields(
  current: Record<string, unknown>,
  patch: Record<string, unknown>,
  specs: Record<string, FieldSpec>,
): FieldChange[] {
  const out: FieldChange[] = [];
  for (const field of Object.keys(specs).sort()) {
    if (patch[field] === undefined) continue;
    const spec = specs[field];
    if (same(spec, current[field], patch[field])) continue;
    const oldV = norm(current[field]);
    const newV = norm(patch[field]);
    if (spec.kind === 'PII') {
      out.push({
        field, category: spec.category,
        from: maskPii(field, oldV), to: maskPii(field, newV),
        fromDigest: oldV === null ? null : digest(String(oldV)), toDigest: newV === null ? null : digest(String(newV)),
      });
    } else if (spec.kind === 'MONEY') {
      out.push({ field, category: spec.category, from: Number(oldV ?? 0), to: Number(newV ?? 0) });
    } else {
      out.push({ field, category: spec.category, from: oldV, to: newV });
    }
  }
  return out;
}

/** Keys of event metadata that hold old/new detail and need `orders.audit` to be seen. */
export const AUDIT_DETAIL_KEYS = ['changes', 'priceChanges', 'totals', 'fieldChanges', 'deliveryZone', 'pricingOverrides', 'stockMoves'] as const;

export function redactAuditEvent<T extends { metadata?: unknown }>(ev: T): T {
  const md = ev.metadata;
  if (!md || typeof md !== 'object' || Array.isArray(md)) return ev;
  const kept: Record<string, unknown> = {};
  let hidden = false;
  for (const [k, v] of Object.entries(md as Record<string, unknown>)) {
    if ((AUDIT_DETAIL_KEYS as readonly string[]).includes(k)) hidden = true;
    else kept[k] = v;
  }
  return hidden ? { ...ev, metadata: { ...kept, detailRedacted: true } } : ev;
}
