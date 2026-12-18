type EventRow = {
  id: string;
  type: string;
  actorId?: string | null;
  actorType?: string;
  actor?: unknown;
  fromStatus?: string | null;
  toStatus?: string | null;
  fromPaymentStatus?: string | null;
  toPaymentStatus?: string | null;
  createdAt: Date | string;
  [key: string]: unknown;
};
type AuditRow = {
  id: string;
  action: string;
  actorId?: string | null;
  actor?: unknown;
  before?: unknown;
  after?: unknown;
  createdAt: Date | string;
};

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

function mirroredTransition(row: AuditRow) {
  const before = object(row.before);
  const after = object(row.after);
  if (
    row.action === 'order.status_change' &&
    typeof before.status === 'string' &&
    typeof after.status === 'string'
  ) {
    return {
      type: 'STATUS_CHANGED',
      fromStatus: before.status,
      toStatus: after.status,
    };
  }
  if (
    row.action === 'order.payment_status_change' &&
    typeof before.paymentStatus === 'string' &&
    typeof after.paymentStatus === 'string'
  ) {
    return {
      type:
        before.paymentStatus === after.paymentStatus
          ? 'PAYMENT_RECORDED'
          : 'PAYMENT_STATUS_CHANGED',
      fromPaymentStatus: before.paymentStatus,
      toPaymentStatus: after.paymentStatus,
    };
  }
  return null;
}

function signature(value: Record<string, unknown>) {
  return JSON.stringify([
    value.type,
    value.actorId ?? null,
    value.fromStatus ?? null,
    value.toStatus ?? null,
    value.fromPaymentStatus ?? null,
    value.toPaymentStatus ?? null,
  ]);
}

/** Retain every legacy audit row. Suppress one only when it exactly mirrors a typed transition. */
export function mergeOrderHistory(events: EventRow[], audits: AuditRow[]) {
  const available = new Map<string, number>();
  for (const event of events) {
    const key = signature(event);
    available.set(key, (available.get(key) ?? 0) + 1);
  }
  const legacy = audits.flatMap((audit) => {
    const transition = mirroredTransition(audit);
    if (transition) {
      const key = signature({ ...transition, actorId: audit.actorId });
      const count = available.get(key) ?? 0;
      if (count > 0) {
        available.set(key, count - 1);
        return [];
      }
    }
    return [
      {
        id: `legacy:${audit.id}`,
        type: 'LEGACY_AUDIT',
        actorId: audit.actorId ?? null,
        actor: audit.actor ?? null,
        actorType: audit.actorId ? 'LEGACY' : 'SYSTEM',
        createdAt: audit.createdAt,
        metadata: {
          legacyAction: audit.action,
          legacyBefore: object(audit.before),
          legacyAfter: object(audit.after),
        },
      },
    ];
  });
  return [...events, ...legacy].sort((a, b) => {
    const time =
      new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    return time || b.id.localeCompare(a.id);
  });
}
