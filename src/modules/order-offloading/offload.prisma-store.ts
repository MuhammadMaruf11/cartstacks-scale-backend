// Prisma implementation of the OffloadStore / OffloadTx ports (PHASE 11EH). Thin by design: every decision lives in the
// pure modules; this file only reads, locks and writes. Each removal / restore runs in its OWN interactive transaction
// that first takes a row lock on the order (SELECT ... FOR UPDATE), the same technique the payment ledger uses.
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../../prisma/prisma.service';
import type { EntryRecord, OffloadStore, OffloadTx, OrderFacts, PackageRecord, RunRecord } from './offload.engine';
import type { OrderBundle } from './offload.package';
import type { RestoreLookups, RestorePlan } from './offload.restore-plan';
import { TERMINAL_STATUSES, toJsonSafe, type Rec } from './offload.util';

type Db = PrismaService | Prisma.TransactionClient;

// ---- column metadata from Prisma's own data model: no hand-kept list of date / json columns to drift -------------------
const META = new Map<string, { dates: Set<string>; jsons: Set<string>; bigints: Set<string> }>();
function meta(model: string) {
  let m = META.get(model);
  if (!m) {
    const def = Prisma.dmmf.datamodel.models.find((x) => x.name === model);
    m = { dates: new Set(), jsons: new Set(), bigints: new Set() };
    for (const f of def?.fields ?? []) {
      if (f.kind !== 'scalar') continue;
      if (f.type === 'DateTime') m.dates.add(f.name);
      else if (f.type === 'Json') m.jsons.add(f.name);
      else if (f.type === 'BigInt') m.bigints.add(f.name);
    }
    META.set(model, m);
  }
  return m;
}
/** Packaged JSON row -> data accepted by prisma.create: ISO strings back to Date, JSON null omitted, decimals stay strings. */
export function reviveRow(model: string, row: Rec, overrides: Rec = {}): Rec {
  const m = meta(model);
  const out: Rec = {};
  for (const [k, v] of Object.entries(row)) {
    if (v === null || v === undefined) {
      if (!m.jsons.has(k)) out[k] = null; // JSON null is simply omitted (column is NULL by default)
      continue;
    }
    out[k] = m.dates.has(k) ? new Date(v as string) : m.bigints.has(k) ? BigInt(v as string) : v;
  }
  return { ...out, ...overrides };
}

const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

function toPackage(r: any): PackageRecord {
  return {
    id: r.id, code: r.code, status: r.status, trigger: r.trigger, storageKey: r.storageKey, sizeBytes: num(r.sizeBytes), sha256: r.sha256,
    orderCount: r.orderCount, itemCount: r.itemCount, paymentCount: r.paymentCount, eventCount: r.eventCount, dateFrom: iso(r.dateFrom), dateTo: iso(r.dateTo),
    createdById: r.createdById, createdAt: r.createdAt, finishedAt: r.finishedAt, verifiedAt: r.verifiedAt, offloadedAt: r.offloadedAt, error: r.error,
  };
}
function toEntry(r: any): EntryRecord {
  return {
    packageId: r.packageId, orderId: r.orderId, orderNumber: r.orderNumber, status: r.status, coreSha256: r.coreSha256, itemCount: r.itemCount,
    total: String(r.total), orderStatus: r.orderStatus, platformKey: r.platformKey, orderCreatedAt: r.orderCreatedAt.toISOString(),
    offloadedAt: r.offloadedAt, restoredAt: r.restoredAt, restoredById: r.restoredById, note: r.note,
  };
}

const FACT_SELECT = {
  id: true, orderNumber: true, status: true, paymentStatus: true, failedDeliveryStatus: true, deletedAt: true, offloadedAt: true, offloadPackageId: true,
  createdAt: true, updatedAt: true, importSource: true, importBatchId: true, _count: { select: { items: true } },
} as const;

async function factsFor(db: Db, rows: any[]): Promise<Map<string, OrderFacts>> {
  const batchIds = [...new Set(rows.map((r) => r.importBatchId).filter(Boolean))] as string[];
  const ids = rows.map((r) => r.id as string);
  const [activeBatches, activeBulk] = await Promise.all([
    batchIds.length ? db.orderImportBatch.findMany({ where: { id: { in: batchIds }, status: 'PROCESSING' }, select: { id: true } }) : Promise.resolve([]),
    ids.length ? db.orderBulkOrder.findMany({ where: { orderId: { in: ids }, status: 'PROCESSING' }, select: { orderId: true } }) : Promise.resolve([]),
  ]);
  const ab = new Set(activeBatches.map((b) => b.id));
  const bo = new Set(activeBulk.map((b) => b.orderId));
  return new Map(
    rows.map((r) => [
      r.id as string,
      {
        id: r.id, orderNumber: r.orderNumber, status: r.status, paymentStatus: r.paymentStatus, failedDeliveryStatus: r.failedDeliveryStatus,
        deletedAt: r.deletedAt, offloadedAt: r.offloadedAt, offloadPackageId: r.offloadPackageId, createdAt: r.createdAt, updatedAt: r.updatedAt,
        importSource: r.importSource, importBatchActive: !!r.importBatchId && ab.has(r.importBatchId), bulkJobActive: bo.has(r.id), itemCount: r._count.items,
      } as OrderFacts,
    ]),
  );
}

async function loadCoreFrom(db: Db, orderId: string) {
  const [order, items, payments, invoice] = await Promise.all([
    db.order.findUniqueOrThrow({ where: { id: orderId } }),
    db.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' } }),
    db.payment.findMany({ where: { orderId }, orderBy: { id: 'asc' } }),
    db.invoice.findUnique({ where: { orderId } }),
  ]);
  return { order: toJsonSafe(order) as Rec, items: toJsonSafe(items) as Rec[], payments: toJsonSafe(payments) as Rec[], invoice: toJsonSafe(invoice) as Rec | null };
}

export class PrismaOffloadStore implements OffloadStore {
  private readonly prisma: PrismaService;
  constructor(prisma: PrismaService) {
    this.prisma = prisma;
  }

  async loadFacts(orderIds: string[]) {
    const rows = await this.prisma.order.findMany({ where: { id: { in: orderIds } }, select: FACT_SELECT });
    return factsFor(this.prisma, rows);
  }

  async findAutoCandidates(cutoff: Date, limit: number) {
    const rows = await this.prisma.order.findMany({
      where: { deletedAt: null, offloadedAt: null, status: { in: [...TERMINAL_STATUSES] as any }, createdAt: { lt: cutoff }, updatedAt: { lt: cutoff } },
      orderBy: { createdAt: 'asc' },
      take: limit,
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  /** Everything about the orders, as plain JSON. Read-only; consistent per call because it is one read of each table. */
  async loadBundles(orderIds: string[]): Promise<OrderBundle[]> {
    const p = this.prisma;
    const inIds = { in: orderIds };
    const [orders, items, payments, invoices, events, ledger, reviews, audits] = await Promise.all([
      p.order.findMany({ where: { id: inIds } }),
      p.orderItem.findMany({ where: { orderId: inIds }, orderBy: { id: 'asc' } }),
      p.payment.findMany({ where: { orderId: inIds }, orderBy: { id: 'asc' } }),
      p.invoice.findMany({ where: { orderId: inIds } }),
      p.orderEvent.findMany({ where: { orderId: inIds }, orderBy: { createdAt: 'asc' } }),
      p.stockLedger.findMany({ where: { refOrderId: inIds } }),
      p.review.findMany({ where: { orderId: inIds }, select: { id: true, orderId: true, productId: true, customerId: true, rating: true, createdAt: true } }),
      p.auditLog.findMany({ where: { module: 'orders', entityId: inIds }, orderBy: { createdAt: 'asc' } }),
    ]);
    const uniq = (xs: (string | null | undefined)[]) => [...new Set(xs.filter(Boolean) as string[])];
    const [users, platforms, stores, coupons, zones, products, variations] = await Promise.all([
      p.user.findMany({ where: { id: { in: uniq(orders.map((o) => o.customerId)) } }, select: { id: true, name: true, email: true, phone: true, address: true } }),
      p.orderPlatform.findMany({ where: { id: { in: uniq(orders.map((o) => o.platformId)) } } }),
      p.store.findMany({ where: { id: { in: uniq(orders.map((o) => o.storeId)) } }, select: { id: true, name: true, slug: true } }),
      p.coupon.findMany({ where: { id: { in: uniq(orders.map((o) => o.couponId)) } }, select: { id: true, code: true, discountType: true, discountValue: true } }),
      p.deliveryCharge.findMany({ where: { id: { in: uniq(orders.map((o) => o.deliveryZoneId)) } }, select: { id: true, zoneName: true } }),
      p.product.findMany({ where: { id: { in: uniq(items.map((i) => i.productId)) } }, select: { id: true, name: true, slug: true, sku: true } }),
      p.productVariation.findMany({ where: { id: { in: uniq(items.map((i) => i.productVariationId)) } }, select: { id: true, sku: true, productId: true } }),
    ]);
    const byId = <T extends { id: string }>(xs: T[]) => new Map(xs.map((x) => [x.id, toJsonSafe(x) as Rec]));
    const U = byId(users), PL = byId(platforms), S = byId(stores), C = byId(coupons), Z = byId(zones), PR = byId(products), V = byId(variations);
    const group = <T extends Rec>(xs: T[], key: string) => {
      const m = new Map<string, Rec[]>();
      for (const x of xs) {
        const k = x[key] as string;
        (m.get(k) ?? m.set(k, []).get(k)!).push(toJsonSafe(x));
      }
      return m;
    };
    const gItems = group(items, 'orderId'), gPay = group(payments, 'orderId'), gEv = group(events, 'orderId'), gLed = group(ledger, 'refOrderId');
    const gRev = group(reviews, 'orderId'), gAud = group(audits, 'entityId');
    const inv = new Map(invoices.map((i) => [i.orderId, toJsonSafe(i) as Rec]));
    return orders.map((o) => {
      const its = gItems.get(o.id) ?? [];
      return {
        order: toJsonSafe(o) as Rec,
        items: its,
        payments: gPay.get(o.id) ?? [],
        invoice: inv.get(o.id) ?? null,
        events: gEv.get(o.id) ?? [],
        customer: (o.customerId && U.get(o.customerId)) || null,
        platform: (o.platformId && PL.get(o.platformId)) || null,
        store: (o.storeId && S.get(o.storeId)) || null,
        coupon: (o.couponId && C.get(o.couponId)) || null,
        deliveryZone: (o.deliveryZoneId && Z.get(o.deliveryZoneId)) || null,
        productRefs: [...new Set(its.map((i) => i.productId as string))].map((id) => PR.get(id)).filter(Boolean) as Rec[],
        variationRefs: [...new Set(its.map((i) => i.productVariationId as string | null).filter(Boolean) as string[])].map((id) => V.get(id)).filter(Boolean) as Rec[],
        stockLedger: gLed.get(o.id) ?? [],
        reviews: gRev.get(o.id) ?? [],
        auditLogs: gAud.get(o.id) ?? [],
      };
    });
  }

  /** Live, not-yet-offloaded orders for the manual selection screen, each with facts for the eligibility verdict. */
  async listOrdersPage(q: { page: number; limit: number; status?: string; search?: string; olderThan?: Date }) {
    const where: Prisma.OrderWhereInput = { deletedAt: null, offloadedAt: null };
    if (q.status) where.status = q.status as any;
    if (q.olderThan) where.createdAt = { lt: q.olderThan };
    const term = q.search?.trim();
    if (term) {
      where.OR = [
        { orderNumber: { contains: term, mode: 'insensitive' } },
        { customerName: { contains: term, mode: 'insensitive' } },
        { customerPhone: { contains: term } },
        { platformOrderId: { contains: term, mode: 'insensitive' } },
      ];
    }
    const [total, rows] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where, orderBy: { createdAt: 'asc' }, skip: (q.page - 1) * q.limit, take: q.limit,
        select: { ...FACT_SELECT, total: true, customerName: true, sourcePlatform: true },
      }),
    ]);
    const facts = await factsFor(this.prisma, rows);
    return {
      total,
      rows: rows.map((r) => ({ facts: facts.get(r.id)!, total: String(r.total), customerName: r.customerName, platform: r.importSource ?? r.sourcePlatform ?? null })),
    };
  }

  /** Marks packages stuck in BUILDING (a crashed run) as FAILED. Source data was never touched at that stage. */
  async failStaleBuilding(olderThan: Date, excludeIds: string[] = []) {
    const stale = await this.prisma.orderOffloadPackage.findMany({ where: { status: 'BUILDING', createdAt: { lt: olderThan }, ...(excludeIds.length ? { id: { notIn: excludeIds } } : {}) }, select: { id: true, storageKey: true } });
    if (stale.length) {
      await this.prisma.orderOffloadPackage.updateMany({
        where: { id: { in: stale.map((x) => x.id) }, status: 'BUILDING' },
        data: { status: 'FAILED', error: 'The run was interrupted before the package was completed. No order data was changed.', finishedAt: new Date() },
      });
    }
    return stale;
  }

  async listFailedWithKeys(limit: number) {
    const rows = await this.prisma.orderOffloadPackage.findMany({ where: { status: 'FAILED', storageKey: { not: null } }, orderBy: { createdAt: 'desc' }, take: limit, select: { id: true, storageKey: true } });
    return rows.map((r) => ({ id: r.id, storageKey: r.storageKey as string }));
  }

  async keyUsedByOther(storageKey: string, exceptId: string) {
    return (await this.prisma.orderOffloadPackage.count({ where: { storageKey, id: { not: exceptId }, status: { not: 'FAILED' } } })) > 0;
  }

  async listPackages(q: { page: number; limit: number; status?: string; search?: string }) {
    const where: Prisma.OrderOffloadPackageWhereInput = {};
    if (q.status) where.status = q.status as any;
    const term = q.search?.trim();
    if (term) where.OR = [{ code: { contains: term, mode: 'insensitive' } }, { entries: { some: { orderNumber: { contains: term, mode: 'insensitive' } } } }];
    const [total, rows] = await Promise.all([
      this.prisma.orderOffloadPackage.count({ where }),
      this.prisma.orderOffloadPackage.findMany({ where, orderBy: { createdAt: 'desc' }, skip: (q.page - 1) * q.limit, take: q.limit }),
    ]);
    return { total, rows: rows.map(toPackage) };
  }

  async listRuns(limit: number) {
    return this.prisma.orderOffloadRun.findMany({ orderBy: { finishedAt: 'desc' }, take: limit });
  }

  async statusCounts() {
    const g = await this.prisma.orderOffloadPackage.groupBy({ by: ['status'], _count: { _all: true } });
    const off = await this.prisma.order.count({ where: { offloadedAt: { not: null } } });
    return { packages: Object.fromEntries(g.map((x) => [x.status, x._count._all])), offloadedOrders: off };
  }

  // ---- index tables --------------------------------------------------------------------------------------------------
  async createPackage(r: PackageRecord) {
    await this.prisma.orderOffloadPackage.create({
      data: {
        id: r.id, code: r.code, status: r.status as any, trigger: r.trigger as any, storageKey: r.storageKey, orderCount: r.orderCount, createdById: r.createdById, createdAt: r.createdAt,
      },
    });
  }
  async updatePackage(id: string, patch: Partial<PackageRecord>) {
    const d: Rec = { ...patch };
    delete d.id;
    delete d.code;
    if (d.sizeBytes !== undefined && d.sizeBytes !== null) d.sizeBytes = BigInt(d.sizeBytes);
    for (const k of ['dateFrom', 'dateTo']) if (typeof d[k] === 'string') d[k] = new Date(d[k]);
    await this.prisma.orderOffloadPackage.update({ where: { id }, data: d });
  }
  async getPackage(id: string) {
    const r = await this.prisma.orderOffloadPackage.findUnique({ where: { id } });
    return r ? toPackage(r) : null;
  }
  async createEntries(rows: EntryRecord[]) {
    await this.prisma.orderOffloadEntry.createMany({ data: rows.map((e) => ({ ...e, status: e.status as any, total: e.total, orderCreatedAt: new Date(e.orderCreatedAt) })) });
  }
  async listEntries(packageId: string) {
    const rows = await this.prisma.orderOffloadEntry.findMany({ where: { packageId }, orderBy: { orderNumber: 'asc' } });
    return rows.map(toEntry);
  }
  async patchEntry(packageId: string, orderId: string, patch: Partial<Pick<EntryRecord, 'status' | 'note'>>) {
    await this.prisma.orderOffloadEntry.update({ where: { packageId_orderId: { packageId, orderId } }, data: patch as any });
  }
  async recordRun(run: RunRecord) {
    await this.prisma.orderOffloadRun.create({
      data: { kind: run.kind as any, trigger: run.trigger as any, actorId: run.actorId, packageId: run.packageId, status: run.status as any, requested: run.requested, succeeded: run.succeeded, skipped: run.skipped, failed: run.failed, result: run.result as any, startedAt: run.startedAt },
    });
  }

  // ---- transactions --------------------------------------------------------------------------------------------------
  transaction<T>(fn: (tx: OffloadTx) => Promise<T>): Promise<T> {
    return this.prisma.$transaction(async (db) => fn(new PrismaOffloadTx(db)), { timeout: 60_000, maxWait: 15_000 });
  }
}

class PrismaOffloadTx implements OffloadTx {
  private readonly db: Prisma.TransactionClient;
  constructor(db: Prisma.TransactionClient) {
    this.db = db;
  }

  async lockOrder(orderId: string): Promise<OrderFacts | null> {
    const locked = await this.db.$queryRaw<{ id: string }[]>`SELECT "id" FROM "orders" WHERE "id" = ${orderId} FOR UPDATE`;
    if (locked.length === 0) return null;
    const row = await this.db.order.findUnique({ where: { id: orderId }, select: FACT_SELECT });
    if (!row) return null;
    return (await factsFor(this.db, [row])).get(orderId) ?? null;
  }

  loadCore(orderId: string) {
    return loadCoreFrom(this.db, orderId);
  }

  async trim(orderId: string, ctx: { packageId: string; packageCode: string; actorId: string | null; now: Date }) {
    const order = await this.db.order.findUniqueOrThrow({ where: { id: orderId }, select: { orderNumber: true, status: true, creationChannel: true } });
    await this.db.orderItem.deleteMany({ where: { orderId } });
    await this.db.order.update({ where: { id: orderId }, data: { shippingAddressSnapshot: Prisma.DbNull, offloadedAt: ctx.now, offloadPackageId: ctx.packageId } });
    await this.db.orderEvent.create({
      data: {
        orderId, orderNumberSnapshot: order.orderNumber, type: 'OFFLOADED', actorType: ctx.actorId ? 'ADMIN' : 'SYSTEM', actorId: ctx.actorId,
        note: `Items moved to package ${ctx.packageCode}`, channel: order.creationChannel, metadata: { packageId: ctx.packageId, packageCode: ctx.packageCode, source: { via: 'OFFLOAD', runId: ctx.packageId }, fromStatus: order.status }, dedupeKey: `offload:${ctx.packageId}:${orderId}`,
      },
    });
  }

  async getEntry(packageId: string, orderId: string) {
    const r = await this.db.orderOffloadEntry.findUnique({ where: { packageId_orderId: { packageId, orderId } } });
    return r ? toEntry(r) : null;
  }
  async patchEntry(packageId: string, orderId: string, patch: Partial<Pick<EntryRecord, 'status' | 'offloadedAt' | 'restoredAt' | 'restoredById' | 'note'>>) {
    await this.db.orderOffloadEntry.update({ where: { packageId_orderId: { packageId, orderId } }, data: patch as any });
  }

  async restoreLookups(bundle: OrderBundle, orderRowExists: boolean): Promise<RestoreLookups> {
    const o = bundle.order;
    const uniq = (xs: (string | null | undefined)[]) => [...new Set(xs.filter(Boolean) as string[])];
    const ids = (rows: { id: string }[]) => new Set(rows.map((r) => r.id));
    const [products, variations, campaigns, users, platforms, stores, coupons, zones] = await Promise.all([
      this.db.product.findMany({ where: { id: { in: uniq(bundle.items.map((i) => i.productId)) } }, select: { id: true } }),
      this.db.productVariation.findMany({ where: { id: { in: uniq(bundle.items.map((i) => i.productVariationId)) } }, select: { id: true } }),
      this.db.campaign.findMany({ where: { id: { in: uniq(bundle.items.map((i) => i.campaignId)) } }, select: { id: true } }),
      this.db.user.findMany({ where: { id: { in: uniq([o.customerId, o.createdById]) } }, select: { id: true } }),
      this.db.orderPlatform.findMany({ where: { id: { in: uniq([o.platformId]) } }, select: { id: true } }),
      this.db.store.findMany({ where: { id: { in: uniq([o.storeId]) } }, select: { id: true } }),
      this.db.coupon.findMany({ where: { id: { in: uniq([o.couponId]) } }, select: { id: true } }),
      this.db.deliveryCharge.findMany({ where: { id: { in: uniq([o.deliveryZoneId]) } }, select: { id: true } }),
    ]);
    const platformKeys = new Set<string>();
    if (bundle.platform?.key) {
      const k = await this.db.orderPlatform.findUnique({ where: { key: bundle.platform.key }, select: { key: true } });
      if (k) platformKeys.add(k.key);
    }
    const conflicts: { code: string; message: string }[] = [];
    if (!orderRowExists) {
      const or: Prisma.OrderWhereInput[] = [{ orderNumber: o.orderNumber }];
      if (o.platformId && o.platformOrderId) or.push({ platformId: o.platformId, platformOrderId: o.platformOrderId });
      if (o.importSource && o.externalOrderId) or.push({ importSource: o.importSource, externalOrderId: o.externalOrderId });
      if (o.idempotencyKey) or.push({ idempotencyKey: o.idempotencyKey });
      const clash = await this.db.order.findMany({ where: { OR: or, NOT: { id: o.id } }, select: { orderNumber: true, platformOrderId: true } });
      for (const c of clash) {
        conflicts.push({ code: c.orderNumber === o.orderNumber ? 'ORDER_NUMBER_TAKEN' : 'IDENTIFIER_TAKEN', message: `Another order (${c.orderNumber}) already uses this order's number or external identifier; the order was not restored.` });
      }
    }
    return { products: ids(products), variations: ids(variations), campaigns: ids(campaigns), users: ids(users), platforms: ids(platforms), platformKeys, stores: ids(stores), coupons: ids(coupons), zones: ids(zones), conflicts };
  }

  async applyRestore(bundle: OrderBundle, plan: RestorePlan, ctx: { packageId: string; packageCode: string; actorId: string | null; now: Date }) {
    const o = bundle.order;
    if (plan.mode === 'RECREATE') {
      if (plan.recreatePlatform && bundle.platform) await this.db.orderPlatform.create({ data: reviveRow('OrderPlatform', bundle.platform) as any });
      const nulls: Rec = {};
      for (const col of plan.nullOrderRefs) nulls[col] = null;
      await this.db.order.create({ data: reviveRow('Order', o, { ...nulls, offloadedAt: null, offloadPackageId: null }) as any });
      if (bundle.payments.length) await this.db.payment.createMany({ data: bundle.payments.map((p) => reviveRow('Payment', p)) as any, skipDuplicates: true });
      if (bundle.invoice) await this.db.invoice.createMany({ data: [reviveRow('Invoice', bundle.invoice)] as any, skipDuplicates: true });
      if (bundle.events.length) await this.db.orderEvent.createMany({ data: bundle.events.map((e) => reviveRow('OrderEvent', e)) as any, skipDuplicates: true });
    }
    const nullVar = new Set(plan.nullVariationItems);
    const nullCamp = new Set(plan.nullCampaignItems);
    if (bundle.items.length) {
      await this.db.orderItem.createMany({
        data: bundle.items.map((i) => reviveRow('OrderItem', i, { ...(nullVar.has(i.id) ? { productVariationId: null } : {}), ...(nullCamp.has(i.id) ? { campaignId: null } : {}) })) as any,
      });
    }
    // address snapshot back; clear the offload markers (FILL_STUB) — a RECREATE already wrote them as NULL
    const snap = o.shippingAddressSnapshot;
    await this.db.order.update({
      where: { id: o.id },
      data: { shippingAddressSnapshot: snap === null || snap === undefined ? Prisma.DbNull : snap, offloadedAt: null, offloadPackageId: null },
    });
    await this.db.orderEvent.create({
      data: {
        orderId: o.id, orderNumberSnapshot: o.orderNumber, type: 'OFFLOAD_RESTORED', actorType: ctx.actorId ? 'ADMIN' : 'SYSTEM', actorId: ctx.actorId,
        note: `Items restored from package ${ctx.packageCode}`, channel: (o as any).creationChannel ?? null, metadata: { packageId: ctx.packageId, packageCode: ctx.packageCode, mode: plan.mode, source: { via: 'OFFLOAD', runId: ctx.packageId } }, dedupeKey: `offload-restore:${ctx.packageId}:${o.id}`,
      },
    });
  }
}
