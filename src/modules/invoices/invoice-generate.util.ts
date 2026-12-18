// PHASE 12C-A-F1 - "generate invoices for the selected orders": the per-order decision, pure and shared with the print rules
// (an order is invoice-eligible exactly when it is invoice-printable and has no invoice yet).

import { classifyPrintable, uniqueOrderIds } from '../print/print-rules.util';

export const GENERATE_MAX_ORDERS = 50; // same cap as every other bulk order action

export interface GenerateCandidate {
  id: string;
  orderNumber: string;
  status: string;
  deletedAt?: Date | string | null;
  offloadedAt?: Date | string | null;
  hasInvoice: boolean;
}

export type GenerateOutcome = 'CREATE' | 'EXISTS' | 'SKIP';

export interface GeneratePlanEntry {
  orderId: string;
  orderNumber: string | null;
  outcome: GenerateOutcome;
  reason?: string;
}

/** What should happen for ONE order. An order that already has an invoice is reported as EXISTS (never re-issued, never an error). */
export function classifyGeneration(c: GenerateCandidate): { outcome: GenerateOutcome; reason?: string } {
  if (c.deletedAt) return { outcome: 'SKIP', reason: 'Order is deleted' };
  if (c.hasInvoice) return { outcome: 'EXISTS', reason: 'An invoice already exists for this order' };
  const verdict = classifyPrintable('INVOICE', { status: c.status, deletedAt: c.deletedAt, offloadedAt: c.offloadedAt, hasInvoice: false });
  return verdict.ok ? { outcome: 'CREATE' } : { outcome: 'SKIP', reason: verdict.reason };
}

/** One plan entry per DISTINCT requested id, in request order; an id that matches no order is reported, never dropped. */
export function planGeneration(requestedIds: unknown, found: GenerateCandidate[]): GeneratePlanEntry[] {
  const byId = new Map(found.map((o) => [o.id, o]));
  return uniqueOrderIds(requestedIds).map((orderId) => {
    const o = byId.get(orderId);
    if (!o) return { orderId, orderNumber: null, outcome: 'SKIP' as const, reason: 'Order not found' };
    return { orderId, orderNumber: o.orderNumber, ...classifyGeneration(o) };
  });
}
