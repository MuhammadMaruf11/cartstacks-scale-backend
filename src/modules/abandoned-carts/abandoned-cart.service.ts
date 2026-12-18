/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomBytes } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { AbandonedCartSettingsService } from './abandoned-cart.settings.service';
import type { AbandonedCartSettings } from './abandoned-cart.settings';
import {
  abandonedAtFor,
  firstEmailAt,
  manualSendRefusal,
  pickAttributableOrder,
  resolveVariation,
  validLines,
  type SnapshotLine,
} from './abandoned-cart.policy';
import { CART_ITEM_LINE_SELECT, resolvedVariationOf, toLineInput, unitPriceOf } from './abandoned-cart.lines';
import { hashRecoveryToken, isPlausibleToken } from './abandoned-cart.token';
import {
  blockingEmailWhere,
  isBlockingEmail,
  mapSlotConflict,
} from '../../common/utils/recovery-email-slot.util';
import {
  countsAsRevenue,
  revenueOrderWhere,
  storefrontOrderWhere,
} from '../../common/utils/recovery-revenue.util';

const DETECT_BATCH = 200;
const SCHEDULE_BATCH = 200;
const ATTRIBUTION_BATCH = 100;
const DAY_MS = 24 * 60 * 60_000;
const REDEEM_RETRY_MS = 15 * 60_000; // the owner may re-open an already-claimed link this long (client failed before restoring)

// Every state-changing statement below is guarded by a UNIQUE constraint or a conditional UPDATE (compare-and-swap), so
// running maintain() twice, concurrently, or on two instances can never mark a cart abandoned twice, queue the same
// e-mail slot twice, or attribute one order twice. The advisory lock the scheduler takes around maintain() is an
// optimisation that avoids wasted work, not what correctness depends on.
@Injectable()
export class AbandonedCartService {
  private readonly logger = new Logger(AbandonedCartService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: AbandonedCartSettingsService,
    private readonly audit: AuditLogService,
  ) {}

  // ------------------------------------------------------------------ cart sync (signed-in customers only)

  /**
   * Mirrors a signed-in customer's browser cart into the existing carts table so an inactive cart can be recovered.
   * The browser cart stays the source of truth for the storefront; this never affects checkout. Lines that are not
   * real, active, published products (or variations of them) are dropped. A sync that changes nothing does NOT touch
   * the cart, so re-sending the same cart cannot reset the inactivity clock.
   */
  async syncCart(
    user: { id: string; role?: string },
    items: Array<{ productId: string; productVariationId?: string | null; quantity: number }>,
  ): Promise<{ synced: boolean; changed: boolean; lines: number }> {
    if (user.role && user.role !== 'CUSTOMER') return { synced: false, changed: false, lines: 0 };

    const merged = new Map<string, { productId: string; productVariationId: string | null; quantity: number }>();
    for (const i of items.slice(0, 50)) {
      if (!i?.productId || !Number.isInteger(i.quantity) || i.quantity < 1) continue;
      const key = `${i.productId}|${i.productVariationId ?? ''}`;
      const prev = merged.get(key);
      merged.set(key, {
        productId: i.productId,
        productVariationId: i.productVariationId ?? null,
        quantity: Math.min(999, (prev?.quantity ?? 0) + i.quantity),
      });
    }
    const wanted = [...merged.values()];

    const products = wanted.length
      ? await this.prisma.product.findMany({
          where: { id: { in: [...new Set(wanted.map((w) => w.productId))] }, isActive: true, isPublished: true },
          select: { id: true, variations: { select: { id: true }, take: 2 } },
        })
      : [];
    const okProducts = new Map<string, { id: string; variations: Array<{ id: string }> }>(products.map((p: any) => [p.id, p]));
    const varIds = wanted.filter((w) => w.productVariationId).map((w) => w.productVariationId as string);
    const variations = varIds.length
      ? await this.prisma.productVariation.findMany({ where: { id: { in: varIds } }, select: { id: true, productId: true } })
      : [];
    const varProduct = new Map(variations.map((v: any) => [v.id, v.productId]));
    // Same resolution as checkout: an explicit variation must belong to the product; a line without one is only valid
    // for a product with exactly ONE variation, and is stored under that variation's id (never left ambiguous).
    const resolved = new Map<string, { productId: string; productVariationId: string | null; quantity: number }>();
    for (const w of wanted) {
      const p = okProducts.get(w.productId);
      if (!p) continue;
      let variationId: string | null;
      if (w.productVariationId) {
        if (varProduct.get(w.productVariationId) !== w.productId) continue;
        variationId = w.productVariationId;
      } else {
        if (p.variations.length !== 1) continue;
        variationId = p.variations[0].id;
      }
      const key = `${w.productId}|${variationId}`; // two raw lines can resolve to the same variation: merge (unique per cart)
      const prev = resolved.get(key);
      resolved.set(key, { productId: w.productId, productVariationId: variationId, quantity: Math.min(999, (prev?.quantity ?? 0) + w.quantity) });
    }
    const lines = [...resolved.values()];

    const existing = await this.prisma.cart.findUnique({
      where: { customerId: user.id },
      include: { items: { select: { productId: true, productVariationId: true, quantity: true } } },
    });
    if (!existing && lines.length === 0) return { synced: true, changed: false, lines: 0 };

    const sig = (xs: Array<{ productId: string; productVariationId: string | null; quantity: number }>) =>
      xs
        .map((x) => `${x.productId}|${x.productVariationId ?? ''}|${x.quantity}`)
        .sort()
        .join(';');
    if (existing && sig(existing.items) === sig(lines)) return { synced: true, changed: false, lines: lines.length };

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const cart =
            existing ??
            (await tx.cart.create({
              // 32 random chars satisfy the public cart API's session-id format but are never handed out
              data: { sessionId: randomBytes(24).toString('base64url'), customerId: user.id },
            }));
          await tx.cartItem.deleteMany({ where: { cartId: cart.id } });
          if (lines.length) {
            await tx.cartItem.createMany({
              data: lines.map((l) => ({ cartId: cart.id, productId: l.productId, productVariationId: l.productVariationId, quantity: l.quantity })),
            });
          }
          await tx.cart.update({ where: { id: cart.id }, data: { updatedAt: new Date() } });
        });
        return { synced: true, changed: true, lines: lines.length };
      } catch (err) {
        // two first-ever syncs racing on the unique customerId: the second simply re-reads and retries once
        if (attempt === 0 && (err as { code?: string })?.code === 'P2002') continue;
        throw err;
      }
    }
    return { synced: true, changed: true, lines: lines.length };
  }

  // ------------------------------------------------------------------ scheduler pass (one idempotent unit)

  /** Runs every maintenance step; call it inside a transaction that holds the scheduler's advisory lock. */
  async maintain(db: Prisma.TransactionClient | PrismaService, now = new Date()) {
    const s = await this.settings.get();
    if (!s.enabled) return { detected: 0, closed: 0, scheduled: 0, attributed: 0, enabled: false };
    const detected = await this.detect(db, s, now);
    const attributed = await this.attribute(db, s, now);
    const closed = await this.closeStale(db, now);
    const scheduled = await this.scheduleDue(db, s, now);
    return { detected, closed, scheduled, attributed, enabled: true };
  }

  /** Marks inactive carts of KNOWN customers as abandoned (once per inactivity episode). */
  async detect(db: any, s: AbandonedCartSettings, now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - s.inactivityMinutes * 60_000);
    // Candidate rule in ONE indexed-friendly statement: customer cart, inactive, has lines, episode not yet recorded,
    // and NO order by that customer after the last cart change (= not converted).
    const rows: Array<{ id: string; customerId: string; updatedAt: Date }> = await db.$queryRaw(Prisma.sql`
      SELECT c."id", c."customerId", c."updatedAt"
      FROM "carts" c
      WHERE c."customerId" IS NOT NULL
        AND c."updatedAt" <= ${cutoff}
        AND EXISTS (SELECT 1 FROM "cart_items" i WHERE i."cartId" = c."id")
        AND NOT EXISTS (SELECT 1 FROM "abandoned_cart_recoveries" r WHERE r."cartId" = c."id" AND r."cartActivityAt" = c."updatedAt")
        AND NOT EXISTS (
          -- converted = ANY order (even one cancelled later: the customer did place it) after the last cart change that
          -- contains a product from THIS cart; an unrelated order does not make the cart "not abandoned"
          SELECT 1 FROM "orders" o
          JOIN "order_items" oi ON oi."orderId" = o."id"
          JOIN "cart_items" ci ON ci."cartId" = c."id" AND ci."productId" = oi."productId"
          WHERE o."customerId" = c."customerId" AND o."createdAt" > c."updatedAt")
      ORDER BY c."updatedAt" ASC
      LIMIT ${DETECT_BATCH}`);
    if (rows.length === 0) return 0;

    const items = await db.cartItem.findMany({
      where: { cartId: { in: rows.map((r) => r.id) } },
      select: CART_ITEM_LINE_SELECT,
    });
    const byCart = new Map<string, any[]>();
    for (const it of items) (byCart.get(it.cartId) ?? byCart.set(it.cartId, []).get(it.cartId)!).push(it);

    const data: any[] = [];
    for (const r of rows) {
      const raw = byCart.get(r.id) ?? [];
      const valid = validLines(raw.map(toLineInput));
      if (valid.length === 0) continue; // empty / unavailable carts are never recovery candidates
      const priceOf = new Map(raw.map((it) => [`${it.productId}|${resolvedVariationOf(it)?.id ?? ''}`, resolvedVariationOf(it)]));
      let value = 0;
      for (const l of valid) {
        // every valid line resolved to a priced variation, so no line is ever valued at an invented price
        value += (unitPriceOf(priceOf.get(`${l.productId}|${l.productVariationId ?? ''}`) as any) ?? 0) * l.quantity;
      }
      const abandonedAt = abandonedAtFor(r.updatedAt, s);
      data.push({
        cartId: r.id,
        customerId: r.customerId,
        status: 'ABANDONED',
        abandonedAt,
        cartActivityAt: r.updatedAt,
        itemCount: valid.reduce((n, l) => n + l.quantity, 0),
        cartValue: Math.round(value * 100) / 100,
        itemsSnapshot: valid as unknown as Prisma.InputJsonValue,
        nextEmailAt: firstEmailAt(abandonedAt, s),
      });
    }
    if (data.length === 0) return 0;
    // UNIQUE(cartId, cartActivityAt): a second run (or instance) creates nothing
    const res = await db.abandonedCartRecovery.createMany({ data, skipDuplicates: true });
    return res.count;
  }

  /** Attributes real, later orders to recoveries whose link was redeemed. Never counts unrelated orders. */
  async attribute(db: any, s: AbandonedCartSettings, now: Date): Promise<number> {
    const windowMs = s.tokenExpiryDays * DAY_MS;
    const cands = await db.abandonedCartRecovery.findMany({
      where: {
        recoveredOrderId: null,
        customerId: { not: null },
        OR: [{ status: 'ABANDONED' }, { status: 'CLOSED', closedReason: { in: ['cart_changed', 'order_placed'] } }],
        emails: { some: { redeemedAt: { gt: new Date(now.getTime() - windowMs) } } },
      },
      select: { id: true, customerId: true, itemsSnapshot: true, emails: { where: { redeemedAt: { not: null } }, select: { redeemedAt: true }, orderBy: { redeemedAt: 'asc' }, take: 1 } },
      take: ATTRIBUTION_BATCH,
    });
    if (cands.length === 0) return 0;
    const customerIds = [...new Set(cands.map((c: any) => c.customerId as string))];
    const earliest = new Date(Math.min(...cands.map((c: any) => new Date(c.emails[0].redeemedAt).getTime())));
    // ONE query for every candidate's orders (no N+1)
    const orders = await db.order.findMany({
      // ATTRIBUTION is storefront-only (admin-created / imported / third-party orders are never credited)
      where: { customerId: { in: customerIds }, createdAt: { gt: earliest }, ...storefrontOrderWhere() },
      select: { id: true, customerId: true, createdAt: true, total: true, status: true, items: { select: { productId: true } } },
    });
    const byCustomer = new Map<string, any[]>();
    for (const o of orders) (byCustomer.get(o.customerId) ?? byCustomer.set(o.customerId, []).get(o.customerId)!).push(o);

    let attributed = 0;
    for (const c of cands) {
      const redeemedAt = new Date(c.emails[0].redeemedAt);
      const snap = (c.itemsSnapshot as unknown as SnapshotLine[]) ?? [];
      const match = pickAttributableOrder(
        (byCustomer.get(c.customerId) ?? []).map((o: any) => ({
          id: o.id,
          createdAt: o.createdAt,
          total: Number(o.total),
          status: String(o.status),
          productIds: o.items.map((i: any) => i.productId),
        })),
        { redeemedAt, windowEnd: new Date(redeemedAt.getTime() + windowMs), snapshotProductIds: snap.map((l) => l.productId) },
      );
      if (!match) continue;
      try {
        const r = await db.abandonedCartRecovery.updateMany({
          where: { id: c.id, recoveredOrderId: null },
          data: { status: 'RECOVERED', recoveredAt: match.createdAt, recoveredOrderId: match.id, recoveredValue: match.total, nextEmailAt: null, closedAt: null, closedReason: null },
        });
        if (r.count === 1) {
          attributed++;
          await db.abandonedCartEmail.updateMany({ where: { recoveryId: c.id, status: 'PENDING' }, data: { status: 'CANCELLED', lastError: 'already_recovered' } });
        }
      } catch (err) {
        // UNIQUE(recoveredOrderId): the order is already attributed to another record, so it is not counted twice
        if ((err as { code?: string })?.code !== 'P2002') throw err;
      }
    }
    return attributed;
  }

  /** Closes episodes that are no longer candidates. Attribution ran first, so a recovered cart is already RECOVERED. */
  async closeStale(db: any, now: Date): Promise<number> {
    const changed = await db.$executeRaw(Prisma.sql`
      UPDATE "abandoned_cart_recoveries" r
      SET "status" = 'CLOSED', "closedAt" = ${now}, "closedReason" = 'cart_changed', "nextEmailAt" = NULL, "updatedAt" = ${now}
      WHERE r."status" = 'ABANDONED'
        AND EXISTS (SELECT 1 FROM "carts" c WHERE c."id" = r."cartId" AND c."updatedAt" <> r."cartActivityAt")`);
    const ordered = await db.$executeRaw(Prisma.sql`
      UPDATE "abandoned_cart_recoveries" r
      SET "status" = 'CLOSED', "closedAt" = ${now}, "closedReason" = 'order_placed', "nextEmailAt" = NULL, "updatedAt" = ${now}
      WHERE r."status" = 'ABANDONED'
        AND r."customerId" IS NOT NULL
        AND EXISTS (
          -- any order (cancelled later or not: the customer placed it) after the abandonment that contains a product
          -- from this cart's snapshot closes it, so no further reminder goes out
          SELECT 1 FROM "orders" o
          JOIN "order_items" oi ON oi."orderId" = o."id"
          WHERE o."customerId" = r."customerId" AND o."createdAt" > r."cartActivityAt"
            AND oi."productId" IN (SELECT e->>'productId' FROM jsonb_array_elements(r."itemsSnapshot") AS e))`);
    // e-mails of a closed episode that were never started must not go out
    await db.$executeRaw(Prisma.sql`
      UPDATE "abandoned_cart_emails" e
      SET "status" = 'CANCELLED', "lastError" = 'recovery_closed', "updatedAt" = ${now}
      WHERE e."status" = 'PENDING'
        AND EXISTS (SELECT 1 FROM "abandoned_cart_recoveries" r WHERE r."id" = e."recoveryId" AND r."status" IN ('CLOSED','DISABLED','RECOVERED'))`);
    return Number(changed) + Number(ordered);
  }

  /** Reserves the next e-mail slot for recoveries that are due. UNIQUE(recoveryId, sequence) makes it race-proof. */
  async scheduleDue(db: any, s: AbandonedCartSettings, now: Date): Promise<number> {
    const due = await db.abandonedCartRecovery.findMany({
      where: { status: 'ABANDONED', nextEmailAt: { lte: now } },
      select: { id: true, emails: { select: { sequence: true, status: true, outcomeUnknown: true } } },
      orderBy: { nextEmailAt: 'asc' },
      take: SCHEDULE_BATCH,
    });
    let created = 0;
    for (const r of due) {
      const counted = r.emails.filter((e: any) => e.status !== 'CANCELLED').length;
      // an unknown outcome (FAILED + outcomeUnknown) may already have been delivered: never schedule another e-mail
      // (the database's one-blocking-row index refuses it too); stop the timer so it is not re-evaluated every tick
      if (r.emails.some((e: any) => e.status === 'FAILED' && e.outcomeUnknown === true)) {
        await db.abandonedCartRecovery.updateMany({ where: { id: r.id, status: 'ABANDONED' }, data: { nextEmailAt: null } });
        continue;
      }
      const inFlight = r.emails.some((e: any) => isBlockingEmail(e));
      if (inFlight) continue; // its result decides what happens next
      if (counted >= s.maxEmails) {
        await db.abandonedCartRecovery.updateMany({ where: { id: r.id, status: 'ABANDONED' }, data: { nextEmailAt: null } });
        continue;
      }
      const nextSeq = r.emails.reduce((m: number, e: any) => Math.max(m, e.sequence), 0) + 1;
      const res = await db.abandonedCartEmail.createMany({
        data: [{ recoveryId: r.id, sequence: nextSeq, trigger: 'auto', status: 'PENDING', nextAttemptAt: now }],
        skipDuplicates: true,
      });
      if (res.count === 1) {
        created++;
        // not due again until this e-mail's outcome sets the follow-up time
        await db.abandonedCartRecovery.updateMany({ where: { id: r.id, status: 'ABANDONED' }, data: { nextEmailAt: null } });
      }
    }
    return created;
  }

  // ------------------------------------------------------------------ admin: read

  private dateRange(q: { dateFrom?: string; dateTo?: string }): Prisma.AbandonedCartRecoveryWhereInput {
    const gte = q.dateFrom ? new Date(q.dateFrom) : undefined;
    const lte = q.dateTo ? new Date(q.dateTo) : undefined;
    if ((gte && isNaN(gte.getTime())) || (lte && isNaN(lte.getTime()))) throw new BadRequestException('Invalid date range');
    if (lte && /^\d{4}-\d{2}-\d{2}$/.test(String(q.dateTo))) lte.setUTCHours(23, 59, 59, 999);
    return gte || lte ? { abandonedAt: { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } } : {};
  }

  buildWhere(q: {
    dateFrom?: string;
    dateTo?: string;
    status?: string;
    customer?: string;
    emailSent?: string;
    recovered?: string;
  }): Prisma.AbandonedCartRecoveryWhereInput {
    const and: Prisma.AbandonedCartRecoveryWhereInput[] = [this.dateRange(q)];
    if (q.status) {
      if (!['ABANDONED', 'RECOVERED', 'DISABLED', 'CLOSED'].includes(q.status)) throw new BadRequestException('Invalid status');
      and.push({ status: q.status as any });
    }
    if (q.emailSent === 'yes') and.push({ emailsSent: { gt: 0 } });
    if (q.emailSent === 'no') and.push({ emailsSent: 0 });
    if (q.recovered === 'yes') and.push({ status: 'RECOVERED' });
    if (q.recovered === 'no') and.push({ status: { not: 'RECOVERED' } });
    const term = q.customer?.trim().slice(0, 100);
    if (term) {
      and.push({
        customer: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] },
      });
    }
    return { AND: and };
  }

  async list(q: { page?: number; limit?: number; dateFrom?: string; dateTo?: string; status?: string; customer?: string; emailSent?: string; recovered?: string }) {
    const limit = Math.min(100, Math.max(1, Math.floor(Number(q.limit)) || 20));
    const page = Math.max(1, Math.floor(Number(q.page)) || 1);
    const where = this.buildWhere(q);
    const [total, rows] = await Promise.all([
      this.prisma.abandonedCartRecovery.count({ where }),
      this.prisma.abandonedCartRecovery.findMany({
        where,
        orderBy: { abandonedAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true, status: true, abandonedAt: true, itemCount: true, cartValue: true, itemsSnapshot: true,
          emailsSent: true, lastEmailAt: true, nextEmailAt: true, openedAt: true, closedReason: true,
          recoveredAt: true, recoveredValue: true, recoveredOrderId: true,
          recoveredOrder: { select: { status: true, paymentStatus: true, total: true } },
          customer: { select: { id: true, name: true, email: true, phone: true } },
          emails: { orderBy: { sequence: 'desc' }, take: 1, select: { id: true, sequence: true, status: true, outcomeUnknown: true, sentAt: true, lastError: true } },
        },
      }),
    ]);
    return { data: rows.map((r: any) => this.withLiveRevenue(r)), meta: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)) } };
  }

  /**
   * `recoveredValue` shown to admins is the CURRENT value of the attributed order (0 once it is cancelled / returned /
   * refunded / failed delivery or its payment failed / was refunded). The value frozen at attribution time stays
   * available as `recoveredValueAtAttribution`; the attribution (recoveredOrderId, recoveredAt) is never removed.
   */
  private withLiveRevenue(r: any) {
    if (!r.recoveredOrderId || !r.recoveredOrder) return r;
    return {
      ...r,
      recoveredValueAtAttribution: r.recoveredValue,
      recoveredValue: countsAsRevenue(r.recoveredOrder) ? r.recoveredOrder.total : 0,
    };
  }

  async detail(id: string) {
    const r = await this.prisma.abandonedCartRecovery.findUnique({
      where: { id },
      select: {
        id: true, status: true, abandonedAt: true, itemCount: true, cartValue: true, itemsSnapshot: true,
        emailsSent: true, lastEmailAt: true, nextEmailAt: true, openedAt: true, disabledAt: true, closedAt: true, closedReason: true,
        recoveredAt: true, recoveredValue: true, recoveredOrderId: true,
        recoveredOrder: { select: { id: true, orderNumber: true, total: true, status: true, paymentStatus: true } },
        customer: { select: { id: true, name: true, email: true, phone: true } },
        // tokenHash is deliberately NOT selected: it never leaves the server
        emails: {
          orderBy: { sequence: 'asc' },
          select: { id: true, sequence: true, trigger: true, status: true, outcomeUnknown: true, attempts: true, nextAttemptAt: true, sentAt: true, lastError: true, openedAt: true, redeemedAt: true, tokenExpiresAt: true, createdAt: true },
        },
      },
    });
    if (!r) throw new NotFoundException('Abandoned cart not found');
    return this.withLiveRevenue(r);
  }

  async stats(q: { dateFrom?: string; dateTo?: string }) {
    const where = this.dateRange(q);
    const [total, recovered, emailedCarts, agg, emailsSent, failed] = await Promise.all([
      this.prisma.abandonedCartRecovery.count({ where }),
      this.prisma.abandonedCartRecovery.count({ where: { AND: [where, { status: 'RECOVERED' }] } }),
      this.prisma.abandonedCartRecovery.count({ where: { AND: [where, { emailsSent: { gt: 0 } }] } }),
      // NET recovered revenue is read LIVE from the linked orders (current status / payment / total); the attribution
      // itself (the link and the `recovered` count) stays as history. See common/utils/recovery-revenue.util.ts
      this.prisma.order.aggregate({
        where: { abandonedCartRecovery: { is: { AND: [where, { status: 'RECOVERED' }] } }, ...revenueOrderWhere() } as any,
        _sum: { total: true },
      }),
      this.prisma.abandonedCartEmail.count({ where: { status: 'SENT', recovery: where } }),
      this.prisma.abandonedCartEmail.count({ where: { status: 'FAILED', recovery: where } }),
    ]);
    const recoverable = await this.countRecoverable(q);
    return {
      totalAbandoned: total,
      recoverable,
      emailsSent,
      emailsFailed: failed,
      emailedCarts,
      recovered,
      // recovered carts / carts that were actually e-mailed (carts nobody contacted cannot be "converted by recovery")
      conversionRate: emailedCarts > 0 ? Math.round((recovered / emailedCarts) * 1000) / 10 : 0,
      // NET: current totals of the attributed orders that still count (not cancelled / returned / refunded / failed
      // delivery, payment not failed / refunded). `recovered` above counts attributions and is never reduced by this.
      recoveredValue: Number(agg._sum.total ?? 0),
    };
  }

  /** ABANDONED carts whose customer can lawfully be e-mailed right now: opted in, not withdrawn, not suppressed. */
  private async countRecoverable(q: { dateFrom?: string; dateTo?: string }): Promise<number> {
    const from = q.dateFrom ? new Date(q.dateFrom) : null;
    const to = q.dateTo ? new Date(q.dateTo) : null;
    if (to && /^\d{4}-\d{2}-\d{2}$/.test(String(q.dateTo))) to.setUTCHours(23, 59, 59, 999);
    const fromSql = from ? Prisma.sql`AND r."abandonedAt" >= ${from}` : Prisma.empty;
    const toSql = to ? Prisma.sql`AND r."abandonedAt" <= ${to}` : Prisma.empty;
    const rows: Array<{ n: bigint }> = await this.prisma.$queryRaw(Prisma.sql`
      SELECT count(*) AS n
      FROM "abandoned_cart_recoveries" r
      JOIN "users" u ON u."id" = r."customerId" AND u."isActive" = true
      WHERE r."status" = 'ABANDONED'
        ${fromSql}
        ${toSql}
        AND EXISTS (SELECT 1 FROM "subscribers" s WHERE s."consentStatus" = 'OPTED_IN' AND (lower(s."email") = lower(u."email") OR lower(u."email") = ANY(s."extraEmails")))
        AND NOT EXISTS (SELECT 1 FROM "subscribers" w WHERE w."consentStatus" = 'WITHDRAWN' AND (lower(w."email") = lower(u."email") OR lower(u."email") = ANY(w."extraEmails")))
        AND NOT EXISTS (SELECT 1 FROM "marketing_suppressions" m WHERE m."channel" = 'EMAIL' AND m."target" = lower(u."email") AND m."liftedAt" IS NULL)`);
    return Number(rows[0]?.n ?? 0);
  }

  // ------------------------------------------------------------------ admin: actions

  private async note(actorId: string, action: string, entityId: string, after?: unknown) {
    try {
      await this.audit.record({ actorId, action, module: 'abandoned_carts', entityId, after });
    } catch (err) {
      this.logger.error(`audit log write failed for ${action}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /** Admin "send now": reserves the next e-mail slot (the dispatcher re-checks everything live before sending). */
  async queueManualSend(recoveryId: string, actorId: string) {
    const s = await this.settings.get();
    const r = await this.prisma.abandonedCartRecovery.findUnique({
      where: { id: recoveryId },
      select: { id: true, status: true, emailsSent: true, emails: { select: { sequence: true, status: true, outcomeUnknown: true } } },
    });
    if (!r) throw new NotFoundException('Abandoned cart not found');
    const refusal = manualSendRefusal({
      recoveryStatus: r.status,
      emailsSent: r.emailsSent,
      maxEmails: s.maxEmails,
      inFlight: r.emails.some((e: any) => e.status === 'PENDING' || e.status === 'SENDING'),
      unknownOutcome: r.emails.some((e: any) => e.status === 'FAILED' && e.outcomeUnknown === true),
    });
    if (refusal) throw new ConflictException(refusal);
    const nextSeq = r.emails.reduce((m: number, e: any) => Math.max(m, e.sequence), 0) + 1;
    const res = await this.prisma.abandonedCartEmail.createMany({
      data: [{ recoveryId: r.id, sequence: nextSeq, trigger: 'manual', status: 'PENDING', nextAttemptAt: new Date() }],
      skipDuplicates: true,
    });
    // UNIQUE(recoveryId, sequence): a double click / a scheduler slot taken a moment ago creates nothing
    // ...and so does the one-blocking-row index (a queued / sending / unknown-outcome sibling that appeared after our pre-read)
    if (res.count === 0) throw new ConflictException('A recovery e-mail was just queued for this cart, or another one may already have been delivered. Refresh and check its history.');
    await this.prisma.abandonedCartRecovery.updateMany({ where: { id: r.id, status: 'ABANDONED' }, data: { nextEmailAt: null } });
    await this.note(actorId, 'abandoned_cart.send_recovery', r.id, { sequence: nextSeq });
    return { queued: true, sequence: nextSeq };
  }

  /**
   * Retry a FAILED e-mail whose message was definitely NOT delivered: the same row goes back to PENDING (conditional, so
   * it cannot be doubled). An e-mail whose delivery outcome is UNKNOWN is refused here and in the database condition:
   * re-sending it could deliver the same e-mail twice.
   */
  async retryEmail(emailId: string, actorId: string) {
    const e = await this.prisma.abandonedCartEmail.findUnique({
      where: { id: emailId },
      select: {
        id: true, recoveryId: true, status: true, outcomeUnknown: true,
        // the OTHER e-mails of this cart: a retry must never run alongside another message (see below)
        recovery: { select: { status: true, emails: { where: { id: { not: emailId } }, select: { status: true, outcomeUnknown: true } } } },
      },
    });
    if (!e) throw new NotFoundException('Recovery e-mail not found');
    if (e.outcomeUnknown) throw new ConflictException('This e-mail may already have been delivered (its outcome is unknown), so it cannot be retried.');
    if (e.recovery.status !== 'ABANDONED') throw new ConflictException('This cart is no longer a recovery candidate, so the e-mail cannot be retried.');
    // Same duplicate protection as a manual send: a second message must not be queued while another one of this cart is
    // queued / being sent, or when another one may already have been delivered (unknown outcome).
    const others: Array<{ status: string; outcomeUnknown: boolean }> = (e.recovery as any).emails ?? [];
    if (others.some((o) => o.status === 'PENDING' || o.status === 'SENDING')) {
      throw new ConflictException('Another recovery e-mail for this cart is already queued or being sent, so this one cannot be retried now.');
    }
    if (others.some((o) => o.status === 'FAILED' && o.outcomeUnknown === true)) {
      throw new ConflictException('Another e-mail for this cart may already have been delivered (its outcome is unknown), so this one cannot be retried.');
    }
    // The whole blocking rule (PENDING / SENDING / FAILED+outcomeUnknown siblings) is repeated in the conditional UPDATE so
    // a STALE pre-read above can never allow a retry. It is also enforced by the database itself (partial unique index
    // abandoned_cart_emails_one_blocking_per_recovery): a sibling that became blocking after this statement's snapshot
    // makes the UPDATE fail with a unique violation, which is reported as a 409.
    let r: { count: number };
    try {
      r = await this.prisma.abandonedCartEmail.updateMany({
        where: { id: e.id, status: 'FAILED', outcomeUnknown: false, recovery: { status: 'ABANDONED', emails: { none: { id: { not: e.id }, ...blockingEmailWhere() } } } } as any,
        data: { status: 'PENDING', attempts: 0, nextAttemptAt: new Date(), lastError: null, claimToken: null, claimedAt: null, leaseExpiresAt: null, sendStartedAt: null },
      });
    } catch (err) {
      throw mapSlotConflict(err);
    }
    if (r.count === 0) throw new ConflictException('Only a failed e-mail that was not delivered can be retried (it may already have been retried).');
    await this.note(actorId, 'abandoned_cart.retry_email', e.recoveryId, { emailId: e.id });
    return { retried: true };
  }

  /** Stops recovery for a cart for good. Never marks anything as recovered. */
  async disable(recoveryId: string, actorId: string) {
    const now = new Date();
    const r = await this.prisma.abandonedCartRecovery.updateMany({
      where: { id: recoveryId, status: 'ABANDONED' },
      data: { status: 'DISABLED', disabledAt: now, disabledById: actorId, nextEmailAt: null },
    });
    if (r.count === 0) {
      const exists = await this.prisma.abandonedCartRecovery.findUnique({ where: { id: recoveryId }, select: { status: true } });
      if (!exists) throw new NotFoundException('Abandoned cart not found');
      if (exists.status === 'DISABLED') return { disabled: true };
      throw new ConflictException('Only an active abandoned cart can be disabled.');
    }
    await this.prisma.abandonedCartEmail.updateMany({ where: { recoveryId, status: 'PENDING' }, data: { status: 'CANCELLED', lastError: 'disabled_by_admin' } });
    await this.note(actorId, 'abandoned_cart.disable', recoveryId);
    return { disabled: true };
  }

  // ------------------------------------------------------------------ public: recovery link

  private async findByToken(token: unknown) {
    if (!isPlausibleToken(token)) return null;
    return this.prisma.abandonedCartEmail.findUnique({
      where: { tokenHash: hashRecoveryToken(token) },
      select: {
        id: true, status: true, tokenExpiresAt: true, redeemedAt: true, openedAt: true,
        recovery: { select: { id: true, status: true, customerId: true, openedAt: true, itemsSnapshot: true } },
      },
    });
  }

  /** What a link looks like to the page: valid or not, nothing else. Records the first open (first-party tracking). */
  async peek(token: unknown): Promise<{ valid: boolean; reason?: string }> {
    const e = await this.findByToken(token);
    // identical answer for "unknown" and "wrong shape": a probe learns nothing
    if (!e) return { valid: false, reason: 'invalid' };
    const bad = this.linkProblem(e);
    if (bad) return { valid: false, reason: bad };
    const now = new Date();
    await this.prisma.abandonedCartEmail.updateMany({ where: { id: e.id, openedAt: null }, data: { openedAt: now } });
    await this.prisma.abandonedCartRecovery.updateMany({ where: { id: e.recovery.id, openedAt: null }, data: { openedAt: now } });
    return { valid: true };
  }

  private linkProblem(e: { status: string; tokenExpiresAt: Date | null; redeemedAt: Date | null; recovery: { status: string } }): string | null {
    if (e.status !== 'SENT') return 'invalid';
    // claimed already: still usable by its owner for a short while (redeem() answers the retry), then it is used up
    if (e.redeemedAt && Date.now() - e.redeemedAt.getTime() > REDEEM_RETRY_MS) return 'used';
    if (!e.tokenExpiresAt || e.tokenExpiresAt.getTime() <= Date.now()) return 'expired';
    if (e.recovery.status !== 'ABANDONED') return 'unavailable';
    return null;
  }

  /**
   * Redeems a link for the SIGNED-IN customer it was issued to. The caller's identity comes from their verified JWT,
   * never from the request.
   *
   * ATOMIC: the claim is ONE conditional UPDATE that only matches while the e-mail is still SENT, the token is unused and
   * unexpired, the recovery is still ABANDONED and belongs to this customer - and it runs while holding the recovery row
   * lock, so it is serialised with disable / close / attribution of the same recovery (those update that row too).
   * A link used after the recovery was disabled, closed or recovered therefore always fails.
   *
   * Single use, with a safe retry for the OWNER: if the first call succeeded but the browser never got to restore the
   * cart (network error, crash), the same signed-in customer may call again within REDEEM_RETRY_MS while nothing else
   * changed; that call claims nothing new (redeemedAt keeps its first value) and just returns the revalidated lines again.
   * Once the restored cart syncs the recovery closes, so later replays are refused. Any other customer gets the same
   * 404 as for an unknown link.
   */
  async redeem(token: unknown, userId: string) {
    const e = await this.findByToken(token);
    if (!e) throw new NotFoundException('This recovery link is not valid.');
    if (!e.recovery.customerId || e.recovery.customerId !== userId) {
      // same answer as an unknown link: a different customer learns nothing about whose cart this is
      throw new NotFoundException('This recovery link is not valid.');
    }

    const now = new Date();
    const verdict = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "abandoned_cart_recoveries" WHERE "id" = ${e.recovery.id} FOR UPDATE`);
      const claimed = await tx.abandonedCartEmail.updateMany({
        where: {
          id: e.id,
          status: 'SENT',
          redeemedAt: null,
          tokenExpiresAt: { gt: now },
          recovery: { id: e.recovery.id, status: 'ABANDONED', customerId: userId },
        },
        data: { redeemedAt: now },
      });
      if (claimed.count === 1) return 'claimed' as const;
      const f = await tx.abandonedCartEmail.findUnique({
        where: { id: e.id },
        select: { status: true, redeemedAt: true, tokenExpiresAt: true, recovery: { select: { status: true, customerId: true } } },
      });
      if (!f || f.recovery.customerId !== userId || f.status !== 'SENT') return 'invalid' as const;
      if (!f.tokenExpiresAt || f.tokenExpiresAt.getTime() <= now.getTime()) return 'expired' as const;
      if (f.recovery.status !== 'ABANDONED') return 'unavailable' as const;
      if (f.redeemedAt) return now.getTime() - f.redeemedAt.getTime() <= REDEEM_RETRY_MS ? ('retry' as const) : ('used' as const);
      return 'unavailable' as const;
    });
    if (verdict === 'invalid') throw new NotFoundException('This recovery link is not valid.');
    if (verdict === 'expired') throw new GoneException('This recovery link has expired.');
    if (verdict === 'used') throw new GoneException('This recovery link was already used. Your items may already be in your cart.');
    if (verdict === 'unavailable') throw new GoneException('This recovery link is no longer available.');

    const snap = (e.recovery.itemsSnapshot as unknown as SnapshotLine[]) ?? [];
    return { items: await this.revalidate(snap), retried: verdict === 'retry' };
  }

  /**
   * Live availability + CURRENT price per line. Every line resolves to its variation the way checkout does (explicit id,
   * or the product's only variation); a line that cannot be resolved, priced or is out of stock is reported as
   * unavailable and is never silently restored or given an invented price.
   */
  async revalidate(snap: SnapshotLine[]) {
    const productIds = [...new Set(snap.map((l) => l.productId))];
    const varIds = snap.filter((l) => l.productVariationId).map((l) => l.productVariationId as string);
    const variationSelect = {
      id: true, productId: true, sku: true, weight: true, price: true, salePrice: true,
      inventory: { select: { quantity: true } },
      attributeValues: { select: { option: { select: { label: true } } } },
    } as const;
    const [products, variations] = await Promise.all([
      this.prisma.product.findMany({
        where: { id: { in: productIds } },
        select: { id: true, name: true, slug: true, thumbnail: true, isActive: true, isPublished: true, variations: { select: variationSelect, take: 2 } },
      }),
      varIds.length ? this.prisma.productVariation.findMany({ where: { id: { in: varIds } }, select: variationSelect }) : Promise.resolve([] as any[]),
    ]);
    const pById = new Map(products.map((p: any) => [p.id, p]));
    const vById = new Map((variations as any[]).map((v) => [v.id, v]));
    return snap.map((l) => {
      const p: any = pById.get(l.productId);
      const base = { productId: l.productId, productVariationId: l.productVariationId, name: p?.name ?? l.name, slug: p?.slug ?? null };
      if (!p || !p.isActive || !p.isPublished) return { ...base, available: false, reason: 'unavailable', quantity: 0 };
      const v: any = resolveVariation({ productId: l.productId, productVariationId: l.productVariationId ?? null }, l.productVariationId ? (vById.get(l.productVariationId) ?? null) : null, p.variations ?? []);
      const unitPrice = unitPriceOf(v);
      if (!v || unitPrice === null) return { ...base, available: false, reason: 'unavailable', quantity: 0 };
      const stock: number = v.inventory?.quantity ?? 0;
      if (stock < 1) return { ...base, productVariationId: v.id, available: false, reason: 'out_of_stock', quantity: 0 };
      const quantity = Math.min(l.quantity, stock);
      return {
        ...base,
        productVariationId: v.id,
        available: true,
        quantity,
        adjusted: quantity !== l.quantity,
        image: p.thumbnail ?? null,
        sku: v.sku ?? null,
        weight: v.weight ?? null,
        // CURRENT list/sale price; the storefront re-prices every line again (cart revalidation + checkout quote)
        unitPrice,
        availableStock: stock,
        variant: (v.attributeValues ?? []).map((a: any) => a.option?.label).filter(Boolean).join(' / '),
      };
    });
  }
}
