/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { ensureOrderPlatform, findPlatformDuplicate, isPlatformIdentityConflict } from '../platform/order-platform.tx';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  OrderImportBatchStatus,
  OrderImportRowStatus,
  OrderSource,
  OrderStatus,
  PaymentStatus,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { AuditLogService } from '../../rbac/audit-log.service';
import {
  allocateOrderNumber,
  resolveOrderStoreId,
} from '../numbering/order-number.db';
import { OrderNumberCollisionError } from '../numbering/order-number.util';
import { runWithOrderAudit } from '../order-audit.util';
import { buildOrderSnapshotFields, recordOrderEvent } from '../order-foundation.util';
import { roundMoney } from '../../../common/utils/money.util';
import type { NormalizedImportOrder } from './order-import.adapter';
import {
  ORDER_IMPORT_ADAPTERS,
  getOrderImportAdapter,
} from './order-import.registry';
import {
  ImportFileError,
  missingColumns,
  parseImportCsv,
  validateImportUpload,
} from './order-import-file.util';
import { markInFileDuplicates } from './order-import-dedupe.util';
import { importFinancialProblems } from './order-import-financial.util';
import {
  IMPORT_RETENTION_COMPLETED_DAYS,
  IMPORT_RETENTION_PREVIEW_DAYS,
} from './order-import-retention.service';
import {
  buildSkuIndex,
  distinctImportSkus,
  importSkuKey,
  importSkuWhere,
  lineSkuProblem,
  skuProblemMessage,
} from './order-import-sku.util';

// ---------------------------------------------------------------------------------------------------------------
// IMPORTED-ORDER CRUD POLICY (intentionally NOT full CRUD; this is a restricted, audit-preserving set)
//
//   Create  : only through preview -> confirm of an uploaded file (orders.import). No single-order "create imported".
//   Read    : the normal order list / detail (orders.view). Source columns (importSource, externalOrderId, externalStatus,
//             externalPaymentStatus, importBatchId, importRowId, importedAt) are admin-only and stripped from customer views.
//   Update  : ALLOWED (orders.update): customer name / phone / e-mail / shipping address (PATCH /orders/:id), and the normal
//             status and payment-status actions under their own permissions.
//             NOT ALLOWED: items, quantities, unit prices, subtotal / discount / delivery / total. Those are the source's
//             recorded snapshot; PATCH /orders/:id/items refuses imported orders. No marketplace-specific edit policy exists
//             because no marketplace sample has been provided.
//   Cancel  : ALLOWED (orders.cancel). Status change only: an imported order never deducted Bikubuy stock, so cancelling,
//             returning or reopening it never restores or deducts stock, and no customer e-mail is sent.
//   Delete  : NOT ALLOWED for imported orders (hard delete is refused). Deleting would free the (source, external order id)
//             pair for re-import and destroy the audit link to the import row. Cancel instead.
//
// RETAINED DATA (order_import_rows), kept until the owner approves a retention policy (nothing is deleted automatically):
//   raw        = the COMPLETE uploaded CSV row as text, i.e. every column of the file, including customer_name,
//                customer_phone, customer_email, shipping_address, and ANY extra columns the file contained;
//   normalized = the adapter's result: externalOrderId, customerName, customerPhone, customerEmail, shippingAddress,
//                order lines (SKU / quantity / unit price), totals, externalStatus, externalPaymentStatus, orderedAt.
//   The row-listing API never returns phone, e-mail or address; only holders of orders.import can read import data at all.
// ---------------------------------------------------------------------------------------------------------------
export const IMPORT_PERMISSION = 'orders.import';
// Rows processed per confirm/retry call. The UI calls again until nothing is left, so one HTTP request never runs
// for an unbounded time and a crash loses at most the row in flight.
export const IMPORT_ROWS_PER_CALL = 200;
const IMPORT_CHUNK = 25;
// A batch lock older than this is considered abandoned (crashed request) and may be taken over.
export const IMPORT_LOCK_LEASE_MS = 5 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const SOURCE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{1,58}[A-Za-z0-9]$/;

class DuplicateExternalOrder extends Error {}

type PreviewRow = {
  rowNumber: number;
  externalOrderId: string | null;
  status: OrderImportRowStatus;
  errors: string[] | null;
  raw: Record<string, string>;
  normalized: NormalizedImportOrder | null;
};

@Injectable()
export class OrderImportService {
  private readonly logger = new Logger(OrderImportService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly auditLog: AuditLogService,
  ) {}

  // Defence in depth: the controller already enforces orders.import; the service re-checks so it stays safe if it is
  // ever called from another entry point.
  private async assertAllowed(actorId: string | undefined) {
    if (
      !actorId ||
      !(await this.permissions.userHasPermission(actorId, IMPORT_PERMISSION))
    ) {
      throw new ForbiddenException(
        `Importing orders requires the "${IMPORT_PERMISSION}" permission.`,
      );
    }
  }

  private async audit(entry: {
    actorId: string;
    action: string;
    entityId: string;
    before?: unknown;
    after?: unknown;
  }) {
    try {
      await this.auditLog.record({ ...entry, module: 'orders' });
    } catch (err) {
      this.logger.warn(
        `Audit write failed (${entry.action}): ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  listAdapters() {
    return ORDER_IMPORT_ADAPTERS.map((a) => ({
      key: a.key,
      label: a.label,
      description: a.description,
      requiresSourceName: a.requiresSourceName,
      fixedSourceName: a.fixedSourceName ?? null,
      requiredColumns: a.requiredColumns,
      optionalColumns: a.optionalColumns,
    }));
  }

  // ------------------------------------------------------------------ preview
  // Parses and validates every row independently and stores the result. NOTHING is written to orders here.
  async preview(
    file: { originalname?: string; size?: number; buffer?: Buffer } | undefined,
    adapterKey: string,
    sourceNameInput: string | undefined,
    actorId: string,
  ) {
    await this.assertAllowed(actorId);
    const adapter = getOrderImportAdapter(adapterKey);
    if (!adapter)
      throw new BadRequestException('Unknown import source adapter');
    const source = adapter.requiresSourceName
      ? (sourceNameInput ?? '').trim()
      : (adapter.fixedSourceName ?? adapter.key);
    if (!SOURCE_NAME_RE.test(source)) {
      throw new BadRequestException(
        'Source name is required (3-60 characters: letters, numbers, space, . _ -)',
      );
    }

    let parsed;
    try {
      const buf = validateImportUpload(file);
      parsed = parseImportCsv(buf);
    } catch (err) {
      if (err instanceof ImportFileError)
        throw new BadRequestException(err.message);
      throw err;
    }
    const missing = missingColumns(parsed.headers, adapter.requiredColumns);
    if (missing.length) {
      throw new BadRequestException(
        `Missing required column(s): ${missing.join(', ')}`,
      );
    }

    // 1) adapter mapping, row by row (independent)
    const rows: PreviewRow[] = parsed.rows.map((raw, i) => {
      const res = adapter.mapRow(raw);
      const ext = (raw['external_order_id'] ?? '').trim().slice(0, 120) || null;
      return res.ok
        ? {
            rowNumber: parsed.rowNumbers?.[i] ?? i + 2, // 11DD: original file row (blank lines counted)
            externalOrderId: res.order.externalOrderId,
            status: OrderImportRowStatus.VALID,
            errors: null,
            raw,
            normalized: res.order,
          }
        : {
            rowNumber: parsed.rowNumbers?.[i] ?? i + 2, // 11DD: original file row (blank lines counted)
            externalOrderId: ext,
            status: OrderImportRowStatus.INVALID,
            errors: res.errors,
            raw,
            normalized: null,
          };
    });

    // 2) already imported (database) + SKU resolution, in bulk
    const validRows = rows.filter(
      (r) => r.status === OrderImportRowStatus.VALID,
    );
    if (validRows.length) {
      const existing = await this.prisma.order.findMany({
        where: {
          importSource: source,
          externalOrderId: { in: validRows.map((r) => r.externalOrderId!) },
        },
        select: { externalOrderId: true, orderNumber: true },
      });
      const existingMap = new Map(
        existing.map((e: any) => [e.externalOrderId, e.orderNumber]),
      );
      for (const r of validRows) {
        const on = existingMap.get(r.externalOrderId!);
        if (on) {
          r.status = OrderImportRowStatus.DUPLICATE;
          r.errors = [`Already imported from "${source}" as order ${on}`];
        }
      }
      const skus = distinctImportSkus(
        validRows
          .filter((r) => r.status === OrderImportRowStatus.VALID)
          .flatMap((r) => r.normalized!.lines.map((l) => l.sku)),
      );
      // Same trim + case-insensitive matching as the real import (shared helpers).
      const found = skus.length
        ? await this.prisma.productVariation.findMany({
            where: importSkuWhere(skus),
            select: { id: true, sku: true },
          })
        : [];
      const skuIndex = buildSkuIndex(found as any[], skus);
      for (const r of validRows) {
        if (r.status !== OrderImportRowStatus.VALID) continue;
        const problems = r
          .normalized!.lines.map((l) => lineSkuProblem(l.sku, skuIndex))
          .filter((p) => p !== null);
        if (problems.length) {
          r.status = OrderImportRowStatus.INVALID;
          r.errors = problems.map((p) => skuProblemMessage(p!));
        }
      }
    }

    // 3) duplicates inside the file (first IMPORTABLE occurrence wins). 11DF: this runs after the database / SKU checks
    // (it used to run before them), so a row that is already invalid or already imported can no longer claim the id and
    // turn a later valid row into a "duplicate" of a row that will never be imported.
markInFileDuplicates<OrderImportRowStatus, PreviewRow>(
      rows.filter((r) => r.status === OrderImportRowStatus.VALID),
      OrderImportRowStatus.VALID,
      OrderImportRowStatus.DUPLICATE,
    );

    const count = (s: OrderImportRowStatus) =>
      rows.filter((r) => r.status === s).length;
    const previousSameFile = await this.prisma.orderImportBatch.findFirst({
      where: {
        source,
        fileHash: parsed.fileHash,
        status: { not: OrderImportBatchStatus.CANCELLED },
      },
      orderBy: { createdAt: 'desc' },
      select: { id: true, status: true, createdAt: true },
    });

    // 11DG: the batch and ALL of its rows are written in ONE transaction. They used to be separate statements, so a
    // database error part-way left a PREVIEWED batch whose counters (totalRows / validRows ...) described rows that were
    // never stored, and Confirm would then import only the rows that happened to exist and report COMPLETED.
    const batch = await this.prisma.$transaction(
      async (tx) => {
        const created = await tx.orderImportBatch.create({
          data: {
            source,
            adapter: adapter.key,
            fileName: (file!.originalname ?? 'upload.csv')
              .replace(/[^\w .()-]/g, '_')
              .slice(0, 255),
            fileHash: parsed.fileHash,
            fileSize: file!.buffer!.length,
            status: OrderImportBatchStatus.PREVIEWED,
            totalRows: rows.length,
            validRows: count(OrderImportRowStatus.VALID),
            invalidRows: count(OrderImportRowStatus.INVALID),
            duplicateRows: count(OrderImportRowStatus.DUPLICATE),
            createdById: actorId,
          },
        });
        for (let i = 0; i < rows.length; i += 500) {
          await tx.orderImportRow.createMany({
            data: rows.slice(i, i + 500).map((r) => ({
              batchId: created.id,
              rowNumber: r.rowNumber,
              externalOrderId: r.externalOrderId,
              status: r.status,
              errors: r.errors ?? undefined,
              raw: r.raw as any,
              normalized: (r.normalized as any) ?? undefined,
            })),
          });
        }
        return created;
      },
      { timeout: 60_000, maxWait: 10_000 },
    );
    await this.audit({
      actorId,
      action: 'order_import.preview',
      entityId: batch.id,
      after: {
        source,
        adapter: adapter.key,
        totalRows: rows.length,
        valid: batch.validRows,
        invalid: batch.invalidRows,
        duplicate: batch.duplicateRows,
      },
    });
    return {
      batch,
      sameFileAlreadyUploaded: previousSameFile
        ? {
            batchId: previousSameFile.id,
            status: previousSameFile.status,
            at: previousSameFile.createdAt,
          }
        : null,
      rows: await this.getRows(batch.id, { page: 1, limit: 100 }, actorId),
    };
  }

  // ----------------------------------------------------------------- reading
  async listBatches(page = 1, limit = 20, actorId?: string) {
    await this.assertAllowed(actorId);
    const take = Math.min(Math.max(limit, 1), 100);
    const skip = (Math.max(page, 1) - 1) * take;
    const [items, total] = await Promise.all([
      this.prisma.orderImportBatch.findMany({
        where: { adapter: { not: 'historical-legacy-v1' } }, // PHASE 08A: historical batches are listed by orders/historical-imports only
        orderBy: { createdAt: 'desc' },
        skip,
        take,
        include: { createdBy: { select: { id: true, name: true } } },
      }),
      this.prisma.orderImportBatch.count({ where: { adapter: { not: 'historical-legacy-v1' } } }),
    ]);
    return { items, total, page: Math.max(page, 1), limit: take };
  }

  async getBatch(id: string, actorId?: string) {
    await this.assertAllowed(actorId);
    const batch = await this.prisma.orderImportBatch.findUnique({
      where: { id },
      include: { createdBy: { select: { id: true, name: true } } },
    });
    if (!batch || batch.adapter === 'historical-legacy-v1') throw new NotFoundException('Import batch not found'); // PHASE 08A: historical batches are read through their own endpoints
    return batch;
  }

  // Row listing deliberately omits phone / address / e-mail: it returns what is needed to understand the result.
  async getRows(
    batchId: string,
    q: { status?: string; page?: number; limit?: number },
    actorId?: string,
  ) {
    await this.assertAllowed(actorId);
    const take = Math.min(Math.max(q.limit ?? 50, 1), 200);
    const page = Math.max(q.page ?? 1, 1);
    const where: Prisma.OrderImportRowWhereInput = { batchId, batch: { adapter: { not: 'historical-legacy-v1' } } }; // PHASE 08A: never the rows of a historical batch
    if (q.status) {
      // own-property check: `in` also matched inherited names such as "toString" / "constructor" (-> a 500 from Prisma)
      if (!Object.prototype.hasOwnProperty.call(OrderImportRowStatus, q.status))
        throw new BadRequestException('Invalid row status filter');
      where.status = q.status as OrderImportRowStatus;
    }
    const [rows, total] = await Promise.all([
      this.prisma.orderImportRow.findMany({
        where,
        orderBy: { rowNumber: 'asc' },
        skip: (page - 1) * take,
        take,
        select: {
          id: true,
          rowNumber: true,
          externalOrderId: true,
          status: true,
          errors: true,
          orderId: true,
          attempts: true,
          processedAt: true,
          normalized: true,
        },
      }),
      this.prisma.orderImportRow.count({ where }),
    ]);
    const orderIds = rows.map((r: any) => r.orderId).filter(Boolean);
    const orders = orderIds.length
      ? await this.prisma.order.findMany({
          where: { id: { in: orderIds } },
          select: { id: true, orderNumber: true },
        })
      : [];
    const num = new Map(orders.map((o: any) => [o.id, o.orderNumber]));
    return {
      items: rows.map((r: any) => ({
        id: r.id,
        rowNumber: r.rowNumber,
        externalOrderId: r.externalOrderId,
        status: r.status,
        errors: r.errors,
        orderId: r.orderId,
        orderNumber: r.orderId ? (num.get(r.orderId) ?? null) : null,
        attempts: r.attempts,
        processedAt: r.processedAt,
        total: r.normalized?.total ?? null,
        itemCount: Array.isArray(r.normalized?.lines)
          ? r.normalized.lines.length
          : null,
      })),
      total,
      page,
      limit: take,
    };
  }

  async cancelPreview(id: string, actorId: string) {
    await this.assertAllowed(actorId);
    const { count } = await this.prisma.orderImportBatch.updateMany({
      where: { id, adapter: { not: 'historical-legacy-v1' }, status: OrderImportBatchStatus.PREVIEWED }, // PHASE 08A
      data: { status: OrderImportBatchStatus.CANCELLED },
    });
    if (count === 0)
      throw new ConflictException(
        'Only a batch that has not been confirmed can be discarded',
      );
    await this.audit({ actorId, action: 'order_import.cancel', entityId: id });
    return this.getBatch(id, actorId);
  }

  // ------------------------------------------------------- confirm / retry
  confirm(id: string, actorId: string) {
    return runWithOrderAudit({ via: 'IMPORT', runId: id }, () => this.run(id, actorId, false)) as Promise<any>;
  }
  retryFailed(id: string, actorId: string) {
    return runWithOrderAudit({ via: 'IMPORT', runId: id }, () => this.run(id, actorId, true)) as Promise<any>;
  }

  private async run(id: string, actorId: string, includeFailed: boolean) {
    await this.assertAllowed(actorId);
    const now = new Date();
    // 11DH: a batch whose uploaded data was removed by the retention policy cannot be imported or retried. Refuse it up
    // front and change NOTHING. It used to be claimed, every row was marked FAILED ("upload the file again") and the
    // batch ended COMPLETED_WITH_ERRORS with a "Retry failed rows" button that could never succeed.
    const scrubbed = await this.prisma.orderImportRow.count({
      where: {
        batchId: id,
        status: {
          in: includeFailed
            ? [OrderImportRowStatus.VALID, OrderImportRowStatus.FAILED]
            : [OrderImportRowStatus.VALID],
        },
        payloadScrubbedAt: { not: null },
      },
    });
    if (scrubbed > 0) {
      throw new ConflictException(
        'The uploaded data for this batch was removed by the retention policy. Upload the file again',
      );
    }
    // 11DH-2: the claim itself carries the retention age, with the SAME cutoffs the retention job uses. A PREVIEWED batch
    // older than IMPORT_RETENTION_PREVIEW_DAYS (or a COMPLETED_WITH_ERRORS one older than IMPORT_RETENTION_COMPLETED_DAYS)
    // is "expired": the job scrubs its rows, so it cannot be claimed whether or not the job has run yet. This closes the
    // race between the scrubbed-rows check above and the claim (the job could scrub in between, and the claim would then
    // mark every row FAILED), and makes the outcome independent of when the 6-hourly job happens to run.
    // PROCESSING batches are never scrubbed, so they carry no age condition.
    const previewCutoff = new Date(
      now.getTime() - IMPORT_RETENTION_PREVIEW_DAYS * DAY_MS,
    );
    const completedCutoff = new Date(
      now.getTime() - IMPORT_RETENTION_COMPLETED_DAYS * DAY_MS,
    );
    const statusGate: Prisma.OrderImportBatchWhereInput[] = includeFailed
      ? [
          { status: OrderImportBatchStatus.PROCESSING },
          {
            status: OrderImportBatchStatus.COMPLETED_WITH_ERRORS,
            // same reference time as the retention job: COALESCE(completedAt, updatedAt)
            OR: [
              { completedAt: { gte: completedCutoff } },
              { completedAt: null, updatedAt: { gte: completedCutoff } },
            ],
          },
        ]
      : [
          { status: OrderImportBatchStatus.PROCESSING },
          {
            status: OrderImportBatchStatus.PREVIEWED,
            createdAt: { gte: previewCutoff },
          },
        ];
    // Atomic claim (compare-and-swap): exactly one request wins the lease. Two concurrent confirms / retries of the same
    // batch cannot both run; the loser is told so. A lease older than IMPORT_LOCK_LEASE_MS (crashed request) is taken over.
    let lease = now; // the lockedAt value THIS request owns; every heartbeat moves it and checks it was not taken over
    const claimed = await this.prisma.orderImportBatch.updateMany({
      where: {
        id,
        // PHASE 08A: historical-import batches (orders/historical-imports) hold a different row shape and have their own
        // confirm / retry; this importer must never claim them.
        adapter: { not: 'historical-legacy-v1' },
        // 11DH: the server mirrors the UI rule "Confirm needs at least one ready row" (validRows is recounted from the
        // rows whenever a run settles, so it can never be lower than what is really left to import).
        ...(includeFailed ? {} : { validRows: { gt: 0 } }),
        AND: [
          { OR: statusGate },
          {
            OR: [
              { lockedAt: null },
              {
                lockedAt: {
                  lt: new Date(now.getTime() - IMPORT_LOCK_LEASE_MS),
                },
              },
            ],
          },
        ],
      },
      data: {
        status: OrderImportBatchStatus.PROCESSING,
        lockedAt: now,
        confirmedAt: now,
      },
    });
    if (claimed.count === 0) {
      const exists = await this.prisma.orderImportBatch.findUnique({
        where: { id },
        select: {
          status: true,
          validRows: true,
          createdAt: true,
          completedAt: true,
          updatedAt: true,
        },
      });
      if (!exists) throw new NotFoundException('Import batch not found');
      if (
        !includeFailed &&
        exists.status === OrderImportBatchStatus.PREVIEWED &&
        exists.validRows === 0
      ) {
        throw new ConflictException(
          'This batch has no rows ready to import; nothing was changed',
        );
      }
      const expired = includeFailed
        ? exists.status === OrderImportBatchStatus.COMPLETED_WITH_ERRORS &&
          (exists.completedAt ?? exists.updatedAt) instanceof Date &&
          (exists.completedAt ?? exists.updatedAt) < completedCutoff
        : exists.status === OrderImportBatchStatus.PREVIEWED &&
          exists.createdAt instanceof Date &&
          exists.createdAt < previewCutoff;
      if (expired) {
        throw new ConflictException(
          'This batch has expired and its uploaded data is removed by the retention policy. Upload the file again',
        );
      }
      throw new ConflictException(
        exists.status === OrderImportBatchStatus.PROCESSING
          ? 'This batch is already being processed by another request'
          : `This batch cannot be ${includeFailed ? 'retried' : 'confirmed'} from status ${exists.status}`,
      );
    }
    const statuses = includeFailed
      ? [OrderImportRowStatus.VALID, OrderImportRowStatus.FAILED]
      : [OrderImportRowStatus.VALID];
    let processed = 0;
    let lost = false;
    // Each row is visited at most once per call, so a row that fails again cannot be picked up twice in the same call.
    //  - CONFIRM walks the VALID rows in file order (rowNumber cursor): a row that fails leaves the VALID set.
    //  - RETRY (11DJ) cannot use a plain rowNumber cursor: failed rows stay FAILED, and every call used to rescan from
    //    row 1, so the first IMPORT_ROWS_PER_CALL persistently-failing rows were re-attempted forever and later FAILED rows
    //    were never reached. Retry now takes the LEAST-attempted rows first (never-tried VALID rows, then the failed rows
    //    that have been tried the fewest times), file order within the same attempt count, and excludes the rows already
    //    visited in this call by id. Repeated retries therefore rotate through every failed row.
    let cursor = 0;
    const seen: string[] = [];
    try {
      // 11DI: read INSIDE the try. It used to sit between the claim and the try/finally, so a failure here left the
      // batch PROCESSING and locked for the whole lease (every retry got "already being processed" for 5 minutes).
      const batch = await this.prisma.orderImportBatch.findUniqueOrThrow({
        where: { id },
      });
      while (processed < IMPORT_ROWS_PER_CALL) {
        const chunk = await this.prisma.orderImportRow.findMany({
          where: {
            batchId: id,
            status: { in: statuses },
            ...(includeFailed
              ? seen.length
                ? { id: { notIn: seen } }
                : {}
              : { rowNumber: { gt: cursor } }),
          },
          orderBy: includeFailed
            ? [{ attempts: 'asc' }, { rowNumber: 'asc' }]
            : { rowNumber: 'asc' },
          take: Math.min(IMPORT_CHUNK, IMPORT_ROWS_PER_CALL - processed),
        });
        if (chunk.length === 0) break;
        for (const row of chunk) {
          await this.importRow(batch, row, actorId, includeFailed);
          processed++;
          cursor = row.rowNumber;
          if (includeFailed) seen.push(row.id);
        }
        // keep the lease alive while working; if another request took the (expired) lease over, stop immediately
        // instead of running side by side with it (rows are claimed per transaction anyway, this just avoids the waste)
        const next = new Date();
        const beat = await this.prisma.orderImportBatch.updateMany({
          where: { id, lockedAt: lease },
          data: { lockedAt: next },
        });
        if (beat.count === 0) {
          lost = true;
          break;
        }
        lease = next;
      }
    } finally {
      // only the lease owner settles the batch / releases the lock; a request that lost it must not clear the new owner's lock
      if (!lost) await this.finish(id, includeFailed, lease);
    }
    const result = await this.getBatch(id, actorId);
    await this.audit({
      actorId,
      action: includeFailed ? 'order_import.retry' : 'order_import.confirm',
      entityId: id,
      after: {
        processedThisCall: processed,
        status: result.status,
        imported: result.importedRows,
        failed: result.failedRows,
      },
    });
    return {
      batch: result,
      processedThisCall: processed,
      hasMore: result.status === OrderImportBatchStatus.PROCESSING,
    };
  }

  // Recount from the rows (the source of truth), release the lease and settle the batch status.
  // 11DH: the batch is settled and unlocked ONLY by the request that still owns the lease (`lease` = the lockedAt value
  // this request last wrote). This also covers the error path: a request that failed after another request had taken its
  // expired lease over used to clear the new owner's lock and overwrite its counters.
  private async finish(id: string, includeFailed: boolean, lease: Date) {
    const grouped = await this.prisma.orderImportRow.groupBy({
      by: ['status'],
      where: { batchId: id },
      _count: { _all: true },
    });
    const n = (s: OrderImportRowStatus) =>
      grouped.find((g: any) => g.status === s)?._count._all ?? 0;
    const pendingValid = n(OrderImportRowStatus.VALID);
    const failed = n(OrderImportRowStatus.FAILED);
    const status =
      pendingValid > 0
        ? OrderImportBatchStatus.PROCESSING
        : failed > 0
          ? OrderImportBatchStatus.COMPLETED_WITH_ERRORS
          : OrderImportBatchStatus.COMPLETED;
    const settled = await this.prisma.orderImportBatch.updateMany({
      where: { id, lockedAt: lease },
      data: {
        status,
        lockedAt: null,
        validRows: pendingValid,
        invalidRows: n(OrderImportRowStatus.INVALID),
        duplicateRows: n(OrderImportRowStatus.DUPLICATE),
        importedRows: n(OrderImportRowStatus.IMPORTED),
        failedRows: failed,
        completedAt:
          status === OrderImportBatchStatus.PROCESSING ? null : new Date(),
      },
    });
    if (settled.count === 0) {
      this.logger.warn(
        `Import batch ${id}: lease was taken over; the new owner settles the batch`,
      );
    }
  }

  // One row = one transaction. A failure marks only THIS row FAILED (with a safe message); successful rows are untouched,
  // so a retry can never duplicate them (rows are claimed by status, and the order is protected by a UNIQUE index).
  // `allowFailed` mirrors the run: confirm may only turn VALID rows into orders, retry may also take FAILED rows. The
  // in-transaction claim enforces it against the CURRENT database status (11DI), not the status the row had when it was read.
  private async importRow(
    batch: any,
    row: any,
    actorId: string,
    allowFailed = true,
  ) {
    const order: NormalizedImportOrder | null = row.normalized as any;
    if (!order) {
      await this.markRow(row.id, OrderImportRowStatus.FAILED, [
        'Row has no validated data; upload the file again',
      ]);
      return;
    }
    // 11DF: re-check the retained source row against the adapter's CURRENT rules before any order is written. Preview
    // stored `normalized` once; a batch previewed before a rule was tightened (e.g. 11DE) would otherwise import rows the
    // current rules reject. Only when the raw row is still retained (retention scrubs it to {} together with `normalized`)
    // and the adapter is known; the stored `normalized` stays what is imported.
    const adapter = getOrderImportAdapter(batch.adapter);
    const raw = row.raw;
    if (
      adapter &&
      raw &&
      typeof raw === 'object' &&
      Object.keys(raw).length > 0
    ) {
      const check = adapter.mapRow(raw as Record<string, string>);
      if (!check.ok) {
        await this.markRow(
          row.id,
          OrderImportRowStatus.INVALID,
          check.errors.map((e) => e.slice(0, 300)),
        );
        return;
      }
    }
    // 11DK: the figures about to be written must be consistent and storable (total = subtotal - discount + delivery, the
    // line totals add up to the subtotal, whole-number quantities, amounts that fit DECIMAL(12,2)). The adapter enforces
    // this when it maps a CSV row, but the service stores the stored `normalized` JSON verbatim and the adapter re-check
    // above only runs while the raw row is retained, so this is the one check every adapter and every row passes through.
    // Before this, a NaN / missing figure was silently stored as 0 and a total that disagreed with its lines was written.
    // The row becomes INVALID (it cannot succeed on a retry either), with a fixed message that carries no customer data.
    const financialProblems = importFinancialProblems(order);
    if (financialProblems.length > 0) {
      await this.markRow(
        row.id,
        OrderImportRowStatus.INVALID,
        financialProblems.map((e) => e.slice(0, 300)),
      );
      return;
    }
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const createdId = await this.prisma.$transaction(async (tx) => {
          // Claim the row inside the transaction: if another worker already imported/claimed it, do nothing.
          const claim = await tx.orderImportRow.updateMany({
            where: {
              id: row.id,
              status: {
                in: allowFailed
                  ? [OrderImportRowStatus.VALID, OrderImportRowStatus.FAILED]
                  : [OrderImportRowStatus.VALID],
              },
            },
            data: { attempts: { increment: 1 } },
          });
          if (claim.count === 0) return null;

          const dupe = await tx.order.findFirst({
            where: {
              importSource: batch.source,
              externalOrderId: order.externalOrderId,
            },
            select: { orderNumber: true },
          });
          if (dupe)
            throw new DuplicateExternalOrder(
              `Already imported from "${batch.source}" as order ${dupe.orderNumber}`,
            );
          // 11EE: same platform identity as the manual / API create (case-insensitive source, covers pre-11EE rows)
          const platform = await ensureOrderPlatform(tx, batch.source);
          if (platform) {
            const dupe2 = await findPlatformDuplicate(tx, platform, order.externalOrderId);
            if (dupe2)
              throw new DuplicateExternalOrder(
                `Already imported from "${batch.source}" as order ${dupe2.orderNumber}`,
              );
          }

          const lineSkus = distinctImportSkus(order.lines.map((l) => l.sku));
          const variations = await tx.productVariation.findMany({
            where: importSkuWhere(lineSkus),
            select: {
              id: true,
              sku: true,
              productId: true,
              product: { select: { id: true, name: true } },
            },
          });
          // trim + case-insensitive, identical to the preview; an ambiguous legacy match is rejected, never guessed.
          const skuIndex = buildSkuIndex(variations as any[], lineSkus);
          const problems = order.lines
            .map((l) => lineSkuProblem(l.sku, skuIndex))
            .filter((p) => p !== null);
          if (problems.length)
            throw new BadRequestException(
              problems
                .slice(0, 5)
                .map((p) => skuProblemMessage(p!))
                .join('; '),
            );

          const storeId = await resolveOrderStoreId(
            tx,
            [...skuIndex.byKey.values()].map((v: any) => v.productId),
          );
          const allocated = await allocateOrderNumber(tx, { storeId });
          let created;
          try {
            created = await tx.order.create({
              data: {
                orderNumber: allocated.orderNumber,
                orderNumberSource: allocated.source,
                externalOrderNumber: allocated.externalOrderNumber,
                storeId,
                customerName: order.customerName,
                customerPhone: order.customerPhone,
                customerEmail: order.customerEmail,
                shippingAddress: order.shippingAddress,
                // Source-provided figures, stored as-is (never recomputed from Bikubuy prices).
                subtotal: roundMoney(order.subtotal),
                discountAmount: roundMoney(order.discountAmount),
                deliveryCharge: roundMoney(order.deliveryCharge),
                platformFee: 0,
                total: roundMoney(order.total),
                createdById: actorId,
                sourcePlatform: OrderSource.OTHER,
                sourceName: platform?.name ?? batch.source,
                ...(platform ? { platformId: platform.id, platformOrderId: order.externalOrderId } : {}),
                // Bikubuy state is NOT derived from the external words: always the neutral starting state.
                status: OrderStatus.PENDING,
                paymentStatus: PaymentStatus.UNPAID,
                importSource: platform?.name ?? batch.source,
                externalOrderId: order.externalOrderId,
                importBatchId: batch.id,
                importRowId: row.id,
                externalStatus: order.externalStatus,
                externalPaymentStatus: order.externalPaymentStatus,
                importedAt: new Date(),
                // 11CA: only the channel is a known fact for an imported order. The file carries no payment method,
                // coupon, delivery zone/estimate or per-line list/cost price, and the CURRENT Bikubuy catalog values
                // are not what applied when the order was placed on the source platform, so every other snapshot
                // column stays NULL rather than being invented.
                ...buildOrderSnapshotFields({ channel: 'CSV_IMPORT' }),
                items: {
                  create: order.lines.map((l) => {
                    const v: any = skuIndex.byKey.get(importSkuKey(l.sku));
                    return {
                      productId: v.productId,
                      productVariationId: v.id,
                      productNameSnapshot: v.product.name,
                      skuSnapshot: l.sku,
                      unitPrice: roundMoney(l.unitPrice),
                      quantity: l.quantity,
                      lineTotal: roundMoney(l.unitPrice * l.quantity),
                    };
                  }),
                },
              },
              select: { id: true },
            });
          } catch (err) {
            if (
              err instanceof Prisma.PrismaClientKnownRequestError &&
              err.code === 'P2002'
            ) {
              if (isPlatformIdentityConflict(err)) {
                throw new DuplicateExternalOrder(
                  `Already imported from "${batch.source}" (concurrent import)`,
                );
              }
              throw new OrderNumberCollisionError(
                'order number collision',
                allocated.orderNumber,
                allocated.source === 'GENERATED',
              );
            }
            throw err;
          }
          // DELIBERATELY ABSENT: no inventory update, no StockLedger row, no coupon claim, no Payment row, no e-mail job.
          await tx.orderImportRow.update({
            where: { id: row.id },
            data: {
              status: OrderImportRowStatus.IMPORTED,
              orderId: created.id,
              errors: Prisma.DbNull,
              processedAt: new Date(),
            },
          });
          // ORDER HISTORY (11CB): the IMPORTED event commits with the order. Its dedupeKey is the import row, so even a
          // re-run of the same row can never record the origin twice. Stock stays untouched (see the note above).
          await recordOrderEvent(tx as any, {
            orderId: created.id,
            orderNumber: allocated.orderNumber,
            type: 'IMPORTED',
            actorType: 'IMPORT',
            actorId,
            channel: 'CSV_IMPORT',
            toStatus: OrderStatus.PENDING,
            toPaymentStatus: PaymentStatus.UNPAID,
            metadata: {
              source: batch.source,
              batchId: batch.id,
              rowId: row.id,
              stock: 'NEUTRAL_IMPORTED',
            },
            dedupeKey: `import:${row.id}:created`,
          });
          return created.id as string;
        });
        if (createdId) {
          await this.audit({
            actorId,
            action: 'order.imported',
            entityId: createdId,
            after: {
              source: batch.source,
              externalOrderId: order.externalOrderId,
              batchId: batch.id,
              rowNumber: row.rowNumber,
            },
          });
        }
        return;
      } catch (err) {
        if (err instanceof OrderNumberCollisionError && attempt < 3) continue;
        if (err instanceof DuplicateExternalOrder) {
          await this.markRow(row.id, OrderImportRowStatus.DUPLICATE, [
            err.message,
          ]);
          return;
        }
        const safe =
          err instanceof BadRequestException
            ? String((err.getResponse() as any)?.message ?? err.message)
            : 'Unexpected error while importing this row';
        if (!(err instanceof BadRequestException)) {
          // Class / Prisma code only: a Prisma error's message and stack embed the failing query's DATA (customer name,
          // phone, address ...), which must never reach the logs.
          const code = (err as { code?: string } | null)?.code;
          this.logger.error(
            `Import row ${row.id} (batch ${batch.id}) failed: ${err instanceof Error ? err.name : 'error'}${code ? ` ${code}` : ''}`,
          );
        }
        await this.markRow(row.id, OrderImportRowStatus.FAILED, [
          safe.slice(0, 300),
        ]);
        return;
      }
    }
  }

  private async markRow(
    id: string,
    status: OrderImportRowStatus,
    errors: string[],
  ) {
    await this.prisma.orderImportRow.updateMany({
      // never overwrite a row that was already imported
      where: { id, status: { not: OrderImportRowStatus.IMPORTED } },
      // the claim's attempts increment rolls back together with a failed transaction, so a failure is counted here
      data: {
        status,
        errors,
        processedAt: new Date(),
        ...(status === OrderImportRowStatus.FAILED
          ? { attempts: { increment: 1 } }
          : {}),
      },
    });
  }
}
