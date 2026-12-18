// Pure business rules for incomplete-checkout recovery (no database, no framework) so every rule is unit-testable.
// Reuses the Phase 10A line/variation rules and consent type instead of re-implementing them.
import { normalizeEmail, normalizePhone } from '../../common/utils/contact.util';
import type { ConsentState } from '../abandoned-carts/abandoned-cart.policy';
import type { IncompleteCheckoutSettings } from './incomplete-checkout.settings';

export type { ConsentState };

const MIN = 60_000;
const HOUR = 60 * MIN;

export type CheckoutStatus = 'ACTIVE' | 'COMPLETED' | 'EXPIRED' | 'CLOSED' | 'DISABLED';
export const TERMINAL_STATUSES: readonly CheckoutStatus[] = ['COMPLETED', 'EXPIRED', 'CLOSED', 'DISABLED'];

// ------------------------------------------------------------------ stages

/** Progress order. A stage never moves backwards (a customer who edits an earlier field is still "at least" that far). */
export const STAGES = ['STARTED', 'CONTACT', 'SHIPPING', 'PAYMENT', 'PLACING'] as const;
export type CheckoutStage = (typeof STAGES)[number];

export const isStage = (v: unknown): v is CheckoutStage => typeof v === 'string' && (STAGES as readonly string[]).includes(v);
export const stageRank = (s: CheckoutStage): number => STAGES.indexOf(s);

/** Stages strictly BELOW `s`: used in a conditional UPDATE so the stage only ever advances (race-safe, no read-modify-write). */
export const stagesBelow = (s: CheckoutStage): CheckoutStage[] => STAGES.slice(0, stageRank(s)) as unknown as CheckoutStage[];

// ------------------------------------------------------------------ timing

/** Minutes of silence after which an attempt counts as incomplete. */
export function isInactive(lastActivityAt: Date, now: Date, s: Pick<IncompleteCheckoutSettings, 'inactivityMinutes'>): boolean {
  return now.getTime() - lastActivityAt.getTime() >= s.inactivityMinutes * MIN;
}

/** The moment an attempt BECAME eligible (not when the scheduler noticed): stable however late the scheduler runs. */
export function eligibleAtFor(lastActivityAt: Date, s: Pick<IncompleteCheckoutSettings, 'inactivityMinutes'>): Date {
  return new Date(lastActivityAt.getTime() + s.inactivityMinutes * MIN);
}

export function firstEmailAt(lastActivityAt: Date, s: Pick<IncompleteCheckoutSettings, 'inactivityMinutes' | 'firstEmailDelayMinutes'>): Date {
  return new Date(lastActivityAt.getTime() + (s.inactivityMinutes + s.firstEmailDelayMinutes) * MIN);
}

export function isExpired(startedAt: Date, now: Date, s: Pick<IncompleteCheckoutSettings, 'attemptExpiryHours'>): boolean {
  return now.getTime() - startedAt.getTime() >= s.attemptExpiryHours * HOUR;
}

/** When the next automatic e-mail is due after one was sent; null once the per-attempt cap is reached. */
export function nextEmailAfterSend(sentAt: Date, sentCount: number, s: Pick<IncompleteCheckoutSettings, 'maxEmails' | 'cooldownMinutes'>): Date | null {
  if (sentCount >= s.maxEmails) return null;
  return new Date(sentAt.getTime() + s.cooldownMinutes * MIN);
}

/**
 * When the next automatic e-mail is due once the customer was ACTIVE again at `lastActivityAt`: after a fresh inactivity
 * period plus the first-e-mail delay, and never inside the cooldown of the previous e-mail. Null once the cap is reached.
 */
export function nextDueAfterActivity(
  lastActivityAt: Date,
  lastEmailAt: Date | null | undefined,
  emailsSent: number,
  s: Pick<IncompleteCheckoutSettings, 'inactivityMinutes' | 'firstEmailDelayMinutes' | 'maxEmails' | 'cooldownMinutes'>,
): Date | null {
  if (emailsSent >= s.maxEmails) return null;
  const byActivity = firstEmailAt(lastActivityAt, s);
  if (!lastEmailAt) return byActivity;
  const byCooldown = new Date(lastEmailAt.getTime() + s.cooldownMinutes * MIN);
  return byCooldown.getTime() > byActivity.getTime() ? byCooldown : byActivity;
}

/** When the recipient may be mailed again after their latest recovery e-mail; null = no cooldown in force. */
export function cooldownUntil(latestSentAt: Date | null | undefined, now: Date, s: Pick<IncompleteCheckoutSettings, 'cooldownMinutes'>): Date | null {
  if (!latestSentAt) return null;
  const until = new Date(latestSentAt.getTime() + s.cooldownMinutes * MIN);
  return until.getTime() > now.getTime() ? until : null;
}

// ------------------------------------------------------------------ send decision

export interface SendContext {
  featureEnabled: boolean;
  status: CheckoutStatus;
  trigger: 'auto' | 'manual';
  /** e-mails already SENT for this attempt */
  emailsSent: number;
  maxEmails: number;
  /** a real (non-cancelled) order already completes this attempt (live lookup, right before sending) */
  orderPlaced: boolean;
  /** older than the attempt lifetime */
  expired: boolean;
  /** the customer has been silent for the whole inactivity threshold (so checkout is NOT actively progressing) */
  stillInactive: boolean;
  /** lines that can still be bought (product active+published, variation resolved, in stock) */
  validLineCount: number;
  /** null = guest (no account); otherwise whether the signed-in customer's account is an active CUSTOMER */
  accountActive: boolean | null;
  /** normalised address, or null when there is none (guest without e-mail / account without a valid e-mail) */
  email: string | null;
  consent: ConsentState;
  suppressed: boolean;
  unsubscribeReady: boolean;
  /** another recovery e-mail to the same recipient is still inside the cooldown */
  inCooldown: boolean;
}

export type SendDecision =
  | { action: 'send' }
  /** the attempt is finished by an order: mark it COMPLETED (permanent) */
  | { action: 'complete' }
  /** the attempt ran out of time: mark it EXPIRED */
  | { action: 'expire' }
  /** the attempt is finished for another reason: CLOSE it */
  | { action: 'close'; reason: string }
  /** this e-mail will not be sent (the attempt stays as it is) */
  | { action: 'skip'; reason: string }
  /** not yet: checkout is progressing again / cooldown. The e-mail slot is released and the scheduler decides again */
  | { action: 'defer'; reason: 'checkout_active' | 'cooldown' }
  /** configuration problem that can fix itself: retry later */
  | { action: 'retry'; reason: string };

/** Final gate, evaluated against LIVE data immediately before every send. First failing rule wins. */
export function decideSend(c: SendContext): SendDecision {
  if (!c.featureEnabled) return { action: 'skip', reason: 'recovery_disabled' };
  if (c.status === 'COMPLETED') return { action: 'skip', reason: 'already_completed' };
  if (c.status !== 'ACTIVE') return { action: 'skip', reason: 'recovery_not_active' };
  // An order beats everything else, including "expired": a completed checkout is closed for good.
  if (c.orderPlaced) return { action: 'complete' };
  if (c.expired) return { action: 'expire' };
  if (!c.stillInactive) return { action: 'defer', reason: 'checkout_active' };
  if (c.validLineCount < 1) return { action: 'close', reason: 'no_valid_items' };
  if (c.emailsSent >= c.maxEmails) return { action: 'skip', reason: 'limit_reached' };
  if (c.accountActive === false) return { action: 'skip', reason: 'customer_inactive' };
  if (!c.email) return { action: 'skip', reason: 'no_valid_email' };
  if (c.suppressed) return { action: 'skip', reason: 'opted_out' };
  if (c.consent === 'WITHDRAWN') return { action: 'skip', reason: 'opted_out' };
  if (c.consent !== 'OPTED_IN') return { action: 'skip', reason: 'no_marketing_consent' };
  if (c.inCooldown) return { action: 'defer', reason: 'cooldown' };
  if (!c.unsubscribeReady) return { action: 'retry', reason: 'unsubscribe_not_configured' };
  return { action: 'send' };
}

export interface ManualSendContext {
  status: string;
  emailsSent: number;
  maxEmails: number;
  /** an e-mail for this attempt is PENDING or SENDING right now */
  inFlight: boolean;
  /** some e-mail of this attempt may or may not have been delivered (outcome unknown): a new one could be a duplicate */
  unknownOutcome?: boolean;
}

/** Admin "send now" eligibility (the send itself is re-checked by decideSend). Returns a refusal reason or null. */
export function manualSendRefusal(c: ManualSendContext): string | null {
  if (c.status === 'COMPLETED') return 'This checkout was already completed with an order.';
  if (c.status === 'DISABLED') return 'Recovery is disabled for this checkout.';
  if (c.status === 'EXPIRED') return 'This checkout has expired.';
  if (c.status !== 'ACTIVE') return 'This checkout is no longer a recovery candidate.';
  if (c.inFlight) return 'A recovery e-mail for this checkout is already queued or being sent.';
  if (c.unknownOutcome) return 'A previous e-mail may already have been delivered (its outcome is unknown), so another one is not sent.';
  if (c.emailsSent >= c.maxEmails) return `The limit of ${c.maxEmails} recovery e-mail(s) per checkout was reached.`;
  return null;
}

// ------------------------------------------------------------------ completion by an order

export interface AttemptIdentity {
  attemptKey: string;
  customerId: string | null;
  /** guest contact typed into checkout */
  contactEmail: string | null;
  contactPhone: string | null;
  /** a signed-in customer's own account e-mail / phone (so an order the same person placed as a guest still counts) */
  accountEmail?: string | null;
  accountPhone?: string | null;
  startedAt: Date;
  snapshotProductIds: string[];
}

export interface OrderLite {
  id: string;
  idempotencyKey: string | null;
  customerId: string | null;
  customerEmail: string | null;
  customerPhone: string | null;
  createdAt: Date;
  total: number;
  status: string;
  paymentStatus?: string | null;
  /** false = admin-created / imported / third-party order: closes the attempt but is never credited (default true) */
  storefront?: boolean;
  productIds: string[];
}

/**
 * The order that COMPLETES an attempt, or null.
 *  1. EXACT: the order carries this attempt's key (the storefront sends the key as the order idempotency key). Any status
 *     counts: an order that was placed and later cancelled still means the customer finished checkout.
 *  2. FALLBACK (the customer changed a field after the last tracking call, so the order key differs): an order of ANY
 *     status (a later-cancelled order still means the customer ordered) placed after the attempt started, by the same
 *     owner (customer id, or the same e-mail / phone), that contains at least one product of the attempt. An unrelated
 *     order never closes an attempt. Whether it is CREDITED is decided by the caller from `storefront`.
 * Earliest wins; the exact match always beats a fallback.
 */
export function pickCompletingOrder(a: AttemptIdentity, orders: OrderLite[]): OrderLite | null {
  const exact = orders.find((o) => o.idempotencyKey && o.idempotencyKey === a.attemptKey);
  if (exact) return exact;
  const emails = new Set([normalizeEmail(a.contactEmail), normalizeEmail(a.accountEmail)].filter((x): x is string => !!x));
  const phones = new Set([normalizePhone(a.contactPhone), normalizePhone(a.accountPhone)].filter((x): x is string => !!x));
  const wanted = new Set(a.snapshotProductIds);
  const sorted = [...orders].sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime());
  for (const o of sorted) {
    if (o.createdAt.getTime() <= a.startedAt.getTime()) continue;
    if (!o.productIds.some((p) => wanted.has(p))) continue;
    const sameCustomer = !!a.customerId && o.customerId === a.customerId;
    const oe = normalizeEmail(o.customerEmail);
    const op = normalizePhone(o.customerPhone);
    if (sameCustomer || (oe && emails.has(oe)) || (op && phones.has(op))) return o;
  }
  return null;
}

// ------------------------------------------------------------------ admin: derived state

export type RecoveryState =
  | 'IN_PROGRESS' | 'ELIGIBLE' | 'NO_EMAIL' | 'QUEUED' | 'SENT' | 'FAILED'
  | 'COMPLETED' | 'EXPIRED' | 'CLOSED' | 'DISABLED';

export const RECOVERY_STATES: readonly RecoveryState[] = ['IN_PROGRESS', 'ELIGIBLE', 'NO_EMAIL', 'QUEUED', 'SENT', 'FAILED', 'COMPLETED', 'EXPIRED', 'CLOSED', 'DISABLED'];
/** extra, filter-only value: completed AFTER a redeemed recovery link */
export const FILTER_STATES = [...RECOVERY_STATES, 'RECOVERED'] as const;

export interface StateInput {
  status: CheckoutStatus;
  lastActivityAt: Date;
  emailsSent: number;
  hasEmailChannel: boolean;
  emails: Array<{ status: string }>;
}

/** The one label an admin sees. FAILED (any failed e-mail) outranks QUEUED, which outranks SENT. */
export function deriveState(r: StateInput, now: Date, s: Pick<IncompleteCheckoutSettings, 'inactivityMinutes'>): RecoveryState {
  if (r.status !== 'ACTIVE') return r.status;
  if (r.emails.some((e) => e.status === 'FAILED')) return 'FAILED';
  if (r.emails.some((e) => e.status === 'PENDING' || e.status === 'SENDING')) return 'QUEUED';
  if (r.emailsSent > 0) return 'SENT';
  if (!isInactive(r.lastActivityAt, now, s)) return 'IN_PROGRESS';
  return r.hasEmailChannel ? 'ELIGIBLE' : 'NO_EMAIL';
}

const OPEN_EMAIL = ['PENDING', 'SENDING'];
const UNSETTLED_EMAIL = ['PENDING', 'SENDING', 'FAILED'];

/** The list filter that matches deriveState() exactly (plain Prisma-shaped object; `cutoff` = now - inactivity). */
export function stateFilter(state: string, cutoff: Date): Record<string, unknown> | null {
  const quiet = { status: 'ACTIVE', emailsSent: 0, emails: { none: { status: { in: UNSETTLED_EMAIL } } } };
  switch (state) {
    case 'IN_PROGRESS': return { ...quiet, lastActivityAt: { gt: cutoff } };
    case 'ELIGIBLE': return { ...quiet, lastActivityAt: { lte: cutoff }, OR: [{ customerId: { not: null } }, { contactEmail: { not: null } }] };
    case 'NO_EMAIL': return { ...quiet, lastActivityAt: { lte: cutoff }, customerId: null, contactEmail: null };
    case 'QUEUED': return { status: 'ACTIVE', AND: [{ emails: { some: { status: { in: OPEN_EMAIL } } } }, { emails: { none: { status: 'FAILED' } } }] };
    case 'SENT': return { status: 'ACTIVE', emailsSent: { gt: 0 }, emails: { none: { status: { in: UNSETTLED_EMAIL } } } };
    case 'FAILED': return { status: 'ACTIVE', emails: { some: { status: 'FAILED' } } };
    case 'COMPLETED': case 'EXPIRED': case 'CLOSED': case 'DISABLED': return { status: state };
    case 'RECOVERED': return { status: 'COMPLETED', recoveredAt: { not: null } };
    default: return null;
  }
}

// ------------------------------------------------------------------ privacy

/** "jo@example.com" -> "j***@e***.com" (enough to recognise, not enough to contact or enumerate). */
export function maskEmail(email: string | null | undefined): string | null {
  const e = normalizeEmail(email);
  if (!e) return null;
  const [local, domain] = e.split('@');
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local[0]}***@${host[0]}***${tld}`;
}

/** "8801712345678" -> "+880*****5678" */
export function maskPhone(phone: string | null | undefined): string | null {
  const p = normalizePhone(phone);
  if (!p) return null;
  return `+${p.slice(0, 3)}${'*'.repeat(Math.max(3, p.length - 7))}${p.slice(-4)}`;
}

/** Short, non-reversible-looking label for an attempt key in admin screens / logs (the key itself never leaves the server). */
export const shortKey = (k: string): string => `${k.slice(0, 4)}…${k.slice(-4)}`;

/**
 * The ways the SAME phone can be written on an order (the storefront stores the local 01XXXXXXXXX form, other channels the
 * international one). Used to look orders up by an attempt's normalised phone.
 */
export function phoneVariants(normalized: string | null | undefined): string[] {
  const n = normalizePhone(normalized);
  if (!n) return [];
  const out = new Set<string>([n, `+${n}`]);
  if (n.startsWith('880')) out.add(`0${n.slice(3)}`);
  return [...out];
}
