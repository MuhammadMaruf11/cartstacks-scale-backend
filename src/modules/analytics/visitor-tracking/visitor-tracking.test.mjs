// Run with: npm run test:visitor-tracking
// (node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/analytics/visitor-tracking/visitor-tracking.test.mjs)
// PHASE 04. Two kinds of test live here, labelled in each describe():
//   REAL    - runs the real policy + ingest algorithm (visitor-tracking.policy.ts / .core.ts) against an in-memory TrackingStore.
//   SOURCE  - source-contract checks (reads files) for wiring that needs Nest / PostgreSQL to run for real; they prove the code
//             is wired as designed, NOT that a live database behaves. No database and no Nest runtime is used anywhere.
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  classifyChannel, classifyDevice, clampClientTime, clampDuration, isSessionExpired, normalizePage, normalizeTrackingSettings,
  parseCountryHeader, parseReferrer, parseUtm, sanitizeEvent, parseBatchItems, EVENT_TYPES, EVENT_SCHEMAS, FORBIDDEN_KEY_RE,
  MAX_BATCH_ITEMS, MAX_PAGE_DURATION_MS, isAutomatedUserAgent,
} from './visitor-tracking.policy.ts';
import { ingestBatch } from './visitor-tracking.core.ts';

// ---------------------------------------------------------------- in-memory TrackingStore
function memoryStore() {
  const s = { visitors: new Map(), sessions: new Map(), views: [], events: [], legacy: [], seq: 0 };
  const id = () => `id${++s.seq}`;
  return {
    s,
    async upsertVisitor(key) {
      let v = [...s.visitors.values()].find((x) => x.visitorKey === key);
      if (!v) { v = { id: id(), visitorKey: key, sessionCount: 0 }; s.visitors.set(v.id, v); }
      return { id: v.id, sessionCount: v.sessionCount };
    },
    async findSession(key) { return [...s.sessions.values()].find((x) => x.sessionKey === key) ?? null; },
    async createSession(d) {
      const rec = { ...d, id: id(), lastActivityAt: d.startedAt, endedAt: null, pageViewCount: 0, eventCount: 0, exitPath: null, durationSeconds: 0 };
      s.sessions.set(rec.id, rec);
      s.visitors.get(d.visitorId).sessionCount += 1;
      return rec;
    },
    async existingViewIds(sid, ids) { return new Set(s.views.filter((v) => v.sessionId === sid && ids.includes(v.clientViewId)).map((v) => v.clientViewId)); },
    async insertPageViews(rows) { for (const r of rows) if (!s.views.some((v) => v.sessionId === r.sessionId && v.clientViewId === r.clientViewId)) s.views.push({ ...r, durationMs: 0 }); },
    async getViews(sid, ids) { return s.views.filter((v) => v.sessionId === sid && ids.includes(v.clientViewId)); },
    async setViewDurations(sid, ups) { for (const u of ups) { const v = s.views.find((x) => x.sessionId === sid && x.clientViewId === u.clientViewId); if (v && u.durationMs > v.durationMs) v.durationMs = u.durationMs; } },
    async insertEvents(rows) { let n = 0; for (const r of rows) if (!s.events.some((e) => e.sessionId === r.sessionId && e.clientEventId === r.clientEventId)) { s.events.push(r); n++; } return n; },
    async updateSession(sid, p) { Object.assign(s.sessions.get(sid), p); },
    async insertLegacyPageViews(rows) { s.legacy.push(...rows); },
  };
}

const T0 = new Date('2027-01-26T10:00:00.000Z');
const at = (min, sec = 0) => new Date(T0.getTime() + min * 60_000 + sec * 1000);
const SETTINGS = { enabled: true, sessionTimeoutMinutes: 30 };
const CHROME_WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const VISITOR = 'visitor-aaaaaaaa';
let n = 0;
let keyN = 0;
const deps = (now) => ({ now, newSessionKey: () => `rotatedsession${++keyN}` });
const pv = (path, o = {}) => ({ k: 'pv', id: `view-${++n}-aaaaaaa`, path, title: 'T', at: o.at, ref: o.ref, utm: o.utm });
const ev = (type, props, o = {}) => ({ k: 'ev', id: `evt-${++n}-aaaaaaa`, type, props, path: o.path ?? '/p', at: o.at });
const send = (store, items, o = {}) =>
  ingestBatch(store, { visitorKey: o.visitor ?? VISITOR, sessionKey: o.session ?? 'session-aaaaaaa', consent: 'consent' in o ? o.consent : 'granted', items, userAgent: o.ua ?? CHROME_WIN, userId: o.userId, ownHosts: ['shop.example.com'], screenWidth: 1440, screenHeight: 900 }, o.settings ?? SETTINGS, deps(o.now ?? T0));

describe('REAL: visitor and session creation / reuse', () => {
  test('first hit creates visitor + session; second hit reuses the session', async () => {
    const st = memoryStore();
    const a = await send(st, [pv('/')], { now: at(0) });
    assert.equal(a.accepted, true);
    assert.equal(st.s.visitors.size, 1);
    assert.equal(st.s.sessions.size, 1);
    const b = await send(st, [pv('/shop')], { now: at(2) });
    assert.equal(b.sessionKey, 'session-aaaaaaa', 'same key keeps being used inside the timeout');
    assert.equal(st.s.sessions.size, 1);
    const sess = [...st.s.sessions.values()][0];
    assert.equal(sess.pageViewCount, 2);
    assert.equal(sess.landingPath, '/');
    assert.equal(sess.exitPath, '/shop');
    assert.deepEqual(st.s.views.map((v) => v.sequence), [1, 2], 'navigation sequence');
    assert.equal(st.s.views[1].referrerPath, '/', 'previous page recorded');
  });

  test('new vs returning visitor', async () => {
    const st = memoryStore();
    await send(st, [pv('/')], { now: at(0) });
    await send(st, [pv('/')], { now: at(120), session: 'session-bbbbbbb' }); // same visitor, a later session
    await send(st, [pv('/')], { now: at(130), session: 'session-ccccccc', visitor: 'visitor-bbbbbbbb' }); // different visitor
    const bySession = Object.fromEntries([...st.s.sessions.values()].map((x) => [x.sessionKey, x.isNewVisitor]));
    assert.equal(bySession['session-aaaaaaa'], true);
    assert.equal(bySession['session-bbbbbbb'], false, 'returning');
    assert.equal(bySession['session-ccccccc'], true);
    assert.equal(st.s.visitors.size, 2);
  });

  test('inactivity timeout starts a NEW session and tells the client its new key', async () => {
    const st = memoryStore();
    await send(st, [pv('/')], { now: at(0) });
    const within = await send(st, [pv('/a')], { now: at(29) });
    assert.equal(within.sessionKey, 'session-aaaaaaa');
    const after = await send(st, [pv('/b')], { now: at(29 + 31) });
    assert.notEqual(after.sessionKey, 'session-aaaaaaa');
    assert.equal(st.s.sessions.size, 2);
    assert.equal(st.s.visitors.get([...st.s.visitors.keys()][0]).sessionCount, 2);
    const old = st.s.sessions.get([...st.s.sessions.keys()][0]);
    assert.equal(old.endedAt.toISOString(), at(59).toISOString(), 'server infers the end after 30 minutes without activity');
  });

  test('late duration-only batches close the expired session and are acknowledged instead of retrying forever', async () => {
    const st = memoryStore();
    const view = pv('/');
    await send(st, [view], { now: at(0) });
    await send(st, [{ k: 'pd', id: view.id, ms: 60_000 }], { now: at(1) });
    const late = await send(st, [{ k: 'pd', id: view.id, ms: 90_000 }], { now: at(32) });
    const old = [...st.s.sessions.values()][0];
    assert.equal(st.s.sessions.size, 1, 'a stale duration does not create a new session');
    assert.equal(old.endedAt.toISOString(), at(31, 30).toISOString());
    assert.deepEqual(late.acknowledged.map((x) => x.id), [view.id]);
  });

  test('timeout is configurable and isSessionExpired is exact', () => {
    assert.equal(isSessionExpired(at(0), at(30), 30), false);
    assert.equal(isSessionExpired(at(0), at(30, 1), 30), true);
    assert.equal(isSessionExpired(at(0), at(6), 5), true);
    assert.deepEqual(normalizeTrackingSettings({ enabled: false, sessionTimeoutMinutes: 1 }), { enabled: false, sessionTimeoutMinutes: 5 });
    assert.deepEqual(normalizeTrackingSettings({ sessionTimeoutMinutes: 99999 }), { enabled: true, sessionTimeoutMinutes: 240 });
    assert.deepEqual(normalizeTrackingSettings('junk'), { enabled: true, sessionTimeoutMinutes: 30 });
  });

  test('a short configured timeout is honoured by ingest', async () => {
    const st = memoryStore();
    const settings = { enabled: true, sessionTimeoutMinutes: 5 };
    await send(st, [pv('/')], { now: at(0), settings });
    const r = await send(st, [pv('/x')], { now: at(6), settings });
    assert.notEqual(r.sessionKey, 'session-aaaaaaa');
  });

  test('authenticated customer: only the internal id is attached, guests stay anonymous', async () => {
    const st = memoryStore();
    await send(st, [pv('/')], { now: at(0) });
    assert.equal([...st.s.sessions.values()][0].userId, null);
    await send(st, [pv('/account')], { now: at(1), userId: 'cust-123' });
    assert.equal([...st.s.sessions.values()][0].userId, 'cust-123', 'attached once the visitor logs in');
    await send(st, [pv('/x')], { now: at(2), userId: 'someone-else' });
    assert.equal([...st.s.sessions.values()][0].userId, 'cust-123', 'never silently re-pointed');
    const stored = JSON.stringify([...st.s.sessions.values()]);
    assert.ok(!/@|password|phone/i.test(stored));
  });

  test('a session key cannot be reused with another visitor identity', async () => {
    const st = memoryStore();
    await send(st, [pv('/')], { visitor: 'visitor-aaaaaaaa', session: 'session-aaaaaaaa', now: at(0) });
    const result = await send(st, [ev('search', { termLength: 5 })], { visitor: 'visitor-bbbbbbbb', session: 'session-aaaaaaaa', now: at(1) });
    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'invalid_ids');
    assert.equal(st.s.events.length, 0);
    assert.equal(st.s.sessions.size, 1);
  });
});

describe('REAL: page views, duplicates and time on page', () => {
  test('the same clientViewId (refresh / retry / strict mode) is stored once, and feeds the legacy dashboard once', async () => {
    const st = memoryStore();
    const item = pv('/product/shirt');
    await send(st, [item], { now: at(0) });
    const again = await send(st, [item, item], { now: at(0, 5) });
    assert.equal(again.pageViews, 0);
    assert.equal(st.s.views.length, 1);
    assert.equal(st.s.legacy.length, 1);
    assert.equal(st.s.sessions.values().next().value.pageViewCount, 1);
  });

  test('two different page views of the same path are both counted (real navigation), identical ids are not', async () => {
    const st = memoryStore();
    await send(st, [pv('/shop'), pv('/shop')], { now: at(0) });
    assert.equal(st.s.views.length, 2);
  });

  test('time on page only grows, is capped at 30 min and updates session duration', async () => {
    const st = memoryStore();
    const v = pv('/p/1', { at: T0.getTime() });
    await send(st, [v], { now: at(0) });
    const dur = (ms) => ({ k: 'pd', id: v.id, ms });
    await send(st, [dur(10_000)], { now: at(0, 12) });
    assert.equal(st.s.views[0].durationMs, 10_000);
    await send(st, [dur(4_000)], { now: at(0, 14) }); // late / reordered beacon
    assert.equal(st.s.views[0].durationMs, 10_000, 'never shrinks');
    await send(st, [dur(45_000)], { now: at(0, 50) });
    assert.equal(st.s.views[0].durationMs, 45_000);
    await send(st, [dur(99 * 3_600_000)], { now: at(5) });
    assert.equal(st.s.views[0].durationMs, MAX_PAGE_DURATION_MS, 'a forgotten tab is capped');
    const sess = st.s.sessions.values().next().value;
    assert.ok(sess.durationSeconds >= 45, `session duration ${sess.durationSeconds}`);
    assert.equal(clampDuration(-5), 0);
    assert.equal(clampDuration('x'), 0);
  });

  test('duration for a session that was never stored is ignored, not created', async () => {
    const st = memoryStore();
    const r = await send(st, [{ k: 'pd', id: 'view-zzzzzzzz', ms: 5000 }], { now: at(0) });
    assert.equal(st.s.sessions.size, 0);
    assert.equal(r.durations, 0);
  });

  test('a late duration for an expired session still lands on the OLD session', async () => {
    const st = memoryStore();
    const v = pv('/p/1', { at: T0.getTime() });
    await send(st, [v], { now: at(0) });
    const r = await send(st, [{ k: 'pd', id: v.id, ms: 20_000 }, pv('/next')], { now: at(60) });
    assert.notEqual(r.sessionKey, 'session-aaaaaaa');
    assert.equal(st.s.views.find((x) => x.clientViewId === v.id).durationMs, 20_000);
    assert.equal(st.s.sessions.size, 2);
  });

  test('client clock is only a hint', () => {
    assert.equal(clampClientTime(T0.getTime() + 5000, T0).getTime(), T0.getTime(), 'future -> server time');
    assert.equal(clampClientTime(T0.getTime() - 3600_000, T0).getTime(), T0.getTime(), 'too old -> server time');
    assert.equal(clampClientTime(T0.getTime() - 5000, T0).getTime(), T0.getTime() - 5000);
    assert.equal(clampClientTime('nope', T0).getTime(), T0.getTime());
  });
});

describe('REAL: path, URL and referrer hygiene', () => {
  test('query strings and hashes are never stored; only navigation params survive', () => {
    const p = normalizePage('/shop/shoes?token=abc123&email=a@b.com&page=2&sort=price&utm_source=x#frag');
    assert.deepEqual(p, { path: '/shop/shoes', url: '/shop/shoes?page=2&sort=price' });
    assert.ok(!/token|email|utm_|frag/.test(p.url));
  });
  test('token-like path segments and recovery / reset routes are redacted', () => {
    assert.equal(normalizePage('/orders/3f2b8a4e-1c7d-4e90-9a55-0b1f6f0e8d11').path, '/orders/:token');
    assert.equal(normalizePage('/reset-password/AbCdEf0123456789AbCdEf0123456789').path, '/reset-password');
    assert.equal(normalizePage('/checkout/recover/ZZZ.secret?token=1').url, '/checkout/recover');
    assert.equal(normalizePage('/cart/recover?token=abc').url, '/cart/recover');
    assert.equal(normalizePage('/products/samsung-galaxy-s23-ultra-256gb-phantom-black').path, '/products/samsung-galaxy-s23-ultra-256gb-phantom-black', 'readable slugs are kept');
  });
  test('admin, preview and api pages are not tracked; junk is rejected', () => {
    for (const p of ['/admin', '/admin/orders', '/ADMIN/x', '/homepage-preview', '/api/x', '/_next/static/a.js']) assert.equal(normalizePage(p), null, p);
    for (const p of [null, 5, '', 'javascript:alert(1)', 'x'.repeat(3000)]) assert.equal(normalizePage(p), null);
    assert.equal(normalizePage('/shop/').path, '/shop');
    assert.equal(normalizePage('https://shop.example.com/a/b?x=1').path, '/a/b');
  });
  test('referrer: origin + path only, www stripped, own host is internal, bad protocols ignored', () => {
    assert.deepEqual(parseReferrer('https://www.google.com/search?q=secret+term&token=1#h'), { url: 'https://www.google.com/search', domain: 'google.com' });
    assert.deepEqual(parseReferrer('https://shop.example.com/cart', ['shop.example.com']), { url: null, domain: null });
    assert.deepEqual(parseReferrer('ftp://x.com/'), { url: null, domain: null });
    assert.deepEqual(parseReferrer('not a url'), { url: null, domain: null });
    assert.deepEqual(parseReferrer(undefined), { url: null, domain: null });
  });
});

describe('REAL: traffic source and UTM', () => {
  test('channel classification: direct / organic / referral / campaign', () => {
    const none = parseUtm(null);
    assert.equal(classifyChannel(none, null), 'direct');
    assert.equal(classifyChannel(none, 'google.com'), 'organic');
    assert.equal(classifyChannel(none, 'bing.com'), 'organic');
    assert.equal(classifyChannel(none, 'duckduckgo.com'), 'organic');
    assert.equal(classifyChannel(none, 'facebook.com'), 'referral');
    assert.equal(classifyChannel(none, 'notgoogle.example.org'), 'referral');
    assert.equal(classifyChannel(parseUtm({ source: 'newsletter' }), 'google.com'), 'campaign', 'campaign beats referrer');
  });
  test('utm parsing: lower-cased, trimmed, bounded, non-strings ignored', () => {
    const u = parseUtm({ source: ' Facebook ', medium: 'CPC', campaign: 'Eid_Sale', term: 'x'.repeat(500), content: 7 });
    assert.deepEqual({ ...u, term: u.term.length }, { source: 'facebook', medium: 'cpc', campaign: 'eid_sale', term: 100, content: null });
    assert.deepEqual(parseUtm({ source: 'person@example.com', campaign: '+8801712345678' }), { source: null, medium: null, campaign: null, term: null, content: null });
  });
  test('ingest stores referrer domain, channel and utm on the session from the landing view', async () => {
    const st = memoryStore();
    await send(st, [pv('/', { ref: 'https://www.google.com/search?q=x', utm: undefined })], { now: at(0) });
    let s = [...st.s.sessions.values()][0];
    assert.equal(s.referrerDomain, 'google.com');
    assert.equal(s.channel, 'organic');
    assert.equal(s.referrerUrl, 'https://www.google.com/search');
    const st2 = memoryStore();
    await send(st2, [pv('/', { utm: { source: 'fb', medium: 'social', campaign: 'eid', term: 't', content: 'c' }, ref: 'https://l.facebook.com/l.php?u=1' })], { now: at(0) });
    s = [...st2.s.sessions.values()][0];
    assert.deepEqual([s.channel, s.utm.source, s.utm.medium, s.utm.campaign, s.utm.term, s.utm.content], ['campaign', 'fb', 'social', 'eid', 't', 'c']);
    const st3 = memoryStore();
    await send(st3, [pv('/', { ref: 'https://shop.example.com/x' })], { now: at(0) });
    assert.equal([...st3.s.sessions.values()][0].channel, 'direct', 'same-site referrer is not a source');
  });
  test('legacy dashboard feed gets path/session/referrer(origin+path) and no user agent', async () => {
    const st = memoryStore();
    await send(st, [pv('/a', { ref: 'https://www.google.com/search?q=x' }), pv('/b')], { now: at(0) });
    assert.deepEqual(st.s.legacy.map((r) => [r.path, r.referrer]), [['/a', 'https://www.google.com/search'], ['/b', null]]);
    assert.ok(st.s.legacy.every((r) => !('userAgent' in r)));
  });
});

describe('REAL: device classification (raw user agent is never stored)', () => {
  const cases = [
    [CHROME_WIN, ['desktop', 'Chrome', 'Windows']],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', ['mobile', 'Safari', 'iOS']],
    ['Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1', ['tablet', 'Safari', 'iOS']],
    ['Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36', ['mobile', 'Chrome', 'Android']],
    ['Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', ['tablet', 'Chrome', 'Android']],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Safari/605.1.15', ['desktop', 'Safari', 'macOS']],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:127.0) Gecko/20100101 Firefox/127.0', ['desktop', 'Firefox', 'Windows']],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0', ['desktop', 'Edge', 'Windows']],
    ['Mozilla/5.0 (Linux; Android 14; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36', ['mobile', 'Samsung Internet', 'Android']],
  ];
  for (const [ua, [d, b, o]] of cases) test(`${b} on ${o} -> ${d}`, () => assert.deepEqual(Object.values(classifyDevice(ua)), [d, b, o]));
  test('unknown / empty UA is classified as desktop/Other, never throws', () => {
    assert.deepEqual(classifyDevice(undefined), { deviceType: 'desktop', browser: 'Other', os: 'Other' });
  });
  test('the session row holds categories and screen size only', async () => {
    const st = memoryStore();
    await send(st, [pv('/')], { now: at(0) });
    const s = [...st.s.sessions.values()][0];
    assert.deepEqual([s.deviceType, s.browser, s.os, s.screenWidth, s.screenHeight], ['desktop', 'Chrome', 'Windows', 1440, 900]);
    assert.ok(!JSON.stringify(s).includes('Mozilla'), 'raw user agent not stored');
  });
  test('country comes only from a plain 2-letter header value', () => {
    assert.equal(parseCountryHeader('bd'), 'BD');
    for (const v of ['XX', 'T1', 'BDX', '', undefined, '1.2.3.4']) assert.equal(parseCountryHeader(v), null);
  });
  test('automated agents are recognised', () => {
    for (const ua of ['Googlebot/2.1', 'curl/8.0', 'Mozilla/5.0 HeadlessChrome/120', undefined, '']) assert.equal(isAutomatedUserAgent(ua), true, String(ua));
    assert.equal(isAutomatedUserAgent(CHROME_WIN), false);
  });
});

describe('REAL: event ingestion, validation and privacy', () => {
  test('every shipped event type is accepted with valid properties', () => {
    const samples = {
      product_view: { productId: 'p1', variationId: 'v1' }, product_click: { productId: 'p1', position: 3 }, search: { termLength: 9, resultCount: 12 },
      category_navigation: { categoryId: 'c1', categorySlug: 'mens-wear' }, add_to_cart: { productId: 'p1', quantity: 2 }, remove_from_cart: { productId: 'p1', quantity: 1 },
      checkout_started: { itemCount: 2, value: 1999.5 }, order_created: { orderId: 'ord_1', itemCount: 2 }, order_completed: { orderId: 'ord_1', itemCount: 2, value: 1999.5 }, banner_click: { bannerId: 'b1', placement: 'hero' }, product_compare: { productId: 'p1', comparedProductId: 'p2' }, scroll_depth: { depth: 50 }, outbound_click: { destinationDomain: 'example.com' }, cta_click: { placement: 'hero' },
    };
    assert.deepEqual(Object.keys(samples).sort(), [...EVENT_TYPES].sort(), 'a new event type needs a test sample');
    for (const [t, p] of Object.entries(samples)) {
      const r = sanitizeEvent(t, p);
      assert.equal(r.ok, true, t);
    }
    assert.deepEqual(sanitizeEvent('search', { termLength: 9, term: 'Red Shoes' }).properties, { termLength: 9 });
  });
  test('unknown types, missing required props and bad values are rejected', () => {
    assert.equal(sanitizeEvent('purchase_everything', {}).ok, false);
    assert.equal(sanitizeEvent('product_view', {}).ok, false);
    assert.equal(sanitizeEvent('product_view', { productId: '../../etc/passwd' }).ok, false);
    assert.equal(sanitizeEvent('add_to_cart', { productId: 'p1', quantity: 0 }).properties.quantity, undefined, 'out-of-range optional value dropped');
    assert.equal(sanitizeEvent('search', { term: 'shoes' }).ok, false, 'raw search queries are not accepted or persisted');
    assert.equal(sanitizeEvent('search', { termLength: 5 }).ok, true);
  });
  test('sensitive data cannot ride along: unknown keys dropped, contact/payment-looking search text refused', () => {
    const r = sanitizeEvent('product_view', { productId: 'p1', email: 'a@b.com', password: 'x', cardNumber: '4111111111111111', note: 'hello' });
    assert.deepEqual(r.properties, { productId: 'p1' });
    assert.deepEqual(sanitizeEvent('search', { termLength: 12, term: 'john@example.com' }).properties, { termLength: 12 });
    assert.equal(sanitizeEvent('search', { termLength: 1000 }).ok, false);
    assert.equal(sanitizeEvent('outbound_click', { destinationDomain: 'https://example.com/path?email=a@b.com' }).ok, false);
    for (const schema of Object.values(EVENT_SCHEMAS)) for (const k of Object.keys(schema)) assert.equal(FORBIDDEN_KEY_RE.test(k), false, `schema key ${k} looks sensitive`);
  });
  test('events are stored once per clientEventId and counted on the session', async () => {
    const st = memoryStore();
    const e = ev('add_to_cart', { productId: 'p1', quantity: 1 });
    await send(st, [pv('/p'), e], { now: at(0) });
    const again = await send(st, [e], { now: at(0, 2) });
    assert.equal(again.events, 0);
    assert.equal(st.s.events.length, 1);
    assert.equal([...st.s.sessions.values()][0].eventCount, 1);
    assert.deepEqual(st.s.events[0].properties, { productId: 'p1', quantity: 1 });
  });
  test('an order_completed id is a stable dedupe key across page reloads', async () => {
    const st = memoryStore();
    const oc = { k: 'ev', id: 'order-ord_1-aaaa', type: 'order_completed', props: { orderId: 'ord_1', value: 10 }, path: '/order-confirmation' };
    await send(st, [pv('/order-confirmation'), oc], { now: at(0) });
    await send(st, [oc], { now: at(1) });
    assert.equal(st.s.events.length, 1);
  });
  test('events on admin pages are dropped; one bad item does not fail the batch', async () => {
    const st = memoryStore();
    const r = await send(st, [pv('/'), ev('search', { term: 'a@b.co' }), ev('product_view', { productId: 'p1' }, { path: '/admin/x' }), { k: 'zzz' }, null, 7, ev('product_view', { productId: 'p9' })], { now: at(0) });
    assert.equal(r.accepted, true);
    assert.equal(r.pageViews, 1);
    assert.equal(r.events, 1);
    assert.equal(r.rejected, 5);
  });
  test('batch size is bounded', () => {
    const many = Array.from({ length: MAX_BATCH_ITEMS + 10 }, () => pv('/x'));
    const r = parseBatchItems(many, T0);
    assert.equal(r.items.length, MAX_BATCH_ITEMS);
    assert.equal(r.rejected, 10);
    assert.equal(parseBatchItems('nope', T0).items.length, 0);
  });
  test('titles lose control characters and are length-limited', () => {
    const r = parseBatchItems([{ k: 'pv', id: 'view-title-aaaa', path: '/', title: `A\u0000\u0007\nB ${'x'.repeat(500)}` }], T0);
    assert.ok(r.items[0].title.length <= 200 && !/[\u0000-\u001f]/.test(r.items[0].title));
  });
});

describe('REAL: policy gates (disabled / consent / bots / ids)', () => {
  test('tracking disabled stores nothing at all', async () => {
    const st = memoryStore();
    const r = await send(st, [pv('/'), ev('product_view', { productId: 'p1' })], { now: at(0), settings: { enabled: false, sessionTimeoutMinutes: 30 } });
    assert.deepEqual([r.accepted, r.reason], [false, 'disabled']);
    assert.deepEqual([st.s.visitors.size, st.s.sessions.size, st.s.views.length, st.s.events.length, st.s.legacy.length], [0, 0, 0, 0, 0]);
  });
  test('without a consent assertion nothing is stored', async () => {
    const st = memoryStore();
    for (const consent of [undefined, 'denied', true, 'GRANTED', null]) {
      const r = await send(st, [pv('/')], { now: at(0), consent });
      assert.equal(r.reason, 'no_consent');
    }
    assert.equal(st.s.sessions.size, 0);
    assert.equal((await send(st, [pv('/')], { now: at(0), consent: 'not_required' })).accepted, true);
  });
  test('crawlers and missing user agents are not visitors', async () => {
    const st = memoryStore();
    assert.equal((await send(st, [pv('/')], { ua: 'Googlebot/2.1' })).reason, 'automated');
    assert.equal((await send(st, [pv('/')], { ua: '' })).reason, 'automated');
    assert.equal(st.s.sessions.size, 0);
  });
  test('malformed ids are refused; an empty batch stores nothing', async () => {
    const st = memoryStore();
    assert.equal((await send(st, [pv('/')], { visitor: 'x' })).reason, 'invalid_ids');
    assert.equal((await send(st, [pv('/')], { session: 'has spaces and <script>' })).reason, 'invalid_ids');
    assert.equal((await send(st, [])).reason, 'empty');
    assert.equal((await send(st, [{ k: 'pv', id: 'a', path: '/admin' }])).accepted, false);
    assert.equal(st.s.sessions.size, 0);
  });
  test('a failing store propagates so the CONTROLLER can swallow it (see SOURCE tests)', async () => {
    const st = memoryStore();
    st.insertPageViews = async () => { throw new Error('db down'); };
    await assert.rejects(() => send(st, [pv('/')], { now: at(0) }), /db down/);
  });
});

describe('SOURCE: wiring contracts (no database / Nest runtime)', () => {
  const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
  const controller = read('./visitor-tracking.controller.ts');
  const interceptor = read('../../../common/interceptors/transform.interceptor.ts');
  const dto = read('./dto/collect.dto.ts');
  const service = read('./visitor-tracking.service.ts');
  const migration = read('../../../../prisma/migrations/20270126010000_visitor_tracking/migration.sql');
  const main = read('../../../main.ts');

  test('controller: public write-only, throttled, optional JWT, never throws to the storefront', () => {
    assert.match(controller, /@Public\(\)/);
    assert.match(controller, /@UseGuards\(OptionalJwtAuthGuard\)/);
    assert.match(controller, /@Throttle\(\{ default: \{ limit: 90, ttl: 60_000 \} \}\)/);
    assert.match(controller, /catch \(err\)[\s\S]*accepted: false/);
    assert.match(controller, /return \{ accepted: r\.accepted, sessionId: r\.sessionKey, acknowledged: r\.acknowledged \}/);
    assert.match(interceptor, /map\(\(data\) => \(\{ success: true, data \}\)\)/);
    assert.equal((controller.match(/@(Get|Put|Patch|Delete)\(/g) ?? []).length, 0, 'no read route in Phase 04');
    assert.ok(!/req\.ip|getClientIp|x-forwarded-for/i.test(controller + service), 'the IP address is never read');
  });
  test('dto: envelope validated, userId is NOT accepted from the body', () => {
    assert.match(dto, /@ArrayMaxSize\(MAX_BATCH_ITEMS\)/);
    assert.match(dto, /@IsIn\(\['granted', 'not_required'\]\)/);
    assert.ok(!/userId|email|phone|referrer|userAgent/i.test(dto.replace(/\/\/.*$/gm, '')), 'no identity / header fields in the body');
  });
  test('main.ts: the collector has its own 32 KB parser registered before the global 10 MB one', () => {
    const a = main.indexOf("'/v1/analytics/collect', json({ limit: '32kb' })");
    const b = main.indexOf("app.use(json({ limit: '10mb' }))");
    assert.ok(a > 0 && b > a);
  });
  test('service: env kill switch, cached setting, legacy feed without user agent', () => {
    assert.match(service, /VISITOR_TRACKING_DISABLED/);
    assert.match(service, /userAgent: null/);
    assert.match(service, /skipDuplicates: true/);
  });
  test('migration is additive only and idempotent', () => {
    assert.ok(!/\b(DROP|TRUNCATE|DELETE\s+FROM|UPDATE\s+"|ALTER\s+TABLE\s+"(?!analytics_))/i.test(migration), 'no destructive statement, no change to a non-analytics table');
    assert.equal((migration.match(/CREATE TABLE/g) ?? []).length, 4);
    assert.ok(/CREATE TABLE IF NOT EXISTS/.test(migration) && !/CREATE TABLE (?!IF NOT EXISTS)/.test(migration));
    assert.ok(!/(ipAddress|"ip"|userAgent|"email"|"phone")/i.test(migration), 'no IP / UA / contact columns');
    assert.match(migration, /visitor_analytics\.view/);
    assert.match(migration, /ON CONFLICT \("key"\) DO NOTHING/);
  });
  test('permission is in the catalog and NOT granted to staff by default', async () => {
    const { PERMISSION_CATALOG, DEFAULT_ROLE_PERMISSIONS } = await import('../../rbac/permission-catalog.ts');
    assert.ok(PERMISSION_CATALOG.some((p) => p.key === 'visitor_analytics.view'));
    const staff = DEFAULT_ROLE_PERMISSIONS.staff ?? DEFAULT_ROLE_PERMISSIONS['staff'];
    if (Array.isArray(staff)) assert.ok(!staff.includes('visitor_analytics.view'));
  });
});
