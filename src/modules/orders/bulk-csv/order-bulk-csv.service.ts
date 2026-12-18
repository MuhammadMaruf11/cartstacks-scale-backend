/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-argument */
import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { OrderBulkBatchStatus, OrderBulkOrderStatus, OrderSource, OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { PermissionsService } from '../../rbac/permissions.service';
import { AuditLogService } from '../../rbac/audit-log.service';
import { OrdersService } from '../orders.service';
import { OrderCrudService } from '../crud/order-crud.service';
import { ensureOrderPlatform, findPlatformDuplicate, isPlatformIdentityConflict } from '../platform/order-platform.tx';
import { allocateOrderNumber, resolveOrderStoreId } from '../numbering/order-number.db';
import { OrderNumberCollisionError } from '../numbering/order-number.util';
import { runWithOrderAudit } from '../order-audit.util';
import { buildOrderSnapshotFields, recordOrderEvent } from '../order-foundation.util';
import { ALLOWED_STATUS_TRANSITIONS } from '../order-stock-policy.util';
import { classifyOrderKind } from '../crud/order-crud.util';
import { buildSkuIndex, distinctImportSkus, importSkuWhere } from '../import/order-import-sku.util';
import { buildVariantLabel } from '../../attributes/attribute-engine.util';
import { roundMoney } from '../../../common/utils/money.util';
import { BIKUBUY_KEY, BULK_MAX_BYTES, BULK_MAX_ORDERS, BULK_SAMPLE_FILE, BULK_TEMPLATE_FILE, BulkError, FIELD_GUIDE, SAMPLE_ROWS, BulkFileError, ParsedOrder, TEMPLATE_COLUMNS, buildBulkOrders, centsToMoney, creatableStatuses, errorReportCsv, failedRowsCsv, finalMoney, formatCents, parseBulkCsvText, sampleCsv, skuKey, templateCsv, valueForReport } from './order-bulk-csv.util';
import { BULK_PERMISSION, Planned, PlanCtx, indexExistingOrders, pickSampleVariations, planAll, planOne } from './order-bulk-csv.plan';

export { BULK_PERMISSION };
/** Orders executed per HTTP call; the UI calls again while `hasMore`, so one request never runs unbounded. */
export const BULK_ORDERS_PER_CALL = 50;
export const BULK_LOCK_LEASE_MS = 5 * 60 * 1000;
const MAX_EDITS = 300;

// Checked once per request, then used for every order (the underlying services re-check their own permission anyway).
const PERMISSION_KEYS = [
  'orders.import', 'orders.update', 'orders.edit_pricing', 'orders.delete', 'orders.process', 'orders.cancel', 'orders.ship',
  'orders.deliver', 'orders.return', 'orders.refund',
];

type Outcome = {
  status: 'CREATED' | 'UPDATED' | 'DELETED' | 'UNCHANGED' | 'PARTIAL' | 'FAILED' | 'INVALID';
  errors?: BulkError[];
  warnings?: string[];
  orderId?: string;
  orderNumber?: string;
};


@Injectable()
export class OrderBulkCsvService {
  private readonly logger = new Logger(OrderBulkCsvService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly permissions: PermissionsService,
    private readonly auditLog: AuditLogService,
    private readonly orders: OrdersService,
    private readonly crud: OrderCrudService,
  ) {}

  // ------------------------------------------------------------------------------------------------ basics
  template() {
    return { fileName: BULK_TEMPLATE_FILE, csv: templateCsv() };
  }
  /** Field-by-field help for the upload page (single source of truth: the same file as the parser). */
  guide() {
    return {
      columns: FIELD_GUIDE,
      operations: [
        { operation: 'CREATE', description: 'Record a third-party order (Daraz, Facebook Shop ...). Stock is never changed; it starts Pending and Unpaid unless you set status / payment_status.' },
        { operation: 'UPDATE', description: 'Change an existing order found by platform + platform_order_id or order_number. Only the cells you fill in are changed; blank cells keep the current value.' },
        { operation: 'DELETE', description: 'Move a cancelled website order to Deleted Orders (it can be restored). Third-party orders are cancelled, not deleted.' },
      ],
      limits: { maxOrders: BULK_MAX_ORDERS, maxFileMb: BULK_MAX_BYTES / (1024 * 1024) },
      // example rows for UPDATE / DELETE: illustrations only, never part of the downloadable sample
      examples: SAMPLE_ROWS.filter((r) => r.operation !== 'CREATE'),
    };
  }

  /**
   * 11EK - the downloadable sample is built from YOUR catalogue (real SKUs, real prices) so it passes the same preview
   * validation as any file you would upload. CREATE rows only: importing it can never change or delete an existing order.
   */
  async sample(actorId?: string) {
    await this.assertAllowed(actorId);
    const rows: any[] = await this.prisma.productVariation.findMany({
      where: { sku: { not: null }, product: { isActive: true } },
      select: { id: true, sku: true, price: true, salePrice: true },
      orderBy: { sku: 'asc' },
      take: 60,
    });
    // second, targeted read: a case-variant twin of a picked SKU (which would make it ambiguous) may lie outside the first 60 rows
    const candidates = pickSampleVariations(rows, 6).map((c) => c.sku);
    const confirmRows: any[] = candidates.length
      ? await this.prisma.productVariation.findMany({ where: importSkuWhere(candidates), select: { id: true, sku: true, price: true, salePrice: true } })
      : [];
    const usable = pickSampleVariations(confirmRows, 3);
    if (usable.length === 0) {
      throw new BadRequestException('The sample is built from your catalogue, but no active product variation with a SKU exists yet. Add a product with a SKU first, then download the sample again.');
    }
    const stamp = new Date().toISOString().replace(/\D/g, '').slice(2, 14); // yyMMddHHmmss
    return { fileName: BULK_SAMPLE_FILE, csv: sampleCsv(usable, stamp), skus: usable.map((u) => u.sku) };
  }

  private async assertAllowed(actorId: string | undefined) {
    if (!actorId || !(await this.permissions.userHasPermission(actorId, BULK_PERMISSION))) {
      throw new ForbiddenException(`Bulk order management requires the "${BULK_PERMISSION}" permission.`);
    }
  }

  private async audit(entry: { actorId: string; action: string; entityId: string; after?: unknown }) {
    try {
      await this.auditLog.record({ ...entry, module: 'orders' });
    } catch (err) {
      this.logger.warn(`Audit write failed (${entry.action}): ${err instanceof Error ? err.name : 'error'}`);
    }
  }

  private async loadPerms(actorId: string): Promise<Set<string>> {
    const out = new Set<string>();
    for (const k of PERMISSION_KEYS) if (await this.permissions.userHasPermission(actorId, k)) out.add(k);
    return out;
  }

  private safeMessage(err: unknown): string {
    if (err instanceof HttpException) {
      const r: any = err.getResponse();
      const m = typeof r === 'string' ? r : r?.message;
      return (Array.isArray(m) ? m.join('; ') : String(m ?? err.message)).slice(0, 300);
    }
    if (err instanceof OrderNumberCollisionError) return 'Could not allocate a free order number, please retry';
    // class / Prisma code only: a Prisma error message embeds the failing query's data (customer name, phone ...)
    const code = (err as { code?: string } | null)?.code;
    this.logger.error(`bulk order step failed: ${err instanceof Error ? err.name : 'error'}${code ? ` ${code}` : ''}`);
    return 'Unexpected error while processing this order';
  }

  private buildOptions() {
    return { createStatuses: creatableStatuses(ALLOWED_STATUS_TRANSITIONS as Record<string, string[]>) };
  }

  // ------------------------------------------------------------------------------------------------ upload
  private readUpload(file: { originalname?: string; buffer?: Buffer } | undefined) {
    if (!file?.buffer) throw new BadRequestException('No file uploaded: expected a CSV file in the "file" field.');
    const buf = file.buffer;
    if (buf.length === 0) throw new BadRequestException('The file is empty');
    if (buf.length > BULK_MAX_BYTES) throw new BadRequestException(`The file is larger than ${BULK_MAX_BYTES / (1024 * 1024)} MB`);
    if (!(file.originalname ?? '').toLowerCase().endsWith('.csv')) {
      throw new BadRequestException('Only .csv files are supported (save the sheet as "CSV UTF-8")');
    }
    const sigs: Array<[string, number[]]> = [
      ['ZIP/XLSX', [0x50, 0x4b, 0x03, 0x04]], ['PDF', [0x25, 0x50, 0x44, 0x46]], ['legacy Excel', [0xd0, 0xcf, 0x11, 0xe0]],
      ['PNG', [0x89, 0x50, 0x4e, 0x47]], ['JPEG', [0xff, 0xd8, 0xff]], ['Windows executable', [0x4d, 0x5a]], ['gzip', [0x1f, 0x8b]],
    ];
    for (const [name, bytes] of sigs) if (bytes.every((b, i) => buf[i] === b)) throw new BadRequestException(`This file is a ${name} file, not CSV text`);
    if (buf.includes(0)) throw new BadRequestException('The file contains binary data and is not a valid CSV');
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    } catch {
      throw new BadRequestException('The file is not valid UTF-8 text. Save it as "CSV UTF-8" and try again');
    }
    try {
      return { parsed: parseBulkCsvText(text), hash: createHash('sha256').update(buf).digest('hex'), size: buf.length };
    } catch (err) {
      if (err instanceof BulkFileError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  // ------------------------------------------------------------------------------------------------ planning (database aware)
  private async loadContext(orders: ParsedOrder[], actorId: string): Promise<PlanCtx> {
    const perms = await this.loadPerms(actorId);
    const keys = [...new Set(orders.map((o) => o.platformKey).filter((k) => k && k !== BIKUBUY_KEY))];
    const platforms = keys.length ? await this.prisma.orderPlatform.findMany({ where: { key: { in: keys } }, select: { id: true, key: true, name: true } }) : [];
    const platformsByKey = new Map<string, { id: string; key: string; name: string }>(platforms.map((p: any) => [p.key, p]));

    const select = {
      id: true, orderNumber: true, status: true, paymentStatus: true, deletedAt: true, updatedAt: true, importSource: true,
      externalOrderId: true, externalOrderNumber: true, platformId: true, platformOrderId: true, creationChannel: true, sourceName: true,
      customerName: true, customerPhone: true, customerEmail: true, shippingAddress: true, discountAmount: true, deliveryCharge: true,
      platformFee: true, total: true, paymentMethodSnapshot: true,
      items: { select: { productVariationId: true, quantity: true, unitPrice: true } },
      invoice: { select: { id: true } },
      _count: { select: { payments: true } },
    } as const;
    const found: any[] = [];
    // by platform + platform order id (stored identity AND legacy rows whose importSource differs only in letter case)
    const idsByPlatform = new Map<string, { name: string; ids: Set<string> }>();
    for (const o of orders) {
      if (!o.platformKey || o.platformKey === BIKUBUY_KEY || !o.platformOrderId) continue;
      const e = idsByPlatform.get(o.platformKey) ?? { name: o.platformName, ids: new Set<string>() };
      e.ids.add(o.platformOrderId);
      idsByPlatform.set(o.platformKey, e);
    }
    for (const [key, e] of idsByPlatform) {
      const ids = [...e.ids];
      const pid = platformsByKey.get(key)?.id;
      for (let i = 0; i < ids.length; i += 200) {
        const chunk = ids.slice(i, i + 200);
        found.push(
          ...(await this.prisma.order.findMany({
            where: {
              OR: [
                ...(pid ? [{ platformId: pid, platformOrderId: { in: chunk } }] : []),
                { importSource: { equals: e.name, mode: 'insensitive' as const }, externalOrderId: { in: chunk } },
              ],
            },
            select,
          })),
        );
      }
    }
    // by internal order number (case-insensitive, like the unique index)
    const numbers = [...new Set(orders.map((o) => o.orderNumber).filter(Boolean) as string[])];
    for (let i = 0; i < numbers.length; i += 100) {
      found.push(
        ...(await this.prisma.order.findMany({
          where: { OR: numbers.slice(i, i + 100).map((n) => ({ orderNumber: { equals: n, mode: 'insensitive' as const } })) },
          select,
        })),
      );
    }
    const { byIdentity, byNumber } = indexExistingOrders(found);

    // SKUs of every CREATE / UPDATE line
    const wanted = distinctImportSkus(orders.filter((o) => o.operation !== 'DELETE').flatMap((o) => o.lines.map((l) => l.sku)));
    const variations: any[] = [];
    for (let i = 0; i < wanted.length; i += 200) {
      variations.push(
        ...(await this.prisma.productVariation.findMany({
          where: importSkuWhere(wanted.slice(i, i + 200)),
          select: { id: true, sku: true, productId: true, product: { select: { id: true, name: true } } },
        })),
      );
    }
    const skuIndex = buildSkuIndex(variations, wanted);
    const labels = new Map<string, string>();
    const needLabel = new Set<string>();
    for (const o of orders) for (const l of o.lines) if (l.variation) {
      const v: any = skuIndex.byKey.get(skuKey(l.sku));
      if (v) needLabel.add(v.id);
    }
    if (needLabel.size) {
      const attrs = await this.prisma.productVariationAttributeValue.findMany({
        where: { variationId: { in: [...needLabel] } },
        include: { attribute: true, option: true },
      });
      for (const id of needLabel) labels.set(id, buildVariantLabel(attrs.filter((a: any) => a.variationId === id) as any));
    }
    return { perms, platformsByKey, byIdentity, byNumber, skuIndex, labels };
  }

  private async planAll(orders: ParsedOrder[], actorId: string): Promise<Planned[]> {
    return planAll(orders, await this.loadContext(orders, actorId));
  }

  // ------------------------------------------------------------------------------------------------ preview
  private counts(planned: Planned[]) {
    const c = (s: string) => planned.filter((p) => p.status === s).length;
    const op = (s: string) => planned.filter((p) => p.order.operation === s).length;
    return {
      totalOrders: planned.length, createOps: op('CREATE'), updateOps: op('UPDATE'), deleteOps: op('DELETE'),
      validOrders: c('VALID'), invalidOrders: c('INVALID'), unchangedOrders: c('UNCHANGED'),
    };
  }

  private orderRow(batchId: string, p: Planned) {
    const o = p.order;
    return {
      batchId, groupIndex: o.groupIndex, operation: o.operation, platformName: o.platformName.slice(0, 60) || null,
      platformOrderId: o.platformOrderId, orderNumber: (o.orderNumber ?? p.live?.orderNumber ?? null)?.slice(0, 120) ?? null,
      rowNumbers: o.rows, status: p.status as OrderBulkOrderStatus,
      errors: p.errors.length ? (p.errors as any) : undefined, warnings: p.warnings.length ? p.warnings : undefined,
      summary: p.summary as any, changes: p.changes.length ? (p.changes as any) : undefined,
      processedAt: p.status === 'UNCHANGED' ? new Date() : undefined,
    };
  }

  async preview(file: { originalname?: string; buffer?: Buffer } | undefined, actorId: string) {
    await this.assertAllowed(actorId);
    const { parsed, hash, size } = this.readUpload(file);
    const orders = buildBulkOrders(parsed.rows, this.buildOptions());
    if (orders.length > BULK_MAX_ORDERS) {
      throw new BadRequestException(`This file has ${orders.length} orders; the limit is ${BULK_MAX_ORDERS} per batch. Split it into smaller files`);
    }
    const planned = await this.planAll(orders, actorId);
    const warnings: string[] = [];
    if (parsed.unknownColumns.length) warnings.push(`Ignored unsupported column(s): ${parsed.unknownColumns.join(', ')}. Their values were NOT used.`);
    const prev = await this.prisma.orderBulkBatch.findFirst({
      where: { fileHash: hash, status: { in: [OrderBulkBatchStatus.COMPLETED, OrderBulkBatchStatus.COMPLETED_WITH_ERRORS] } },
      orderBy: { createdAt: 'desc' }, select: { createdAt: true },
    });
    if (prev) warnings.push(`This exact file was already executed on ${prev.createdAt.toISOString().slice(0, 10)}. Executing it again cannot duplicate orders (duplicates are detected), but UPDATE / DELETE rows would be re-applied.`);

    const groupOf = new Map<number, number>();
    for (const o of orders) for (const r of o.rows) groupOf.set(r, o.groupIndex);
    const batch = await this.prisma.$transaction(async (tx) => {
      const b = await tx.orderBulkBatch.create({
        data: {
          fileName: (file!.originalname ?? 'orders.csv').replace(/[^\w .()-]/g, '_').slice(0, 255), fileHash: hash, fileSize: size,
          totalRows: parsed.rows.length, ...this.counts(planned), warnings: warnings.length ? warnings : undefined, createdById: actorId,
        },
      });
      for (let i = 0; i < parsed.rows.length; i += 500) {
        await tx.orderBulkRow.createMany({
          data: parsed.rows.slice(i, i + 500).map((r) => ({ batchId: b.id, rowNumber: r.rowNumber, groupIndex: groupOf.get(r.rowNumber)!, cells: r.cells as any })),
        });
      }
      await tx.orderBulkOrder.createMany({ data: planned.map((p) => this.orderRow(b.id, p)) });
      return b;
    }, { timeout: 60_000, maxWait: 10_000 });
    await this.audit({ actorId, action: 'order_bulk_csv.preview', entityId: batch.id, after: { rows: parsed.rows.length, ...this.counts(planned) } });
    return this.getBatch(batch.id, actorId, true);
  }

  // ------------------------------------------------------------------------------------------------ correction / revalidation
  /** Applies cell corrections (and row removals) to a PREVIEWED batch and validates the WHOLE batch again. */
  async revalidate(id: string, actorId: string, body: { revision: number; edits?: Array<{ rowNumber: number; field: string; value: string }>; removeRows?: number[] }) {
    await this.assertAllowed(actorId);
    const batch = await this.prisma.orderBulkBatch.findUnique({ where: { id }, select: { id: true, status: true, revision: true } });
    if (!batch) throw new NotFoundException('Batch not found');
    if (batch.status !== OrderBulkBatchStatus.PREVIEWED) throw new ConflictException('Only a batch that has not been executed can be corrected');
    if (batch.revision !== body.revision) throw new ConflictException('This preview was changed elsewhere. Reload it and apply your corrections again');
    const edits = body.edits ?? [];
    const removeRows = new Set(body.removeRows ?? []);
    if (edits.length > MAX_EDITS) throw new BadRequestException(`At most ${MAX_EDITS} corrections per request`);
    const rows = await this.prisma.orderBulkRow.findMany({ where: { batchId: id }, orderBy: { rowNumber: 'asc' } });
    if (rows.some((r: any) => r.cells && Object.keys(r.cells).length === 0)) throw new ConflictException('The uploaded data of this batch was removed. Upload the file again');
    const byNo = new Map<number, Record<string, string>>(rows.map((r: any) => [r.rowNumber, { ...(r.cells as Record<string, string>) }]));
    const known = new Set<string>(TEMPLATE_COLUMNS);
    const touched = new Set<number>();
    for (const e of edits) {
      if (!known.has(e.field)) throw new BadRequestException(`"${e.field}" is not a column of the template`);
      const cells = byNo.get(e.rowNumber);
      if (!cells) throw new BadRequestException(`Row ${e.rowNumber} is not part of this batch`);
      if (typeof e.value !== 'string' || Buffer.byteLength(e.value, 'utf8') > 8 * 1024) throw new BadRequestException(`The value for row ${e.rowNumber}, ${e.field} is too long`);
      if (cells[e.field] !== e.value) {
        cells[e.field] = e.value;
        touched.add(e.rowNumber);
      }
    }
    for (const r of removeRows) {
      if (!byNo.has(r)) throw new BadRequestException(`Row ${r} is not part of this batch`);
      byNo.delete(r);
    }
    if (byNo.size === 0) throw new BadRequestException('A batch needs at least one row. Discard it instead');
    const inputs = [...byNo.entries()].sort((a, b) => a[0] - b[0]).map(([rowNumber, cells]) => ({ rowNumber, cells }));
    const orders = buildBulkOrders(inputs, this.buildOptions());
    if (orders.length > BULK_MAX_ORDERS) throw new BadRequestException(`A batch can have at most ${BULK_MAX_ORDERS} orders`);
    const planned = await this.planAll(orders, actorId);
    const groupOf = new Map<number, number>();
    for (const o of orders) for (const r of o.rows) groupOf.set(r, o.groupIndex);

    await this.prisma.$transaction(async (tx) => {
      // compare-and-swap on the revision: two editors can never both win
      const cas = await tx.orderBulkBatch.updateMany({
        where: { id, status: OrderBulkBatchStatus.PREVIEWED, revision: body.revision },
        data: { revision: { increment: 1 }, totalRows: inputs.length, ...this.counts(planned) },
      });
      if (cas.count === 0) throw new ConflictException('This preview was changed elsewhere. Reload it and apply your corrections again');
      if (removeRows.size) await tx.orderBulkRow.deleteMany({ where: { batchId: id, rowNumber: { in: [...removeRows] } } });
      for (const no of touched) if (!removeRows.has(no)) await tx.orderBulkRow.update({ where: { batchId_rowNumber: { batchId: id, rowNumber: no } }, data: { cells: byNo.get(no) as any } });
      for (const [no, g] of groupOf) await tx.orderBulkRow.update({ where: { batchId_rowNumber: { batchId: id, rowNumber: no } }, data: { groupIndex: g } });
      await tx.orderBulkOrder.deleteMany({ where: { batchId: id } });
      await tx.orderBulkOrder.createMany({ data: planned.map((p) => this.orderRow(id, p)) });
    }, { timeout: 60_000, maxWait: 10_000 });
    await this.audit({ actorId, action: 'order_bulk_csv.revalidate', entityId: id, after: { edits: edits.length, removed: removeRows.size, ...this.counts(planned) } });
    return this.getBatch(id, actorId, true);
  }

  // ------------------------------------------------------------------------------------------------ reading
  async listBatches(page = 1, limit = 20, actorId?: string) {
    await this.assertAllowed(actorId);
    const take = Math.min(Math.max(limit || 20, 1), 100);
    const skip = (Math.max(page || 1, 1) - 1) * take;
    const [items, total] = await Promise.all([
      this.prisma.orderBulkBatch.findMany({ orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.orderBulkBatch.count(),
    ]);
    return { items, total, page: Math.max(page || 1, 1), limit: take };
  }

  async getBatch(id: string, actorId?: string, withOrders = false) {
    await this.assertAllowed(actorId);
    const batch = await this.prisma.orderBulkBatch.findUnique({ where: { id } });
    if (!batch) throw new NotFoundException('Batch not found');
    if (!withOrders) return batch;
    const [orders, rows] = await Promise.all([
      this.prisma.orderBulkOrder.findMany({ where: { batchId: id }, orderBy: { groupIndex: 'asc' } }),
      this.prisma.orderBulkRow.findMany({ where: { batchId: id }, orderBy: { rowNumber: 'asc' } }),
    ]);
    const rowsByGroup = new Map<number, any[]>();
    for (const r of rows as any[]) {
      const a = rowsByGroup.get(r.groupIndex) ?? [];
      a.push({ rowNumber: r.rowNumber, cells: r.cells });
      rowsByGroup.set(r.groupIndex, a);
    }
    const orderIds = (orders as any[]).map((o) => o.orderId).filter(Boolean);
    const nums = orderIds.length ? await this.prisma.order.findMany({ where: { id: { in: orderIds } }, select: { id: true, orderNumber: true } }) : [];
    const numById = new Map<string, string>(nums.map((n: any) => [n.id, n.orderNumber]));
    return {
      ...batch,
      orders: (orders as any[]).map((o) => ({
        id: o.id, groupIndex: o.groupIndex, operation: o.operation, platformName: o.platformName, platformOrderId: o.platformOrderId,
        orderNumber: (o.orderId ? numById.get(o.orderId) : null) ?? o.orderNumber, status: o.status, errors: o.errors ?? [], warnings: o.warnings ?? [],
        summary: o.summary ?? {}, changes: o.changes ?? [], orderId: o.orderId, attempts: o.attempts, processedAt: o.processedAt,
        rows: rowsByGroup.get(o.groupIndex) ?? [],
      })),
    };
  }

  async discard(id: string, actorId: string) {
    await this.assertAllowed(actorId);
    const { count } = await this.prisma.orderBulkBatch.updateMany({ where: { id, status: OrderBulkBatchStatus.PREVIEWED }, data: { status: OrderBulkBatchStatus.CANCELLED } });
    if (count === 0) {
      await this.getBatch(id, actorId);
      throw new ConflictException('Only a batch that has not been executed can be discarded');
    }
    await this.scrub(id);
    await this.audit({ actorId, action: 'order_bulk_csv.discard', entityId: id });
    return this.getBatch(id, actorId);
  }

  /** Customer details of an uploaded file are not kept once nothing can run any more (completed without errors, or discarded). */
  private async scrub(batchId: string) {
    await this.prisma.orderBulkRow.updateMany({ where: { batchId }, data: { cells: {} } });
    await this.prisma.orderBulkOrder.updateMany({ where: { batchId }, data: { payloadScrubbedAt: new Date() } });
  }

  private async problemOrders(id: string, statuses: string[]) {
    const orders: any[] = await this.prisma.orderBulkOrder.findMany({ where: { batchId: id, status: { in: statuses as any[] } }, orderBy: { groupIndex: 'asc' } });
    const rows: any[] = await this.prisma.orderBulkRow.findMany({ where: { batchId: id, groupIndex: { in: orders.map((o) => o.groupIndex) } }, orderBy: { rowNumber: 'asc' } });
    return { orders, rows };
  }

  async errorReport(id: string, actorId: string) {
    const batch: any = await this.getBatch(id, actorId);
    const { orders, rows } = await this.problemOrders(id, ['INVALID', 'FAILED', 'PARTIAL']);
    const cellsOf = new Map<number, Record<string, string>>(rows.map((r) => [r.rowNumber, r.cells]));
    const items = orders.flatMap((o) =>
      ((o.errors ?? []) as BulkError[]).map((e) => ({
        row: e.row, order: `${o.platformName ?? ''} / ${o.platformOrderId ?? o.orderNumber ?? ''}`, operation: o.operation, outcome: o.status,
        field: e.field, reason: e.message, value: valueForReport(e.field, cellsOf.get(e.row)),
      })),
    );
    return { fileName: `${this.baseName(batch.fileName)}-error-report.csv`, csv: errorReportCsv(items), count: items.length };
  }

  async failedRows(id: string, actorId: string) {
    const batch: any = await this.getBatch(id, actorId);
    const { orders, rows } = await this.problemOrders(id, ['INVALID', 'FAILED']);
    const byGroup = new Map<number, any>(orders.map((o) => [o.groupIndex, o]));
    const out = rows.filter((r) => byGroup.has(r.groupIndex) && Object.keys(r.cells ?? {}).length > 0).map((r) => {
      const o = byGroup.get(r.groupIndex);
      const msg = ((o.errors ?? []) as BulkError[]).filter((e) => e.row === r.rowNumber).map((e) => `${e.field}: ${e.message}`).join(' | ');
      return { cells: r.cells as Record<string, string>, message: msg };
    });
    return { fileName: `${this.baseName(batch.fileName)}-failed-rows.csv`, csv: failedRowsCsv(out), count: out.length };
  }

  private baseName(n: string) {
    return n.replace(/\.csv$/i, '').replace(/[^\w.-]+/g, '_').slice(0, 80) || 'bulk-orders';
  }

  // ------------------------------------------------------------------------------------------------ execution
  confirm(id: string, actorId: string) {
    return runWithOrderAudit({ via: 'BULK_CSV', runId: id }, () => this.run(id, actorId, false)) as Promise<any>;
  }
  retry(id: string, actorId: string) {
    return runWithOrderAudit({ via: 'BULK_CSV', runId: id }, () => this.run(id, actorId, true)) as Promise<any>;
  }

  private async run(id: string, actorId: string, retry: boolean) {
    await this.assertAllowed(actorId);
    const now = new Date();
    const expired = new Date(now.getTime() - BULK_LOCK_LEASE_MS);
    const free: Prisma.OrderBulkBatchWhereInput = { OR: [{ lockedAt: null }, { lockedAt: { lt: expired } }] };
    let claimed = 0;
    if (!retry) {
      // first call: PREVIEWED -> PROCESSING (also stops any further correction: the revision no longer matters)
      claimed = (await this.prisma.orderBulkBatch.updateMany({
        where: { id, status: OrderBulkBatchStatus.PREVIEWED, validOrders: { gt: 0 } },
        data: { status: OrderBulkBatchStatus.PROCESSING, lockedAt: now, confirmedAt: now },
      })).count;
    }
    if (claimed === 0) {
      // follow-up calls of a running batch (lease free or expired), and retries of a finished one
      claimed = (await this.prisma.orderBulkBatch.updateMany({
        where: { id, AND: [free, { status: retry ? { in: [OrderBulkBatchStatus.COMPLETED_WITH_ERRORS, OrderBulkBatchStatus.PROCESSING] } : OrderBulkBatchStatus.PROCESSING }] },
        data: { status: OrderBulkBatchStatus.PROCESSING, lockedAt: now },
      })).count;
    }
    if (claimed === 0) {
      const b = await this.prisma.orderBulkBatch.findUnique({ where: { id }, select: { status: true, validOrders: true } });
      if (!b) throw new NotFoundException('Batch not found');
      if (b.status === OrderBulkBatchStatus.PREVIEWED && b.validOrders === 0) throw new ConflictException('This batch has no valid orders to execute; nothing was changed');
      throw new ConflictException(b.status === OrderBulkBatchStatus.PROCESSING ? 'This batch is being processed by another request' : `This batch cannot be ${retry ? 'retried' : 'executed'} from status ${b.status}`);
    }

    const statuses = retry ? ['VALID', 'FAILED', 'PROCESSING'] : ['VALID'];
    let lease = now;
    let lost = false;
    let processed = 0;
    const seen: string[] = [];
    try {
      const batch: any = await this.prisma.orderBulkBatch.findUniqueOrThrow({ where: { id } });
      while (processed < BULK_ORDERS_PER_CALL) {
        const next: any = (await this.prisma.orderBulkOrder.findMany({
          where: { batchId: id, status: { in: statuses as any[] }, ...(seen.length ? { id: { notIn: seen } } : {}) },
          orderBy: retry ? [{ attempts: 'asc' }, { groupIndex: 'asc' }] : { groupIndex: 'asc' },
          take: 1,
        }))[0];
        if (!next) break;
        seen.push(next.id);
        const beat = new Date();
        const hb = await this.prisma.orderBulkBatch.updateMany({ where: { id, lockedAt: lease }, data: { lockedAt: beat } });
        if (hb.count === 0) {
          lost = true;
          break;
        }
        lease = beat;
        // atomic per-order claim: two runs can never both execute the same order
        const claim = await this.prisma.orderBulkOrder.updateMany({ where: { id: next.id, status: { in: statuses as any[] } }, data: { status: OrderBulkOrderStatus.PROCESSING, attempts: { increment: 1 } } });
        if (claim.count === 0) continue;
        let outcome: Outcome;
        try {
          outcome = await this.executeOne(batch, next, actorId);
        } catch (err) {
          outcome = { status: 'FAILED', errors: [{ row: next.rowNumbers?.[0] ?? 0, field: 'operation', message: this.safeMessage(err) }] };
        }
        await this.prisma.orderBulkOrder.update({
          where: { id: next.id },
          data: {
            status: outcome.status as OrderBulkOrderStatus,
            errors: outcome.errors?.length ? (outcome.errors as any) : Prisma.DbNull,
            warnings: outcome.warnings?.length ? outcome.warnings : (next.warnings ?? undefined),
            orderId: outcome.orderId ?? undefined,
            orderNumber: outcome.orderNumber ?? undefined,
            processedAt: new Date(),
          },
        });
        processed++;
      }
    } finally {
      if (!lost) await this.finish(id, lease);
    }
    const result: any = await this.getBatch(id, actorId);
    await this.audit({ actorId, action: retry ? 'order_bulk_csv.retry' : 'order_bulk_csv.execute', entityId: id, after: { processedThisCall: processed, status: result.status, created: result.createdOrders, updated: result.updatedOrders, deleted: result.deletedOrders, failed: result.failedOrders, partial: result.partialOrders } });
    return { batch: result, processedThisCall: processed, hasMore: result.status === OrderBulkBatchStatus.PROCESSING };
  }

  private async finish(id: string, lease: Date) {
    const grouped = await this.prisma.orderBulkOrder.groupBy({ by: ['status'], where: { batchId: id }, _count: { _all: true } });
    const n = (s: string) => (grouped as any[]).find((g) => g.status === s)?._count._all ?? 0;
    const valid = n('VALID');
    const failed = n('FAILED') + n('PROCESSING'); // a stranded PROCESSING order is retryable, so it counts as failed
    const bad = failed + n('INVALID') + n('PARTIAL');
    const status = valid > 0 ? OrderBulkBatchStatus.PROCESSING : bad > 0 ? OrderBulkBatchStatus.COMPLETED_WITH_ERRORS : OrderBulkBatchStatus.COMPLETED;
    const settled = await this.prisma.orderBulkBatch.updateMany({
      where: { id, lockedAt: lease },
      data: {
        status, lockedAt: null, validOrders: valid, invalidOrders: n('INVALID'), unchangedOrders: n('UNCHANGED'), createdOrders: n('CREATED'),
        updatedOrders: n('UPDATED'), deletedOrders: n('DELETED'), partialOrders: n('PARTIAL'), failedOrders: failed,
        completedAt: status === OrderBulkBatchStatus.PROCESSING ? null : new Date(),
      },
    });
    if (settled.count === 0) this.logger.warn(`bulk batch ${id}: lease was taken over; the new owner settles the batch`);
    else if (status === OrderBulkBatchStatus.COMPLETED) await this.scrub(id);
  }

  /** One order. Re-plans against the LIVE database (the preview may be minutes old) and never guesses. */
  private async executeOne(batch: any, row: any, actorId: string): Promise<Outcome> {
    const rows: any[] = await this.prisma.orderBulkRow.findMany({ where: { batchId: batch.id, groupIndex: row.groupIndex }, orderBy: { rowNumber: 'asc' } });
    if (rows.length === 0 || rows.some((r) => !r.cells || Object.keys(r.cells).length === 0)) {
      return { status: 'FAILED', errors: [{ row: row.rowNumbers?.[0] ?? 0, field: 'operation', message: 'The uploaded data of this order was removed. Upload the file again' }] };
    }
    const parsedAll = buildBulkOrders(rows.map((r) => ({ rowNumber: r.rowNumber, cells: r.cells })), this.buildOptions());
    const o = parsedAll[0];
    if (!o || parsedAll.length !== 1) return { status: 'FAILED', errors: [{ row: rows[0].rowNumber, field: 'operation', message: 'This order no longer parses as one order. Upload the file again' }] };
    const ctx = await this.loadContext([o], actorId);
    const plan = planOne(o, ctx);
    const rowTag = o.rows[0];

    // CREATE recovery: a previous attempt may have committed the order and lost its reply
    if (o.operation === 'CREATE') {
      const mine = await this.prisma.order.findFirst({ where: { importRowId: row.id }, select: { id: true, orderNumber: true } });
      if (mine) return { status: 'CREATED', orderId: mine.id, orderNumber: mine.orderNumber, warnings: ['Recovered: this order was already created by an earlier attempt of this row'] };
    }
    if (plan.errors.length) return { status: 'FAILED', errors: plan.errors.map((e) => ({ ...e, message: `${e.message} (changed since the preview: validate the file again)`.slice(0, 300) })) };
    const fail = (field: string, err: unknown, status: Outcome['status'] = 'FAILED'): Outcome => ({ status, errors: [{ row: rowTag, field, message: this.safeMessage(err) }] });

    if (o.operation === 'DELETE') {
      try {
        await this.orders.remove(plan.live.id, actorId, o.deleteReason ?? 'Bulk CSV delete');
        return { status: 'DELETED', orderId: plan.live.id, orderNumber: plan.live.orderNumber };
      } catch (err) {
        return fail('operation', err);
      }
    }
    if (o.operation === 'UPDATE') return this.executeUpdate(plan, o, actorId, rowTag);
    return this.executeCreate(batch, row, plan, o, actorId, rowTag, fail);
  }

  private async executeUpdate(plan: Planned, o: ParsedOrder, actorId: string, rowTag: number): Promise<Outcome> {
    const live = plan.live;
    const diff = plan.diff!;
    if (diff.changes.length === 0) {
      return { status: 'UNCHANGED', orderId: live.id, orderNumber: live.orderNumber, warnings: ['No changes: the order already has these values'] };
    }
    const website = classifyOrderKind(live) === 'WEBSITE';
    let applied = false;
    const stepFail = (field: string, err: unknown): Outcome => ({
      status: applied ? 'PARTIAL' : 'FAILED', orderId: live.id, orderNumber: live.orderNumber,
      errors: [{ row: rowTag, field, message: `${applied ? 'Earlier changes of this row WERE saved. ' : ''}${this.safeMessage(err)}`.slice(0, 300) }],
    });
    if (diff.detailFields.length || diff.moneyFields.length) {
      const dto: any = {};
      if (diff.detailFields.includes('customer_name')) dto.customerName = o.customerName;
      if (diff.detailFields.includes('customer_phone')) dto.customerPhone = o.customerPhone;
      if (diff.detailFields.includes('customer_email')) dto.customerEmail = o.customerEmail;
      if (diff.detailFields.includes('shipping_address')) dto.shippingAddress = o.shippingAddress;
      try {
        if (website) await this.crud.updateWebsite(live.id, dto, actorId);
        else {
          if (diff.detailFields.includes('payment_method')) dto.paymentMethod = o.paymentMethod ?? '';
          if (diff.moneyFields.includes('items')) dto.items = plan.resolved!.map((l) => ({ productVariationId: l.variationId, quantity: l.quantity, unitPrice: centsToMoney(l.unitPriceCents) }));
          if (diff.moneyFields.includes('discount')) dto.discountAmount = centsToMoney(o.discountCents!);
          if (diff.moneyFields.includes('delivery_charge')) dto.deliveryCharge = centsToMoney(o.deliveryCents!);
          dto.expectedUpdatedAt = new Date(live.updatedAt).toISOString();
          await this.crud.updateThirdParty(live.id, dto, actorId);
        }
        applied = true;
      } catch (err) {
        return stepFail(diff.detailFields[0] ?? diff.moneyFields[0] ?? 'operation', err);
      }
    }
    if (diff.statusChange) {
      try {
        await this.orders.updateStatus(live.id, diff.statusChange.to as OrderStatus, actorId);
        applied = true;
      } catch (err) {
        return stepFail('status', err);
      }
    }
    if (diff.paymentChange) {
      try {
        await this.orders.updatePaymentStatus(live.id, diff.paymentChange.to as PaymentStatus, actorId);
        applied = true;
      } catch (err) {
        return stepFail('payment_status', err);
      }
    }
    return { status: 'UPDATED', orderId: live.id, orderNumber: live.orderNumber };
  }

  private async executeCreate(batch: any, row: any, plan: Planned, o: ParsedOrder, actorId: string, rowTag: number, fail: (f: string, e: unknown, s?: Outcome['status']) => Outcome): Promise<Outcome> {
    const resolved = plan.resolved!;
    const money = finalMoney({ discountCents: 0, deliveryCents: 0, platformFeeCents: o.platformFeeCents ?? 0 }, { discountCents: o.discountCents, deliveryCents: o.deliveryCents }, resolved);
    let createdId: string;
    let orderNumber: string;
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          const res = await this.prisma.$transaction(async (tx) => {
            const platform = await ensureOrderPlatform(tx, o.platformName);
            if (!platform) throw new BadRequestException('platform is not usable');
            const dupe = await findPlatformDuplicate(tx, platform, o.platformOrderId!);
            if (dupe) throw new ConflictException(`Already exists as order ${dupe.orderNumber}`);
            const storeId = await resolveOrderStoreId(tx, [...plan.variations.values()].map((v: any) => v.productId));
            const allocated = await allocateOrderNumber(tx, { storeId });
            let created: { id: string };
            try {
              created = await tx.order.create({
                data: {
                  orderNumber: allocated.orderNumber, orderNumberSource: allocated.source, externalOrderNumber: allocated.externalOrderNumber, storeId,
                  customerName: o.customerName!, customerPhone: o.customerPhone!, customerEmail: o.customerEmail ?? null, shippingAddress: o.shippingAddress!,
                  subtotal: roundMoney(centsToMoney(money.subtotalCents)), discountAmount: roundMoney(centsToMoney(money.discountCents)),
                  deliveryCharge: roundMoney(centsToMoney(money.deliveryCents)), platformFee: roundMoney(centsToMoney(money.platformFeeCents)),
                  total: roundMoney(centsToMoney(money.totalCents)),
                  createdById: actorId, customerId: null, sourcePlatform: OrderSource.OTHER, sourceName: platform.name,
                  platformId: platform.id, platformOrderId: o.platformOrderId!,
                  // always the neutral starting state; the requested status / payment are applied through the normal services below
                  status: OrderStatus.PENDING, paymentStatus: PaymentStatus.UNPAID,
                  importSource: platform.name, externalOrderId: o.platformOrderId!, importBatchId: batch.id, importRowId: row.id, importedAt: new Date(),
                  ...buildOrderSnapshotFields({ channel: 'CSV_IMPORT', paymentMethod: o.paymentMethod ?? undefined }),
                  items: {
                    create: resolved.map((l) => {
                      const v: any = plan.variations.get(l.variationId);
                      const src = o.lines.find((x) => skuKey(x.sku) === skuKey(v.sku))?.sku ?? v.sku;
                      return {
                        productId: v.productId, productVariationId: v.id, productNameSnapshot: v.product.name, skuSnapshot: src ?? v.sku ?? null,
                        unitPrice: roundMoney(centsToMoney(l.unitPriceCents)), quantity: l.quantity, lineTotal: roundMoney(centsToMoney(l.unitPriceCents * l.quantity)),
                      };
                    }),
                  },
                },
                select: { id: true },
              });
            } catch (err) {
              if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
                if (isPlatformIdentityConflict(err)) throw new ConflictException('Already exists (created by a concurrent request)');
                throw new OrderNumberCollisionError('order number collision', allocated.orderNumber, allocated.source === 'GENERATED');
              }
              throw err;
            }
            // third-party orders are stock-neutral: no inventory, ledger, coupon, payment row or e-mail job
            await recordOrderEvent(tx as any, {
              orderId: created.id, orderNumber: allocated.orderNumber, type: 'IMPORTED', actorType: 'IMPORT', actorId, channel: 'CSV_IMPORT',
              toStatus: OrderStatus.PENDING, toPaymentStatus: PaymentStatus.UNPAID,
              metadata: { source: platform.name, bulkBatchId: batch.id, stock: 'NEUTRAL_IMPORTED' }, dedupeKey: `bulkcsv:${row.id}:created`,
            });
            return { id: created.id, orderNumber: allocated.orderNumber };
          });
          createdId = res.id;
          orderNumber = res.orderNumber;
          break;
        } catch (err) {
          if (err instanceof OrderNumberCollisionError && err.retryable && attempt < 3) continue;
          throw err;
        }
      }
    } catch (err) {
      return fail(o.identityField, err);
    }
    await this.audit({ actorId, action: 'order.bulk_csv_create', entityId: createdId, after: { source: o.platformName, platformOrderId: o.platformOrderId, batchId: batch.id, itemCount: resolved.length, total: formatCents(money.totalCents) } });

    const partial = (field: string, err: unknown): Outcome => ({
      status: 'PARTIAL', orderId: createdId, orderNumber,
      errors: [{ row: rowTag, field, message: `Order ${orderNumber} WAS created, but ${this.safeMessage(err)}`.slice(0, 300) }],
    });
    if (o.status && o.status !== 'PENDING') {
      try {
        await this.orders.updateStatus(createdId, o.status as OrderStatus, actorId);
      } catch (err) {
        return partial('status', err);
      }
    }
    if (o.paymentStatus && o.paymentStatus !== 'UNPAID') {
      try {
        await this.orders.updatePaymentStatus(createdId, o.paymentStatus as PaymentStatus, actorId);
      } catch (err) {
        return partial('payment_status', err);
      }
    }
    return { status: 'CREATED', orderId: createdId, orderNumber };
  }
}
