/**
 * MINI PHASE 00G - SUPER ADMIN "MOVE TO PROCESSING" OVERRIDE (pure rules).
 *
 * No Nest / Prisma imports, so this file runs under plain Node and is unit-tested without a database. OrdersService calls
 * these functions; it adds the database reads, the transaction and the audit writes around them.
 *
 * WHAT THE OVERRIDE IS
 *   A Super Admin may move an order to PROCESSING from ANY other status (Pending, Confirmed, Ready to ship, Shipped,
 *   Completed, Cancelled, Returned, Refunded, Failed delivery). It is the ONLY status the override can target. Every other
 *   move, for every role including Super Admin, keeps going through ALLOWED_STATUS_TRANSITIONS and the per-status
 *   permissions exactly as before. The stock effect of the move is NOT decided here: it is still the one rule in
 *   order-stock-policy.util.ts (a move out of Cancelled / Returned / Failed delivery deducts the units again, all-or-nothing;
 *   every other origin moves no stock).
 *
 * THE EDIT WINDOW (no migration, no new column)
 *   The override writes a normal STATUS_CHANGED order event whose metadata carries `superAdminOverride: true`. An order is
 *   "unlocked for Super Admin editing" exactly while BOTH hold:
 *     1. its status is PROCESSING, and
 *     2. the most recent STATUS_CHANGED event of the order is such an override event.
 *   The next status change of any kind (the latest event is then no longer an override), or reaching PROCESSING the normal
 *   way, closes the window by itself. Nothing has to be "locked again".
 *   An order that is Processing because of the ordinary workflow has NO window: the override has to be applied first.
 */

export const PROCESSING_OVERRIDE_TARGET = 'PROCESSING' as const;
/** Fixed note stored on the override's order event (never user supplied text). */
export const PROCESSING_OVERRIDE_EVENT_NOTE = 'Super Admin override to Processing';

/** The slice of an OrderEvent row these rules read. */
export interface StatusEventLike {
  type?: string | null;
  fromStatus?: string | null;
  toStatus?: string | null;
  metadata?: unknown;
}

/** True for an order event written by the Super Admin override (a STATUS_CHANGED into PROCESSING flagged in metadata). */
export function isProcessingOverrideEvent(ev: StatusEventLike | null | undefined): boolean {
  if (!ev || ev.type !== 'STATUS_CHANGED' || ev.toStatus !== PROCESSING_OVERRIDE_TARGET) return false;
  const md = ev.metadata;
  return !!md && typeof md === 'object' && !Array.isArray(md) && (md as Record<string, unknown>).superAdminOverride === true;
}

/** The edit window: the order is PROCESSING and its latest status change was the Super Admin override. */
export function isOverrideWindowOpen(orderStatus: string | null | undefined, latestStatusEvent: StatusEventLike | null | undefined): boolean {
  return orderStatus === PROCESSING_OVERRIDE_TARGET && isProcessingOverrideEvent(latestStatusEvent);
}

export type OverrideRefusalCode = 'NOT_SUPER_ADMIN' | 'ORDER_DELETED' | 'ALREADY_PROCESSING';

export type OverrideVerdict =
  /** Apply the move. */
  | { ok: true; kind: 'MOVE' }
  /** The override was already applied and the order is still unlocked: a retry / double click is a harmless no-op. */
  | { ok: true; kind: 'ALREADY_UNLOCKED' }
  | { ok: false; code: OverrideRefusalCode; message: string };

/** Whether the override may be applied to an order right now. Server authority; the UI only mirrors it. */
export function decideProcessingOverride(input: {
  status: string;
  deleted?: boolean;
  actorIsSuperAdmin: boolean;
  windowOpen: boolean;
}): OverrideVerdict {
  if (!input.actorIsSuperAdmin) {
    return { ok: false, code: 'NOT_SUPER_ADMIN', message: 'Only a Super Admin can move an order to Processing from any status.' };
  }
  if (input.deleted) {
    return { ok: false, code: 'ORDER_DELETED', message: 'This order is deleted. Restore it before moving it to Processing.' };
  }
  if (input.status === PROCESSING_OVERRIDE_TARGET) {
    if (input.windowOpen) return { ok: true, kind: 'ALREADY_UNLOCKED' };
    return {
      ok: false,
      code: 'ALREADY_PROCESSING',
      message: 'This order is already Processing. The Super Admin override only applies to an order in another status.',
    };
  }
  return { ok: true, kind: 'MOVE' };
}

export interface ItemsEditStatusGate {
  allowed: boolean;
  /** True when the edit is allowed ONLY because of the Super Admin override window (not because the order is Pending). */
  viaOverride: boolean;
  /** Present when not allowed: the same fixed text the PENDING-only rule has always produced. */
  reason?: string;
}

/**
 * The status rule of a website order's item / amount edit. Unchanged for everyone (PENDING only) except for the one
 * Super Admin case: an open override window. `windowOpen` must already be false for anyone who is not a Super Admin, but the
 * actor flag is checked here as well so the rule can never be satisfied by the window alone.
 */
export function itemsEditStatusGate(input: { status: string; actorIsSuperAdmin: boolean; windowOpen: boolean }): ItemsEditStatusGate {
  if (input.status === 'PENDING') return { allowed: true, viaOverride: false };
  if (input.actorIsSuperAdmin && input.status === PROCESSING_OVERRIDE_TARGET) return { allowed: true, viaOverride: true };
  return { allowed: false, viaOverride: false, reason: `Items can only be edited while the order is PENDING (this order is ${input.status})` };
}

/**
 * An issued invoice normally freezes the items. Inside the override window it does not (a Confirmed order always has one, so
 * the override would otherwise unlock nothing). The invoice itself is NEVER rewritten: it keeps the snapshot it was issued with.
 */
export function invoiceBlocksItemsEdit(input: { hasInvoice: boolean; viaOverride: boolean }): boolean {
  return input.hasInvoice && !input.viaOverride;
}

/** The metadata of the override's STATUS_CHANGED event (the stock part is merged in by the caller). */
export function buildOverrideEventMetadata(input: { previousStatus: string }): Record<string, unknown> {
  return {
    superAdminOverride: true,
    previousStatus: input.previousStatus,
    newStatus: PROCESSING_OVERRIDE_TARGET,
  };
}

/** What the Super Admin UI needs to know about one order (returned by GET /orders/:id/override/processing). */
export interface ProcessingOverrideState {
  orderId: string;
  status: string;
  /** The override can be applied now (the order is in a status other than Processing). */
  canOverride: boolean;
  /** The override window is open: the Super Admin may edit items and amounts of this order. */
  editUnlocked: boolean;
  unlockedAt: string | null;
  unlockedFromStatus: string | null;
}

export function buildProcessingOverrideState(input: {
  orderId: string;
  status: string;
  latestStatusEvent: (StatusEventLike & { createdAt?: Date | string | null }) | null | undefined;
}): ProcessingOverrideState {
  const editUnlocked = isOverrideWindowOpen(input.status, input.latestStatusEvent);
  const at = input.latestStatusEvent?.createdAt;
  return {
    orderId: input.orderId,
    status: input.status,
    canOverride: input.status !== PROCESSING_OVERRIDE_TARGET,
    editUnlocked,
    unlockedAt: editUnlocked && at ? new Date(at).toISOString() : null,
    unlockedFromStatus: editUnlocked ? (input.latestStatusEvent?.fromStatus ?? null) : null,
  };
}
