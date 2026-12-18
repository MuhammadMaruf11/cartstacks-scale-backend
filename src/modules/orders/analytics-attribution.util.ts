export interface AnalyticsAttributionCandidate {
  id: string;
  userId: string | null;
  lastActivityAt: Date;
  endedAt: Date | null;
  consentBasis: string;
}

/** Fail closed: an order only links to an existing, active session whose server-side consent basis permits collection. */
export function isEligibleAnalyticsAttribution(
  session: AnalyticsAttributionCandidate | null,
  now: Date,
  timeoutMinutes: number,
  authenticatedCustomerId?: string,
): session is AnalyticsAttributionCandidate {
  if (!session || !['granted', 'not_required'].includes(session.consentBasis) || session.endedAt !== null) return false;
  if (!Number.isInteger(timeoutMinutes) || timeoutMinutes < 1 || timeoutMinutes > 240) return false;
  const age = now.getTime() - session.lastActivityAt.getTime();
  if (!Number.isFinite(age) || age < 0 || age > timeoutMinutes * 60_000) return false;
  return authenticatedCustomerId
    ? session.userId === authenticatedCustomerId
    : session.userId === null;
}
