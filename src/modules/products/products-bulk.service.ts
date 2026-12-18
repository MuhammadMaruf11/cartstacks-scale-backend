import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { EXCLUDE_HISTORICAL_PLACEHOLDER } from './historical-placeholder.util';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { PermissionsService } from '../rbac/permissions.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { StoreRelationsService } from '../stores/store-relations.service';
import { ProductLiveService } from './product-live.service';
import { Prisma } from '@prisma/client';
import { BulkProductCategoryDto, BulkProductDeleteDto, BulkProductFlagsDto } from './dto/bulk-products.dto';
import {
  FLAG_KEYS,
  FlagFields,
  hasAnyFlag,
  requiredFlagPermissions,
} from './product-flag-permissions.util';
import {
  BulkItemResult,
  BulkResult,
  buildBulkResult,
  dedupeIds,
} from '../../common/utils/bulk.util';

// PARTIAL-SUCCESS bulk operations on products. Each product is validated on its
// own against its CURRENT database row; only products that really need a change
// are written, in one set-based statement. Nothing here touches variations,
// prices or stock.
@Injectable()
export class ProductsBulkService {
  private readonly logger = new Logger(ProductsBulkService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly permissions: PermissionsService,
    private readonly storeRelations: StoreRelationsService,
    private readonly productLive: ProductLiveService,
    private readonly auditLog: AuditLogService,
  ) {}

  // ---- flags (active / published / new / featured / best selling) ----------
  async updateFlags(dto: BulkProductFlagsDto, actorId: string): Promise<BulkResult> {
    const flags: FlagFields = dto.flags ?? {};
    if (!hasAnyFlag(flags)) {
      throw new BadRequestException(
        'At least one flag field (isActive, isPublished, isNew, isFeatured, isBestSelling) must be provided.',
      );
    }

    // AUTHORIZATION is request-level and enforced here on the server, with the
    // exact per-field permissions the single-product route uses. A caller lacking
    // one gets 403 for the whole request — nothing is partially applied.
    for (const permission of requiredFlagPermissions(flags)) {
      if (!(await this.permissions.userHasPermission(actorId, permission))) {
        throw new ForbiddenException(
          `Missing required permission "${permission}" to change the requested field(s).`,
        );
      }
    }

    const dryRun = dto.dryRun === true;
    const { unique } = dedupeIds(dto.ids);
    const products = await this.prisma.product.findMany({
      where: { id: { in: unique }, ...EXCLUDE_HISTORICAL_PLACEHOLDER },
      select: { id: true, name: true, isActive: true, isPublished: true, isNew: true, isFeatured: true, isBestSelling: true },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    const results: BulkItemResult[] = [];
    const toChange: string[] = [];
    for (const id of unique) {
      const p = byId.get(id);
      if (!p) {
        results.push({ id, outcome: 'failed', reason: 'Product not found' });
        continue;
      }
      const differs = FLAG_KEYS.filter((k) => flags[k] !== undefined && p[k] !== flags[k]);
      if (differs.length === 0) {
        results.push({ id, label: p.name, outcome: 'unchanged', reason: 'Already has the requested value(s)' });
        continue;
      }
      toChange.push(id);
      results.push({
        id,
        label: p.name,
        outcome: 'updated',
        from: differs.map((k) => `${k}=${String(p[k])}`).join(', '),
        to: differs.map((k) => `${k}=${String(flags[k])}`).join(', '),
      });
    }

    if (!dryRun && toChange.length > 0) {
      const data: Record<string, boolean> = {};
      for (const k of FLAG_KEYS) if (flags[k] !== undefined) data[k] = flags[k] as boolean;

      const { count } = await this.prisma.product.updateMany({ where: { id: { in: toChange } }, data });
      if (count !== toChange.length) {
        // Some product was deleted between the read and the write: re-check,
        // never report a record as updated if it was not.
        const still = new Set(
          (await this.prisma.product.findMany({ where: { id: { in: toChange } }, select: { id: true } })).map((p) => p.id),
        );
        for (const r of results) {
          if (r.outcome === 'updated' && !still.has(r.id)) {
            r.outcome = 'failed';
            r.reason = 'Product was removed during the operation';
            delete r.from;
            delete r.to;
          }
        }
      }
      await this.afterWrite(results.filter((r) => r.outcome === 'updated').map((r) => r.id));
    }

    const result = buildBulkResult({ dryRun, requested: dto.ids.length, unique: unique.length, results });
    if (!dryRun) await this.audit(actorId, 'products.bulk_flags', { flags, summary: result.summary }, results);
    return result;
  }

  // ---- category assignment --------------------------------------------------
  async assignCategory(dto: BulkProductCategoryDto, actorId: string): Promise<BulkResult> {
    const dryRun = dto.dryRun === true;
    const category = await this.prisma.category.findUnique({
      where: { id: dto.categoryId },
      select: { id: true, name: true },
    });
    if (!category) throw new BadRequestException('Category not found');

    const { unique } = dedupeIds(dto.ids);
    const products = await this.prisma.product.findMany({
      where: { id: { in: unique }, ...EXCLUDE_HISTORICAL_PLACEHOLDER },
      select: { id: true, name: true, categoryId: true, brandId: true, stores: { select: { storeId: true } } },
    });
    const byId = new Map(products.map((p) => [p.id, p]));

    const results: BulkItemResult[] = [];
    const toChange: string[] = [];
    for (const id of unique) {
      const p = byId.get(id);
      if (!p) {
        results.push({ id, outcome: 'failed', reason: 'Product not found' });
        continue;
      }
      if (p.categoryId === category.id) {
        results.push({ id, label: p.name, outcome: 'unchanged', reason: 'Already in this category' });
        continue;
      }
      // The SAME shop/category/brand compatibility rule the single-product edit
      // applies. A mismatch is a business conflict -> "skipped" with the reason.
      try {
        await this.storeRelations.assertProductFitsStores(
          { categoryId: category.id, brandId: p.brandId },
          p.stores.map((s) => s.storeId),
        );
      } catch (err) {
        if (err instanceof ConflictException) {
          const body = err.getResponse() as { message?: string };
          results.push({ id, label: p.name, outcome: 'skipped', reason: body?.message ?? 'Category does not fit the product’s shop/brand' });
        } else {
          this.logger.error(`bulk category check failed for product ${id}: ${err instanceof Error ? err.message : err}`);
          results.push({ id, label: p.name, outcome: 'failed', reason: 'Could not validate this product' });
        }
        continue;
      }
      toChange.push(id);
      results.push({ id, label: p.name, outcome: 'updated', from: p.categoryId ?? 'none', to: category.name });
    }

    if (!dryRun && toChange.length > 0) {
      const { count } = await this.prisma.product.updateMany({
        where: { id: { in: toChange } },
        data: { categoryId: category.id },
      });
      if (count !== toChange.length) {
        const still = new Set(
          (await this.prisma.product.findMany({ where: { id: { in: toChange } }, select: { id: true } })).map((p) => p.id),
        );
        for (const r of results) {
          if (r.outcome === 'updated' && !still.has(r.id)) {
            r.outcome = 'failed';
            r.reason = 'Product was removed during the operation';
          }
        }
      }
      await this.afterWrite(results.filter((r) => r.outcome === 'updated').map((r) => r.id));
    }

    const result = buildBulkResult({ dryRun, requested: dto.ids.length, unique: unique.length, results });
    if (!dryRun) await this.audit(actorId, 'products.bulk_category', { categoryId: category.id, summary: result.summary }, results);
    return result;
  }

  // ---- delete ---------------------------------------------------------------
  // Each product is deleted on its own (own statement), never in one big transaction:
  // one product with order history must not block the others. The database's foreign
  // keys remain the final guard, exactly as in ProductsService.remove().
  async deleteMany(dto: BulkProductDeleteDto, actorId: string): Promise<BulkResult> {
    const dryRun = dto.dryRun === true;
    const { unique } = dedupeIds(dto.ids);
    if (unique.length === 0) throw new BadRequestException('Select at least one product');

    const rows = await this.prisma.product.findMany({
      where: { id: { in: unique }, ...EXCLUDE_HISTORICAL_PLACEHOLDER },
      select: {
        id: true,
        name: true,
        // OrderItem.product is onDelete: Restrict even when its variation was nulled, so count on the product itself.
        _count: { select: { orderItems: true } },
        variations: { select: { _count: { select: { purchaseItems: true, orderItems: true } } } },
      },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    const results: BulkItemResult[] = [];
    const deleted: string[] = [];

    for (const id of unique) {
      const row = byId.get(id);
      if (!row) {
        results.push({ id, outcome: 'skipped', reason: 'Product no longer exists' });
        continue;
      }
      const refs = row._count.orderItems + row.variations.reduce((n, v) => n + v._count.purchaseItems, 0);
      if (refs > 0) {
        results.push({
          id,
          label: row.name,
          outcome: 'skipped',
          reason: 'Has order or purchase history and cannot be deleted. Deactivate it instead.',
        });
        continue;
      }
      if (dryRun) {
        results.push({ id, label: row.name, outcome: 'updated' });
        continue;
      }
      try {
        await this.prisma.product.delete({ where: { id } });
        deleted.push(id);
        results.push({ id, label: row.name, outcome: 'updated' });
      } catch (err) {
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2003') {
          results.push({ id, label: row.name, outcome: 'skipped', reason: 'Has order or purchase history and cannot be deleted. Deactivate it instead.' });
        } else if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
          results.push({ id, label: row.name, outcome: 'skipped', reason: 'Product no longer exists' });
        } else {
          this.logger.error(`bulk delete failed for ${id}: ${err instanceof Error ? err.message : err}`);
          results.push({ id, label: row.name, outcome: 'failed', reason: 'Could not delete this product' });
        }
      }
    }

    const result = buildBulkResult({ dryRun, requested: dto.ids.length, unique: unique.length, results });
    if (!dryRun) {
      await this.afterWrite(deleted);
      await this.audit(actorId, 'products.bulk_delete', { summary: result.summary }, results);
    }
    return result;
  }

  // ---- shared ---------------------------------------------------------------
  // The single-product paths delete several `product:*` keys one by one; every one
  // of them lives under the `product:` prefix, so one pattern delete (the same
  // call ProductsService.invalidateListCache makes) covers them all.
  private async afterWrite(changedIds: string[]) {
    if (changedIds.length === 0) return;
    await this.redis.delByPattern('product:*');
    this.productLive.publishMany(changedIds);
  }

  private async audit(actorId: string, action: string, detail: Record<string, unknown>, results: BulkItemResult[]) {
    try {
      await this.auditLog.record({
        actorId,
        action,
        module: 'products',
        entityId: null,
        after: {
          ...detail,
          updatedIds: results.filter((r) => r.outcome === 'updated').map((r) => r.id),
          problems: results
            .filter((r) => r.outcome === 'failed' || r.outcome === 'skipped')
            .map((r) => ({ id: r.id, outcome: r.outcome, reason: r.reason })),
        },
      });
    } catch (err) {
      // An audit-write failure must not turn a completed change into an error.
      this.logger.error(`audit log write failed for ${action}: ${err instanceof Error ? err.message : err}`);
    }
  }
}
