/* eslint-disable @typescript-eslint/no-explicit-any */
import { ConflictException, ForbiddenException, GoneException, NotFoundException } from '@nestjs/common';
import { AbandonedCartService } from './abandoned-cart.service';
import { DEFAULT_SETTINGS } from './abandoned-cart.settings';
import { generateRecoveryToken, hashRecoveryToken } from './abandoned-cart.token';
import { table } from './abandoned-cart.testkit';

const SETTINGS = { ...DEFAULT_SETTINGS, enabled: true };

function build(over: Record<string, any> = {}) {
  const emailsTable = table([] as any[]);
  const db: any = {
    emails: emailsTable.rows,
    abandonedCartEmail: { ...emailsTable, updateMany: jest.fn(emailsTable.updateMany), createMany: jest.fn(async () => ({ count: 1 })) },
    abandonedCartRecovery: {
      findUnique: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
      createMany: jest.fn(async () => ({ count: 0 })),
    },
    product: { findMany: jest.fn(async () => []) },
    productVariation: { findMany: jest.fn(async () => []) },
    cart: { findUnique: jest.fn(async () => null) },
    $queryRaw: jest.fn(async () => []), // the FOR UPDATE row lock in redeem()
    $transaction: jest.fn(async (fn: any) => fn(db)),
    ...over,
  };
  const settings: any = { get: jest.fn(async () => SETTINGS) };
  const audit: any = { record: jest.fn(async () => undefined) };
  return { db, service: new AbandonedCartService(db, settings, audit), audit };
}

function sentEmail(token: string, over: any = {}) {
  return {
    id: 'e1', status: 'SENT', tokenHash: hashRecoveryToken(token), tokenExpiresAt: new Date(Date.now() + 3600_000),
    redeemedAt: null, openedAt: null, outcomeUnknown: false,
    recovery: { id: 'r1', status: 'ABANDONED', customerId: 'cust1', openedAt: null, itemsSnapshot: [{ productId: 'p1', productVariationId: 'v1', quantity: 3, name: 'Bike' }] },
    ...over,
  };
}
const variation = (price: number, stock: number | null, id = 'v1') => ({ id, productId: 'p1', sku: 'S', weight: 1, price, salePrice: null, inventory: stock === null ? null : { quantity: stock }, attributeValues: [] });
const liveCatalog = (db: any, stock = 10, price = 99) => {
  const v = variation(price, stock);
  db.product.findMany = jest.fn(async () => [{ id: 'p1', name: 'Bike', slug: 'bike', thumbnail: '/t.jpg', isActive: true, isPublished: true, variations: [v] }]);
  db.productVariation.findMany = jest.fn(async () => [v]);
};

describe('recovery link: peek', () => {
  it('invalid / junk token -> same generic answer, no database write', async () => {
    const { service, db } = build();
    expect(await service.peek('junk')).toEqual({ valid: false, reason: 'invalid' });
    expect(await service.peek(generateRecoveryToken())).toEqual({ valid: false, reason: 'invalid' });
    expect(db.abandonedCartEmail.updateMany).not.toHaveBeenCalled();
  });
  it('valid link: records the first open once (first-party tracking)', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    expect(await service.peek(t)).toEqual({ valid: true });
    expect(db.emails[0].openedAt).toBeInstanceOf(Date);
    const first = db.emails[0].openedAt;
    await service.peek(t);
    expect(db.emails[0].openedAt).toBe(first);
  });
  it('expired link', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t, { tokenExpiresAt: new Date(Date.now() - 1000) }));
    expect(await service.peek(t)).toEqual({ valid: false, reason: 'expired' });
  });
});

describe('recovery link: redeem', () => {
  it('authenticated owner: gets revalidated lines with CURRENT price and stock-capped quantity, nothing old promised', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    liveCatalog(db, 2, 149); // snapshot qty 3, stock now 2, price changed
    const r: any = await service.redeem(t, 'cust1');
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ available: true, quantity: 2, adjusted: true, unitPrice: 149, availableStock: 2 });
    expect(JSON.stringify(r)).not.toContain('tokenHash');
    expect(db.emails[0].redeemedAt).toBeInstanceOf(Date);
  });
  it('out-of-stock and unpublished lines are reported unavailable, never silently restored', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    liveCatalog(db, 0);
    expect(((await service.redeem(t, 'cust1')) as any).items[0]).toMatchObject({ available: false, reason: 'out_of_stock', quantity: 0 });
    const t2 = generateRecoveryToken();
    db.emails.push(sentEmail(t2, { id: 'e2' }));
    db.product.findMany = jest.fn(async () => [{ id: 'p1', name: 'Bike', slug: 'b', thumbnail: null, isActive: true, isPublished: false }]);
    expect(((await service.redeem(t2, 'cust1')) as any).items[0]).toMatchObject({ available: false, reason: 'unavailable' });
  });
  it('REPLAY by the owner after the retry window: refused (410), nothing changes', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    liveCatalog(db);
    await service.redeem(t, 'cust1');
    const at = db.emails[0].redeemedAt;
    db.emails[0].redeemedAt = new Date(Date.now() - 20 * 60_000); // claimed 20 minutes ago
    await expect(service.redeem(t, 'cust1')).rejects.toBeInstanceOf(GoneException);
    expect(db.emails[0].redeemedAt.getTime() < at.getTime()).toBe(true); // still the old value
  });
  it('RETRY after a client-side failure: the same customer may call again within the window; redeemedAt is NOT moved and lines are returned again', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    liveCatalog(db);
    const first: any = await service.redeem(t, 'cust1');
    expect(first.retried).toBe(false);
    const at = db.emails[0].redeemedAt;
    const again: any = await service.redeem(t, 'cust1'); // the browser never restored the cart
    expect(again.retried).toBe(true);
    expect(again.items).toHaveLength(1);
    expect(db.emails[0].redeemedAt).toBe(at); // attribution still measures from the FIRST redemption
  });
  it('RETRY is refused once the recovery is no longer ABANDONED (the restored cart synced and closed it, or it was disabled)', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    liveCatalog(db);
    await service.redeem(t, 'cust1');
    db.emails[0].recovery.status = 'CLOSED';
    await expect(service.redeem(t, 'cust1')).rejects.toBeInstanceOf(GoneException);
  });
  it('another customer can never use the retry window (cross-customer after the first redemption)', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    liveCatalog(db);
    await service.redeem(t, 'cust1');
    await expect(service.redeem(t, 'intruder')).rejects.toBeInstanceOf(NotFoundException);
  });
  it('TWO concurrent redemptions: the claim is won once (one `retried:false`), redeemedAt is written once', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    liveCatalog(db);
    const [a, b]: any[] = await Promise.all([service.redeem(t, 'cust1'), service.redeem(t, 'cust1')]);
    expect([a.retried, b.retried].sort()).toEqual([false, true]);
    expect(db.emails[0].redeemedAt).toBeInstanceOf(Date);
  });
  it('REDEEM RACING WITH DISABLE/CLOSE: a recovery disabled after the first read but before the claim cannot be redeemed', async () => {
    for (const status of ['DISABLED', 'CLOSED', 'RECOVERED']) {
      const t = generateRecoveryToken();
      const { service, db } = build();
      db.emails.push(sentEmail(t));
      liveCatalog(db);
      // the status flips while redeem() waits for the row lock (i.e. the other transaction committed first)
      db.$queryRaw = jest.fn(async () => { db.emails[0].recovery.status = status; return []; });
      await expect(service.redeem(t, 'cust1')).rejects.toBeInstanceOf(GoneException);
      expect(db.emails[0].redeemedAt).toBeNull();
      expect(db.$queryRaw.mock.calls[0][0].strings.join('?')).toMatch(/FOR UPDATE/);
    }
  });
  it('REDEEM RACING WITH an e-mail that stops being SENT, or an expiry, in between: refused, not consumed', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    db.$queryRaw = jest.fn(async () => { db.emails[0].status = 'FAILED'; return []; });
    await expect(service.redeem(t, 'cust1')).rejects.toBeInstanceOf(NotFoundException);
    expect(db.emails[0].redeemedAt).toBeNull();
    const t2 = generateRecoveryToken();
    const b = build();
    b.db.emails.push(sentEmail(t2));
    b.db.$queryRaw = jest.fn(async () => { b.db.emails[0].tokenExpiresAt = new Date(Date.now() - 1); return []; });
    await expect(b.service.redeem(t2, 'cust1')).rejects.toBeInstanceOf(GoneException);
    expect(b.db.emails[0].redeemedAt).toBeNull();
  });
  it('CROSS-CUSTOMER: another signed-in customer gets the same 404 as an unknown link and the token is NOT consumed', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t));
    await expect(service.redeem(t, 'someone-else')).rejects.toBeInstanceOf(NotFoundException);
    expect(db.emails[0].redeemedAt).toBeNull();
  });
  it('expired, unknown, junk and not-yet-sent tokens are refused', async () => {
    const { service, db } = build();
    const t = generateRecoveryToken();
    db.emails.push(sentEmail(t, { tokenExpiresAt: new Date(Date.now() - 1) }));
    await expect(service.redeem(t, 'cust1')).rejects.toBeInstanceOf(GoneException);
    await expect(service.redeem(generateRecoveryToken(), 'cust1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.redeem('junk', 'cust1')).rejects.toBeInstanceOf(NotFoundException);
    const t3 = generateRecoveryToken();
    db.emails.push(sentEmail(t3, { id: 'e3', status: 'PENDING' }));
    await expect(service.redeem(t3, 'cust1')).rejects.toBeInstanceOf(NotFoundException); // looks exactly like an unknown link
  });
  it('a disabled recovery cannot be redeemed', async () => {
    const t = generateRecoveryToken();
    const { service, db } = build();
    db.emails.push(sentEmail(t, { recovery: { ...sentEmail(t).recovery, status: 'DISABLED' } }));
    await expect(service.redeem(t, 'cust1')).rejects.toBeInstanceOf(GoneException);
    expect(db.emails[0].redeemedAt).toBeNull();
  });
});

describe('recovery link: lines without a variation id (resolved like checkout)', () => {
  const snapNull = [{ productId: 'p1', productVariationId: null, quantity: 1, name: 'Simple' }];
  const productWith = (vs: any[], extra: any = {}) => [{ id: 'p1', name: 'Simple', slug: 's', thumbnail: null, isActive: true, isPublished: true, variations: vs, ...extra }];
  it('a product with exactly one variation resolves to it: current price and stock, restorable with the variation id', async () => {
    const { service, db } = build();
    db.product.findMany = jest.fn(async () => productWith([variation(7, 4, 'only')]));
    const r: any = await service.revalidate(snapNull);
    expect(r[0]).toMatchObject({ available: true, productVariationId: 'only', unitPrice: 7, availableStock: 4, quantity: 1 });
  });
  it('several variations and no choice: unavailable, never a guessed price', async () => {
    const { service, db } = build();
    db.product.findMany = jest.fn(async () => productWith([variation(7, 4, 'a'), variation(9, 4, 'b')]));
    const r: any = await service.revalidate(snapNull);
    expect(r[0]).toMatchObject({ available: false, reason: 'unavailable', quantity: 0 });
    expect(r[0].unitPrice).toBeUndefined();
  });
  it('no variation, or a sole variation without stock, is unavailable', async () => {
    const { service, db } = build();
    db.product.findMany = jest.fn(async () => productWith([]));
    expect(((await service.revalidate(snapNull)) as any)[0]).toMatchObject({ available: false });
    db.product.findMany = jest.fn(async () => productWith([variation(7, 0, 'only')]));
    expect(((await service.revalidate(snapNull)) as any)[0]).toMatchObject({ available: false, reason: 'out_of_stock' });
    db.product.findMany = jest.fn(async () => productWith([variation(7, null, 'only')]));
    expect(((await service.revalidate(snapNull)) as any)[0]).toMatchObject({ available: false, reason: 'out_of_stock' });
  });
  it('an explicit variation that belongs to ANOTHER product is unavailable', async () => {
    const { service, db } = build();
    db.product.findMany = jest.fn(async () => productWith([variation(7, 4, 'x')]));
    db.productVariation.findMany = jest.fn(async () => [{ ...variation(7, 4, 'v1'), productId: 'other' }]);
    const r: any = await service.revalidate([{ productId: 'p1', productVariationId: 'v1', quantity: 1, name: 'x' }]);
    expect(r[0]).toMatchObject({ available: false });
  });
});

describe('cart sync (identity: only signed-in customers; guests are never recorded)', () => {
  it('a non-customer token is ignored', async () => {
    const { service, db } = build();
    expect(await service.syncCart({ id: 'a', role: 'ADMIN' }, [{ productId: 'p1', quantity: 1 }])).toEqual({ synced: false, changed: false, lines: 0 });
    expect(db.cart.findUnique).not.toHaveBeenCalled();
  });
  const oneVariation = (db: any) => { db.product.findMany = jest.fn(async () => [{ id: 'p1', variations: [{ id: 'v1' }] }]); };
  it('an unchanged cart does NOT touch the cart (cannot reset the inactivity clock)', async () => {
    const { service, db } = build();
    oneVariation(db);
    db.cart.findUnique = jest.fn(async () => ({ id: 'c1', items: [{ productId: 'p1', productVariationId: 'v1', quantity: 2 }] })) as any;
    const r = await service.syncCart({ id: 'u1', role: 'CUSTOMER' }, [{ productId: 'p1', quantity: 2 }]); // null id resolves to v1
    expect(r).toEqual({ synced: true, changed: false, lines: 1 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('invalid products are dropped; an empty result for a customer without a cart creates nothing', async () => {
    const { service, db } = build();
    const r = await service.syncCart({ id: 'u1', role: 'CUSTOMER' }, [{ productId: 'ghost', quantity: 1 }]);
    expect(r).toEqual({ synced: true, changed: false, lines: 0 });
    expect(db.$transaction).not.toHaveBeenCalled();
  });
  it('a changed cart is written in ONE transaction with a fresh updatedAt; a null variation and its explicit twin merge into one line', async () => {
    const { service, db } = build();
    oneVariation(db);
    db.productVariation.findMany = jest.fn(async () => [{ id: 'v1', productId: 'p1' }]);
    const tx: any = { cart: { create: jest.fn(async () => ({ id: 'c9' })), update: jest.fn() }, cartItem: { deleteMany: jest.fn(), createMany: jest.fn() } };
    db.$transaction = jest.fn(async (fn: any) => fn(tx));
    const r = await service.syncCart({ id: 'u1', role: 'CUSTOMER' }, [{ productId: 'p1', quantity: 2 }, { productId: 'p1', productVariationId: 'v1', quantity: 3 }]);
    expect(r).toEqual({ synced: true, changed: true, lines: 1 });
    expect(tx.cartItem.createMany.mock.calls[0][0].data).toEqual([{ cartId: 'c9', productId: 'p1', productVariationId: 'v1', quantity: 5 }]);
    expect(tx.cart.create.mock.calls[0][0].data.customerId).toBe('u1');
    expect(tx.cart.update.mock.calls[0][0].data.updatedAt).toBeInstanceOf(Date);
  });
  it('a null-variation line of a product with SEVERAL variations is not stored (it could never be priced)', async () => {
    const { service, db } = build();
    db.product.findMany = jest.fn(async () => [{ id: 'p1', variations: [{ id: 'a' }, { id: 'b' }] }]);
    const r = await service.syncCart({ id: 'u1', role: 'CUSTOMER' }, [{ productId: 'p1', quantity: 1 }]);
    expect(r).toEqual({ synced: true, changed: false, lines: 0 });
  });
  it('an explicit variation of another product is not stored', async () => {
    const { service, db } = build();
    oneVariation(db);
    db.productVariation.findMany = jest.fn(async () => [{ id: 'vX', productId: 'other' }]);
    const r = await service.syncCart({ id: 'u1', role: 'CUSTOMER' }, [{ productId: 'p1', productVariationId: 'vX', quantity: 1 }]);
    expect(r.lines).toBe(0);
  });
});

describe('admin queries: filters and pagination are server-side', () => {
  it('list: clamps limit, paginates with skip/take and applies every filter', async () => {
    const { service, db } = build();
    db.abandonedCartRecovery.count = jest.fn(async () => 250);
    db.abandonedCartRecovery.findMany = jest.fn(async () => []);
    const r: any = await service.list({ page: 3, limit: 9999, status: 'ABANDONED', emailSent: 'yes', recovered: 'no', customer: 'jo', dateFrom: '2026-01-01', dateTo: '2026-01-31' });
    const args = db.abandonedCartRecovery.findMany.mock.calls[0][0];
    expect(args.take).toBe(100);
    expect(args.skip).toBe(200);
    expect(args.orderBy).toEqual({ abandonedAt: 'desc' });
    const flat = JSON.stringify(args.where);
    expect(flat).toContain('"status":"ABANDONED"');
    expect(flat).toContain('"emailsSent":{"gt":0}');
    expect(flat).toContain('"status":{"not":"RECOVERED"}');
    expect(flat).toContain('"contains":"jo"');
    expect(flat).toContain('abandonedAt');
    expect(r.meta).toEqual({ total: 250, page: 3, limit: 100, totalPages: 3 });
  });
  it('rejects a bad status or date', async () => {
    const { service } = build();
    await expect(service.list({ status: 'HACK' })).rejects.toThrow();
    await expect(service.list({ dateFrom: 'nope' })).rejects.toThrow();
  });
  it('list/detail never select token hashes', async () => {
    const { service, db } = build();
    db.abandonedCartRecovery.count = jest.fn(async () => 0);
    db.abandonedCartRecovery.findMany = jest.fn(async () => []);
    await service.list({});
    expect(JSON.stringify(db.abandonedCartRecovery.findMany.mock.calls[0][0].select)).not.toContain('tokenHash');
    db.abandonedCartRecovery.findUnique = jest.fn(async () => ({ id: 'r' }));
    await service.detail('r');
    expect(JSON.stringify(db.abandonedCartRecovery.findUnique.mock.calls[0][0].select)).not.toContain('tokenHash');
  });
});

describe('admin actions', () => {
  const rec = (over: any = {}) => ({ id: 'r1', status: 'ABANDONED', emailsSent: 0, emails: [], ...over });
  it('manual send queues the next slot and audits it', async () => {
    const { service, db, audit } = build();
    db.abandonedCartRecovery.findUnique = jest.fn(async () => rec({ emails: [{ sequence: 1, status: 'SENT' }], emailsSent: 1 }));
    expect(await service.queueManualSend('r1', 'admin1')).toEqual({ queued: true, sequence: 2 });
    expect(db.abandonedCartEmail.createMany.mock.calls[0][0].data[0]).toMatchObject({ recoveryId: 'r1', sequence: 2, trigger: 'manual', status: 'PENDING' });
    expect(audit.record).toHaveBeenCalled();
  });
  it('manual send: duplicate click (slot already taken) and ineligible carts are refused', async () => {
    const { service, db } = build();
    db.abandonedCartRecovery.findUnique = jest.fn(async () => rec());
    db.abandonedCartEmail.createMany = jest.fn(async () => ({ count: 0 }));
    await expect(service.queueManualSend('r1', 'a')).rejects.toBeInstanceOf(ConflictException);
    for (const bad of [rec({ emails: [{ sequence: 1, status: 'PENDING' }] }), rec({ emailsSent: 2 }), rec({ status: 'RECOVERED' }), rec({ status: 'DISABLED' })]) {
      db.abandonedCartRecovery.findUnique = jest.fn(async () => bad);
      await expect(service.queueManualSend('r1', 'a')).rejects.toBeInstanceOf(ConflictException);
    }
    db.abandonedCartRecovery.findUnique = jest.fn(async () => null);
    await expect(service.queueManualSend('nope', 'a')).rejects.toBeInstanceOf(NotFoundException);
  });
  it('retry only works on a FAILED, NOT-unknown e-mail of an active cart, and only once', async () => {
    const { service, db } = build();
    const rec1: any = { status: 'ABANDONED' };
    const email: any = { id: 'e1', recoveryId: 'r1', status: 'FAILED', outcomeUnknown: false, recovery: rec1 };
    db.abandonedCartEmail = table([email]) as any;
    expect(await service.retryEmail('e1', 'a')).toEqual({ retried: true });
    expect(email).toMatchObject({ status: 'PENDING', sendStartedAt: null, leaseExpiresAt: null });
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    email.status = 'FAILED';
    rec1.status = 'CLOSED';
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
  });
  it('UNKNOWN outcome: retry is refused by the service AND by the database condition (no unsafe retry path)', async () => {
    const { service, db } = build();
    const email: any = { id: 'e1', recoveryId: 'r1', status: 'FAILED', outcomeUnknown: true, recovery: { status: 'ABANDONED' } };
    db.abandonedCartEmail = table([email]) as any;
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(email.status).toBe('FAILED');
    // even if the read were stale (flag flipped after it), the conditional UPDATE cannot re-queue it
    const stale: any = { id: 'e2', recoveryId: 'r1', status: 'FAILED', outcomeUnknown: true, recovery: { status: 'ABANDONED' } };
    const t = table([stale]);
    db.abandonedCartEmail = { ...t, findUnique: jest.fn(async () => ({ ...stale, outcomeUnknown: false })) } as any;
    await expect(service.retryEmail('e2', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(stale.status).toBe('FAILED');
  });
  it('retry is refused while ANOTHER e-mail of the same cart is queued or sending (no two messages at once)', async () => {
    const { service, db } = build();
    const failed: any = { id: 'e1', recoveryId: 'r1', status: 'FAILED', outcomeUnknown: false, recovery: { status: 'ABANDONED', emails: [{ status: 'PENDING', outcomeUnknown: false }] } };
    db.abandonedCartEmail = table([failed]) as any;
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(failed.status).toBe('FAILED');
  });
  it('retry is refused when ANOTHER e-mail of the cart has an unknown outcome (it may already be delivered)', async () => {
    const { service, db } = build();
    const failed: any = { id: 'e1', recoveryId: 'r1', status: 'FAILED', outcomeUnknown: false, recovery: { status: 'ABANDONED', emails: [{ status: 'FAILED', outcomeUnknown: true }] } };
    db.abandonedCartEmail = table([failed]) as any;
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(failed.status).toBe('FAILED');
  });
  it('the database condition alone also blocks a retry when another e-mail became in-flight after the read (race)', async () => {
    const { service, db } = build();
    const stale: any = { id: 'e1', recoveryId: 'r1', status: 'FAILED', outcomeUnknown: false, recovery: { status: 'ABANDONED', emails: [{ id: 'e2', status: 'SENDING' }] } };
    const t = table([stale]);
    // the read still shows no other e-mail in flight (stale), the conditional UPDATE sees the real state
    db.abandonedCartEmail = { ...t, findUnique: jest.fn(async () => ({ ...stale, recovery: { status: 'ABANDONED', emails: [] } })) } as any;
    await expect(service.retryEmail('e1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(stale.status).toBe('FAILED');
  });
  it('manual send is refused while the previous e-mail has an unknown outcome (it could be a duplicate)', async () => {
    const { service, db } = build();
    db.abandonedCartRecovery.findUnique = jest.fn(async () => rec({ emails: [{ sequence: 1, status: 'FAILED', outcomeUnknown: true }] }));
    await expect(service.queueManualSend('r1', 'a')).rejects.toBeInstanceOf(ConflictException);
    expect(db.abandonedCartEmail.createMany).not.toHaveBeenCalled();
  });
  it('disable stops recovery and cancels queued e-mails; it can never produce RECOVERED', async () => {
    const { service, db } = build();
    db.abandonedCartEmail.updateMany = jest.fn(async () => ({ count: 1 }));
    await service.disable('r1', 'a');
    expect(db.abandonedCartRecovery.updateMany.mock.calls[0][0].data.status).toBe('DISABLED');
    expect(db.abandonedCartEmail.updateMany.mock.calls[0][0].data.status).toBe('CANCELLED');
  });
  it('there is no manual "mark recovered" method at all', () => {
    const { service } = build();
    expect(Object.getOwnPropertyNames(Object.getPrototypeOf(service)).filter((n) => /markRecovered|setRecovered/i.test(n))).toEqual([]);
  });
});

describe('scheduler maintenance (idempotency)', () => {
  it('disabled feature does nothing', async () => {
    const { service, db } = build();
    (service as any).settings.get = jest.fn(async () => DEFAULT_SETTINGS);
    expect(await service.maintain(db)).toMatchObject({ enabled: false });
  });
  it('detect: a candidate with valid lines becomes ONE recovery (createMany skipDuplicates), empty/unavailable carts none', async () => {
    const { service } = build();
    const upd = new Date('2026-01-01T08:00:00Z');
    const created: any[] = [];
    const db: any = {
      $queryRaw: jest.fn(async () => [{ id: 'c1', customerId: 'u1', updatedAt: upd }, { id: 'c2', customerId: 'u2', updatedAt: upd }]),
      cartItem: {
        findMany: jest.fn(async () => [
          { cartId: 'c1', productId: 'p1', productVariationId: 'v1', quantity: 2, product: { name: 'Bike', isActive: true, isPublished: true, variations: [] }, productVariation: { id: 'v1', productId: 'p1', price: 100, salePrice: 80, inventory: { quantity: 4 } } },
          { cartId: 'c2', productId: 'p2', productVariationId: 'v2', quantity: 1, product: { name: 'Old', isActive: false, isPublished: true, variations: [] }, productVariation: { id: 'v2', productId: 'p2', price: 5, salePrice: null, inventory: { quantity: 4 } } },
        ]),
      },
      abandonedCartRecovery: { createMany: jest.fn(async ({ data }: any) => { created.push(...data); return { count: data.length }; }) },
    };
    const n = await service.detect(db, SETTINGS, new Date('2026-01-01T10:00:00Z'));
    expect(n).toBe(1);
    expect(created[0]).toMatchObject({ cartId: 'c1', customerId: 'u1', itemCount: 2, cartValue: 160, status: 'ABANDONED' });
    expect(created[0].abandonedAt.getTime()).toBe(upd.getTime() + 60 * 60_000);
    expect(created[0].nextEmailAt.getTime()).toBe(upd.getTime() + 120 * 60_000); // 60 inactivity + 60 first delay
    expect(db.abandonedCartRecovery.createMany.mock.calls[0][0].skipDuplicates).toBe(true);
    expect(db.cartItem.findMany).toHaveBeenCalledTimes(1); // one query for all carts (no N+1)
  });
  it('scheduleDue: reserves one slot, never a second while one is in flight, stops at the cap', async () => {
    const { service } = build();
    const db: any = {
      abandonedCartRecovery: {
        findMany: jest.fn(async () => [
          { id: 'a', emails: [] },
          { id: 'b', emails: [{ sequence: 1, status: 'PENDING' }] },
          { id: 'c', emails: [{ sequence: 1, status: 'SENT' }, { sequence: 2, status: 'SENT' }] },
          { id: 'd', emails: [{ sequence: 1, status: 'SENT' }] },
        ]),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      abandonedCartEmail: { createMany: jest.fn(async () => ({ count: 1 })) },
    };
    expect(await service.scheduleDue(db, SETTINGS, new Date())).toBe(2);
    const rows = db.abandonedCartEmail.createMany.mock.calls.map((c: any) => c[0].data[0]);
    expect(rows.map((r: any) => [r.recoveryId, r.sequence])).toEqual([['a', 1], ['d', 2]]);
    // a second scheduler racing on the same slot: UNIQUE(recoveryId, sequence) -> count 0 -> nothing counted
    db.abandonedCartEmail.createMany = jest.fn(async () => ({ count: 0 }));
    expect(await service.scheduleDue(db, SETTINGS, new Date())).toBe(0);
  });
  it('attribute: links the matching order to the right recovery and ignores unrelated orders', async () => {
    const { service } = build();
    const redeemed = new Date('2026-01-02T00:00:00Z');
    const db: any = {
      abandonedCartRecovery: {
        findMany: jest.fn(async () => [
          { id: 'r1', customerId: 'u1', itemsSnapshot: [{ productId: 'p1' }], emails: [{ redeemedAt: redeemed }] },
          { id: 'r2', customerId: 'u2', itemsSnapshot: [{ productId: 'p1' }], emails: [{ redeemedAt: redeemed }] },
        ]),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      order: {
        findMany: jest.fn(async () => [
          { id: 'oMatch', customerId: 'u1', createdAt: new Date('2026-01-02T05:00:00Z'), total: 250, status: 'PENDING', items: [{ productId: 'p1' }] },
          { id: 'oUnrelated', customerId: 'u2', createdAt: new Date('2026-01-02T05:00:00Z'), total: 90, status: 'PENDING', items: [{ productId: 'zzz' }] },
        ]),
      },
      abandonedCartEmail: { updateMany: jest.fn() },
    };
    expect(await service.attribute(db, SETTINGS, new Date('2026-01-03T00:00:00Z'))).toBe(1);
    expect(db.order.findMany).toHaveBeenCalledTimes(1);
    const call = db.abandonedCartRecovery.updateMany.mock.calls[0][0];
    expect(call.where).toEqual({ id: 'r1', recoveredOrderId: null });
    expect(call.data).toMatchObject({ status: 'RECOVERED', recoveredOrderId: 'oMatch', recoveredValue: 250 });
  });
  it('attribute: an order already attributed elsewhere (UNIQUE violation) is not double counted', async () => {
    const { service } = build();
    const db: any = {
      abandonedCartRecovery: {
        findMany: jest.fn(async () => [{ id: 'r1', customerId: 'u1', itemsSnapshot: [{ productId: 'p1' }], emails: [{ redeemedAt: new Date('2026-01-02T00:00:00Z') }] }]),
        updateMany: jest.fn(async () => { throw Object.assign(new Error('unique'), { code: 'P2002' }); }),
      },
      order: { findMany: jest.fn(async () => [{ id: 'o1', customerId: 'u1', createdAt: new Date('2026-01-02T05:00:00Z'), total: 10, status: 'PENDING', items: [{ productId: 'p1' }] }]) },
      abandonedCartEmail: { updateMany: jest.fn() },
    };
    expect(await service.attribute(db, SETTINGS, new Date('2026-01-03T00:00:00Z'))).toBe(0);
  });
});

describe('stats', () => {
  it('conversion = recovered / carts actually e-mailed; value comes from real linked orders', async () => {
    const { service, db } = build();
    const counts = [10, 2, 8]; // total, recovered, emailedCarts
    let i = 0;
    db.abandonedCartRecovery.count = jest.fn(async () => counts[i++]);
    // NET revenue is read LIVE from the linked orders (not summed from the frozen recoveredValue snapshot)
    (db as any).order = { aggregate: jest.fn(async () => ({ _sum: { total: 300.5 } })) };
    (db.abandonedCartEmail as any).count = jest.fn(async () => 5);
    (db as any).$queryRaw = jest.fn(async () => [{ n: BigInt(4) }]);
    const s: any = await service.stats({});
    expect(s).toMatchObject({ totalAbandoned: 10, recovered: 2, emailedCarts: 8, conversionRate: 25, recoveredValue: 300.5, recoverable: 4 });
    expect((db.abandonedCartRecovery as any).aggregate).toBeUndefined();
  });
});

describe('conversion is judged against the abandoned cart (SQL shape; semantics verified separately on PostgreSQL)', () => {
  const sqlOf = (call: any) => (call[0].strings as string[]).join('?');
  it('detect: ANY later order (a later-cancelled one too) containing a product of THIS cart makes a cart "not abandoned"', async () => {
    const { service } = build();
    const db: any = { $queryRaw: jest.fn(async () => []), cartItem: { findMany: jest.fn() }, abandonedCartRecovery: { createMany: jest.fn() } };
    await service.detect(db, SETTINGS, new Date());
    const sql = sqlOf(db.$queryRaw.mock.calls[0]);
    expect(sql).toMatch(/JOIN "order_items" oi/);
    expect(sql).toMatch(/ci\."productId" = oi\."productId"/);
    // checkout completion is separate from revenue: a cancelled order still means the customer finished checkout
    expect(sql).not.toMatch(/o\."status" <> 'CANCELLED'/);
  });
  it('closeStale: order_placed needs a later order (any status) with a product from the recovery snapshot', async () => {
    const { service } = build();
    const db: any = { $executeRaw: jest.fn(async () => 0) };
    await service.closeStale(db, new Date());
    const sqls = db.$executeRaw.mock.calls.map(sqlOf);
    const closing = sqls.find((q: string) => /'order_placed'/.test(q));
    expect(closing).not.toMatch(/o\."status" <> 'CANCELLED'/);
    expect(closing).toMatch(/jsonb_array_elements\(r\."itemsSnapshot"\)/);
    expect(closing).toMatch(/oi\."productId" IN/);
  });
  it('attribute: a recovery closed by order_placed is still eligible; a cancelled order is never attributed', async () => {
    const { service } = build();
    const redeemed = new Date('2026-01-02T00:00:00Z');
    const db: any = {
      abandonedCartRecovery: {
        findMany: jest.fn(async () => [{ id: 'r1', customerId: 'u1', itemsSnapshot: [{ productId: 'p1' }], emails: [{ redeemedAt: redeemed }] }]),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      order: { findMany: jest.fn(async () => [{ id: 'oCancelled', customerId: 'u1', createdAt: new Date('2026-01-02T05:00:00Z'), total: 50, status: 'CANCELLED', items: [{ productId: 'p1' }] }]) },
      abandonedCartEmail: { updateMany: jest.fn() },
    };
    expect(await service.attribute(db, SETTINGS, new Date('2026-01-03T00:00:00Z'))).toBe(0);
    expect(db.abandonedCartRecovery.updateMany).not.toHaveBeenCalled();
    expect(JSON.stringify(db.abandonedCartRecovery.findMany.mock.calls[0][0].where)).toContain('order_placed');
  });
  it('attribute: an unrelated order (no product from the abandoned cart) is never attributed', async () => {
    const { service } = build();
    const db: any = {
      abandonedCartRecovery: {
        findMany: jest.fn(async () => [{ id: 'r1', customerId: 'u1', itemsSnapshot: [{ productId: 'p1' }], emails: [{ redeemedAt: new Date('2026-01-02T00:00:00Z') }] }]),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      order: { findMany: jest.fn(async () => [{ id: 'oOther', customerId: 'u1', createdAt: new Date('2026-01-02T05:00:00Z'), total: 50, status: 'PENDING', items: [{ productId: 'unrelated' }] }]) },
      abandonedCartEmail: { updateMany: jest.fn() },
    };
    expect(await service.attribute(db, SETTINGS, new Date('2026-01-03T00:00:00Z'))).toBe(0);
  });
  it('detect: a null-variation line of a one-variation product is valued at that variation\'s price and stored under its id; an ambiguous one is excluded', async () => {
    const { service } = build();
    const upd = new Date('2026-01-01T08:00:00Z');
    const created: any[] = [];
    const prod = (variations: any[]) => ({ name: 'Simple', isActive: true, isPublished: true, variations });
    const db: any = {
      $queryRaw: jest.fn(async () => [{ id: 'c1', customerId: 'u1', updatedAt: upd }, { id: 'c2', customerId: 'u2', updatedAt: upd }]),
      cartItem: {
        findMany: jest.fn(async () => [
          { cartId: 'c1', productId: 'p1', productVariationId: null, quantity: 3, product: prod([{ id: 'only', productId: 'p1', price: 10, salePrice: 8, inventory: { quantity: 9 } }]), productVariation: null },
          { cartId: 'c2', productId: 'p2', productVariationId: null, quantity: 1, product: prod([{ id: 'a', productId: 'p2', price: 1, salePrice: null, inventory: { quantity: 9 } }, { id: 'b', productId: 'p2', price: 2, salePrice: null, inventory: { quantity: 9 } }]), productVariation: null },
        ]),
      },
      abandonedCartRecovery: { createMany: jest.fn(async ({ data }: any) => { created.push(...data); return { count: data.length }; }) },
    };
    expect(await service.detect(db, SETTINGS, new Date('2026-01-01T10:00:00Z'))).toBe(1);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ cartId: 'c1', cartValue: 24 });
    expect(created[0].itemsSnapshot).toEqual([{ productId: 'p1', productVariationId: 'only', quantity: 3, name: 'Simple' }]);
  });
});
