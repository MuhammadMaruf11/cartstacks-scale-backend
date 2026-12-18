import {
  decideDispatch,
  freshConsentRequired,
  importConsentAction,
  targetsForContact,
  type ContactForAudience,
} from './consent.policy';

const norm = {
  email: (s: string) => (/^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(s.trim()) ? s.trim().toLowerCase() : null),
  phone: (s: string) => (/^\d{8,15}$/.test(s) ? s : null),
};
const contact = (o: Partial<ContactForAudience> = {}): ContactForAudience => ({
  id: 'c1', email: 'a@x.com', extraEmails: [], phone: '8801712345678', name: 'A', consentStatus: 'OPTED_IN', ...o,
});
const none = new Set<string>();

describe('audience: consent and suppression', () => {
  it('a contact WITHOUT consent is never in an audience (and is counted as such)', () => {
    expect(targetsForContact(contact({ consentStatus: 'NONE' }), 'EMAIL', 'primary', none, norm)).toEqual({ targets: [], excluded: { noConsent: 1 } });
    expect(targetsForContact(contact({ consentStatus: 'NONE' }), 'SMS', 'primary', none, norm).targets).toHaveLength(0);
  });
  it('a WITHDRAWN contact is excluded on every channel', () => {
    for (const ch of ['EMAIL', 'WHATSAPP', 'SMS'] as const)
      expect(targetsForContact(contact({ consentStatus: 'WITHDRAWN' }), ch, 'primary', none, norm)).toEqual({ targets: [], excluded: { withdrawn: 1 } });
  });
  it('an opted-in contact is included with their normalised address', () => {
    const r = targetsForContact(contact({ email: 'A@X.com' }), 'EMAIL', 'primary', none, norm);
    expect(r.targets).toEqual([{ target: 'a@x.com', email: 'a@x.com', phone: '8801712345678', name: 'A', subscriberId: 'c1' }]);
  });
  it('a suppressed address is excluded even though the contact is opted in', () => {
    expect(targetsForContact(contact(), 'EMAIL', 'primary', new Set(['a@x.com']), norm)).toEqual({ targets: [], excluded: { suppressed: 1 } });
  });
  it('emailMode=all drops only the suppressed addresses, keeps the others, no duplicates', () => {
    const c = contact({ extraEmails: ['b@x.com', 'c@x.com'] });
    const r = targetsForContact(c, 'EMAIL', 'all', new Set(['b@x.com']), norm);
    expect(r.targets.map((t) => t.target)).toEqual(['a@x.com', 'c@x.com']);
  });
  it('suppression is per channel: an e-mail opt-out does not block SMS (the caller passes the channel\'s own set)', () => {
    const emailSuppressed = new Set(['a@x.com']);
    expect(targetsForContact(contact(), 'SMS', 'primary', new Set<string>(), norm).targets).toHaveLength(1);
    expect(targetsForContact(contact(), 'EMAIL', 'primary', emailSuppressed, norm).targets).toHaveLength(0);
    expect(targetsForContact(contact(), 'SMS', 'primary', new Set(['8801712345678']), norm).excluded).toEqual({ suppressed: 1 });
  });
  it('invalid / missing addresses become visible SKIPPED rows, never silent sends', () => {
    const r = targetsForContact(contact({ email: 'not-an-email' }), 'EMAIL', 'primary', none, norm);
    expect(r.targets).toEqual([{ target: 'skipped:c1', email: 'not-an-email', phone: '8801712345678', name: 'A', subscriberId: 'c1', skipReason: 'No valid email address' }]);
    expect(targetsForContact(contact({ phone: null }), 'WHATSAPP', 'primary', none, norm).targets[0].skipReason).toBe('No valid phone number');
  });
});

describe('dispatch-time eligibility (state at SEND time, not at campaign creation)', () => {
  const opted = { consentStatus: 'OPTED_IN' as const };
  it('sends only an opted-in, existing, unsuppressed contact', () => {
    expect(decideDispatch({ subscriberId: 's1', subscriber: opted, suppressed: false })).toEqual({ eligible: true });
  });
  it('a contact who unsubscribed AFTER the campaign was created is not sent', () => {
    const d = decideDispatch({ subscriberId: 's1', subscriber: opted, suppressed: true });
    expect(d).toMatchObject({ eligible: false, status: 'SUPPRESSED' });
  });
  it('withdrawn / never-consented / removed contacts are not sent', () => {
    expect(decideDispatch({ subscriberId: 's1', subscriber: { consentStatus: 'WITHDRAWN' }, suppressed: false })).toMatchObject({ eligible: false, status: 'SUPPRESSED' });
    expect(decideDispatch({ subscriberId: 's1', subscriber: { consentStatus: 'NONE' }, suppressed: false })).toMatchObject({ eligible: false, status: 'SUPPRESSED' });
    expect(decideDispatch({ subscriberId: 's1', subscriber: null, suppressed: false })).toMatchObject({ eligible: false, status: 'SKIPPED' });
  });
  it('a recipient with no consent record at all (e.g. queued before this feature existed) is not sent', () => {
    expect(decideDispatch({ subscriberId: null, subscriber: null, suppressed: false })).toMatchObject({ eligible: false, status: 'SUPPRESSED' });
  });
  it('suppression wins over everything', () => {
    expect(decideDispatch({ subscriberId: 's1', subscriber: opted, suppressed: true }).eligible).toBe(false);
    expect(decideDispatch({ subscriberId: null, subscriber: null, suppressed: true }).eligible).toBe(false);
  });
});

describe('import consent rules', () => {
  const yes = { confirmed: true as const, note: 'Collected at the 2026 Dhaka expo with a signed opt-in sheet' };
  const no = { confirmed: false as const };
  it('a new contact from an import does NOT silently become opted in', () => {
    expect(importConsentAction(null, no, false)).toBe('create_none');
  });
  it('a new contact is opted in only when the admin explicitly confirmed consent', () => {
    expect(importConsentAction(null, yes, false)).toBe('create_opted_in');
  });
  it('a duplicate import never changes an existing contact\'s consent', () => {
    expect(importConsentAction({ consentStatus: 'OPTED_IN' }, no, false)).toBe('keep');
    expect(importConsentAction({ consentStatus: 'OPTED_IN' }, yes, false)).toBe('keep');
    expect(importConsentAction({ consentStatus: 'NONE' }, no, false)).toBe('keep');
  });
  it('an import can promote NONE to opted in only with explicit confirmation', () => {
    expect(importConsentAction({ consentStatus: 'NONE' }, yes, false)).toBe('promote');
  });
  it('an import can never re-subscribe a withdrawn or suppressed contact', () => {
    expect(importConsentAction({ consentStatus: 'WITHDRAWN' }, yes, false)).toBe('keep');
    expect(importConsentAction({ consentStatus: 'OPTED_IN' }, yes, true)).toBe('blocked_suppressed');
    expect(importConsentAction(null, yes, true)).toBe('blocked_suppressed');
    expect(importConsentAction({ consentStatus: 'NONE' }, yes, true)).toBe('blocked_suppressed');
  });
});

describe('freshConsentRequired (a new address never inherits consent)', () => {
  const base = { email: 'a@x.com', extraEmails: ['b@x.com'], phone: '8801712345678', consentStatus: 'OPTED_IN' as const, consentSource: 'signup_form' };
  const same = { email: 'a@x.com', extraEmails: ['b@x.com'], phone: '8801712345678' };
  it('no new address or number: nothing changes (case-insensitive, removals allowed)', () => {
    expect(freshConsentRequired(base, same)).toBe(false);
    expect(freshConsentRequired(base, { ...same, email: 'A@X.com' })).toBe(false);
    expect(freshConsentRequired(base, { email: 'a@x.com', extraEmails: [], phone: null })).toBe(false);
  });
  it('a new primary/extra email or a new phone requires fresh consent', () => {
    expect(freshConsentRequired(base, { ...same, email: 'c@x.com' })).toBe(true);
    expect(freshConsentRequired(base, { ...same, extraEmails: ['b@x.com', 'c@x.com'] })).toBe(true);
    expect(freshConsentRequired(base, { ...same, phone: '8801799999999' })).toBe(true);
  });
  it('applies to OPTED_IN and to legacy sign-ups, never to WITHDRAWN or ordinary NONE contacts', () => {
    const changed = { ...same, email: 'c@x.com' };
    expect(freshConsentRequired({ ...base, consentStatus: 'NONE', consentSource: 'legacy_signup' }, changed)).toBe(true);
    expect(freshConsentRequired({ ...base, consentStatus: 'NONE', consentSource: null }, changed)).toBe(false);
    expect(freshConsentRequired({ ...base, consentStatus: 'WITHDRAWN' }, changed)).toBe(false);
  });
});
