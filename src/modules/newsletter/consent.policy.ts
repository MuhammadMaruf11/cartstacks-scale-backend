/**
 * Pure marketing-consent rules (no database, no framework) so every business rule can be tested directly.
 *
 * Principles
 *  1. Importing, ordering, registering or being added by an admin is NEVER consent. Only an explicit, recorded
 *     opt-in makes a contact emailable.
 *  2. A suppression (unsubscribe / admin block) always wins, and is re-checked right before every send.
 *  3. Consent is never changed as a side effect of an import, a duplicate sign-up or a contact edit.
 */
export type ConsentStatus = 'NONE' | 'OPTED_IN' | 'WITHDRAWN';
export type Channel = 'EMAIL' | 'WHATSAPP' | 'SMS';

export interface ContactForAudience {
  id: string;
  email: string | null;
  extraEmails: string[];
  phone: string | null;
  name: string | null;
  consentStatus: ConsentStatus;
}

export interface AudienceTarget {
  target: string;
  email: string | null;
  phone: string | null;
  name: string | null;
  subscriberId: string | null;
  skipReason?: string;
}

export interface ExcludedCounts {
  noConsent: number;
  withdrawn: number;
  suppressed: number;
}

/**
 * Builds the recipients of ONE contact for a channel. `normEmail` / `normPhone` are injected so this stays pure.
 * Returns the sendable/skip rows plus what was excluded and why.
 */
export function targetsForContact(
  c: ContactForAudience,
  channel: Channel,
  emailMode: 'primary' | 'all',
  suppressed: ReadonlySet<string>,
  norm: { email: (s: string) => string | null; phone: (s: string) => string | null },
): { targets: AudienceTarget[]; excluded: Partial<ExcludedCounts> } {
  const base = { email: c.email, phone: c.phone, name: c.name, subscriberId: c.id };
  if (c.consentStatus === 'WITHDRAWN') return { targets: [], excluded: { withdrawn: 1 } };
  if (c.consentStatus !== 'OPTED_IN') return { targets: [], excluded: { noConsent: 1 } };

  if (channel === 'EMAIL') {
    const addrs = (emailMode === 'all' ? [c.email, ...c.extraEmails] : [c.email])
      .map((e) => (e ? norm.email(e) : null))
      .filter((e): e is string => !!e);
    if (addrs.length === 0)
      return {
        targets: [{ ...base, target: `skipped:${c.id}`, skipReason: 'No valid email address' }],
        excluded: {},
      };
    const ok = addrs.filter((a) => !suppressed.has(a));
    if (ok.length === 0) return { targets: [], excluded: { suppressed: 1 } };
    return { targets: ok.map((e) => ({ ...base, email: e, target: e })), excluded: {} };
  }
  const phone = c.phone ? norm.phone(c.phone) : null;
  if (!phone)
    return {
      targets: [{ ...base, target: `skipped:${c.id}`, skipReason: 'No valid phone number' }],
      excluded: {},
    };
  if (suppressed.has(phone)) return { targets: [], excluded: { suppressed: 1 } };
  return { targets: [{ ...base, phone, target: phone }], excluded: {} };
}

export type DispatchDecision =
  | { eligible: true }
  | { eligible: false; status: 'SUPPRESSED' | 'SKIPPED'; reason: string };

/**
 * Decision made for each claimed recipient IMMEDIATELY before it is sent, from the live state of the contact and
 * the suppression list (not from what was true when the campaign was created).
 * `subscriber` is the current row for recipient.subscriberId (null = the contact no longer exists).
 */
export function decideDispatch(i: {
  subscriberId: string | null;
  subscriber: { consentStatus: ConsentStatus } | null;
  suppressed: boolean;
  /** Manual Bulk Email entry linked to the recipient (its own consent evidence), if any. */
  manualRecipientId?: string | null;
  manual?: { consentStatus: ConsentStatus } | null;
}): DispatchDecision {
  if (i.suppressed)
    return { eligible: false, status: 'SUPPRESSED', reason: 'Not sent: the recipient unsubscribed or is on the suppression list' };
  // A recipient may carry up to two consent bases (an opted-in subscriber contact and/or a manual entry with recorded
  // consent). ANY live OPTED_IN basis allows the send; suppression (above) always wins.
  const manualId = i.manualRecipientId ?? null;
  if (manualId && i.manual?.consentStatus === 'OPTED_IN') return { eligible: true };
  if (i.subscriberId && i.subscriber?.consentStatus === 'OPTED_IN') return { eligible: true };
  if (!i.subscriberId && !manualId)
    return { eligible: false, status: 'SUPPRESSED', reason: 'Not sent: no marketing consent record for this recipient' };
  if (i.subscriberId) {
    if (!i.subscriber && !manualId)
      return { eligible: false, status: 'SKIPPED', reason: 'Not sent: the contact was removed after the campaign was created' };
    if (i.subscriber?.consentStatus === 'WITHDRAWN')
      return { eligible: false, status: 'SUPPRESSED', reason: 'Not sent: marketing consent was withdrawn' };
  }
  if (manualId) {
    if (!i.manual && !i.subscriber)
      return { eligible: false, status: 'SKIPPED', reason: 'Not sent: the manual recipient entry was removed after the campaign was created' };
    if (i.manual?.consentStatus === 'WITHDRAWN')
      return { eligible: false, status: 'SUPPRESSED', reason: 'Not sent: marketing consent was withdrawn' };
  }
  return { eligible: false, status: 'SUPPRESSED', reason: 'Not sent: no marketing consent' };
}

export type ImportConsent = { confirmed: false } | { confirmed: true; note: string };

/**
 * What an import row may do to consent. An import NEVER lowers consent and NEVER touches WITHDRAWN or suppressed
 * contacts; it can only promote NONE -> OPTED_IN, and only when the admin explicitly confirmed (with a note) that
 * the file was collected with consent.
 */
export function importConsentAction(
  existing: { consentStatus: ConsentStatus } | null,
  consent: ImportConsent,
  suppressed: boolean,
): 'create_opted_in' | 'create_none' | 'promote' | 'keep' | 'blocked_suppressed' {
  if (suppressed) return 'blocked_suppressed';
  if (!existing) return consent.confirmed ? 'create_opted_in' : 'create_none';
  if (existing.consentStatus === 'NONE' && consent.confirmed) return 'promote';
  return 'keep';
}

export interface ContactPoints {
  email: string | null;
  extraEmails: string[];
  phone: string | null;
}

/**
 * Marketing consent belongs to a PERSON'S ADDRESS, not to a database row. When an edit introduces an e-mail address
 * or phone number the contact did not have before, the consent that was recorded for the old address is NOT
 * transferred: the contact goes back to NONE (with source `address_changed`) until fresh evidence is recorded.
 *  - OPTED_IN: reset (otherwise a new, never-consented address would become emailable).
 *  - NONE + legacy_signup: also re-marked, so the owner's "confirm legacy sign-ups" action can never promote an
 *    address that did not take part in the original sign-up.
 *  - WITHDRAWN: never reset (an opt-out must not be erased by editing; re-consent is an explicit action).
 * Removing an address, or re-saving the same ones, changes nothing.
 */
export function freshConsentRequired(
  before: ContactPoints & { consentStatus: ConsentStatus; consentSource: string | null },
  after: ContactPoints,
): boolean {
  const had = new Set(
    [before.email, ...before.extraEmails].filter((e): e is string => !!e).map((e) => e.toLowerCase()),
  );
  const addedEmail = [after.email, ...after.extraEmails].some((e) => !!e && !had.has(e.toLowerCase()));
  const addedPhone = !!after.phone && after.phone !== before.phone;
  if (!addedEmail && !addedPhone) return false;
  return (
    before.consentStatus === 'OPTED_IN' ||
    (before.consentStatus === 'NONE' && before.consentSource === 'legacy_signup')
  );
}

export const ADDRESS_CHANGED_NOTE =
  'Marketing consent was not transferred to a new address/number. Record fresh consent evidence to email it.';
