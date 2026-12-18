/**
 * PHASE 08A — writes ONE historical order inside the caller's transaction.
 *
 * PURE of Nest / Prisma imports: the transaction client, the order-event recorder and Prisma's DbNull are injected, so the
 * whole safety contract can be tested without a database.
 *
 * WHAT THIS DELIBERATELY NEVER DOES (and the tests prove it by making any other model access throw):
 *   - touch inventory, stock ledger, product or variation rows (stock is neutral: the order carries importSource, and every
 *     stock path asks isStockNeutralOrder(), so a later status change cannot move stock either);
 *   - enqueue an e-mail / notification, create a cart, coupon claim or recovery record;
 *   - call a payment gateway or a courier (courier columns are plain data, courierSyncedAt stays NULL);
 *   - update or delete an existing order (a legacy reference that already exists makes the row DUPLICATE; nothing is overwritten).
 */
import { createHash } from 'node:crypto';
import { HISTORICAL_IMPORT_SOURCE, LEGACY_COMPAT_SOURCE_PREFIX, historicalExternalId } from '../order-historical.util';
import type { HistoricalOrder } from './historical-import.mapper';
import { allLineSkus, findCustomerLink, LINE_MATCH_WARNING, loadSkuLookup, matchLine } from './historical-import.resolve';
import type { LineMatch } from './historical-import.resolve';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any;

/** Expected, row-level outcome: the row becomes DUPLICATE (never an error, never an overwrite). */
export class HistoricalDuplicateError extends Error {}
/** Expected, row-level validation failure with a safe (PII-free) message: the row becomes FAILED. */
export class HistoricalRowError extends Error {}

export interface WriterDeps {
  recordEvent: (db: Db, input: Record<string, unknown>) => Promise<unknown>;
  /** Prisma.DbNull */
  dbNull: unknown;
  /** Returns the id of the hidden system product that holds lines whose product no longer exists (created on first use). */
  getPlaceholderProductId: () => Promise<string>;
}

export interface WriteArgs {
  batch: { id: string; source: string };
  row: { id: string; rowNumber: number };
  order: HistoricalOrder;
  actorId: string;
  /** retry may also take FAILED rows; confirm only VALID ones */
  allowFailed: boolean;
  now: Date;
}

export type WriteResult = { created: false } | { created: true; orderId: string; orderNumber: string; warnings: { code: string; message: string }[] };

const ORDER_STATUSES = ['PENDING', 'CONFIRMED', 'PROCESSING', 'READY_TO_SHIP', 'SHIPPED', 'COMPLETED', 'CANCELLED', 'RETURNED', 'REFUNDED', 'FAILED_DELIVERY'];
const PAYMENT_STATUSES = ['UNPAID', 'PAID', 'PARTIALLY_PAID', 'REFUNDED', 'FAILED'];

/** The stored `normalized` JSON is what gets written, so its shape is re-checked at the single place orders are created. */
export function assertWritable(o: unknown): asserts o is HistoricalOrder {
  const x = o as Partial<HistoricalOrder> | null;
  const money = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0;
  const ok =
    !!x && typeof x.orderNumber === 'string' && x.orderNumber.length > 0 && typeof x.legacyOrderId === 'string' && typeof x.importSource === 'string' &&
    (x.importSource === HISTORICAL_IMPORT_SOURCE || x.importSource.startsWith(LEGACY_COMPAT_SOURCE_PREFIX)) && /* previews of the first 08A build carry legacy-<key>; the writer always writes the reserved source */ ORDER_STATUSES.includes(String(x.status)) && PAYMENT_STATUSES.includes(String(x.paymentStatus)) &&
    typeof x.createdAt === 'string' && !Number.isNaN(Date.parse(x.createdAt)) && typeof x.updatedAt === 'string' && !Number.isNaN(Date.parse(x.updatedAt)) &&
    money(x.subtotal) && money(x.discountAmount) && money(x.deliveryCharge) && money(x.platformFee) && money(x.total) &&
    Array.isArray(x.lines) && x.lines.length > 0 && x.lines.every((l) => money(l?.unitPrice) && money(l?.lineTotal) && Number.isInteger(l?.quantity) && l.quantity > 0) &&
    Array.isArray(x.payments) && Array.isArray(x.warnings) && !!x.customer && !!x.policy &&
    // a ledger record is only ever written from explicit stored data: amount, a real date, a method and a recordable status
    (!x.policy.recordPayments || x.payments.every((p) => money(p?.amount) && !!p.method && typeof p.paidAt === 'string' && !Number.isNaN(Date.parse(p.paidAt)) && ['PAID', 'REFUNDED', 'FAILED'].includes(String(p.status))));
  if (!ok) throw new HistoricalRowError('Row has no valid stored data; upload the file again');
}

const idemKey = (sourceKey: string, legacyOrderId: string, idx: number) =>
  `hist:${createHash('sha1').update(`${sourceKey}|${legacyOrderId}|${idx}`).digest('hex')}:${idx}`;

export async function writeHistoricalOrder(db: Db, deps: WriterDeps, a: WriteArgs): Promise<WriteResult> {
  const { batch, row, actorId, now } = a;
  assertWritable(a.order);
  const order = a.order;

  // 1. claim the row inside the transaction (a second worker that already imported / claimed it makes this a no-op)
  const claim = await db.orderImportRow.updateMany({
    where: { id: row.id, status: { in: a.allowFailed ? ['VALID', 'FAILED'] : ['VALID'] } },
    data: { attempts: { increment: 1 } },
  });
  if (claim.count === 0) return { created: false };

  // 2. never overwrite: the legacy reference OR the Bikubuy number is already taken -> DUPLICATE
  // Always the reserved source + `<sourceKey>:<legacy id>`, whatever an older stored preview says. The first-build reference
  // (legacy-<key>, <legacy id>) is also checked so an order imported by that build is reported as a duplicate, never re-created.
  const extId = historicalExternalId(order.policy.sourceKey, order.legacyOrderId);
  const oldSource = `${LEGACY_COMPAT_SOURCE_PREFIX}${order.policy.sourceKey}`;
  const dupe = await db.order.findFirst({
    where: { OR: [
      { importSource: HISTORICAL_IMPORT_SOURCE, externalOrderId: extId },
      { importSource: oldSource, externalOrderId: order.legacyOrderId },
      { orderNumber: { equals: order.orderNumber, mode: 'insensitive' } },
    ] },
    select: { orderNumber: true, importSource: true, externalOrderId: true },
  });
  if (dupe) {
    throw new HistoricalDuplicateError(
      (dupe.importSource === HISTORICAL_IMPORT_SOURCE && dupe.externalOrderId === extId) || (dupe.importSource === oldSource && dupe.externalOrderId === order.legacyOrderId)
        ? `Already imported from "${batch.source}" as order ${dupe.orderNumber}`
        : `Order number ${order.orderNumber} is already used by another order`,
    );
  }

  // 3. products: read-only matching against today's catalogue, decided inside the transaction
  const lookup = await loadSkuLookup(db, allLineSkus([order]));
  const warnings = [...order.warnings];
  const matches: LineMatch[] = order.lines.map((l) => matchLine(l, lookup));
  const unresolved = matches.filter((m) => m.kind === 'UNMATCHED' || m.kind === 'AMBIGUOUS');
  if (unresolved.length > 0) {
    if (order.policy.unmatchedProducts === 'REJECT') {
      throw new HistoricalRowError(`${unresolved.length} item(s) do not match a current Bikubuy product and unmatchedProducts is REJECT`);
    }
    for (const kind of new Set(unresolved.map((m) => m.kind as 'UNMATCHED' | 'AMBIGUOUS'))) {
      if (!warnings.some((w) => w.code === LINE_MATCH_WARNING[kind].code)) warnings.push(LINE_MATCH_WARNING[kind]);
    }
  }
  const placeholderId = unresolved.length > 0 ? await deps.getPlaceholderProductId() : null;

  // 4. customer link (never creates or edits an account)
  const customerId = order.policy.linkCustomers === 'EMAIL' ? await findCustomerLink(db, order.customer.email) : null;
  if (order.policy.linkCustomers === 'EMAIL' && order.customer.email && !customerId) {
    warnings.push({ code: 'CUSTOMER_NOT_LINKED', message: 'No single matching customer account was found by e-mail; the order keeps the customer details stored on it and is not linked to an account' });
  }

  const created = await db.order.create({
    data: {
      orderNumber: order.orderNumber,
      orderNumberSource: 'EXTERNAL',
      externalOrderNumber: order.externalOrderNumber,
      customerName: order.customer.name,
      customerPhone: order.customer.phone,
      customerEmail: order.customer.email,
      shippingAddress: order.shippingAddress,
      ...(order.shippingAddressSnapshot ? { shippingAddressSnapshot: order.shippingAddressSnapshot } : {}),
      customerId,
      // legacy figures, stored exactly as recorded (never recomputed from Bikubuy prices)
      subtotal: order.subtotal,
      discountAmount: order.discountAmount,
      deliveryCharge: order.deliveryCharge,
      platformFee: order.platformFee,
      total: order.total,
      createdById: actorId,
      sourcePlatform: 'OTHER',
      sourceName: order.sourceName,
      // compatible HISTORICAL state: the legacy status / payment status mapped to Bikubuy's vocabulary
      status: order.status,
      paymentStatus: order.paymentStatus,
      importSource: HISTORICAL_IMPORT_SOURCE,
      externalOrderId: extId,
      importBatchId: batch.id,
      importRowId: row.id,
      externalStatus: order.legacyStatus.slice(0, 60),
      externalPaymentStatus: order.legacyPaymentStatus ? order.legacyPaymentStatus.slice(0, 60) : null,
      importedAt: now,
      creationChannel: 'CSV_IMPORT',
      paymentMethodSnapshot: order.paymentMethod,
      couponCodeSnapshot: order.couponCode,
      deliveryZoneNameSnapshot: order.deliveryZoneName,
      // courier columns are DATA ONLY: no courier is called and courierSyncedAt stays NULL
      courierName: order.shipping?.courierName ?? null,
      courierConsignmentId: order.shipping?.consignmentId ?? null,
      trackingNumber: order.shipping?.trackingNumber ?? null,
      trackingUrl: order.shipping?.trackingUrl ?? null,
      courierStatus: order.shipping?.courierStatus ?? null,
      // the ORIGINAL dates
      createdAt: new Date(order.createdAt),
      updatedAt: new Date(order.updatedAt),
      items: {
        create: order.lines.map((l, i) => {
          const m = matches[i];
          const productId = m.kind === 'VARIATION' || m.kind === 'PRODUCT' ? m.productId : placeholderId!;
          return {
            productId,
            productVariationId: m.kind === 'VARIATION' ? m.variationId : null,
            // the legacy name / SKU / price are the history; today's catalogue values are never substituted
            productNameSnapshot: l.name,
            skuSnapshot: l.legacySku,
            unitPrice: l.unitPrice,
            quantity: l.quantity,
            lineTotal: l.lineTotal,
            variationLabelSnapshot: l.variationLabel,
          };
        }),
      },
      ...(order.policy.recordPayments && order.payments.length > 0
        ? {
            payments: {
              create: order.payments.map((p, i) => ({
                gateway: p.method!,
                amount: p.amount,
                status: p.status,
                createdAt: new Date(p.paidAt!), // the uploaded payment date; never substituted
                source: 'HISTORICAL_IMPORT',
                recordedById: actorId,
                idempotencyKey: idemKey(order.policy.sourceKey, order.legacyOrderId, i),
                // no gateway call ever happens: this is a record of what the legacy system reported
                rawResponse: { historicalImport: true, source: HISTORICAL_IMPORT_SOURCE, legacyPaymentId: p.legacyId, reference: p.txnRef },
              })),
            },
          }
        : {}),
    },
    select: { id: true },
  });

  await db.orderImportRow.update({
    where: { id: row.id },
    data: { status: 'IMPORTED', orderId: created.id, errors: deps.dbNull, processedAt: new Date() },
  });

  // ORDER HISTORY: the IMPORTED event commits with the order; its dedupeKey is the import row, so a replay can never record it twice.
  await deps.recordEvent(db, {
    orderId: created.id,
    orderNumber: order.orderNumber,
    type: 'IMPORTED',
    actorType: 'IMPORT',
    actorId,
    channel: 'CSV_IMPORT',
    toStatus: order.status,
    toPaymentStatus: order.paymentStatus,
    note: 'Historical order imported from a legacy system',
    metadata: {
      kind: 'HISTORICAL',
      source: HISTORICAL_IMPORT_SOURCE,
      legacyOrderId: order.legacyOrderId,
      legacyOrderNumber: order.legacyOrderNumber,
      legacyStatus: order.legacyStatus,
      legacyPaymentStatus: order.legacyPaymentStatus,
      legacyCustomerId: order.customer.legacyId,
      originalDate: order.createdAt,
      batchId: batch.id,
      rowId: row.id,
      stock: 'NEUTRAL_IMPORTED',
      paymentLedger: order.policy.recordPayments && order.payments.length > 0 ? 'RECORDED' : 'NOT_RECORDED',
      legacyPayments: order.payments.slice(0, 10).map((p) => ({ id: p.legacyId, method: p.method, amount: p.amount, status: p.status })),
      warnings: warnings.map((w) => w.code),
    },
    dedupeKey: `hist-import:${row.id}:created`,
  });

  return { created: true, orderId: created.id as string, orderNumber: order.orderNumber, warnings };
}

/** Preview-time duplicate check for many orders at once: legacy references (source + id) and order numbers already in use. */
export async function findExistingHistorical(
  db: Db,
  sourceKey: string,
  orders: { legacyOrderId: string; orderNumber: string }[],
): Promise<{ byLegacyId: Map<string, string>; numbersTaken: Map<string, string> }> {
  const byLegacyId = new Map<string, string>();
  const numbersTaken = new Map<string, string>();
  for (let i = 0; i < orders.length; i += 500) {
    const part = orders.slice(i, i + 500);
    const hits: { orderNumber: string; importSource: string | null; externalOrderId: string | null }[] = await db.order.findMany({
      where: {
        OR: [
          { importSource: HISTORICAL_IMPORT_SOURCE, externalOrderId: { in: part.map((o) => historicalExternalId(sourceKey, o.legacyOrderId)) } },
          // orders written by the first 08A build (legacy-<key>, <legacy id>): reported as duplicates, never touched
          { importSource: `${LEGACY_COMPAT_SOURCE_PREFIX}${sourceKey}`, externalOrderId: { in: part.map((o) => o.legacyOrderId) } },
          { orderNumber: { in: part.map((o) => o.orderNumber), mode: 'insensitive' } },
        ],
      },
      select: { orderNumber: true, importSource: true, externalOrderId: true },
    });
    for (const h of hits) {
      if (h.externalOrderId) {
        const prefix = `${sourceKey}:`;
        if (h.importSource === HISTORICAL_IMPORT_SOURCE && h.externalOrderId.startsWith(prefix)) byLegacyId.set(h.externalOrderId.slice(prefix.length), h.orderNumber);
        else if (h.importSource === `${LEGACY_COMPAT_SOURCE_PREFIX}${sourceKey}`) byLegacyId.set(h.externalOrderId, h.orderNumber);
      }
      numbersTaken.set(h.orderNumber.toLowerCase(), h.orderNumber);
    }
  }
  return { byLegacyId, numbersTaken };
}
