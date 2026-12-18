import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { runWithOrderAudit } from '../order-audit.util';
import { AuditLogService } from '../../rbac/audit-log.service';
import { OrdersService, MAX_PAGE_SIZE } from '../orders.service';
import { OrderCrudService } from '../crud/order-crud.service';
import {
  BulkItemResult,
  BulkResult,
  buildBulkResult,
  dedupeIds,
} from '../../../common/utils/bulk.util';
import { classifyOrderKind, computeTotals, thirdPartyMoneyEditBlocker, ORDER_STATUS_VALUES, PAYMENT_STATUS_VALUES } from '../crud/order-crud.util';
import { receiptBlockedMessage, summarisePayments } from '../../payments/payment-ledger.util';
import { withOrderIdentity } from '../platform/order-platform.util';
import { TEMPLATE_COLUMNS, toCsv } from '../bulk-csv/order-bulk-csv.util';
import { describeBulkFailure } from './bulk-failure';
import {
  BULK_EDIT_MONEY_FIELDS,
  EXPORT_COLUMNS,
  EXPORT_LINE_CAP,
  EXPORT_MAX_FILTER_ROWS,
  EXPORT_MAX_IDS,
  classifyBulkEdit,
  classifyDelete,
  classifyPaymentChange,
  classifyRestore,
  exportFileName,
  orderToExportRows,
  touchesMoney,
  validateBulkEditChanges,
  bulkEditFieldsPresent,
  type BulkEditChanges,
  type StatusVerdict,
} from './order-bulk-actions.util';
import type {
  BulkOrderDeleteDto,
  BulkOrderEditDto,
  BulkOrderExportDto,
  BulkOrderPaymentDto,
  BulkOrderRestoreDto,
} from './dto/order-bulk-actions.dto';

/**
 * PHASE 11EG - bulk order actions beyond the status step: payment, edit (incl. platform assignment), delete, restore, CSV
 * export.
 *
 * PER-ORDER ATOMICITY, PARTIAL SUCCESS - the same strategy as the bulk status action. This service decides nothing about
 * stock or money itself: it classifies each order with the pure rules (order-bulk-actions.util), and then moves it with the
 * SAME single-order service the order screens call (OrdersService.updatePaymentStatus / remove / restore, OrderCrudService
 * .updateThirdParty / updateWebsite / updateWebsiteItems), one order at a time, each in that service's own transaction. So
 * the row lock, compare-and-swap, stock policy, payment ledger, history event and per-action permission are identical to
 * the single-order path, and a stale preview can never cause a wrong write. One order failing never rolls back or blocks the
 * others. Responses carry the order number and a safe reason only - never customer name, phone, address or payment data.
 *
 * Authorization is request-level, server-side, before anything is read or written: orders.bulk_update PLUS the permission of
 * the action itself (the controller enforces it; it is re-checked here so the service is safe from any other entry point).
 */
@Injectable()
export class OrderBulkActionsService {
  private readonly logger = new Logger(OrderBulkActionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly crud: OrderCrudService,
    private readonly permissions: PermissionsService,
    private readonly auditLog: AuditLogService,
  ) {}

  // -------------------------------------------------------------------------------------------------- authorization
  private async need(actorId: string | undefined, key: string, message: string) {
    if (!actorId || !(await this.permissions.userHasPermission(actorId, key))) throw new ForbiddenException(message);
  }
  private needBulk(actorId: string | undefined) {
    return this.need(actorId, 'orders.bulk_update', 'Bulk order actions require the "orders.bulk_update" permission.');
  }

  private uniqueIds(ids: string[]): string[] {
    const { unique } = dedupeIds(ids);
    if (unique.length === 0) throw new BadRequestException('Select at least one order');
    return unique;
  }

  private note(id: string, outcome: BulkItemResult['outcome'], label: string | undefined, reason?: string, from?: string, to?: string): BulkItemResult {
    return { id, ...(label ? { label } : {}), outcome, ...(reason ? { reason } : {}), ...(from !== undefined ? { from } : {}), ...(to !== undefined ? { to } : {}) };
  }

  private verdictToResult(id: string, label: string, v: StatusVerdict, unchangedReason: string, from?: string, to?: string): BulkItemResult | null {
    if (v.kind === 'unchanged') return this.note(id, 'unchanged', label, unchangedReason, from, to);
    if (v.kind === 'skipped') return this.note(id, 'skipped', label, v.reason, from, to);
    return null; // eligible: the caller continues
  }

  // ----------------------------------------------------------------------------------------------------------- payment
  async setPaymentStatus(dto: BulkOrderPaymentDto, actorId: string): Promise<BulkResult> {
    await this.needBulk(actorId);
    // same any-of rule as PATCH /orders/:id/payment-status
    const ok =
      (await this.permissions.userHasPermission(actorId, 'orders.update')) ||
      (await this.permissions.userHasPermission(actorId, 'orders.deliver'));
    if (!ok) throw new ForbiddenException('Changing payment status requires the "orders.update" or "orders.deliver" permission.');

    const dryRun = dto.dryRun === true;
    const unique = this.uniqueIds(dto.ids);
    const rows = await this.prisma.order.findMany({
      where: { id: { in: unique }, deletedAt: null, offloadedAt: null },
      select: {
        id: true, orderNumber: true, status: true, paymentStatus: true, total: true,
        payments: { select: { id: true, status: true, amount: true, gateway: true } },
      },
    });
    const byId = new Map(rows.map((o) => [o.id, o]));

    const results: BulkItemResult[] = [];
    for (const id of unique) {
      const o: any = byId.get(id);
      if (!o) {
        results.push(this.note(id, 'failed', undefined, 'Order not found'));
        continue;
      }
      const derived = summarisePayments(o.payments ?? [], o.total).derivedStatus;
      const v = classifyPaymentChange(
        { orderStatus: o.status, paymentStatus: o.paymentStatus, derivedStatus: derived, receiptBlocked: receiptBlockedMessage(o.status, dto.status) },
        dto.status,
      );
      const done = this.verdictToResult(id, o.orderNumber, v, `Payment is already ${dto.status}`, o.paymentStatus, dto.status);
      if (done) {
        results.push(done);
        continue;
      }
      if (dryRun) {
        results.push(this.note(id, 'updated', o.orderNumber, undefined, o.paymentStatus, dto.status));
        continue;
      }
      try {
        await runWithOrderAudit({ via: 'BULK_ACTION' }, () => this.orders.updatePaymentStatus(id, dto.status as any, actorId));
        results.push(this.note(id, 'updated', o.orderNumber, undefined, o.paymentStatus, dto.status));
      } catch (err) {
        results.push({ id, label: o.orderNumber, from: o.paymentStatus, to: dto.status, ...describeBulkFailure(err, o.orderNumber, this.logger) });
      }
    }
    const result = buildBulkResult({ dryRun, requested: dto.ids.length, unique: unique.length, results });
    if (!dryRun) await this.audit(actorId, 'orders.bulk_payment', { target: dto.status }, result);
    return result;
  }

  // ------------------------------------------------------------------------------------------------------------ delete
  async deleteMany(dto: BulkOrderDeleteDto, actorId: string): Promise<BulkResult> {
    await this.needBulk(actorId);
    await this.need(actorId, 'orders.delete', 'Deleting orders requires the "orders.delete" permission.');
    const dryRun = dto.dryRun === true;
    const unique = this.uniqueIds(dto.ids);
    const rows = await this.prisma.order.findMany({
      where: { id: { in: unique } },
      select: { id: true, orderNumber: true, status: true, paymentStatus: true, deletedAt: true, importSource: true, creationChannel: true },
    });
    const byId = new Map(rows.map((o) => [o.id, o]));

    const results: BulkItemResult[] = [];
    for (const id of unique) {
      const o = byId.get(id);
      if (!o) {
        results.push(this.note(id, 'failed', undefined, 'Order not found'));
        continue;
      }
      const v = classifyDelete({ kind: classifyOrderKind(o), status: o.status, paymentStatus: o.paymentStatus, deletedAt: o.deletedAt });
      const done = this.verdictToResult(id, o.orderNumber, v, 'Already deleted', o.status, 'DELETED');
      if (done) {
        results.push(done);
        continue;
      }
      if (dryRun) {
        results.push(this.note(id, 'updated', o.orderNumber, undefined, o.status, 'DELETED'));
        continue;
      }
      try {
        // the single-order delete re-checks the rule against the live row and uses a compare-and-swap (409 on a race)
        await runWithOrderAudit({ via: 'BULK_ACTION' }, () => this.orders.remove(id, actorId, dto.reason));
        results.push(this.note(id, 'updated', o.orderNumber, undefined, o.status, 'DELETED'));
      } catch (err) {
        results.push({ id, label: o.orderNumber, from: o.status, to: 'DELETED', ...describeBulkFailure(err, o.orderNumber, this.logger) });
      }
    }
    const result = buildBulkResult({ dryRun, requested: dto.ids.length, unique: unique.length, results });
    if (!dryRun) await this.audit(actorId, 'orders.bulk_delete', {}, result);
    return result;
  }

  // ----------------------------------------------------------------------------------------------------------- restore
  async restoreMany(dto: BulkOrderRestoreDto, actorId: string): Promise<BulkResult> {
    await this.needBulk(actorId);
    await this.need(actorId, 'orders.restore', 'Restoring orders requires the "orders.restore" permission.');
    const dryRun = dto.dryRun === true;
    const unique = this.uniqueIds(dto.ids);
    const rows = await this.prisma.order.findMany({
      where: { id: { in: unique } },
      select: { id: true, orderNumber: true, status: true, deletedAt: true },
    });
    const byId = new Map(rows.map((o) => [o.id, o]));

    const results: BulkItemResult[] = [];
    for (const id of unique) {
      const o = byId.get(id);
      if (!o) {
        results.push(this.note(id, 'failed', undefined, 'Order not found'));
        continue;
      }
      const v = classifyRestore(o);
      const done = this.verdictToResult(id, o.orderNumber, v, 'Order is not deleted');
      if (done) {
        results.push(done);
        continue;
      }
      if (dryRun) {
        results.push(this.note(id, 'updated', o.orderNumber, undefined, 'DELETED', o.status));
        continue;
      }
      try {
        await runWithOrderAudit({ via: 'BULK_ACTION' }, () => this.orders.restore(id, actorId));
        results.push(this.note(id, 'updated', o.orderNumber, undefined, 'DELETED', o.status));
      } catch (err) {
        results.push({ id, label: o.orderNumber, ...describeBulkFailure(err, o.orderNumber, this.logger) });
      }
    }
    const result = buildBulkResult({ dryRun, requested: dto.ids.length, unique: unique.length, results });
    if (!dryRun) await this.audit(actorId, 'orders.bulk_restore', {}, result);
    return result;
  }

  // -------------------------------------------------------------------------------------------------------------- edit
  async editMany(dto: BulkOrderEditDto, actorId: string): Promise<BulkResult> {
    await this.needBulk(actorId);
    await this.need(actorId, 'orders.update', 'Editing orders requires the "orders.update" permission.');
    const changes = dto.changes as BulkEditChanges;
    const problems = validateBulkEditChanges(changes);
    if (problems.length) throw new BadRequestException(problems);
    if (changes.paymentMethod !== undefined && !(await this.orders.isSuperAdminActor(actorId))) {
      throw new ForbiddenException('Only a Super Admin can change the payment method.');
    }
    const money = touchesMoney(changes);
    if (money) {
      await this.need(actorId, 'orders.edit_pricing', 'Changing the delivery charge or discount requires the "orders.edit_pricing" permission.');
    }

    const dryRun = dto.dryRun === true;
    const unique = this.uniqueIds(dto.ids);
    const rows: any[] = await this.prisma.order.findMany({
      where: { id: { in: unique }, deletedAt: null, offloadedAt: null },
      select: {
        id: true, orderNumber: true, status: true, paymentStatus: true, updatedAt: true, createdById: true,
        importSource: true, creationChannel: true, sourcePlatform: true,
        deliveryCharge: true, discountAmount: true, platformFee: true, total: true,
        paymentMethodSnapshot: true, externalStatus: true, externalPaymentStatus: true,
        invoice: { select: { id: true } },
        payments: { select: { id: true } },
        items: { select: { productId: true, productVariationId: true, quantity: true, unitPrice: true } },
      },
    });
    const byId = new Map(rows.map((o) => [o.id, o]));
    const label = changeLabel(changes);

    const results: BulkItemResult[] = [];
    for (const id of unique) {
      const o = byId.get(id);
      if (!o) {
        results.push(this.note(id, 'failed', undefined, 'Order not found (or deleted)'));
        continue;
      }
      const kind = classifyOrderKind(o);
      const moneyBlocker =
        kind === 'THIRD_PARTY'
          ? thirdPartyMoneyEditBlocker({ status: o.status, paymentStatus: o.paymentStatus, hasInvoice: !!o.invoice, paymentCount: (o.payments ?? []).length })
          : null;
      const verdict = classifyBulkEdit(
        {
          kind,
          status: o.status,
          deletedAt: null,
          createdByStaff: !!o.createdById && !o.importSource,
          sourcePlatform: o.sourcePlatform,
          deliveryCharge: o.deliveryCharge === null ? null : Number(o.deliveryCharge),
          discountAmount: o.discountAmount === null ? null : Number(o.discountAmount),
          paymentMethod: o.paymentMethodSnapshot,
          externalStatus: o.externalStatus,
          externalPaymentStatus: o.externalPaymentStatus,
          moneyBlocker,
        },
        changes,
      );
      if (verdict.kind === 'unchanged') {
        results.push(this.note(id, 'unchanged', o.orderNumber, 'Already has the requested value(s)'));
        continue;
      }
      if (verdict.kind === 'skipped') {
        results.push(this.note(id, 'skipped', o.orderNumber, verdict.reason));
        continue;
      }

      const fields = verdict.fields;
      const moneyChanged = BULK_EDIT_MONEY_FIELDS.some((f) => fields.includes(f));
      // The new total the edit would produce (shown in the review). null = not a money edit / unknown.
      let toTotal: number | null = null;
      try {
        if (moneyChanged) {
          const r =
            kind === 'THIRD_PARTY'
              ? this.previewThirdPartyTotal(o, changes)
              : await this.previewWebsiteTotal(o, changes, actorId);
          if (r.problem) {
            results.push(this.note(id, 'skipped', o.orderNumber, r.problem));
            continue;
          }
          toTotal = r.total;
        }
      } catch (err) {
        results.push({ id, label: o.orderNumber, ...describeBulkFailure(err, o.orderNumber, this.logger) });
        continue;
      }
      const from = `${fields.join(', ')}${moneyChanged ? ` · total ${money2(o.total)}` : ''}`;
      const to = `${label}${toTotal !== null ? ` · total ${money2(toTotal)}` : ''}`;
      if (dryRun) {
        results.push(this.note(id, 'updated', o.orderNumber, undefined, from, to));
        continue;
      }
      try {
        await this.applyEdit(o, kind, fields, changes, actorId);
        results.push(this.note(id, 'updated', o.orderNumber, undefined, from, to));
      } catch (err) {
        results.push({ id, label: o.orderNumber, ...describeBulkFailure(err, o.orderNumber, this.logger) });
      }
    }
    const result = buildBulkResult({ dryRun, requested: dto.ids.length, unique: unique.length, results });
    if (!dryRun) await this.audit(actorId, 'orders.bulk_edit', { fields: bulkEditFieldsPresent(changes) }, result);
    return result;
  }

  private previewThirdPartyTotal(o: any, c: BulkEditChanges): { total: number | null; problem?: string } {
    const r = computeTotals(
      o.items.map((i: any) => ({ quantity: i.quantity, unitPrice: Number(i.unitPrice) })),
      c.discountAmount !== undefined ? c.discountAmount : Number(o.discountAmount),
      c.deliveryCharge !== undefined ? c.deliveryCharge : Number(o.deliveryCharge),
      undefined,
      Number(o.platformFee ?? 0),
    );
    if (!r.totals) return { total: null, problem: r.problems.join('; ') };
    return { total: r.totals.total };
  }

  // The website path is the real item editor in dry-run mode: same stock, coupon and price rules, nothing saved.
  private async previewWebsiteTotal(o: any, c: BulkEditChanges, actorId: string): Promise<{ total: number | null; problem?: string }> {
    const prev: any = await this.orders.updateItems(o.id, this.websiteItemsDto(o, c, true), actorId);
    return { total: typeof prev?.total === 'number' ? prev.total : null };
  }

  /** Same items, same quantities (no unitPrice => every existing line keeps the price it was sold at), new discount / delivery. */
  private websiteItemsDto(o: any, c: BulkEditChanges, dryRun: boolean) {
    return {
      items: o.items.map((i: any) => ({
        productId: i.productId,
        ...(i.productVariationId ? { productVariationId: i.productVariationId } : {}),
        quantity: i.quantity,
      })),
      ...(c.discountAmount !== undefined ? { discountAmount: c.discountAmount } : {}),
      ...(c.deliveryCharge !== undefined ? { deliveryCharge: c.deliveryCharge } : {}),
      ...(dryRun ? { dryRun: true } : {}),
    } as any;
  }

  private applyEdit(o: any, kind: 'WEBSITE' | 'THIRD_PARTY', fields: string[], c: BulkEditChanges, actorId: string) {
    // 11EI: every history event written by this edit is tagged source.via = BULK_ACTION
    return runWithOrderAudit({ via: 'BULK_ACTION' }, () => this.applyEditInner(o, kind, fields, c, actorId)) as Promise<void>;
  }

  private async applyEditInner(o: any, kind: 'WEBSITE' | 'THIRD_PARTY', fields: string[], c: BulkEditChanges, actorId: string) {
    if (kind === 'THIRD_PARTY') {
      const dto: Record<string, unknown> = {
        // stale-write guard: refuse (409) if the order changed after the review was prepared
        expectedUpdatedAt: new Date(o.updatedAt).toISOString(),
      };
      for (const f of fields) dto[f] = typeof (c as any)[f] === 'string' ? (c as any)[f].trim() : (c as any)[f];
      await this.crud.updateThirdParty(o.id, dto as any, actorId);
      return;
    }
    // WEBSITE: amounts first (the step that can still be refused), then the channel
    if (fields.some((f) => (BULK_EDIT_MONEY_FIELDS as readonly string[]).includes(f))) {
      await this.crud.updateWebsiteItems(o.id, this.websiteItemsDto(o, c, false), actorId);
    }
    if (fields.includes('sourcePlatform')) {
      try {
        await this.crud.updateWebsite(o.id, { sourcePlatform: c.sourcePlatform } as any, actorId);
      } catch (err) {
        if (fields.length > 1) throw new BadRequestException(`The amounts were updated but the platform could not be changed: ${(err as Error).message}`);
        throw err;
      }
    }
  }

  // ------------------------------------------------------------------------------------------------------------ export
  /**
   * CSV export of the selected orders (ids) or of every live order matching the list filters (capped). Same 20 columns as the
   * 11EF bulk-CSV template, one row per item, operation UPDATE: the file can be edited and imported back. Customer text is
   * written with the importer's formula guard (a name like =HYPERLINK(...) opens as plain text in Excel / Sheets).
   * Needs orders.view AND orders.bulk_update: the file carries customer names, phones and addresses.
   */
  async exportOrders(dto: BulkOrderExportDto, actorId: string): Promise<{ fileName: string; csv: string; exported: number; skipped: number }> {
    await this.needBulk(actorId);
    await this.need(actorId, 'orders.view', 'Exporting orders requires the "orders.view" permission.');
    const hasIds = Array.isArray(dto.ids) && dto.ids.length > 0;
    const hasFilter = dto.filter !== undefined && dto.filter !== null;
    if (hasIds && hasFilter) throw new BadRequestException('Send either the selected order ids or a filter, not both.');
    if (!hasIds && !hasFilter) throw new BadRequestException('Select orders to export, or send a filter.');

    let ids: string[];
    let mode: 'selected' | 'filter';
    if (hasIds) {
      ids = dedupeIds(dto.ids as string[]).unique.slice(0, EXPORT_MAX_IDS);
      mode = 'selected';
    } else {
      ids = await this.resolveFilterIds(dto.filter!);
      mode = 'filter';
    }

    const CHUNK = 100;
    const lines: Array<Record<string, string>> = [];
    let exported = 0;
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const found: any[] = await this.prisma.order.findMany({
        where: { id: { in: part }, deletedAt: null, offloadedAt: null },
        include: { items: { select: { skuSnapshot: true, quantity: true, unitPrice: true }, orderBy: { id: 'asc' } } },
      });
      const byId = new Map(found.map((o) => [o.id, o]));
      for (const id of part) {
        const o = byId.get(id);
        if (!o) continue;
        const identity = withOrderIdentity(o).identity;
        lines.push(...orderToExportRows({ ...o, identity }));
        exported++;
        if (lines.length > EXPORT_LINE_CAP) {
          throw new BadRequestException(`The export has more than ${EXPORT_LINE_CAP} item rows. Select fewer orders or narrow the filter.`);
        }
      }
    }
    const csv = toCsv(TEMPLATE_COLUMNS as readonly string[], lines, true);
    // the export columns and the importer's columns must be the same list (also asserted by a unit test)
    if (EXPORT_COLUMNS.length !== TEMPLATE_COLUMNS.length) this.logger.error('order export columns drifted from the bulk CSV template');

    await this.auditSafe({
      actorId,
      action: 'orders.bulk_export',
      module: 'orders',
      entityId: null,
      // counts and filter KEYS only: a search text can be a customer's phone number
      after: { mode, requested: mode === 'selected' ? ids.length : null, exported, filterKeys: mode === 'filter' ? Object.keys(dto.filter ?? {}) : undefined },
    });
    return { fileName: exportFileName(new Date()), csv, exported, skipped: ids.length - exported };
  }

  /** Resolves the list filters to ids with the list's own query (so "export what I see" is exactly that), up to the cap. */
  private async resolveFilterIds(f: NonNullable<BulkOrderExportDto['filter']>): Promise<string[]> {
    if (f.status && !(ORDER_STATUS_VALUES as readonly string[]).includes(f.status)) throw new BadRequestException('Invalid status');
    if (f.paymentStatus && !(PAYMENT_STATUS_VALUES as readonly string[]).includes(f.paymentStatus)) throw new BadRequestException('Invalid paymentStatus');
    const base: any = {
      search: f.search,
      status: f.status,
      paymentStatus: f.paymentStatus,
      paymentMethod: f.paymentMethod,
      source: f.source === 'admin' || f.source === 'storefront' || f.source === 'imported' ? f.source : undefined,
      sourcePlatform: f.sourcePlatform,
      platform: f.platform,
      sku: f.sku,
      dateFrom: f.dateFrom,
      dateTo: f.dateTo,
      sortBy: 'createdAt',
      sortOrder: 'desc',
    };
    const limit = Math.min(MAX_PAGE_SIZE, 100);
    const first: any = await this.orders.findAll({ ...base, page: 1, limit });
    const total = first?.meta?.total ?? 0;
    if (total === 0) throw new BadRequestException('No orders match this filter.');
    if (total > EXPORT_MAX_FILTER_ROWS) {
      throw new BadRequestException(`${total} orders match this filter; one export holds at most ${EXPORT_MAX_FILTER_ROWS}. Narrow the filter (dates, status, platform) and try again.`);
    }
    const ids: string[] = (first.data ?? []).map((r: any) => r.id);
    for (let page = 2; ids.length < total && page <= Math.ceil(total / limit); page++) {
      const next: any = await this.orders.findAll({ ...base, page, limit });
      for (const r of next.data ?? []) ids.push(r.id);
    }
    return ids;
  }

  // -------------------------------------------------------------------------------------------------------------- audit
  private async audit(actorId: string, action: string, extra: Record<string, unknown>, result: BulkResult) {
    await this.auditSafe({
      actorId,
      action,
      module: 'orders',
      entityId: null,
      after: {
        ...extra,
        summary: result.summary,
        updatedIds: result.results.filter((r) => r.outcome === 'updated').map((r) => r.id),
        problems: result.results.filter((r) => r.outcome === 'failed' || r.outcome === 'skipped').map((r) => ({ id: r.id, outcome: r.outcome, reason: r.reason })),
      },
    });
  }

  private async auditSafe(entry: Parameters<AuditLogService['record']>[0]) {
    try {
      await this.auditLog.record(entry);
    } catch (err) {
      this.logger.error(`audit log write failed for ${entry.action}: ${err instanceof Error ? err.name : 'error'}`);
    }
  }
}

const money2 = (v: unknown) => `৳${Number(v).toFixed(2)}`;

function changeLabel(c: BulkEditChanges): string {
  const parts: string[] = [];
  if (c.sourcePlatform !== undefined) parts.push(`platform ${c.sourcePlatform}`);
  if (c.deliveryCharge !== undefined) parts.push(`delivery ${money2(c.deliveryCharge)}`);
  if (c.discountAmount !== undefined) parts.push(`discount ${money2(c.discountAmount)}`);
  if (c.paymentMethod !== undefined) parts.push(`payment method ${c.paymentMethod}`);
  if (c.externalStatus !== undefined) parts.push(`source status ${c.externalStatus}`);
  if (c.externalPaymentStatus !== undefined) parts.push(`source payment ${c.externalPaymentStatus}`);
  return parts.join(', ');
}
