import { ConflictException } from '@nestjs/common';

/**
 * ONE SAFE EMAIL SLOT — the single definition used by BOTH recovery systems
 * (Phase 10A abandoned carts: abandoned_cart_emails.recoveryId, and Phase 10B
 * incomplete checkouts: incomplete_checkout_emails.checkoutId).
 *
 * A recovery record may have at most ONE "blocking" email row:
 *   - PENDING                          queued, will be sent
 *   - SENDING                          being sent right now
 *   - FAILED with outcomeUnknown=true  the provider may already have delivered it
 *
 * Enforced by the database (migration 20270103010000_recovery_email_single_slot):
 * a PARTIAL UNIQUE INDEX on the parent id with exactly this predicate. The
 * application checks below are only friendly pre-checks / messages; the index is
 * what makes a stale pre-read harmless.
 */
export const BLOCKING_EMAIL_STATUSES = ['PENDING', 'SENDING'] as const;

/** Prisma `where` fragment matching a blocking email row (spread it into a filter). */
export function blockingEmailWhere(): {
  OR: Array<Record<string, unknown>>;
} {
  return {
    OR: [
      { status: { in: [...BLOCKING_EMAIL_STATUSES] } },
      { status: 'FAILED', outcomeUnknown: true },
    ],
  };
}

export function isBlockingEmail(e: {
  status: string;
  outcomeUnknown?: boolean | null;
}): boolean {
  return (
    (BLOCKING_EMAIL_STATUSES as readonly string[]).includes(e.status) ||
    (e.status === 'FAILED' && e.outcomeUnknown === true)
  );
}

export const SLOT_BUSY_MESSAGE =
  'Another recovery e-mail is already queued, being sent, or may already have been delivered (its outcome is unknown), so no further e-mail can be queued right now.';

/**
 * A unique violation raised while queueing/re-queueing an e-mail row can only be
 * the one-blocking-row index (the (parent, sequence) key is never updated), so
 * it is reported as a clear 409 instead of a raw 500.
 */
export function mapSlotConflict(err: unknown): unknown {
  if ((err as { code?: string } | null)?.code === 'P2002') {
    return new ConflictException(SLOT_BUSY_MESSAGE);
  }
  return err;
}
