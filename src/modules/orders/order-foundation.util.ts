import { OrderCreationChannel, OrderStatus, PaymentStatus } from '@prisma/client';
import { withAuditSource } from './order-audit.util';

/**
 * PHASE 11CA — ORDER DATA FOUNDATION helpers. Pure / structural-typed. 11DA wires the snapshot builders into
 * storefront/admin creation and the CSV importer; event recording is wired as of 11CB.
 */

// ---------------------------------------------------------------------------------------------------------------
// Creation channel
// ---------------------------------------------------------------------------------------------------------------

export interface ChannelSource {
  creationChannel?: OrderCreationChannel | null;
  importSource?: string | null;
  createdById?: string | null;
}

/**
 * How the order entered the system. The stored column wins; for orders that predate it (NULL) the channel is derived
 * from the legacy columns exactly the way the code base already tells them apart:
 *   importSource set  -> CSV_IMPORT   (only the bulk importer writes it)
 *   createdById set   -> ADMIN        ("Null for storefront orders, which is how the two are told apart")
 *   otherwise         -> WEBSITE
 * THIRD_PARTY is never derived (nothing legacy can prove it); it exists only when explicitly stored.
 */
export function resolveOrderCreationChannel(o: ChannelSource): OrderCreationChannel {
  if (o.creationChannel) return o.creationChannel;
  if (o.importSource) return 'CSV_IMPORT';
  if (o.createdById) return 'ADMIN';
  return 'WEBSITE';
}

// ---------------------------------------------------------------------------------------------------------------
// Creation snapshots (11DA wiring). Only facts that were really available at order time are stored; anything that
// was not available stays NULL. Nothing here ever derives or invents a historical value.
// ---------------------------------------------------------------------------------------------------------------

const money2 = (n: number) => Math.round(n * 100) / 100;
const numOrNull = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

export interface ItemSnapshotInput {
  /** The resolved variation row (price / purchasePrice / image / weight as stored right now). */
  variation?: { price?: unknown; purchasePrice?: unknown; image?: string | null; weight?: number | null } | null;
  product?: { thumbnail?: string | null } | null;
  /** The unit price actually charged (after flash sale / campaign / sale price). */
  unitPrice: number;
  /** Pre-built "Red / XL" label, or '' / null when the variation has no attributes. */
  variationLabel?: string | null;
  /** Name of the campaign that priced the line; only pass it when a campaign really set the price. */
  campaignName?: string | null;
  /** Winning offer identity captured at order time. */
  promotionType?: 'flash_sale' | 'campaign' | 'product_discount' | null;
  promotionName?: string | null;
  promotionBasePrice?: unknown;
}

/** OrderItem snapshot columns for one line. Unknown facts are NULL, never guessed. */
export function buildItemSnapshotFields(input: ItemSnapshotInput) {
  const list = numOrNull(input.variation?.price);
  const label = (input.variationLabel ?? '').trim();
  const image = input.variation?.image || input.product?.thumbnail || null;
  const campaign = (input.campaignName ?? '').trim();
  const promotionName = (input.promotionName ?? '').trim();
  const promotionBasePrice = numOrNull(input.promotionBasePrice);
  return {
    listPriceSnapshot: list,
    discountAmountSnapshot: list === null ? null : Math.max(0, money2(list - input.unitPrice)),
    purchasePriceSnapshot: numOrNull(input.variation?.purchasePrice),
    variationLabelSnapshot: label === '' ? null : label.slice(0, 255),
    imageSnapshot: image,
    weightSnapshot: numOrNull(input.variation?.weight),
    campaignNameSnapshot: campaign === '' ? null : campaign.slice(0, 255),
    promotionTypeSnapshot: input.promotionType ?? null,
    promotionNameSnapshot: promotionName === '' ? null : promotionName.slice(0, 255),
    promotionBasePriceSnapshot: promotionBasePrice,
    promotionDiscountAmountSnapshot: promotionBasePrice === null ? null : Math.max(0, money2(promotionBasePrice - input.unitPrice)),
  };
}

/** Zone delivery window text, same wording as the storefront (frontend/src/lib/deliveryEstimate.ts). NULL if none set. */
export function formatZoneDeliveryEstimate(
  zone?: { minDeliveryDays?: number | null; maxDeliveryDays?: number | null } | null,
): string | null {
  const min = zone?.minDeliveryDays;
  const max = zone?.maxDeliveryDays;
  if (min === null || min === undefined || max === null || max === undefined) return null;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < min) return null;
  const unit = (n: number) => (n === 1 ? 'day' : 'days');
  if (max === 0) return 'Same day';
  return min === max ? `${max} ${unit(max)}` : `${min}–${max} ${unit(max)}`;
}

export interface OrderSnapshotInput {
  channel: OrderCreationChannel;
  /** Payment method actually recorded on the order (V1: the COD gateway label). */
  paymentMethod?: string | null;
  /** The delivery zone the charge was computed from (null = no zone used). */
  zone?: { minDeliveryDays?: number | null; maxDeliveryDays?: number | null } | null;
  /** Billable weight the delivery charge was computed from; only meaningful when a zone was used. */
  weightKg?: number | null;
  /** The coupon as applied (null = none). */
  coupon?: { code: string; discountType: any; discountValue: unknown } | null;
}

/**
 * Order snapshot columns. shippingAddressSnapshot is intentionally NOT produced: checkout and admin creation only
 * capture the address as free text (shippingAddress); there is no structured division/district/postcode input, so
 * there is nothing real to store and it stays NULL.
 */
export function buildOrderSnapshotFields(input: OrderSnapshotInput) {
  const pm = (input.paymentMethod ?? '').trim();
  const weight = input.zone ? numOrNull(input.weightKg) : null;
  return {
    creationChannel: input.channel,
    paymentMethodSnapshot: pm === '' ? null : pm.slice(0, 40),
    deliveryEstimateSnapshot: formatZoneDeliveryEstimate(input.zone),
    deliveryWeightKgSnapshot: weight === null ? null : Math.round(weight * 1000) / 1000,
    couponCodeSnapshot: input.coupon ? input.coupon.code.slice(0, 64) : null,
    couponDiscountType: input.coupon ? (input.coupon.discountType ?? null) : null,
    couponDiscountValue: input.coupon ? numOrNull(input.coupon.discountValue) : null,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Append-only order events
// ---------------------------------------------------------------------------------------------------------------

export const ORDER_EVENT_TYPES = [
  'CREATED',
  'IMPORTED',
  'STATUS_CHANGED',
  'PAYMENT_STATUS_CHANGED',
  'PAYMENT_RECORDED',
  'FAILED_DELIVERY_RECEIPT_CHANGED',
  'ITEMS_EDITED',
  'DETAILS_EDITED',
  'STOCK_ADJUSTED',
  'NOTE_ADDED',
  'DELETED',
  'RESTORED',
  // PHASE 11EH: order offloading (items moved into a verified package) and its restore.
  'OFFLOADED',
  'OFFLOAD_RESTORED',
] as const;
export type OrderEventType = (typeof ORDER_EVENT_TYPES)[number];

export const ORDER_EVENT_ACTORS = ['ADMIN', 'CUSTOMER', 'SYSTEM', 'IMPORT'] as const;
export type OrderEventActor = (typeof ORDER_EVENT_ACTORS)[number];

export interface OrderEventInput {
  orderId: string;
  orderNumber?: string | null;
  type: OrderEventType;
  actorType: OrderEventActor;
  actorId?: string | null;
  fromStatus?: OrderStatus | null;
  toStatus?: OrderStatus | null;
  fromPaymentStatus?: PaymentStatus | null;
  toPaymentStatus?: PaymentStatus | null;
  channel?: OrderCreationChannel | null;
  note?: string | null;
  metadata?: Record<string, unknown> | null;
  /** Replay guard: recording the same key twice stores one row. */
  dedupeKey?: string | null;
}

/** Minimal structural client: a PrismaService or a transaction client both fit. */
export interface OrderEventDb {
  orderEvent: { create: (args: { data: any }) => Promise<{ id: string }> };
}

export const ORDER_EVENT_NOTE_MAX = 500;
export const ORDER_EVENT_METADATA_MAX_BYTES = 8 * 1024;

const clip = (v: string | null | undefined, n: number) => {
  const t = (v ?? '').trim();
  return t === '' ? null : t.slice(0, n);
};

/** Validates and shapes one event row. Throws on a programming error (unknown type / actor / empty order id). */
export function buildOrderEventData(input: OrderEventInput) {
  if (!input.orderId) throw new Error('order event needs an orderId');
  if (!(ORDER_EVENT_TYPES as readonly string[]).includes(input.type)) {
    throw new Error(`unknown order event type "${String(input.type)}"`);
  }
  if (!(ORDER_EVENT_ACTORS as readonly string[]).includes(input.actorType)) {
    throw new Error(`unknown order event actor "${String(input.actorType)}"`);
  }
  let metadata: Record<string, unknown> | undefined;
  // 11EI: a bulk/CSV/offload runner's ambient context adds { source: { via, runId } } (no-op outside a runner).
  const merged = withAuditSource(input.metadata);
  if (merged && Object.keys(merged).length > 0) {
    // History must never grow without bound or carry a huge payload: oversize detail is dropped, the event (and its
    // source) is kept.
    metadata =
      JSON.stringify(merged).length <= ORDER_EVENT_METADATA_MAX_BYTES
        ? merged
        : { truncated: true, ...(merged.source ? { source: merged.source } : {}) };
  }
  return {
    orderId: input.orderId,
    orderNumberSnapshot: clip(input.orderNumber, 60),
    type: input.type,
    actorType: input.actorType,
    actorId: input.actorId ?? null,
    fromStatus: input.fromStatus ?? null,
    toStatus: input.toStatus ?? null,
    fromPaymentStatus: input.fromPaymentStatus ?? null,
    toPaymentStatus: input.toPaymentStatus ?? null,
    channel: input.channel ?? null,
    note: clip(input.note, ORDER_EVENT_NOTE_MAX),
    metadata,
    dedupeKey: clip(input.dedupeKey, 120),
  };
}

/**
 * Appends one event (INSERT only — events are never updated or deleted). Pass the transaction client to make the
 * event commit or roll back together with the change it describes. A duplicate `dedupeKey` (unique-constraint
 * violation) is a no-op that returns { created: false }; every other error propagates.
 */
export async function recordOrderEvent(
  db: OrderEventDb,
  input: OrderEventInput,
): Promise<{ created: boolean; id?: string }> {
  const data = buildOrderEventData(input);
  try {
    const row = await db.orderEvent.create({ data });
    return { created: true, id: row.id };
  } catch (err) {
    const e = err as { code?: string; meta?: { target?: unknown } };
    if (data.dedupeKey && e?.code === 'P2002' && /dedupeKey/i.test(String(e.meta?.target ?? ''))) {
      return { created: false };
    }
    throw err;
  }
}
