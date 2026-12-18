import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { OrderStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PermissionsService } from '../rbac/permissions.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { OrdersService } from './orders.service';
import { STATUS_PERMISSION } from './order-status-permission';
import { BulkOrderStatusDto } from './dto/bulk-order-status.dto';
import {
  BulkItemResult,
  BulkResult,
  buildBulkResult,
  dedupeIds,
} from '../../common/utils/bulk.util';
import { ALLOWED_STATUS_TRANSITIONS } from './order-stock-policy.util';
import { runWithOrderAudit } from './order-audit.util';
import { classifyStatusChange } from './bulk-actions/order-bulk-actions.util';
import { describeBulkFailure } from './bulk-actions/bulk-failure';

// PER-ORDER ATOMICITY, PARTIAL SUCCESS.
//
// 11EG: the target is any status the single-order path offers (except PENDING). Each order is judged against its OWN
// transition table (classifyStatusChange); reopening a finished order is skipped (it re-deducts stock and needs
// orders.force_process, so it stays a single-order action).
//
// This does NOT re-implement order processing. Every order is advanced by the
// very same OrdersService.updateStatus() the single-order screen calls, so the
// transition table, the per-target permission check, the compare-and-swap
// against concurrent changes, stock handling, invoice issuing at CONFIRMED,
// audit entries and emails are all identical. Orders are processed one after
// another, each in its own transaction (no giant multi-order transaction / lock).
//
// Responses carry only the order number, status and a safe reason — never
// customer name, phone, address or payment data.
@Injectable()
export class OrdersBulkService {
  private readonly logger = new Logger(OrdersBulkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly permissions: PermissionsService,
    private readonly auditLog: AuditLogService,
  ) {}

  async advanceStatus(dto: BulkOrderStatusDto, actorId: string): Promise<BulkResult> {
    const target = dto.status as OrderStatus;
    const dryRun = dto.dryRun === true;

    // Request-level authorization, server-side, before anything is read or written.
    // The controller already enforces orders.bulk_update; it is re-checked here so the
    // service stays safe if it is ever called from another entry point.
    if (!(await this.permissions.userHasPermission(actorId, 'orders.bulk_update'))) {
      throw new ForbiddenException('Bulk order actions require the "orders.bulk_update" permission.');
    }
    const needed = STATUS_PERMISSION[target] ?? 'orders.process';
    if (!(await this.permissions.userHasPermission(actorId, needed))) {
      throw new ForbiddenException(`Moving orders to ${target} requires the "${needed}" permission.`);
    }

    const { unique } = dedupeIds(dto.ids);
    if (unique.length === 0) throw new BadRequestException('Select at least one order');

    const rows = await this.prisma.order.findMany({
      // 11ED-A: soft-deleted orders are not part of any operational workflow; they report as "Order not found" here.
      where: { id: { in: unique }, deletedAt: null, offloadedAt: null },
      select: { id: true, orderNumber: true, status: true },
    });
    const byId = new Map(rows.map((o) => [o.id, o]));

    const results: BulkItemResult[] = [];
    for (const id of unique) {
      const order = byId.get(id);
      if (!order) {
        results.push({ id, outcome: 'failed', reason: 'Order not found' });
        continue;
      }
      const verdict = classifyStatusChange(order.status, target, ALLOWED_STATUS_TRANSITIONS);
      const base = { id, label: order.orderNumber, from: order.status, to: target };

      if (verdict.kind === 'unchanged') {
        results.push({ ...base, outcome: 'unchanged', reason: `Already ${target}` });
        continue;
      }
      if (verdict.kind === 'skipped') {
        results.push({ ...base, outcome: 'skipped', reason: verdict.reason });
        continue;
      }
      if (dryRun) {
        results.push({ ...base, outcome: 'updated' });
        continue;
      }

      // Re-validated against the live row inside updateStatus (compare-and-swap).
      try {
        await runWithOrderAudit({ via: 'BULK_ACTION' }, () => this.orders.updateStatus(id, target, actorId));
        results.push({ ...base, outcome: 'updated' });
      } catch (err) {
        results.push({ ...base, ...this.describeFailure(err, order.orderNumber) });
      }
    }

    const result = buildBulkResult({ dryRun, requested: dto.ids.length, unique: unique.length, results });
    if (!dryRun) await this.audit(actorId, target, result);
    return result;
  }

  private describeFailure(err: unknown, orderNumber: string): Pick<BulkItemResult, 'outcome' | 'reason'> {
    return describeBulkFailure(err, orderNumber, this.logger);
  }

  private async audit(actorId: string, target: OrderStatus, result: BulkResult) {
    try {
      await this.auditLog.record({
        actorId,
        action: 'orders.bulk_status',
        module: 'orders',
        entityId: null,
        after: {
          target,
          summary: result.summary,
          updatedIds: result.results.filter((r) => r.outcome === 'updated').map((r) => r.id),
          problems: result.results
            .filter((r) => r.outcome === 'failed' || r.outcome === 'skipped')
            .map((r) => ({ id: r.id, outcome: r.outcome, reason: r.reason })),
        },
      });
    } catch (err) {
      this.logger.error(`audit log write failed for orders.bulk_status: ${err instanceof Error ? err.message : err}`);
    }
  }
}
