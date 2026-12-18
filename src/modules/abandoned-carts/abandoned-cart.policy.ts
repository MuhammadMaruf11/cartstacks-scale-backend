// Pure business rules for abandoned-cart recovery (no database, no framework) so every rule is unit-testable.
import type { AbandonedCartSettings } from './abandoned-cart.settings';

const MIN = 60_000;

export const MAX_SEND_ATTEMPTS = 4;
const RETRY_BACKOFF_MS = [2 * MIN, 10 * MIN, 30 * MIN];

/** A cart is abandoned once it has had no change for the whole inactivity threshold. */
export function isInactive(activityAt: Date, now: Date, s: Pick<AbandonedCartSettings, 'inactivityMinutes'>): boolean {
  return now.getTime() - activityAt.getTime() >= s.inactivityMinutes * MIN;
}

/** The moment a cart BECAME abandoned (not when the scheduler noticed): stable however late the scheduler runs. */
export function abandonedAtFor(activityAt: Date, s: Pick<AbandonedCartSettings, 'inactivityMinutes'>): Date {
  return new Date(activityAt.getTime() + s.inactivityMinutes * MIN);
}

export function firstEmailAt(abandonedAt: Date, s: Pick<AbandonedCartSettings, 'firstEmailDelayMinutes'>): Date {
  return new Date(abandonedAt.getTime() + s.firstEmailDelayMinutes * MIN);
}

/** When the next automatic e-mail is due after one was sent; null once the per-cart cap is reached. */
export function nextEmailAfterSend(
  sentAt: Date,
  sentCount: number,
  s: Pick<AbandonedCartSettings, 'maxEmails' | 'followUpIntervalMinutes'>,
): Date | null {
  if (sentCount >= s.maxEmails) return null;
  return new Date(sentAt.getTime() + s.followUpIntervalMinutes * MIN);
}

/** Delay before retry number `attempt` (1-based, the attempt that just failed); null = give up. */
export function retryDelayMs(attempt: number): number | null {
  if (attempt >= MAX_SEND_ATTEMPTS) return null;
  return RETRY_BACKOFF_MS[Math.min(attempt, RETRY_BACKOFF_MS.length) - 1];
}

export interface SnapshotLine {
  productId: string;
  productVariationId: string | null;
  quantity: number;
  name: string;
}

export interface VariationInfo {
  id: string;
  productId: string;
  inventory: { quantity: number } | null;
}

export interface CartLineInput {
  productId: string;
  /** what the cart row says; null is allowed (a simple product without an explicit choice) */
  productVariationId: string | null;
  quantity: number;
  product: { name: string; isActive: boolean; isPublished: boolean } | null;
  /** the variation this line RESOLVES to (see resolveVariation); null = it cannot be resolved, so it cannot be priced */
  variation: VariationInfo | null;
}

/**
 * Resolves a cart line to the ONE variation that prices it, exactly as checkout does: an explicit variation must belong
 * to the product; without one, the product must have exactly one variation (a simple product). Anything else - several
 * variations and no choice, no variation at all - cannot be priced or restored safely and resolves to null.
 * `siblings` only needs to contain up to two of the product's variations (enough to tell "exactly one").
 */
export function resolveVariation<V extends VariationInfo>(
  line: { productId: string; productVariationId: string | null },
  explicit: V | null,
  siblings: V[],
): V | null {
  if (line.productVariationId) return explicit && explicit.id === line.productVariationId && explicit.productId === line.productId ? explicit : null;
  return siblings.length === 1 && siblings[0].productId === line.productId ? siblings[0] : null;
}

/**
 * Which cart lines are still worth recovering: the product exists and is active+published, the line resolves to a
 * variation of it (resolveVariation) that has stock, the quantity is a positive whole number. Everything else is
 * dropped (never guessed). The snapshot stores the RESOLVED variation id, so a restored line is always an explicit one.
 */
export function validLines(lines: CartLineInput[]): SnapshotLine[] {
  const out: SnapshotLine[] = [];
  for (const l of lines) {
    if (!l.product || !l.product.isActive || !l.product.isPublished) continue;
    if (!Number.isInteger(l.quantity) || l.quantity < 1) continue;
    if (!l.variation || l.variation.productId !== l.productId) continue;
    if (!l.variation.inventory || l.variation.inventory.quantity < 1) continue;
    out.push({ productId: l.productId, productVariationId: l.variation.id, quantity: l.quantity, name: l.product.name });
  }
  return out;
}

export type ConsentState = 'OPTED_IN' | 'NONE' | 'WITHDRAWN';

export interface SendContext {
  featureEnabled: boolean;
  recoveryStatus: 'ABANDONED' | 'RECOVERED' | 'DISABLED' | 'CLOSED';
  trigger: 'auto' | 'manual';
  /** e-mails already SENT for this recovery */
  emailsSent: number;
  maxEmails: number;
  /** Cart.updatedAt still equals the activity the episode was created for */
  cartUnchanged: boolean;
  /** the customer placed an order after the cart was last changed */
  orderSinceActivity: boolean;
  validLineCount: number;
  customerActive: boolean;
  /** normalised address, or null when the account has no valid e-mail */
  email: string | null;
  consent: ConsentState;
  suppressed: boolean;
  unsubscribeReady: boolean;
}

export type SendDecision =
  | { action: 'send' }
  /** the recovery is finished: close it with this reason */
  | { action: 'close'; reason: string }
  /** this e-mail will not be sent (the recovery stays as it is) */
  | { action: 'skip'; reason: string }
  /** configuration problem that can fix itself: retry later */
  | { action: 'retry'; reason: string };

/** Final gate, evaluated against LIVE data immediately before every send. First failing rule wins. */
export function decideSend(c: SendContext): SendDecision {
  if (!c.featureEnabled) return { action: 'skip', reason: 'recovery_disabled' };
  if (c.recoveryStatus === 'RECOVERED') return { action: 'close', reason: 'already_recovered' };
  if (c.recoveryStatus !== 'ABANDONED') return { action: 'skip', reason: 'recovery_not_active' };
  if (c.orderSinceActivity) return { action: 'close', reason: 'order_placed' };
  if (!c.cartUnchanged) return { action: 'close', reason: 'cart_changed' };
  if (c.validLineCount < 1) return { action: 'close', reason: 'no_valid_items' };
  if (c.emailsSent >= c.maxEmails) return { action: 'skip', reason: 'limit_reached' };
  if (!c.customerActive) return { action: 'skip', reason: 'customer_inactive' };
  if (!c.email) return { action: 'skip', reason: 'no_valid_email' };
  if (c.suppressed) return { action: 'skip', reason: 'opted_out' };
  if (c.consent === 'WITHDRAWN') return { action: 'skip', reason: 'opted_out' };
  if (c.consent !== 'OPTED_IN') return { action: 'skip', reason: 'no_marketing_consent' };
  if (!c.unsubscribeReady) return { action: 'retry', reason: 'unsubscribe_not_configured' };
  return { action: 'send' };
}

export interface ManualSendContext {
  recoveryStatus: string;
  emailsSent: number;
  maxEmails: number;
  /** an e-mail for this recovery is PENDING or SENDING right now */
  inFlight: boolean;
  /** the latest e-mail may or may not have been delivered (outcome unknown): a new one could be a duplicate */
  unknownOutcome?: boolean;
}

/** Admin "send now" eligibility (the send itself is re-checked by decideSend). Returns a refusal reason or null. */
export function manualSendRefusal(c: ManualSendContext): string | null {
  if (c.recoveryStatus === 'RECOVERED') return 'This cart was already recovered.';
  if (c.recoveryStatus === 'DISABLED') return 'Recovery is disabled for this cart.';
  if (c.recoveryStatus !== 'ABANDONED') return 'This cart is no longer a recovery candidate.';
  if (c.inFlight) return 'A recovery e-mail for this cart is already queued or being sent.';
  if (c.unknownOutcome) return 'The previous e-mail may already have been delivered (its outcome is unknown), so another one is not sent automatically.';
  if (c.emailsSent >= c.maxEmails) return `The limit of ${c.maxEmails} recovery e-mail(s) per cart was reached.`;
  return null;
}

export interface AttributionOrder {
  id: string;
  createdAt: Date;
  total: number;
  status: string;
  productIds: string[];
}

/**
 * Recovery attribution. An order counts as "recovered" only when ALL of these hold:
 *  - it belongs to the same customer (the caller passes only that customer's orders),
 *  - it was placed AFTER a recovery link of this record was redeemed, and inside the attribution window,
 *  - it is not cancelled,
 *  - it contains at least one product from the abandoned cart.
 * The earliest qualifying order wins. Anything else is an unrelated order and is never counted.
 */
export function pickAttributableOrder(
  orders: AttributionOrder[],
  o: { redeemedAt: Date; windowEnd: Date; snapshotProductIds: string[] },
): AttributionOrder | null {
  const wanted = new Set(o.snapshotProductIds);
  const sorted = [...orders].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  for (const ord of sorted) {
    if (ord.createdAt.getTime() <= o.redeemedAt.getTime()) continue;
    if (ord.createdAt.getTime() > o.windowEnd.getTime()) continue;
    if (ord.status === 'CANCELLED') continue;
    if (ord.productIds.some((p) => wanted.has(p))) return ord;
  }
  return null;
}

/**
 * Orders that count as the customer having BOUGHT what they abandoned. Any order does, even one cancelled later: the
 * customer placed it, so no further reminder may go out (revenue is a separate question, see recovery-revenue.util.ts).
 * Kept as an (empty) list so existing imports keep working.
 */
export const NON_CONVERTING_ORDER_STATUSES = [] as const;

export function isConvertingOrder(o: { status: string; createdAt: Date; productIds: string[] }, a: { cartActivityAt: Date; snapshotProductIds: string[] }): boolean {
  if ((NON_CONVERTING_ORDER_STATUSES as readonly string[]).includes(o.status)) return false;
  if (o.createdAt.getTime() <= a.cartActivityAt.getTime()) return false;
  const wanted = new Set(a.snapshotProductIds);
  return o.productIds.some((p) => wanted.has(p));
}
