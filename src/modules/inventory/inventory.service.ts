/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { CreateInventoryDto } from './dto/create-inventory.dto';
import { UpdateInventoryDto } from './dto/update-inventory.dto';
import { AdjustStockDto } from './dto/adjust-stock.dto';
import { ProductLiveService } from '../products/product-live.service';
import {
  applyManualStockAdjustment,
  ensureInventoryRow,
  InsufficientOnHandError,
  InventoryRowNotFoundError,
  UnsupportedMovementTypeError,
} from './inventory-adjust.tx';

const VARIATION_INCLUDE = {
  productVariation: {
    include: {
      product: {
        select: { id: true, name: true, slug: true, thumbnail: true },
      },
      attributeValues: {
        include: {
          option: { select: { id: true, label: true, colorHex: true } },
          attribute: { select: { id: true, name: true, sortOrder: true } },
        },
      },
    },
  },
};

@Injectable()
export class InventoryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly productLive: ProductLiveService,
  ) {}

  // The Product detail/edit endpoints cache their full response (including
  // each variation's `inventory.quantity`, surfaced there as `stock` — see
  // ProductsService.withEffectiveStock) under `product:<id>` / `product:<slug>`
  // (see ProductsService.findOne). Inventory.quantity is the single source of
  // truth for stock. ProductVariation.stock still exists as a column (kept
  // for backward compatibility rather than dropped outright — see the
  // migration history around 2026-09-08/09) but is no longer written with a
  // real value by ProductsService, so any stock change made here (Stock
  // Management / restock) must bust the product cache, or the Product edit
  // page keeps showing the pre-update quantity until the TTL expires. This
  // is called after every quantity-changing write below.
  private async invalidateProductCacheForVariation(productVariationId: string) {
    const variation = await this.prisma.productVariation.findUnique({
      where: { id: productVariationId },
      select: { product: { select: { id: true, slug: true } } },
    });
    if (!variation) return;
    await Promise.all([
      this.redis.del(`product:${variation.product.id}`),
      this.redis.del(`product:${variation.product.slug}`),
      // PUBLIC PRODUCT CACHE INVALIDATION (FINAL V1 POLISH PASS, section 8)
      // — Stock Management/restock writes here previously only busted the
      // private/admin `product:<id/slug>` cache, leaving the public
      // storefront (`product:public:<id/slug>` — see
      // ProductsService.findPublic()) showing stale stock for up to the
      // full cache TTL.
      this.redis.del(`product:public:${variation.product.id}`),
      this.redis.del(`product:public:${variation.product.slug}`),
    ]);
    // LIVE UPDATE (Prompt 3.4): tell open storefront pages this product's
    // stock (Inventory.quantity) changed. Caches are already cleared above.
    this.productLive.publish(variation.product.id);
  }

  async create(dto: CreateInventoryDto) {
    const variation = await this.prisma.productVariation.findUnique({
      where: { id: dto.productVariationId },
    });
    if (!variation)
      throw new BadRequestException('Product variation not found');

    // 11EC-F: one atomic INSERT ... ON CONFLICT DO NOTHING (ensureInventoryRow) instead of check-then-create, so two
    // concurrent requests can never create two rows or surface a raw unique-violation: the loser gets the same 409.
    const created = await this.prisma.$transaction(async (tx) => {
      const row = await ensureInventoryRow(tx as any, dto.productVariationId, dto.quantity ?? 0, {
        reason: 'Opening stock',
      });
      if (!row.created) {
        throw new ConflictException('Inventory record already exists for this variation');
      }
      if (dto.lowStockThreshold !== undefined) {
        await tx.inventory.update({ where: { id: row.id }, data: { lowStockThreshold: dto.lowStockThreshold } });
      }
      return tx.inventory.findUniqueOrThrow({ where: { id: row.id } });
    });
    await this.invalidateProductCacheForVariation(dto.productVariationId);
    return created;
  }

  async findAll(params?: {
    page?: number;
    limit?: number;
    search?: string;
    lowStockOnly?: boolean;
    outOfStockOnly?: boolean;
  }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    const where: any = {};
    if (params?.search) {
      where.productVariation = {
        OR: [
          { sku: { contains: params.search, mode: 'insensitive' } },
          {
            product: { name: { contains: params.search, mode: 'insensitive' } },
          },
        ],
      };
    }
    if (params?.outOfStockOnly) {
      where.quantity = 0;
    }
    if (params?.lowStockOnly) {
      // `quantity <= lowStockThreshold` compares two columns on the same
      // row, which isn't expressible in Prisma's `where` object — resolve
      // the matching ids with one small raw query first, then let normal
      // Prisma pagination/counting run against `id IN (...)` alongside the
      // other filters above. Previously this fetched one already-paginated
      // page unfiltered and THEN filtered it in memory: `meta.total`/
      // `totalPages` counted every inventory row rather than the low-stock
      // subset, and a page could come back with fewer rows than `limit` —
      // or empty — even when low-stock rows existed on other pages.
      const lowStockRows = await this.prisma.$queryRaw<{ id: string }[]>`
        SELECT id FROM inventory WHERE quantity > 0 AND quantity <= "lowStockThreshold"
      `;
      where.id = { in: lowStockRows.map((r) => r.id) };
    }

    const [rawData, total] = await Promise.all([
      this.prisma.inventory.findMany({
        where,
        include: VARIATION_INCLUDE,
        skip,
        take: limit,
        orderBy: { updatedAt: 'desc' },
      }),
      this.prisma.inventory.count({ where }),
    ]);

    const data = rawData.map((row) => ({
      ...row,
      isLowStock: row.quantity <= row.lowStockThreshold,
    }));

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findLowStockCount() {
    const rows = await this.prisma.inventory.findMany({
      select: { quantity: true, lowStockThreshold: true },
    });
    return {
      lowStock: rows.filter(
        (r) => r.quantity > 0 && r.quantity <= r.lowStockThreshold,
      ).length,
      outOfStock: rows.filter((r) => r.quantity === 0).length,
    };
  }

  async findOne(id: string) {
    const record = await this.prisma.inventory.findUnique({
      where: { id },
      include: VARIATION_INCLUDE,
    });
    if (!record) throw new NotFoundException('Inventory record not found');
    return {
      ...record,
      isLowStock: record.quantity <= record.lowStockThreshold,
    };
  }

  async findLedger(id: string, params?: { page?: number; limit?: number }) {
    await this.findOne(id);
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.stockLedger.findMany({
        where: { inventoryId: id },
        include: { createdBy: { select: { id: true, name: true } } },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.stockLedger.count({ where: { inventoryId: id } }),
    ]);

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  // Global stock-movement history across every product — used by the admin
  // "Stock History" page, as opposed to findLedger() which is scoped to one
  // inventory record.
  async findAllLedgerEntries(params?: { page?: number; limit?: number }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.stockLedger.findMany({
        include: {
          createdBy: { select: { id: true, name: true } },
          inventory: { include: VARIATION_INCLUDE },
        },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.stockLedger.count(),
    ]);

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async update(id: string, dto: UpdateInventoryDto) {
    const existing = await this.findOne(id);
    const updated = await this.prisma.inventory.update({
      where: { id },
      // 11EC-F: only the threshold is editable here. Quantity changes go through adjustStock (atomic, ledgered).
      data: { lowStockThreshold: dto.lowStockThreshold },
    });
    await this.invalidateProductCacheForVariation(
      existing.productVariationId,
    );
    return updated;
  }

  // 11EC-A: ATOMIC. The quantity change and its ledger row run in ONE interactive transaction that locks the inventory row
  // first and uses relative / guarded writes (see inventory-adjust.tx.ts), so a concurrent order deduction or restock can
  // no longer be overwritten by a stale absolute value, and two concurrent "remove" requests can no longer both pass the
  // on-hand check. Request/response shape, validation messages and ledger conventions are unchanged.
  async adjustStock(id: string, dto: AdjustStockDto, userId?: string) {
    let updated: { id: string; productVariationId: string; quantity: number; lowStockThreshold: number };
    try {
      updated = await this.prisma.$transaction((tx) =>
        applyManualStockAdjustment(tx as any, id, {
          type: dto.type,
          quantity: dto.quantity,
          reason: dto.reason,
          refOrderId: dto.refOrderId,
          createdById: userId,
        }),
      );
    } catch (err) {
      if (err instanceof InventoryRowNotFoundError) throw new NotFoundException(err.message);
      if (err instanceof InsufficientOnHandError || err instanceof UnsupportedMovementTypeError) {
        throw new BadRequestException(err.message);
      }
      throw err;
    }

    await this.invalidateProductCacheForVariation(updated.productVariationId);

    return {
      ...updated,
      isLowStock: updated.quantity <= updated.lowStockThreshold,
    };
  }

  async remove(id: string) {
    const existing = await this.findOne(id);
    const deleted = await this.prisma.inventory.delete({ where: { id } });
    await this.invalidateProductCacheForVariation(
      existing.productVariationId,
    );
    return deleted;
  }
}
