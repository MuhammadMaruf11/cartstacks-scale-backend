/* eslint-disable @typescript-eslint/only-throw-error */
/* eslint-disable @typescript-eslint/no-unnecessary-type-assertion */
/* eslint-disable @typescript-eslint/no-unsafe-call */
/* eslint-disable @typescript-eslint/no-unused-vars */
/* eslint-disable @typescript-eslint/no-unsafe-argument */
/* eslint-disable @typescript-eslint/restrict-template-expressions */
/* eslint-disable @typescript-eslint/no-unsafe-return */
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import { assertNotHistoricalOrder } from './order-historical.guard';
import { BIKUBUY_PLATFORM_KEY, cleanPlatformName, normalizePlatformKey, withOrderIdentity } from './platform/order-platform.util';
import { diffFields, DETAIL_FIELDS, redactAuditEvent } from './order-audit.util';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { ProductLiveService } from '../products/product-live.service';
import {
  OrderStatus,
  PaymentStatus,
  CouponDiscountScope,
  Prisma,
} from '@prisma/client';
import { CreateOrderDto } from './dto/create-orders.dto';
import { UpdateOrderDto } from './dto/update-orders.dto';
import {
  quoteDeliveryCharge,
  totalWeightKg,
} from '../delivery-charge/delivery-charge.util';
import { computeCodFee, codFeeApplies, feeAfterItemEdit, paymentMethodFeeSnapshot, FEE_KIND_COD, FEE_KIND_PLATFORM, EDITABLE_PAYMENT_METHODS } from './cod-fee.util';
import { QuoteOrderDto } from './dto/quote-order.dto';
import { CustomerCouponService } from '../coupons/customer-coupon.service';
import {
  allocateOrderNumber,
  resolveOrderStoreId,
} from './numbering/order-number.db';
import { OrderNumberCollisionError } from './numbering/order-number.util';
import {
  resolveEffectivePrice,
  activePromotionsInclude,
} from '../../common/utils/pricing.util';
import { EXCLUDED_FROM_SALES } from './order-reporting.constants';
import { orderKindWhere, type OrderKind } from './crud/order-crud.util';
import { orderEmailJob } from '../../jobs/order-email-job';
import { sanitizeJobError } from '../../jobs/job-errors';
import { isIdempotencyKeyViolation, itemsSignature, normalizeIdempotencyKey } from './checkout-idempotency.util';
import { isEligibleAnalyticsAttribution } from './analytics-attribution.util';
import { normalizeTrackingSettings, VISITOR_TRACKING_SETTING_KEY } from '../analytics/visitor-tracking/visitor-tracking.policy';

export { itemsSignature, isIdempotencyKeyViolation };
import { JobsService } from '../../jobs/jobs.service';
import { PermissionsService } from '../rbac/permissions.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { AdminCreateOrderDto } from './dto/admin-create-order.dto';
import { UpdateOrderItemsDto } from './dto/update-order-items.dto';
import { Role, OrderSource } from '@prisma/client';
import { discountOnSubtotal, roundAmount } from '../../common/utils/price-calc.util';
import { STATUS_PERMISSION } from './order-status-permission';
import {
  buildOverrideEventMetadata,
  buildProcessingOverrideState,
  decideProcessingOverride,
  invoiceBlocksItemsEdit,
  isOverrideWindowOpen,
  itemsEditStatusGate,
  PROCESSING_OVERRIDE_EVENT_NOTE,
  type ProcessingOverrideState,
} from './order-processing-override.util';
import {
  buildItemSnapshotFields,
  buildOrderSnapshotFields,
  recordOrderEvent,
} from './order-foundation.util';
import { buildOrderAddressSnapshot, classifyCodDeliveryCategory, validateAddressSelection } from '../../common/bd-address/bd-address.util';
import { buildVariantLabel } from '../attributes/attribute-engine.util';
import {
  buildEditOperationKey,
  buildOrderEventDedupeKey,
  buildStatusOperationKey,
  sumUnitsByVariation,
  isStockNeutralOrder,
  planOrderStockDelta,
} from './order-stock-delta.util';
import { applyOrderStockMoves, deductStockForNewOrder, deductStockForReopen, InsufficientStockError, restoreStockForStatusChange, totalUnitsMoved } from './order-stock.tx';
import {
  ALLOWED_STATUS_TRANSITIONS,
  compareVariationIds,
  stockEffectOfStatusChange,
} from './order-stock-policy.util';
import { changedDetailFields, diffOrderLines, staffActor } from './order-history.util';
import { mergeOrderHistory } from './order-history-merge.util';
import { orderDeleteBlocker } from './bulk-actions/order-bulk-actions.util';
import { applyOrderLevelPaymentStatus } from '../payments/payment-ledger.tx';
import {
  receiptBlockedMessage,
  summarisePayments,
} from '../payments/payment-ledger.util';
import { manualInitialPaymentError, resolveManualInitialPaymentAmount } from './manual-initial-payment.util';
import { buildInvoiceSnapshot } from '../invoices/invoice-snapshot.util';
import { loadInvoiceBusiness } from '../invoices/invoice-business-loader';
import { getSeller } from '../../config/seller.config';
import { couponPhoneMatches } from '../coupons/coupon-phone.util';
import { issueInvoiceOnce } from '../invoices/invoice-issue.core';
import { invoiceIssuedAudit } from '../invoices/invoice-audit.util';
import type { InvoiceIssueVia } from '../invoices/invoice-audit.util';

// V1 is Cash on Delivery only. Every order records exactly this gateway value
// in the Payment model, whatever label the client sent, so storefront and
// admin-created orders look identical to reports, invoices and filters.
export const COD_GATEWAY = 'cod';

// Hard upper bound for list pages — keeps every admin list query bounded.
export const MAX_PAGE_SIZE = 100;

interface CreateOrderOptions {
  // Approximate IP-based origin captured by the controller (see OrderOriginService).
  // Informational only; absent for admin-created orders.
  origin?: {
    originIpMasked: string | null;
    originCountry: string | null;
    originRegion: string | null;
    originCity: string | null;
    originGeoSource: 'header' | 'lookup' | null;
    originGeoAt: Date | null;
  };
  // Set only by the admin create path (verified JWT of the creating admin).
  createdById?: string;
  // Run the full real pipeline (validation, pricing, coupon, delivery, stock
  // checks) and then roll everything back, returning the computed figures.
  // Used by the admin "review" step so the preview can never disagree with
  // what confirming will actually create.
  dryRun?: boolean;
  // Storefront checkout preview (see quote()). Implies dryRun. Customer
  // details are not known yet, so the phone-bound coupon check — which the real
  // order still enforces — is skipped when no phone was supplied.
  quote?: boolean;
  // Public storefront create/quote must carry a complete server-verifiable delivery location.
  requireDeliveryLocation?: boolean;
  // Sales channel. Omitted = the Bikubuy storefront.
  source?: NormalizedOrderSource;
  // Order numbering. `manual` = externally supplied number (admin only); `storeId` = requested shop
  // (validated against the cart's products). Omitted = generated number of the resolved shop.
  numbering?: {
    manual?: string | null;
    storeId?: string | null;
    strictStore?: boolean;
  };
  // Admin manual orders only (validated by createAsAdmin).
  initialStatus?: OrderStatus;
  paymentStatus?: PaymentStatus;
  paymentAmount?: number;
}

interface CampaignDemand {
  campaignId: string;
  productId: string;
  productName: string;
  limit: number;
  quantity: number;
}

// Thrown at the end of a dry run to abort (roll back) the transaction while
// carrying the preview out of it.
class DryRunPreview {
  constructor(public readonly preview: unknown) {}
}

// Thrown INSIDE the order transaction when the UNIQUE idempotency key was already committed by a concurrent request
// (double click / parallel retry). Rolls this attempt back completely (no order, no stock change) and tells create() to
// return the ORIGINAL order instead of failing or creating another.
class IdempotentReplayError extends Error {
  constructor() {
    super('idempotency key already used by a committed order');
  }
}

const ORDER_INCLUDE = {
  items: {
    include: { product: { select: { id: true, name: true, thumbnail: true } } },
  },
  coupon: {
    select: { id: true, code: true, discountType: true, discountValue: true },
  },
  // P6: unordered, so `payments[0]` ("latest payment", used by
  // updatePaymentStatus) was whichever row Postgres returned first.
  payments: { orderBy: { createdAt: 'desc' as const } },
  invoice: true,
};

// Which statuses an order may move to next. Terminal statuses have no exits.
// Deliberately more permissive than a one-way pipeline: real small-business
// order handling needs to correct mistakes (an order marked Shipped too
// early, a Cancelled order that shouldn't have been, etc.), not just move
// forward. Still bounded — not every transition is allowed, just enough to
// fix realistic mistakes without letting an order jump to a nonsensical
// state (e.g. PENDING straight to COMPLETED).
//
// COMPLETED, RETURNED, REFUNDED and FAILED_DELIVERY are the four final
// outcomes (COMPLETED is displayed to users as "Delivered" — see
// STATUS_TO_LABEL on the frontend; this is a display-only rename, the
// database/API value is unchanged). Once an order reaches any of them, the
// *only* allowed next step is back to PROCESSING — never directly to
// another final outcome, and never to an in-between shipping state
// (Shipped, Cancelled, etc.). Reopening always restarts the normal
// processing/delivery lifecycle from PROCESSING rather than resuming
// partway through it. CANCELLED is not one of these four — it keeps its
// existing, separate CANCELLED -> PENDING recovery path, unchanged.
// 11EC-A: the table itself (edges and per-edge comments, unchanged) now lives in order-stock-policy.util.ts, next to the
// stock rules that depend on it, so both are verified together by one pure test.
const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = ALLOWED_STATUS_TRANSITIONS;

// Restocking happens when an order that had already reserved stock is
// cancelled, physically returned, or a delivery attempt fails — in every
// case the product goes back to the seller instead of staying with the
// customer, so the deducted stock must become available again. (REFUNDED
// deliberately isn't here: it's only reachable from PROCESSING (see
// ALLOWED_TRANSITIONS above) — a refund decided on without re-shipping —
// so it must NOT auto-restock. If an order was previously RETURNED or hit
// FAILED_DELIVERY, stock was already restored at that step before the
// order could reach PROCESSING again.)
// Granular permission required to move an order INTO each status (anything not
// listed is ordinary lifecycle progress → orders.process).
// STATUS_PERMISSION now lives in ./order-status-permission (P7) so the bulk path
// uses the exact same map without importing this whole service.

// 11EC-A: the CANCELLED / RETURNED / FAILED_DELIVERY list (formerly RESTOCK_ON here and, identically, DESTOCK_ON_REVERSAL)
// is STOCK_RELEASED_STATUSES in order-stock-policy.util.ts: the statuses in which an order's units are back in inventory.
// What a status change does to stock is decided by stockEffectOfStatusChange(from, to) — see that file for the rules.

// ORDER PROCESSING PERMISSION (RBAC foundation phase, section 7) — "a
// normal staff member must not be allowed to manually move an order from
// arbitrary [terminal] status back to PROCESSING [or, for Cancelled, back
// to Pending — see below] unless they have an explicit privileged
// permission (orders.force_process)". This is every transition in
// ALLOWED_TRANSITIONS above whose *origin* is one of bikubuy's five
// terminal/final order states. Deliberately broader than STOCK_RELEASED_STATUSES
// below: this is a business-rule gate on "reopening a final outcome" full
// stop, not an inventory-reversal gate, so it also covers the two terminal
// exits that don't touch stock at all (COMPLETED/REFUNDED -> PROCESSING).
// CANCELLED's own single exit is to PENDING, not PROCESSING (see the
// comment on ALLOWED_TRANSITIONS.CANCELLED above for why this codebase
// routes it there instead) — that transition is the direct analog here and
// is gated the same way.
const SENSITIVE_REOPEN_TRANSITIONS: Array<{
  from: OrderStatus;
  to: OrderStatus;
}> = [
  { from: OrderStatus.CANCELLED, to: OrderStatus.PENDING },
  { from: OrderStatus.RETURNED, to: OrderStatus.PROCESSING },
  { from: OrderStatus.REFUNDED, to: OrderStatus.PROCESSING },
  { from: OrderStatus.FAILED_DELIVERY, to: OrderStatus.PROCESSING },
  { from: OrderStatus.COMPLETED, to: OrderStatus.PROCESSING },
];

// Statuses that carry an issued invoice. The invoice is created the FIRST time
// an order reaches CONFIRMED (inside the status-change transaction) and reused
// by every later status change — so later steps never create another one.
// CANCELLED / PENDING / the negative outcomes never create an invoice.
interface IssuedInvoiceNote {
  invoice: { id: string; orderId: string; invoiceNumber: string };
  orderNumber: string | null;
  total: unknown;
}

const INVOICE_ISSUE_ON: OrderStatus[] = [
  OrderStatus.CONFIRMED,
  OrderStatus.PROCESSING,
  OrderStatus.READY_TO_SHIP,
  OrderStatus.SHIPPED,
  OrderStatus.COMPLETED,
];

// Initial statuses an authorised admin may give a manually created order.
// Anything further along has to be reached through the normal, validated
// status transitions (and their stock / permission / audit side effects).
const MANUAL_INITIAL_STATUSES: OrderStatus[] = [
  OrderStatus.PENDING,
  OrderStatus.CONFIRMED,
];
const MANUAL_PAYMENT_STATUSES: PaymentStatus[] = [
  PaymentStatus.UNPAID,
  PaymentStatus.PARTIALLY_PAID,
  PaymentStatus.PAID,
];

export interface NormalizedOrderSource {
  sourcePlatform: OrderSource;
  sourceName: string | null;
  sourceUrl: string | null;
}

// Validates + normalises a sales-channel record. Pure (no I/O) so it can be
// unit tested. WEBSITE / OTHER need a name; a URL is always optional but, when
// given, must be a well-formed http(s) URL (stored normalised).
export function normalizeOrderSource(input: {
  sourcePlatform?: OrderSource | null;
  sourceName?: string | null;
  sourceUrl?: string | null;
}): NormalizedOrderSource {
  const platform = input.sourcePlatform;
  if (!platform || !Object.values(OrderSource).includes(platform)) {
    throw new BadRequestException('Select the sales platform for this order');
  }
  const name = (input.sourceName ?? '').replace(/\s+/g, ' ').trim();
  if (name.length > 80) {
    throw new BadRequestException(
      'Platform name must be 80 characters or fewer',
    );
  }
  if (
    (platform === OrderSource.WEBSITE || platform === OrderSource.OTHER) &&
    !name
  ) {
    throw new BadRequestException(
      'Enter the platform name for this sales channel',
    );
  }
  let url: string | null = null;
  const rawUrl = (input.sourceUrl ?? '').trim();
  if (rawUrl) {
    if (rawUrl.length > 500)
      throw new BadRequestException('Platform link is too long');
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new BadRequestException(
        'Platform link must be a valid URL (including https://)',
      );
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new BadRequestException(
        'Platform link must start with http:// or https://',
      );
    }
    url = parsed.href;
  }
  return {
    sourcePlatform: platform,
    // The Bikubuy storefront needs no custom name.
    sourceName: platform === OrderSource.BIKUBUY ? null : name || null,
    sourceUrl: url,
  };
}

// Payment fields a customer may see. Everything else on a Payment row is internal:
// the admin who recorded it, the free-text reason, the idempotency key, the
// platform-fee allocation of a refund, the source and the raw gateway response.
const CUSTOMER_PAYMENT_FIELDS = [
  'id',
  'gateway',
  'amount',
  'status',
  'createdAt',
] as const;

// Admin-only metadata must never reach the customer-facing API.
export function toCustomerView<T extends Record<string, any>>(order: T): T {
  if (!order) return order;
  const {
    createdById: _c,
    originIpMasked: _o1,
    originCountry: _o2,
    originRegion: _o3,
    originCity: _o4,
    originGeoSource: _o5,
    originGeoAt: _o6,
    failedDeliveryStatus: _f1,
    failedDeliveryUpdatedAt: _f2,
    sourcePlatform: _p,
    sourceName: _n,
    sourceUrl: _u,
    importSource: _i1,
    externalOrderId: _i2,
    importBatchId: _i3,
    importRowId: _i4,
    externalStatus: _i5,
    externalPaymentStatus: _i6,
    importedAt: _i7,
    ...rest
  } = order as any;
  if (Array.isArray(rest.payments)) {
    rest.payments = rest.payments.map((p: Record<string, unknown>) =>
      Object.fromEntries(
        CUSTOMER_PAYMENT_FIELDS.filter((k) => k in p).map((k) => [k, p[k]]),
      ),
    );
  }
  if (rest.invoice) {
    rest.invoice = {
      id: rest.invoice.id,
      invoiceNumber: rest.invoice.invoiceNumber,
      createdAt: rest.invoice.createdAt,
    };
  }
  return rest as T;
}

// Public order numbers are allocated per shop (see ./numbering/order-number.db.ts): each shop has its own
// prefix + counter, orders without a single shop keep the original global counter/prefix, and manual
// (external) numbers are validated, preserved as typed and checked for duplicates. Existing order
// numbers are never touched.

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly customerCoupons: CustomerCouponService,
    // CUSTOMER ORDER EMAILS (see latest audit, item 10) — reuses the
    // existing "email" BullMQ queue (already used by NewsletterProcessor;
    // see QueueModule's own comment, which specifically anticipated "order
    // confirmation emails" living here) rather than sending inline or
    // standing up a second queue/email system.
    private readonly jobs: JobsService,
    // ORDER PROCESSING PERMISSION (RBAC foundation phase, section 7) — used
    // only by the reopen-to-PROCESSING check inside updateStatus() below.
    private readonly permissions: PermissionsService,
    // LIVE STOCK (Prompt 3.5) — tells open storefront product pages that an
    // order changed their stock. Only ever called AFTER the stock transaction
    // committed (see refreshProductsAfterStockChange below).
    private readonly productLive: ProductLiveService,
    // Audit trail for important admin actions (best-effort, see audit()).
    private readonly auditLog: AuditLogService,
  ) {}

  // Best-effort audit write: the audited action has already committed, so a
  // logging failure must never fail or roll back the order operation. Only
  // ids/status values are logged — no customer PII.
  private async audit(entry: {
    actorId?: string | null;
    action: string;
    entityId: string;
    before?: unknown;
    after?: unknown;
  }) {
    if (!this.auditLog) return;
    try {
      await this.auditLog.record({
        actorId: entry.actorId ?? null,
        action: entry.action,
        module: 'orders',
        entityId: entry.entityId,
        before: entry.before,
        after: entry.after,
      });
    } catch (err) {
      this.logger.warn(
        `Failed to write audit log (${entry.action}) for order ${entry.entityId}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  // Order creation/status changes deduct or restore Inventory.quantity
  // directly (see create() and updateStatus() below) — that DB write was
  // already correct. What was missing: ProductsService.findOne() caches the
  // full product (including each variation's inventory.quantity) under
  // `product:<id>` / `product:<slug>` for 300s, and nothing here ever
  // invalidated it, so the storefront/product-detail page could keep
  // showing pre-order stock for up to 5 minutes after every purchase,
  // cancellation, or return — independent of (and in addition to) whatever
  // Redis invalidation InventoryService/ProductsService already do.
  //
  // LIVE STOCK (Prompt 3.5): every order flow that moves Inventory.quantity —
  // order creation (deduct), cancel / fail / return / refund (restock) and
  // reopening a restocked order (re-deduct) — calls THIS after its transaction
  // has COMMITTED. It (1) clears the affected products' cached payloads and
  // (2) publishes exactly one live event per affected product id, so open
  // product pages re-read the new `Inventory.quantity` (see ProductLiveService:
  // the event only says "this product changed"; nothing is calculated here).
  //
  // Contract / safety:
  //   • Call sites run it only after `await prisma.$transaction(...)` resolved
  //     (create(): in the `.then()` of the transaction promise; updateStatus():
  //     after the awaited transaction). A transaction that throws/rolls back
  //     never reaches it, so no success event is ever published for rolled-back
  //     stock.
  //   • Best-effort: the order is already committed, so a Redis or lookup
  //     failure here is logged and must never fail/roll back the customer's
  //     order or the admin's status change.
  //   • Caches are cleared BEFORE the event is published, so the refetch the
  //     event triggers cannot read a stale cached product.
  // 11EK: public so OrderCrudService can refresh product caches after a third-party -> website conversion deducts stock.
  async refreshProductsAfterStockChange(
    productVariationIds: (string | null | undefined)[],
  ) {
    const ids = [
      ...new Set(productVariationIds.filter((id): id is string => !!id)),
    ];
    if (!ids.length) return;

    let products: { id: string; slug: string }[] = [];
    try {
      const variations = await this.prisma.productVariation.findMany({
        where: { id: { in: ids } },
        select: { product: { select: { id: true, slug: true } } },
      });
      // one entry per product, however many of its variations were touched
      products = [
        ...new Map(variations.map((v) => [v.product.id, v.product])).values(),
      ];
    } catch (err) {
      this.logger.warn(
        `Could not resolve products for live stock refresh: ${err instanceof Error ? err.message : err}`,
      );
      return;
    }

    try {
      const keys = new Set<string>();
      for (const p of products) {
        keys.add(`product:${p.id}`);
        keys.add(`product:${p.slug}`);
        // PUBLIC PRODUCT CACHE INVALIDATION (FINAL V1 POLISH PASS, section 8)
        // — ProductsService.findOnePublic() caches the public projection under
        // its own `product:public:<id|slug>` keys, separate from the admin
        // `product:<id|slug>` keys.
        keys.add(`product:public:${p.id}`);
        keys.add(`product:public:${p.slug}`);
      }
      await Promise.all([...keys].map((key) => this.redis.del(key)));
    } catch (err) {
      this.logger.warn(
        `Product cache invalidation after stock change failed: ${err instanceof Error ? err.message : err}`,
      );
    }

    // One live update per affected product (even if the cache step failed —
    // clients re-read the product, and the TTL bounds any stale entry).
    for (const p of products) this.productLive.publish(p.id);
  }

  // Reads the admin's "Duplicate Order Block" setting and rejects the order
  // if this phone number has placed too many orders too recently. IP-based
  // blocking (blockByIp) is saved by the admin form but not enforced here —
  // this API has no reliable client-IP capture in its current request
  // pipeline (no trusted proxy header configuration), so honoring it would
  // risk blocking legitimate shared-IP customers on bad data.
  private async enforceDuplicateOrderBlock(customerPhone: string) {
    const setting = await this.prisma.siteSetting.findUnique({
      where: { key: 'duplicate_order_block' },
    });
    const config = setting?.value as any;
    if (!config || config.blockByPhone !== 'yes') return;

    const maxAllowed = Number(config.maxDuplicateAllowed ?? 2);
    const windowHours = Number(config.blockDuration ?? 24);
    const since = new Date(Date.now() - windowHours * 60 * 60 * 1000);

    const recentCount = await this.prisma.order.count({
      where: {
        customerPhone,
        createdAt: { gte: since },
        status: { not: OrderStatus.CANCELLED },
      },
    });

    if (recentCount >= maxAllowed) {
      throw new BadRequestException(
        config.blockMessage ||
          'You have already placed an order with this phone number recently. Please wait before placing another order.',
      );
    }
  }

  // Detects an accidental exact resubmission of the same order — a
  // double-click on "Place Order", or resubmitting via the browser's
  // back/forward buttons — as distinct from enforceDuplicateOrderBlock
  // above, which is a broader, admin-configurable anti-abuse rate limit
  // that intentionally still allows a customer to place several different
  // orders in the same day. This check is narrow and deterministic: same
  // phone number, same exact set of items (product + variation +
  // quantity), placed within the last few minutes. It does not touch
  // stock/inventory — it runs before any stock is resolved or deducted,
  // and simply refuses to create the second order.
  private async rejectIfExactDuplicate(dto: CreateOrderDto) {
    const RECENT_WINDOW_MINUTES = 5;
    const since = new Date(Date.now() - RECENT_WINDOW_MINUTES * 60 * 1000);

    const recentOrders = await this.prisma.order.findMany({
      where: {
        customerPhone: dto.customerPhone,
        createdAt: { gte: since },
        status: { not: OrderStatus.CANCELLED },
      },
      select: {
        items: {
          select: { productId: true, productVariationId: true, quantity: true },
        },
      },
    });

    if (recentOrders.length === 0) return;

    const signatureOf = (
      items: {
        productId: string;
        productVariationId: string | null;
        quantity: number;
      }[],
    ) =>
      items
        .map(
          (i) => `${i.productId}:${i.productVariationId ?? ''}:${i.quantity}`,
        )
        .sort()
        .join('|');

    const incomingSignature = signatureOf(
      dto.items.map((i) => ({
        productId: i.productId,
        productVariationId: i.productVariationId ?? null,
        quantity: i.quantity,
      })),
    );

    const isDuplicate = recentOrders.some(
      (order) => signatureOf(order.items) === incomingSignature,
    );

    if (isDuplicate) {
      throw new BadRequestException(
        'It seems this order has already been placed. If you want to place it again, please contact support.',
      );
    }
  }

  // Race-safe double-submit guard. rejectIfExactDuplicate() above reads the
  // DB *before* the order transaction, so two requests arriving together both
  // see "no recent order" and both create one. A short Redis SET NX lock keyed
  // by phone + item signature makes the second concurrent request fail fast.
  // Returns the lock key (to release on failure) or null when Redis is
  // unavailable — in that case order creation proceeds on the DB checks alone
  // (a Redis outage must never block or corrupt orders).
  private async acquireSubmissionLock(
    dto: CreateOrderDto,
  ): Promise<string | null> {
    const signature = dto.items
      .map((i) => `${i.productId}:${i.productVariationId ?? ''}:${i.quantity}`)
      .sort()
      .join('|');
    const key = `order:submit-lock:${dto.customerPhone}:${signature}`;
    // tryLock never throws and returns instantly while Redis is down ('unavailable' = rely on the
    // database duplicate check, exactly as before).
    const lock = await this.redis.tryLock(key, 30);
    if (lock === 'held') {
      throw new ConflictException(
        'This order is already being submitted. Please wait a moment before trying again.',
      );
    }
    if (lock === 'acquired') return `redis:${key}`;
    // Redis is off / unavailable: use a short PostgreSQL lease instead (one atomic upsert, shared by all instances), so
    // the double-submit guard still works without Redis. The exact-duplicate DB check remains the final authority.
    try {
      const rows = await this.prisma.$queryRaw<{ key: string }[]>(Prisma.sql`
        INSERT INTO rate_limit_counters ("key", hits, "expiresAt") VALUES (${`lease:${key}`.slice(0, 200)}, 1, now() + interval '30 seconds')
        ON CONFLICT ("key") DO UPDATE SET hits = 1, "expiresAt" = now() + interval '30 seconds'
          WHERE rate_limit_counters."expiresAt" <= now()
        RETURNING "key"`);
      if (rows.length === 0)
        throw new ConflictException(
          'This order is already being submitted. Please wait a moment before trying again.',
        );
      return `db:${key}`;
    } catch (err) {
      if (err instanceof ConflictException) throw err;
      return null; // lease store unavailable: rely on the database duplicate check and stock guards
    }
  }

  private async releaseSubmissionLock(key: string | null) {
    if (!key) return;
    try {
      if (key.startsWith('db:'))
        await this.prisma.$executeRaw(Prisma.sql`DELETE FROM rate_limit_counters WHERE "key" = ${`lease:${key.slice(3)}`.slice(0, 200)}`);
      else await this.redis.del(key.slice(6));
    } catch {
      // The lock expires on its own after 30s.
    }
  }

  // Admin manual order creation. Deliberately NOT a second workflow: it
  // validates the (optional) customer link and then runs the exact same
  // create() pipeline as the storefront — same server-side pricing, coupon,
  // delivery-charge, stock-deduction, ledger and snapshot rules — differing
  // only in who is recorded (createdById, from the verified admin JWT, never
  // from the body) and in skipping the customer-facing anti-abuse rate limit.
  // Issues the order's invoice exactly once. MUST be called inside the same
  // transaction as the order create / status change that triggers it, so the
  // order can never be CONFIRMED without its invoice (or vice versa). Re-calls
  // reuse the existing invoice. The financial/customer data is frozen into the
  // invoice snapshot here. Concurrency: the status CAS lets only one request
  // perform the transition (and so reach this point); the unique orderId on
  // the invoices table is the backstop.
  private async ensureInvoice(
    tx: Prisma.TransactionClient,
    orderId: string,
    // 12C-A-F3: invoices THIS call actually inserted. The caller audits them after the transaction commits (a rolled-back
    // transaction must leave no "issued" audit row, and an audit failure must never fail the order).
    issued?: IssuedInvoiceNote[],
  ) {
    const existing = await tx.invoice.findUnique({ where: { orderId } });
    if (existing) return existing;
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: { items: true, coupon: { select: { code: true } } },
    });
    if (!order) throw new NotFoundException('Order not found');
    // 12C-A-F3: INSERT ... ON CONFLICT DO NOTHING (see invoice-issue.core.ts). A unique violation would ABORT this whole
    // transaction in PostgreSQL, so we never provoke one: a concurrent issue of the same order is reused, a colliding
    // invoice NUMBER is redrawn, and the order/status change keeps going.
    const { invoice, created } = await issueInvoiceOnce(tx as any, {
      orderId,
      // 12CF-Final: the seller / business identity is frozen into the invoice at issuance (read inside the same transaction)
      snapshot: buildInvoiceSnapshot(order as any, await loadInvoiceBusiness(tx, getSeller())) as unknown as Prisma.InputJsonValue,
    });
    if (created && issued) {
      issued.push({ invoice, orderNumber: (order as any).orderNumber ?? null, total: (order as any).total });
    }
    return invoice;
  }

  // 12C-A-F3: best-effort 'invoice.issue' audit rows for invoices a committed transaction created.
  private async auditInvoicesIssued(issued: IssuedInvoiceNote[], actorId: string | null, via: InvoiceIssueVia) {
    if (!this.auditLog) return;
    for (const note of issued) {
      try {
        await this.auditLog.record(
          invoiceIssuedAudit({ actorId, via, invoice: note.invoice, orderNumber: note.orderNumber, total: note.total }),
        );
      } catch (err) {
        this.logger.warn(`Failed to write invoice audit log for invoice ${note.invoice?.id}: ${err instanceof Error ? err.name : 'error'}`);
      }
    }
  }

  // Everything an admin may set beyond a storefront order, validated once and
  // shared by preview and create so the review step cannot disagree with the
  // created order.
  private async prepareAdminOrder(dto: AdminCreateOrderDto, adminId: string) {
    let customerId: string | null = null;
    if (dto.customerId) {
      const customer = await this.prisma.user.findFirst({
        where: { id: dto.customerId, role: Role.CUSTOMER },
        select: { id: true },
      });
      if (!customer)
        throw new BadRequestException('Selected customer was not found');
      customerId = customer.id;
    }
    const source = normalizeOrderSource(dto);

    const initialStatus = dto.initialStatus ?? OrderStatus.PENDING;
    if (!MANUAL_INITIAL_STATUSES.includes(initialStatus)) {
      throw new BadRequestException(
        'A manual order can be created as Pending or Confirmed; move it further with the normal status updates',
      );
    }
    if (initialStatus !== OrderStatus.PENDING) {
      // Same per-status permission a status change to this status needs.
      const needed = STATUS_PERMISSION[initialStatus] ?? 'orders.process';
      if (!(await this.permissions.userHasPermission(adminId, needed))) {
        throw new ForbiddenException(
          `Creating an order as ${initialStatus} requires the "${needed}" permission.`,
        );
      }
    }

    const paymentStatus = dto.paymentStatus ?? PaymentStatus.UNPAID;
    if (!MANUAL_PAYMENT_STATUSES.includes(paymentStatus)) {
      throw new BadRequestException('Invalid payment status for a new order');
    }
    // A staff member with orders.create may create an UNPAID order, but must not
    // bypass the separate payment-recording permission by choosing PAID or
    // PARTIALLY_PAID at creation time. Match PATCH /orders/:id/payment-status,
    // whose RequirePermissions decorator intentionally uses any-of semantics.
    const paymentAmount = dto.paymentAmount;
    const paymentInputError = manualInitialPaymentError(paymentStatus, paymentAmount);
    if (paymentInputError) throw new BadRequestException(paymentInputError);

    if (paymentStatus !== PaymentStatus.UNPAID) {
      const [canUpdate, canDeliver] = await Promise.all([
        this.permissions.userHasPermission(adminId, 'orders.update'),
        this.permissions.userHasPermission(adminId, 'orders.deliver'),
      ]);
      if (!canUpdate && !canDeliver) {
        throw new ForbiddenException(
          'Setting an initial paid or partially paid status requires the "orders.update" or "orders.deliver" permission.',
        );
      }
    }
    return { customerId, source, initialStatus, paymentStatus, paymentAmount };
  }

  /**
   * Re-runs the WHOLE order transaction (never a statement inside an aborted one) when a GENERATED order number
   * collided with a number committed concurrently (only possible with a manually entered number of the same
   * shape). Each attempt is an independent transaction that either commits completely or rolls back
   * completely, so a retry can never create a second order. A manual number that collides is a conflict for
   * the admin to resolve, never silently replaced.
   */
  private async withNumberRetry<T>(
    run: () => Promise<T>,
    attempts = 3,
  ): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await run();
      } catch (err) {
        if (err instanceof OrderNumberCollisionError) {
          if (err.retryable && i < attempts) continue;
          throw new ConflictException(
            err.retryable
              ? 'Could not allocate a free order number, please try again'
              : `Order number "${err.orderNumber}" is already used by another order`,
          );
        }
        throw err;
      }
    }
  }

  // Admin numbering choice -> create() options. MANUAL requires a value; AUTO ignores any typed value.
  private adminNumbering(
    dto: AdminCreateOrderDto,
  ): NonNullable<CreateOrderOptions['numbering']> {
    if (dto.orderNumberMode === 'MANUAL') {
      if (!dto.manualOrderNumber?.trim()) {
        throw new BadRequestException(
          'Enter the external order number or choose automatic numbering',
        );
      }
      return {
        manual: dto.manualOrderNumber,
        storeId: dto.storeId,
        strictStore: !!dto.storeId,
      };
    }
    return { storeId: dto.storeId, strictStore: !!dto.storeId };
  }

  async createAsAdmin(dto: AdminCreateOrderDto, adminId: string) {
    const { customerId, source, initialStatus, paymentStatus, paymentAmount } =
      await this.prepareAdminOrder(dto, adminId);
    const order = await this.create(dto, customerId ?? undefined, {
      createdById: adminId,
      source,
      initialStatus,
      paymentStatus,
      paymentAmount,
      numbering: this.adminNumbering(dto),
    });
    if (order) {
      await this.audit({
        actorId: adminId,
        action: 'order.create_manual',
        entityId: order.id,
        after: {
          orderNumber: order.orderNumber,
          status: order.status,
          paymentStatus: order.paymentStatus,
          total: String(order.total),
          receivedAmount: paymentStatus === PaymentStatus.UNPAID
            ? 0
            : paymentStatus === PaymentStatus.PARTIALLY_PAID
              ? paymentAmount
              : Number(order.total),
          itemCount: order.items?.length ?? 0,
          customerId,
          sourcePlatform: source.sourcePlatform,
          sourceName: source.sourceName,
          orderNumberSource: (order as any).orderNumberSource,
          storeId: (order as any).storeId ?? null,
        },
      });
    }
    return order;
  }

  // Product/variation picker for the admin create-order screen. Only
  // orderable products (active AND published) are returned, bounded to 20
  // products per call, one query with nested selects (no N+1). The price
  // shown is the same effective price create() will charge (campaign / flash
  // sale aware) — display only; create() always recomputes it.
  async searchProductsForOrder(search: string | undefined, limit = 20) {
    const q = search?.trim();
    const take = Math.min(20, Math.max(1, Math.floor(Number(limit) || 20)));
    const now = new Date();
    const products = await this.prisma.product.findMany({
      where: {
        isActive: true,
        isPublished: true,
        ...(q && {
          OR: [
            { name: { contains: q, mode: 'insensitive' as const } },
            { sku: { contains: q, mode: 'insensitive' as const } },
            {
              variations: {
                some: { sku: { contains: q, mode: 'insensitive' as const } },
              },
            },
          ],
        }),
      },
      take,
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        name: true,
        thumbnail: true,
        variations: {
          select: {
            id: true,
            sku: true,
            price: true,
            salePrice: true,
            weight: true,
            inventory: { select: { quantity: true } },
            attributeValues: {
              select: {
                customValue: true,
                option: { select: { label: true } },
                attribute: { select: { name: true } },
              },
            },
          },
        },
        ...activePromotionsInclude(now),
      },
    });

    return products.map((p) => ({
      id: p.id,
      name: p.name,
      thumbnail: p.thumbnail,
      variations: p.variations.map((v) => ({
        id: v.id,
        sku: v.sku,
        label:
          v.attributeValues
            .map(
              (a) =>
                `${a.attribute?.name ?? ''}: ${a.option?.label ?? a.customValue ?? ''}`,
            )
            .join(', ') || null,
        unitPrice: resolveEffectivePrice(v as any, p.campaigns, p.flashSales)
          .unitPrice,
        stock: v.inventory?.quantity ?? null,
      })),
    }));
  }

  // Admin review step: validates and prices the order exactly as create()
  // would, persists nothing (transaction rolled back), returns the totals.
  async previewAsAdmin(dto: AdminCreateOrderDto, adminId: string) {
    const { customerId, source, initialStatus, paymentStatus, paymentAmount } =
      await this.prepareAdminOrder(dto, adminId);
    const preview: any = await this.create(dto, customerId ?? undefined, {
      createdById: adminId,
      dryRun: true,
      source,
      initialStatus,
      paymentStatus,
      paymentAmount,
      numbering: this.adminNumbering(dto),
    });
    return { ...preview, source, initialStatus, paymentStatus, paymentAmount };
  }

  // Storefront checkout preview: runs the real create() pipeline in dry-run
  // mode (nothing persisted, transaction rolled back) so the delivery charge,
  // platform fee and total shown at checkout come from exactly the code that
  // prices the final order. Public and customer-agnostic: no customer details
  // are needed and only totals are returned (the dry-run payload also carries
  // per-line stock, which the storefront deliberately never exposes).
  async quote(dto: QuoteOrderDto) {
    const preview: any = await this.create(
      {
        ...dto,
        customerName: '',
        customerPhone: '',
        shippingAddress: '',
      } as CreateOrderDto,
      undefined,
      { dryRun: true, quote: true, requireDeliveryLocation: true },
    );
    return {
      subtotal: preview.subtotal,
      discountAmount: preview.discountAmount,
      deliveryCharge: preview.deliveryCharge,
      // MINI PHASE 11: Platform Fee is no longer charged at checkout (always 0 here); the COD fee is
      // priced by the same create() pipeline and is already inside `total`.
      platformFee: 0,
      codFee: preview.codFee,
      codDeliveryCategory: classifyCodDeliveryCategory(dto.address),
      deliveryZoneName: preview.deliveryZoneName,
      total: preview.total,
    };
  }

  // CAMPAIGN STOCK LIMIT — enforced atomically per (campaign, product).
  //
  // Previously each line was checked with a plain read-then-compare, so two
  // concurrent orders for the last units of a capped campaign could both
  // pass. Now, inside the order transaction and BEFORE reading the sold
  // total, a transaction-scoped advisory lock keyed by (campaign, product) is
  // taken: the second order waits until the first commits, then counts the
  // first order's units. Keys are locked in sorted order so concurrent orders
  // that touch several capped products can never deadlock. The lock is
  // released automatically at commit/rollback. A dry run (preview) only
  // reads: it neither needs nor takes the lock.
  private async enforceCampaignStockLimits(
    tx: Prisma.TransactionClient,
    demand: Map<string, CampaignDemand>,
    lock: boolean,
  ) {
    for (const key of [...demand.keys()].sort()) {
      const d = demand.get(key)!;
      if (lock) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`campaign-stock:${key}`}))`;
      }
      // Only orders that still count as a real sale (the same
      // EXCLUDED_FROM_SALES definition every report uses), so a cancelled /
      // refunded / failed-delivery order frees its allocation.
      const alreadySold = await tx.orderItem.aggregate({
        where: {
          campaignId: d.campaignId,
          productId: d.productId,
          order: { status: { notIn: EXCLUDED_FROM_SALES } },
        },
        _sum: { quantity: true },
      });
      const soldSoFar = alreadySold._sum.quantity ?? 0;
      if (soldSoFar + d.quantity > d.limit) {
        const remaining = Math.max(0, d.limit - soldSoFar);
        throw new BadRequestException(
          `Only ${remaining} unit(s) of "${d.productName}" remain in this campaign`,
        );
      }
    }
  }

  async create(
    dto: CreateOrderDto,
    authenticatedCustomerId?: string,
    opts: CreateOrderOptions = {},
  ) {
    return (await this.createWithMeta(dto, authenticatedCustomerId, opts)).order;
  }

  // Looks up the order a storefront idempotency key already produced. The key alone is never enough: it must match the
  // phone and the exact cart of this request, otherwise the key is being reused for a DIFFERENT order (client bug, or
  // someone replaying a key they should not know) and nothing is returned to them.
  private async findIdempotentOrder(key: string, dto: CreateOrderDto) {
    const existing = await this.prisma.order.findUnique({
      where: { idempotencyKey: key },
      include: ORDER_INCLUDE,
    });
    if (!existing) return null;
    const sameRequest =
      existing.customerPhone === dto.customerPhone &&
      itemsSignature(
        existing.items.map((i: any) => ({
          productId: i.productId,
          productVariationId: i.productVariationId,
          quantity: i.quantity,
        })),
      ) === itemsSignature(dto.items);
    if (!sameRequest) {
      throw new ConflictException({
        code: 'IDEMPOTENCY_KEY_REUSED',
        message:
          'This checkout reference was already used for a different order. Please refresh the page and try again.',
      });
    }
    return existing;
  }

  // Returns the (customer-view) order and whether it is the ORIGINAL result of an earlier request with the same
  // idempotency key (`replayed`). Callers that fire one-time side effects (admin notification, geo lookup) skip them
  // for a replay. create() is the thin wrapper that keeps the original return shape.
  async createWithMeta(
    dto: CreateOrderDto,
    authenticatedCustomerId?: string,
    opts: CreateOrderOptions = {},
  ): Promise<{ order: any; replayed: boolean }> {
    if (!opts.createdById && dto.paymentGateway && !['cod', 'cash on delivery'].includes(dto.paymentGateway.trim().toLowerCase())) {
      throw new BadRequestException('Only Cash on Delivery is currently available at checkout');
    }
    if (!dto.items?.length)
      throw new BadRequestException('An order must contain at least one item');

    // MINI PHASE 12: the optional structured Bangladesh address. The ids are NEVER trusted on their own: the whole
    // Division -> District -> Thana chain is checked against the server-side dataset before anything else happens, and the
    // snapshot stored on the order is built from the dataset's official names, not from client-supplied text.
    // Requests without `address` (older clients, admin/manual flows) behave exactly as before.
    let addressSnapshot: Record<string, string> | null = null;
    if (opts.requireDeliveryLocation && !dto.address) {
      throw new BadRequestException({ code: 'INVALID_ADDRESS', message: 'A complete delivery location is required for COD checkout.' });
    }
    if (dto.address) {
      const check = validateAddressSelection(dto.address, { requireAll: true });
      if (!check.ok) {
        throw new BadRequestException({ code: 'INVALID_ADDRESS', message: check.problems[0], problems: check.problems });
      }
      addressSnapshot = buildOrderAddressSnapshot(dto.address, dto.address.line);
    }
    if (opts.requireDeliveryLocation && !classifyCodDeliveryCategory(dto.address)) {
      throw new BadRequestException({ code: 'INVALID_ADDRESS', message: 'A complete valid delivery location is required for COD checkout.' });
    }

    const isAdminCreated = !!opts.createdById;
    // Storefront placement only (never a dry run / quote, never an admin manual order).
    const idempotencyKey =
      !opts.dryRun && !isAdminCreated ? normalizeIdempotencyKey(dto.idempotencyKey) : null;

    // REPLAY FIRST, before any duplicate guard: a retry of an order that already committed must return that order —
    // not be rejected by the duplicate heuristic / rate limit below (which is exactly what turned "the response got
    // lost" into "this order has already been placed, contact support").
    if (idempotencyKey) {
      const prior = await this.findIdempotentOrder(idempotencyKey, dto);
      if (prior) return { order: toCustomerView(prior as any), replayed: true };
    }

    // Duplicate-order guards and the submission lock protect order PLACEMENT;
    // a dry run (admin review / storefront quote) persists nothing.
    if (!isAdminCreated && !opts.dryRun) {
      await this.enforceDuplicateOrderBlock(dto.customerPhone);
      // The phone+cart heuristic exists for clients that send no key. A keyed request is protected deterministically
      // (UNIQUE idempotencyKey committed with the order), so a genuine NEW checkout of the same cart is not blocked.
      if (!idempotencyKey) await this.rejectIfExactDuplicate(dto);
    }
    // Keyed requests need no Redis/lease lock: two concurrent requests with one key serialise on the unique index
    // (the loser rolls back and gets the winner's order). Unkeyed requests keep the best-effort lock.
    const lockKey =
      opts.dryRun || idempotencyKey ? null : await this.acquireSubmissionLock(dto);

    // MINI PHASE 11: the storefront no longer charges the Platform Fee. Storefront (cash-on-delivery)
    // orders carry the COD fee instead: 1% of the product price, computed on the server inside the
    // transaction below (cod-fee.util.ts), once the priced lines are known. Admin manual orders stay
    // fee-free as before. The client never supplies a fee.
    const chargesCodFee = !isAdminCreated && codFeeApplies(COD_GATEWAY);

    // Declared outside the transaction closure so the variation ids are
    // still reachable afterward, to invalidate the product cache once the
    // stock deduction has actually committed (see .then() below).
    const resolvedItemsForCache: any[] = [];
    // 12C-A-F3: invoices this create actually issued (manual order created directly as CONFIRMED); audited after commit.
    const issuedInvoices: IssuedInvoiceNote[] = [];

    let result: any;
    try {
      result = await this.withNumberRetry(() =>
      this.prisma.$transaction(async (tx) => {
        resolvedItemsForCache.length = 0; // a retried attempt starts from a clean slate
        issuedInvoices.length = 0;
        // Used to resolve whichever campaign/flash-sale is active *right now*,
        // for every item below — a single consistent instant for the whole
        // order rather than re-evaluating "now" per item.
        const now = new Date();

        // An opaque browser session key is only a lookup hint. Link an order only
        // when the persisted session itself proves consent, freshness, and guest/
        // authenticated-user compatibility. The association commits atomically
        // with the order and is omitted for quotes, admin orders, or disabled tracking.
        let analyticsSessionId: string | null = null;
        if (!opts.dryRun && !opts.createdById && dto.analyticsSessionKey && !/^(1|true|yes)$/i.test(process.env.VISITOR_TRACKING_DISABLED ?? '')) {
          try {
            const setting = await tx.siteSetting.findUnique({
              where: { key: VISITOR_TRACKING_SETTING_KEY },
              select: { value: true },
            });
            const tracking = normalizeTrackingSettings(setting?.value);
            if (tracking.enabled) {
              const session = await tx.analyticsSession.findUnique({
                where: { sessionKey: dto.analyticsSessionKey },
                select: {
                  id: true, visitorId: true, userId: true, startedAt: true,
                  lastActivityAt: true, endedAt: true, durationSeconds: true,
                  consentBasis: true,
                },
              });
              if (isEligibleAnalyticsAttribution(session, now, tracking.sessionTimeoutMinutes, authenticatedCustomerId)) {
                const claimed = await tx.analyticsSession.updateMany({
                  where: {
                    id: session.id,
                    lastActivityAt: session.lastActivityAt,
                    endedAt: null,
                    consentBasis: session.consentBasis,
                  },
                  data: {
                    lastActivityAt: now,
                    durationSeconds: Math.max(session.durationSeconds, Math.floor((now.getTime() - session.startedAt.getTime()) / 1000)),
                  },
                });
                if (claimed.count === 1) {
                  analyticsSessionId = session.id;
                  await tx.analyticsVisitor.updateMany({
                    where: { id: session.visitorId, lastSeenAt: { lt: now } },
                    data: { lastSeenAt: now },
                  });
                }
              }
            }
          } catch {
            // Analytics is optional: a read or claim failure must not reject a valid checkout.
            analyticsSessionId = null;
          }
        }

        // Resolve each line item's price + stock from the current product/variation.
        // Pricing always lives on the variation — every product has at least one.
        //
        // PRICING FIX (see audit report, "Pricing" section): this used to read
        // only `variation.salePrice ?? variation.price`, with no awareness of
        // an active Campaign or Flash Sale at all — so a product on the
        // storefront's flash-sale/campaign page could display one price while
        // the order actually created here silently charged a different one.
        // The product is now loaded together with whichever campaign/flash-sale
        // links are currently active for it, and `resolveEffectivePrice` (the
        // same function the public flash-sale/campaign listings use for
        // display) decides the one authoritative price — this is the backend
        // becoming authoritative for price, not the client.
        const resolvedItems: any[] = resolvedItemsForCache;
        const campaignDemand = new Map<string, CampaignDemand>();
        for (const item of dto.items) {
          const product = await tx.product.findUnique({
            where: { id: item.productId },
            include: activePromotionsInclude(now),
          });
          if (!product)
            throw new BadRequestException(
              `Product ${item.productId} not found`,
            );
          // Same visibility rule the storefront uses (isActive AND isPublished):
          // an unpublished/disabled product can't be ordered even by crafting a
          // request by hand, or by an admin.
          if (!product.isActive || !product.isPublished) {
            throw new BadRequestException(
              `"${product.name}" is currently not available for purchase`,
            );
          }

          let variation;
          if (item.productVariationId) {
            variation = await tx.productVariation.findUnique({
              where: { id: item.productVariationId },
              include: { inventory: true },
            });
            if (!variation || variation.productId !== product.id) {
              throw new BadRequestException(
                `Variation ${item.productVariationId} not found for this product`,
              );
            }
          } else {
            const variations = await tx.productVariation.findMany({
              where: { productId: product.id },
              include: { inventory: true },
            });
            if (variations.length !== 1) {
              throw new BadRequestException(
                `Please specify a variation for "${product.name}"`,
              );
            }
            variation = variations[0];
          }

          const { unitPrice, source, contextId, campaignStockLimit, offerName, offerBasePrice } =
            resolveEffectivePrice(
              variation,
              product.campaigns,
              product.flashSales,
            );
          const inventory = variation.inventory;

          if (inventory && inventory.quantity < item.quantity) {
            throw new BadRequestException(
              `Insufficient stock for "${product.name}" (available: ${inventory.quantity})`,
            );
          }

          // CAMPAIGN-STOCK-LIMIT: units requested per (campaign, product) are
          // collected here and enforced once, under a lock, after every line is
          // resolved — see enforceCampaignStockLimits(). Summing across lines
          // also catches one order that splits the same product over several
          // variations to slip past the cap line by line.
          if (
            source === 'campaign' &&
            contextId &&
            typeof campaignStockLimit === 'number'
          ) {
            const key = `${contextId}:${product.id}`;
            const demand = campaignDemand.get(key) ?? {
              campaignId: contextId,
              productId: product.id,
              productName: product.name,
              limit: campaignStockLimit,
              quantity: 0,
            };
            demand.quantity += item.quantity;
            campaignDemand.set(key, demand);
          }

          resolvedItems.push({
            product,
            variation,
            inventory,
            quantity: item.quantity,
            unitPrice,
            lineTotal: unitPrice * item.quantity,
            campaignId: source === 'campaign' ? contextId : null,
            promotionType: source === 'regular' ? null : source,
            promotionName: source === 'regular' ? null : offerName,
            promotionBasePrice: source === 'regular' ? null : offerBasePrice,
          });
        }

        await this.enforceCampaignStockLimits(tx, campaignDemand, !opts.dryRun);

        let subtotal = resolvedItems.reduce((sum, i) => sum + i.lineTotal, 0);

        // Coupon
        let discountAmount = 0;
        let couponId: string | undefined;
        // 11CA: the coupon exactly as applied (its row can later be edited/expired/deleted) — snapshotted on the order.
        let appliedCoupon: { code: string; discountType: any; discountValue: unknown } | null = null;
        // Resolved here (subtotal-validation, dates, usage limit, phone
        // match all happen up front) but only actually applied further down
        // once deliveryCharge is known — a DELIVERY-scope coupon discounts
        // that, never the subtotal above.
        let deliveryCoupon: Awaited<ReturnType<typeof tx.coupon.findUnique>> =
          null;
        if (dto.couponCode) {
          // P6: CouponsService.validate() upper-cases the code the customer
          // typed, but this lookup used it verbatim — "save10" passed the
          // checkout preview and then failed at order placement. Same
          // normalisation here (codes are stored upper-case).
          const coupon = await tx.coupon.findUnique({
            where: { code: dto.couponCode.trim().toUpperCase() },
          });
          if (!coupon || !coupon.isActive)
            throw new BadRequestException('Invalid or inactive coupon code');
          if (coupon.startsAt && now < coupon.startsAt)
            throw new BadRequestException('This coupon is not active yet');
          if (coupon.expiresAt && now > coupon.expiresAt)
            throw new BadRequestException('This coupon has expired');
          if (coupon.maxUses !== null && coupon.usedCount >= coupon.maxUses) {
            throw new BadRequestException(
              'This coupon has reached its usage limit',
            );
          }
          if (coupon.minOrderValue && subtotal < Number(coupon.minOrderValue)) {
            throw new BadRequestException(
              `This coupon requires a minimum order of ${coupon.minOrderValue}`,
            );
          }
          // Customer-specific coupons (see CustomerCouponService) are tied
          // to the phone number used on the order that generated them —
          // someone else quoting the same code must not get the discount.
          // Phones are compared by their canonical key (couponPhoneMatches ->
          // orderPhoneKey), the same rule CouponsService.validate() uses, so
          // "01712-345678" and "+8801712345678" are one phone. Values that
          // cannot be normalised fall back to an exact string comparison.
          if (
            coupon.phoneNumber &&
            !couponPhoneMatches(coupon.phoneNumber, dto.customerPhone) &&
            // Quote only: the customer's phone isn't known yet. The real order
            // still enforces this check.
            !(opts.quote && !dto.customerPhone)
          ) {
            throw new BadRequestException(
              'This coupon is not valid for this phone number',
            );
          }

          if (coupon.discountScope === CouponDiscountScope.DELIVERY) {
            deliveryCoupon = coupon;
          } else {
            // MINI PHASE 00B: percentage kept as stored; the amount is a whole number, never above the subtotal.
            discountAmount = discountOnSubtotal(subtotal, coupon.discountType, Number(coupon.discountValue));
          }
          couponId = coupon.id;
          appliedCoupon = {
            code: coupon.code,
            discountType: coupon.discountType,
            discountValue: coupon.discountValue,
          };

          // Atomic claim: the usage check above is a read, so two concurrent
          // orders could both pass it for the last remaining use. Guarding the
          // increment itself with `usedCount < maxUses` makes check+write one
          // statement; the loser matches zero rows and the whole order rolls
          // back (coupon and stock changes included).
          // Skipped on a dry run: it would be rolled back anyway, and would
          // only hold a row lock on the coupon while previews are computed.
          if (!opts.dryRun) {
            const claimed = await tx.coupon.updateMany({
              where: {
                id: coupon.id,
                ...(coupon.maxUses !== null && {
                  usedCount: { lt: coupon.maxUses },
                }),
              },
              data: { usedCount: { increment: 1 } },
            });
            if (claimed.count === 0) {
              throw new BadRequestException(
                'This coupon has reached its usage limit',
              );
            }
          }
        }

        // Delivery charge is authoritative on the server. A client-supplied
        // charge is never trusted: when a zone is selected the charge is
        // recomputed from the zone's tiers, the real weight/quantity/subtotal
        // of the resolved lines, the admin rules and (last) any delivery
        // coupon — all inside quoteDeliveryCharge(), the SAME function the
        // checkout preview reaches through quote(). When any active zone is
        // configured a zone is mandatory (otherwise omitting it would be a way
        // to get free delivery); with no zones configured the charge is 0.
        let deliveryCharge = 0;
        let deliveryWeightKg: number | null = null; // 11CA: the weight the charge was computed from (zone orders only)
        let zone: Awaited<ReturnType<typeof tx.deliveryCharge.findUnique>> = null;
        let resolvedZoneId = dto.deliveryZoneId;
        if (opts.requireDeliveryLocation) {
          const category = classifyCodDeliveryCategory(dto.address);
          if (!category) throw new BadRequestException('A complete valid delivery location is required.');
          const matches = await tx.deliveryCharge.findMany({
            where: { isActive: true, isDhaka: category === 'INSIDE_DHAKA' },
            take: 2,
          });
          if (matches.length !== 1) {
            throw new BadRequestException(matches.length === 0
              ? `No active ${category === 'INSIDE_DHAKA' ? 'Inside Dhaka' : 'Outside Dhaka'} delivery zone is configured.`
              : `Checkout needs exactly one active ${category === 'INSIDE_DHAKA' ? 'Inside Dhaka' : 'Outside Dhaka'} delivery area. Ask a Super Admin to deactivate duplicate zones in Delivery Charge Management.`);
          }
          // The address-derived category is authoritative; the submitted zone id is ignored.
          resolvedZoneId = matches[0].id;
        }
        if (!resolvedZoneId) {
          const activeZones = await tx.deliveryCharge.count({
            where: { isActive: true },
          });
          if (activeZones > 0) {
            throw new BadRequestException('Please select a delivery area');
          }
        }
        if (resolvedZoneId) {
          zone = await tx.deliveryCharge.findUnique({
            where: { id: resolvedZoneId },
          });
          if (!zone || !zone.isActive) {
            throw new BadRequestException(
              'Selected delivery zone is not available',
            );
          }
          const activeRules = await tx.deliveryChargeRule.findMany({
            where: { isActive: true },
            orderBy: { priority: 'asc' },
          });
          deliveryWeightKg = totalWeightKg(
            resolvedItems.map((i) => ({
              weight: i.variation?.weight,
              quantity: i.quantity,
            })),
          );
          deliveryCharge = quoteDeliveryCharge({
            zone,
            weightKg: deliveryWeightKg,
            // Rules compare against the subtotal BEFORE any coupon discount.
            orderAmount: subtotal,
            totalQuantity: resolvedItems.reduce(
              (sum, i) => sum + i.quantity,
              0,
            ),
            rules: activeRules,
            deliveryCoupon,
          });
        }

        // P6: round each stored money component exactly once (see
        // money.util.ts) so subtotal - discount + delivery === total as stored.
        // MINI PHASE 00B: every calculated amount is a whole number (Math.round once); percentages were never rounded.
        subtotal = roundAmount(subtotal);
        discountAmount = roundAmount(discountAmount);
        deliveryCharge = roundAmount(deliveryCharge);
        // The fee (COD fee on storefront orders) is added exactly once here and is never discounted by
        // a coupon. It is the only place the fee enters the total. Basis = the merchandise subtotal
        // (effective line prices, before coupon, no delivery) - see cod-fee.util.ts.
        const platformFee = chargesCodFee ? computeCodFee(subtotal) : 0;
        const feeKind = chargesCodFee ? FEE_KIND_COD : FEE_KIND_PLATFORM;
        const total = roundAmount(
          subtotal - discountAmount + deliveryCharge + platformFee,
        );
        const initialPaymentStatus = opts.paymentStatus ?? PaymentStatus.UNPAID;
        const paymentTotalError = manualInitialPaymentError(initialPaymentStatus, opts.paymentAmount, total);
        if (paymentTotalError) throw new BadRequestException(paymentTotalError);
        const initialPaymentAmount = resolveManualInitialPaymentAmount(
          initialPaymentStatus,
          opts.paymentAmount,
          total,
        );

        // Shop scope + manual number validation. A dry run only validates a manual number (the
        // transaction is rolled back); it never consumes a generated number or locks a sequence.
        const orderStoreId =
          !opts.dryRun || opts.numbering?.manual
            ? await resolveOrderStoreId(
                tx,
                resolvedItems.map((i) => i.product.id),
                opts.numbering?.storeId ?? dto.storeId,
                !!opts.numbering?.strictStore,
              )
            : null;
        if (opts.dryRun && opts.numbering?.manual) {
          await allocateOrderNumber(tx, {
            storeId: orderStoreId,
            manual: opts.numbering.manual,
          });
        }

        if (opts.dryRun) {
          throw new DryRunPreview({
            items: resolvedItems.map((i) => ({
              productId: i.product.id,
              productVariationId: i.variation?.id ?? null,
              productName: i.product.name,
              sku: i.variation?.sku ?? null,
              unitPrice: i.unitPrice,
              quantity: i.quantity,
              lineTotal: i.lineTotal,
              availableStock: i.inventory?.quantity ?? null,
            })),
            subtotal,
            discountAmount,
            deliveryCharge,
            platformFee,
            feeKind,
            codFee: feeKind === FEE_KIND_COD ? platformFee : 0,
            deliveryZoneName: zone?.zoneName ?? null,
            total,
            paymentAmount: initialPaymentAmount,
            paymentStatus: initialPaymentStatus,
            paymentMethod: COD_GATEWAY,
          });
        }

        // 11CA item snapshots: variation label (attribute values) and the campaign name that priced a line. Loaded only
        // for a real placement (a dry run returned above) and only for ids that exist; absent data stays NULL.
        const labelByVariation = new Map<string, string>();
        const variationIds = resolvedItems.map((i) => i.variation?.id).filter(Boolean) as string[];
        if (variationIds.length > 0) {
          const attrValues = await tx.productVariationAttributeValue.findMany({
            where: { variationId: { in: variationIds } },
            include: { attribute: true, option: true },
          });
          for (const id of new Set(variationIds)) {
            labelByVariation.set(id, buildVariantLabel(attrValues.filter((v) => v.variationId === id) as any));
          }
        }
        const campaignNames = new Map<string, string>();
        const campaignIds = [...new Set(resolvedItems.map((i) => i.campaignId).filter(Boolean))] as string[];
        if (campaignIds.length > 0) {
          const rows = await tx.campaign.findMany({ where: { id: { in: campaignIds } }, select: { id: true, name: true } });
          for (const c of rows) campaignNames.set(c.id, c.name);
        }
        const orderSnapshot = buildOrderSnapshotFields({
          channel: opts.createdById ? 'ADMIN' : 'WEBSITE',
          paymentMethod: COD_GATEWAY,
          zone,
          weightKg: deliveryWeightKg,
          coupon: appliedCoupon,
        });

        let order;
        // One allocation per order inside this transaction: the shop counter row is locked by the
        // UPDATE, so concurrent orders of a shop can never get the same number; a rollback also
        // rolls the counter back.
        const allocated = await allocateOrderNumber(tx, {
          storeId: orderStoreId,
          manual: opts.numbering?.manual,
        });
        try {
          {
            order = await tx.order.create({
              data: {
                orderNumber: allocated.orderNumber,
                orderNumberSource: allocated.source,
                externalOrderNumber: allocated.externalOrderNumber,
                storeId: orderStoreId,
                customerName: dto.customerName,
                customerPhone: dto.customerPhone,
                customerEmail: dto.customerEmail,
                idempotencyKey: idempotencyKey ?? undefined,
                analyticsSessionId: analyticsSessionId ?? undefined,
                shippingAddress: dto.shippingAddress,
                // MINI PHASE 12: structured twin of the address (only when the storefront sent a validated chain).
                ...(addressSnapshot ? { shippingAddressSnapshot: addressSnapshot } : {}),
                subtotal,
                discountAmount,
                deliveryCharge,
                platformFee,
                feeKind,
                codFeeSnapshot: feeKind === FEE_KIND_COD ? platformFee : null,
                codFeeManual: false,
                // DELIVERY-ZONE PERSISTENCE FIX (see audit report) — snapshot
                // which zone (if any) was actually used, by id and by name,
                // so a later rename/delete of the zone can't change what a
                // historical order shows it used.
                deliveryZoneId: zone?.id ?? null,
                deliveryZoneNameSnapshot: zone?.zoneName ?? null,
                ...(opts.origin ?? {}),
                ...orderSnapshot,
                total,
                couponId,
                // Never trust a customerId supplied in the request body — an
                // authenticated customer's identity comes from their verified
                // JWT (see OrdersController.create), and a guest's order gets
                // no customerId regardless of what the body claims.
                customerId: authenticatedCustomerId ?? null,
                // Who created it on the customer's behalf (admin manual
                // order). Null for storefront orders, which is how the two
                // are told apart — no extra column needed.
                createdById: opts.createdById ?? null,
                // Storefront checkout is the Bikubuy channel; admin orders pass
                // their own (validated) channel.
                sourcePlatform: (
                  opts.source ?? { sourcePlatform: OrderSource.BIKUBUY }
                ).sourcePlatform,
                sourceName: opts.source?.sourceName ?? null,
                sourceUrl: opts.source?.sourceUrl ?? null,
                status: opts.initialStatus ?? OrderStatus.PENDING,
                paymentStatus: opts.paymentStatus ?? PaymentStatus.UNPAID,
                items: {
                  create: resolvedItems.map((i) => ({
                    productId: i.product.id,
                    productVariationId: i.variation?.id,
                    productNameSnapshot: i.product.name,
                    skuSnapshot: i.variation?.sku,
                    unitPrice: i.unitPrice,
                    quantity: i.quantity,
                    lineTotal: i.lineTotal,
                    campaignId: i.campaignId ?? undefined,
                    ...buildItemSnapshotFields({
                      variation: i.variation,
                      product: i.product,
                      unitPrice: i.unitPrice,
                      variationLabel: i.variation?.id ? labelByVariation.get(i.variation.id) : null,
                      campaignName: i.campaignId ? campaignNames.get(i.campaignId) : null,
                      promotionType: i.promotionType,
                      promotionName: i.promotionName,
                      promotionBasePrice: i.promotionBasePrice,
                    }),
                  })),
                },
              },
              include: ORDER_INCLUDE,
            });
          }
        } catch (err) {
          // The unique indexes on orders (exact and case-insensitive order number) rejected the insert: a
          // concurrent transaction committed the same number after our pre-check. A failed statement aborts
          // THIS Postgres transaction, so nothing is retried inside it - we leave the transaction (it rolls
          // back completely: no order, no stock change, no counter change) and withNumberRetry() decides.
          if (isIdempotencyKeyViolation(err)) {
            // A concurrent request with the SAME key committed first: not an order-number problem. Abort this attempt
            // (rolls back: no order, no stock change) and let create() hand back the original order.
            throw new IdempotentReplayError();
          }
          if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === 'P2002'
          ) {
            throw new OrderNumberCollisionError(
              `Order number "${allocated.orderNumber}" is already used by another order`,
              allocated.orderNumber,
              allocated.source === 'GENERATED',
            );
          }
          throw err;
        }

        // Deduct stock for items that carry inventory. A bare
        // `{ decrement: quantity }` is atomic against a *lost update* between
        // two concurrent decrements, but does nothing to stop quantity going
        // negative: the availability check above read a snapshot that a
        // concurrent order's already-committed decrement can invalidate
        // before this statement runs (Postgres row-locks the UPDATE, so this
        // one then applies its decrement to whatever the row now holds, not
        // the stale value read earlier). Guarding the update itself with
        // `quantity >= requested` makes the check and the write atomic — if
        // another transaction won the race, this update matches zero rows
        // instead of taking quantity below zero.
        //
        // 11EC-A: lines are deducted in ascending variation-id order — the same order every other stock-moving path
        // (item edits, cancellations, reopenings) locks inventory rows in — so two concurrent checkouts whose carts list
        // the same variations in a different order cannot deadlock on each other. (Array.sort is stable and `resolvedItems`
        // itself is left untouched: order lines are created in cart order above.)
        // 11EC-B: the guarded, ordered deduction lives in deductStockForNewOrder (order-stock.tx.ts) so it can be
        // regression-tested without Nest/Prisma. Same SQL guard, same ledger rows, same error text as before.
        try {
          await deductStockForNewOrder(
            tx as any,
            resolvedItems.map((i) => ({
              variationId: i.variation?.id ?? null,
              inventoryId: i.inventory?.id ?? null,
              quantity: i.quantity,
              productName: i.product.name,
            })),
            { orderId: order!.id, reason: `Order ${order!.orderNumber}` },
          );
        } catch (err) {
          if (err instanceof InsufficientStockError) throw new BadRequestException(err.message);
          throw err;
        }

        // COD is the only supported method in V1: always record it, the same
        // way, for storefront and admin orders (previously a Payment row only
        // existed when the client happened to send a gateway label). The
        // payment stays UNPAID until an admin records the cash collection —
        // delivering an order never auto-marks it paid.
        await tx.payment.create({
          data: {
            orderId: order!.id,
            gateway: COD_GATEWAY,
            amount: initialPaymentAmount,
            status: initialPaymentStatus,
          },
        });

        // A manual order created directly as CONFIRMED gets its invoice in the
        // same transaction as the order itself (same rule as a status change
        // to CONFIRMED). A PENDING order gets none.
        if (INVOICE_ISSUE_ON.includes(order!.status)) {
          await this.ensureInvoice(tx, order!.id, issuedInvoices);
        }

        // TRANSACTIONAL OUTBOX: the confirmation e-mail job is a row in PostgreSQL written in THIS transaction, so
        // "order committed" and "e-mail job exists" are one atomic fact — a crash, a Redis outage or a BullMQ error right
        // after commit can no longer lose the e-mail. (Same table as the PostgreSQL fallback queue; when Redis is
        // healthy JobsService relays the row into BullMQ within one tick.) Nothing is sent from here. If this single
        // INSERT fails, PostgreSQL has already aborted the transaction, so the order is NOT committed and the customer
        // can safely retry with the same key — it can never be a committed order that reports failure.
        if (order!.customerEmail) {
          const job = orderEmailJob(order!.id, 'order-placed');
          await this.jobs.enqueue(job.queue, job.name, job.payload, { ...job.options, tx });
        }

        // ORDER HISTORY (11CB): the creation event commits or rolls back with the order itself. A replayed checkout
        // (same idempotency key) never reaches this point again, so it cannot record a second CREATED event.
        await recordOrderEvent(tx as any, {
          orderId: order!.id,
          orderNumber: order!.orderNumber,
          type: 'CREATED',
          ...(opts.createdById
            ? { actorType: 'ADMIN' as const, actorId: opts.createdById }
            : { actorType: 'CUSTOMER' as const, actorId: (order as any).customerId ?? null }),
          channel: opts.createdById ? 'ADMIN' : 'WEBSITE',
          toStatus: order!.status,
          toPaymentStatus: order!.paymentStatus,
          metadata: {
            itemCount: resolvedItems.length,
            units: resolvedItems.reduce((n, i) => n + i.quantity, 0),
            total: Number(total),
            receivedAmount: initialPaymentStatus === PaymentStatus.UNPAID ? 0 : Number(initialPaymentAmount),
            stock: 'DEDUCTED',
          },
        });

        return tx.order.findUnique({
          where: { id: order!.id },
          include: ORDER_INCLUDE,
        });
      }),
    );
    } catch (err) {
      if (err instanceof DryRunPreview) return { order: err.preview as any, replayed: false };
      if (err instanceof IdempotentReplayError && idempotencyKey) {
        const prior = await this.findIdempotentOrder(idempotencyKey, dto);
        if (prior) return { order: toCustomerView(prior as any), replayed: true };
      }
      // The order was NOT created — free the lock so the customer/admin can
      // correct the problem and retry immediately.
      await this.releaseSubmissionLock(lockKey);
      throw err;
    }

    // ---- From here the order is COMMITTED. Nothing below may throw: the customer's checkout succeeded. ----
    const view = opts.createdById ? result : toCustomerView(result as any);
    await this.auditInvoicesIssued(issuedInvoices, opts.createdById ?? null, 'ORDER_CREATE');
    await this.runPostCommit(
      result,
      resolvedItemsForCache.map((i) => i.variation?.id),
    );
    return { order: view, replayed: false };
  }

  // Everything that happens after the order transaction committed. Each step is independent and individually guarded:
  // a failing cache refresh, live-stock publish, coupon generation or queue nudge is logged and ignored — it must never
  // change the (already successful) checkout response. The confirmation e-mail is NOT here: it is already durable in the
  // outbox row written inside the transaction.
  private async runPostCommit(result: any, variationIds: (string | null | undefined)[]) {
    if (!result) return;
    try {
      await this.refreshProductsAfterStockChange(variationIds);
    } catch (err) {
      this.logger.warn(
        `Post-order cache/live-stock refresh failed for order ${result.id}: ${err instanceof Error ? err.message : err}`,
      );
    }
    // Best-effort follow-up coupon (see CustomerCouponService for eligibility).
    try {
      await this.customerCoupons.generateForOrder(result);
    } catch (err) {
      this.logger.warn(
        `Failed to generate post-order coupon for order ${result.id}: ${err instanceof Error ? err.message : err}`,
      );
    }
    // Latency hint only: the outbox row is already durable and is picked up by the next tick anyway.
    try {
      this.jobs.nudge();
    } catch (err) {
      this.logger.warn(`Queue nudge failed for order ${result.id}: ${sanitizeJobError(err)}`);
    }
  }

  /**
   * 12CC: the ONE place the All Orders filters become a Prisma `where`. findAll() (the list) and findIdsForExport() (invoice export of
   * "everything matching the current filters") both use it, so what is exported is exactly what the list shows - never a second,
   * drifting copy of the filter rules.
   */
  buildListWhere(params?: {
    page?: number;
    limit?: number;
    search?: string;
    status?: OrderStatus;
    paymentStatus?: PaymentStatus;
    // Inclusive date range on createdAt (ISO date or datetime strings).
    dateFrom?: string;
    dateTo?: string;
    // 'cod' → orders with a COD payment record. V1 is COD-only, so this is
    // mainly future-proofing for the filter UI.
    paymentMethod?: string;
    // 'admin' → manually created by an admin; 'storefront' → customer checkout.
    // 'imported' → created by the third-party bulk import (importSource set); never counted as 'admin'.
    source?: 'admin' | 'storefront' | 'imported';
    // Sales channel (BIKUBUY, FACEBOOK, ...) — see OrderSource. 'UNKNOWN' =
    // orders whose channel was never recorded (created before the field).
    sourcePlatform?: OrderSource | 'UNKNOWN';
    sortBy?: 'createdAt' | 'total' | 'orderNumber' | 'status';
    sortOrder?: 'asc' | 'desc';
    // PHASE 11CC soft delete: omitted = live orders only; 'only' = deleted (trash); 'include' = both.
    deleted?: 'only' | 'include';
    // PHASE 11EB: restrict to one order kind (website vs third-party). Omitted = both, exactly as before.
    kind?: OrderKind;
    // PHASE 11EB-F: exact (case-insensitive) source name, e.g. "Daraz". Independent of `search`; both may be given.
    sourceName?: string;
    // PHASE 11EG: unified platform filter over ALL orders - a platform name or key from GET /orders/platforms. "Bikubuy" = the
    // website orders; any other value = third-party orders of that platform (registered platform row OR legacy importSource).
    platform?: string;
    // PHASE 11EK: SKU filter - orders having at least one line item whose ProductVariation.sku (or the SKU snapshot kept on the
    // line, for variations deleted since) contains this text, case-insensitive. Combines (AND) with every other filter.
    sku?: string;
}): Prisma.OrderWhereInput {
    const search = params?.search?.trim();
    const createdAt: Prisma.DateTimeFilter = {};
    if (params?.dateFrom) {
      const from = new Date(params.dateFrom);
      if (isNaN(from.getTime()))
        throw new BadRequestException('Invalid dateFrom');
      from.setHours(0, 0, 0, 0);
      createdAt.gte = from;
    }
    if (params?.dateTo) {
      const to = new Date(params.dateTo);
      if (isNaN(to.getTime())) throw new BadRequestException('Invalid dateTo');
      to.setHours(23, 59, 59, 999);
      createdAt.lte = to;
    }

    const andClauses: Prisma.OrderWhereInput[] = [];
    if (params?.kind) andClauses.push(orderKindWhere(params.kind) as Prisma.OrderWhereInput);
    if (params?.platform?.trim()) {
      const clause = this.platformFilterClause(params.platform);
      // an unusable platform text matches nothing (never "everything"): a bad filter must not widen a bulk selection
      andClauses.push(clause ?? { id: { in: [] } });
    }

    const skuText = params?.sku?.trim();
    if (skuText) andClauses.push(this.skuFilterClause(skuText));

    return {
      // 11CC: live orders by default; 'only' = the trash, 'include' = both.
      ...(params?.deleted === 'only' ? { deletedAt: { not: null } } : params?.deleted === 'include' ? {} : { deletedAt: null }),
      // 11EH: offloaded orders (items moved into a package) are hidden from every operational list; restore brings them back.
      offloadedAt: null,
      ...(params?.status && { status: params.status }),
      ...(params?.paymentStatus && { paymentStatus: params.paymentStatus }),
      ...(Object.keys(createdAt).length > 0 && { createdAt }),
      ...(params?.paymentMethod && {
        payments: {
          some: {
            gateway: {
              equals: params.paymentMethod,
              mode: 'insensitive' as const,
            },
          },
        },
      }),
      ...(params?.source === 'admin' && { createdById: { not: null }, importSource: null }),
      ...(params?.source === 'imported' && { importSource: { not: null } }),
      ...(params?.source === 'storefront' && { createdById: null }),
      // AND (not a top-level OR) so it can never collide with the search OR below.
      ...(andClauses.length > 0 && { AND: andClauses }),
      ...(params?.sourceName?.trim() && { sourceName: { equals: params.sourceName.trim(), mode: 'insensitive' as const } }),
      ...(params?.sourcePlatform === 'UNKNOWN' && { sourcePlatform: null }),
      ...(params?.sourcePlatform &&
        params.sourcePlatform !== 'UNKNOWN' &&
        Object.values(OrderSource).includes(
          params.sourcePlatform as OrderSource,
        ) && {
          sourcePlatform: params.sourcePlatform as OrderSource,
        }),
      ...(search && {
        OR: [
          { orderNumber: { contains: search, mode: 'insensitive' } },
          { customerName: { contains: search, mode: 'insensitive' } },
          { customerPhone: { contains: search, mode: 'insensitive' } },
          { sourceName: { contains: search, mode: 'insensitive' } },
          { externalOrderId: { contains: search, mode: 'insensitive' } },
          // 11EK: the free-text search also finds an order by the SKU of any of its items
          this.skuFilterClause(search),
        ],
      }),
    };
  }

  /**
   * 12CD: the ONE place the All Orders sort becomes a Prisma `orderBy`. findAll() (the list) and findIdsForExport() (the PDF
   * export of "everything matching the current filters") both use it, so the PDF lists orders in the order the list shows them.
   * Whitelisted (never an arbitrary client-supplied column); `id` is a tiebreaker so pagination and exports stay stable across
   * equal values.
   */
  buildListOrderBy(params?: { sortBy?: string; sortOrder?: string }): Prisma.OrderOrderByWithRelationInput[] {
    const SORTABLE = ['createdAt', 'total', 'orderNumber', 'status'] as const;
    const sortBy = (SORTABLE as readonly string[]).includes(params?.sortBy as string) ? (params!.sortBy as (typeof SORTABLE)[number]) : 'createdAt';
    const sortOrder = params?.sortOrder === 'asc' ? 'asc' : 'desc';
    return [{ [sortBy]: sortOrder }, { id: 'desc' }];
  }

  async findAll(params?: {
    page?: number;
    limit?: number;
    search?: string;
    status?: OrderStatus;
    paymentStatus?: PaymentStatus;
    // Inclusive date range on createdAt (ISO date or datetime strings).
    dateFrom?: string;
    dateTo?: string;
    // 'cod' → orders with a COD payment record. V1 is COD-only, so this is
    // mainly future-proofing for the filter UI.
    paymentMethod?: string;
    // 'admin' → manually created by an admin; 'storefront' → customer checkout.
    // 'imported' → created by the third-party bulk import (importSource set); never counted as 'admin'.
    source?: 'admin' | 'storefront' | 'imported';
    // Sales channel (BIKUBUY, FACEBOOK, ...) — see OrderSource. 'UNKNOWN' =
    // orders whose channel was never recorded (created before the field).
    sourcePlatform?: OrderSource | 'UNKNOWN';
    sortBy?: 'createdAt' | 'total' | 'orderNumber' | 'status';
    sortOrder?: 'asc' | 'desc';
    // PHASE 11CC soft delete: omitted = live orders only; 'only' = deleted (trash); 'include' = both.
    deleted?: 'only' | 'include';
    // PHASE 11EB: restrict to one order kind (website vs third-party). Omitted = both, exactly as before.
    kind?: OrderKind;
    // PHASE 11EB-F: exact (case-insensitive) source name, e.g. "Daraz". Independent of `search`; both may be given.
    sourceName?: string;
    // PHASE 11EG: unified platform filter over ALL orders - a platform name or key from GET /orders/platforms. "Bikubuy" = the
    // website orders; any other value = third-party orders of that platform (registered platform row OR legacy importSource).
    platform?: string;
    // PHASE 11EK: SKU filter - orders having at least one line item whose ProductVariation.sku (or the SKU snapshot kept on the
    // line, for variations deleted since) contains this text, case-insensitive. Combines (AND) with every other filter.
    sku?: string;
  }) {
    // Bounded: page >= 1 and 1 <= limit <= MAX_PAGE_SIZE, whatever the caller sent.
    const page = Math.max(1, Math.floor(Number(params?.page) || 1));
    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, Math.floor(Number(params?.limit) || 20)),
    );
    const skip = (page - 1) * limit;

    const where = this.buildListWhere(params);
    const orderBy = this.buildListOrderBy(params);

    const [data, total] = await Promise.all([
      this.prisma.order.findMany({
        where,
        // List view needs only counts/labels, not full item rows: select
        // narrowly (one query + batched relation loads, no N+1).
        select: {
          id: true,
          orderNumber: true,
          status: true,
          paymentStatus: true,
          customerName: true,
          customerPhone: true,
          subtotal: true,
          discountAmount: true,
          deliveryCharge: true,
          platformFee: true,
          feeKind: true,
          total: true,
          createdAt: true,
          createdById: true,
          customerId: true,
          sourcePlatform: true,
          sourceName: true,
          sourceUrl: true,
          // 11CC-D: read-only inputs the admin list needs to hide Delete on imported (stock-neutral) orders, exactly as
          // remove() refuses them (importSource set, or creationChannel CSV_IMPORT). Nothing else reads these here.
          importSource: true,
          creationChannel: true,
          // 11EE: inputs of the unified identity / courier-compatible view added to every list row
          externalOrderNumber: true,
          externalOrderId: true,
          platformId: true,
          platformOrderId: true,
          courierName: true,
          courierConsignmentId: true,
          trackingNumber: true,
          trackingUrl: true,
          courierStatus: true,
          courierSyncedAt: true,
          // 11CC: lets the Deleted Orders (trash) view show when and why an order was deleted (null on live orders).
          deletedAt: true,
          deletedById: true,
          deleteReason: true,
          _count: { select: { items: true } },
          payments: { select: { id: true, gateway: true, status: true } },
        },
        skip,
        take: limit,
        orderBy,
      }),
      this.prisma.order.count({ where }),
    ]);

    // 11ED-A: the Deleted Orders list shows WHO deleted each order. deletedById is a plain column (no FK, so the record
    // survives user removal); the display name is resolved here, one batched query, and only for the deleted list.
    let rows: any[] = data as any[];
    if (params?.deleted === 'only') {
      const ids = [...new Set(rows.map((r) => r.deletedById).filter(Boolean))] as string[];
      const users = ids.length
        ? await this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } })
        : [];
      const nameById = new Map(users.map((u) => [u.id, u.name]));
      rows = rows.map((r) => ({ ...r, deletedByName: r.deletedById ? nameById.get(r.deletedById) ?? null : null }));
    }

    // 11EE: every row carries its unified identity + courier-compatible view (additive keys; nothing existing changes).
    rows = rows.map((r) => withOrderIdentity(r));

    return {
      data: rows,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  // 11EG: where-clause of the platform filter (see findAll). Bikubuy = website orders, otherwise the third-party platform.
  /** 11EK: `items: some` (a relation filter, not a join) so an order with several matching items is still ONE row and `count` equals the rows. */
  private skuFilterClause(sku: string): Prisma.OrderWhereInput {
    const contains = { contains: sku, mode: 'insensitive' as const };
    return {
      items: { some: { OR: [{ productVariation: { is: { sku: contains } } }, { skuSnapshot: contains }] } },
    };
  }

  private platformFilterClause(raw: string): Prisma.OrderWhereInput | null {
    const key = normalizePlatformKey(raw);
    if (!key) return null;
    if (key === BIKUBUY_PLATFORM_KEY) return orderKindWhere('WEBSITE') as Prisma.OrderWhereInput;
    const name = cleanPlatformName(raw);
    return {
      OR: [
        { platform: { is: { key } } },
        { importSource: { equals: name, mode: 'insensitive' } },
      ],
    };
  }

  /**
   * 12CC: every live order id matching the list filters, in ONE query (no pages, so nothing can be skipped or repeated while new
   * orders arrive). Refuses - never truncates - when more than `cap` orders match. Same ordering as the list default.
   */
  async findIdsForExport(
    params: Parameters<OrdersService['buildListWhere']>[0],
    cap: number,
  ): Promise<{ ids: string[]; total: number }> {
    const where = this.buildListWhere(params);
    const total = await this.prisma.order.count({ where });
    if (total > cap) {
      throw new BadRequestException(
        `${total} orders match these filters; one export holds at most ${cap}. Narrow the filters (dates, status, platform) and try again.`,
      );
    }
    const rows = await this.prisma.order.findMany({
      where,
      select: { id: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      // 12CD: a caller that names a sort (the PDF export) gets the list's sort; with none the default above is unchanged (12CC invoice export)
      ...(params?.sortBy || params?.sortOrder ? { orderBy: this.buildListOrderBy(params) } : {}),
      take: cap + 1,
    });
    if (rows.length > cap) {
      throw new BadRequestException(`More than ${cap} orders match these filters; narrow the filters and try again.`);
    }
    return { ids: rows.map((r) => r.id), total: rows.length };
  }

  /**
   * 12CD: the selected order ids that exist, in the All Orders sort order (the very orderBy of the list). Deleted and offloaded orders
   * are NOT filtered out here: the caller classifies them so it can tell the user why an order was left out. One query, no paging.
   */
  async sortIdsForExport(ids: string[], sort: { sortBy?: string; sortOrder?: string }): Promise<string[]> {
    if (ids.length === 0) return [];
    const rows = await this.prisma.order.findMany({
      where: { id: { in: ids } },
      select: { id: true },
      orderBy: this.buildListOrderBy(sort),
    });
    return rows.map((r) => r.id);
  }

  async findByCustomer(
    customerId: string,
    params?: { page?: number; limit?: number },
  ) {
    const page = Math.max(1, Math.floor(Number(params?.page) || 1));
    const limit = Math.min(
      MAX_PAGE_SIZE,
      Math.max(1, Math.floor(Number(params?.limit) || 20)),
    );
    const skip = (page - 1) * limit;

    const [rows, total] = await Promise.all([
      this.prisma.order.findMany({
        where: { customerId, deletedAt: null, offloadedAt: null },
        include: { items: true, payments: true },
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.order.count({ where: { customerId, deletedAt: null, offloadedAt: null } }),
    ]);
    const data = rows.map((o) => toCustomerView(o as any));

    return {
      data,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  // Used by the customer account panel — unlike findOne (admin-only), this
  // verifies the order actually belongs to the requesting customer before
  // returning it.
  async findMyOrder(customerId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, customerId, deletedAt: null, offloadedAt: null },
      include: ORDER_INCLUDE,
    });
    if (!order) throw new NotFoundException('Order not found');
    return toCustomerView(order as any) as typeof order;
  }

  // Customer-visible status timeline. Built from the audit trail, exposing
  // ONLY the status and when it happened — never who did it or any admin
  // data. Ownership is verified first, so another customer's order is a 404.
  // Orders placed before audit logging existed show just "Placed" plus the
  // current status (their earlier steps were never recorded).
  async getMyTimeline(customerId: string, orderId: string) {
    const order = await this.prisma.order.findFirst({
      where: { id: orderId, customerId, deletedAt: null, offloadedAt: null },
      select: { id: true, createdAt: true, status: true },
    });
    if (!order) throw new NotFoundException('Order not found');
    const rows = await this.prisma.auditLog.findMany({
      where: {
        module: 'orders',
        entityId: order.id,
        action: { in: ['order.create_manual', 'order.status_change'] },
      },
      orderBy: { createdAt: 'asc' },
      take: 100,
      select: { action: true, after: true, createdAt: true },
    });
    const events: { status: string; at: Date }[] = [
      { status: OrderStatus.PENDING, at: order.createdAt },
    ];
    for (const r of rows) {
      const status = (r.after as any)?.status;
      if (typeof status === 'string') events.push({ status, at: r.createdAt });
    }
    // Manual order created directly as CONFIRMED: the create event itself
    // carries that status; drop an initial PENDING that never existed.
    if (
      events.length > 1 &&
      events[1].status !== OrderStatus.PENDING &&
      rows[0]?.action === 'order.create_manual'
    ) {
      events.shift();
    }
    // Collapse consecutive duplicates (e.g. a manual order created as Pending).
    const deduped = events.filter(
      (e, i) => i === 0 || e.status !== events[i - 1].status,
    );
    return { currentStatus: order.status, events: deduped };
  }

  // Customer dashboard summary — real counts derived from the customer's
  // own orders only, no placeholder numbers.
  async getMyDashboard(customerId: string) {
    const orders = await this.prisma.order.findMany({
      where: { customerId, deletedAt: null, offloadedAt: null },
      select: {
        id: true,
        status: true,
        createdAt: true,
        orderNumber: true,
        total: true,
        paymentStatus: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const countByStatus = (status: OrderStatus) =>
      orders.filter((o) => o.status === status).length;

    return {
      totalOrders: orders.length,
      pendingOrders: countByStatus(OrderStatus.PENDING),
      processingOrders:
        countByStatus(OrderStatus.PROCESSING) +
        countByStatus(OrderStatus.CONFIRMED) +
        countByStatus(OrderStatus.READY_TO_SHIP) +
        countByStatus(OrderStatus.SHIPPED),
      deliveredOrders: countByStatus(OrderStatus.COMPLETED),
      cancelledOrders: countByStatus(OrderStatus.CANCELLED),
      recentOrders: orders.slice(0, 5),
    };
  }

  // PHASE 11CC: soft-deleted orders are invisible everywhere unless a caller explicitly asks (restore, history).
  async findOne(id: string, opts?: { includeDeleted?: boolean }) {
    const order = await this.prisma.order.findFirst({
      where: { OR: [{ id }, { orderNumber: id }], ...(opts?.includeDeleted ? {} : { deletedAt: null }), offloadedAt: null }, // 11EH: an offloaded order has no items; restore it first
      include: ORDER_INCLUDE,
    });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  // GUEST ORDER TRACKING FIX (see latest audit, item 6) — public, but only
  // returns anything when BOTH the order number AND the phone number on
  // that order match exactly; the same "not found" is returned whether the
  // order number doesn't exist or the phone doesn't match it, so this can't
  // be used to enumerate valid order numbers or confirm a phone number is
  // associated with any particular order. Deliberately a narrow `select`
  // (not the full ORDER_INCLUDE admin/account shape) — no payment records,
  // no coupon internals, no invoice — just what a customer needs to see
  // their own order's status and contents.
  async trackOrder(orderNumber: string, phone: string) {
    const order = await this.prisma.order.findFirst({
      where: { orderNumber, customerPhone: phone, deletedAt: null, offloadedAt: null },
      select: {
        orderNumber: true,
        status: true,
        paymentStatus: true,
        createdAt: true,
        customerName: true,
        shippingAddress: true,
        deliveryZoneNameSnapshot: true,
        subtotal: true,
        discountAmount: true,
        deliveryCharge: true,
        platformFee: true,
        feeKind: true,
        total: true,
        items: {
          select: {
            productNameSnapshot: true,
            skuSnapshot: true,
            quantity: true,
            unitPrice: true,
            lineTotal: true,
          },
        },
      },
    });
    if (!order) {
      throw new NotFoundException(
        'No order found with that order number and phone number combination.',
      );
    }
    return order;
  }

  async update(id: string, dto: UpdateOrderDto, actorId?: string) {
    const order = await this.findOne(id);
    await assertNotHistoricalOrder(order as any, this.prisma as any); // PHASE 08A: historical imported orders are read-only
    // ORDER HISTORY (11CB): the DETAILS_EDITED event is written in the same transaction as the update. Field NAMES only —
    // never the customer's name/phone/address values. An update that changes no value records no event.
    const changedFields = changedDetailFields(order as any, dto as any);
    const updated = await this.prisma.$transaction(async (tx) => {
      // 11ED-A: row lock + deleted guard. A concurrent soft delete commits first => 0 rows => 409, nothing is written.
      const guard = await tx.order.updateMany({
        where: { id: order.id, deletedAt: null },
        data: { updatedAt: new Date() },
      });
      if (guard.count === 0) {
        throw new ConflictException(`Order ${order.orderNumber} was changed or deleted by another request — please refresh and try again.`);
      }
      const row = await tx.order.update({
        where: { id: order.id },
        data: dto,
        include: ORDER_INCLUDE,
      });
      if (changedFields.length) {
        await recordOrderEvent(tx as any, {
          orderId: order.id,
          orderNumber: order.orderNumber,
          type: 'DETAILS_EDITED',
          ...staffActor(actorId),
          channel: (order as any).creationChannel ?? null,
          // 11EI: old/new per field (PII as masked preview + digest, see order-audit.util). Visible only with orders.audit.
          metadata: { fields: changedFields, fieldChanges: diffFields(order as any, dto as any, DETAIL_FIELDS) },
        });
      }
      return row;
    });
    // Field names only — never the customer's name/phone/address values.
    await this.audit({
      actorId,
      action: 'order.update_details',
      entityId: order.id,
      after: {
        fields: Object.keys(dto).filter((k) => (dto as any)[k] !== undefined),
      },
    });
    return updated;
  }

  // ITEM / QUANTITY EDIT (PENDING website or manual orders only).
  //
  // Safe-edit rules, all enforced here on the server:
  //  - only PENDING orders (stock is reserved, no invoice, nothing shipped) and never imported orders;
  //  - the order must be unpaid with at most one untouched COD payment row (a received/refunded payment is never
  //    rewritten); that single UNPAID row's amount is kept equal to the new total;
  //  - stock moves only by the DIFFERENCE per variation, atomically (guarded decrement / increment + StockLedger), so a
  //    failed edit rolls back completely;
  //  - lines that already existed keep the unit price (and campaign link) they were sold at; only newly added lines are
  //    priced with the current rules (resolveEffectivePrice), so an edit never silently re-prices what the customer saw;
  //  - discount, delivery charge and total are recomputed with the SAME rules as checkout (coupon formula, zone tiers,
  //    admin rules); the platform fee stays the snapshot taken at order time, EXCEPT a storefront COD fee (feeKind COD), which is recomputed as
  //    1% of the new product price so fee and total stay consistent (MP11);
  //  - an edit that would break the redeemed coupon's minimum order value is rejected, never silently dropped.
  //
  // PHASE 11CB — stock + history foundation for this edit:
  //  - the stock effect is planned as a per-variation NET delta (planOrderStockDelta) and applied by applyOrderStockMoves
  //    inside this transaction: a bigger quantity deducts only the difference, a smaller one restores only the
  //    difference, a removed line restores its whole quantity, a swapped line restores the old variation and deducts the
  //    new one, and an unchanged line moves nothing;
  //  - every movement and the history event carry a replay key derived from this operation (the optional Idempotency-Key
  //    header, else the order's edit revision), so a retried request can never move the same stock twice;
  //  - the ITEMS_EDITED history event (who / when / what changed / which stock moved) commits or rolls back together
  //    with the edit itself;
  //  - imported orders stay stock-neutral: they are rejected above and, as a second line of defence, plan no moves.
  async updateItems(id: string, dto: UpdateOrderItemsDto, actorId?: string, rawIdempotencyKey?: string | null) {
    const pre = await this.findOne(id);
    await assertNotHistoricalOrder(pre as any, this.prisma as any); // PHASE 08A: historical imported orders are read-only
    const clientKey = normalizeIdempotencyKey(rawIdempotencyKey);
    if (rawIdempotencyKey && !clientKey) {
      throw new BadRequestException('Idempotency-Key must be 16-100 URL-safe characters (letters, digits, "_" or "-")');
    }
    // PHASE 11CC pricing overrides (line unit price, discount, delivery charge / zone) need `orders.edit_pricing`,
    // enforced server-side before anything is read or written. actorId === undefined = trusted internal caller (same
    // convention as orders.force_process in updateStatus).
    const priceOverrideFields = [
      ...(dto.items.some((l) => l.unitPrice !== undefined) ? ['unitPrice'] : []),
      ...(dto.discountAmount !== undefined ? ['discountAmount'] : []),
      ...(dto.deliveryCharge !== undefined ? ['deliveryCharge'] : []),
      ...(dto.platformFee !== undefined ? ['platformFee'] : []),
      ...(dto.deliveryZoneId !== undefined ? ['deliveryZoneId'] : []),
    ];
    if (priceOverrideFields.length && actorId !== undefined) {
      const canEditPricing = await this.permissions.userHasPermission(actorId, 'orders.edit_pricing');
      if (!canEditPricing) {
        throw new ForbiddenException('Changing prices, discount, delivery charge or delivery zone requires the "orders.edit_pricing" permission.');
      }
    }
    // The signature covers the pricing overrides too, so a reused Idempotency-Key with different prices is rejected.
    const requestSignature =
      itemsSignature(dto.items) +
      (priceOverrideFields.length
        ? `#${JSON.stringify([dto.items.map((l) => [l.productId, l.productVariationId ?? '', l.unitPrice ?? null]).sort(), dto.discountAmount ?? null, dto.deliveryCharge ?? null, dto.platformFee ?? null, dto.deliveryZoneId ?? null])}`
        : '');
    // A retry of an edit that already committed returns the order as it is now (no second edit, no second stock move) —
    // checked before the status guard, because the first attempt may have been followed by a status change.
    if (clientKey && !dto.dryRun && (await this.hasEditReplay(this.prisma, pre.id, clientKey, requestSignature))) {
      return pre as any;
    }
    if (isStockNeutralOrder(pre as any)) {
      throw new BadRequestException('Imported orders keep the items recorded by the source and cannot be edited');
    }
    // Pending orders remain editable; a Super Admin can also edit Processing orders. Every other actor/status stays locked.
    const maybeOverride = pre.status === OrderStatus.PROCESSING;
    const actorIsSuperAdmin = maybeOverride ? await this.isSuperAdminActor(actorId) : false;
    const gate = itemsEditStatusGate({
      status: pre.status,
      actorIsSuperAdmin,
      windowOpen: false,
    });
    if (!gate.allowed) {
      throw new BadRequestException(gate.reason);
    }
    const viaOverride = gate.viaOverride;
    const seenKeys = new Set<string>();
    for (const l of dto.items) {
      const k = `${l.productId}:${l.productVariationId ?? ''}`;
      if (seenKeys.has(k)) throw new BadRequestException('The same product/variation appears more than once; combine the quantities');
      seenKeys.add(k);
    }

    const touchedVariationIds = new Set<string>();
    let before: any;
    let after: any;
    let result: any;
    let replayed = false;
    // 00G: true when an issued invoice existed and was deliberately left as issued by an override-window edit (audited below).
    let invoiceKeptUnchanged = false;
    try {
      result = await this.prisma.$transaction(async (tx) => {
        // Row lock + compare-and-swap on status: a concurrent status change / edit serialises here.
        const locked = await tx.order.updateMany({
          where: { id: pre.id, status: viaOverride ? OrderStatus.PROCESSING : OrderStatus.PENDING, deletedAt: null },
          data: { updatedAt: new Date() },
        });
        if (locked.count === 0) {
          throw new ConflictException(`Order ${pre.orderNumber} was changed by another request — please refresh and try again.`);
        }
        const current = await tx.order.findUniqueOrThrow({
          where: { id: pre.id },
          include: { items: true, payments: true, invoice: true },
        });
        // 00G: an issued invoice still blocks everyone; only the override window lifts it, and the invoice is never rewritten
        // (it keeps its frozen snapshot - see Invoice.snapshot).
        if (invoiceBlocksItemsEdit({ hasInvoice: !!current.invoice, viaOverride })) {
          throw new BadRequestException('An invoice has already been issued for this order; items can no longer be edited');
        }
        invoiceKeptUnchanged = viaOverride && !!current.invoice;
        const payments = current.payments ?? [];
        if (
          current.paymentStatus !== PaymentStatus.UNPAID ||
          payments.length > 1 ||
          payments.some((p: any) => p.status !== PaymentStatus.UNPAID || p.txnId)
        ) {
          throw new BadRequestException('This order has payment activity; items cannot be edited. Contact an administrator to handle it as a refund/return.');
        }

        // Replay guard, re-checked UNDER the order lock: a concurrent retry that committed first is recognised here.
        const revision = await tx.orderEvent.count({ where: { orderId: current.id, type: 'ITEMS_EDITED' } });
        const operationKey = buildEditOperationKey(current.id, { clientKey, revision });
        if (clientKey && !dto.dryRun && (await this.hasEditReplay(tx, current.id, clientKey, requestSignature))) {
          replayed = true;
          return tx.order.findUniqueOrThrow({ where: { id: current.id }, include: ORDER_INCLUDE });
        }

        const now = new Date();
        const oldByVariation = new Map<string, any>();
        for (const it of current.items) oldByVariation.set(it.productVariationId ?? `p:${it.productId}`, it);

        const resolved: any[] = [];
        const campaignDemand = new Map<string, CampaignDemand>();
        for (const line of dto.items) {
          const product = await tx.product.findUnique({
            where: { id: line.productId },
            include: activePromotionsInclude(now),
          });
          if (!product) throw new BadRequestException(`Product ${line.productId} not found`);
          let variation: any;
          if (line.productVariationId) {
            variation = await tx.productVariation.findUnique({ where: { id: line.productVariationId }, include: { inventory: true } });
            if (!variation || variation.productId !== product.id) {
              throw new BadRequestException(`Variation ${line.productVariationId} not found for this product`);
            }
          } else {
            const variations = await tx.productVariation.findMany({ where: { productId: product.id }, include: { inventory: true } });
            if (variations.length !== 1) throw new BadRequestException(`Please specify a variation for "${product.name}"`);
            variation = variations[0];
          }
          const old = oldByVariation.get(variation.id);
          const oldQty = old ? old.quantity : 0;
          const delta = line.quantity - oldQty;
          // Availability is only required for lines that are new or grow; shrinking or keeping a line must always work.
          if (delta > 0 && (!product.isActive || !product.isPublished)) {
            throw new BadRequestException(`"${product.name}" is currently not available for purchase`);
          }
          const priced = resolveEffectivePrice(variation, product.campaigns, product.flashSales);
          const unitPrice = line.unitPrice !== undefined ? line.unitPrice : old ? Number(old.unitPrice) : priced.unitPrice;
          const campaignId = old ? (old.campaignId ?? null) : priced.source === 'campaign' ? priced.contextId : null;
          if (delta > 0 && campaignId && priced.source === 'campaign' && priced.contextId === campaignId && typeof priced.campaignStockLimit === 'number') {
            const key = `${campaignId}:${product.id}`;
            const d = campaignDemand.get(key) ?? { campaignId, productId: product.id, productName: product.name, limit: priced.campaignStockLimit, quantity: 0 };
            d.quantity += delta;
            campaignDemand.set(key, d);
          }
          resolved.push({
            product, variation, inventory: variation.inventory, quantity: line.quantity, oldQty, delta, unitPrice, campaignId, old,
            offerName: line.unitPrice === undefined ? priced.offerName : null,
            offerType: line.unitPrice === undefined && priced.source !== 'regular' ? priced.source : null,
            offerBasePrice: line.unitPrice === undefined && priced.source !== 'regular' ? priced.offerBasePrice : null,
          });
        }
        await this.enforceCampaignStockLimits(tx, campaignDemand, !dto.dryRun);

        // Lines that were removed entirely give their stock back: planOrderStockDelta nets them (new quantity 0) below.

        // ---- totals (same rules as checkout) ----
        let subtotal = resolved.reduce((s, r) => s + r.unitPrice * r.quantity, 0);
        let discountAmount = 0;
        let deliveryCoupon: any = null;
        if (current.couponId) {
          const coupon = await tx.coupon.findUnique({ where: { id: current.couponId } });
          if (coupon) {
            if (coupon.minOrderValue && subtotal < Number(coupon.minOrderValue)) {
              throw new BadRequestException(`This change would drop the order below the minimum order value (${coupon.minOrderValue}) of the coupon it used`);
            }
            if (coupon.discountScope === CouponDiscountScope.DELIVERY) deliveryCoupon = coupon;
            else {
              discountAmount = discountOnSubtotal(subtotal, coupon.discountType, Number(coupon.discountValue));
              // MINI PHASE 00B: if the stored discount is NOT what the coupon calculated on the OLD subtotal, an admin set it by
              // hand - keep that manual figure (clamped to the new subtotal) instead of silently replacing it with the coupon's.
              const oldAuto = discountOnSubtotal(Number(current.subtotal), coupon.discountType, Number(coupon.discountValue));
              if (roundAmount(Number(current.discountAmount)) !== oldAuto) {
                discountAmount = Math.min(Number(current.discountAmount) || 0, roundAmount(subtotal));
              }
            }
          }
        } else {
          // MINI PHASE 00B: an order WITHOUT a coupon can still carry an admin-set discount. It is kept (clamped to the new
          // subtotal) instead of being silently reset to 0 by a later item edit; an explicit dto.discountAmount still wins below.
          discountAmount = Math.min(Number(current.discountAmount) || 0, roundAmount(subtotal));
        }
        let deliveryCharge = Number(current.deliveryCharge);
        let zoneName = current.deliveryZoneNameSnapshot;
        const zoneId = dto.deliveryZoneId ?? current.deliveryZoneId;
        if (dto.deliveryZoneId) {
          const requested = await tx.deliveryCharge.findUnique({ where: { id: dto.deliveryZoneId } });
          if (!requested) throw new BadRequestException('Delivery zone not found');
        }
        if (zoneId) {
          const zone = await tx.deliveryCharge.findUnique({ where: { id: zoneId } });
          if (zone) {
            const activeRules = await tx.deliveryChargeRule.findMany({ where: { isActive: true }, orderBy: { priority: 'asc' } });
            deliveryCharge = quoteDeliveryCharge({
              zone,
              weightKg: totalWeightKg(resolved.map((r) => ({ weight: r.variation?.weight, quantity: r.quantity }))),
              orderAmount: subtotal,
              totalQuantity: resolved.reduce((s, r) => s + r.quantity, 0),
              rules: activeRules,
              deliveryCoupon,
            });
            zoneName = zone.zoneName;
          }
        }
        subtotal = roundAmount(subtotal);
        // PHASE 11CC manual overrides (permission checked above). Applied AFTER the standard computation, validated, and
        // always followed by the same total formula, so total = subtotal - discount + delivery + platformFee holds.
        if (dto.discountAmount !== undefined) {
          if (dto.discountAmount > subtotal) throw new BadRequestException('The discount cannot be larger than the order subtotal');
          discountAmount = dto.discountAmount;
        }
        if (dto.deliveryCharge !== undefined) deliveryCharge = dto.deliveryCharge;
        discountAmount = roundAmount(discountAmount);
        deliveryCharge = roundAmount(deliveryCharge);
        // MP11: a storefront COD order's fee is 1% of the product price, so it follows the new subtotal when items change
        // (same computeCodFee as checkout; an explicit admin override still wins). Every other order - all historical
        // PLATFORM-kind orders and admin-created orders - keeps the fee snapshot taken at order time.
        const isCodFeeOrder = (current as any).feeKind === FEE_KIND_COD;
        const platformFee = feeAfterItemEdit({
          feeKind: (current as any).feeKind,
          currentFee: Number(current.platformFee),
          newSubtotal: subtotal,
          override: dto.platformFee ?? ((current as any).codFeeManual ? Number(current.platformFee) : undefined),
        });
        const total = roundAmount(subtotal - discountAmount + deliveryCharge + platformFee);

        before = {
          items: current.items.map((i: any) => ({ productId: i.productId, variationId: i.productVariationId, quantity: i.quantity })),
          subtotal: Number(current.subtotal), discountAmount: Number(current.discountAmount), deliveryCharge: Number(current.deliveryCharge), total: Number(current.total),
        };
        after = {
          items: resolved.map((r) => ({ productId: r.product.id, variationId: r.variation.id, quantity: r.quantity })),
          subtotal, discountAmount, deliveryCharge, total,
        };

        if (dto.dryRun) {
          throw new DryRunPreview({
            items: resolved.map((r) => ({
              productId: r.product.id,
              productVariationId: r.variation.id,
              productName: r.old?.productNameSnapshot ?? r.product.name,
              sku: r.variation.sku ?? null,
              unitPrice: r.unitPrice,
              quantity: r.quantity,
              lineTotal: roundAmount(r.unitPrice * r.quantity),
              availableStock: r.inventory?.quantity ?? null,
              isNew: !r.old,
            })),
            subtotal, discountAmount, deliveryCharge, platformFee, total,
            previousTotal: Number(current.total),
          });
        }

        // ---- stock: only the NET difference per variation, atomically, replay-safe ----
        const oldLines = current.items.map((it: any) => ({ productVariationId: it.productVariationId, quantity: it.quantity }));
        const newLines = resolved.map((r: any) => ({ productVariationId: r.variation.id, quantity: r.quantity }));
        const names: Record<string, string> = {};
        for (const it of current.items) if (it.productVariationId) names[it.productVariationId] = it.productNameSnapshot;
        for (const r of resolved) names[r.variation.id] = r.product.name;
        const plan = planOrderStockDelta(oldLines, newLines, { stockNeutral: isStockNeutralOrder(current as any) });
        const appliedMoves = await applyOrderStockMoves(tx as any, plan, {
          orderId: current.id,
          operationKey,
          reason: `Order ${current.orderNumber} items edited`,
          names,
          createdById: actorId ?? null,
        });
        for (const m of appliedMoves) if (!m.skipped) touchedVariationIds.add(m.variationId);

        await tx.orderItem.deleteMany({ where: { orderId: current.id } });
        await tx.orderItem.createMany({
          data: resolved.map((r) => ({
            orderId: current.id,
            productId: r.product.id,
            productVariationId: r.variation.id,
            productNameSnapshot: r.old?.productNameSnapshot ?? r.product.name,
            skuSnapshot: r.old?.skuSnapshot ?? r.variation.sku ?? null,
            unitPrice: r.unitPrice,
            quantity: r.quantity,
            lineTotal: roundAmount(r.unitPrice * r.quantity),
            campaignId: r.campaignId ?? null,
            // 11CA: the lines are rebuilt here, so a retained line must carry its original order-time snapshots
            // forward (they would otherwise be wiped by any edit). A line added by this edit only gets what is
            // actually known now (current variation / product); label and campaign name stay NULL.
            ...(r.old
              ? {
                  listPriceSnapshot: r.old.listPriceSnapshot ?? null,
                  discountAmountSnapshot: r.old.discountAmountSnapshot ?? null,
                  purchasePriceSnapshot: r.old.purchasePriceSnapshot ?? null,
                  variationLabelSnapshot: r.old.variationLabelSnapshot ?? null,
                  imageSnapshot: r.old.imageSnapshot ?? null,
                  weightSnapshot: r.old.weightSnapshot ?? null,
                  campaignNameSnapshot: r.old.campaignNameSnapshot ?? null,
                  promotionTypeSnapshot: r.old.promotionTypeSnapshot ?? null,
                  promotionNameSnapshot: r.old.promotionNameSnapshot ?? null,
                  promotionBasePriceSnapshot: r.old.promotionBasePriceSnapshot ?? null,
                  promotionDiscountAmountSnapshot: r.old.promotionDiscountAmountSnapshot ?? null,
                }
              : buildItemSnapshotFields({
                  variation: r.variation,
                  product: r.product,
                  unitPrice: r.unitPrice,
                  campaignName: r.offerType === 'campaign' ? r.offerName : null,
                  promotionType: r.offerType,
                  promotionName: r.offerName,
                  promotionBasePrice: r.offerBasePrice,
                })),
          })),
        });
        await tx.order.update({
          where: { id: current.id },
          data: {
            subtotal, discountAmount, deliveryCharge, total, deliveryZoneNameSnapshot: zoneName,
            ...(dto.platformFee !== undefined || isCodFeeOrder ? { platformFee } : {}),
            ...(isCodFeeOrder ? { codFeeSnapshot: platformFee, codFeeManual: dto.platformFee !== undefined || !!(current as any).codFeeManual } : {}),
            ...(dto.deliveryZoneId && dto.deliveryZoneId !== current.deliveryZoneId ? { deliveryZoneId: dto.deliveryZoneId } : {}),
          },
        });
        // Keep the single untouched COD row consistent with the new total (checked above: UNPAID, no txn id).
        if (payments.length === 1) {
          await tx.payment.update({ where: { id: payments[0].id }, data: { amount: total } });
        }

        // ORDER HISTORY: who / when / what changed. Written in this transaction; an edit that changed nothing records nothing.
        const changes = diffOrderLines(
          current.items.map((it: any) => ({ productVariationId: it.productVariationId, productId: it.productId, quantity: it.quantity, name: it.productNameSnapshot })),
          resolved.map((r: any) => ({ productVariationId: r.variation.id, productId: r.product.id, quantity: r.quantity, name: r.old?.productNameSnapshot ?? r.product.name })),
        );
        const totalsChanged =
          before.subtotal !== subtotal || before.discountAmount !== discountAmount || before.deliveryCharge !== deliveryCharge || before.total !== total ||
          roundAmount(Number(current.platformFee)) !== platformFee;
        const priceChanges = resolved
          .filter((r: any) => r.old && Number(r.old.unitPrice) !== r.unitPrice)
          .map((r: any) => ({ variationId: r.variation.id, from: Number(r.old.unitPrice), to: r.unitPrice }));
        const zoneChanged = !!dto.deliveryZoneId && dto.deliveryZoneId !== current.deliveryZoneId;
        if (changes.length || totalsChanged || priceChanges.length || zoneChanged) {
          await recordOrderEvent(tx as any, {
            orderId: current.id,
            orderNumber: current.orderNumber,
            type: 'ITEMS_EDITED',
            ...staffActor(actorId),
            dedupeKey: buildOrderEventDedupeKey('items', operationKey),
            metadata: {
              requestSignature,
              ...(clientKey ? { idempotencyKey: clientKey } : { revision }),
              changes,
              ...(priceChanges.length ? { priceChanges } : {}),
              ...(priceOverrideFields.length ? { pricingOverrides: priceOverrideFields } : {}),
              ...(zoneChanged ? { deliveryZone: { from: current.deliveryZoneId ?? null, to: dto.deliveryZoneId } } : {}),
              // 00G: this edit was possible only because of the Super Admin override (and an issued invoice, if any, was not changed).
              ...(viaOverride ? { superAdminOverrideEdit: true, ...(current.invoice ? { invoiceKeptUnchanged: true } : {}) } : {}),
              stockMoves: appliedMoves.map((m) => ({ variationId: m.variationId, delta: m.delta, ledger: m.ledgerType, ...(m.skipped ? { skipped: true } : {}) })),
              totals: {
                before: { subtotal: before.subtotal, discountAmount: before.discountAmount, deliveryCharge: before.deliveryCharge, platformFee: Number(current.platformFee ?? 0), total: before.total },
                after: { subtotal, discountAmount, deliveryCharge, platformFee, total },
              },
            },
          });
        }
        return tx.order.findUniqueOrThrow({ where: { id: current.id }, include: ORDER_INCLUDE });
      });
    } catch (err) {
      if (err instanceof DryRunPreview) return err.preview as any;
      if (err instanceof InsufficientStockError) throw new BadRequestException(err.message);
      throw err;
    }

    if (replayed) return result;
    if (touchedVariationIds.size) await this.refreshProductsAfterStockChange([...touchedVariationIds]);
    await this.audit({
      actorId,
      action: 'order.update_items',
      entityId: pre.id,
      before,
      after: viaOverride ? { ...after, superAdminOverrideEdit: true, ...(invoiceKeptUnchanged ? { invoiceKeptUnchanged: true } : {}) } : after,
    });
    return result;
  }

  // True when an item edit with this client Idempotency-Key already committed for this order. The same key reused for a
  // DIFFERENT change is a client bug: rejected, never silently treated as a retry.
  private async hasEditReplay(db: any, orderId: string, clientKey: string, requestSignature: string): Promise<boolean> {
    const dedupeKey = buildOrderEventDedupeKey('items', buildEditOperationKey(orderId, { clientKey, revision: 0 }));
    const prior = await db.orderEvent.findUnique({ where: { dedupeKey } });
    if (!prior) return false;
    const priorSignature = (prior.metadata as any)?.requestSignature;
    if (priorSignature && priorSignature !== requestSignature) {
      throw new ConflictException('This Idempotency-Key was already used for a different item change; use a new key for a new edit.');
    }
    return true;
  }

  // PHASE 11CB — typed per-order change history (OrderEvent): who changed the order, when, and what changed. Newest
  // first, bounded. Independent of getHistory() below (which keeps serving the audit-log timeline unchanged).
  async getChangeHistory(id: string, limit = 100, opts: { detail?: boolean } = {}) {
    const order = await this.findOne(id, { includeDeleted: true });
    const rows = await this.queryCombinedHistory(order.id, limit);
    // 11EI: old/new detail needs orders.audit; callers with only orders.view get the same events minus that detail.
    if (opts.detail) {
      return rows;
    }
    return rows.map((r: any) => {
      const redacted = redactAuditEvent(r);
      if (redacted.type !== 'LEGACY_AUDIT' || !redacted.metadata) {
        return redacted;
      }
      const {
        legacyBefore: _before,
        legacyAfter: _after,
        ...metadata
      } = redacted.metadata;
      return { ...redacted, metadata };
    });
  }

  /**
   * 11EI: full audit trail of one order by id — works when the order row is soft-deleted or offloaded (the events are
   * kept, no FK) and even when the order no longer exists. Always full detail: callers must hold orders.audit.
   */
  async getAuditTrail(orderId: string, limit = 200) {
    return this.queryCombinedHistory(orderId, limit);
  }

  private async queryCombinedHistory(orderId: string, limit: number) {
    const [events, audits] = await Promise.all([
      this.queryEvents({ orderId }, limit),
      this.prisma.auditLog.findMany({
        where: { module: 'orders', entityId: orderId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: Math.min(Math.max(Math.trunc(limit) || 100, 1), 200),
        select: {
          id: true, action: true, before: true, after: true, actorId: true, createdAt: true,
          actor: { select: { id: true, name: true } },
        },
      }),
    ]);
    return mergeOrderHistory(events as any[], audits as any[]);
  }

  /** 11EI: cross-order audit search (type / actor / channel / date range), newest first, bounded. */
  async searchAuditEvents(f: { type?: string; actorId?: string; channel?: string; from?: Date; to?: Date; orderNumber?: string; limit?: number }) {
    const where: any = {};
    if (f.type) where.type = f.type;
    if (f.actorId) where.actorId = f.actorId;
    if (f.channel) where.channel = f.channel;
    if (f.orderNumber) where.orderNumberSnapshot = f.orderNumber;
    if (f.from || f.to) where.createdAt = { ...(f.from ? { gte: f.from } : {}), ...(f.to ? { lte: f.to } : {}) };
    return this.queryEvents(where, f.limit ?? 100);
  }

  private queryEvents(where: Record<string, unknown>, limit: number) {
    return this.prisma.orderEvent.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: Math.min(Math.max(Math.trunc(limit) || 100, 1), 200),
      select: {
        id: true,
        orderId: true,
        orderNumberSnapshot: true,
        type: true,
        fromStatus: true,
        toStatus: true,
        fromPaymentStatus: true,
        toPaymentStatus: true,
        actorType: true,
        actorId: true,
        actor: { select: { id: true, name: true } },
        channel: true,
        note: true,
        metadata: true,
        createdAt: true,
      },
    });
  }

  // Status/payment history for the admin detail screen, built from the audit
  // log (there is no dedicated status-history table, and none was added).
  // Bounded to the most recent 100 entries.
  async getHistory(id: string) {
    const order = await this.findOne(id, { includeDeleted: true });
    const rows = await this.prisma.auditLog.findMany({
      where: { module: 'orders', entityId: order.id },
      orderBy: { createdAt: 'desc' },
      take: 100,
      select: {
        id: true,
        action: true,
        before: true,
        after: true,
        createdAt: true,
        actor: { select: { id: true, name: true } },
      },
    });
    return rows;
  }

  /**
   * Failed-delivery parcel tracking: PENDING (awaiting the returned parcel) -> RECEIVED (it reached the
   * store). Only valid while the order is FAILED_DELIVERY; the main order status is not touched.
   * The change is recorded in the audit log (who, when, before/after).
   */
  async setFailedDeliveryStatus(
    id: string,
    status: 'PENDING' | 'RECEIVED',
    actorId?: string,
  ) {
    const order = await this.findOne(id);
    await assertNotHistoricalOrder(order as any, this.prisma as any); // PHASE 08A: historical imported orders are read-only
    if (order.status !== OrderStatus.FAILED_DELIVERY) {
      throw new BadRequestException(
        'Only an order in Failed Delivery has a failed-delivery receipt status',
      );
    }
    const before =
      (order as { failedDeliveryStatus?: string | null })
        .failedDeliveryStatus ?? 'PENDING';
    if (before === status) return order;
    // ORDER HISTORY (11CB/11DA): the receipt change and its event commit (or roll back) together. A lost race
    // (count 0) throws inside the transaction, so no event is left behind for a change that did not happen.
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id: order.id, status: OrderStatus.FAILED_DELIVERY, deletedAt: null },
        data: {
          failedDeliveryStatus: status,
          failedDeliveryUpdatedAt: new Date(),
        },
      });
      if (count === 0)
        throw new ConflictException(
          'The order changed in the meantime; refresh and try again.',
        );
      await recordOrderEvent(tx as any, {
        orderId: order.id,
        orderNumber: order.orderNumber,
        type: 'FAILED_DELIVERY_RECEIPT_CHANGED',
        ...staffActor(actorId),
        metadata: { field: 'failedDeliveryStatus', from: before, to: status },
      });
    });
    await this.audit({
      actorId,
      action: 'order.failed_delivery_status',
      entityId: order.id,
      before: { failedDeliveryStatus: before },
      after: { failedDeliveryStatus: status },
    });
    return this.findOne(id);
  }

  // ---------------------------------------------------------------------------------------------------------------
  // MINI PHASE 00G - Super Admin "move to Processing" override and the edit window it opens (rules: order-processing-override.util.ts)
  // ---------------------------------------------------------------------------------------------------------------

  /**
   * True only for an ACTIVE user whose stored role is SUPER_ADMIN, read from the database (not from the token). This is the
   * server-side authority for the override; the controller's @Roles(SUPER_ADMIN) is the first gate and this is the second.
   * An RBAC permission (even orders.force_process) never makes someone a Super Admin here.
   */
  async isSuperAdminActor(actorId?: string | null): Promise<boolean> {
    if (!actorId) return false;
    const user: any = await this.prisma.user.findUnique({ where: { id: actorId }, select: { role: true, isActive: true } });
    return !!user && user.isActive !== false && user.role === Role.SUPER_ADMIN;
  }

  /** The most recent STATUS_CHANGED event of an order (the override window is decided by this one row). */
  private async latestStatusEvent(db: any, orderId: string) {
    return db.orderEvent.findFirst({
      where: { orderId, type: 'STATUS_CHANGED' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { type: true, fromStatus: true, toStatus: true, metadata: true, createdAt: true },
    });
  }

  /**
   * May THIS actor edit the items / amounts of THIS order because of the override? True only for a Super Admin, only while the
   * order is PROCESSING, and only while its latest status change is the override. `db` may be a transaction client, so the
   * answer can be re-judged under the order lock. Used by updateItems and by the third-party edit (OrderCrudService).
   */
  async superAdminEditWindowOpen(actorId: string | undefined, orderId: string, db: any = this.prisma): Promise<boolean> {
    if (!(await this.isSuperAdminActor(actorId))) return false;
    return this.overrideWindowOpenFor(db, orderId);
  }

  /** The window itself (order is PROCESSING and its latest status change is the override); no actor check. */
  private async overrideWindowOpenFor(db: any, orderId: string): Promise<boolean> {
    const row: any = await db.order.findUnique({ where: { id: orderId }, select: { status: true } });
    if (!row) return false;
    return isOverrideWindowOpen(row.status, await this.latestStatusEvent(db, orderId));
  }

  /** What the Super Admin UI may offer for this order. Super Admin only (a 403 for anyone else, like the move itself). */
  async getProcessingOverrideState(id: string, actorId: string): Promise<ProcessingOverrideState> {
    if (!(await this.isSuperAdminActor(actorId))) {
      throw new ForbiddenException('Only a Super Admin can use the Processing override.');
    }
    const order = await this.findOne(id);
    return buildProcessingOverrideState({
      orderId: order.id,
      status: order.status,
      latestStatusEvent: await this.latestStatusEvent(this.prisma, order.id),
    });
  }

  /**
   * Super Admin only: move the order to PROCESSING from ANY other status. Reuses updateStatus() for the move itself, so the
   * stock effect, the compare-and-swap against a concurrent change, the invoice rule, the STATUS_CHANGED history event and the
   * audit log entry are the ones every status change already has; the override only lifts the transition table and the
   * per-status permission, and stamps the event/audit entry as a Super Admin override (previous status, new status, actor and
   * time are the event's own columns).
   */
  async overrideToProcessing(id: string, actorId: string) {
    const actorIsSuperAdmin = await this.isSuperAdminActor(actorId);
    // refused BEFORE the order is even read, so a non-Super-Admin learns nothing about it
    const first = decideProcessingOverride({ status: OrderStatus.PENDING, actorIsSuperAdmin, windowOpen: false });
    if (!first.ok) throw new ForbiddenException(first.message);

    const order = await this.findOne(id);
    await assertNotHistoricalOrder(order as any, this.prisma as any); // PHASE 08A: historical imported orders are read-only
    const windowOpen = isOverrideWindowOpen(order.status, await this.latestStatusEvent(this.prisma, order.id));
    const verdict = decideProcessingOverride({ status: order.status, deleted: !!(order as any).deletedAt, actorIsSuperAdmin, windowOpen });
    if (!verdict.ok) {
      if (verdict.code === 'NOT_SUPER_ADMIN') throw new ForbiddenException(verdict.message);
      throw new ConflictException(verdict.message);
    }
    if (verdict.kind === 'ALREADY_UNLOCKED') return order;
    return this.updateStatus(id, OrderStatus.PROCESSING, actorId, { superAdminOverride: true });
  }

  // MINI PHASE 00G: `opts.superAdminOverride` is set ONLY by overrideToProcessing() below (never by a controller or a DTO).
  // It lifts exactly two checks - the transition table and the per-status permission - and only for a move to PROCESSING by an
  // actor who is re-verified here as a Super Admin. Everything else in this method (compare-and-swap, stock effect, invoice,
  // history event, audit) is the unchanged ordinary path.
  async updateStatus(id: string, status: OrderStatus, actorId?: string, opts: { superAdminOverride?: boolean } = {}) {
    const order = await this.findOne(id);
    await assertNotHistoricalOrder(order as any, this.prisma as any); // PHASE 08A: historical imported orders are read-only
    const superAdminOverride = opts.superAdminOverride === true;
    if (superAdminOverride) {
      if (status !== OrderStatus.PROCESSING) {
        throw new BadRequestException('The Super Admin override can only move an order to PROCESSING.');
      }
      if (!actorId || !(await this.isSuperAdminActor(actorId))) {
        throw new ForbiddenException('Only a Super Admin can move an order to Processing from any status.');
      }
    }

    if (order.status === status) return order;

    // A re-open request must be authorized before the transition table can reveal whether this particular
    // status pair is valid. The permission does not make an invalid transition valid; it only ensures that
    // callers without the explicit re-open grant receive the authorization result first.
    const isSensitiveReopen = SENSITIVE_REOPEN_TRANSITIONS.some(
      (t) => t.from === order.status && t.to === status,
    );
    if (!superAdminOverride && isSensitiveReopen && actorId !== undefined) {
      const canForceProcess = await this.permissions.userHasPermission(
        actorId,
        'orders.force_process',
      );
      if (!canForceProcess) {
        throw new ForbiddenException(
          `Reopening order ${order.orderNumber} from ${order.status} back to ${status} requires the "orders.force_process" permission.`,
        );
      }
    }

    const allowed = ALLOWED_TRANSITIONS[order.status];
    if (!superAdminOverride && !allowed.includes(status)) {
      throw new BadRequestException(
        `Cannot move an order from ${order.status} to ${status}`,
      );
    }

    // ORDER PROCESSING PERMISSION (RBAC foundation phase, section 7) —
    // enforced server-side, before any write is attempted (not just hidden
    // on the frontend — see PermissionsGuard's own comment on why backend
    // enforcement is mandatory here). `actorId` is who's asking (see
    // OrdersController.updateStatus's @CurrentUser()) — future trusted
    // system/automation callers (e.g. an eventual courier webhook handler)
    // call this service method directly without going through the
    // permission-checked HTTP controller path at all, and can pass no
    // actorId (or a dedicated system actor id) to perform their own
    // authorized transitions without needing every staff member to hold
    // this permission — see section 8.
    // Per-target-status permission (backend-enforced; the controller only
    // checks the caller may move orders at all). System callers that pass no
    // actorId are trusted, exactly like the force_process check above.
    if (!superAdminOverride && actorId !== undefined) {
      const needed = STATUS_PERMISSION[status] ?? 'orders.process';
      if (!(await this.permissions.userHasPermission(actorId, needed))) {
        throw new ForbiddenException(
          `Moving an order to ${status} requires the "${needed}" permission.`,
        );
      }
    }

    // 11EC-F: units the transition ACTUALLY restored to / deducted from inventory (0 for legacy orders, no inventory row,
    // replays). `stockRestored` in the audit entry and the response is derived from this, never from the target status.
    let stockRestoredUnits = 0;
    let stockDeductedUnits = 0;
    // The items whose stock this transition really moved, read INSIDE the transaction (see liveItems below).
    let stockItems: any[] = order.items;
    // 12C-A-F3: invoices this transition actually issued (audited after commit).
    const issuedInvoices: IssuedInvoiceNote[] = [];

    const result = await this.prisma.$transaction(async (tx) => {
      // ATOMIC ORDER STATUS TRANSITION / PREVENT DOUBLE RESTOCK (FINAL V1
      // POLISH PASS, section 6) — this used to read `order` once via
      // findOne() above and then unconditionally `tx.order.update({ where:
      // { id: order.id }, data: { status } })` at the end of the
      // transaction. Two concurrent requests that both read the same
      // previous status (e.g. both see PROCESSING before either commits)
      // would both pass the `allowed.includes(status)` check above and
      // both run the restock loop below, restoring the same order's
      // inventory twice.
      //
      // `updateMany` with the previous status included in the WHERE clause
      // is a standard compare-and-swap: Postgres serializes concurrent
      // UPDATEs to the same row, so whichever transaction commits first
      // "wins" (updates exactly 1 row); the second transaction's WHERE
      // clause is then evaluated against the now-already-changed row and
      // matches 0 rows. A 0-row result means another request already moved
      // this order out of the status we read, so this request aborts
      // (ConflictException below rolls back everything already done in
      // this transaction, including the restock logic below) instead of
      // proceeding to restock/destock/invoice using a stale status. The
      // caller can safely retry — it will simply see the new current
      // status and be re-evaluated against ALLOWED_TRANSITIONS again.
      const { count } = await tx.order.updateMany({
        // 11ED-A: a soft-deleted order can never be moved (reopened/shipped/...) even if the delete committed after the pre-read.
        where: { id: order.id, status: order.status, deletedAt: null },
        data: {
          status,
          // entering FAILED_DELIVERY starts "awaiting the returned parcel"; leaving it clears the flag
          ...(status === OrderStatus.FAILED_DELIVERY
            ? {
                failedDeliveryStatus: 'PENDING' as const,
                failedDeliveryUpdatedAt: new Date(),
              }
            : order.status === OrderStatus.FAILED_DELIVERY
              ? {
                  failedDeliveryStatus: null,
                  failedDeliveryUpdatedAt: new Date(),
                }
              : {}),
        },
      });
      if (count === 0) {
        throw new ConflictException(
          `Order ${order.orderNumber} was already updated by another request — please refresh and try again.`,
        );
      }

      // STALE-ITEMS GUARD (11CB): `order.items` was read before this transaction. An item edit that committed in between
      // (it keeps the order PENDING, so the compare-and-swap above still matched) would make the restock below return
      // the OLD quantities. The status row is locked now, so a re-read here is the order's final item list.
      const fresh: any = await tx.order.findUniqueOrThrow({ where: { id: order.id }, include: { items: true } });
      const liveItems: any[] = fresh?.items ?? order.items;
      stockItems = liveItems;
      let stockEffect: 'RESTORED' | 'DEDUCTED' | 'NEUTRAL_IMPORTED' | 'NONE' = 'NONE';
      // 11CB: one replay key per status transition (order + number of transitions already recorded; read under the row
      // lock taken by the compare-and-swap above). Every ledger row below derives its dedupeKey from it, and units are
      // summed per variation first, so a stock movement can never be written twice for the same inventory row.
      const statusOpKey = buildStatusOperationKey(
        order.id,
        await tx.orderEvent.count({ where: { orderId: order.id, type: 'STATUS_CHANGED' } }),
      );
      const unitsByVariation = sumUnitsByVariation(liveItems);
      // 11EC-A: the effect on stock comes from ONE pure rule (order-stock-policy.util.ts) applied to both ends of the move:
      // restore only when leaving a stock-HOLDING status for a RELEASED one, deduct only the other way round, never on
      // a same-side move. (Previously the target status alone decided; the transition table made both equivalent.)
      const plannedStockEffect = stockEffectOfStatusChange(order.status, status, {
        stockNeutral: isStockNeutralOrder(order as any),
      });
      // 11EC-A: inventory rows are always touched in ascending variation-id order (the order the item-edit planner already
      // uses), so two concurrent cancellations / reopenings that share variations cannot deadlock on each other.
      const unitsInLockOrder = [...unitsByVariation].sort(([a], [b]) => compareVariationIds(a, b));

      if (plannedStockEffect === 'NEUTRAL') {
        // IMPORTED ORDER (third-party bulk import): it never deducted Bikubuy stock, so cancelling / returning /
        // reopening it must neither restore nor deduct any. Status changes only.
        stockEffect = 'NEUTRAL_IMPORTED';
      } else if (plannedStockEffect === 'RESTORE') {
        // 11EC-D: the restore is ledger-capped and replay-keyed (restoreStockForStatusChange, order-stock.tx.ts).
        const restoredMoves = await restoreStockForStatusChange(tx as any, unitsInLockOrder, {
          orderId: order.id,
          operationKey: statusOpKey,
          reason: `Order ${order.orderNumber} ${status.toLowerCase()}`,
        });
        stockRestoredUnits = totalUnitsMoved(restoredMoves);
        // 11EC-F: history says RESTORED only when units really went back (a legacy order records NONE).
        stockEffect = stockRestoredUnits > 0 ? 'RESTORED' : 'NONE';
      } else if (plannedStockEffect === 'DEDUCT') {
        // 11EC-F: REOPENING A RELEASED ORDER (all-or-nothing, ledger-aware) — see deductStockForReopen (order-stock.tx.ts).
        // Pass 1 verifies every inventory row, pass 2 applies guarded decrements; any shortfall throws before the status
        // change can commit, so nothing is partially deducted. Variations without an inventory row carry no stock and are
        // skipped; orders with no ledger history for a row (legacy) deduct nothing for it, mirroring the restore side.
        try {
          const deductedMoves = await deductStockForReopen(tx as any, unitsInLockOrder, {
            orderId: order.id,
            orderNumber: order.orderNumber,
            operationKey: statusOpKey,
            reason: `Order ${order.orderNumber} reopened from ${order.status} to ${status}`,
          });
          stockDeductedUnits = totalUnitsMoved(deductedMoves);
          stockEffect = stockDeductedUnits > 0 ? 'DEDUCTED' : 'NONE';
        } catch (err) {
          if (err instanceof InsufficientStockError) {
            throw new BadRequestException(
              `Cannot reopen order ${order.orderNumber}: insufficient stock for "${err.productName}" (available: ${err.available}, required: ${err.required ?? 'n/a'})`,
            );
          }
          throw err;
        }
      }

      // ORDER HISTORY (11CB): who moved the order, when, from/to which status, and what happened to stock. Same
      // transaction as the change itself: a rolled-back transition leaves no event, a committed one always has it. A retry
      // of an already-applied transition returns at the top of updateStatus() and never reaches here.
      await recordOrderEvent(tx as any, {
        orderId: order.id,
        orderNumber: order.orderNumber,
        type: 'STATUS_CHANGED',
        ...staffActor(actorId),
        fromStatus: order.status,
        toStatus: status,
        // 00G: who / when / from / to are the event's own columns; the override flag is what opens the Super Admin edit window.
        ...(superAdminOverride ? { note: PROCESSING_OVERRIDE_EVENT_NOTE } : {}),
        metadata: {
          ...(superAdminOverride ? buildOverrideEventMetadata({ previousStatus: order.status }) : {}),
          stock: stockEffect,
          // 11EC-F: the units that REALLY moved (0 for a legacy order), not the order's item total.
          ...(stockEffect === 'RESTORED' || stockEffect === 'DEDUCTED'
            ? { units: stockEffect === 'RESTORED' ? stockRestoredUnits : stockDeductedUnits }
            : {}),
        },
      });

      // INVOICE AT CONFIRMATION: issued the first time the order reaches
      // CONFIRMED (also covers orders confirmed before this behaviour
      // shipped, on their next move). Idempotent — an existing invoice is
      // reused, so no later status change ever creates another. Runs inside
      // this transaction: if the invoice cannot be created the whole status
      // change rolls back instead of reporting an invoice that doesn't exist.
      if (INVOICE_ISSUE_ON.includes(status)) {
        await this.ensureInvoice(tx, order.id, issuedInvoices);
      }

      // Status was already written atomically by the guarded updateMany()
      // above — this is a plain read (within the same transaction, so it
      // reflects everything done above) to return the full order shape,
      // not a second write.
      return tx.order.findUniqueOrThrow({
        where: { id: order.id },
        include: ORDER_INCLUDE,
      });
    });

    if (stockRestoredUnits > 0 || stockDeductedUnits > 0) {
      await this.refreshProductsAfterStockChange(
        stockItems.map((item) => item.productVariationId),
      );
    }

    await this.auditInvoicesIssued(issuedInvoices, actorId ?? null, 'ORDER_CONFIRMATION');

    await this.audit({
      actorId,
      action: 'order.status_change',
      entityId: order.id,
      before: { status: order.status },
      after: {
        status,
        // 11EC-F: true only when units were actually put back into inventory.
        stockRestored: stockRestoredUnits > 0,
        stockRestoredUnits,
        stockDeductedUnits,
        // 00G: the audit entry says plainly that this was the Super Admin override, not a normal transition.
        ...(superAdminOverride ? { superAdminOverride: true } : {}),
      },
    });

    // CUSTOMER ORDER EMAILS (see latest audit, item 10) — only the
    // statuses a customer actually cares about get an email (matches the
    // task's own list: shipped, delivered, cancelled, failed delivery,
    // returned) — PROCESSING/READY_TO_SHIP/CONFIRMED stay internal-ops-only
    // rather than emailing the customer on every intermediate step. Same
    // best-effort pattern as create() above: never allowed to affect the
    // status transition that already succeeded.
    const CUSTOMER_EMAIL_EVENTS: Partial<Record<OrderStatus, string>> = {
      [OrderStatus.SHIPPED]: 'status-shipped',
      [OrderStatus.COMPLETED]: 'status-delivered',
      [OrderStatus.CANCELLED]: 'status-cancelled',
      [OrderStatus.FAILED_DELIVERY]: 'status-failed-delivery',
      [OrderStatus.RETURNED]: 'status-returned',
    };
    const emailEvent = CUSTOMER_EMAIL_EVENTS[status];
    // Imported orders belong to an external channel: Bikubuy does not e-mail those customers.
    if (emailEvent && !(order as any).importSource) {
      const job = orderEmailJob(order.id, emailEvent);
      await this.jobs
        .enqueue(job.queue, job.name, job.payload, job.options)
        .catch((err) =>
          this.logger.error(
            `Failed to enqueue ${emailEvent} email for order ${order.id}: ${sanitizeJobError(err)}`,
          ),
        );
    }

    // 11EC-F: additive, accurate stock outcome of THIS call (derived from the units actually moved, not from the target
    // status). stockRestored is true only if inventory really received units back.
    return Object.assign(result, {
      stockRestored: stockRestoredUnits > 0,
      stockRestoredUnits,
      stockDeductedUnits,
    });
  }

  // P9: order-level payment status, now under the SAME locking and ledger rules as
  // /payments (see payments/payment-ledger.util.ts planOrderLevelChange and
  // payments/payment-ledger.tx.ts). Before, this read the order OUTSIDE the
  // transaction, trusted a stale `payments[0]`, copied the requested status onto
  // both the row and the order, and applied none of the ledger invariants.
  //
  // Now: (1) cheap fast-paths on the pre-read (no lock) — already-consistent
  // no-op, and the cancelled/returned rejection; (2) the authoritative work runs
  // in ONE transaction that locks the order row, re-reads order + payments, plans
  // and validates the change with the shared rules, executes it, and sets
  // Order.paymentStatus to the status DERIVED from the resulting records.
  async updatePaymentStatus(
    id: string,
    status: PaymentStatus,
    actorId?: string,
  ) {
    const order = await this.findOne(id);
    await assertNotHistoricalOrder(order as any, this.prisma as any); // PHASE 08A: historical imported orders are read-only

    // Fast path: the order already shows this status AND its payment records
    // agree. (If they disagree — divergence — fall through so it is reconciled.)
    if (
      order.paymentStatus === status &&
      summarisePayments(order.payments ?? [], order.total).derivedStatus ===
        status
    ) {
      return order;
    }

    // COD cash can only have been collected on an order that actually went out.
    // Recording it as collected on a cancelled / failed-delivery / returned order
    // would put phantom revenue in the books. (Re-checked under the lock too.)
    const blocked = receiptBlockedMessage(order.status, status);
    if (blocked) throw new BadRequestException(blocked);

    const { result, applied } = await this.prisma.$transaction(async (tx) => {
      const applied = await applyOrderLevelPaymentStatus(tx, {
        orderId: order.id,
        status,
        codGateway: COD_GATEWAY,
        actorId,
      });
      // ORDER HISTORY (11CB): recorded in the same transaction as the payment change, only when something changed.
      if (applied.changed) {
        await recordOrderEvent(tx as any, {
          orderId: order.id,
          orderNumber: order.orderNumber,
          // the order-level status moved, or only payment rows were reconciled (status unchanged)
          type: applied.before === applied.after ? 'PAYMENT_RECORDED' : 'PAYMENT_STATUS_CHANGED',
          ...staffActor(actorId),
          fromPaymentStatus: applied.before,
          toPaymentStatus: applied.after,
        });
      }
      const result = await tx.order.findUnique({
        where: { id: order.id },
        include: ORDER_INCLUDE,
      });
      return { result, applied };
    });

    if (applied.changed) {
      await this.audit({
        actorId,
        action: 'order.payment_status_change',
        entityId: order.id,
        before: { paymentStatus: applied.before },
        after: { paymentStatus: applied.after },
      });
    }
    return result;
  }

  /** Changing the payment instrument never records a payment. COD fee and total are recalculated atomically. */
  async updatePaymentMethod(id: string, rawMethod: string, actorId: string) {
    if (!(await this.isSuperAdminActor(actorId))) throw new ForbiddenException('Only a Super Admin can change the payment method.');
    const paymentMethod = String(rawMethod ?? '').trim();
    if (!(EDITABLE_PAYMENT_METHODS as readonly string[]).includes(paymentMethod.toLowerCase())) throw new BadRequestException('Choose COD, bKash, Nagad or Bank as the payment method.');
    const outcome = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM orders WHERE id = ${id} FOR UPDATE`;
      if (!locked.length) throw new NotFoundException('Order not found.');
      const current: any = await tx.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
      if (!current) throw new NotFoundException('Order not found.');
      await assertNotHistoricalOrder(current, tx as any);
      if (current.deletedAt) throw new ConflictException('Deleted orders cannot be edited.');
      const previousMethod = String(current.paymentMethodSnapshot ?? '');
      if (paymentMethod === previousMethod) return { result: current, changed: false as const };

      if (codFeeApplies(paymentMethod) && !codFeeApplies(previousMethod)) {
        const snapshot = current.shippingAddressSnapshot;
        const category = classifyCodDeliveryCategory({
          divisionId: snapshot?.divisionId, districtId: snapshot?.districtId, thanaId: snapshot?.thanaId,
        });
        if (!category) throw new BadRequestException('A valid structured delivery location is required before switching this order to COD.');
      }

      const { platformFee, feeKind, total, codFeeSnapshot, codFeeManual } = paymentMethodFeeSnapshot({
        paymentMethod,
        previousMethod,
        subtotal: Number(current.subtotal),
        discountAmount: Number(current.discountAmount),
        deliveryCharge: Number(current.deliveryCharge),
        currentFee: Number(current.platformFee),
        savedCodFee: current.codFeeSnapshot == null ? null : Number(current.codFeeSnapshot),
        manualCodFee: current.codFeeManual,
      });
      // The checkout-time UNPAID placeholder describes the method and amount expected. Keep it aligned with the order
      // when it is still untouched; any recorded/annotated payment remains immutable historical financial evidence.
      const paymentPlaceholder = current.paymentStatus === PaymentStatus.UNPAID
        && current.payments?.length === 1
        && current.payments[0].status === PaymentStatus.UNPAID
        && !current.payments[0].txnId
        && !current.payments[0].rawResponse
        && !current.payments[0].recordedById
        && !current.payments[0].source;
      await tx.order.update({
        where: { id: current.id },
        data: { paymentMethodSnapshot: paymentMethod, platformFee, feeKind, total, codFeeSnapshot, codFeeManual },
      });
      if (paymentPlaceholder) {
        await tx.payment.update({
          where: { id: current.payments[0].id },
          data: { gateway: paymentMethod, amount: total },
        });
      }
      await recordOrderEvent(tx as any, {
        orderId: current.id,
        orderNumber: current.orderNumber,
        type: 'DETAILS_EDITED',
        ...staffActor(actorId),
        metadata: { fields: ['paymentMethod', 'platformFee', 'total'], paymentMethodChanged: true },
      });
      return {
        result: await tx.order.findUnique({ where: { id: current.id }, include: ORDER_INCLUDE }),
        changed: true as const,
        before: { paymentMethod: previousMethod, platformFee: Number(current.platformFee), total: Number(current.total) },
        after: { paymentMethod, platformFee, total },
        orderId: current.id as string,
      };
    });
    if (outcome.changed) {
      await this.audit({ actorId, action: 'order.payment_method_change', entityId: outcome.orderId, before: outcome.before, after: outcome.after });
    }
    return outcome.result;
  }

  // DELETING AN ORDER (Prompt 3.6) — only CANCELLED orders may be deleted.
  //
  // Why PENDING is blocked: create() deducts Inventory.quantity (and writes an
  // `OUT` StockLedger entry) the moment an order is placed, so a PENDING order
  // still holds reserved stock. Deleting it directly would remove the order
  // without ever returning that stock — a permanent inventory leak with a
  // dangling `OUT` ledger entry. The ONE restock path is the existing
  // cancellation workflow (updateStatus → CANCELLED, allowed from PENDING): it
  // restores the full quantity atomically, writes the `RETURN` ledger entries
  // and cannot restock twice (compare-and-swap on the previous status). No
  // second restock path is added here.
  //
  // Why CANCELLED is safe: it is a RESTOCK_ON status, so its stock was already
  // returned when it was cancelled. Reopening it (CANCELLED → PENDING, which
  // needs `orders.force_process`) deducts the stock again — hence the delete
  // below is conditional on the order STILL being CANCELLED.
  //
  // Ledger: StockLedger.refOrderId is a plain column (no foreign key), so the
  // OUT/RETURN history of a deleted order is kept for audit.
  async remove(id: string, actorId?: string, reason?: string | null) {
    // 11ED-A: look the order up INCLUDING deleted ones so a repeated delete is a clear 409, not a misleading 404.
    const order = await this.findOne(id, { includeDeleted: true });
    await assertNotHistoricalOrder(order as any, this.prisma as any); // PHASE 08A: historical imported orders are read-only
    if ((order as any).deletedAt) {
      throw new ConflictException(`Order ${order.orderNumber} is already deleted.`);
    }

    // 11EG: ONE delete rule for the single and the bulk path (orderDeleteBlocker). A website order: CANCELLED only (a PENDING one
    // still holds reserved stock). A third-party (imported) order never moved Bikubuy stock, so it may also be deleted while
    // PENDING and unpaid; it is only SOFT-deleted, so its (platform, platform order id) identity stays reserved and the same
    // external order still cannot be recorded twice. Restore brings it back untouched.
    const blocker = orderDeleteBlocker({
      kind: isStockNeutralOrder(order as any) ? 'THIRD_PARTY' : 'WEBSITE',
      status: order.status,
      paymentStatus: order.paymentStatus,
      deletedAt: null,
    });
    if (blocker) throw new BadRequestException(`Order ${order.orderNumber}: ${blocker}`);

    // PHASE 11CC — SOFT DELETE. The row, its items, payments, invoice, history and stock ledger all stay; only
    // deletedAt/deletedById/deleteReason are set. Stock is never touched (a CANCELLED order was already restocked).
    // Compare-and-swap: only a live order that is STILL cancelled is deleted — a concurrent reopen (CANCELLED → PENDING,
    // which re-deducts stock) or a concurrent delete loses here. The DELETED history event commits or rolls back with it.
    const cleanReason = reason?.trim() ? reason.trim().slice(0, 500) : null;
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        // status AND paymentStatus are part of the compare-and-swap: a concurrent reopen, cancel, or payment that lands between
        // the read above and this write makes the delete lose (409) instead of deleting an order whose state just changed.
        where: { id: order.id, status: order.status, paymentStatus: order.paymentStatus, deletedAt: null },
        data: { deletedAt: new Date(), deletedById: actorId ?? null, deleteReason: cleanReason },
      });
      if (count === 0) {
        throw new ConflictException(
          `Order ${order.orderNumber} was changed by another request — please refresh and try again.`,
        );
      }
      await recordOrderEvent(tx as any, {
        orderId: order.id,
        orderNumber: order.orderNumber,
        type: 'DELETED',
        ...staffActor(actorId),
        fromStatus: order.status,
        toStatus: order.status,
        note: cleanReason,
        metadata: { softDelete: true, stock: 'UNCHANGED' },
      });
    });
    await this.audit({
      actorId,
      action: 'order.delete',
      entityId: order.id,
      before: { orderNumber: order.orderNumber, status: order.status },
      after: { softDeleted: true },
    });
    return order;
  }

  // PHASE 11CC — RESTORE a soft-deleted order. It comes back exactly as it was deleted (CANCELLED, already restocked), so
  // no stock moves; reopening it afterwards uses the normal, permission-checked status path (which re-deducts stock).
  async restore(id: string, actorId?: string) {
    const order = await this.findOne(id, { includeDeleted: true });
    if (!(order as any).deletedAt) {
      // 11ED-A: restoring a live order is a state conflict (duplicate/raced restore), reported as 409.
      throw new ConflictException(`Order ${order.orderNumber} is not deleted.`);
    }
    await this.prisma.$transaction(async (tx) => {
      const { count } = await tx.order.updateMany({
        where: { id: order.id, deletedAt: { not: null } },
        data: { deletedAt: null, deletedById: null, deleteReason: null },
      });
      if (count === 0) {
        throw new ConflictException(
          `Order ${order.orderNumber} was changed by another request — please refresh and try again.`,
        );
      }
      await recordOrderEvent(tx as any, {
        orderId: order.id,
        orderNumber: order.orderNumber,
        type: 'RESTORED',
        ...staffActor(actorId),
        fromStatus: order.status,
        toStatus: order.status,
        metadata: { stock: 'UNCHANGED', deletedAt: (order as any).deletedAt },
      });
    });
    await this.audit({
      actorId,
      action: 'order.restore',
      entityId: order.id,
      before: { orderNumber: order.orderNumber, deleted: true },
      after: { deleted: false },
    });
    return this.findOne(order.id);
  }
}
