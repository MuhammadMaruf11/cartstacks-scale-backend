/* eslint-disable @typescript-eslint/no-explicit-any */
// PHASE 11EK - CSV bulk order PLANNING, extracted from OrderBulkCsvService unchanged so that it is pure (no Nest, no Prisma,
// no I/O) and therefore runnable under plain Node. The service loads the database facts (platforms, existing orders,
// variations) and hands them to planAll(); this is the ONE code path that decides whether a CSV order is valid, for the
// preview, for a re-validation after edits and for the check made again right before an order is executed. The sample file,
// the template and the unit tests all run through exactly this code.
import { resolveOrderIdentity } from '../platform/order-platform.util';
import { classifyOrderKind, thirdPartyMoneyEditBlocker } from '../crud/order-crud.util';
import { buildSkuIndex, distinctImportSkus, lineSkuProblem, skuProblemMessage } from '../import/order-import-sku.util';
import { receiptBlockedMessage } from '../../payments/payment-ledger.util';
import { ALLOWED_STATUS_TRANSITIONS } from '../order-stock-policy.util';
import { STATUS_PERMISSION } from '../order-status-permission';
import {
  BIKUBUY_KEY,
  diffUpdate,
  finalMoney,
  formatCents,
  moneyProblems,
  skuKey,
} from './order-bulk-csv.util';
import type { BulkError, OrderChange, ParsedOrder, ResolvedLine, SampleVariation, UpdateDiff } from './order-bulk-csv.util';

export const BULK_PERMISSION = 'orders.import';

export interface Planned {
  order: ParsedOrder;
  status: 'VALID' | 'INVALID' | 'UNCHANGED';
  errors: BulkError[];
  warnings: string[];
  summary: Record<string, unknown>;
  changes: OrderChange[];
  live: any | null;
  resolved: ResolvedLine[] | null;
  variations: Map<string, any>;
  diff: UpdateDiff | null;
}

export interface PlanCtx {
  perms: Set<string>;
  platformsByKey: Map<string, { id: string; key: string; name: string }>;
  byIdentity: Map<string, any>;
  byNumber: Map<string, any>;
  skuIndex: ReturnType<typeof buildSkuIndex<any>>;
  labels: Map<string, string>;
}

const norm = (s: string) => s.toLowerCase().replace(/\s*\/\s*/g, ' / ').replace(/\s+/g, ' ').trim();
const num = (d: unknown): number => Math.round(Number(d ?? 0) * 100);

/** Indexes the existing orders the file points at (the same maps the service builds from its database read). */
export function indexExistingOrders(found: any[]): { byIdentity: Map<string, any>; byNumber: Map<string, any> } {
  const byIdentity = new Map<string, any>();
  const byNumber = new Map<string, any>();
  for (const o of found) {
    const id = resolveOrderIdentity(o as any);
    byIdentity.set(`${id.platformKey}\u0000${id.platformOrderId}`, o);
    byNumber.set(String(o.orderNumber).toLowerCase(), o);
  }
  return { byIdentity, byNumber };
}

export function liveState(live: any) {
  return {
    customerName: live.customerName, customerPhone: live.customerPhone, customerEmail: live.customerEmail ?? null,
    shippingAddress: live.shippingAddress, status: live.status, paymentStatus: live.paymentStatus,
    paymentMethod: live.paymentMethodSnapshot ?? null, discountCents: num(live.discountAmount), deliveryCents: num(live.deliveryCharge),
    platformFeeCents: num(live.platformFee), totalCents: num(live.total),
    items: (live.items ?? []).map((i: any) => ({ variationId: i.productVariationId, quantity: i.quantity, unitPriceCents: num(i.unitPrice) })),
  };
}

/** Pure given `ctx`: one order -> its problems (row + column + reason), warnings and the preview of what it would do. */
export function planOne(o: ParsedOrder, ctx: PlanCtx): Planned {
  const errors: BulkError[] = [...o.errors];
  const warnings: string[] = [];
  const first = o.rows[0];
  const err = (row: number, field: string, message: string) => errors.push({ row, field, message });
  const need = (key: string) => {
    if (!ctx.perms.has(key)) err(first, 'operation', `You do not have the "${key}" permission needed for this row`);
  };
  const p: Planned = { order: o, status: 'VALID', errors, warnings, summary: {}, changes: [], live: null, resolved: null, variations: new Map(), diff: null };
  p.summary = { itemCount: o.lines.length };

  const resolveLines = (): ResolvedLine[] | null => {
    const before = errors.length;
    const out: ResolvedLine[] = [];
    const seen = new Map<string, number>();
    for (const l of o.lines) {
      const prob = lineSkuProblem(l.sku, ctx.skuIndex);
      if (prob) {
        err(l.row, 'sku', skuProblemMessage(prob));
        continue;
      }
      const v: any = ctx.skuIndex.byKey.get(skuKey(l.sku));
      if (l.variation) {
        const actual = ctx.labels.get(v.id) ?? '';
        if (norm(actual) !== norm(l.variation)) {
          err(l.row, 'variation', `variation "${l.variation.slice(0, 60)}" does not match SKU "${l.sku.slice(0, 40)}" (its variation is "${actual || 'none'}")`);
          continue;
        }
      }
      const prev = seen.get(v.id);
      if (prev !== undefined) {
        err(l.row, 'sku', `this SKU is the same variation as the SKU on row ${prev}: combine the quantities`);
        continue;
      }
      seen.set(v.id, l.row);
      p.variations.set(v.id, v);
      out.push({ variationId: v.id, quantity: l.quantity, unitPriceCents: l.unitPriceCents });
    }
    return errors.length === before ? out : null;
  };

  if (o.operation === 'CREATE') {
    need(BULK_PERMISSION);
    const target = o.status ?? 'PENDING';
    if (target !== 'PENDING') {
      const perm = (STATUS_PERMISSION as Record<string, string>)[target] ?? 'orders.process';
      if (!ctx.perms.has(perm)) err(first, 'status', `You do not have the "${perm}" permission needed to create an order as ${target}`);
    }
    if (o.paymentStatus && o.paymentStatus !== 'UNPAID') {
      const blocked = receiptBlockedMessage(target, o.paymentStatus);
      if (blocked) err(first, 'payment_status', blocked);
      if (!ctx.perms.has('orders.update') && !ctx.perms.has('orders.deliver')) {
        err(first, 'payment_status', 'You do not have permission to record a payment ("orders.update" or "orders.deliver")');
      }
    }
    if (o.platformKey && o.platformKey !== BIKUBUY_KEY && o.platformOrderId) {
      const dup = ctx.byIdentity.get(`${o.platformKey}\u0000${o.platformOrderId}`);
      if (dup) err(first, 'platform_order_id', `Already exists as order ${dup.orderNumber}${dup.deletedAt ? ' (deleted)' : ''}: this platform order id is already recorded`);
      if (!ctx.platformsByKey.has(o.platformKey)) warnings.push(`Platform "${o.platformName}" is new and will be created`);
    }
    p.resolved = resolveLines();
    if (p.resolved) {
      const m = finalMoney({ discountCents: 0, deliveryCents: 0, platformFeeCents: o.platformFeeCents ?? 0 }, { discountCents: o.discountCents, deliveryCents: o.deliveryCents }, p.resolved);
      p.summary = { itemCount: p.resolved.length, subtotal: formatCents(m.subtotalCents), total: formatCents(m.totalCents), status: target, paymentStatus: o.paymentStatus ?? 'UNPAID' };
    }
  } else if (o.operation === 'UPDATE' || o.operation === 'DELETE') {
    const live = findLive(o, ctx, err);
    p.live = live;
    if (live) checkLive(p, o, live, ctx, err, resolveLines);
  } else {
    // operation itself is invalid: already reported by the parser
  }

  p.errors = errors;
  p.status = errors.length ? 'INVALID' : o.operation === 'UPDATE' && p.diff && p.diff.changes.length === 0 ? 'UNCHANGED' : 'VALID';
  if (p.status === 'UNCHANGED') warnings.push('No changes: the order already has these values');
  return p;
}

function findLive(o: ParsedOrder, ctx: PlanCtx, err: (row: number, field: string, msg: string) => void): any | null {
  const first = o.rows[0];
  const byId = o.platformKey !== BIKUBUY_KEY && o.platformOrderId ? ctx.byIdentity.get(`${o.platformKey}\u0000${o.platformOrderId}`) : undefined;
  const byNum = o.orderNumber ? ctx.byNumber.get(o.orderNumber.toLowerCase()) : undefined;
  if (byId && byNum && byId.id !== byNum.id) {
    err(first, 'order_number', `order_number ${o.orderNumber} is a different order from the one platform_order_id points to: they must identify the same order`);
    return null;
  }
  const live = byId ?? byNum;
  if (!o.platformKey || (!o.platformOrderId && !o.orderNumber)) return null; // reported by the parser
  if (!live) {
    err(first, o.identityField, `No order found for ${o.platformName} ${o.identityField === 'order_number' ? 'order number' : 'order id'} "${(o.identityField === 'order_number' ? o.orderNumber : o.platformOrderId) ?? ''}"`);
    return null;
  }
  const id = resolveOrderIdentity(live as any);
  if (id.platformKey !== o.platformKey) {
    err(first, 'platform', `Order ${live.orderNumber} belongs to platform "${id.platformName}", not "${o.platformName}"`);
    return null;
  }
  if (live.deletedAt) {
    err(first, o.identityField, `Order ${live.orderNumber} was deleted and cannot be changed`);
    return null;
  }
  return live;
}

function checkLive(p: Planned, o: ParsedOrder, live: any, ctx: PlanCtx, err: (r: number, f: string, m: string) => void, resolveLines: () => ResolvedLine[] | null) {
  const first = o.rows[0];
  const kind = classifyOrderKind(live);
  const website = kind === 'WEBSITE';
  p.summary = { orderNumber: live.orderNumber, kind, status: live.status };
  const need = (key: string, field = 'operation') => {
    if (!ctx.perms.has(key)) err(first, field, `You do not have the "${key}" permission needed for this row`);
  };

  if (o.operation === 'DELETE') {
    need('orders.delete');
    if (!website) err(first, 'operation', `Order ${live.orderNumber} is a third-party order. Imported orders cannot be deleted (cancel them instead to keep the audit trail)`);
    else if (live.status !== 'CANCELLED') err(first, 'operation', `Order ${live.orderNumber} is ${live.status}. Only cancelled orders can be deleted: cancel it first`);
    return;
  }

  need('orders.update');
  const lv = liveState(live);
  if (o.customerEmail === null) err(first, 'customer_email', 'customer_email cannot be cleared in bulk: edit the order screen');
  if (website) {
    if (o.paymentMethod !== undefined && (o.paymentMethod ?? null) !== lv.paymentMethod) err(first, 'payment_method', 'payment_method cannot be changed on a website order');
    if (o.itemsGiven) err(o.lines[0]?.row ?? first, 'sku', 'Items and prices of a website order cannot be changed in bulk (stock and coupon rules apply): use the order screen');
    if (o.discountCents !== undefined && o.discountCents !== lv.discountCents) err(first, 'discount', 'discount of a website order cannot be changed in bulk: use the order screen');
    if (o.deliveryCents !== undefined && o.deliveryCents !== lv.deliveryCents) err(first, 'delivery_charge', 'delivery_charge of a website order cannot be changed in bulk: use the order screen');
  }
  if (o.platformFeeCents !== undefined && o.platformFeeCents !== lv.platformFeeCents) {
    err(first, 'platform_fee', 'The platform fee of an existing order cannot be changed');
  }

  let resolved: ResolvedLine[] | null = null;
  if (o.itemsGiven && !website) {
    resolved = resolveLines();
  }
  const diff = diffUpdate(lv, o, resolved);
  p.diff = diff;
  p.resolved = resolved;
  p.changes = diff.changes;

  if (diff.moneyFields.length || (o.declaredTotalCents !== undefined && !website)) {
    if (diff.moneyFields.length) {
      need('orders.edit_pricing', diff.moneyFields[0] === 'items' ? 'sku' : diff.moneyFields[0]);
      const blocker = thirdPartyMoneyEditBlocker({
        status: live.status, paymentStatus: live.paymentStatus, hasInvoice: !!live.invoice, paymentCount: live._count?.payments ?? 0,
      });
      if (blocker && !website) err(first, diff.moneyFields[0] === 'items' ? 'sku' : diff.moneyFields[0], blocker);
    }
  }
  // final money (third-party only): the figures the order will have, cross-checked against order_total
  if (!website) {
    const items = resolved ?? lv.items.map((i: any) => ({ quantity: i.quantity, unitPriceCents: i.unitPriceCents }));
    const m = finalMoney(lv, { discountCents: o.discountCents, deliveryCents: o.deliveryCents }, items);
    if (resolved || o.discountCents !== undefined || o.declaredTotalCents !== undefined) {
      const errs = moneyProblems({
        lines: items.map((i: any) => ({ ...i, row: first })), discountCents: m.discountCents, deliveryCents: m.deliveryCents,
        platformFeeCents: m.platformFeeCents, declaredTotalCents: o.declaredTotalCents, discountRow: first, totalRow: first,
      });
      p.errors.push(...errs);
    }
    p.summary = { ...p.summary, itemCount: items.length, subtotal: formatCents(m.subtotalCents), total: formatCents(m.totalCents) };
  } else if (o.declaredTotalCents !== undefined && o.declaredTotalCents !== lv.totalCents) {
    err(first, 'order_total', `order_total ${formatCents(o.declaredTotalCents)} does not match the current total ${formatCents(lv.totalCents)}`);
  }

  // status / payment
  const finalStatus = o.status ?? live.status;
  if (diff.statusChange) {
    const allowed = (ALLOWED_STATUS_TRANSITIONS as Record<string, string[]>)[live.status] ?? [];
    if (!allowed.includes(diff.statusChange.to)) {
      err(first, 'status', `Cannot move an order from ${live.status} to ${diff.statusChange.to}${allowed.length ? ` (allowed: ${allowed.join(', ')})` : ''}`);
    }
    const perm = (STATUS_PERMISSION as Record<string, string>)[diff.statusChange.to] ?? 'orders.process';
    if (!ctx.perms.has(perm)) err(first, 'status', `You do not have the "${perm}" permission needed to move an order to ${diff.statusChange.to}`);
  }
  if (diff.paymentChange) {
    const blocked = receiptBlockedMessage(finalStatus, diff.paymentChange.to);
    if (blocked) err(first, 'payment_status', blocked);
    if (!ctx.perms.has('orders.update') && !ctx.perms.has('orders.deliver')) err(first, 'payment_status', 'You do not have permission to change the payment status');
  }
}




export function planAll(orders: ParsedOrder[], ctx: PlanCtx): Planned[] {
  const planned = orders.map((o) => planOne(o, ctx));
  // two groups that point at the SAME existing order (e.g. one by platform id, one by order number)
  const claimed = new Map<string, number>();
  for (const p of planned) {
    if (!p.live || p.order.operation === 'CREATE') continue;
    const prev = claimed.get(p.live.id);
    if (prev !== undefined) {
      p.errors.push({ row: p.order.rows[0], field: p.order.identityField, message: `This is the same order as the one on row ${prev}: an order can appear only once per file` });
      p.status = 'INVALID';
    } else claimed.set(p.live.id, p.order.rows[0]);
  }
  return planned;
}

/**
 * The catalogue variations the downloadable sample is built from: only SKUs the importer itself resolves (not blank, not
 * ambiguous once letter case is ignored), at most `max`, each with a usable selling price.
 */
export function pickSampleVariations(rows: Array<{ id: string; sku: string | null; price?: unknown; salePrice?: unknown }>, max = 3): SampleVariation[] {
  const wanted = distinctImportSkus(rows.map((r) => r.sku));
  const index = buildSkuIndex(rows as any[], wanted);
  return wanted
    .filter((s) => lineSkuProblem(s, index) === null)
    .slice(0, max)
    .map((sku) => {
      const v: any = index.byKey.get(skuKey(sku));
      const sale = Number(v?.salePrice ?? 0);
      const list = Number(v?.price ?? 0);
      return { sku: String(v?.sku ?? sku), price: sale > 0 ? sale : list > 0 ? list : 0 };
    });
}
