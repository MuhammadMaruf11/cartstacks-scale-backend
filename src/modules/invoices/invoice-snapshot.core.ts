// Dependency-free half of the invoice snapshot module (types + builder + overlay). Kept apart from
// invoice-snapshot.util.ts (which needs @prisma/client for the status enum) so plain-Node tests can load it.
// 12C-A-F1: the snapshot also freezes the order number, the platform identity and the payment method chosen at order time
// (all optional and additive: snapshots frozen earlier simply do not have them and fall back to the live order, whose
// identity columns never change after creation).

import { resolveOrderIdentity } from '../orders/platform/order-platform.util';

/**
 * 12CF-Final: the seller / business identity printed on the invoice, FROZEN at issuance. Optional and additive: invoices issued before
 * this existed have no `seller` and are rendered with the CURRENT business settings (the documented legacy fallback, flagged on the
 * view as sellerSource = 'LIVE_LEGACY'). Everything here is plain data copied at issue time; later edits to the business settings
 * never reach an issued invoice. `logoUrl` is the reference of the logo that was current at issuance (the image itself stays on its
 * host; an invoice is only as reproducible as that URL).
 */
export interface InvoiceSellerSnapshot {
  name: string;
  legalName: string | null;
  addressLines: string[];
  phone: string | null;
  email: string | null;
  website: string | null;
  logoUrl: string | null;
  registrations: Array<{ key: string; label: string; value: string }>;
  footerNote: string | null;
}

/** Copies the resolved business identity into a plain, JSON-safe snapshot (no references to the settings object). */
export function freezeSellerIdentity(b: {
  name?: unknown; legalName?: unknown; addressLines?: unknown; phone?: unknown; email?: unknown; website?: unknown; logoUrl?: unknown;
  registrations?: unknown; footerNote?: unknown;
} | null | undefined): InvoiceSellerSnapshot | null {
  if (!b || typeof b !== 'object') return null;
  const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);
  const name = str(b.name);
  if (!name) return null;
  const lines = Array.isArray(b.addressLines) ? b.addressLines.filter((l): l is string => typeof l === 'string' && !!l.trim()) : [];
  const regs = Array.isArray(b.registrations)
    ? (b.registrations as Array<Record<string, unknown>>)
        .filter((r) => r && typeof r.label === 'string' && typeof r.value === 'string')
        .map((r) => ({ key: String(r.key ?? ''), label: r.label as string, value: r.value as string }))
    : [];
  return { name, legalName: str(b.legalName), addressLines: [...lines], phone: str(b.phone), email: str(b.email), website: str(b.website), logoUrl: str(b.logoUrl), registrations: regs, footerNote: str(b.footerNote) };
}

export interface InvoiceSnapshot {
  version: 1;
  issuedAt: string;
  customerName: string;
  customerPhone: string;
  customerEmail: string | null;
  shippingAddress: string;
  subtotal: number;
  discountAmount: number;
  deliveryCharge: number;
  // Added after v1 snapshots already existed: absent on older snapshots, which
  // are rendered with a platform fee of 0 (their totals never included one).
  platformFee?: number;
  // MP11: what `platformFee` is ('COD' | 'PLATFORM'); absent on every older snapshot = 'PLATFORM'.
  feeKind?: string;
  total: number;
  couponCode: string | null;
  // 12C-A-F1 (all optional; absent on snapshots frozen earlier -> read from the live order, see invoice-view.util.ts)
  orderNumber?: string;
  externalOrderNumber?: string | null;
  platformName?: string;
  platformOrderId?: string;
  /** 12CF-Final: seller identity frozen at issuance (absent on older invoices: see InvoiceSellerSnapshot) */
  seller?: InvoiceSellerSnapshot;
  // payment method chosen at order time (Order.paymentMethodSnapshot, e.g. "cod"); the money itself is the live ledger
  paymentMethodSnapshot?: string | null;
  items: {
    productNameSnapshot: string;
    skuSnapshot: string | null;
    // Added in 12C-A: absent on snapshots frozen earlier (those print no variation line).
    variationLabelSnapshot?: string | null;
    unitPrice: number;
    quantity: number;
    lineTotal: number;
  }[];
}

// Builds the frozen financial/customer record from an order loaded with its
// items (and optionally its coupon). Money is stored as plain numbers.
export function buildInvoiceSnapshot(order: {
  // 12C-A-F1: identity columns of the order row (all optional; used to freeze order number + platform)
  orderNumber?: string | null;
  externalOrderNumber?: string | null;
  importSource?: string | null;
  externalOrderId?: string | null;
  sourceName?: string | null;
  creationChannel?: string | null;
  platformId?: string | null;
  platformOrderId?: string | null;
  platform?: { name?: string | null } | null;
  paymentMethodSnapshot?: string | null;
  customerName: string;
  customerPhone: string;
  customerEmail?: string | null;
  shippingAddress: string;
  subtotal: unknown;
  discountAmount: unknown;
  deliveryCharge: unknown;
  platformFee?: unknown;
  feeKind?: unknown;
  total: unknown;
  coupon?: { code: string } | null;
  items: {
    productNameSnapshot: string;
    skuSnapshot?: string | null;
    variationLabelSnapshot?: string | null;
    unitPrice: unknown;
    quantity: number;
    lineTotal: unknown;
  }[];
}, seller?: Parameters<typeof freezeSellerIdentity>[0]): InvoiceSnapshot {
  const identity = order.orderNumber ? resolveOrderIdentity(order) : null;
  const frozenSeller = freezeSellerIdentity(seller);
  return {
    version: 1,
    issuedAt: new Date().toISOString(),
    customerName: order.customerName,
    customerPhone: order.customerPhone,
    customerEmail: order.customerEmail ?? null,
    shippingAddress: order.shippingAddress,
    subtotal: Number(order.subtotal),
    discountAmount: Number(order.discountAmount),
    deliveryCharge: Number(order.deliveryCharge),
    platformFee: Number(order.platformFee ?? 0),
    ...(order.feeKind === 'COD' ? { feeKind: 'COD' } : {}),
    total: Number(order.total),
    couponCode: order.coupon?.code ?? null,
    ...(identity
      ? {
          orderNumber: identity.orderNumber,
          externalOrderNumber: identity.externalOrderNumber,
          platformName: order.platform?.name?.trim() || identity.platformName,
          platformOrderId: identity.platformOrderId,
        }
      : {}),
    paymentMethodSnapshot: order.paymentMethodSnapshot ?? null,
    ...(frozenSeller ? { seller: frozenSeller } : {}),
    items: order.items.map((i) => ({
      productNameSnapshot: i.productNameSnapshot,
      skuSnapshot: i.skuSnapshot ?? null,
      variationLabelSnapshot: i.variationLabelSnapshot ?? null,
      unitPrice: Number(i.unitPrice),
      quantity: i.quantity,
      lineTotal: Number(i.lineTotal),
    })),
  };
}

// Overlays the frozen snapshot (when present) onto the live order for PDF
// rendering. Customer/address/items/amounts come from the snapshot; payment
// status deliberately stays LIVE — it is a payment state ("Paid / Due"), not
// part of the issued financial figures, and COD cash is collected after the
// invoice is issued.
export function applySnapshotToOrder<T extends Record<string, any>>(
  order: T,
  snapshot: unknown,
): T {
  const s = snapshot as InvoiceSnapshot | null | undefined;
  if (!s || s.version !== 1) return order;
  return {
    ...order,
    customerName: s.customerName,
    customerPhone: s.customerPhone,
    customerEmail: s.customerEmail,
    shippingAddress: s.shippingAddress,
    subtotal: s.subtotal,
    discountAmount: s.discountAmount,
    deliveryCharge: s.deliveryCharge,
    platformFee: s.platformFee ?? 0,
    feeKind: s.feeKind ?? 'PLATFORM',
    total: s.total,
    items: s.items,
  };
}
