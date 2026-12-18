// PHASE 12C-A-F1 - THE invoice, as one plain object.
//
// Before this file the admin preview (frontend), the invoice list and the PDF each re-derived the invoice from different
// inputs: the preview printed "Paid = total if PAID else 0" from the live order, the PDF used the frozen snapshot plus the
// payment ledger. Now there is ONE builder: buildInvoiceView() takes the stored invoice (frozen snapshot + the live order
// only for what is live by design: payment state, shop name, courier) and returns every figure the invoice shows. The PDF
// renderer, GET /invoices/:id (preview) and the list rows all read this object, so they cannot disagree.
//
// All money is carried in integer cents (so 0.1 + 0.2 style drift is impossible) and formatted by ONE function (formatCents).
//
// Real data only. The schema stores ONE address (Order.shippingAddress); there is no separate billing address, so none is
// shown or invented: the invoice has a "Customer" block and a "Delivery address" block.
//
// Dependency free (no Nest / Prisma / PDFKit): runs under plain Node for tests.

import { resolveOrderIdentity } from '../orders/platform/order-platform.util';
import { computeInvoicePaymentSummary, toCents } from '../payments/payment-ledger.util';
import { gatewayLabel, paymentMethodLabel } from '../print/print-data.util';
import { applySnapshotToOrder } from './invoice-snapshot.core';
import { numberToWords } from './number-to-words.util';

/** The business identity block (12C-A-F2: see invoice-business.util.ts). Only name / addressLines / phone / email are guaranteed; the rest is optional so older callers keep working. */
export interface InvoiceSellerView {
  name: string;
  addressLines: string[];
  phone: string | null;
  email: string | null;
  legalName?: string | null;
  website?: string | null;
  logoUrl?: string | null;
  registrations?: Array<{ key: string; label: string; value: string }>;
  footerNote?: string | null;
}

export interface InvoiceViewItem {
  sl: number;
  name: string;
  sku: string | null;
  variation: string | null;
  unitPriceCents: number;
  quantity: number;
  lineTotalCents: number;
}

export interface InvoiceViewTotals {
  subtotalCents: number;
  /** order-level discount (coupon etc.); 0 when none */
  discountCents: number;
  couponCode: string | null;
  deliveryCents: number;
  platformFeeCents: number;
  /**
   * total - (subtotal - discount + delivery + fee). 0 for every order created by this system. Non-zero only for rows whose
   * own total does not follow the formula (e.g. a third-party order that keeps its source's figures): it is printed as an
   * explicit "Adjustment" line so the invoice always adds up to the stored total instead of hiding the gap.
   */
  adjustmentCents: number;
  totalCents: number;
  paidCents: number;
  dueCents: number;
  /** false for a legacy order-level "partially paid" with no recorded amount: Paid/Due are then "not recorded" */
  amountKnown: boolean;
}

export interface InvoiceSummaryRow {
  key: 'subtotal' | 'discount' | 'delivery' | 'platformFee' | 'adjustment' | 'total' | 'paid' | 'due';
  label: string;
  value: string;
  emphasis: boolean;
}

export interface InvoiceView {
  invoiceNumber: string;
  /** ISO timestamp of the invoice (Invoice.createdAt) */
  issuedAt: string;
  /** ISO timestamp the ORDER was placed (12CB: the marketplace summary prints Order Date); null when the order row has none */
  orderDate: string | null;
  orderNumber: string;
  externalOrderNumber: string | null;
  platform: { name: string; orderId: string };
  storeName: string | null;
  seller: InvoiceSellerView | null;
  /**
   * 12CF-Final: where `seller` came from. SNAPSHOT = the identity frozen when the invoice was issued (never changes afterwards).
   * LIVE_LEGACY = the invoice predates seller snapshots, so the CURRENT business settings are used (documented legacy fallback).
   */
  sellerSource: 'SNAPSHOT' | 'LIVE_LEGACY';
  customer: { name: string; phone: string; email: string | null };
  /** the one real address of the order (Order.shippingAddress) */
  deliveryAddress: string;
  deliveryZone: string | null;
  items: InvoiceViewItem[];
  totalQty: number;
  totals: InvoiceViewTotals;
  /**
   * The totals block, already formatted. The PDF and the admin preview both print exactly these rows (same labels, same
   * order, same strings), which is what makes "preview total == PDF total" structural rather than a coincidence.
   */
  summary: InvoiceSummaryRow[];
  payment: { method: string | null; status: string; statusLabel: string };
  courier: { name: string | null; trackingNumber: string | null };
  inWords: string;
  /** SNAPSHOT = rendered from the frozen snapshot; LIVE = an old invoice with no snapshot, rendered from the order */
  source: 'SNAPSHOT' | 'LIVE';
}

const PAYMENT_STATUS_LABEL: Record<string, string> = {
  UNPAID: 'Unpaid',
  PAID: 'Paid',
  PARTIALLY_PAID: 'Partially paid',
  REFUNDED: 'Refunded',
  FAILED: 'Failed',
};
export const paymentStatusLabel = (s: string | null | undefined): string => (s ? (PAYMENT_STATUS_LABEL[s] ?? s) : '—');

/** The one money formatter (cents -> "1234.50"). PDF, preview and list all use it (the frontend mirrors it exactly). */
export function formatCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** "One Thousand ... TK Only" / "... TK and Fifty Paisa Only". Paisa are spelled out so the words never understate the total. */
export function amountInWords(totalCents: number): string {
  const safe = Math.max(0, Math.round(totalCents));
  const taka = Math.floor(safe / 100);
  const paisa = safe % 100;
  return `${numberToWords(taka)} TK${paisa ? ` and ${numberToWords(paisa)} Paisa` : ''} Only`;
}

/**
 * The financial calculation, shared by every consumer. Subtotal / discount / delivery / fee / total are the FROZEN figures
 * (snapshot); paid / due come from the live payment ledger against that total (computeInvoicePaymentSummary), exactly as
 * the PDF always did.
 */
export function computeInvoiceTotals(args: {
  subtotal: unknown;
  discountAmount: unknown;
  deliveryCharge: unknown;
  platformFee?: unknown;
  total: unknown;
  couponCode?: string | null;
  paymentStatus: string;
  payments: Array<{ amount: unknown; status: string }>;
}): InvoiceViewTotals {
  const subtotalCents = toCents(args.subtotal);
  const discountCents = Math.max(0, toCents(args.discountAmount));
  const deliveryCents = toCents(args.deliveryCharge);
  const platformFeeCents = Math.max(0, toCents(args.platformFee ?? 0));
  const totalCents = toCents(args.total);
  const adjustmentCents = totalCents - (subtotalCents - discountCents + deliveryCents + platformFeeCents);
  const pay = computeInvoicePaymentSummary({
    paymentStatus: args.paymentStatus,
    total: args.total,
    payments: args.payments,
  });
  return {
    subtotalCents,
    discountCents,
    couponCode: args.couponCode ?? null,
    deliveryCents,
    platformFeeCents,
    adjustmentCents,
    totalCents,
    paidCents: pay.paidCents,
    dueCents: pay.dueCents,
    amountKnown: pay.amountKnown,
  };
}

const tk = (cents: number) => `TK ${formatCents(Math.abs(cents))}`;

/** The printed totals block. Rows that are zero / not applicable are left out (discount, platform fee, adjustment). */
export function buildSummaryRows(t: InvoiceViewTotals, feeLabel: string = 'Platform Fee'): InvoiceSummaryRow[] {
  const rows: InvoiceSummaryRow[] = [{ key: 'subtotal', label: 'Subtotal', value: tk(t.subtotalCents), emphasis: false }];
  if (t.discountCents > 0) {
    rows.push({
      key: 'discount',
      label: t.couponCode ? `Discount (${t.couponCode})` : 'Discount',
      value: `- ${tk(t.discountCents)}`,
      emphasis: false,
    });
  }
  rows.push({ key: 'delivery', label: 'Delivery Charge', value: tk(t.deliveryCents), emphasis: false });
  if (t.platformFeeCents > 0) rows.push({ key: 'platformFee', label: feeLabel, value: tk(t.platformFeeCents), emphasis: false });
  if (t.adjustmentCents !== 0) {
    rows.push({
      key: 'adjustment',
      label: 'Adjustment',
      value: `${t.adjustmentCents < 0 ? '- ' : ''}${tk(t.adjustmentCents)}`,
      emphasis: false,
    });
  }
  rows.push({ key: 'total', label: 'Total', value: tk(t.totalCents), emphasis: true });
  // A legacy order-level "partially paid" has no recorded amount: say so instead of a misleading Paid 0 / Due <total>.
  rows.push({ key: 'paid', label: 'Paid', value: t.amountKnown ? tk(t.paidCents) : 'Partial (amount not recorded)', emphasis: false });
  rows.push({ key: 'due', label: 'Due', value: t.amountKnown ? tk(t.dueCents) : 'Not recorded', emphasis: true });
  return rows;
}

/** The stored invoice record as loaded by InvoicesService (invoice + its order with items / payments / store / platform). */
export interface InvoiceRecordInput {
  invoiceNumber: string;
  createdAt: Date | string;
  snapshot?: unknown;
  order: Record<string, any>;
}

const clean = (v: unknown): string | null => {
  const t = typeof v === 'string' ? v.trim() : '';
  return t ? t : null;
};

function sellerViewFromSnapshot(s: any): InvoiceSellerView {
  return {
    name: String(s.name ?? ''),
    addressLines: Array.isArray(s.addressLines) ? s.addressLines.map(String) : [],
    phone: s.phone ?? null,
    email: s.email ?? null,
    legalName: s.legalName ?? null,
    website: s.website ?? null,
    logoUrl: s.logoUrl ?? null,
    registrations: Array.isArray(s.registrations) ? s.registrations.map((r: any) => ({ key: String(r.key ?? ''), label: String(r.label), value: String(r.value) })) : [],
    footerNote: s.footerNote ?? null,
  };
}

export function buildInvoiceView(record: InvoiceRecordInput, seller?: InvoiceSellerView | null): InvoiceView {
  const live = record.order ?? {};
  const snap: any = record.snapshot && (record.snapshot as any).version === 1 ? record.snapshot : null;
  // Frozen figures / customer / items when there is a snapshot; the live order otherwise (invoices issued before snapshots).
  const o: any = applySnapshotToOrder(live, snap);
  const payments: Array<{ amount: unknown; status: string; gateway?: string | null }> = Array.isArray(live.payments) ? live.payments : [];

  // Order number and platform identity never change after creation, so the live row is a safe fallback for snapshots
  // frozen before those fields were added.
  const identity = resolveOrderIdentity(live);
  const orderNumber = snap?.orderNumber ?? identity.orderNumber;
  const platformName = snap?.platformName ?? clean(live.platform?.name) ?? identity.platformName;
  const platformOrderId = snap?.platformOrderId ?? identity.platformOrderId;
  const externalOrderNumber = snap?.externalOrderNumber !== undefined ? snap.externalOrderNumber : identity.externalOrderNumber;

  const rawItems: any[] = Array.isArray(o.items) ? o.items : [];
  const items: InvoiceViewItem[] = rawItems.map((i, idx) => ({
    sl: idx + 1,
    name: String(i.productNameSnapshot ?? ''),
    sku: clean(i.skuSnapshot),
    variation: clean(i.variationLabelSnapshot),
    unitPriceCents: toCents(i.unitPrice),
    quantity: Number(i.quantity) || 0,
    lineTotalCents: toCents(i.lineTotal),
  }));

  const totals = computeInvoiceTotals({
    subtotal: o.subtotal,
    discountAmount: o.discountAmount,
    deliveryCharge: o.deliveryCharge,
    platformFee: o.platformFee,
    total: o.total,
    couponCode: snap ? (snap.couponCode ?? null) : (live.coupon?.code ?? live.couponCodeSnapshot ?? null),
    paymentStatus: live.paymentStatus,
    payments,
  });

  const method =
    paymentMethodLabel(payments) ?? gatewayLabel(snap?.paymentMethodSnapshot ?? live.paymentMethodSnapshot ?? null);

  return {
    invoiceNumber: record.invoiceNumber,
    issuedAt: new Date(record.createdAt).toISOString(),
    orderDate: live.createdAt && !Number.isNaN(new Date(live.createdAt).getTime()) ? new Date(live.createdAt).toISOString() : null,
    orderNumber,
    externalOrderNumber: externalOrderNumber && externalOrderNumber !== platformOrderId ? externalOrderNumber : null,
    platform: { name: platformName, orderId: platformOrderId },
    storeName: clean(live.store?.name),
    // a frozen identity always wins over the live settings passed in
    seller: snap?.seller ? sellerViewFromSnapshot(snap.seller) : (seller ?? null),
    sellerSource: snap?.seller ? 'SNAPSHOT' : 'LIVE_LEGACY',
    customer: {
      name: String(o.customerName ?? ''),
      phone: String(o.customerPhone ?? ''),
      email: clean(o.customerEmail),
    },
    deliveryAddress: String(o.shippingAddress ?? ''),
    deliveryZone: clean(live.deliveryZoneNameSnapshot),
    items,
    totalQty: items.reduce((n, i) => n + i.quantity, 0),
    totals,
    // MP11: a storefront COD order's fee line reads "COD Fee"; everything else (all historical rows) keeps "Platform Fee".
    summary: buildSummaryRows(totals, o.feeKind === 'COD' ? 'COD Fee' : 'Platform Fee'),
    payment: {
      method,
      status: String(live.paymentStatus ?? ''),
      statusLabel: paymentStatusLabel(live.paymentStatus),
    },
    courier: { name: clean(live.courierName), trackingNumber: clean(live.trackingNumber) },
    inWords: amountInWords(totals.totalCents),
    source: snap ? 'SNAPSHOT' : 'LIVE',
  };
}

/** One row of the admin invoice list: the same view, cut down to what a table shows. */
export function buildInvoiceListRow(record: InvoiceRecordInput & { id: string; orderId: string; pdfUrl?: string | null }, seller?: InvoiceSellerView | null) {
  const v = buildInvoiceView(record, seller);
  return {
    id: record.id,
    invoiceNumber: v.invoiceNumber,
    createdAt: v.issuedAt,
    orderId: record.orderId,
    orderNumber: v.orderNumber,
    orderStatus: record.order?.status ?? null,
    platform: v.platform,
    customerName: v.customer.name,
    customerPhone: v.customer.phone,
    totals: {
      totalCents: v.totals.totalCents,
      paidCents: v.totals.paidCents,
      dueCents: v.totals.dueCents,
      amountKnown: v.totals.amountKnown,
    },
    payment: v.payment,
    hasPdfUrl: !!record.pdfUrl,
  };
}
