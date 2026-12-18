import { Injectable, Logger, NotFoundException, BadRequestException, ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateCampaignDto } from './dto/create-campaign.dto';
import { UpdateCampaignDto } from './dto/update-campaign.dto';
import { CampaignReminderService } from '../campaign-reminder/campaign-reminder.service';
import { resolveEffectivePrice, activePromotionsInclude } from '../../common/utils/pricing.util';
import { RedisService } from '../../redis/redis.service';
import { ProductLiveService } from '../products/product-live.service';
import { invalidateProductDetailCache } from '../../common/utils/promotion-cache.util';
import {
  CAMPAIGN_LIST_ORDER_BY,
  CampaignExportError,
  buildCampaignWhere,
  deriveCampaignStatus,
  normalizeCampaignFilters,
  runCampaignExport,
} from './campaign-export.core';
import { CampaignDeleteError, runCampaignDelete } from './campaign-delete.core';
import { overlapsOf } from './campaign-overlap.core';

// Same card shape the storefront's product cards expect (see
// mapProductToCardProps) — reused so the campaign public page needs no new
// rendering code, just a different data source layered with the campaign
// price below.
//
// PRICING-CONSISTENCY FIX (see emergency audit, Part 1-5): `campaigns`/
// `flashSales` added so findActiveWithProducts() below can resolve each
// product's TRUE effective price via the shared resolveEffectivePrice()
// (this campaign's own price is only one candidate — a product can also be
// in another active campaign, or an active flash sale that outranks it).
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

// One status rule shared with the CSV export (campaign-export.core.ts) so the list and the file can never disagree.
function deriveStatus(campaign: { isActive: boolean; startsAt: Date; endsAt: Date }) {
  return deriveCampaignStatus(campaign, new Date());
}

@Injectable()
export class CampaignService {
  private readonly logger = new Logger(CampaignService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly reminders: CampaignReminderService,
    private readonly redis: RedisService,
    private readonly productLive: ProductLiveService,
  ) {}

  // PUBLIC PRODUCT CACHE INVALIDATION (FINAL V1 POLISH PASS, section 8) —
  // a campaign's price/product list is baked into ProductsService's cached
  // product responses (both `product:<id/slug>` and
  // `product:public:<id/slug>` — see resolveEffectivePrice()/
  // activePromotionsInclude() usage in ProductsService), and this module
  // previously never touched Redis at all: creating, editing, or removing a
  // campaign could leave the storefront showing a stale price for up to the
  // full 300s product cache TTL. Reuses the same broad `product:*` pattern
  // flush ProductsService's own invalidateListCache() already uses (a
  // campaign can attach to an arbitrary set of products, so targeting
  // individual keys here would just be re-deriving that same product list)
  // rather than introducing a second cache-invalidation strategy.
  // Targeted (only the affected products' cached detail payloads), not a `product:*` flush.
  private async invalidateProductCache(productIds: Iterable<string>) {
    await invalidateProductDetailCache(this.prisma, this.redis, productIds);
  }

  // LIVE PRICE UPDATES (Pre-V1 stabilization): a campaign changes the effective
  // price of every product attached to it, so open product pages are told to
  // re-read. Must run AFTER the write is committed AND invalidateProductCache()
  // has completed (ProductLiveService.publish contract). Time-based start/end
  // transitions do NOT go through here — see the limitation noted in
  // PRE_V1_STABILIZATION_HANDOVER.md.
  private async notifyProducts(...groups: (string[] | undefined)[]) {
    this.productLive.publishMany(groups.flatMap((g) => g ?? []));
  }

  private async replaceProducts(campaignId: string, products: CreateCampaignDto['products']) {
    // Simplest correct way to sync the join rows on every save: delete and
    // recreate. campaign_products carries no history/ledger of its own
    // (unlike StockLedger for real inventory) — it's pure current
    // configuration — so this is safe and avoids diffing add/update/remove
    // cases separately.
    // De-duplicate (first wins) and refuse products that no longer exist, BEFORE touching the old rows.
    const seen = new Set<string>();
    const unique = (products ?? []).filter((p) => !!p.productId && !seen.has(p.productId) && !!seen.add(p.productId));
    if (unique.length > 0) {
      const found = await this.prisma.product.count({ where: { id: { in: unique.map((p) => p.productId) } } });
      if (found !== unique.length) {
        throw new BadRequestException(
          `${unique.length - found} selected product(s) no longer exist. Remove them from the selection and save again.`,
        );
      }
    }
    await this.prisma.campaignProduct.deleteMany({ where: { campaignId } });
    if (unique.length > 0) {
      // Strictly increasing createdAt keeps the admin's pick order (storefront + admin read by createdAt).
      const base = Date.now();
      await this.prisma.campaignProduct.createMany({
        data: unique.map((p, i) => ({
          campaignId,
          productId: p.productId,
          campaignPrice: p.campaignPrice,
          campaignStockLimit: p.campaignStockLimit,
          createdAt: new Date(base + i),
        })),
      });
    }
  }

  async create(dto: CreateCampaignDto) {
    if (new Date(dto.endsAt) <= new Date(dto.startsAt)) {
      throw new BadRequestException('endsAt must be after startsAt');
    }
    const { products, ...rest } = dto;
    const campaign = await this.prisma.campaign.create({ data: rest });
    if (products?.length) {
      await this.replaceProducts(campaign.id, products);
    }
    await this.reminders.scheduleReminder('campaign', campaign.id, campaign.name, campaign.startsAt);
    await this.invalidateProductCache(products?.map((p) => p.productId) ?? []);
    await this.notifyProducts(products?.map((p) => p.productId));
    return this.findOne(campaign.id);
  }

  // The optional `search` (name contains) and `status` filters are the SAME definition the CSV export uses
  // (buildCampaignWhere), so an exported file always matches what the filtered list shows. With neither filter the
  // behaviour is unchanged.
  async findAll(params?: { page?: number; limit?: number; search?: string; status?: string }) {
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 20;
    const skip = (page - 1) * limit;
    const where = this.listWhere(params);

    const [data, total] = await Promise.all([
      this.prisma.campaign.findMany({
        where,
        skip,
        take: limit,
        orderBy: CAMPAIGN_LIST_ORDER_BY,
        include: { _count: { select: { products: true } } },
      }),
      this.prisma.campaign.count({ where }),
    ]);

    // PHASE 06C — advisory overlap info (same live window as another switched-on campaign); additive field, filters unchanged.
    const windows = await this.overlapCandidates();
    return {
      data: data.map((c) => ({ ...c, status: deriveStatus(c), overlaps: overlapsOf(c, windows) })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  private listWhere(filters?: { search?: unknown; status?: unknown }) {
    try {
      return buildCampaignWhere(normalizeCampaignFilters(filters), new Date()) as Prisma.CampaignWhereInput;
    } catch (e) {
      if (e instanceof CampaignExportError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  // PHASE 06A — CSV export of the campaign list (read-only). Route access (admin tier + campaigns.view) is enforced by
  // the controller; this only reads campaign rows + their product count, never customers or orders.
  async exportCsv(filters: { search?: unknown; status?: unknown }, actorId?: string) {
    try {
      const result = await runCampaignExport(
        {
          count: (args) => this.prisma.campaign.count({ where: args.where as Prisma.CampaignWhereInput }),
          findMany: (args) =>
            this.prisma.campaign.findMany({
              where: args.where as Prisma.CampaignWhereInput,
              select: args.select,
              orderBy: [...args.orderBy],
              take: args.take,
            }),
        },
        filters,
      );
      this.logger.log(`campaign-export actor=${actorId ?? 'unknown'} rows=${result.rows}`);
      return result;
    } catch (e) {
      if (e instanceof CampaignExportError) throw new BadRequestException(e.message);
      throw e;
    }
  }

  async findOne(id: string) {
    const campaign = await this.prisma.campaign.findUnique({
      where: { id },
      include: {
        products: {
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          include: { product: { select: { id: true, name: true, thumbnail: true, sku: true } } },
        },
      },
    });
    if (!campaign) throw new NotFoundException('Campaign not found');
    return { ...campaign, status: deriveStatus(campaign), overlaps: overlapsOf(campaign, await this.overlapCandidates()) };
  }

  async update(id: string, dto: UpdateCampaignDto) {
    const current = await this.findOne(id);
    const nextStart = dto.startsAt ? new Date(dto.startsAt) : current.startsAt;
    const nextEnd = dto.endsAt ? new Date(dto.endsAt) : current.endsAt;
    if (nextEnd <= nextStart) {
      throw new BadRequestException('endsAt must be after startsAt');
    }
    const { products, ...rest } = dto;
    const updated = await this.prisma.campaign.update({ where: { id }, data: rest });
    if (products) {
      await this.replaceProducts(id, products);
    }
    // Re-schedules from scratch every time — cheap, and correctly handles
    // both a changed startsAt/name and a no-op update (removes the old job
    // and adds an identical one back).
    await this.reminders.scheduleReminder('campaign', id, updated.name, updated.startsAt);
    // products attached before AND after
    await this.invalidateProductCache([
      ...current.products.map((p) => p.productId),
      ...(products?.map((p) => p.productId) ?? []),
    ]);
    // products attached before AND after this save (activation, dates and
    // prices can all change the displayed price of the previous set too)
    await this.notifyProducts(
      current.products.map((p) => p.productId),
      products?.map((p) => p.productId),
    );
    return this.findOne(id);
  }

  // PHASE 06B — safe delete. The rules live in campaign-delete.core.ts (blocked while live, blocked while order lines still
  // reference the campaign); this wires them to Prisma. Check + delete run in one transaction, and only this campaign's own
  // campaign_products rows and the campaign row are removed — never products, orders or customers.
  async remove(id: string) {
    let result;
    try {
      result = await runCampaignDelete(
        {
          transaction: (fn) =>
            this.prisma.$transaction((tx) =>
              fn({
                findCampaign: (cid) =>
                  tx.campaign.findUnique({ where: { id: cid }, select: { id: true, name: true, isActive: true, startsAt: true, endsAt: true } }),
                countOrderItems: (cid) => tx.orderItem.count({ where: { campaignId: cid } }),
                productIds: async (cid) =>
                  (await tx.campaignProduct.findMany({ where: { campaignId: cid }, select: { productId: true } })).map((p) => p.productId),
                deleteCampaignProducts: async (cid) => {
                  await tx.campaignProduct.deleteMany({ where: { campaignId: cid } });
                },
                deleteCampaign: async (cid) => {
                  await tx.campaign.delete({ where: { id: cid } });
                },
              }),
            ),
        },
        id,
      );
    } catch (e) {
      if (e instanceof CampaignDeleteError) {
        if (e.code === 'NOT_FOUND') throw new NotFoundException(e.message);
        throw new ConflictException(e.message);
      }
      throw e;
    }
    // After the commit: a removed campaign must never fire its start reminder, and the storefront must stop showing its prices.
    await this.reminders.cancelReminder('campaign', id);
    await this.invalidateProductCache(result.productIds);
    await this.notifyProducts(result.productIds);
    this.logger.log(`campaign-delete id=${result.id} unlinkedProducts=${result.unlinkedProducts}`);
    return { id: result.id, name: result.name, deleted: true, unlinkedProducts: result.unlinkedProducts };
  }

  // PHASE 06C — the switched-on, not-yet-ended campaigns (a small set) that overlap checks compare against. Read-only.
  private overlapCandidates() {
    return this.prisma.campaign.findMany({
      where: { isActive: true, endsAt: { gte: new Date() } },
      select: { id: true, name: true, isActive: true, startsAt: true, endsAt: true },
    });
  }

  // Public: the single campaign that is both marked active by the admin
  // AND currently within its time window, if any — same resolution
  // approach as FlashSaleService.findActive().
  async findActive() {
    const now = new Date();
    const campaign = await this.prisma.campaign.findFirst({
      where: { isActive: true, startsAt: { lte: now }, endsAt: { gte: now } },
      orderBy: { startsAt: 'desc' },
    });
    return campaign ? { ...campaign, status: deriveStatus(campaign) } : null;
  }

  // Powers the public campaign page: the active campaign's banner plus its
  // selected products, each with the configured campaign price applied for
  // display only (never persisted to the product/variation) and the
  // configured stock limit surfaced as-is (see the class-level safety note
  // — this is a planning/display figure, not a live, order-decremented
  // counter).
  async findActiveWithProducts(params?: { page?: number; limit?: number }) {
    const campaign = await this.findActive();
    const page = params?.page ?? 1;
    const limit = params?.limit ?? 12;

    if (!campaign) {
      return { campaign: null, data: [], meta: { total: 0, page, limit, totalPages: 0 } };
    }

    const now = new Date();
    const skip = (page - 1) * limit;
    const [links, total] = await Promise.all([
      this.prisma.campaignProduct.findMany({
        where: { campaignId: campaign.id, product: { isActive: true, isPublished: true } },
        skip,
        take: limit,
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        select: {
          campaignPrice: true,
          campaignStockLimit: true,
          product: { select: productCardSelect(now) },
        },
      }),
      this.prisma.campaignProduct.count({
        where: { campaignId: campaign.id, product: { isActive: true, isPublished: true } },
      }),
    ]);

    // PRICING-CONSISTENCY FIX (see emergency audit, Part 1-5): this used to
    // unconditionally overwrite every variation's price with THIS
    // campaign's own campaignPrice — ignoring that the product could also
    // be in a currently active Flash Sale (which always outranks a
    // campaign) or another active campaign with a lower price. Every
    // product here now goes through the exact same resolveEffectivePrice()
    // OrdersService uses at checkout, using the full set of active
    // campaigns/flash sales actually loaded for it (`product.campaigns`
    // already includes this link, since it's an active CampaignProduct
    // row for this product) — so the campaign page can never show a price
    // that checkout wouldn't also charge.
    const data = links.map((link) => {
      const { campaigns, flashSales, ...product } = link.product as any;
      return {
        ...product,
        campaignStockLimit: link.campaignStockLimit,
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

    return { campaign, data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }
}
