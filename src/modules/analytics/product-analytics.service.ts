import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  INCOMPLETE_EXCLUDED_CLOSED_REASONS,
  ORDERED_STATUSES,
  buildDedupeKey,
  foldMetrics,
  isAutomatedUserAgent,
  parseProductIds,
  resolveRange,
  type CountRow,
  type EventCountRow,
  type ProductEventTypeName,
  type ProductMetrics,
} from './product-analytics.policy';
import type { TrackProductEventDto } from './dto/track-product-event.dto';

type Range = { from: Date; to: Date };

// MINI PHASE 14A. Writes first-party product events and answers aggregated per-product metrics. Rules (what counts as an
// order / an incomplete order, de-duplication windows) live in product-analytics.policy.ts and docs/14A-product-analytics.md.
// Every metric is computed by the database (GROUP BY on indexed columns); nothing is loaded and counted in memory, and no
// customer field is ever selected.
@Injectable()
export class ProductAnalyticsService {
  constructor(private readonly prisma: PrismaService) {}

  // ------------------------------------------------------------------ write

  /**
   * Records one event. Always answers { success: true } (the browser beacon does not read it); `recorded` says whether a row
   * was inserted, so a test or a caller can tell. Dropped silently (recorded=false), never an error that reveals anything:
   * automated user agents, unknown / inactive / unpublished products, a variation that is not this product's, and duplicates.
   */
  async track(dto: TrackProductEventDto, meta: { userAgent?: string }, now: Date = new Date()) {
    if (isAutomatedUserAgent(meta.userAgent)) return { success: true, recorded: false };

    const product = await this.prisma.product.findFirst({
      where: { id: dto.productId, isActive: true, isPublished: true },
      select: { id: true },
    });
    if (!product) return { success: true, recorded: false };

    let variationId: string | null = null;
    if (dto.productVariationId) {
      const v = await this.prisma.productVariation.findFirst({
        where: { id: dto.productVariationId, productId: product.id },
        select: { id: true },
      });
      // Never store an event under a variation that is not this product's: drop it instead of mis-attributing it.
      if (!v) return { success: true, recorded: false };
      variationId = v.id;
    }

    const res = await this.prisma.productAnalyticsEvent.createMany({
      data: [
        {
          productId: product.id,
          productVariationId: variationId,
          eventType: dto.type,
          sessionId: dto.sessionId,
          dedupeKey: buildDedupeKey({ type: dto.type, sessionId: dto.sessionId, productId: product.id, productVariationId: variationId, now }),
          createdAt: now,
        },
      ],
      // UNIQUE(dedupeKey) + ON CONFLICT DO NOTHING: atomic, so two simultaneous duplicates insert exactly one row.
      skipDuplicates: true,
    });
    return { success: true, recorded: res.count === 1 };
  }

  // ------------------------------------------------------------------ read

  /** One row of the four metrics per requested product (products with no data are returned as zeros). */
  async summary(q: { productIds?: unknown; from?: unknown; to?: unknown }, now: Date = new Date()) {
    const ids = parseProductIds(q.productIds);
    if (!ids.ok) throw new BadRequestException(ids.error);
    const range = resolveRange(q.from, q.to, now);
    if (!range.ok) throw new BadRequestException(range.error);

    const [events, incomplete, orders] = await Promise.all([
      this.eventCounts(ids.ids, range, false),
      this.incompleteCounts(ids.ids, range, false),
      this.orderCounts(ids.ids, range, false),
    ]);
    const folded = foldMetrics(events, incomplete, orders, ids.ids);
    return {
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      items: ids.ids.map((productId) => ({ productId, ...(folded.get(productId) as ProductMetrics) })),
    };
  }

  /** Product totals plus a per-variation breakdown. A row with variationId null = events / lines with no variation. */
  async detail(productId: string, q: { from?: unknown; to?: unknown }, now: Date = new Date()) {
    const one = parseProductIds(productId);
    if (!one.ok || one.ids.length !== 1) throw new BadRequestException('invalid product id');
    const range = resolveRange(q.from, q.to, now);
    if (!range.ok) throw new BadRequestException(range.error);

    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { id: true, name: true } });
    if (!product) throw new NotFoundException('Product not found');

    const ids = [productId];
    const [ev, inc, ord, evV, incV, ordV, variations] = await Promise.all([
      this.eventCounts(ids, range, false),
      this.incompleteCounts(ids, range, false),
      this.orderCounts(ids, range, false),
      this.eventCounts(ids, range, true),
      this.incompleteCounts(ids, range, true),
      this.orderCounts(ids, range, true),
      this.prisma.productVariation.findMany({ where: { productId }, select: { id: true, sku: true } }),
    ]);
    // Totals are counted separately (not summed from the variation rows): one order / attempt with two variations of this
    // product is ONE order / attempt for the product.
    const totals = foldMetrics(ev, inc, ord, [productId]).get(productId) as ProductMetrics;
    const byVariation = foldMetrics(evV, incV, ordV, variations.map((v) => v.id));
    const skuOf = new Map(variations.map((v) => [v.id, v.sku]));

    return {
      productId,
      productName: product.name,
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      totals,
      variations: [...byVariation.entries()].map(([variationId, m]) => ({
        variationId,
        sku: variationId ? (skuOf.get(variationId) ?? null) : null,
        ...m,
      })),
    };
  }

  // ------------------------------------------------------------------ aggregations (database side)

  private async eventCounts(ids: string[], r: Range, byVariation: boolean): Promise<EventCountRow[]> {
    const where = { productId: { in: ids }, createdAt: { gte: r.from, lt: r.to } };
    if (byVariation) {
      const rows = await this.prisma.productAnalyticsEvent.groupBy({ by: ['eventType', 'productVariationId'], where, _count: { _all: true } });
      return rows.map((x) => ({ key: x.productVariationId ?? null, type: x.eventType as ProductEventTypeName, count: x._count._all }));
    }
    const rows = await this.prisma.productAnalyticsEvent.groupBy({ by: ['eventType', 'productId'], where, _count: { _all: true } });
    return rows.map((x) => ({ key: x.productId, type: x.eventType as ProductEventTypeName, count: x._count._all }));
  }

  /** Orders containing the product: DISTINCT orders per product (or per variation), live orders in ORDERED_STATUSES only. */
  private async orderCounts(ids: string[], r: Range, byVariation: boolean): Promise<CountRow[]> {
    const key = byVariation ? Prisma.sql`oi."productVariationId"` : Prisma.sql`oi."productId"`;
    const rows = await this.prisma.$queryRaw<{ key: string | null; count: number }[]>(Prisma.sql`
      SELECT ${key} AS "key", COUNT(DISTINCT oi."orderId")::int AS "count"
      FROM "order_items" oi
      JOIN "orders" o ON o."id" = oi."orderId"
      WHERE oi."productId" = ANY(${ids}::text[])
        AND o."deletedAt" IS NULL
        AND o."status"::text = ANY(${[...ORDERED_STATUSES]}::text[])
        AND o."createdAt" >= ${r.from} AND o."createdAt" < ${r.to}
      GROUP BY 1`);
    return rows.map((x) => ({ key: x.key, count: Number(x.count) }));
  }

  /**
   * Incomplete orders containing the product: DISTINCT incomplete-checkout attempts that never became an order (rules in
   * product-analytics.policy.ts). Reads only ids from itemsSnapshot; contactEmail / contactPhone / customerId are not touched.
   */
  private async incompleteCounts(ids: string[], r: Range, byVariation: boolean): Promise<CountRow[]> {
    const key = byVariation ? Prisma.sql`l->>'productVariationId'` : Prisma.sql`l->>'productId'`;
    const rows = await this.prisma.$queryRaw<{ key: string | null; count: number }[]>(Prisma.sql`
      SELECT ${key} AS "key", COUNT(DISTINCT ic."id")::int AS "count"
      FROM "incomplete_checkouts" ic
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(ic."itemsSnapshot") = 'array' THEN ic."itemsSnapshot" ELSE '[]'::jsonb END
      ) AS l
      WHERE ic."status"::text <> 'COMPLETED'
        AND COALESCE(ic."closedReason", '') <> ALL(${[...INCOMPLETE_EXCLUDED_CLOSED_REASONS]}::text[])
        AND ic."orderId" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "orders" o WHERE o."idempotencyKey" = ic."attemptKey")
        AND ic."startedAt" >= ${r.from} AND ic."startedAt" < ${r.to}
        AND l->>'productId' = ANY(${ids}::text[])
      GROUP BY 1`);
    return rows.map((x) => ({ key: x.key, count: Number(x.count) }));
  }
}
