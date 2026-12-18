// PURE helpers: the admin-facing recipient status vocabulary, derived from the stored columns (no enum migration).
//
//   stored status / flags                              -> display status
//   PENDING, nextAttemptAt NULL                        -> PENDING   (waiting to be claimed)
//   PENDING, nextAttemptAt set                         -> RETRY     (a retry is scheduled after a temporary failure)
//   SENDING                                            -> SENDING
//   SENT                                               -> ACCEPTED  (accepted by the provider; NOT proof of inbox delivery)
//   FAILED, outcomeUnknown = false                     -> FAILED    (definitely not sent)
//   FAILED, outcomeUnknown = true                      -> UNKNOWN   (provider MAY have it; never auto-retried)
//   SKIPPED | SUPPRESSED                               -> EXCLUDED  (deliberately not sent: invalid / no consent / suppressed)

export type DisplayStatus = 'PENDING' | 'SENDING' | 'ACCEPTED' | 'FAILED' | 'RETRY' | 'UNKNOWN' | 'EXCLUDED';
export const DISPLAY_STATUSES: DisplayStatus[] = ['PENDING', 'SENDING', 'ACCEPTED', 'FAILED', 'RETRY', 'UNKNOWN', 'EXCLUDED'];

export function displayStatus(r: { status: string; outcomeUnknown?: boolean | null; nextAttemptAt?: Date | string | null }): DisplayStatus {
  switch (r.status) {
    case 'PENDING': return r.nextAttemptAt ? 'RETRY' : 'PENDING';
    case 'SENDING': return 'SENDING';
    case 'SENT': return 'ACCEPTED';
    case 'FAILED': return r.outcomeUnknown ? 'UNKNOWN' : 'FAILED';
    default: return 'EXCLUDED';
  }
}

/** Prisma `where` fragment (for NewsletterRecipient) selecting one display status. Database-backed filtering. */
export function displayStatusWhere(d: DisplayStatus): Record<string, unknown> {
  switch (d) {
    case 'PENDING': return { status: 'PENDING', nextAttemptAt: null };
    case 'RETRY': return { status: 'PENDING', nextAttemptAt: { not: null } };
    case 'SENDING': return { status: 'SENDING' };
    case 'ACCEPTED': return { status: 'SENT' };
    case 'FAILED': return { status: 'FAILED', outcomeUnknown: false };
    case 'UNKNOWN': return { status: 'FAILED', outcomeUnknown: true };
    case 'EXCLUDED': return { status: { in: ['SKIPPED', 'SUPPRESSED'] } };
  }
}

export interface Counters {
  total: number;
  eligible: number;
  excluded: number;
  pending: number;
  sending: number;
  accepted: number;
  failed: number;
  retry: number;
  unknown: number;
}

/** groups: groupBy(['status','outcomeUnknown']) rows; retryScheduled: count of PENDING rows with nextAttemptAt set. */
export function computeCounters(
  groups: Array<{ status: string; outcomeUnknown?: boolean | null; _count: { _all: number } }>,
  retryScheduled: number,
): Counters {
  const n = (st: string, unk?: boolean) =>
    groups.filter((g) => g.status === st && (unk === undefined || !!g.outcomeUnknown === unk)).reduce((a, g) => a + g._count._all, 0);
  const total = groups.reduce((a, g) => a + g._count._all, 0);
  const excluded = n('SKIPPED') + n('SUPPRESSED');
  const retry = Math.min(retryScheduled, n('PENDING'));
  return {
    total,
    eligible: total - excluded,
    excluded,
    pending: n('PENDING') - retry,
    sending: n('SENDING'),
    accepted: n('SENT'),
    failed: n('FAILED', false),
    retry,
    unknown: n('FAILED', true),
  };
}

/** Display status a recipient has AFTER an event (events do not carry the nextAttemptAt/outcomeUnknown flags). */
export function displayStatusAfterEvent(e: { type: string; toStatus?: string | null }): DisplayStatus {
  if (e.type === 'RETRY_SCHEDULED') return 'RETRY';
  if (e.type === 'UNKNOWN_OUTCOME') return 'UNKNOWN';
  switch (e.toStatus) {
    case 'SENDING': return 'SENDING';
    case 'SENT': return 'ACCEPTED';
    case 'FAILED': return 'FAILED';
    case 'SKIPPED':
    case 'SUPPRESSED': return 'EXCLUDED';
    default: return 'PENDING';
  }
}
