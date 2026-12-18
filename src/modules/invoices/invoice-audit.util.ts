/**
 * 12C-A-F3 - pure builders for the invoice audit entries (AuditLogService.record input). No Nest / Prisma imports.
 *
 * Rules
 *  - module is always 'invoices'; entityId is the invoice id (the bulk run uses the first invoice id it created, or null).
 *  - No customer data: only the invoice number, order id / number, total and WHO / VIA. A stored pdfUrl is reduced to
 *    origin + path (query string and fragment dropped, they may carry signatures).
 *  - An issued invoice is immutable, so the only "update" that can exist is the stored pdfUrl; before/after show exactly that.
 */
export const INVOICE_AUDIT_MODULE = 'invoices';

export const INVOICE_AUDIT_ACTIONS = {
  issue: 'invoice.issue',
  bulkGenerate: 'invoice.bulk_generate',
  update: 'invoice.update',
  export: 'invoice.export',
  bulkExport: 'invoice.bulk_export',
  send: 'invoice.send', // 12CE: one delivery attempt (SENT / FAILED / UNKNOWN) for one invoice
  bulkSend: 'invoice.bulk_send', // 12CE: summary of one send run
  deleteRefused: 'invoice.delete_refused',
} as const;

export type InvoiceIssueVia =
  | 'ADMIN_UI' // POST /invoices
  | 'BULK_GENERATE' // POST /invoices/generate
  | 'ORDER_CONFIRMATION' // order moved to CONFIRMED (inside the status transaction)
  | 'ORDER_CREATE' // manual order created directly as CONFIRMED
  | 'PRINT' // bulk invoice print of an order that had none
  | 'EXPORT' // 12CC invoice export (All Orders / Invoice Management) of an order that had none
  | 'SEND' // 12CE bulk send of an order that had no invoice yet
  | 'CUSTOMER_PORTAL' // customer opened their invoice of an older confirmed order
  | 'LAZY'; // any other idempotent issue

export type InvoiceAuditEntry = {
  actorId: string | null;
  action: string;
  module: string;
  entityId: string | null;
  before?: unknown;
  after?: unknown;
};

/** origin + path only. Anything that is not a parseable http(s) URL is reported as '[invalid]', never echoed. */
export function safeUrlForAudit(raw: unknown): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    const u = new URL(String(raw));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '[invalid]';
    return `${u.origin}${u.pathname}`.slice(0, 300);
  } catch {
    return '[invalid]';
  }
}

export function invoiceIssuedAudit(input: {
  actorId: string | null;
  via: InvoiceIssueVia;
  invoice: { id: string; orderId: string; invoiceNumber: string };
  orderNumber?: string | null;
  total?: unknown;
}): InvoiceAuditEntry {
  return {
    actorId: input.actorId,
    action: INVOICE_AUDIT_ACTIONS.issue,
    module: INVOICE_AUDIT_MODULE,
    entityId: input.invoice.id,
    after: {
      invoiceNumber: input.invoice.invoiceNumber,
      orderId: input.invoice.orderId,
      orderNumber: input.orderNumber ?? null,
      total: input.total === undefined || input.total === null ? null : Number(input.total),
      via: input.via,
    },
  };
}

export function invoicesBulkGeneratedAudit(input: {
  actorId: string | null;
  requested: number;
  created: number;
  existing: number;
  skipped: number;
  failed: number;
  createdInvoiceIds: string[];
}): InvoiceAuditEntry {
  return {
    actorId: input.actorId,
    action: INVOICE_AUDIT_ACTIONS.bulkGenerate,
    module: INVOICE_AUDIT_MODULE,
    entityId: input.createdInvoiceIds[0] ?? null,
    after: {
      requested: input.requested,
      created: input.created,
      existing: input.existing,
      skipped: input.skipped,
      failed: input.failed,
      createdInvoiceIds: input.createdInvoiceIds.slice(0, 50),
    },
  };
}

export function invoiceUpdatedAudit(input: {
  actorId: string | null;
  invoice: { id: string; invoiceNumber: string };
  beforePdfUrl: unknown;
  afterPdfUrl: unknown;
}): InvoiceAuditEntry {
  return {
    actorId: input.actorId,
    action: INVOICE_AUDIT_ACTIONS.update,
    module: INVOICE_AUDIT_MODULE,
    entityId: input.invoice.id,
    before: { invoiceNumber: input.invoice.invoiceNumber, pdfUrl: safeUrlForAudit(input.beforePdfUrl) },
    after: { invoiceNumber: input.invoice.invoiceNumber, pdfUrl: safeUrlForAudit(input.afterPdfUrl) },
  };
}

export function invoiceExportAudit(input: {
  actorId: string | null;
  invoice: { id: string; orderId: string; invoiceNumber: string };
  /** DIRECT = GET :id/pdf, TOKEN = a short-lived download link was minted (the link itself carries no user). */
  mode: 'DIRECT' | 'TOKEN';
}): InvoiceAuditEntry {
  return {
    actorId: input.actorId,
    action: INVOICE_AUDIT_ACTIONS.export,
    module: INVOICE_AUDIT_MODULE,
    entityId: input.invoice.id,
    after: { invoiceNumber: input.invoice.invoiceNumber, orderId: input.invoice.orderId, mode: input.mode },
  };
}

export function invoiceDeleteRefusedAudit(input: {
  actorId: string | null;
  invoice: { id: string; orderId: string; invoiceNumber: string };
}): InvoiceAuditEntry {
  return {
    actorId: input.actorId,
    action: INVOICE_AUDIT_ACTIONS.deleteRefused,
    module: INVOICE_AUDIT_MODULE,
    entityId: input.invoice.id,
    after: { invoiceNumber: input.invoice.invoiceNumber, orderId: input.invoice.orderId, outcome: 'REFUSED_PERMANENT_RECORD' },
  };
}
