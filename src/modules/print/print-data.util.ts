// PHASE 12C-A - pure builders that turn REAL order rows into the data each printed document needs. Nothing here
// invents a value: a field that the database does not have is null / empty and the PDF leaves that area out.

export interface PrintItem {
  productNameSnapshot: string;
  skuSnapshot?: string | null;
  variationLabelSnapshot?: string | null;
  quantity: number;
  /** 12CB: product image URL stored on the order line (the checklist shows it when it can be fetched) */
  imageSnapshot?: string | null;
  /** 12CB: kg per unit stored on the order line (label weight fallback) */
  weightSnapshot?: number | null;
}

// ----------------------------------------------------------------------------------------------- formatting
export function formatTk(value: unknown): string {
  const n = Number(value ?? 0);
  const safe = Number.isFinite(n) ? n : 0;
  const [whole, frac] = Math.abs(safe).toFixed(2).split('.');
  return `${safe < 0 ? '-' : ''}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac}`;
}

/** "24 Nov 2026" in Bangladesh time (a server clock in UTC must not shift the printed day). */
export function formatDhakaDate(d: Date | string | number): string {
  return new Date(d).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Dhaka' });
}
export function formatDhakaDateTime(d: Date | string | number): string {
  const x = new Date(d);
  return `${formatDhakaDate(x)} ${x.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Dhaka' })}`;
}

// ----------------------------------------------------------------------------------------------- payment label
const GATEWAY_LABEL: Record<string, string> = {
  cod: 'Cash on delivery', bkash: 'bKash', nagad: 'Nagad', rocket: 'Rocket', card: 'Card', sslcommerz: 'SSLCommerz', stripe: 'Stripe',
};

/** Display name of one gateway / payment-method code ("cod" -> "Cash on delivery"); an unknown code is shown as typed; null when blank. */
export function gatewayLabel(code: string | null | undefined): string | null {
  const g = (code ?? '').trim();
  if (!g) return null;
  return GATEWAY_LABEL[g.toLowerCase()] ?? g;
}

/** "Cash on delivery" / "bKash, Card": the distinct gateways of the order's non-failed payment rows. null when none. */
export function paymentMethodLabel(payments: Array<{ gateway?: string | null; status?: string | null }> | null | undefined): string | null {
  const seen: string[] = [];
  for (const p of payments ?? []) {
    if (p.status === 'FAILED') continue;
    const g = (p.gateway ?? '').trim();
    if (!g) continue;
    const label = GATEWAY_LABEL[g.toLowerCase()] ?? g;
    if (!seen.includes(label)) seen.push(label);
  }
  return seen.length ? seen.join(', ') : null;
}

// ----------------------------------------------------------------------------------------------- picking list
export interface PickingRow {
  key: string;
  sku: string | null;
  name: string;
  variation: string | null;
  /** 12CB: first image URL found on any line of the group (null when no line has one) */
  imageUrl: string | null;
  totalQty: number;
  /** which orders need this SKU and how many of it, in the order the orders were given */
  orders: Array<{ orderNumber: string; qty: number }>;
}
export interface PickingList {
  rows: PickingRow[];
  orderCount: number;
  skuCount: number;
  unitCount: number;
}

/**
 * Groups every line of every order by SKU + variation (falling back to the product name when a line has no SKU) so the
 * picker walks the shelves once. Quantities are summed; the order numbers that need the SKU are kept. Rows are sorted by
 * SKU (lines without a SKU last, by name) so the checklist is stable between prints.
 */
/** Grouping key part: case / spacing differences ("Colour:Brown" vs "colour: brown ") must not split one product into two rows. */
const norm = (v: string | null | undefined) => (v ?? '').normalize('NFC').replace(/\s*:\s*/g, ':').replace(/\s+/g, ' ').trim().toLowerCase();

export function buildPickingList(orders: Array<{ orderNumber: string; items: PrintItem[] }>): PickingList {
  const map = new Map<string, PickingRow>();
  let unitCount = 0;
  for (const order of orders) {
    for (const item of order.items) {
      const qty = Math.max(0, Math.trunc(Number(item.quantity) || 0));
      if (qty === 0) continue;
      const sku = item.skuSnapshot?.trim() || null;
      const variation = item.variationLabelSnapshot?.trim() || null;
      const nkey = `${sku ? `sku:${norm(sku)}` : `name:${norm(item.productNameSnapshot)}`}|${norm(variation)}`;
      // row.key keeps the readable first-seen form ("TAS-W|Black"); grouping uses the normalised key above
      const key = `${sku ?? `name:${item.productNameSnapshot.trim().toLowerCase()}`}|${variation ?? ''}`;
      let row = map.get(nkey);
      if (!row) {
        row = { key, sku, name: item.productNameSnapshot, variation, imageUrl: null, totalQty: 0, orders: [] };
        map.set(nkey, row);
      }
      if (!row.imageUrl && item.imageSnapshot && String(item.imageSnapshot).trim()) row.imageUrl = String(item.imageSnapshot).trim();
      row.totalQty += qty;
      unitCount += qty;
      const existing = row.orders.find((o) => o.orderNumber === order.orderNumber);
      if (existing) existing.qty += qty;
      else row.orders.push({ orderNumber: order.orderNumber, qty });
    }
  }
  const rows = [...map.values()].sort((a, b) => {
    if (!!a.sku !== !!b.sku) return a.sku ? -1 : 1;
    const ka = norm(a.sku ?? a.name);
    const kb = norm(b.sku ?? b.name);
    return ka < kb ? -1 : ka > kb ? 1 : norm(a.variation).localeCompare(norm(b.variation));
  });
  return { rows, orderCount: orders.length, skuCount: rows.length, unitCount };
}

/** "BKB-1 ×2, BKB-2" - the quantity is shown only when it is not 1. */
export function formatPickingOrders(orders: PickingRow['orders']): string {
  return orders.map((o) => (o.qty > 1 ? `${o.orderNumber} x${o.qty}` : o.orderNumber)).join(', ');
}

// ----------------------------------------------------------------------------------------------- shipping label
export interface LabelParty {
  name: string;
  phone: string | null;
  addressLines: string[];
}
export interface LabelData {
  orderNumber: string;
  orderDate: Date | string;
  /** the value encoded in the barcode: the courier tracking number when there is one, otherwise the order number */
  barcodeValue: string;
  barcodeKind: 'TRACKING' | 'ORDER';
  /** the value encoded in the QR code (tracking URL when it fits, else the same value as the barcode) */
  qrValue: string;
  courierName: string | null;
  trackingNumber: string | null;
  recipient: { name: string; phone: string; address: string; zone: string | null };
  sender: LabelParty;
  /** what the courier collects: a number of taka, 0 for "already paid", null when the amount is not recorded */
  collectAmount: number | null;
  paymentMethod: string | null;
  totalQty: number;
  itemLines: number;
  /** 12CB: the marketplace / channel name ("Facebook", "Daraz", ...) when the order has one */
  channel: string | null;
  /** 12CB: the order id on that channel when different from our number */
  channelOrderId: string | null;
  /** 12CB: total parcel weight in kg - the stored delivery weight, else the sum of line weights; null when neither is recorded */
  weightKg: number | null;
  /**
   * 12CB: courier-specific label data. Filled ONLY from real stored / integrated courier data; null otherwise and the label
   * leaves that area out. Nothing here is ever generated.
   */
  courier: CourierLabelExtras;
}

export interface CourierLabelExtras {
  /** sorting / hub routing code printed large (e.g. "D-O4A-042-03") */
  routingCode: string | null;
  /** service type printed in the grid ("STANDARD", "Collection Point") */
  serviceType: string | null;
  /** consignment / reference id the courier issued (shown as the reference line) */
  consignmentId: string | null;
  /** PNG / JPEG bytes of the courier logo when an integration supplies one */
  logo: { buffer: Buffer; width: number; height: number; type?: 'png' | 'jpeg' } | null;
}

export function buildLabelData(args: {
  order: {
    orderNumber: string;
    createdAt: Date | string;
    customerName: string;
    customerPhone: string;
    shippingAddress: string;
    deliveryZoneNameSnapshot?: string | null;
    courierName?: string | null;
    trackingNumber?: string | null;
    trackingUrl?: string | null;
    items: PrintItem[];
    platform?: { name?: string | null } | null;
    platformOrderId?: string | null;
    deliveryWeightKgSnapshot?: unknown;
    courierConsignmentId?: string | null;
  };
  /** 12CB: real courier integration data, when an integration exists. Never derived. */
  courierExtras?: Partial<CourierLabelExtras>;
  sender: LabelParty;
  /** from computeInvoicePaymentSummary (the payment ledger rules shared with the invoice) */
  payment: { dueCents: number; amountKnown: boolean };
  paymentMethod: string | null;
  qrFits: (text: string) => boolean;
  barcodeFits: (text: string) => boolean;
}): LabelData {
  const { order } = args;
  const tracking = order.trackingNumber?.trim() || null;
  const url = order.trackingUrl?.trim() || null;
  const barcodeCandidate = tracking ?? order.orderNumber;
  // A value the barcode cannot encode (non-ASCII) falls back to the order number, which is still real data; the
  // renderer prints the human readable value either way.
  const barcodeValue = args.barcodeFits(barcodeCandidate) ? barcodeCandidate : order.orderNumber;
  const barcodeKind: 'TRACKING' | 'ORDER' = tracking && barcodeValue === tracking ? 'TRACKING' : 'ORDER';
  let qrValue = barcodeValue;
  if (url && /^https?:\/\//i.test(url) && args.qrFits(url)) qrValue = url;
  else if (!args.qrFits(qrValue)) qrValue = order.orderNumber;
  return {
    orderNumber: order.orderNumber,
    orderDate: order.createdAt,
    barcodeValue,
    barcodeKind,
    qrValue,
    courierName: order.courierName?.trim() || null,
    trackingNumber: tracking,
    recipient: {
      name: order.customerName,
      phone: order.customerPhone,
      address: order.shippingAddress,
      zone: order.deliveryZoneNameSnapshot?.trim() || null,
    },
    sender: args.sender,
    collectAmount: args.payment.amountKnown ? args.payment.dueCents / 100 : null,
    paymentMethod: args.paymentMethod,
    totalQty: order.items.reduce((s, i) => s + Math.max(0, Math.trunc(Number(i.quantity) || 0)), 0),
    itemLines: order.items.length,
    channel: order.platform?.name?.trim() || null,
    channelOrderId: order.platformOrderId?.trim() && order.platformOrderId.trim() !== order.orderNumber ? order.platformOrderId.trim() : null,
    weightKg: resolveWeightKg(order),
    courier: {
      routingCode: args.courierExtras?.routingCode?.trim() || null,
      serviceType: args.courierExtras?.serviceType?.trim() || null,
      consignmentId: args.courierExtras?.consignmentId?.trim() || order.courierConsignmentId?.trim() || null,
      logo: args.courierExtras?.logo ?? null,
    },
  };
}

/** Stored delivery weight wins; otherwise the sum of (unit weight x qty) when EVERY line has a weight; otherwise null (not recorded). */
export function resolveWeightKg(order: { deliveryWeightKgSnapshot?: unknown; items: PrintItem[] }): number | null {
  const stored = Number(order.deliveryWeightKgSnapshot);
  if (order.deliveryWeightKgSnapshot !== null && order.deliveryWeightKgSnapshot !== undefined && Number.isFinite(stored) && stored > 0) return Math.round(stored * 1000) / 1000;
  if (order.items.length === 0) return null;
  let sum = 0;
  for (const i of order.items) {
    const w = Number(i.weightSnapshot);
    if (!Number.isFinite(w) || w <= 0) return null;
    sum += w * Math.max(0, Math.trunc(Number(i.quantity) || 0));
  }
  return sum > 0 ? Math.round(sum * 1000) / 1000 : null;
}
