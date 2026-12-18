/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OrderImportBatchStatus, OrderImportRowStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { AuditLogService } from '../../rbac/audit-log.service';
import { runWithOrderAudit } from '../order-audit.util';
import { recordOrderEvent } from '../order-foundation.util';
import { IMPORT_LOCK_LEASE_MS, IMPORT_PERMISSION, IMPORT_ROWS_PER_CALL } from '../import/order-import.service';
import { IMPORT_RETENTION_COMPLETED_DAYS, IMPORT_RETENTION_PREVIEW_DAYS } from '../import/order-import-retention.service';
import {
  DEFAULT_FIELD_ALIASES, DEFAULT_PAYMENT_STATUS_MAP, DEFAULT_STATUS_MAP, HISTORICAL_ADAPTER_KEY, historicalLimits, ORDER_STATUS_VALUES, PAYMENT_STATUS_VALUES, batchSourceFor, parseHistoricalOptions,
} from './historical-import.options';
import type { HistoricalImportOptions } from './historical-import.options';
import { HistoricalDatasetError, parseHistoricalDataset } from './historical-import.dataset';
import { mapHistoricalOrder } from './historical-import.mapper';
import type { HistoricalOrder, HistoricalWarning } from './historical-import.mapper';
import { allLineSkus, LINE_MATCH_WARNING, loadSkuLookup, matchLine } from './historical-import.resolve';
import { HistoricalDuplicateError, HistoricalRowError, findExistingHistorical, writeHistoricalOrder } from './historical-import.writer';
import { historicalImportSample } from './historical-import.sample';
import { assertTransition, describeBatch, rowRetryability, safeMessages, settledBatchStatus } from './historical-import.recovery';
import type { BatchRecovery } from './historical-import.recovery';

const IMPORT_CHUNK = 25;
type RunMode = 'confirm' | 'resume' | 'retry' | 'retryRow';
const DAY_MS = 24 * 60 * 60 * 1000;
import { HISTORICAL_PLACEHOLDER_NAME, HISTORICAL_PLACEHOLDER_SLUG } from '../../products/historical-placeholder.util';
export const PLACEHOLDER_PRODUCT_SLUG = HISTORICAL_PLACEHOLDER_SLUG;
export const PLACEHOLDER_PRODUCT_NAME = HISTORICAL_PLACEHOLDER_NAME;

type PreviewRow = {
  rowNumber: number;
  externalOrderId: string | null;
  status: OrderImportRowStatus;
  errors: string[] | null;
  raw: unknown;
  normalized: HistoricalOrder | null;
};

/**
 * PHASE 08A — HISTORICAL ORDER IMPORT (backend foundation).
 *
 * A separate workflow from Order CSV Bulk Management and from the third-party CSV importer. It reuses their storage
 * (order_import_batches / order_import_rows, Order.importSource + externalOrderId UNIQUE) so no migration is needed, and it
 * reuses their safety model: preview first (nothing is written to orders), then confirm in bounded calls, one order per
 * transaction, rows claimed by status, a batch lease against concurrent runs, and replay-safe retries.
 *
 * Historical orders are stock-neutral, e-mail-silent, payment-silent and courier-silent: they carry `importSource`, which every
 * stock path (isStockNeutralOrder) and the status-change e-mail already treat as "imported".
 */
@Injectable()
export class HistoricalOrderImportService {
  private readonly logger = new Logger(HistoricalOrderImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly auditLog: AuditLogService,
  ) {}

  private async assertAllowed(actorId: string | undefined) {
    if (!actorId || !(await this.permissions.userHasPermission(actorId, IMPORT_PERMISSION))) {
      throw new ForbiddenException(`Importing historical orders requires the "${IMPORT_PERMISSION}" permission.`);
    }
  }

  private async audit(entry: { actorId: string; action: string; entityId: string; before?: unknown; after?: unknown }) {
    try {
      await this.auditLog.record({ ...entry, module: 'orders' });
    } catch (err) {
      this.logger.warn(`Audit write failed (${entry.action}): ${err instanceof Error ? err.message : err}`);
    }
  }

  /** What the 08B mapping screen needs: default column names, status vocabularies, limits. Static: no database access. */
  async defaults(actorId: string) {
    await this.assertAllowed(actorId);
    return {
      adapter: HISTORICAL_ADAPTER_KEY,
      fieldAliases: DEFAULT_FIELD_ALIASES,
      statusMap: DEFAULT_STATUS_MAP,
      paymentStatusMap: DEFAULT_PAYMENT_STATUS_MAP,
      orderStatuses: ORDER_STATUS_VALUES,
      paymentStatuses: PAYMENT_STATUS_VALUES,
      limits: historicalLimits(), // configurable: HISTORICAL_IMPORT_MAX_BYTES / _MAX_ORDERS / _MAX_LINES_PER_ORDER / _MAX_RECORDS / _MAX_ORDER_BYTES / _MAX_CONCURRENT_PREVIEWS
      options: {
        sourceKey: 'required, e.g. "oldshop"',
        sourceLabel: 'optional display name',
        orderNumberPrefix: 'default "LEG"',
        utcOffset: 'default "+00:00"; applies to legacy timestamps without a zone',
        statusMap: 'legacy status word -> CartStacks Scale order status (extends the defaults)',
        paymentStatusMap: 'legacy payment status word -> CartStacks Scale payment status',
        linkCustomers: '"EMAIL" (default) | "NONE"',
        recordPayments: 'default false. true writes Payment ledger rows ONLY from explicit amount + status + date + method in the upload (any missing/invalid payment field is a row error; nothing is invented). Records appear in accounting on their original dates. No gateway is ever called',
        unmatchedProducts: '"PLACEHOLDER" (default) | "REJECT"',
        fields: 'per-table column overrides, e.g. { "orders": { "createdAt": "ordered_on" } }',
        productMap: 'legacy product id / SKU -> current catalog SKU',
      },
      guarantees: [
        'No stock is deducted or restored, now or when the order status is changed later',
        'No customer e-mail or notification is sent',
        'No payment is processed and no courier is booked',
        'Existing orders are never overwritten',
      ],
    };
  }

  async sample(actorId: string) {
    await this.assertAllowed(actorId);
    return historicalImportSample();
  }

  // ------------------------------------------------------------------ preview
  // Parses and validates every order independently and stores the result. NOTHING is written to orders here.
  private activePreviews = 0;

  async preview(file: { originalname?: string; size?: number; buffer?: Buffer } | undefined, optionsRaw: string | undefined, actorId: string) {
    await this.assertAllowed(actorId);
    // resource protection: previews hold the whole upload in memory, so only a few may run at once in this process
    const limits = historicalLimits();
    if (this.activePreviews >= limits.maxConcurrentPreviews) {
      throw new HttpException('Other historical import previews are still being processed. Try again in a moment.', 429);
    }
    this.activePreviews++;
    try {
      return await this.previewChecked(file, optionsRaw, actorId, limits);
    } finally {
      this.activePreviews--;
    }
  }

  private async previewChecked(file: { originalname?: string; size?: number; buffer?: Buffer } | undefined, optionsRaw: string | undefined, actorId: string, limits: ReturnType<typeof historicalLimits>) {

    let optionsInput: unknown = {};
    if (optionsRaw !== undefined && optionsRaw.trim() !== '') {
      try { optionsInput = JSON.parse(optionsRaw); } catch { throw new BadRequestException('options is not valid JSON'); }
    }
    const parsedOptions = parseHistoricalOptions(optionsInput);
    if (!parsedOptions.ok) throw new BadRequestException({ message: 'Invalid import options', errors: parsedOptions.errors });
    const options: HistoricalImportOptions = parsedOptions.options;
    const source = batchSourceFor(options);

    let dataset;
    try {
      dataset = parseHistoricalDataset(file?.buffer, options, limits);
    } catch (err) {
      if (err instanceof HistoricalDatasetError) throw new BadRequestException(err.message);
      throw err;
    }

    const now = new Date();
    // 1) mapping + validation, order by order (independent: one bad order never blocks the rest)
    const rows: PreviewRow[] = dataset.slices.map((slice, i) => {
      const res = mapHistoricalOrder(slice, options, now, limits);
      return res.ok
        ? { rowNumber: i + 1, externalOrderId: res.order.legacyOrderId, status: OrderImportRowStatus.VALID, errors: null, raw: slice, normalized: res.order }
        : { rowNumber: i + 1, externalOrderId: res.legacyOrderId, status: OrderImportRowStatus.INVALID, errors: res.errors, raw: slice, normalized: null };
    });

    // 2) already imported (database): the legacy reference or the Bikubuy number is taken. Never overwritten.
    const valid = () => rows.filter((r) => r.status === OrderImportRowStatus.VALID);
    if (valid().length) {
      const existing = await findExistingHistorical(this.prisma, options.sourceKey, valid().map((r) => ({ legacyOrderId: r.normalized!.legacyOrderId, orderNumber: r.normalized!.orderNumber })));
      for (const r of valid()) {
        const o = r.normalized!;
        const on = existing.byLegacyId.get(o.legacyOrderId);
        if (on) { r.status = OrderImportRowStatus.DUPLICATE; r.errors = [`Already imported from "${source}" as order ${on}`]; }
        else if (existing.numbersTaken.has(o.orderNumber.toLowerCase())) { r.status = OrderImportRowStatus.DUPLICATE; r.errors = [`Order number ${o.orderNumber} is already used by another order`]; }
      }
    }

    // 3) duplicates inside the upload (first importable occurrence wins; an already-invalid row never claims an id)
    const seenId = new Map<string, number>();
    const seenNumber = new Map<string, number>();
    for (const r of valid()) {
      const o = r.normalized!;
      const idFirst = seenId.get(o.legacyOrderId);
      const numFirst = seenNumber.get(o.orderNumber.toLowerCase());
      if (idFirst !== undefined) { r.status = OrderImportRowStatus.DUPLICATE; r.errors = [`Same legacy order id as row ${idFirst} of this upload`]; }
      else if (numFirst !== undefined) { r.status = OrderImportRowStatus.DUPLICATE; r.errors = [`Same order number as row ${numFirst} of this upload`]; }
      else { seenId.set(o.legacyOrderId, r.rowNumber); seenNumber.set(o.orderNumber.toLowerCase(), r.rowNumber); }
    }

    // 4) products against today's catalogue (read-only) + customer links (read-only)
    let unmatchedLines = 0;
    let ambiguousLines = 0;
    let matchedLines = 0;
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500).filter((r) => r.status === OrderImportRowStatus.VALID);
      if (!part.length) continue;
      const lookup = await loadSkuLookup(this.prisma, allLineSkus(part.map((r) => r.normalized!)));
      for (const r of part) {
        const bad = new Set<'UNMATCHED' | 'AMBIGUOUS'>();
        for (const l of r.normalized!.lines) {
          const m = matchLine(l, lookup);
          if (m.kind === 'UNMATCHED' || m.kind === 'AMBIGUOUS') { bad.add(m.kind); if (m.kind === 'UNMATCHED') unmatchedLines++; else ambiguousLines++; }
          else matchedLines++;
        }
        if (bad.size && options.unmatchedProducts === 'REJECT') {
          r.status = OrderImportRowStatus.INVALID;
          r.errors = ['An item does not match a current catalog product and unmatchedProducts is REJECT'];
          r.normalized = null;
        } else {
          for (const k of bad) addWarning(r.normalized!.warnings, LINE_MATCH_WARNING[k]);
        }
      }
    }
    const importable = valid().map((r) => r.normalized!);
    const paymentLedger = {
      enabled: options.recordPayments,
      ordersWithRecords: importable.filter((o) => o.paymentLedger === 'WILL_RECORD').length,
      recordsToCreate: importable.reduce((n, o) => n + (o.paymentLedger === 'WILL_RECORD' ? o.payments.length : 0), 0),
      ordersWithoutPaymentData: options.recordPayments ? importable.filter((o) => o.paymentLedger === 'NO_PAYMENT_DATA').length : null,
      note: options.recordPayments
        ? 'Payment ledger records will be created ONLY from the payment data in the upload, dated as uploaded. No payment is processed and no gateway is called.'
        : 'No payment ledger records will be created (recordPayments is off). Order payment status is still stored as imported.',
    };
    const customerLinks = await this.previewCustomerLinks(valid().map((r) => r.normalized!), options);

    const count = (s: OrderImportRowStatus) => rows.filter((r) => r.status === s).length;
    const warningCounts: Record<string, number> = {};
    const statusCounts = new Map<string, number>();
    const payCounts = new Map<string, number>();
    for (const r of valid()) {
      for (const w of r.normalized!.warnings) warningCounts[w.code] = (warningCounts[w.code] ?? 0) + 1;
      const k = `${r.normalized!.legacyStatus}\u0000${r.normalized!.status}`;
      statusCounts.set(k, (statusCounts.get(k) ?? 0) + 1);
      const pk = `${r.normalized!.legacyPaymentStatus ?? ''}\u0000${r.normalized!.paymentStatus}`;
      payCounts.set(pk, (payCounts.get(pk) ?? 0) + 1);
    }
    const breakdown = (m: Map<string, number>) => [...m.entries()].map(([k, n]) => { const [legacy, mapped] = k.split('\u0000'); return { legacy: legacy || null, mapped, count: n }; });
    const previousSameFile = await this.prisma.orderImportBatch.findFirst({
      where: { source, adapter: HISTORICAL_ADAPTER_KEY, fileHash: dataset.fileHash, status: { not: OrderImportBatchStatus.CANCELLED } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, createdAt: true },
    });

    // batch + ALL rows in ONE transaction: a database error part-way can never leave a PREVIEWED batch whose counters describe rows that were not stored
    const batch = await this.prisma.$transaction(
      async (tx) => {
        const created = await tx.orderImportBatch.create({
          data: {
            source,
            adapter: HISTORICAL_ADAPTER_KEY,
            fileName: (file!.originalname ?? 'legacy-orders.json').replace(/[^\w .()-]/g, '_').slice(0, 255),
            fileHash: dataset.fileHash,
            fileSize: file!.buffer!.length,
            status: OrderImportBatchStatus.PREVIEWED,
            totalRows: rows.length,
            validRows: count(OrderImportRowStatus.VALID),
            invalidRows: count(OrderImportRowStatus.INVALID),
            duplicateRows: count(OrderImportRowStatus.DUPLICATE),
            createdById: actorId,
          },
        });
        for (let i = 0; i < rows.length; i += 250) {
          await tx.orderImportRow.createMany({
            data: rows.slice(i, i + 250).map((r) => ({
              batchId: created.id,
              rowNumber: r.rowNumber,
              externalOrderId: r.externalOrderId ? r.externalOrderId.slice(0, 120) : null,
              status: r.status,
              errors: r.errors ?? undefined,
              raw: r.raw as any,
              normalized: (r.normalized as any) ?? undefined,
            })),
          });
        }
        return created;
      },
      { timeout: 180_000, maxWait: 10_000 },
    );
    await this.audit({
      actorId, action: 'historical_import.preview', entityId: batch.id,
      after: { source, totalRows: rows.length, valid: batch.validRows, invalid: batch.invalidRows, duplicate: batch.duplicateRows },
    });
    return {
      batch,
      options: { sourceKey: options.sourceKey, importSource: source, orderNumberPrefix: options.orderNumberPrefix, utcOffset: options.utcOffset, linkCustomers: options.linkCustomers, recordPayments: options.recordPayments, unmatchedProducts: options.unmatchedProducts },
      summary: {
        totalRows: rows.length, valid: batch.validRows, invalid: batch.invalidRows, duplicate: batch.duplicateRows,
        warningCounts,
        lines: { matched: matchedLines, unmatched: unmatchedLines, ambiguous: ambiguousLines },
        paymentLedger,
        customerLinks,
        statusMapping: breakdown(statusCounts),
        paymentStatusMapping: breakdown(payCounts),
      },
      invalidRows: rows.filter((r) => r.status === OrderImportRowStatus.INVALID).slice(0, 50).map((r) => ({ rowNumber: r.rowNumber, legacyOrderId: r.externalOrderId, errors: r.errors })),
      sameFileAlreadyUploaded: previousSameFile ? { batchId: previousSameFile.id, status: previousSameFile.status, at: previousSameFile.createdAt } : null,
      rows: await this.getRows(batch.id, { page: 1, limit: 100 }, actorId),
    };
  }

  private async previewCustomerLinks(orders: HistoricalOrder[], options: HistoricalImportOptions) {
    if (options.linkCustomers !== 'EMAIL') return { mode: 'NONE', linkable: 0, withoutMatch: 0, withoutEmail: orders.length };
    const emails = [...new Set(orders.map((o) => o.customer.email).filter((e): e is string => !!e))];
    const byEmail = new Map<string, number>();
    for (let i = 0; i < emails.length; i += 200) {
      const users: { email: string }[] = await this.prisma.user.findMany({
        where: { role: 'CUSTOMER', isActive: true, OR: emails.slice(i, i + 200).map((e) => ({ email: { equals: e, mode: 'insensitive' as const } })) },
        select: { email: true },
      });
      for (const u of users) byEmail.set(u.email.toLowerCase(), (byEmail.get(u.email.toLowerCase()) ?? 0) + 1);
    }
    let linkable = 0, withoutMatch = 0, withoutEmail = 0;
    for (const o of orders) {
      if (!o.customer.email) withoutEmail++;
      else if (byEmail.get(o.customer.email) === 1) linkable++;
      else withoutMatch++;
    }
    return { mode: 'EMAIL', linkable, withoutMatch, withoutEmail };
  }

  // ----------------------------------------------------------------- reading
  async listBatches(page = 1, limit = 20, actorId?: string) {
    await this.assertAllowed(actorId);
    const take = Math.min(Math.max(limit, 1), 100);
    const skip = (Math.max(page, 1) - 1) * take;
    const where = { adapter: HISTORICAL_ADAPTER_KEY };
    const [items, total] = await Promise.all([
      this.prisma.orderImportBatch.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take, include: { createdBy: { select: { id: true, name: true } } } }),
      this.prisma.orderImportBatch.count({ where }),
    ]);
    // 08C: the derived state is cheap (no extra query); the detail read is the authority for which actions are available
    return { items: items.map((b: any) => ({ ...b, recovery: this.recoveryOf(b) })), total, page: Math.max(page, 1), limit: take };
  }

  async getBatch(id: string, actorId?: string) {
    await this.assertAllowed(actorId);
    const batch = await this.prisma.orderImportBatch.findFirst({
      where: { id, adapter: HISTORICAL_ADAPTER_KEY },
      include: { createdBy: { select: { id: true, name: true } } },
    });
    if (!batch) throw new NotFoundException('Historical import batch not found');
    return { ...batch, recovery: await this.recoveryWithScrub(batch) };
  }

  /** PHASE 08C: the admin-facing state and the recovery actions allowed right now, derived from stored data only. */
  private recoveryOf(b: any, scrub: { valid: number; failed: number } = { valid: 0, failed: 0 }): BatchRecovery {
    return describeBatch(b, {
      now: new Date(),
      leaseMs: IMPORT_LOCK_LEASE_MS,
      previewRetentionDays: IMPORT_RETENTION_PREVIEW_DAYS,
      completedRetentionDays: IMPORT_RETENTION_COMPLETED_DAYS,
      scrubbedValid: scrub.valid,
      scrubbedFailed: scrub.failed,
    });
  }

  private async recoveryWithScrub(b: any): Promise<BatchRecovery> {
    if (b.status === OrderImportBatchStatus.COMPLETED || b.status === OrderImportBatchStatus.CANCELLED) return this.recoveryOf(b);
    const [valid, failed] = await Promise.all([
      this.prisma.orderImportRow.count({ where: { batchId: b.id, status: OrderImportRowStatus.VALID, payloadScrubbedAt: { not: null } } }),
      this.prisma.orderImportRow.count({ where: { batchId: b.id, status: OrderImportRowStatus.FAILED, payloadScrubbedAt: { not: null } } }),
    ]);
    return this.recoveryOf(b, { valid, failed });
  }

  // Row listing omits phone / address / e-mail: it returns what is needed to understand the result.
  async getRows(batchId: string, q: { status?: string; page?: number; limit?: number }, actorId?: string) {
    await this.assertAllowed(actorId);
    const take = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const page = Math.max(q.page ?? 1, 1);
    const batch = await this.prisma.orderImportBatch.findFirst({ where: { id: batchId, adapter: HISTORICAL_ADAPTER_KEY }, select: { id: true } });
    if (!batch) throw new NotFoundException('Historical import batch not found');
    const where: Prisma.OrderImportRowWhereInput = { batchId };
    if (q.status) {
      if (!Object.prototype.hasOwnProperty.call(OrderImportRowStatus, q.status)) throw new BadRequestException('Invalid row status filter');
      where.status = q.status as OrderImportRowStatus;
    }
    const [rows, total] = await Promise.all([
      this.prisma.orderImportRow.findMany({
        where, orderBy: { rowNumber: 'asc' }, skip: (page - 1) * take, take,
        select: { id: true, rowNumber: true, externalOrderId: true, status: true, errors: true, orderId: true, attempts: true, processedAt: true, normalized: true, payloadScrubbedAt: true },
      }),
      this.prisma.orderImportRow.count({ where }),
    ]);
    const orderIds = rows.map((r: any) => r.orderId).filter(Boolean);
    const orders = orderIds.length ? await this.prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, orderNumber: true } }) : [];
    const num = new Map(orders.map((o: any) => [o.id, o.orderNumber]));
    return {
      items: rows.map((r: any) => this.rowView(r, num)),
      total, page, limit: take,
    };
  }

  /** One row as the admin screens see it. Messages are masked defensively; no customer fields are ever included. */
  private rowView(r: any, num: Map<string, string>) {
    const retry = rowRetryability({ status: r.status, hasPayload: !!r.normalized, scrubbed: !!r.payloadScrubbedAt });
    return {
      id: r.id,
      rowNumber: r.rowNumber,
      legacyOrderId: r.externalOrderId,
      status: r.status,
      errors: safeMessages(r.errors),
      warnings: ((r.normalized?.warnings as HistoricalWarning[] | undefined) ?? []).map((w) => ({ code: w.code, message: safeMessages([w.message])![0] })),
      orderId: r.orderId,
      orderNumber: r.orderId ? (num.get(r.orderId) ?? null) : (r.normalized?.orderNumber ?? null),
      attempts: r.attempts,
      processedAt: r.processedAt,
      originalDate: r.normalized?.createdAt ?? null,
      legacyStatus: r.normalized?.legacyStatus ?? null,
      mappedStatus: r.normalized?.status ?? null,
      paymentLedger: r.normalized?.paymentLedger ?? null,
      total: r.normalized?.total ?? null,
      itemCount: Array.isArray(r.normalized?.lines) ? r.normalized.lines.length : null,
      retryable: retry.retryable, // 08C: row-level eligibility (the batch-level recovery.actions.retryRow must also allow it)
      retryBlockedReason: retry.reason,
    };
  }

  /**
   * Discard (08A: a preview; 08C: also an INTERRUPTED batch). Imported orders are never touched: they stay as read-only history.
   * Rows still waiting are simply never imported. Refused while a request holds the lease. A batch that has started needs
   * `confirm: true` (the admin screen shows a confirmation dialog first).
   */
  async cancelPreview(id: string, actorId: string, opts: { confirm?: boolean } = {}) {
    await this.assertAllowed(actorId);
    const batch = await this.prisma.orderImportBatch.findFirst({ where: { id, adapter: HISTORICAL_ADAPTER_KEY } });
    if (!batch) throw new NotFoundException('Historical import batch not found');
    const rec = this.recoveryOf(batch);
    const fromStatus = batch.status;
    if (!rec.actions.discard) throw new ConflictException(rec.blocked.discard ?? 'Only a historical batch that has not been confirmed can be discarded');
    if (rec.discardNeedsConfirmation && opts.confirm !== true) {
      throw new BadRequestException('This batch has already been started. Discarding keeps the orders that were imported and abandons the rest. Send confirm: true to proceed');
    }
    assertTransition(fromStatus, OrderImportBatchStatus.CANCELLED);
    const now = new Date();
    // the claim repeats the checks atomically: same status as read, and no live lease (a stale lease is cleared so the old run stops)
    const { count } = await this.prisma.orderImportBatch.updateMany({
      where: {
        id,
        adapter: HISTORICAL_ADAPTER_KEY,
        status: fromStatus,
        OR: [{ lockedAt: null }, { lockedAt: { lt: new Date(now.getTime() - IMPORT_LOCK_LEASE_MS) } }],
      },
      data: { status: OrderImportBatchStatus.CANCELLED, lockedAt: null },
    });
    if (count === 0) throw new ConflictException('Only a historical batch that is still a preview or was interrupted can be discarded; its state just changed, refresh and try again');
    // counters are re-read from the rows so the discarded batch reports what really happened before it was closed
    const counts = await this.rowCounts(id);
    await this.prisma.orderImportBatch.updateMany({ where: { id, status: OrderImportBatchStatus.CANCELLED }, data: counts });
    await this.audit({
      actorId,
      action: fromStatus === OrderImportBatchStatus.PREVIEWED ? 'historical_import.cancel' : 'historical_import.discard',
      entityId: id,
      before: { status: fromStatus, state: rec.state },
      after: { status: OrderImportBatchStatus.CANCELLED, imported: counts.importedRows, abandonedPending: counts.validRows, failed: counts.failedRows },
    });
    return this.getBatch(id, actorId);
  }

  private async rowCounts(id: string) {
    const grouped = await this.prisma.orderImportRow.groupBy({ by: ['status'], where: { batchId: id }, _count: { _all: true } });
    const n = (s: OrderImportRowStatus) => grouped.find((g: any) => g.status === s)?._count._all ?? 0;
    return {
      validRows: n(OrderImportRowStatus.VALID), invalidRows: n(OrderImportRowStatus.INVALID), duplicateRows: n(OrderImportRowStatus.DUPLICATE),
      importedRows: n(OrderImportRowStatus.IMPORTED), failedRows: n(OrderImportRowStatus.FAILED),
    };
  }

  // ------------------------------------------------------- confirm / resume / retry
  confirm(id: string, actorId: string) {
    return runWithOrderAudit({ via: 'IMPORT', runId: id }, () => this.run(id, actorId, 'confirm')) as Promise<any>;
  }
  /** PHASE 08C: continue an INTERRUPTED batch. Imports only rows still waiting (never failed ones); imported rows are never recreated. */
  resume(id: string, actorId: string) {
    return runWithOrderAudit({ via: 'IMPORT', runId: id }, () => this.run(id, actorId, 'resume')) as Promise<any>;
  }
  retryFailed(id: string, actorId: string) {
    return runWithOrderAudit({ via: 'IMPORT', runId: id }, () => this.run(id, actorId, 'retry')) as Promise<any>;
  }
  /** PHASE 08C: retry ONE failed row. The batch lease makes two retries (of this or any row of the batch) impossible at the same time. */
  retryRow(id: string, rowId: string, actorId: string) {
    return runWithOrderAudit({ via: 'IMPORT', runId: id }, () => this.run(id, actorId, 'retryRow', rowId)) as Promise<any>;
  }

  private async run(id: string, actorId: string, mode: RunMode, rowId?: string) {
    await this.assertAllowed(actorId);
    const now = new Date();
    const includeFailed = mode === 'retry' || mode === 'retryRow';
    const own = await this.prisma.orderImportBatch.findFirst({ where: { id, adapter: HISTORICAL_ADAPTER_KEY } });
    if (!own) throw new NotFoundException('Historical import batch not found');
    const before = this.recoveryOf(own);
    const ownStatus = own.status;
    const ownConfirmedAt = own.confirmedAt;

    // retry of one row: validated up front (it must belong to THIS batch and be FAILED with its stored data), nothing changed on refusal
    let target: any = null;
    if (mode === 'retryRow') {
      target = await this.prisma.orderImportRow.findFirst({ where: { id: rowId, batchId: id } });
      if (!target) throw new NotFoundException('Row not found in this batch');
      const eligible = rowRetryability({ status: target.status, hasPayload: !!target.normalized, scrubbed: !!target.payloadScrubbedAt });
      if (!eligible.retryable) throw new ConflictException(eligible.reason);
    }

    // A batch whose stored data was removed by the retention policy cannot be imported: refuse up front, change nothing.
    const scrubStatuses = mode === 'retry' ? [OrderImportRowStatus.VALID, OrderImportRowStatus.FAILED] : mode === 'retryRow' ? [] : [OrderImportRowStatus.VALID];
    const scrubbed = scrubStatuses.length
      ? await this.prisma.orderImportRow.count({ where: { batchId: id, status: { in: scrubStatuses }, payloadScrubbedAt: { not: null } } })
      : 0;
    if (scrubbed > 0) throw new ConflictException('The uploaded data for this batch was removed by the retention policy. Upload the file again');

    // the claim carries the retention age with the SAME cutoffs the retention job uses (see OrderImportService.run)
    const previewCutoff = new Date(now.getTime() - IMPORT_RETENTION_PREVIEW_DAYS * DAY_MS);
    const completedCutoff = new Date(now.getTime() - IMPORT_RETENTION_COMPLETED_DAYS * DAY_MS);
    const statusGate: Prisma.OrderImportBatchWhereInput[] = includeFailed
      ? [
          { status: OrderImportBatchStatus.PROCESSING },
          { status: OrderImportBatchStatus.COMPLETED_WITH_ERRORS, OR: [{ completedAt: { gte: completedCutoff } }, { completedAt: null, updatedAt: { gte: completedCutoff } }] },
        ]
      : mode === 'resume'
        ? [{ status: OrderImportBatchStatus.PROCESSING }]
        : [{ status: OrderImportBatchStatus.PROCESSING }, { status: OrderImportBatchStatus.PREVIEWED, createdAt: { gte: previewCutoff } }];
    let lease = now;
    const claimed = await this.prisma.orderImportBatch.updateMany({
      where: {
        id,
        adapter: HISTORICAL_ADAPTER_KEY,
        ...(mode === 'confirm' ? { validRows: { gt: 0 } } : {}),
        AND: [{ OR: statusGate }, { OR: [{ lockedAt: null }, { lockedAt: { lt: new Date(now.getTime() - IMPORT_LOCK_LEASE_MS) } }] }],
      },
      // history is preserved: the first confirmation time stays; a resume / retry only takes the lease
      data: { status: OrderImportBatchStatus.PROCESSING, lockedAt: now, ...(ownConfirmedAt ? {} : { confirmedAt: now }) },
    });
    if (claimed.count === 0) {
      const exists = await this.prisma.orderImportBatch.findUnique({ where: { id }, select: { status: true, validRows: true, createdAt: true, completedAt: true, updatedAt: true, lockedAt: true } });
      if (!exists) throw new NotFoundException('Historical import batch not found');
      const leaseHeld = !!exists.lockedAt && exists.lockedAt.getTime() >= now.getTime() - IMPORT_LOCK_LEASE_MS;
      if (mode === 'confirm' && exists.status === OrderImportBatchStatus.PREVIEWED && exists.validRows === 0) {
        throw new ConflictException('This batch has no rows ready to import; nothing was changed');
      }
      const expired = includeFailed
        ? exists.status === OrderImportBatchStatus.COMPLETED_WITH_ERRORS && (exists.completedAt ?? exists.updatedAt) < completedCutoff
        : mode === 'confirm' && exists.status === OrderImportBatchStatus.PREVIEWED && exists.createdAt < previewCutoff;
      if (expired) throw new ConflictException('This batch has expired and its uploaded data is removed by the retention policy. Upload the file again');
      const verb = mode === 'confirm' ? 'confirmed' : mode === 'resume' ? 'resumed' : 'retried';
      throw new ConflictException(
        exists.status === OrderImportBatchStatus.PROCESSING || leaseHeld
          ? 'This batch is already being processed by another request'
          : `This batch cannot be ${verb} from status ${exists.status}`,
      );
    }
    const statuses = includeFailed ? [OrderImportRowStatus.VALID, OrderImportRowStatus.FAILED] : [OrderImportRowStatus.VALID];
    let processed = 0;
    let lost = false;
    let cursor = 0;
    const seen: string[] = [];
    // hidden system product for lines whose product no longer exists; created at most once per call, on first need
    let placeholder: Promise<string> | null = null;
    const getPlaceholderProductId = () => (placeholder ??= this.ensurePlaceholderProduct());
    try {
      const batch = await this.prisma.orderImportBatch.findUniqueOrThrow({ where: { id } });
      if (mode === 'retryRow') {
        // exactly this row; the writer re-claims it by status inside its transaction, so a row that was settled in the meantime is a no-op
        await this.importRow(batch, target, actorId, true, getPlaceholderProductId);
        processed = 1;
      } else {
        while (processed < IMPORT_ROWS_PER_CALL) {
          const chunk = await this.prisma.orderImportRow.findMany({
            where: {
              batchId: id,
              status: { in: statuses },
              ...(includeFailed ? (seen.length ? { id: { notIn: seen } } : {}) : { rowNumber: { gt: cursor } }),
            },
            orderBy: includeFailed ? [{ attempts: 'asc' }, { rowNumber: 'asc' }] : { rowNumber: 'asc' },
            take: Math.min(IMPORT_CHUNK, IMPORT_ROWS_PER_CALL - processed),
          });
          if (chunk.length === 0) break;
          for (const row of chunk) {
            await this.importRow(batch, row, actorId, includeFailed, getPlaceholderProductId);
            processed++;
            cursor = row.rowNumber;
            if (includeFailed) seen.push(row.id);
          }
          const next = new Date();
          const beat = await this.prisma.orderImportBatch.updateMany({ where: { id, lockedAt: lease }, data: { lockedAt: next } });
          if (beat.count === 0) { lost = true; break; }
          lease = next;
        }
      }
    } finally {
      if (!lost) await this.finish(id, lease);
    }
    const result = await this.getBatch(id, actorId);
    const rowOutcome = target ? await this.rowOutcome(target.id) : null;
    await this.audit({
      actorId,
      action: mode === 'retry' ? 'historical_import.retry' : mode === 'retryRow' ? 'historical_import.retry_row' : mode === 'resume' ? 'historical_import.resume' : 'historical_import.confirm',
      entityId: id,
      ...(mode === 'resume' || mode === 'retryRow' || mode === 'retry' ? { before: { status: ownStatus, state: before.state, interruptedReason: before.interruptedReason, pending: before.counts.pending, failed: before.counts.failed } } : {}),
      after: {
        processedThisCall: processed, status: result.status, imported: result.importedRows, failed: result.failedRows,
        ...(target ? { rowId: target.id, rowNumber: target.rowNumber, rowResult: rowOutcome?.status ?? null } : {}),
      },
    });
    return { batch: result, processedThisCall: processed, hasMore: result.status === OrderImportBatchStatus.PROCESSING, ...(rowOutcome ? { row: rowOutcome } : {}) };
  }

  private async rowOutcome(rowId: string) {
    const r = await this.prisma.orderImportRow.findFirst({ where: { id: rowId } });
    if (!r) return null;
    const orders = r.orderId ? await this.prisma.order.findMany({ where: { id: { in: [r.orderId] } }, select: { id: true, orderNumber: true } }) : [];
    return this.rowView(r, new Map<string, string>(orders.map((o: any) => [o.id as string, o.orderNumber as string] as [string, string])));
  }

  private async finish(id: string, lease: Date) {
    const c = await this.rowCounts(id);
    const status = settledBatchStatus(c.validRows, c.failedRows);
    assertTransition(OrderImportBatchStatus.PROCESSING, status);
    const settled = await this.prisma.orderImportBatch.updateMany({
      // only a batch that is still PROCESSING under THIS lease is settled: a batch discarded meanwhile is never reopened or overwritten
      where: { id, lockedAt: lease, status: OrderImportBatchStatus.PROCESSING },
      data: { status, lockedAt: null, ...c, completedAt: status === OrderImportBatchStatus.PROCESSING ? null : new Date() },
    });
    if (settled.count === 0) this.logger.warn(`Historical import batch ${id}: lease was taken over or the batch was closed; the new owner settles the batch`);
  }

  /**
   * The hidden system product that holds items whose product no longer exists. Exactly one row exists (unique slug), so retries and
   * concurrent runs can never create a second one. If anything ever switched it on, this switches it back off: it must never be
   * purchasable. It has no SKU, no variations, no store and no price. Every product listing / search / export / picker / bulk / edit
   * path excludes or refuses it (products/historical-placeholder.util.ts).
   */
  async ensurePlaceholderProduct(): Promise<string> {
    const args = {
      where: { slug: PLACEHOLDER_PRODUCT_SLUG },
      update: { isActive: false, isPublished: false },
      create: {
        name: PLACEHOLDER_PRODUCT_NAME,
        slug: PLACEHOLDER_PRODUCT_SLUG,
        shortDescription: 'System record that holds historical order items whose product no longer exists. Never sold.',
        isActive: false,
        isPublished: false,
      },
      select: { id: true },
    };
    try {
      return (await this.prisma.product.upsert(args)).id;
    } catch (err) {
      // two workers creating it at the same moment: the loser re-reads the winner's row
      if ((err as { code?: string } | null)?.code !== 'P2002') throw err;
      return (await this.prisma.product.upsert(args)).id;
    }
  }

  // One row = one transaction. A failure marks only THIS row; imported rows are untouched, so a retry can never duplicate them
  // (rows are claimed by status inside the transaction and the order is protected by the (importSource, externalOrderId) UNIQUE index).
  private async importRow(batch: any, row: any, actorId: string, allowFailed: boolean, getPlaceholderProductId: () => Promise<string>) {
    if (!row.normalized) {
      await this.markRow(row.id, OrderImportRowStatus.FAILED, ['Row has no validated data; upload the file again']);
      return;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const written = await this.prisma.$transaction(
          (tx) =>
            writeHistoricalOrder(
              tx,
              { recordEvent: recordOrderEvent as any, dbNull: Prisma.DbNull, getPlaceholderProductId },
              { batch: { id: batch.id, source: batch.source }, row: { id: row.id, rowNumber: row.rowNumber }, order: row.normalized, actorId, allowFailed, now: new Date() },
            ),
          { timeout: 30_000, maxWait: 10_000 },
        );
        if (written.created) {
          await this.audit({
            actorId, action: 'order.historical_imported', entityId: written.orderId,
            after: { source: batch.source, legacyOrderId: row.externalOrderId, batchId: batch.id, rowNumber: row.rowNumber },
          });
        }
        return;
      } catch (err) {
        const code = (err as { code?: string } | null)?.code;
        if (code === 'P2034' && attempt < 3) continue; // deadlock / write conflict: safe to retry, the transaction rolled back
        if (err instanceof HistoricalDuplicateError) {
          await this.markRow(row.id, OrderImportRowStatus.DUPLICATE, [err.message]);
          return;
        }
        if (code === 'P2002') {
          // a unique index refused the insert: the legacy reference, the order number or a payment key already exists. Nothing was overwritten.
          await this.markRow(row.id, OrderImportRowStatus.DUPLICATE, ['Already imported, or the order number is already used (concurrent import)']);
          return;
        }
        const safe = err instanceof HistoricalRowError ? err.message : 'Unexpected error while importing this row';
        if (!(err instanceof HistoricalRowError)) {
          // class / Prisma code only: a Prisma error's message embeds the failing query's DATA (customer name, phone, address ...)
          this.logger.error(`Historical import row ${row.id} (batch ${batch.id}) failed: ${err instanceof Error ? err.name : 'error'}${code ? ` ${code}` : ''}`);
        }
        await this.markRow(row.id, OrderImportRowStatus.FAILED, [safe.slice(0, 300)]);
        return;
      }
    }
  }

  private async markRow(id: string, status: OrderImportRowStatus, errors: string[]) {
    await this.prisma.orderImportRow.updateMany({
      where: { id, status: { not: OrderImportRowStatus.IMPORTED } }, // never overwrite a row that was already imported
      data: { status, errors, processedAt: new Date(), ...(status === OrderImportRowStatus.FAILED ? { attempts: { increment: 1 } } : {}) },
    });
  }
}

function addWarning(list: HistoricalWarning[], w: HistoricalWarning) {
  if (!list.some((x) => x.code === w.code)) list.push(w);
}
