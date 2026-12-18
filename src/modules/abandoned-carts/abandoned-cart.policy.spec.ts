import {
  abandonedAtFor, decideSend, firstEmailAt, isInactive, manualSendRefusal, MAX_SEND_ATTEMPTS,
  isConvertingOrder, nextEmailAfterSend, pickAttributableOrder, resolveVariation, retryDelayMs, validLines, type SendContext,
} from './abandoned-cart.policy';
import { DEFAULT_SETTINGS } from './abandoned-cart.settings';

const T0 = new Date('2026-01-01T10:00:00Z');
const min = (n: number) => new Date(T0.getTime() + n * 60_000);

describe('abandonment eligibility and inactivity threshold', () => {
  it('uses 60 minutes by default', () => {
    expect(DEFAULT_SETTINGS.inactivityMinutes).toBe(60);
    expect(isInactive(T0, min(59), DEFAULT_SETTINGS)).toBe(false);
    expect(isInactive(T0, min(60), DEFAULT_SETTINGS)).toBe(true);
  });
  it('honours a configured threshold', () => {
    expect(isInactive(T0, min(30), { inactivityMinutes: 30 })).toBe(true);
    expect(isInactive(T0, min(29), { inactivityMinutes: 30 })).toBe(false);
  });
  it('abandonedAt is when the cart crossed the threshold, not when the scheduler noticed', () => {
    expect(abandonedAtFor(T0, DEFAULT_SETTINGS).getTime()).toBe(min(60).getTime());
  });
  it('first e-mail is 60 minutes after abandonment by default', () => {
    expect(firstEmailAt(min(60), DEFAULT_SETTINGS).getTime()).toBe(min(120).getTime());
  });
});

describe('empty / invalid carts are never recovery candidates', () => {
  const good = { productId: 'p1', productVariationId: 'v1', quantity: 2, product: { name: 'Bike', isActive: true, isPublished: true }, variation: { id: 'v1', productId: 'p1', inventory: { quantity: 5 } } };
  it('keeps a valid line', () => expect(validLines([good])).toEqual([{ productId: 'p1', productVariationId: 'v1', quantity: 2, name: 'Bike' }]));
  it('empty cart -> nothing', () => expect(validLines([])).toEqual([]));
  it('drops inactive, unpublished, missing, out-of-stock, wrong-variation and bad-quantity lines', () => {
    expect(validLines([{ ...good, product: { name: 'x', isActive: false, isPublished: true } }])).toEqual([]);
    expect(validLines([{ ...good, product: { name: 'x', isActive: true, isPublished: false } }])).toEqual([]);
    expect(validLines([{ ...good, product: null }])).toEqual([]);
    expect(validLines([{ ...good, variation: { id: 'v1', productId: 'p1', inventory: { quantity: 0 } } }])).toEqual([]);
    expect(validLines([{ ...good, variation: { id: 'v1', productId: 'OTHER', inventory: { quantity: 5 } } }])).toEqual([]);
    expect(validLines([{ ...good, variation: null }])).toEqual([]);
    expect(validLines([{ ...good, quantity: 0 }])).toEqual([]);
    expect(validLines([{ ...good, quantity: 1.5 }])).toEqual([]);
    expect(validLines([{ ...good, variation: { id: 'v1', productId: 'p1', inventory: null } }])).toEqual([]); // no stock record: cannot check stock
  });
  it('a line whose cart row has no variation id is kept under its RESOLVED variation id', () => {
    expect(validLines([{ ...good, productVariationId: null, variation: { id: 'only', productId: 'p1', inventory: { quantity: 1 } } }])).toEqual([
      { productId: 'p1', productVariationId: 'only', quantity: 2, name: 'Bike' },
    ]);
  });
});

describe('resolveVariation (same rule as checkout)', () => {
  const v = (id: string, productId = 'p1') => ({ id, productId, inventory: { quantity: 1 } });
  it('an explicit id must belong to the product', () => {
    expect(resolveVariation({ productId: 'p1', productVariationId: 'a' }, v('a'), [])).toEqual(v('a'));
    expect(resolveVariation({ productId: 'p1', productVariationId: 'a' }, v('a', 'other'), [])).toBeNull();
    expect(resolveVariation({ productId: 'p1', productVariationId: 'a' }, null, [v('a')])).toBeNull();
    expect(resolveVariation({ productId: 'p1', productVariationId: 'a' }, v('b'), [])).toBeNull();
  });
  it('without an id the product must have exactly ONE variation', () => {
    expect(resolveVariation({ productId: 'p1', productVariationId: null }, null, [v('only')])).toEqual(v('only'));
    expect(resolveVariation({ productId: 'p1', productVariationId: null }, null, [v('a'), v('b')])).toBeNull();
    expect(resolveVariation({ productId: 'p1', productVariationId: null }, null, [])).toBeNull();
    expect(resolveVariation({ productId: 'p1', productVariationId: null }, null, [v('x', 'other')])).toBeNull();
  });
});

describe('what counts as a conversion', () => {
  const act = { cartActivityAt: min(0), snapshotProductIds: ['p1', 'p2'] };
  const order = (o: any = {}) => ({ status: 'PENDING', createdAt: min(10), productIds: ['p1'], ...o });
  it('a later, non-cancelled order containing a product from the cart converts it', () => expect(isConvertingOrder(order(), act)).toBe(true));
  it('an unrelated order does not', () => expect(isConvertingOrder(order({ productIds: ['zzz'] }), act)).toBe(false));
  it('a cancelled order STILL counts as the customer having ordered (no further reminder); revenue is a separate rule', () => expect(isConvertingOrder(order({ status: 'CANCELLED' }), act)).toBe(true));
  it('an order placed before the cart went inactive does not', () => expect(isConvertingOrder(order({ createdAt: min(-5) }), act)).toBe(false));
});

const ok: SendContext = {
  featureEnabled: true, recoveryStatus: 'ABANDONED', trigger: 'auto', emailsSent: 0, maxEmails: 2,
  cartUnchanged: true, orderSinceActivity: false, validLineCount: 1, customerActive: true,
  email: 'a@b.co', consent: 'OPTED_IN', suppressed: false, unsubscribeReady: true,
};

describe('final send gate (re-checked against live data before every send)', () => {
  it('sends when everything holds', () => expect(decideSend(ok)).toEqual({ action: 'send' }));
  it('never sends when the cart already converted into an order', () => expect(decideSend({ ...ok, orderSinceActivity: true })).toEqual({ action: 'close', reason: 'order_placed' }));
  it('never sends for an already recovered cart', () => expect(decideSend({ ...ok, recoveryStatus: 'RECOVERED' }).action).toBe('close'));
  it('never sends when recovery was disabled or closed', () => {
    expect(decideSend({ ...ok, recoveryStatus: 'DISABLED' }).action).toBe('skip');
    expect(decideSend({ ...ok, recoveryStatus: 'CLOSED' }).action).toBe('skip');
  });
  it('never sends when the cart changed again or has no valid items left', () => {
    expect(decideSend({ ...ok, cartUnchanged: false })).toEqual({ action: 'close', reason: 'cart_changed' });
    expect(decideSend({ ...ok, validLineCount: 0 })).toEqual({ action: 'close', reason: 'no_valid_items' });
  });
  it('never sends past the per-cart limit (default 2)', () => {
    expect(decideSend({ ...ok, emailsSent: 2 })).toEqual({ action: 'skip', reason: 'limit_reached' });
    expect(decideSend({ ...ok, emailsSent: 1 }).action).toBe('send');
  });
  it('opt-out handling: unsubscribed / withdrawn / never opted in are not e-mailed', () => {
    expect(decideSend({ ...ok, suppressed: true })).toEqual({ action: 'skip', reason: 'opted_out' });
    expect(decideSend({ ...ok, consent: 'WITHDRAWN' })).toEqual({ action: 'skip', reason: 'opted_out' });
    expect(decideSend({ ...ok, consent: 'NONE' })).toEqual({ action: 'skip', reason: 'no_marketing_consent' });
  });
  it('never fabricates contact info: no valid e-mail or inactive customer -> skip', () => {
    expect(decideSend({ ...ok, email: null })).toEqual({ action: 'skip', reason: 'no_valid_email' });
    expect(decideSend({ ...ok, customerActive: false })).toEqual({ action: 'skip', reason: 'customer_inactive' });
  });
  it('feature switched off -> skip; unsubscribe not configured -> retry later (never an un-unsubscribable mail)', () => {
    expect(decideSend({ ...ok, featureEnabled: false }).action).toBe('skip');
    expect(decideSend({ ...ok, unsubscribeReady: false }).action).toBe('retry');
  });
});

describe('follow-ups and retry back-off', () => {
  it('schedules the follow-up after the interval and stops at the cap', () => {
    const s = { maxEmails: 2, followUpIntervalMinutes: 1440 };
    expect(nextEmailAfterSend(T0, 1, s)!.getTime()).toBe(T0.getTime() + 1440 * 60_000);
    expect(nextEmailAfterSend(T0, 2, s)).toBeNull();
  });
  it('retries with growing delays and then gives up', () => {
    expect(retryDelayMs(1)).toBe(2 * 60_000);
    expect(retryDelayMs(2)).toBe(10 * 60_000);
    expect(retryDelayMs(3)).toBe(30 * 60_000);
    expect(retryDelayMs(MAX_SEND_ATTEMPTS)).toBeNull();
  });
});

describe('manual send eligibility', () => {
  const base = { recoveryStatus: 'ABANDONED', emailsSent: 0, maxEmails: 2, inFlight: false };
  it('allows an active cart', () => expect(manualSendRefusal(base)).toBeNull());
  it('refuses duplicates in flight, the limit, recovered, disabled and closed carts', () => {
    expect(manualSendRefusal({ ...base, inFlight: true })).toMatch(/already queued/);
    expect(manualSendRefusal({ ...base, emailsSent: 2 })).toMatch(/limit/);
    expect(manualSendRefusal({ ...base, recoveryStatus: 'RECOVERED' })).toMatch(/already recovered/);
    expect(manualSendRefusal({ ...base, recoveryStatus: 'DISABLED' })).toMatch(/disabled/);
    expect(manualSendRefusal({ ...base, recoveryStatus: 'CLOSED' })).toMatch(/no longer/);
  });
});

describe('recovery attribution picks the correct order', () => {
  const redeemedAt = min(10);
  const windowEnd = min(10 + 7 * 1440);
  const o = (id: string, at: number, products: string[], status = 'PENDING') => ({ id, createdAt: min(at), total: 100, status, productIds: products });
  const opts = { redeemedAt, windowEnd, snapshotProductIds: ['p1', 'p2'] };
  it('attributes the earliest later order containing a cart product', () => {
    expect(pickAttributableOrder([o('late', 500, ['p1']), o('early', 30, ['p2'])], opts)!.id).toBe('early');
  });
  it('ignores an order placed BEFORE the link was redeemed', () => expect(pickAttributableOrder([o('before', 5, ['p1'])], opts)).toBeNull());
  it('ignores an unrelated order (no product from the abandoned cart)', () => expect(pickAttributableOrder([o('other', 30, ['p9'])], opts)).toBeNull());
  it('ignores a cancelled order and one outside the window', () => {
    expect(pickAttributableOrder([o('c', 30, ['p1'], 'CANCELLED')], opts)).toBeNull();
    expect(pickAttributableOrder([o('w', 10 + 8 * 1440, ['p1'])], opts)).toBeNull();
  });
});

describe('manual send with an unknown previous outcome', () => {
  it('is refused: the previous e-mail may already have been delivered', () => {
    expect(manualSendRefusal({ recoveryStatus: 'ABANDONED', emailsSent: 0, maxEmails: 2, inFlight: false, unknownOutcome: true })).toMatch(/unknown/);
    expect(manualSendRefusal({ recoveryStatus: 'ABANDONED', emailsSent: 0, maxEmails: 2, inFlight: false, unknownOutcome: false })).toBeNull();
  });
});
