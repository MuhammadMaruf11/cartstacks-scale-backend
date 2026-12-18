import { matches } from '../abandoned-carts/abandoned-cart.testkit';
import { DEFAULT_SETTINGS } from './incomplete-checkout.settings';
import {
  cooldownUntil, decideSend, deriveState, eligibleAtFor, firstEmailAt, isExpired, isInactive, manualSendRefusal, maskEmail, maskPhone,
  nextDueAfterActivity, nextEmailAfterSend, phoneVariants, pickCompletingOrder, stageRank, stagesBelow, stateFilter, RECOVERY_STATES,
  type AttemptIdentity, type OrderLite, type SendContext,
} from './incomplete-checkout.policy';

const S = { ...DEFAULT_SETTINGS, enabled: true };
const T0 = new Date('2026-03-01T10:00:00Z');
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

const ok: SendContext = {
  featureEnabled: true, status: 'ACTIVE', trigger: 'auto', emailsSent: 0, maxEmails: 2, orderPlaced: false, expired: false, stillInactive: true,
  validLineCount: 1, accountActive: null, email: 'jo@example.com', consent: 'OPTED_IN', suppressed: false, unsubscribeReady: true, inCooldown: false,
};

describe('timing', () => {
  it('inactivity threshold is configurable and exact', () => {
    expect(isInactive(T0, min(59), S)).toBe(false);
    expect(isInactive(T0, min(60), S)).toBe(true);
    expect(isInactive(T0, min(30), { inactivityMinutes: 30 })).toBe(true);
    expect(eligibleAtFor(T0, S)).toEqual(min(60));
    expect(firstEmailAt(T0, S)).toEqual(min(75));
  });
  it('expiry follows the attempt lifetime', () => {
    expect(isExpired(T0, min(72 * 60 - 1), S)).toBe(false);
    expect(isExpired(T0, min(72 * 60), S)).toBe(true);
  });
  it('follow-up is due after the cooldown and stops at the cap', () => {
    expect(nextEmailAfterSend(T0, 1, S)).toEqual(min(24 * 60));
    expect(nextEmailAfterSend(T0, 2, S)).toBeNull();
  });
  it('after renewed activity the next e-mail waits for a fresh inactivity period AND the cooldown', () => {
    expect(nextDueAfterActivity(min(10), null, 0, S)).toEqual(min(85));
    expect(nextDueAfterActivity(min(10), T0, 1, S)).toEqual(min(24 * 60)); // cooldown is later than activity + 75
    expect(nextDueAfterActivity(min(10), T0, 2, S)).toBeNull();
  });
  it('cooldownUntil is null once it has passed', () => {
    expect(cooldownUntil(null, T0, S)).toBeNull();
    expect(cooldownUntil(T0, min(60), S)).toEqual(min(24 * 60));
    expect(cooldownUntil(T0, min(24 * 60), S)).toBeNull();
  });
});

describe('stages only move forward', () => {
  it('ranks and "below" lists', () => {
    expect(stageRank('PAYMENT')).toBeGreaterThan(stageRank('SHIPPING'));
    expect(stagesBelow('STARTED')).toEqual([]);
    expect(stagesBelow('SHIPPING')).toEqual(['STARTED', 'CONTACT']);
  });
});

describe('decideSend (the final gate, on live data)', () => {
  it('sends when everything holds', () => expect(decideSend(ok)).toEqual({ action: 'send' }));
  it('a completed order closes the attempt for good, even when it is also expired', () => {
    expect(decideSend({ ...ok, orderPlaced: true })).toEqual({ action: 'complete' });
    expect(decideSend({ ...ok, orderPlaced: true, expired: true })).toEqual({ action: 'complete' });
  });
  it('an already completed / disabled / expired / closed attempt never sends', () => {
    expect(decideSend({ ...ok, status: 'COMPLETED' })).toEqual({ action: 'skip', reason: 'already_completed' });
    for (const status of ['DISABLED', 'EXPIRED', 'CLOSED'] as const) expect(decideSend({ ...ok, status })).toEqual({ action: 'skip', reason: 'recovery_not_active' });
  });
  it('feature off -> nothing', () => expect(decideSend({ ...ok, featureEnabled: false })).toEqual({ action: 'skip', reason: 'recovery_disabled' }));
  it('expired attempt expires', () => expect(decideSend({ ...ok, expired: true })).toEqual({ action: 'expire' }));
  it('checkout actively progressing is deferred, not mailed', () => expect(decideSend({ ...ok, stillInactive: false })).toEqual({ action: 'defer', reason: 'checkout_active' }));
  it('nothing purchasable left closes it', () => expect(decideSend({ ...ok, validLineCount: 0 })).toEqual({ action: 'close', reason: 'no_valid_items' }));
  it('the per-attempt cap holds', () => expect(decideSend({ ...ok, emailsSent: 2 })).toEqual({ action: 'skip', reason: 'limit_reached' }));
  it('no e-mail (guest without one / account without one) -> skip', () => expect(decideSend({ ...ok, email: null })).toEqual({ action: 'skip', reason: 'no_valid_email' }));
  it('deactivated account -> skip', () => expect(decideSend({ ...ok, accountActive: false })).toEqual({ action: 'skip', reason: 'customer_inactive' }));
  it('consent: only OPTED_IN may be mailed; withdrawn, suppressed and none are refused', () => {
    expect(decideSend({ ...ok, consent: 'NONE' })).toEqual({ action: 'skip', reason: 'no_marketing_consent' });
    expect(decideSend({ ...ok, consent: 'WITHDRAWN' })).toEqual({ action: 'skip', reason: 'opted_out' });
    expect(decideSend({ ...ok, suppressed: true })).toEqual({ action: 'skip', reason: 'opted_out' });
  });
  it('cooldown defers; a missing unsubscribe setup retries later (never sends without an unsubscribe link)', () => {
    expect(decideSend({ ...ok, inCooldown: true })).toEqual({ action: 'defer', reason: 'cooldown' });
    expect(decideSend({ ...ok, unsubscribeReady: false })).toEqual({ action: 'retry', reason: 'unsubscribe_not_configured' });
  });
  it('manual and automatic sends obey the same gate', () => {
    expect(decideSend({ ...ok, trigger: 'manual', consent: 'NONE' }).action).toBe('skip');
    expect(decideSend({ ...ok, trigger: 'manual', stillInactive: false }).action).toBe('defer');
  });
});

describe('manualSendRefusal', () => {
  const base = { status: 'ACTIVE', emailsSent: 0, maxEmails: 2, inFlight: false };
  it('allows an ordinary active attempt', () => expect(manualSendRefusal(base)).toBeNull());
  it('refuses completed, disabled, expired, in-flight, unknown-outcome and capped attempts', () => {
    for (const status of ['COMPLETED', 'DISABLED', 'EXPIRED', 'CLOSED']) expect(manualSendRefusal({ ...base, status })).not.toBeNull();
    expect(manualSendRefusal({ ...base, inFlight: true })).not.toBeNull();
    expect(manualSendRefusal({ ...base, unknownOutcome: true })).toMatch(/unknown/);
    expect(manualSendRefusal({ ...base, emailsSent: 2 })).toMatch(/limit/);
  });
});

describe('pickCompletingOrder', () => {
  const a: AttemptIdentity = { attemptKey: 'KEY-0123456789abcdef', customerId: 'u1', contactEmail: null, contactPhone: null, startedAt: T0, snapshotProductIds: ['p1'] };
  const order = (o: Partial<OrderLite> = {}): OrderLite => ({ id: 'o1', idempotencyKey: null, customerId: 'u1', customerEmail: null, customerPhone: null, createdAt: min(10), total: 100, status: 'PENDING', productIds: ['p1'], ...o });

  it('the exact key matches whatever the status or owner fields say', () => {
    expect(pickCompletingOrder(a, [order({ idempotencyKey: a.attemptKey, customerId: null, status: 'CANCELLED', productIds: [] })])?.id).toBe('o1');
  });
  it('same customer, later, overlapping product', () => expect(pickCompletingOrder(a, [order()])?.id).toBe('o1'));
  it('an older order, another product or another customer never closes it (a cancelled one still does: the customer ordered)', () => {
    expect(pickCompletingOrder(a, [order({ status: 'CANCELLED' })])?.id).toBe('o1');
    expect(pickCompletingOrder(a, [order({ createdAt: min(-5) })])).toBeNull();
    expect(pickCompletingOrder(a, [order({ productIds: ['p9'] })])).toBeNull();
    expect(pickCompletingOrder(a, [order({ customerId: 'u2' })])).toBeNull();
  });
  it('a guest is matched by their e-mail (any case) or phone (local or international form)', () => {
    const g: AttemptIdentity = { ...a, customerId: null, contactEmail: 'jo@example.com', contactPhone: '8801712345678' };
    expect(pickCompletingOrder(g, [order({ customerId: null, customerEmail: 'JO@Example.com' })])?.id).toBe('o1');
    expect(pickCompletingOrder(g, [order({ customerId: null, customerPhone: '01712345678' })])?.id).toBe('o1');
    expect(pickCompletingOrder(g, [order({ customerId: null, customerEmail: 'x@example.com', customerPhone: '01812345678' })])).toBeNull();
  });
  it("a signed-in customer's own account e-mail also counts (they ordered as a guest)", () => {
    expect(pickCompletingOrder({ ...a, accountEmail: 'jo@example.com' }, [order({ customerId: null, customerEmail: 'jo@example.com' })])?.id).toBe('o1');
  });
  it('the earliest matching order wins, and the exact match beats a fallback', () => {
    expect(pickCompletingOrder(a, [order({ id: 'late', createdAt: min(50) }), order({ id: 'early', createdAt: min(5) })])?.id).toBe('early');
    expect(pickCompletingOrder(a, [order({ id: 'fallback', createdAt: min(1) }), order({ id: 'exact', createdAt: min(90), idempotencyKey: a.attemptKey })])?.id).toBe('exact');
  });
  it('phoneVariants covers the local and international forms', () => {
    expect(phoneVariants('8801712345678')).toEqual(expect.arrayContaining(['8801712345678', '+8801712345678', '01712345678']));
    expect(phoneVariants('junk')).toEqual([]);
  });
});

describe('admin state: derive and filter agree', () => {
  const cutoff = min(-60); // "now" = T0, inactivity 60 => rows idle since before `cutoff` are past the threshold
  const now = T0;
  const mk = (o: any) => ({ status: 'ACTIVE', lastActivityAt: T0, emailsSent: 0, customerId: 'u1', contactEmail: null, completedAt: null, recoveredAt: null, emails: [], ...o });
  const rows = [
    mk({ id: 'fresh' }),
    mk({ id: 'idle', lastActivityAt: min(-120) }),
    mk({ id: 'noemail', lastActivityAt: min(-120), customerId: null }),
    mk({ id: 'queued', lastActivityAt: min(-120), emails: [{ status: 'PENDING' }] }),
    mk({ id: 'sending', lastActivityAt: min(-120), emails: [{ status: 'SENDING' }] }),
    mk({ id: 'sent', lastActivityAt: min(-120), emailsSent: 1, emails: [{ status: 'SENT' }] }),
    mk({ id: 'failed', lastActivityAt: min(-120), emails: [{ status: 'FAILED' }] }),
    mk({ id: 'failed-after-sent', lastActivityAt: min(-120), emailsSent: 1, emails: [{ status: 'SENT' }, { status: 'FAILED' }] }),
    mk({ id: 'done', status: 'COMPLETED' }),
    mk({ id: 'recovered', status: 'COMPLETED', recoveredAt: T0 }),
    mk({ id: 'exp', status: 'EXPIRED' }),
    mk({ id: 'closed', status: 'CLOSED' }),
    mk({ id: 'dis', status: 'DISABLED' }),
  ];
  const derive = (r: any) => deriveState({ status: r.status, lastActivityAt: r.lastActivityAt, emailsSent: r.emailsSent, hasEmailChannel: !!(r.customerId || r.contactEmail), emails: r.emails }, now, S);

  it.each(RECOVERY_STATES.map((s) => [s]))('filter %s returns exactly the rows deriveState labels %s', (state) => {
    const viaFilter = rows.filter((r) => matches(r, stateFilter(state, cutoff))).map((r) => r.id).sort();
    const viaDerive = rows.filter((r) => derive(r) === state).map((r) => r.id).sort();
    expect(viaFilter).toEqual(viaDerive);
  });
  it('RECOVERED is its own filter and an unknown state has no filter', () => {
    expect(rows.filter((r) => matches(r, stateFilter('RECOVERED', cutoff))).map((r) => r.id)).toEqual(['recovered']);
    expect(stateFilter('NOPE', cutoff)).toBeNull();
  });
  it('FAILED outranks QUEUED outranks SENT', () => {
    expect(derive(rows.find((r) => r.id === 'failed-after-sent'))).toBe('FAILED');
    expect(derive(rows.find((r) => r.id === 'queued'))).toBe('QUEUED');
  });
});

describe('privacy masks', () => {
  it('masks e-mail and phone', () => {
    expect(maskEmail('jo@example.com')).toBe('j***@e***.com');
    expect(maskPhone('01712345678')).toBe('+880******5678');
    expect(maskEmail('junk')).toBeNull();
    expect(maskPhone(null)).toBeNull();
    expect(maskEmail('jo@example.com')).not.toContain('jo@');
  });
});
