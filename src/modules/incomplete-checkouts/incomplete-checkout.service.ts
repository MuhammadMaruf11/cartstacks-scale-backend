/* eslint-disable prettier/prettier */
/* eslint-disable @typescript-eslint/no-redundant-type-constituents */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
import {
  BadRequestException,
  ConflictException,
  GoneException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  normalizeEmail,
  normalizePhone,
} from '../../common/utils/contact.util';
import { AuditLogService } from '../rbac/audit-log.service';
import {
  blockingEmailWhere,
  mapSlotConflict,
} from '../../common/utils/recovery-email-slot.util';
import {
  countsAsRevenue,
  isStorefrontOrder,
  revenueOrderWhere,
} from '../../common/utils/recovery-revenue.util';
import { OrdersService } from '../orders/orders.service';
import { normalizeIdempotencyKey } from '../orders/checkout-idempotency.util';
import {
  resolveVariation,
  validLines,
  type CartLineInput,
  type SnapshotLine,
} from '../abandoned-carts/abandoned-cart.policy';
import { unitPriceOf } from '../abandoned-carts/abandoned-cart.lines';
import {
  hashRecoveryToken,
  isPlausibleToken,
} from '../abandoned-carts/abandoned-cart.token';
import { IncompleteCheckoutSettingsService } from './incomplete-checkout.settings.service';
import type { IncompleteCheckoutSettings } from './incomplete-checkout.settings';
import {
  cooldownUntil,
  deriveState,
  FILTER_STATES,
  isInactive,
  isStage,
  manualSendRefusal,
  maskEmail,
  maskPhone,
  nextDueAfterActivity,
  phoneVariants,
  pickCompletingOrder,
  shortKey,
  stageRank,
  STAGES,
  stagesBelow,
  stateFilter,
  type AttemptIdentity,
  type CheckoutStage,
  type OrderLite,
} from './incomplete-checkout.policy';
import type { TrackCheckoutDto } from './dto/track-checkout.dto';

const MAINTAIN_BATCH = 500;
const SCHEDULE_BATCH = 200;
const SCRUB_BATCH = 500;
const SCRUB_AFTER_MS = 30 * 24 * 60 * 60_000; // contact details of a FINISHED attempt are removed after 30 days
const REDEEM_RETRY_MS = 15 * 60_000; // the owner may re-open an already-claimed link this long (client failed before restoring)

type Db = Prisma.TransactionClient | PrismaService | any;

export interface TrackResult {
  tracked: boolean;
  /** why nothing was stored (never reveals whether another customer's attempt exists) */
  reason?:
    | 'disabled'
    | 'invalid_key'
    | 'no_contact'
    | 'no_valid_items'
    | 'closed'
    | 'completed';
}

// Every state-changing statement below is guarded by a UNIQUE constraint (attemptKey, orderId, tokenHash, partial
// "one ACTIVE attempt per owner") or a conditional UPDATE (compare-and-swap on status), so running maintain() twice,
// concurrently, or on two instances can never create two attempts, queue the same e-mail slot twice, or complete one
// attempt twice. The advisory lock the scheduler takes around maintain() is an optimisation, not what correctness needs.
//
// TERMINAL STATES ARE FINAL: COMPLETED / EXPIRED / CLOSED / DISABLED are never written back to ACTIVE by any code path.
// A restarted checkout or a changed cart therefore creates a NEW attempt (which supersedes the live one) and can never
// revive an old one.
@Injectable()
export class IncompleteCheckoutService {
  private readonly logger = new Logger(IncompleteCheckoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: IncompleteCheckoutSettingsService,
    private readonly audit: AuditLogService,
    private readonly orders: OrdersService,
  ) {}

  // ------------------------------------------------------------------ events (first-party funnel)

  /** Funnel events never break a request: a failed write is logged and ignored. Each (attempt, key) is stored once. */
  async recordEvents(
    db: Db,
    checkoutId: string,
    events: Array<{ type: string; key: string }>,
  ): Promise<void> {
    if (events.length === 0) return;
    try {
      await db.incompleteCheckoutEvent.createMany({
        data: events.map((e) => ({
          checkoutId,
          type: e.type,
          eventKey: e.key,
        })),
        skipDuplicates: true,
      });
    } catch (err) {
      this.logger.warn(
        `funnel event write failed: ${err instanceof Error ? err.message.slice(0, 120) : 'error'}`,
      );
    }
  }

  private stageEvents(
    from: number,
    to: number,
  ): Array<{ type: string; key: string }> {
    const out: Array<{ type: string; key: string }> = [];
    for (let r = Math.max(1, from + 1); r <= to; r++)
      out.push({ type: 'stage_reached', key: `stage:${STAGES[r]}` });
    return out;
  }

  // ------------------------------------------------------------------ line resolution (server-side, never client prices)

  /** The purchasable lines of a tracked cart (same resolution as checkout) and an estimate from CURRENT prices. */
  async resolveLines(
    items: Array<{
      productId: string;
      productVariationId?: string | null;
      quantity: number;
    }>,
  ): Promise<{ lines: SnapshotLine[]; value: number }> {
    const merged = new Map<
      string,
      { productId: string; productVariationId: string | null; quantity: number }
    >();
    for (const i of (items ?? []).slice(0, 50)) {
      if (!i?.productId || !Number.isInteger(i.quantity) || i.quantity < 1)
        continue;
      const key = `${i.productId}|${i.productVariationId ?? ''}`;
      const prev = merged.get(key);
      merged.set(key, {
        productId: i.productId,
        productVariationId: i.productVariationId ?? null,
        quantity: Math.min(999, (prev?.quantity ?? 0) + i.quantity),
      });
    }
    const wanted = [...merged.values()];
    if (wanted.length === 0) return { lines: [], value: 0 };

    const variationSelect = {
      id: true,
      productId: true,
      price: true,
      salePrice: true,
      inventory: { select: { quantity: true } },
    } as const;
    const varIds = wanted
      .filter((w) => w.productVariationId)
      .map((w) => w.productVariationId as string);
    const [products, variations] = await Promise.all([
      this.prisma.product.findMany({
        where: { id: { in: [...new Set(wanted.map((w) => w.productId))] } },
        select: {
          id: true,
          name: true,
          isActive: true,
          isPublished: true,
          variations: { select: variationSelect, take: 2 },
        },
      }),
      varIds.length
        ? this.prisma.productVariation.findMany({
            where: { id: { in: varIds } },
            select: variationSelect,
          })
        : Promise.resolve([] as any[]),
    ]);
    const pById = new Map<string, any>(
      (products as any[]).map((p) => [p.id, p]),
    );
    const vById = new Map<string, any>(
      (variations as any[]).map((v) => [v.id, v]),
    );

    const inputs: CartLineInput[] = [];
    const priced = new Map<string, any>();
    for (const w of wanted) {
      const p = pById.get(w.productId);
      const v = p
        ? resolveVariation(
            {
              productId: w.productId,
              productVariationId: w.productVariationId,
            },
            w.productVariationId
              ? (vById.get(w.productVariationId) ?? null)
              : null,
            p.variations ?? [],
          )
        : null;
      inputs.push({
        productId: w.productId,
        productVariationId: w.productVariationId,
        quantity: w.quantity,
        product: p
          ? { name: p.name, isActive: p.isActive, isPublished: p.isPublished }
          : null,
        variation: v,
      });
      if (v) priced.set(`${w.productId}|${v.id}`, v);
    }
    const lines = validLines(inputs); // the snapshot stores the RESOLVED variation id
    let value = 0;
    for (const l of lines)
      value +=
        (unitPriceOf(priced.get(`${l.productId}|${l.productVariationId}`)) ??
          0) * l.quantity;
    return { lines, value: Math.round(value * 100) / 100 };
  }

  /**
   * Live availability + CURRENT price per snapshot line. A line that cannot be resolved, priced or is out of stock is
   * reported as unavailable and is never silently restored or given an invented price.
   */
  async revalidate(snap: SnapshotLine[]) {
    const productIds = [...new Set(snap.map((l) => l.productId))];
    const varIds = snap
      .filter((l) => l.productVariationId)
      .map((l) => l.productVariationId as string);
    const variationSelect = {
      id: true,
      productId: true,
      sku: true,
      weight: true,
      price: true,
      salePrice: true,
      inventory: { select: { quantity: true } },
      attributeValues: { select: { option: { select: { label: true } } } },
    } as const;
    const [products, variations] = await Promise.all([
      this.prisma.product.findMany({
        where: { id: { in: productIds } },
        select: {
          id: true,
          name: true,
          slug: true,
          thumbnail: true,
          isActive: true,
          isPublished: true,
          variations: { select: variationSelect, take: 2 },
        },
      }),
      varIds.length
        ? this.prisma.productVariation.findMany({
            where: { id: { in: varIds } },
            select: variationSelect,
          })
        : Promise.resolve([] as any[]),
    ]);
    const pById = new Map<string, any>(
      (products as any[]).map((p) => [p.id, p]),
    );
    const vById = new Map<string, any>(
      (variations as any[]).map((v) => [v.id, v]),
    );
    return snap.map((l) => {
      const p: any = pById.get(l.productId);
      const base = {
        productId: l.productId,
        productVariationId: l.productVariationId,
        name: p?.name ?? l.name,
        slug: p?.slug ?? null,
      };
      if (!p || !p.isActive || !p.isPublished)
        return {
          ...base,
          available: false,
          reason: 'unavailable',
          quantity: 0,
        };
      const v: any = resolveVariation(
        {
          productId: l.productId,
          productVariationId: l.productVariationId ?? null,
        },
        l.productVariationId ? (vById.get(l.productVariationId) ?? null) : null,
        p.variations ?? [],
      );
      const unitPrice = unitPriceOf(v);
      if (!v || unitPrice === null)
        return {
          ...base,
          available: false,
          reason: 'unavailable',
          quantity: 0,
        };
      const stock: number = v.inventory?.quantity ?? 0;
      if (stock < 1)
        return {
          ...base,
          productVariationId: v.id,
          available: false,
          reason: 'out_of_stock',
          quantity: 0,
        };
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
        // CURRENT list/sale price; the storefront re-prices again (checkout quote) and the order is priced once more on the server
        unitPrice,
        availableStock: stock,
        variant: (v.attributeValues ?? [])
          .map((a: any) => a.option?.label)
          .filter(Boolean)
          .join(' / '),
      };
    });
  }

  // ------------------------------------------------------------------ tracking (storefront)

  private ownerWhere(o: {
    customerId?: string | null;
    contactEmail?: string | null;
  }): Record<string, unknown> | null {
    if (o.customerId) return { customerId: o.customerId };
    if (o.contactEmail)
      return { customerId: null, contactEmail: o.contactEmail };
    return null;
  }

  /**
   * Records / refreshes a checkout the customer has meaningfully STARTED.
   *  - a signed-in CUSTOMER is identified by their verified JWT (never by anything in the body);
   *  - a GUEST is stored only when they typed a valid e-mail (the only recovery channel): nothing else identifies them,
   *    and a guest with no e-mail (or only a phone) is not stored at all;
   *  - nothing is stored while the feature is off, for an empty / unpurchasable cart, or for a key that already has an order;
   *  - a finished attempt is never reopened, and an attempt belonging to someone else answers exactly like "closed".
   */
  async track(
    dto: TrackCheckoutDto,
    user?: { id: string; role?: string } | null,
    now = new Date(),
  ): Promise<TrackResult> {
    const s = await this.settings.get();
    if (!s.enabled) return { tracked: false, reason: 'disabled' };
    const key = normalizeIdempotencyKey(dto.attemptKey);
    if (!key) return { tracked: false, reason: 'invalid_key' };
    const stage: CheckoutStage = isStage(dto.stage) ? dto.stage : 'STARTED';

    const customerId = user?.id && user.role === 'CUSTOMER' ? user.id : null;
    const email = customerId ? null : normalizeEmail(dto.contactEmail);
    const phone = customerId
      ? null
      : email
        ? normalizePhone(dto.contactPhone)
        : null; // a phone alone is never stored
    if (!customerId && !email) return { tracked: false, reason: 'no_contact' };

    // already ordered with this very key: the checkout is finished, whatever else is true
    const ordered = await this.prisma.order.findUnique({
      where: { idempotencyKey: key },
      select: { id: true },
    });
    if (ordered) {
      await this.completeByKey(key, now);
      return { tracked: false, reason: 'completed' };
    }

    const existing = await this.prisma.incompleteCheckout.findUnique({
      where: { attemptKey: key },
      select: {
        id: true,
        status: true,
        customerId: true,
        contactEmail: true,
        contactPhone: true,
        stage: true,
        redeemedAt: true,
        lastEmailAt: true,
        emailsSent: true,
        itemsSnapshot: true,
        couponCode: true,
        deliveryZoneId: true,
        emails: { select: { status: true } },
      },
    });
    if (existing) {
      // never revive a finished attempt; someone else's attempt looks exactly like a closed one
      if (
        existing.status !== 'ACTIVE' ||
        (existing.customerId ?? null) !== customerId
      )
        return { tracked: false, reason: 'closed' };
      return this.touch(existing, { dto, stage, email, phone, s, now });
    }

    const { lines, value } = await this.resolveLines(dto.items);
    if (lines.length === 0) return { tracked: false, reason: 'no_valid_items' };
    return this.create({
      key,
      dto,
      stage,
      customerId,
      email,
      phone,
      lines,
      value,
      s,
      now,
    });
  }

  private async create(a: {
    key: string;
    dto: TrackCheckoutDto;
    stage: CheckoutStage;
    customerId: string | null;
    email: string | null;
    phone: string | null;
    lines: SnapshotLine[];
    value: number;
    s: IncompleteCheckoutSettings;
    now: Date;
  }): Promise<TrackResult> {
    const owner = this.ownerWhere({
      customerId: a.customerId,
      contactEmail: a.email,
    });
    if (!owner) return { tracked: false, reason: 'no_contact' };

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const created = await this.prisma.$transaction(async (tx: any) => {
          // The customer's other live attempt(s) are superseded FIRST (the partial unique index allows one live attempt per
          // owner). If the old one was still being worked on, the new attempt CONTINUES it (same start time, e-mails already
          // sent still count, a redeemed link stays redeemed); otherwise it is a fresh attempt.
          const prior: any[] = await tx.incompleteCheckout.findMany({
            where: { ...owner, status: 'ACTIVE' },
            select: {
              id: true,
              startedAt: true,
              lastActivityAt: true,
              stage: true,
              emailsSent: true,
              lastEmailAt: true,
              redeemedAt: true,
              openedAt: true,
              recoveredFromId: true,
            },
          });
          const live = prior
            .filter((p) => !isInactive(p.lastActivityAt, a.now, a.s))
            .sort(
              (x, y) => y.lastActivityAt.getTime() - x.lastActivityAt.getTime(),
            )[0];
          const redeemed = prior.find((p) => p.redeemedAt);
          if (prior.length) {
            const ids = prior.map((p) => p.id);
            await tx.incompleteCheckout.updateMany({
              where: { id: { in: ids }, status: 'ACTIVE' },
              data: {
                status: 'CLOSED',
                closedAt: a.now,
                closedReason: 'superseded',
                nextEmailAt: null,
              },
            });
            await tx.incompleteCheckoutEmail.updateMany({
              where: { checkoutId: { in: ids }, status: 'PENDING' },
              data: { status: 'CANCELLED', lastError: 'superseded' },
            });
          }
          const stage: CheckoutStage =
            live && stageRank(live.stage) > stageRank(a.stage)
              ? live.stage
              : a.stage;
          const emailsSent = live?.emailsSent ?? 0;
          const lastEmailAt = live?.lastEmailAt ?? null;
          const redeemedAt = live?.redeemedAt ?? null;
          const row = await tx.incompleteCheckout.create({
            data: {
              attemptKey: a.key,
              customerId: a.customerId,
              contactEmail: a.email,
              contactPhone: a.phone,
              stage,
              startedAt: live?.startedAt ?? a.now,
              lastActivityAt: a.now,
              itemCount: a.lines.reduce((n, l) => n + l.quantity, 0),
              cartValue: a.value,
              itemsSnapshot: a.lines as unknown as Prisma.InputJsonValue,
              deliveryZoneId: a.dto.deliveryZoneId?.trim() || null,
              couponCode: a.dto.couponCode?.trim() || null,
              emailsSent,
              lastEmailAt,
              openedAt: live?.openedAt ?? null,
              redeemedAt,
              recoveredFromId:
                live?.recoveredFromId ??
                (live?.redeemedAt ? live.id : (redeemed?.id ?? null)),
              // a customer who already came back through a recovery link gets no further automatic e-mail for this attempt
              nextEmailAt: redeemedAt
                ? null
                : nextDueAfterActivity(a.now, lastEmailAt, emailsSent, a.s),
            },
            select: { id: true },
          });
          return {
            id: row.id as string,
            fresh: !live,
            fromRank: live ? stageRank(live.stage) : 0,
            toRank: stageRank(stage),
          };
        });
        await this.recordEvents(this.prisma, created.id, [
          ...(created.fresh ? [{ type: 'started', key: 'started' }] : []),
          ...this.stageEvents(created.fromRank, created.toRank),
        ]);
        return { tracked: true };
      } catch (err) {
        if ((err as { code?: string })?.code !== 'P2002') throw err;
        // either another request created this very attempt a moment ago (then it is simply refreshed), or another live
        // attempt of this owner appeared between our read and write (then the transaction is repeated and supersedes it)
        const again = await this.prisma.incompleteCheckout.findUnique({
          where: { attemptKey: a.key },
          select: { id: true, status: true, customerId: true },
        });
        if (again)
          return {
            tracked:
              again.status === 'ACTIVE' &&
              (again.customerId ?? null) === a.customerId,
          };
      }
    }
    return { tracked: false, reason: 'closed' };
  }

  private async touch(
    existing: any,
    a: {
      dto: TrackCheckoutDto;
      stage: CheckoutStage;
      email: string | null;
      phone: string | null;
      s: IncompleteCheckoutSettings;
      now: Date;
    },
  ): Promise<TrackResult> {
    const sig = (
      xs: Array<{
        productId: string;
        productVariationId: string | null;
        quantity: number;
      }>,
    ) =>
      xs
        .map(
          (x) => `${x.productId}|${x.productVariationId ?? ''}|${x.quantity}`,
        )
        .sort()
        .join(';');
    const wanted = (a.dto.items ?? []).map((i) => ({
      productId: i.productId,
      productVariationId: i.productVariationId ?? null,
      quantity: i.quantity,
    }));
    const data: Record<string, unknown> = { lastActivityAt: a.now };

    // The cart is re-resolved only when it differs from what is stored (a heartbeat costs no catalogue queries).
    if (sig(wanted) !== sig(existing.itemsSnapshot ?? [])) {
      const { lines, value } = await this.resolveLines(a.dto.items);
      if (
        lines.length > 0 &&
        sig(lines) !== sig(existing.itemsSnapshot ?? [])
      ) {
        data.itemsSnapshot = lines as unknown as Prisma.InputJsonValue;
        data.itemCount = lines.reduce((n, l) => n + l.quantity, 0);
        data.cartValue = value;
      }
    }
    if (a.dto.deliveryZoneId !== undefined)
      data.deliveryZoneId = a.dto.deliveryZoneId.trim() || null;
    if (a.dto.couponCode !== undefined)
      data.couponCode = a.dto.couponCode.trim() || null;
    // guest contact may be corrected by the guest; a signed-in customer's attempt never carries contact fields
    const isGuest = existing.customerId === null;
    if (isGuest && a.email && a.email !== existing.contactEmail)
      data.contactEmail = a.email;
    if (isGuest && a.phone && a.phone !== existing.contactPhone)
      data.contactPhone = a.phone;

    const hasFailed = (existing.emails ?? []).some(
      (e: any) => e.status === 'FAILED',
    );
    // After an unknown/failed delivery the next automatic e-mail stays stopped (scheduleDue enforces this too).
    if (!hasFailed)
      data.nextEmailAt = existing.redeemedAt
        ? null
        : nextDueAfterActivity(
            a.now,
            existing.lastEmailAt,
            existing.emailsSent,
            a.s,
          );

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const r = await this.prisma.incompleteCheckout.updateMany({
          where: { id: existing.id, status: 'ACTIVE' },
          data,
        });
        if (r.count === 0) return { tracked: false, reason: 'closed' }; // finished between our read and write: not revived
        break;
      } catch (err) {
        if (
          (err as { code?: string })?.code !== 'P2002' ||
          attempt === 1 ||
          !data.contactEmail
        )
          throw err;
        // the corrected e-mail already has another live attempt: that one is superseded (one live attempt per owner)
        await this.prisma.incompleteCheckout.updateMany({
          where: {
            customerId: null,
            contactEmail: data.contactEmail as string,
            status: 'ACTIVE',
            id: { not: existing.id },
          },
          data: {
            status: 'CLOSED',
            closedAt: a.now,
            closedReason: 'superseded',
            nextEmailAt: null,
          },
        });
      }
    }
    // the stage only ever moves forward: a conditional write, so two racing tracks cannot move it back
    if (stageRank(a.stage) > stageRank(existing.stage)) {
      const moved = await this.prisma.incompleteCheckout.updateMany({
        where: {
          id: existing.id,
          status: 'ACTIVE',
          stage: { in: stagesBelow(a.stage) },
        },
        data: { stage: a.stage },
      });
      if (moved.count === 1)
        await this.recordEvents(
          this.prisma,
          existing.id,
          this.stageEvents(stageRank(existing.stage), stageRank(a.stage)),
        );
    }
    return { tracked: true };
  }

  // ------------------------------------------------------------------ completion by an order

  private identityOf(r: any): AttemptIdentity {
    return {
      attemptKey: r.attemptKey,
      customerId: r.customerId ?? null,
      contactEmail: r.contactEmail ?? null,
      contactPhone: r.contactPhone ?? null,
      accountEmail: r.customer?.email ?? null,
      accountPhone: r.customer?.phone ?? null,
      startedAt: r.startedAt,
      snapshotProductIds: [
        ...new Set(
          ((r.itemsSnapshot as SnapshotLine[]) ?? []).map((l) => l.productId),
        ),
      ],
    };
  }

  private toLite(o: any): OrderLite {
    return {
      id: o.id,
      idempotencyKey: o.idempotencyKey ?? null,
      customerId: o.customerId ?? null,
      customerEmail: o.customerEmail ?? null,
      customerPhone: o.customerPhone ?? null,
      createdAt: o.createdAt,
      total: Number(o.total),
      status: String(o.status),
      paymentStatus: o.paymentStatus ? String(o.paymentStatus) : null,
      // only a genuine storefront order may be credited to a recovery (admin-created / imported / third-party never)
      storefront: isStorefrontOrder(o),
      productIds: (o.items ?? []).map((i: any) => i.productId),
    };
  }

  private static ORDER_SELECT = {
    id: true,
    idempotencyKey: true,
    customerId: true,
    customerEmail: true,
    customerPhone: true,
    createdAt: true,
    total: true,
    status: true,
    paymentStatus: true,
    createdById: true,
    importSource: true,
    sourcePlatform: true,
    items: { select: { productId: true } },
  } as const;

  /** LIVE lookup for ONE attempt (used right before sending and when tracking): the order that completes it, or null. */
  async findCompletingOrder(db: Db, r: any): Promise<OrderLite | null> {
    const id = this.identityOf(r);
    const base = {
      // any status: an order that was placed and later cancelled still means the customer finished checkout
      createdAt: { gt: r.startedAt },
      items: { some: { productId: { in: id.snapshotProductIds } } },
    };
    const or: any[] = [{ idempotencyKey: r.attemptKey }];
    if (r.customerId) or.push({ ...base, customerId: r.customerId });
    for (const e of new Set(
      [
        normalizeEmail(r.contactEmail),
        normalizeEmail(r.customer?.email),
      ].filter((x): x is string => !!x),
    )) {
      or.push({ ...base, customerEmail: { equals: e, mode: 'insensitive' } });
    }
    const phones = [
      ...new Set([
        ...phoneVariants(r.contactPhone),
        ...phoneVariants(r.customer?.phone),
      ]),
    ];
    if (phones.length) or.push({ ...base, customerPhone: { in: phones } });
    const rows = await db.order.findMany({
      where: { OR: or },
      select: IncompleteCheckoutService.ORDER_SELECT,
      orderBy: { createdAt: 'asc' },
      take: 20,
    });
    return pickCompletingOrder(
      id,
      rows.map((o: any) => this.toLite(o)),
    );
  }

  /**
   * Closes an attempt for good because `order` completed it. IDEMPOTENT (conditional on status ACTIVE, so running it twice
   * or from two instances changes nothing the second time) and PERMANENT (no code path ever sets ACTIVE again).
   * Returns true only for the call that actually closed it.
   */
  async markCompleted(
    db: Db,
    r: {
      id: string;
      redeemedAt?: Date | null;
      recoveredFromId?: string | null;
    },
    order: OrderLite,
    now: Date,
  ): Promise<boolean> {
    if (order.storefront === false) {
      // The customer did order (admin-created / imported / third-party order): no more reminders, but this is NOT a
      // recovered sale and the order is never linked or credited to the attempt.
      const closed = (
        await db.incompleteCheckout.updateMany({
          where: { id: r.id, status: 'ACTIVE' },
          data: {
            status: 'CLOSED',
            nextEmailAt: null,
            closedAt: now,
            closedReason: 'order_placed',
          },
        })
      ).count;
      if (closed !== 1) return false;
      await db.incompleteCheckoutEmail.updateMany({
        where: { checkoutId: r.id, status: 'PENDING' },
        data: { status: 'CANCELLED', lastError: 'already_completed' },
      });
      await this.recordEvents(db, r.id, [
        { type: 'order_placed_other_channel', key: 'order_placed_other_channel' },
      ]);
      return true;
    }
    const recovered =
      (!!r.redeemedAt && order.createdAt.getTime() > r.redeemedAt.getTime()) ||
      !!r.recoveredFromId;
    const common = {
      status: 'COMPLETED' as const,
      completedAt: order.createdAt,
      nextEmailAt: null,
      closedAt: now,
      closedReason: null,
      completedValue: order.total,
      ...(recovered ? { recoveredAt: order.createdAt } : {}),
    };
    let count = 0;
    try {
      count = (
        await db.incompleteCheckout.updateMany({
          where: { id: r.id, status: 'ACTIVE' },
          data: { ...common, orderId: order.id },
        })
      ).count;
    } catch (err) {
      // UNIQUE(orderId): the order already completed another attempt (e.g. an earlier one of the same checkout). This one is
      // still finished, but it is not counted a second time and is never credited with the same order.
      if ((err as { code?: string })?.code !== 'P2002') throw err;
      count = (
        await db.incompleteCheckout.updateMany({
          where: { id: r.id, status: 'ACTIVE' },
          data: {
            ...common,
            closedReason: 'order_placed',
            completedValue: null,
            recoveredAt: null,
          },
        })
      ).count;
    }
    if (count !== 1) return false;
    await db.incompleteCheckoutEmail.updateMany({
      where: { checkoutId: r.id, status: 'PENDING' },
      data: { status: 'CANCELLED', lastError: 'already_completed' },
    });
    await this.recordEvents(db, r.id, [
      { type: 'order_completed', key: 'order_completed' },
      ...(recovered ? [{ type: 'recovered', key: 'recovered' }] : []),
    ]);
    return true;
  }

  private async completeByKey(key: string, now: Date) {
    try {
      const r: any = await this.prisma.incompleteCheckout.findUnique({
        where: { attemptKey: key },
        select: {
          id: true,
          status: true,
          redeemedAt: true,
          recoveredFromId: true,
        },
      });
      if (!r || r.status !== 'ACTIVE') return;
      const o = await this.prisma.order.findUnique({
        where: { idempotencyKey: key },
        select: IncompleteCheckoutService.ORDER_SELECT,
      });
      if (o) await this.markCompleted(this.prisma, r, this.toLite(o), now);
    } catch (err) {
      this.logger.warn(
        `completing an attempt by key failed: ${err instanceof Error ? err.message.slice(0, 120) : 'error'}`,
      );
    }
  }

  /** Batch step of the scheduler: closes the given ACTIVE attempts that already have a completing order. One orders query. */
  private async completeRows(db: Db, rows: any[], now: Date): Promise<number> {
    if (rows.length === 0) return 0;
    const keys = rows.map((r) => r.attemptKey);
    const customerIds = [
      ...new Set(rows.map((r) => r.customerId).filter(Boolean)),
    ] as string[];
    const emails = [
      ...new Set(
        rows
          .flatMap((r) => [
            normalizeEmail(r.contactEmail),
            normalizeEmail(r.customer?.email),
          ])
          .filter((x): x is string => !!x),
      ),
    ];
    const phones = [
      ...new Set(
        rows.flatMap((r) => [
          ...phoneVariants(r.contactPhone),
          ...phoneVariants(r.customer?.phone),
        ]),
      ),
    ];
    const since = new Date(Math.min(...rows.map((r) => r.startedAt.getTime())));
    const or: any[] = [{ idempotencyKey: { in: keys } }];
    if (customerIds.length)
      or.push({ customerId: { in: customerIds }, createdAt: { gt: since } });
    if (emails.length)
      or.push({ customerEmail: { in: emails }, createdAt: { gt: since } }); // exact (lower-case) match; the live per-attempt check is case-insensitive
    if (phones.length)
      or.push({ customerPhone: { in: phones }, createdAt: { gt: since } });
    const orders: OrderLite[] = (
      await db.order.findMany({
        where: { OR: or },
        select: IncompleteCheckoutService.ORDER_SELECT,
        orderBy: { createdAt: 'asc' },
        take: 5000,
      })
    ).map((o: any) => this.toLite(o));
    let done = 0;
    for (const r of rows) {
      const o = pickCompletingOrder(this.identityOf(r), orders);
      if (o && (await this.markCompleted(db, r, o, now))) done++;
    }
    return done;
  }

  private static ATTEMPT_IDENTITY_SELECT = {
    id: true,
    attemptKey: true,
    customerId: true,
    contactEmail: true,
    contactPhone: true,
    startedAt: true,
    redeemedAt: true,
    recoveredFromId: true,
    itemsSnapshot: true,
    customer: { select: { email: true, phone: true } },
  } as const;

  // ------------------------------------------------------------------ scheduler pass (one idempotent unit)

  /** Runs every maintenance step; call it inside a transaction that holds the scheduler's advisory lock. */
  async maintain(db: Db, now = new Date()) {
    const s = await this.settings.get();
    if (!s.enabled) {
      // Recovery is switched off, but DATA MINIMISATION must not depend on a marketing feature flag: finished guest
      // contact details are still scrubbed after the retention period (bounded + idempotent, see scrubFinishedContacts).
      const scrubbed = await this.scrubFinishedContacts(db, now);
      return {
        completed: 0,
        expired: 0,
        eligible: 0,
        scheduled: 0,
        scrubbed,
        enabled: false,
      };
    }
    const completed = await this.completeActive(db, now);
    const expired = await this.expireOld(db, s, now);
    const eligible = await this.markEligible(db, s, now);
    await this.cancelOrphanEmails(db, now);
    const scheduled = await this.scheduleDue(db, s, now);
    const scrubbed = await this.scrubFinishedContacts(db, now);
    return { completed, expired, eligible, scheduled, scrubbed, enabled: true };
  }

  /** Orders placed since: the freshest attempts first (they are the ones that just ordered), plus the oldest ones. */
  async completeActive(db: Db, now: Date): Promise<number> {
    const [recent, oldest] = await Promise.all([
      db.incompleteCheckout.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { lastActivityAt: 'desc' },
        take: MAINTAIN_BATCH,
        select: IncompleteCheckoutService.ATTEMPT_IDENTITY_SELECT,
      }),
      db.incompleteCheckout.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { lastActivityAt: 'asc' },
        take: 200,
        select: IncompleteCheckoutService.ATTEMPT_IDENTITY_SELECT,
      }),
    ]);
    const byId = new Map<string, any>();
    for (const r of [...recent, ...oldest]) byId.set(r.id, r);
    return this.completeRows(db, [...byId.values()], now);
  }

  /** Attempts past their lifetime: a last order check first (an order always wins), then EXPIRED. */
  async expireOld(
    db: Db,
    s: IncompleteCheckoutSettings,
    now: Date,
  ): Promise<number> {
    const cutoff = new Date(now.getTime() - s.attemptExpiryHours * 60 * 60_000);
    const old: any[] = await db.incompleteCheckout.findMany({
      where: { status: 'ACTIVE', startedAt: { lt: cutoff } },
      take: MAINTAIN_BATCH,
      select: IncompleteCheckoutService.ATTEMPT_IDENTITY_SELECT,
    });
    if (old.length === 0) return 0;
    await this.completeRows(db, old, now);
    const res = await db.incompleteCheckout.updateMany({
      where: { id: { in: old.map((r) => r.id) }, status: 'ACTIVE' },
      data: {
        status: 'EXPIRED',
        closedAt: now,
        closedReason: 'expired',
        nextEmailAt: null,
      },
    });
    return res.count as number;
  }

  /** Stamps "eligible" once (the moment the attempt passed the inactivity threshold) and records the funnel event. */
  async markEligible(
    db: Db,
    s: IncompleteCheckoutSettings,
    now: Date,
  ): Promise<number> {
    const cutoff = new Date(now.getTime() - s.inactivityMinutes * 60_000);
    const rows: Array<{ id: string }> = await db.$queryRaw(Prisma.sql`
      UPDATE "incomplete_checkouts" c
      SET "eligibleAt" = c."lastActivityAt" + (${s.inactivityMinutes}::int * interval '1 minute'), "updatedAt" = ${now}
      WHERE c."id" IN (
        SELECT "id" FROM "incomplete_checkouts"
        WHERE "status" = 'ACTIVE' AND "eligibleAt" IS NULL AND "lastActivityAt" <= ${cutoff}
          AND ("customerId" IS NOT NULL OR "contactEmail" IS NOT NULL)
        LIMIT ${MAINTAIN_BATCH})
      RETURNING c."id"`);
    if (rows.length) {
      try {
        await db.incompleteCheckoutEvent.createMany({
          data: rows.map((r) => ({
            checkoutId: r.id,
            type: 'recovery_eligible',
            eventKey: 'recovery_eligible',
          })),
          skipDuplicates: true,
        });
      } catch (err) {
        this.logger.warn(
          `funnel event write failed: ${err instanceof Error ? err.message.slice(0, 120) : 'error'}`,
        );
      }
    }
    return rows.length;
  }

  /** E-mails of a finished attempt that were never started must not go out. */
  async cancelOrphanEmails(db: Db, now: Date) {
    await db.$executeRaw(Prisma.sql`
      UPDATE "incomplete_checkout_emails" e
      SET "status" = 'CANCELLED', "lastError" = 'recovery_closed', "updatedAt" = ${now}
      WHERE e."status" = 'PENDING'
        AND EXISTS (SELECT 1 FROM "incomplete_checkouts" c WHERE c."id" = e."checkoutId" AND c."status" <> 'ACTIVE')`);
  }

  /**
   * Reserves the next e-mail slot for attempts that are due. UNIQUE(checkoutId, sequence) makes it race-proof.
   * NEVER schedules automatically when any e-mail of the attempt FAILED (an unknown outcome may already have been
   * delivered; a plain failure waits for a deliberate admin retry) or after the customer came back through a link.
   */
  async scheduleDue(
    db: Db,
    s: IncompleteCheckoutSettings,
    now: Date,
  ): Promise<number> {
    const due: any[] = await db.incompleteCheckout.findMany({
      where: { status: 'ACTIVE', nextEmailAt: { lte: now } },
      select: {
        id: true,
        emailsSent: true,
        lastActivityAt: true,
        lastEmailAt: true,
        redeemedAt: true,
        emails: { select: { sequence: true, status: true } },
      },
      orderBy: { nextEmailAt: 'asc' },
      take: SCHEDULE_BATCH,
    });
    let created = 0;
    for (const r of due) {
      const stop = () =>
        db.incompleteCheckout.updateMany({
          where: { id: r.id, status: 'ACTIVE' },
          data: { nextEmailAt: null },
        });
      if (r.emails.some((e: any) => e.status === 'FAILED') || r.redeemedAt) {
        await stop();
        continue;
      }
      if (
        r.emails.some(
          (e: any) => e.status === 'PENDING' || e.status === 'SENDING',
        )
      )
        continue; // its result decides what happens next
      const counted = r.emails.filter(
        (e: any) => e.status !== 'CANCELLED',
      ).length;
      if (Math.max(counted, r.emailsSent) >= s.maxEmails) {
        await stop();
        continue;
      }
      if (!isInactive(r.lastActivityAt, now, s)) {
        // active again since this slot was planned: plan from the new activity instead
        await db.incompleteCheckout.updateMany({
          where: { id: r.id, status: 'ACTIVE' },
          data: {
            nextEmailAt: nextDueAfterActivity(
              r.lastActivityAt,
              r.lastEmailAt,
              r.emailsSent,
              s,
            ),
          },
        });
        continue;
      }
      const nextSeq =
        r.emails.reduce((m: number, e: any) => Math.max(m, e.sequence), 0) + 1;
      const res = await db.incompleteCheckoutEmail.createMany({
        data: [
          {
            checkoutId: r.id,
            sequence: nextSeq,
            trigger: 'auto',
            status: 'PENDING',
            nextAttemptAt: now,
          },
        ],
        skipDuplicates: true,
      });
      if (res.count === 1) {
        created++;
        await stop(); // not due again until this e-mail's outcome sets the follow-up time
      }
    }
    return created;
  }

  /** Data minimisation: the contact details of a FINISHED guest attempt are removed after a retention period. */
  async scrubFinishedContacts(db: Db, now: Date): Promise<number> {
    const cutoff = new Date(now.getTime() - SCRUB_AFTER_MS);
    const n = await db.$executeRaw(Prisma.sql`
      UPDATE "incomplete_checkouts" c
      SET "contactEmail" = NULL, "contactPhone" = NULL
      WHERE c."id" IN (
        SELECT "id" FROM "incomplete_checkouts"
        WHERE "status" <> 'ACTIVE' AND "updatedAt" < ${cutoff} AND ("contactEmail" IS NOT NULL OR "contactPhone" IS NOT NULL)
        LIMIT ${SCRUB_BATCH})`);
    return Number(n);
  }

  // ------------------------------------------------------------------ admin: read

  private dateRange(q: {
    dateFrom?: string;
    dateTo?: string;
  }): Prisma.IncompleteCheckoutWhereInput {
    const gte = q.dateFrom ? new Date(q.dateFrom) : undefined;
    const lte = q.dateTo ? new Date(q.dateTo) : undefined;
    if ((gte && isNaN(gte.getTime())) || (lte && isNaN(lte.getTime())))
      throw new BadRequestException('Invalid date range');
    if (lte && /^\d{4}-\d{2}-\d{2}$/.test(String(q.dateTo)))
      lte.setUTCHours(23, 59, 59, 999);
    return gte || lte
      ? { startedAt: { ...(gte ? { gte } : {}), ...(lte ? { lte } : {}) } }
      : {};
  }

  buildWhere(
    q: {
      dateFrom?: string;
      dateTo?: string;
      state?: string;
      stage?: string;
      search?: string;
    },
    cutoff: Date,
  ): Prisma.IncompleteCheckoutWhereInput {
    const and: Prisma.IncompleteCheckoutWhereInput[] = [this.dateRange(q)];
    if (q.state) {
      if (!(FILTER_STATES as readonly string[]).includes(q.state))
        throw new BadRequestException('Invalid state');
      and.push(
        stateFilter(q.state, cutoff) as Prisma.IncompleteCheckoutWhereInput,
      );
    }
    if (q.stage) {
      if (!isStage(q.stage)) throw new BadRequestException('Invalid stage');
      and.push({ stage: q.stage });
    }
    const term = q.search?.trim().slice(0, 100);
    if (term) {
      const digits = term.replace(/\D/g, '');
      and.push({
        OR: [
          { contactEmail: { contains: term.toLowerCase() } },
          ...(digits.length >= 4
            ? [{ contactPhone: { contains: digits } }]
            : []),
          {
            customer: {
              OR: [
                { name: { contains: term, mode: 'insensitive' } },
                { email: { contains: term, mode: 'insensitive' } },
                ...(digits.length >= 4
                  ? [{ phone: { contains: digits } }]
                  : []),
              ],
            },
          },
        ],
      });
    }
    return { AND: and };
  }

  /** The admin-safe shape of one attempt: contact details are MASKED, the attempt key and token hashes never leave the server. */
  private present(r: any, s: IncompleteCheckoutSettings, now: Date) {
    const email = r.customer?.email ?? r.contactEmail ?? null;
    const phone = r.customer?.phone ?? r.contactPhone ?? null;
    const latest = r.emails?.[0] ?? null;
    return {
      id: r.id,
      reference: shortKey(r.attemptKey),
      state: deriveState(
        {
          status: r.status,
          lastActivityAt: r.lastActivityAt,
          emailsSent: r.emailsSent,
          hasEmailChannel: !!(r.customerId || r.contactEmail),
          emails: r.emails ?? [],
        },
        now,
        s,
      ),
      status: r.status,
      stage: r.stage,
      startedAt: r.startedAt,
      lastActivityAt: r.lastActivityAt,
      itemCount: r.itemCount,
      cartValue: r.cartValue,
      items: ((r.itemsSnapshot as SnapshotLine[]) ?? []).map((l) => ({
        name: l.name,
        quantity: l.quantity,
      })),
      customer: r.customerId
        ? { id: r.customerId, name: r.customer?.name ?? null }
        : null,
      contact: {
        kind: r.customerId ? 'customer' : 'guest',
        email: maskEmail(email),
        phone: maskPhone(phone),
      },
      emailsSent: r.emailsSent,
      lastEmailAt: r.lastEmailAt,
      nextEmailAt: r.status === 'ACTIVE' ? r.nextEmailAt : null,
      openedAt: r.openedAt,
      redeemedAt: r.redeemedAt,
      closedReason: r.closedReason,
      completedAt: r.completedAt,
      // current value of the linked order (0 once cancelled / returned / refunded / failed delivery / payment failed or
      // refunded); the value frozen at completion stays as completedValueAtCompletion
      completedValue:
        r.order && r.completedValue != null
          ? countsAsRevenue(r.order)
            ? r.order.total
            : 0
          : r.completedValue,
      completedValueAtCompletion: r.completedValue,
      recoveredAt: r.recoveredAt,
      latestEmail: latest,
    };
  }

  private static LIST_SELECT = {
    id: true,
    attemptKey: true,
    status: true,
    stage: true,
    startedAt: true,
    lastActivityAt: true,
    itemCount: true,
    cartValue: true,
    itemsSnapshot: true,
    customerId: true,
    contactEmail: true,
    contactPhone: true,
    emailsSent: true,
    lastEmailAt: true,
    nextEmailAt: true,
    openedAt: true,
    redeemedAt: true,
    closedReason: true,
    completedAt: true,
    completedValue: true,
    recoveredAt: true,
    order: { select: { status: true, paymentStatus: true, total: true } },
    customer: { select: { name: true, email: true, phone: true } },
    emails: {
      orderBy: { sequence: 'desc' },
      select: {
        id: true,
        sequence: true,
        status: true,
        outcomeUnknown: true,
        sentAt: true,
        lastError: true,
      },
    },
  } as const;

  async list(q: {
    page?: number;
    limit?: number;
    dateFrom?: string;
    dateTo?: string;
    state?: string;
    stage?: string;
    search?: string;
  }) {
    const s = await this.settings.get();
    const now = new Date();
    const limit = Math.min(100, Math.max(1, Math.floor(Number(q.limit)) || 20));
    const page = Math.max(1, Math.floor(Number(q.page)) || 1);
    const where = this.buildWhere(
      q,
      new Date(now.getTime() - s.inactivityMinutes * 60_000),
    );
    const [total, rows] = await Promise.all([
      this.prisma.incompleteCheckout.count({ where }),
      this.prisma.incompleteCheckout.findMany({
        where,
        orderBy: { lastActivityAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        select: IncompleteCheckoutService.LIST_SELECT as any,
      }),
    ]);
    return {
      data: (rows as any[]).map((r) => this.present(r, s, now)),
      meta: {
        total,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(total / limit)),
      },
    };
  }

  async detail(id: string) {
    const s = await this.settings.get();
    const now = new Date();
    const r: any = await this.prisma.incompleteCheckout.findUnique({
      where: { id },
      select: {
        ...(IncompleteCheckoutService.LIST_SELECT as any),
        disabledAt: true,
        eligibleAt: true,
        order: {
          select: {
            id: true,
            orderNumber: true,
            total: true,
            status: true,
            paymentStatus: true,
          },
        },
        // tokenHash is deliberately NOT selected: it never leaves the server
        emails: {
          orderBy: { sequence: 'asc' },
          select: {
            id: true,
            sequence: true,
            trigger: true,
            status: true,
            outcomeUnknown: true,
            attempts: true,
            nextAttemptAt: true,
            sentAt: true,
            lastError: true,
            openedAt: true,
            redeemedAt: true,
            tokenExpiresAt: true,
            createdAt: true,
          },
        },
        events: {
          orderBy: { createdAt: 'asc' },
          select: { type: true, eventKey: true, createdAt: true },
        },
      },
    });
    if (!r) throw new NotFoundException('Checkout not found');
    const base = this.present(
      { ...r, emails: [...r.emails].reverse() },
      s,
      now,
    );
    return {
      ...base,
      disabledAt: r.disabledAt,
      eligibleAt: r.eligibleAt,
      order: r.order,
      emails: r.emails,
      events: r.events,
    };
  }

  async stats(q: { dateFrom?: string; dateTo?: string }) {
    const s = await this.settings.get();
    const now = new Date();
    const range = this.dateRange(q);
    const cutoff = new Date(now.getTime() - s.inactivityMinutes * 60_000);
    const states = [
      'IN_PROGRESS',
      'ELIGIBLE',
      'NO_EMAIL',
      'QUEUED',
      'SENT',
      'FAILED',
      'COMPLETED',
      'EXPIRED',
      'CLOSED',
      'DISABLED',
      'RECOVERED',
    ] as const;
    const emailRange = { checkout: range };
    const [total, emailed, ...counts] = await Promise.all([
      this.prisma.incompleteCheckout.count({ where: range }),
      this.prisma.incompleteCheckout.count({
        where: { AND: [range, { emailsSent: { gt: 0 } }] },
      }),
      ...states.map((st) =>
        this.prisma.incompleteCheckout.count({
          where: {
            AND: [
              range,
              stateFilter(st, cutoff) as Prisma.IncompleteCheckoutWhereInput,
            ],
          },
        }),
      ),
    ]);
    const [
      emailsSent,
      emailsFailed,
      emailsUnknown,
      recoveredAgg,
      completedAgg,
      events,
    ] = await Promise.all([
      this.prisma.incompleteCheckoutEmail.count({
        where: { status: 'SENT', ...emailRange },
      }),
      this.prisma.incompleteCheckoutEmail.count({
        where: { status: 'FAILED', ...emailRange },
      }),
      this.prisma.incompleteCheckoutEmail.count({
        where: { status: 'FAILED', outcomeUnknown: true, ...emailRange },
      }),
      // NET revenue is read LIVE from the linked orders (current status / payment status / total), never from the
      // completedValue snapshot; the attempt's completion/recovery marks stay as history (see recovery-revenue.util.ts)
      this.prisma.order.aggregate({
        where: {
          incompleteCheckout: {
            is: {
              AND: [range, { status: 'COMPLETED', recoveredAt: { not: null } }],
            },
          },
          ...revenueOrderWhere(),
        } as any,
        _sum: { total: true },
      }),
      this.prisma.order.aggregate({
        where: {
          incompleteCheckout: { is: { AND: [range, { status: 'COMPLETED' }] } },
          ...revenueOrderWhere(),
        } as any,
        _sum: { total: true },
      }),
      this.prisma.incompleteCheckoutEvent.groupBy({
        by: ['eventKey'],
        where: { checkout: range },
        _count: { _all: true },
      }),
    ]);
    const byState: Record<string, number> = {};
    states.forEach((st, i) => (byState[st] = counts[i] as number));
    const ev: Record<string, number> = {};
    for (const e of events as any[]) {
      const k = String(e.eventKey);
      ev[k] = (ev[k] ?? 0) + (e._count?._all ?? 0);
      if (k.startsWith('email_sent:'))
        ev.email_sent = (ev.email_sent ?? 0) + (e._count?._all ?? 0);
    }
    const recovered = byState.RECOVERED;
    return {
      totalAttempts: total,
      byState,
      emailsSent,
      emailsFailed,
      emailsUnknownOutcome: emailsUnknown,
      emailedAttempts: emailed,
      recovered,
      // recovered attempts / attempts that were actually e-mailed (attempts nobody contacted cannot be "converted by recovery")
      conversionRate:
        emailed > 0 ? Math.round((recovered / emailed) * 1000) / 10 : 0,
      recoveredValue: Number(recoveredAgg._sum.total ?? 0),
      completedValue: Number(completedAgg._sum.total ?? 0),
      // first-party funnel. link_opened can be inflated by e-mail security scanners; link_redeemed (a real restore) cannot
      funnel: {
        started: ev.started ?? 0,
        contact: ev['stage:CONTACT'] ?? 0,
        shipping: ev['stage:SHIPPING'] ?? 0,
        payment: ev['stage:PAYMENT'] ?? 0,
        placing: ev['stage:PLACING'] ?? 0,
        eligible: ev.recovery_eligible ?? 0,
        emailSent: ev.email_sent ?? 0,
        linkOpened: ev.link_opened ?? 0,
        linkRedeemed: ev.link_redeemed ?? 0,
        recovered: ev.recovered ?? 0,
        orderCompleted: ev.order_completed ?? 0,
      },
    };
  }

  // ------------------------------------------------------------------ admin: actions

  private async note(
    actorId: string,
    action: string,
    entityId: string,
    after?: unknown,
  ) {
    try {
      await this.audit.record({
        actorId,
        action,
        module: 'incomplete_checkouts',
        entityId,
        after,
      });
    } catch (err) {
      this.logger.error(
        `audit log write failed for ${action}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /** Admin "send now": reserves the next e-mail slot (the dispatcher re-checks everything live before sending). */
  async queueManualSend(checkoutId: string, actorId: string) {
    const s = await this.settings.get();
    const now = new Date();
    const r: any = await this.prisma.incompleteCheckout.findUnique({
      where: { id: checkoutId },
      select: {
        id: true,
        status: true,
        emailsSent: true,
        lastActivityAt: true,
        customerId: true,
        contactEmail: true,
        emails: {
          select: { sequence: true, status: true, outcomeUnknown: true },
        },
      },
    });
    if (!r) throw new NotFoundException('Checkout not found');
    const refusal = manualSendRefusal({
      status: r.status,
      emailsSent: r.emailsSent,
      maxEmails: s.maxEmails,
      inFlight: r.emails.some(
        (e: any) => e.status === 'PENDING' || e.status === 'SENDING',
      ),
      unknownOutcome: r.emails.some(
        (e: any) => e.status === 'FAILED' && e.outcomeUnknown === true,
      ),
    });
    if (refusal) throw new ConflictException(refusal);
    // never while the customer is still in checkout (the dispatcher checks again just before sending)
    if (!isInactive(r.lastActivityAt, now, s))
      throw new ConflictException(
        'The customer was active in checkout recently, so no recovery e-mail is sent yet.',
      );
    const owner = this.ownerWhere(r);
    const latest = owner
      ? await this.prisma.incompleteCheckoutEmail.findFirst({
          where: {
            status: 'SENT',
            sentAt: { not: null },
            checkout: owner as any,
          },
          orderBy: { sentAt: 'desc' },
          select: { sentAt: true },
        })
      : null;
    if (cooldownUntil(latest?.sentAt, now, s))
      throw new ConflictException(
        'This customer was e-mailed recently. Wait for the cooldown to pass.',
      );
    const nextSeq =
      r.emails.reduce((m: number, e: any) => Math.max(m, e.sequence), 0) + 1;
    const res = await this.prisma.incompleteCheckoutEmail.createMany({
      data: [
        {
          checkoutId: r.id,
          sequence: nextSeq,
          trigger: 'manual',
          status: 'PENDING',
          nextAttemptAt: now,
        },
      ],
      skipDuplicates: true,
    });
    // UNIQUE(checkoutId, sequence): a double click / a scheduler slot taken a moment ago creates nothing
    if (res.count === 0)
      throw new ConflictException(
        'A recovery e-mail was just queued for this checkout, or another one may already have been delivered. Refresh and check its history.',
      );
    await this.prisma.incompleteCheckout.updateMany({
      where: { id: r.id, status: 'ACTIVE' },
      data: { nextEmailAt: null },
    });
    await this.note(actorId, 'incomplete_checkout.send_recovery', r.id, {
      sequence: nextSeq,
    });
    return { queued: true, sequence: nextSeq };
  }

  /**
   * Retry a FAILED e-mail whose message was definitely NOT delivered: the same row goes back to PENDING (conditional, so
   * it cannot be doubled). An e-mail whose delivery outcome is UNKNOWN is refused here and in the database condition:
   * re-sending it could deliver the same e-mail twice. A retry also never runs next to another message of the attempt.
   */
  async retryEmail(emailId: string, actorId: string) {
    const e: any = await this.prisma.incompleteCheckoutEmail.findUnique({
      where: { id: emailId },
      select: {
        id: true,
        checkoutId: true,
        status: true,
        outcomeUnknown: true,
        checkout: {
          select: {
            status: true,
            emails: {
              where: { id: { not: emailId } },
              select: { status: true, outcomeUnknown: true },
            },
          },
        },
      },
    });
    if (!e) throw new NotFoundException('Recovery e-mail not found');
    if (e.outcomeUnknown)
      throw new ConflictException(
        'This e-mail may already have been delivered (its outcome is unknown), so it cannot be retried.',
      );
    if (e.checkout.status !== 'ACTIVE')
      throw new ConflictException(
        'This checkout is no longer a recovery candidate, so the e-mail cannot be retried.',
      );
    const others: Array<{ status: string; outcomeUnknown: boolean }> =
      e.checkout.emails ?? [];
    if (others.some((o) => o.status === 'PENDING' || o.status === 'SENDING'))
      throw new ConflictException(
        'Another recovery e-mail for this checkout is already queued or being sent, so this one cannot be retried now.',
      );
    if (others.some((o) => o.status === 'FAILED' && o.outcomeUnknown === true))
      throw new ConflictException(
        'Another e-mail for this checkout may already have been delivered (its outcome is unknown), so this one cannot be retried.',
      );
    // The whole blocking rule (PENDING / SENDING / FAILED+outcomeUnknown siblings) is repeated in the conditional UPDATE
    // (same shared definition as Phase 10A), so a STALE pre-read above can never allow a retry. The database enforces it
    // too (partial unique index incomplete_checkout_emails_one_blocking_per_checkout): a sibling that became blocking
    // after this statement's snapshot makes the UPDATE fail with a unique violation, reported as a 409.
    let r: { count: number };
    try {
      r = await this.prisma.incompleteCheckoutEmail.updateMany({
        where: {
          id: e.id,
          status: 'FAILED',
          outcomeUnknown: false,
          checkout: {
            status: 'ACTIVE',
            emails: {
              none: { id: { not: e.id }, ...blockingEmailWhere() },
            },
          },
        } as any,
        data: {
          status: 'PENDING',
          attempts: 0,
          nextAttemptAt: new Date(),
          lastError: null,
          claimToken: null,
          claimedAt: null,
          leaseExpiresAt: null,
          sendStartedAt: null,
        },
      });
    } catch (err) {
      throw mapSlotConflict(err);
    }
    if (r.count === 0)
      throw new ConflictException(
        'Only a failed e-mail that was not delivered can be retried (it may already have been retried).',
      );
    await this.note(actorId, 'incomplete_checkout.retry_email', e.checkoutId, {
      emailId: e.id,
    });
    return { retried: true };
  }

  /** Stops recovery for an attempt for good. Never marks anything as completed or recovered. */
  async disable(checkoutId: string, actorId: string) {
    const now = new Date();
    const r = await this.prisma.incompleteCheckout.updateMany({
      where: { id: checkoutId, status: 'ACTIVE' },
      data: {
        status: 'DISABLED',
        disabledAt: now,
        disabledById: actorId,
        closedAt: now,
        closedReason: 'disabled_by_admin',
        nextEmailAt: null,
      },
    });
    if (r.count === 0) {
      const exists = await this.prisma.incompleteCheckout.findUnique({
        where: { id: checkoutId },
        select: { status: true },
      });
      if (!exists) throw new NotFoundException('Checkout not found');
      if (exists.status === 'DISABLED') return { disabled: true };
      throw new ConflictException('Only an active checkout can be disabled.');
    }
    await this.prisma.incompleteCheckoutEmail.updateMany({
      where: { checkoutId, status: 'PENDING' },
      data: { status: 'CANCELLED', lastError: 'disabled_by_admin' },
    });
    await this.note(actorId, 'incomplete_checkout.disable', checkoutId);
    return { disabled: true };
  }

  // ------------------------------------------------------------------ public: recovery link

  private async findByToken(token: unknown) {
    if (!isPlausibleToken(token)) return null;
    return this.prisma.incompleteCheckoutEmail.findUnique({
      where: { tokenHash: hashRecoveryToken(token) },
      select: {
        id: true,
        status: true,
        tokenExpiresAt: true,
        redeemedAt: true,
        openedAt: true,
        checkout: {
          select: {
            id: true,
            status: true,
            customerId: true,
            openedAt: true,
            itemsSnapshot: true,
            deliveryZoneId: true,
            couponCode: true,
          },
        },
      },
    });
  }

  private linkProblem(e: {
    status: string;
    tokenExpiresAt: Date | null;
    redeemedAt: Date | null;
    checkout: { status: string };
  }): string | null {
    if (e.status !== 'SENT') return 'invalid';
    // claimed already: still usable by its owner for a short while (redeem() answers the retry), then it is used up
    if (e.redeemedAt && Date.now() - e.redeemedAt.getTime() > REDEEM_RETRY_MS)
      return 'used';
    if (!e.tokenExpiresAt || e.tokenExpiresAt.getTime() <= Date.now())
      return 'expired';
    if (e.checkout.status !== 'ACTIVE') return 'unavailable';
    return null;
  }

  /**
   * What a link looks like to the page: valid or not, and whether signing in is needed. Records the first OPEN. An open is
   * a weak signal: e-mail security scanners and link previewers fetch links too, so it is shown to admins as "link opened",
   * never as proof that the customer looked at it (a real restore is recorded separately by redeem()).
   */
  async peek(
    token: unknown,
  ): Promise<{ valid: boolean; reason?: string; requiresSignIn?: boolean }> {
    const e = await this.findByToken(token);
    // identical answer for "unknown" and "wrong shape": a probe learns nothing
    if (!e) return { valid: false, reason: 'invalid' };
    const bad = this.linkProblem(e);
    if (bad) return { valid: false, reason: bad };
    const now = new Date();
    const first = await this.prisma.incompleteCheckoutEmail.updateMany({
      where: { id: e.id, openedAt: null },
      data: { openedAt: now },
    });
    await this.prisma.incompleteCheckout.updateMany({
      where: { id: e.checkout.id, openedAt: null },
      data: { openedAt: now },
    });
    if (first.count === 1)
      await this.recordEvents(this.prisma, e.checkout.id, [
        { type: 'link_opened', key: 'link_opened' },
      ]);
    return { valid: true, requiresSignIn: !!e.checkout.customerId };
  }

  /**
   * Restores a checkout from a link. The caller's identity comes from their verified JWT when there is one, never from the
   * request. OWNERSHIP: an attempt of a signed-in customer can only be restored by that customer (anyone else gets the same
   * 404 as for an unknown link, so nothing about whose checkout it is can be learned); a guest attempt is proven by
   * possession of the token (it was mailed to the guest's own e-mail) and returns product lines only, no personal data.
   *
   * AVAILABILITY is checked BEFORE the link is spent: if nothing in the checkout can be bought any more the customer gets a
   * clear error and the link stays usable. Prices, stock, delivery charge and coupon are recomputed by the server now.
   *
   * ATOMIC and SINGLE USE: the claim is ONE conditional UPDATE (e-mail still SENT, token unused and unexpired, attempt still
   * ACTIVE and owned by this caller) under the attempt's row lock, so it serialises with disable / completion / expiry.
   * The same owner may repeat the call for REDEEM_RETRY_MS (their first response may have been lost); that claims nothing new.
   */
  async redeem(token: unknown, user?: { id: string; role?: string } | null) {
    const e = await this.findByToken(token);
    if (!e) throw new NotFoundException('This recovery link is not valid.');
    const userId = user?.id && user.role === 'CUSTOMER' ? user.id : null;
    if (e.checkout.customerId && e.checkout.customerId !== userId)
      throw new NotFoundException('This recovery link is not valid.');

    const snap = (e.checkout.itemsSnapshot as unknown as SnapshotLine[]) ?? [];
    const items = await this.revalidate(snap);
    if (!items.some((l) => l.available)) {
      // nothing can be restored: say so clearly and keep the link usable; no order, cart or other state is created
      throw new GoneException({
        code: 'ITEMS_UNAVAILABLE',
        message: 'The items in this checkout are no longer available.',
        items: items.map((l) => ({ name: l.name, reason: 'reason' in l ? l.reason : undefined })),
      });
    }

    const now = new Date();
    const verdict = await this.prisma.$transaction(async (tx: any) => {
      await tx.$queryRaw(
        Prisma.sql`SELECT "id" FROM "incomplete_checkouts" WHERE "id" = ${e.checkout.id} FOR UPDATE`,
      );
      const ownerFilter = e.checkout.customerId
        ? { customerId: e.checkout.customerId }
        : { customerId: null };
      const claimed = await tx.incompleteCheckoutEmail.updateMany({
        where: {
          id: e.id,
          status: 'SENT',
          redeemedAt: null,
          tokenExpiresAt: { gt: now },
          checkout: { id: e.checkout.id, status: 'ACTIVE', ...ownerFilter },
        },
        data: { redeemedAt: now },
      });
      if (claimed.count === 1) {
        await tx.incompleteCheckout.updateMany({
          where: { id: e.checkout.id, status: 'ACTIVE', redeemedAt: null },
          data: { redeemedAt: now, nextEmailAt: null },
        });
        return 'claimed' as const;
      }
      const f = await tx.incompleteCheckoutEmail.findUnique({
        where: { id: e.id },
        select: {
          status: true,
          redeemedAt: true,
          tokenExpiresAt: true,
          checkout: { select: { status: true, customerId: true } },
        },
      });
      if (
        !f ||
        (f.checkout.customerId ?? null) !== (e.checkout.customerId ?? null) ||
        f.status !== 'SENT'
      )
        return 'invalid' as const;
      if (!f.tokenExpiresAt || f.tokenExpiresAt.getTime() <= now.getTime())
        return 'expired' as const;
      if (f.checkout.status !== 'ACTIVE') return 'unavailable' as const;
      if (f.redeemedAt)
        return now.getTime() - f.redeemedAt.getTime() <= REDEEM_RETRY_MS
          ? ('retry' as const)
          : ('used' as const);
      return 'unavailable' as const;
    });
    if (verdict === 'invalid')
      throw new NotFoundException('This recovery link is not valid.');
    if (verdict === 'expired')
      throw new GoneException('This recovery link has expired.');
    if (verdict === 'used')
      throw new GoneException(
        'This recovery link was already used. Your items may already be in your cart.',
      );
    if (verdict === 'unavailable')
      throw new GoneException('This recovery link is no longer available.');
    if (verdict === 'claimed')
      await this.recordEvents(this.prisma, e.checkout.id, [
        { type: 'link_redeemed', key: 'link_redeemed' },
      ]);

    const restorable = items.filter((l) => l.available);
    const quote = await this.requote(
      restorable as any[],
      e.checkout.deliveryZoneId,
      e.checkout.couponCode,
    );
    return {
      items,
      retried: verdict === 'retry',
      deliveryZoneId: e.checkout.deliveryZoneId ?? null,
      ...quote,
    };
  }

  /**
   * Totals from the SAME pipeline that prices a real order (OrdersService.quote): delivery charge, platform fee and coupon
   * are recomputed now. A coupon that no longer applies is dropped and reported, never silently kept. If the zone is gone or
   * the cart cannot be priced, there is no quote and checkout prices it again when the customer picks the area.
   */
  private async requote(
    lines: Array<{
      productId: string;
      productVariationId: string | null;
      quantity: number;
    }>,
    zoneId: string | null,
    coupon: string | null,
  ) {
    const items = lines.map((l) => ({
      productId: l.productId,
      ...(l.productVariationId
        ? { productVariationId: l.productVariationId }
        : {}),
      quantity: l.quantity,
    }));
    if (!zoneId)
      return {
        quote: null,
        coupon: coupon
          ? { code: coupon, applied: false, reason: 'select_area' }
          : null,
      };
    const attempt = (couponCode?: string) =>
      this.orders.quote({
        items,
        deliveryZoneId: zoneId,
        ...(couponCode ? { couponCode } : {}),
      } as any);
    try {
      const quote = await attempt(coupon ?? undefined);
      return { quote, coupon: coupon ? { code: coupon, applied: true } : null };
    } catch {
      if (coupon) {
        try {
          return {
            quote: await attempt(),
            coupon: { code: coupon, applied: false, reason: 'no_longer_valid' },
          };
        } catch {
          /* fall through */
        }
      }
      return {
        quote: null,
        coupon: coupon
          ? { code: coupon, applied: false, reason: 'no_longer_valid' }
          : null,
      };
    }
  }
}
