import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { checkPercent } from '../../common/utils/price-calc.util';
import { CreateFlashSaleDto } from './dto/create-flash-sale.dto';
import { UpdateFlashSaleDto } from './dto/update-flash-sale.dto';
import { CampaignReminderService } from '../campaign-reminder/campaign-reminder.service';
import {
  resolveEffectivePrice,
  activePromotionsInclude,
  isValidFlashDiscount,
} from '../../common/utils/pricing.util';
import { invalidateProductDetailCache } from '../../common/utils/promotion-cache.util';
import { DiscountType } from '@prisma/client';
import { RedisService } from '../../redis/redis.service';
import { ProductLiveService } from '../products/product-live.service';

// The public storefront card/section components expect this exact shape
// (see mapProductToCardProps in productTransformer.ts) — reusing it here
// means the flash-sale product list/slider need no new rendering code at
// all, just a different data source.
//
// PRICING-CONSISTENCY FIX (see emergency audit, Part 1-5): `campaigns`/
// `flashSales` added so findActiveProducts() below can resolve each
// product's TRUE effective price — a product could be in more than one
// active flash sale at once (lowest wins, never array/DB order), and a
// campaign never matters here since Flash Sale always outranks Campaign,
// but the resolver still needs the data to make that determination itself
// rather than this method assuming it.
function productCardSelect(now: Date) {
  return {
    id: true,
    slug: true,
    sku: true,
    name: true,
    thumbnail: true,
    gallery: true,
    isActive: true,
    isFeatured: true,
    updatedAt: true,
    category: { select: { id: true, name: true, slug: true } },
    variations: {
      select: {
        id: true,
        price: true,
        salePrice: true,
        weight: true,
        inventory: { select: { quantity: true } },
      },
    },
    ...activePromotionsInclude(now),
  } as const;
}

// The schema only stores isActive + a date window; "Active / Upcoming / Expired"
// (as the admin UI expects) is derived at read time rather than stored redundantly.
function deriveStatus(sale: { isActive: boolean; startsAt: Date; endsAt: Date }) {
  if (!sale.isActive) return 'Inactive';
  const now = new Date();
  if (now < sale.startsAt) return 'Upcoming';
  if (now > sale.endsAt) return 'Expired';
  return 'Active';
}

// Note: per-variation flash-sale pricing is now resolved exclusively via
// the shared resolveEffectivePrice()/applyFlashSaleDiscount() in
// common/utils/pricing.util.ts (see findActiveProducts() below) — no local
// alias needed here anymore; this comment stays as a pointer for anyone
// looking for where that calculation used to live.

@Injectable()
export class FlashSaleService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reminders: CampaignReminderService,
    private readonly redis: RedisService,
    private readonly productLive: ProductLiveService,
  ) {}

  // PUBLIC PRODUCT CACHE INVALIDATION (FINAL V1 POLISH PASS, section 8) —
  // see CampaignService's identical helper for the full rationale: a flash
  // sale's price is baked into the cached product responses
  // (product:<id/slug> and product:public:<id/slug>), and this module
  // previously never touched Redis, so creating/editing/removing a flash
  // sale could leave the storefront showing a stale price for up to the
  // full cache TTL.
  // Targeted: only the cached detail payloads of the products affected by this change.
  private async invalidateProductCache(productIds: Iterable<string>) {
    await invalidateProductDetailCache(this.prisma, this.redis, productIds);
  }

  // De-duplicates the picked ids and refuses ones that no longer exist, so a stale
  // selection gives a clear 400 instead of a database error.
  private async cleanProductIds(ids?: string[]): Promise<string[] | undefined> {
    if (!ids) return undefined;
    const unique = [...new Set(ids.filter((x) => typeof x === 'string' && x.trim()))];
    if (unique.length === 0) return [];
    const found = await this.prisma.product.findMany({ where: { id: { in: unique } }, select: { id: true } });
    if (found.length !== unique.length) {
      throw new BadRequestException(
        `${unique.length - found.length} selected product(s) no longer exist. Remove them from the selection and save again.`,
      );
    }
    return unique;
  }

  // Shape check: a percentage must be in (0, 100) and a fixed amount must be positive.
  // 100% (a free product) is rejected on purpose.
  private assertDiscountShape(type: DiscountType, value: number) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new BadRequestException('Discount value must be greater than 0');
    }
    if (type === DiscountType.PERCENTAGE) {
      const pc = checkPercent(value); // MINI PHASE 00B: decimals kept (max 2), never rounded
      if (!pc.ok) throw new BadRequestException(`Discount percentage ${pc.reason}`);
    }
    if (type === DiscountType.PERCENTAGE && value >= 100) {
      throw new BadRequestException('A percentage discount must be less than 100');
    }
  }

  // The discount must leave a positive price on EVERY variation of EVERY selected product
  // (the sale price is taken from `salePrice ?? price`, same as the shared resolver). One query.
  // The backend is the final authority; the shared resolver additionally ignores an invalid
  // sale at read time, so a later price change can never produce a free product.
  private async assertDiscountFitsProducts(type: DiscountType, value: number, productIds: string[]) {
    if (productIds.length === 0) return;
    const variations = await this.prisma.productVariation.findMany({
      where: { productId: { in: productIds } },
      select: { price: true, salePrice: true, product: { select: { name: true } } },
    });
    const bad = new Map<string, number>();
    for (const v of variations) {
      const base = Number(v.salePrice ?? v.price);
      if (!isValidFlashDiscount(base, type, value)) {
        bad.set(v.product.name, Math.min(base, bad.get(v.product.name) ?? Infinity));
      }
    }
    if (bad.size > 0) {
      const list = [...bad.entries()]
        .slice(0, 5)
        .map(([name, price]) => `${name} (lowest price ${price})`)
        .join(', ');
      throw new BadRequestException(
        `This discount would make ${bad.size} product(s) free or negative: ${list}${bad.size > 5 ? ', …' : ''}. ` +
          `Use a smaller discount or remove those products.`,
      );
    }
  }

  async create(dto: CreateFlashSaleDto) {
    this.assertDiscountShape(dto.discountType, dto.discountValue);
    if (new Date(dto.endsAt) <= new Date(dto.startsAt)) {
      throw new BadRequestException('endsAt must be after startsAt');
    }
    const { productIds: rawIds, ...rest } = dto;
    const productIds = await this.cleanProductIds(rawIds);
    await this.assertDiscountFitsProducts(dto.discountType, dto.discountValue, productIds ?? []);
    const sale = await this.prisma.flashSale.create({
      data: {
        ...rest,
        ...(productIds && {
          products: { connect: productIds.map((id) => ({ id })) },
          // admin pick order, saved atomically with the sale
          positions: { create: productIds.map((productId, position) => ({ productId, position })) },
        }),
      },
    });
    await this.reminders.scheduleReminder('flash-sale', sale.id, sale.title, sale.startsAt);
    await this.invalidateProductCache(productIds ?? []);
    // LIVE PRICE UPDATES (Pre-V1 stabilization): publish only after the write
    // is committed and the product caches are cleared. Time-based start/end
    // transitions are NOT covered (see PRE_V1_STABILIZATION_HANDOVER.md).
    this.productLive.publishMany(productIds ?? []);
    return { ...sale, status: deriveStatus(sale) };
  }

  async findAll(params?: { page?: number; limit?: number }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.flashSale.findMany({ skip, take: limit, orderBy: { startsAt: 'desc' } }),
      this.prisma.flashSale.count(),
    ]);

    return {
      data: data.map((sale) => ({ ...sale, status: deriveStatus(sale) })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string) {
    const sale = await this.prisma.flashSale.findUnique({
      where: { id },
      include: {
        products: { select: { id: true, name: true, thumbnail: true } },
        positions: { select: { productId: true, position: true } },
      },
    });
    if (!sale) throw new NotFoundException('Flash sale not found');
    const { positions, products, ...rest } = sale;
    // Saved admin order; a product without a position row (should not exist after the
    // migration backfill) goes last, ties broken by id — never by database return order.
    const order = new Map(positions.map((p) => [p.productId, p.position]));
    const ordered = [...products].sort(
      (a, b) =>
        (order.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.id) ?? Number.MAX_SAFE_INTEGER) ||
        a.id.localeCompare(b.id),
    );
    return { ...rest, products: ordered, status: deriveStatus(rest) };
  }

  // Used by the public storefront banner — the single sale that is both
  // marked active by the admin AND currently within its time window, if
  // any. Returns null rather than throwing when there isn't one, since "no
  // flash sale right now" is a normal, expected state, not an error.
  async findActive() {
    const now = new Date();
    const sale = await this.prisma.flashSale.findFirst({
      where: { isActive: true, startsAt: { lte: now }, endsAt: { gte: now } },
      orderBy: { startsAt: 'desc' },
    });
    return sale ? { ...sale, status: deriveStatus(sale) } : null;
  }

  // Powers both the homepage slider (small limit) and the flash-sale
  // listing page ("All Products", full pagination) — same active-sale
  // resolution as findActive() above, plus the participating products with
  // each variation's flash-sale price computed for display only.
  async findActiveProducts(params?: { page?: number; limit?: number }) {
    const sale = await this.findActive();
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 6;

    if (!sale) {
      return { sale: null, data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }

    const now = new Date();
    const skip = (page - 1) * limit;
    // Only products a customer can actually open: active AND published. Paged on the
    // position table so the order is exactly the admin's saved order (position, then id).
    const where = {
      flashSaleId: sale.id,
      product: { isActive: true, isPublished: true, flashSales: { some: { id: sale.id } } },
    };

    const [slots, total] = await Promise.all([
      this.prisma.flashSaleProductPosition.findMany({
        where,
        orderBy: [{ position: 'asc' as const }, { productId: 'asc' as const }],
        skip,
        take: limit,
        select: { productId: true },
      }),
      this.prisma.flashSaleProductPosition.count({ where }),
    ]);
    const rows = slots.length
      ? await this.prisma.product.findMany({
          where: { id: { in: slots.map((x) => x.productId) } },
          select: productCardSelect(now),
        })
      : [];
    const byId = new Map(rows.map((r) => [r.id, r]));
    const products = slots.map((x) => byId.get(x.productId)).filter((r): r is (typeof rows)[number] => !!r);

    // PRICING-CONSISTENCY FIX (see emergency audit, Part 1-5): this used to
    // unconditionally apply THIS sale's own discount to every product,
    // ignoring that the same product could simultaneously be in another
    // active flash sale (lowest computed price should win, not whichever
    // sale this listing happens to be for). Every product now goes through
    // the same resolveEffectivePrice() OrdersService uses at checkout,
    // using the full set of active flash sales actually loaded for it.
    const data = products.map((p) => {
      const { campaigns, flashSales, ...product } = p as any;
      return {
        ...product,
        variations: product.variations.map((v: any) => {
          const priceResult = resolveEffectivePrice(v, campaigns ?? [], flashSales ?? []);
          return {
            ...v,
            effectivePrice: priceResult.unitPrice,
            regularPrice: Number(v.price),
            promotionSource: priceResult.source,
          };
        }),
      };
    });

    return {
      sale,
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async update(id: string, dto: UpdateFlashSaleDto) {
    const current = await this.findOne(id);
    const nextStart = dto.startsAt ? new Date(dto.startsAt) : current.startsAt;
    const nextEnd = dto.endsAt ? new Date(dto.endsAt) : current.endsAt;
    if (nextEnd <= nextStart) {
      throw new BadRequestException('endsAt must be after startsAt');
    }
    const { productIds: rawIds, ...rest } = dto;
    const productIds = await this.cleanProductIds(rawIds);
    // Validate only when pricing or the product set changes, so an already-invalid legacy
    // sale can still be deactivated or retitled without being forced to fix it first.
    if (dto.discountType !== undefined || dto.discountValue !== undefined || productIds) {
      const type = dto.discountType ?? current.discountType;
      const value = dto.discountValue ?? Number(current.discountValue);
      this.assertDiscountShape(type, value);
      await this.assertDiscountFitsProducts(type, value, productIds ?? current.products.map((p) => p.id));
    }
    const updated = await this.prisma.$transaction(async (tx) => {
      const sale = await tx.flashSale.update({
        where: { id },
        data: {
          ...rest,
          // `set` (not `connect`) so removing a product from the selection
          // in the admin form actually detaches it, not just adds new ones.
          ...(productIds && {
            products: { set: productIds.map((pid) => ({ id: pid })) },
          }),
        },
      });
      if (productIds) {
        // replace the saved order together with the membership (same transaction)
        await tx.flashSaleProductPosition.deleteMany({ where: { flashSaleId: id } });
        if (productIds.length > 0) {
          await tx.flashSaleProductPosition.createMany({
            data: productIds.map((productId, position) => ({ flashSaleId: id, productId, position })),
          });
        }
      }
      return sale;
    });
    await this.reminders.scheduleReminder('flash-sale', id, updated.title, updated.startsAt);
    // products in the sale before AND after this save
    const affected = [...current.products.map((p) => p.id), ...(productIds ?? [])];
    await this.invalidateProductCache(affected);
    this.productLive.publishMany(affected);
    return { ...updated, status: deriveStatus(updated) };
  }

  async remove(id: string) {
    const current = await this.findOne(id);
    await this.reminders.cancelReminder('flash-sale', id);
    const removed = await this.prisma.flashSale.delete({ where: { id } });
    const affected = current.products.map((p) => p.id);
    await this.invalidateProductCache(affected);
    this.productLive.publishMany(affected);
    return removed;
  }
}
