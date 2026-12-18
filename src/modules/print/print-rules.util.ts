// PHASE 12C-A - which orders may be printed as which document. Pure and dependency free (string literals that match
// the Prisma OrderStatus values), so the rules are unit-tested on their own and shared by the pre-print check and
// the print itself - the two can never disagree.

export const PRINT_DOCUMENT_TYPES = ['INVOICE', 'PICKING_LIST', 'SHIPPING_LABEL'] as const;
export type PrintDocumentType = (typeof PRINT_DOCUMENT_TYPES)[number];

export const PRINT_DOCUMENT_LABEL: Record<PrintDocumentType, string> = {
  INVOICE: 'Invoice (purchase summary)',
  PICKING_LIST: 'Picking checklist',
  SHIPPING_LABEL: 'Shipping label',
};

/** One request prints at most this many orders (same cap as every other bulk order action). */
export const PRINT_MAX_ORDERS = 50;

// Invoice: the same statuses an invoice can exist in (see invoices/invoice-snapshot.util INVOICE_ISSUE_STATUSES), kept as
// literals here to stay dependency free; a spec asserts the two lists are identical.
export const INVOICE_PRINT_STATUSES = [
  'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY',
] as const;
// Picking checklist: orders that still have to be picked and packed.
export const PICKING_STATUSES = ['CONFIRMED', 'PROCESSING', 'READY_TO_SHIP'] as const;
// Shipping label: orders being handed to a courier (SHIPPED stays so a lost label can be reprinted).
export const LABEL_STATUSES = ['CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED'] as const;

const STATUS_WORD: Record<string, string> = {
  PENDING: 'Pending', CONFIRMED: 'Confirmed', PROCESSING: 'Processing', READY_TO_SHIP: 'Ready to ship', SHIPPED: 'Shipped',
  COMPLETED: 'Completed', CANCELLED: 'Cancelled', RETURNED: 'Returned', REFUNDED: 'Refunded', FAILED_DELIVERY: 'Failed delivery',
};
export const statusWord = (s: string) => STATUS_WORD[s] ?? s;

export interface PrintableOrder {
  status: string;
  deletedAt?: Date | string | null;
  offloadedAt?: Date | string | null;
  /** true when the order already has an issued invoice (an existing invoice stays printable whatever the status) */
  hasInvoice?: boolean;
  /** 12CF-Final: only meaningful for an offloaded order with an invoice: false = the invoice has no frozen snapshot (see invoice-frozen.util.ts) */
  invoiceFrozen?: boolean;
}

export type PrintVerdict = { ok: true } | { ok: false; reason: string };

export function classifyPrintable(type: PrintDocumentType, o: PrintableOrder): PrintVerdict {
  if (o.deletedAt) return { ok: false, reason: 'Order is deleted' };
  if (o.offloadedAt) {
    // 12CF-Final: an ISSUED invoice stays available after the order is offloaded (it is an immutable snapshot); every other document
    // (picking list, label) and the issuing of a missing invoice still need the live items, so they stay blocked.
    if (type === 'INVOICE' && o.hasInvoice) {
      return o.invoiceFrozen === false
        ? { ok: false, reason: 'Order is offloaded and its invoice has no frozen snapshot (it predates snapshots) - restore the order first' }
        : { ok: true };
    }
    return { ok: false, reason: 'Order is offloaded (its items are in an archive package) - restore it first' };
  }
  switch (type) {
    case 'INVOICE':
      if (o.hasInvoice || (INVOICE_PRINT_STATUSES as readonly string[]).includes(o.status)) return { ok: true };
      return { ok: false, reason: `No invoice yet: an invoice is issued when the order is confirmed (status is ${statusWord(o.status)})` };
    case 'PICKING_LIST':
      if ((PICKING_STATUSES as readonly string[]).includes(o.status)) return { ok: true };
      return { ok: false, reason: `Nothing to pick: status is ${statusWord(o.status)} (picking lists are for Confirmed, Processing or Ready to ship orders)` };
    case 'SHIPPING_LABEL':
      if ((LABEL_STATUSES as readonly string[]).includes(o.status)) return { ok: true };
      return { ok: false, reason: `No label needed: status is ${statusWord(o.status)} (labels are for Confirmed, Processing, Ready to ship or Shipped orders)` };
    default:
      return { ok: false, reason: 'Unknown document type' };
  }
}

export function isPrintDocumentType(v: unknown): v is PrintDocumentType {
  return typeof v === 'string' && (PRINT_DOCUMENT_TYPES as readonly string[]).includes(v);
}

/** De-duplicates ids keeping first-seen order; drops blanks. */
export function uniqueOrderIds(ids: unknown): string[] {
  if (!Array.isArray(ids)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of ids) {
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}
