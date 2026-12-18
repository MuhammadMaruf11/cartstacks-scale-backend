// MINI PHASE 10 - Product List inline Price & Stock (backend). Run: npm run test:mp10-inline-edit
// VERIFICATION KIND: in-memory double of the two PostgreSQL behaviours the code relies on (row lock held until commit/rollback;
// UNIQUE(stockLedger.dedupeKey) / UNIQUE(inventory.productVariationId)). It is NOT PostgreSQL and NOT a booted Nest app.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const U = await import('./product-inline-edit.util.ts');
const T = await import('./product-inline-edit.tx.ts');
const { applyManualStockAdjustment } = await import('../inventory/inventory-adjust.tx.ts');
const { checkWholePrice } = await import('../../common/utils/integer-price.util.ts');
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

// ------------------------------------------------------------------------------------------------ in-memory database
function makeDb({ variations = [], inventory = [], failLedger = false, failAudit = false } = {}) {
  const st = {
    variations: variations.map((v) => ({ productId: 'p1', discountType: 'NONE', discountValue: 0, salePrice: null, ...v })),
    inventory: inventory.map((i) => ({ lowStockThreshold: 5, ...i })),
    ledger: [],
    audits: [],
  };
  let txN = 0;
  const lockOwner = new Map(); // `${table}:${id}` -> txId
  const tick = () => new Promise((r) => setImmediate(r));
  const wait = async (key, me) => {
    while (lockOwner.has(key) && lockOwner.get(key) !== me) await tick();
    lockOwner.set(key, me);
  };

  async function transaction(fn) {
    const me = ++txN;
    const undo = [];
    const held = new Set();
    const lock = async (key) => { await wait(key, me); held.add(key); };
    const vFind = (w) => st.variations.find((v) => (w.id ? v.id === w.id : true) && (w.productId ? v.productId === w.productId : true));
    const iFind = (w) => st.inventory.find((i) => (w.id ? i.id === w.id : i.productVariationId === w.productVariationId));
    const tx = {
      $queryRaw: async (strings, ...vals) => {
        await tick();
        const sql = strings.join('?');
        if (sql.includes('FROM "product_variations"') && sql.includes('FOR UPDATE')) {
          const v = vFind({ id: vals[0], productId: vals[1] });
          if (!v) return [];
          await lock(`v:${v.id}`);
          return [{ id: v.id }];
        }
        if (sql.includes('FROM "inventory"') && sql.includes('FOR UPDATE')) {
          const i = iFind({ id: vals[0] });
          if (!i) return [];
          await lock(`i:${i.id}`);
          return [{ id: i.id }];
        }
        if (sql.includes('INSERT INTO "inventory"')) {
          const [id, variationId, quantity] = vals;
          const dup = iFind({ productVariationId: variationId });
          if (dup) { await wait(`i:${dup.id}`, me); lockOwner.delete(`i:${dup.id}`); return []; }
          const row = { id, productVariationId: variationId, quantity, lowStockThreshold: 5 };
          st.inventory.push(row);
          await lock(`i:${id}`);
          undo.push(() => st.inventory.splice(st.inventory.indexOf(row), 1));
          return [{ id }];
        }
        if (sql.includes('WHERE "productVariationId"')) {
          const i = iFind({ productVariationId: vals[0] });
          return i ? [{ id: i.id }] : [];
        }
        throw new Error('unexpected SQL: ' + sql);
      },
      productVariation: {
        findFirst: async ({ where }) => { const v = vFind(where); return v ? { ...v } : null; },
        findUnique: async ({ where }) => { const v = vFind(where); return v ? { ...v } : null; },
        update: async ({ where, data }) => {
          const v = vFind(where); const before = { ...v };
          await lock(`v:${v.id}`);
          Object.assign(v, data);
          undo.push(() => Object.assign(v, before));
          return { ...v };
        },
      },
      inventory: {
        findUnique: async ({ where }) => { const i = iFind(where); return i ? { ...i } : null; },
        update: async ({ where, data }) => {
          const i = iFind(where); const before = i.quantity;
          await lock(`i:${i.id}`);
          i.quantity = data.quantity?.increment !== undefined ? i.quantity + data.quantity.increment : data.quantity;
          undo.push(() => (i.quantity = before));
          return { ...i };
        },
        updateMany: async ({ where, data }) => {
          const i = iFind(where); await lock(`i:${i.id}`);
          if (where.quantity?.gte !== undefined && i.quantity < where.quantity.gte) return { count: 0 };
          const before = i.quantity; i.quantity -= data.quantity.decrement;
          undo.push(() => (i.quantity = before));
          return { count: 1 };
        },
      },
      stockLedger: {
        findUnique: async ({ where }) => { const l = st.ledger.find((x) => x.dedupeKey === where.dedupeKey); return l ? { ...l } : null; },
        create: async ({ data }) => {
          if (failLedger) throw new Error('ledger write failed');
          if (data.dedupeKey && st.ledger.some((l) => l.dedupeKey === data.dedupeKey)) { const e = new Error('Unique constraint'); e.code = 'P2002'; throw e; }
          st.ledger.push({ ...data });
          undo.push(() => st.ledger.pop());
        },
      },
      auditLog: {
        create: async ({ data }) => {
          if (failAudit) throw new Error('audit write failed');
          st.audits.push({ ...data });
          undo.push(() => st.audits.pop());
        },
      },
    };
    try { return await fn(tx); }
    catch (e) { undo.reverse().forEach((u) => u()); throw e; }
    finally { for (const k of held) if (lockOwner.get(k) === me) lockOwner.delete(k); }
  }
  return { st, transaction };
}

const V = (extra = {}) => ({ id: 'v1', price: 1000, ...extra });
const INV = (q = 10, extra = {}) => ({ id: 'inv1', productVariationId: 'v1', quantity: q, ...extra });
const price = (db, o) => db.transaction((tx) => T.applyInlinePrice(tx, { productId: 'p1', variationId: 'v1', actorId: 'admin1', ...o }));
const stock = (db, o) => db.transaction((tx) => T.applyInlineStock(tx, { productId: 'p1', variationId: 'v1', actorId: 'admin1', requestId: 'req-00000001', ...o }));
const ledgerSum = (db) => db.st.ledger.reduce((a, l) => a + l.quantity, 0);

// ================================================================================================ validation (pure)
test('price: integer only - decimals, negatives, junk and absurd values are rejected (MP07 rule reused, never rounded)', () => {
  for (const ok of [0, 25, 4500, '4500', ' 4500 ']) assert.equal(checkWholePrice(ok).ok, true, String(ok));
  for (const bad of [12.5, '12.50', '12.0', -1, '-5', NaN, Infinity, 'abc', '1e3', '0x10', true, {}, [], null, undefined, '', 10_000_000_000]) assert.equal(checkWholePrice(bad).ok, false, String(bad));
});

test('stock: whole non-negative only - invalid, negative and decimal quantities are rejected', () => {
  for (const [v, want] of [[0, 0], [7, 7], ['7', 7], [' 12 ', 12], [2147483647, 2147483647]]) assert.deepEqual(U.checkWholeQuantity(v), { ok: true, value: want }, String(v));
  const bad = [1.5, '1.5', '1.0', '.5', -1, '-1', '', '  ', null, undefined, true, false, [], {}, NaN, Infinity, -Infinity, '1e3', '0x10', 'abc', '١٢', 2147483648, '2147483648'];
  for (const b of bad) assert.equal(U.checkWholeQuantity(b).ok, false, `must reject ${JSON.stringify(b)}`);
  assert.match(U.checkWholeQuantity('1.5').reason, /decimals/);
  assert.match(U.checkWholeQuantity(-3).reason, /negative/);
});

test('expected value + request id formats', () => {
  assert.equal(U.checkExpectedNumber(0).ok, true);
  assert.equal(U.checkExpectedNumber('12.5').ok, true); // legacy decimal price still shown/compared
  for (const b of [-1, NaN, 'x', null, undefined, '', {}]) assert.equal(U.checkExpectedNumber(b).ok, false);
  for (const ok of ['abcdefgh', 'a1b2c3d4-e5f6-7890', 'x'.repeat(64)]) assert.ok(U.REQUEST_ID_PATTERN.test(ok));
  for (const bad of ['short', 'has space 1234', 'x'.repeat(65), 'bad/slash1234', '']) assert.ok(!U.REQUEST_ID_PATTERN.test(bad));
  assert.ok(U.stockDedupeKey('x'.repeat(64)).length <= 80, 'must fit VARCHAR(80)');
});

test('deriveSalePrice follows the Product Edit form rule; a calculated fraction is Math.round-ed (00B), a manual final price is refused', () => {
  const row = (o) => ({ price: 1000, salePrice: null, discountType: 'NONE', discountValue: 0, ...o });
  assert.deepEqual(U.deriveSalePrice(row({}), 1200), { ok: true, salePrice: null }); // no sale price stored -> stays null
  assert.deepEqual(U.deriveSalePrice(row({ salePrice: 1000 }), 1200), { ok: true, salePrice: 1200 }); // form stores salePrice == price for NONE
  assert.equal(U.deriveSalePrice(row({ salePrice: 800 }), 1200).ok, false, 'custom sale price on a NONE row is not guessed');
  assert.deepEqual(U.deriveSalePrice(row({ discountType: 'FLAT', discountValue: 100, salePrice: 900 }), 1200), { ok: true, salePrice: 1100 });
  assert.deepEqual(U.deriveSalePrice(row({ discountType: 'FLAT', discountValue: 5000, salePrice: 0 }), 1200), { ok: true, salePrice: 0 });
  assert.deepEqual(U.deriveSalePrice(row({ discountType: 'PERCENTAGE', discountValue: 10, salePrice: 900 }), 1200), { ok: true, salePrice: 1080 });
  // 00B: 10% of 1205 = 120.5 -> Math.round -> 121 -> final 1084 (whole, never rejected, percentage untouched)
  assert.deepEqual(U.deriveSalePrice(row({ discountType: 'PERCENTAGE', discountValue: 10, salePrice: 900 }), 1205), { ok: true, salePrice: 1084 });
  // 00B: decimal percentage - 2.88% of 1000 = 29 -> 971
  assert.deepEqual(U.deriveSalePrice(row({ discountType: 'PERCENTAGE', discountValue: 2.88, salePrice: 971 }), 1000), { ok: true, salePrice: 971 });
  // 00B: manual final price on a discounted row (stored 850, calculation says 900) is never overwritten by a quick price edit
  const manual = U.deriveSalePrice(row({ discountType: 'PERCENTAGE', discountValue: 10, salePrice: 850 }), 1200);
  assert.equal(manual.ok, false); assert.match(manual.reason, /manually set final price/);
  assert.equal(U.deriveSalePrice(row({ discountType: 'FLAT', discountValue: 100, salePrice: 900 }), 1200.5).ok, false, 'fractional price still rejected');
  assert.equal(U.deriveSalePrice(row({ discountType: 'BOGUS' }), 5).ok, false);
});

// ================================================================================================ PRICE (transactional)
test('price: saves price + derived salePrice and writes an audit row with actor, before and after', async () => {
  const db = makeDb({ variations: [V({ discountType: 'PERCENTAGE', discountValue: 10, salePrice: 900 })] });
  const r = await price(db, { price: 1200, expectedPrice: 1000 });
  assert.deepEqual(r, { changed: true, before: 1000, after: 1200 });
  assert.equal(db.st.variations[0].price, 1200);
  assert.equal(db.st.variations[0].salePrice, 1080, 'salePrice must follow, else pricing keeps charging the old price');
  assert.equal(db.st.audits.length, 1);
  assert.equal(db.st.audits[0].actorId, 'admin1');
  assert.deepEqual(db.st.audits[0].before, { productId: 'p1', price: 1000, salePrice: 900, discountType: 'PERCENTAGE', discountValue: 10 });
  assert.deepEqual(db.st.audits[0].after, { productId: 'p1', price: 1200, salePrice: 1080 });
});

test('price modal saves regular and final prices together, recalculates flat discount, and rejects final above regular', async () => {
  const db = makeDb({ variations: [V({ discountType: 'PERCENTAGE', discountValue: 10, salePrice: 900 })] });
  await price(db, { price: 1200, expectedPrice: 1000, finalPrice: 900, expectedFinalPrice: 900 });
  assert.deepEqual(db.st.variations[0], V({ productId: 'p1', price: 1200, discountType: 'FLAT', discountValue: 300, salePrice: 900 }));
  const before = structuredClone(db.st.variations[0]);
  await assert.rejects(price(db, { price: 1200, expectedPrice: 1200, finalPrice: 1201, expectedFinalPrice: 900 }), T.InlineRuleError);
  assert.deepEqual(db.st.variations[0], before);
});

test('price: a stale save is refused with the current value and writes nothing', async () => {
  const db = makeDb({ variations: [V({ price: 1100 })] });
  await assert.rejects(price(db, { price: 1500, expectedPrice: 1000 }), (e) => e instanceof T.InlineStaleError && e.field === 'price' && e.current === 1100);
  assert.equal(db.st.variations[0].price, 1100);
  assert.equal(db.st.audits.length, 0);
});

test('price: re-submitting the value already stored (retry / double click) is a harmless no-op, not an error and not a second audit', async () => {
  const db = makeDb({ variations: [V()] });
  await price(db, { price: 1300, expectedPrice: 1000 });
  const again = await price(db, { price: 1300, expectedPrice: 1000 }); // the retry still carries the OLD expected value
  assert.equal(again.changed, false);
  assert.equal(db.st.audits.length, 1);
});

test('price: rules that would corrupt the sale price are refused and nothing is written', async () => {
  const manual = makeDb({ variations: [V({ discountType: 'PERCENTAGE', discountValue: 10, salePrice: 850 })] });
  await assert.rejects(price(manual, { price: 1200, expectedPrice: 1000 }), T.InlineRuleError);
  assert.equal(manual.st.variations[0].price, 1000);
  assert.equal(manual.st.variations[0].salePrice, 850, 'the manual final price survives');
  const custom = makeDb({ variations: [V({ salePrice: 700 })] });
  await assert.rejects(price(custom, { price: 1200, expectedPrice: 1000 }), T.InlineRuleError);
  assert.equal(custom.st.variations[0].salePrice, 700);
});

test('price: a variation of another product / unknown variation is 404 and untouched', async () => {
  const db = makeDb({ variations: [V({ productId: 'other' })] });
  await assert.rejects(price(db, { price: 5, expectedPrice: 1000 }), T.InlineVariationNotFoundError);
  assert.equal(db.st.variations[0].price, 1000);
});

test('price: ATOMIC - when the audit write fails the price change is rolled back', async () => {
  const db = makeDb({ variations: [V({ salePrice: 1000 })], failAudit: true });
  await assert.rejects(price(db, { price: 1500, expectedPrice: 1000 }), /audit write failed/);
  assert.equal(db.st.variations[0].price, 1000);
  assert.equal(db.st.variations[0].salePrice, 1000);
});

test('price: two admins save at once from the same displayed value - exactly one wins, the other gets stale', async () => {
  const db = makeDb({ variations: [V()] });
  const res = await Promise.allSettled([price(db, { price: 1100, expectedPrice: 1000, actorId: 'a' }), price(db, { price: 1200, expectedPrice: 1000, actorId: 'b' })]);
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
  const loser = res.find((r) => r.status === 'rejected');
  assert.ok(loser.reason instanceof T.InlineStaleError);
  assert.equal(db.st.audits.length, 1);
  assert.equal(db.st.variations[0].price, db.st.audits[0].after.price);
});

// ================================================================================================ STOCK (ledger workflow)
test('stock: goes through the ADJUSTMENT ledger with delta, reason, actor and replay key; quantity == sum(ledger)', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(10)] });
  db.st.ledger.push({ inventoryId: 'inv1', type: 'IN', quantity: 10 }); // opening movement
  const r = await stock(db, { quantity: 4, expectedQuantity: 10, note: 'recount' });
  assert.equal(r.changed, true);
  assert.equal(db.st.inventory[0].quantity, 4);
  const mv = db.st.ledger[1];
  assert.equal(mv.type, 'ADJUSTMENT');
  assert.equal(mv.quantity, -6, 'signed delta, same convention as the Product Edit form');
  assert.equal(mv.createdById, 'admin1');
  assert.equal(mv.dedupeKey, 'ple:req-00000001');
  assert.match(mv.reason, /inline stock edit: 10 -> 4 \(recount\)/);
  assert.equal(ledgerSum(db), db.st.inventory[0].quantity);
  const up = await stock(db, { quantity: 25, expectedQuantity: 4, requestId: 'req-00000002' });
  assert.equal(db.st.ledger[2].quantity, 21);
  assert.equal(up.after, 25);
  assert.equal(ledgerSum(db), 25);
});

test('stock: unchanged value writes no inventory update and no zero-delta ledger row', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(10)] });
  const r = await stock(db, { quantity: 10, expectedQuantity: 10 });
  assert.equal(r.changed, false);
  assert.equal(db.st.ledger.length, 0);
});

test('stock: setting zero is allowed (out of stock) and never goes negative', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(3)] });
  await stock(db, { quantity: 0, expectedQuantity: 3 });
  assert.equal(db.st.inventory[0].quantity, 0);
  assert.equal(db.st.ledger[0].quantity, -3);
});

test('stock: DUPLICATE SUBMISSION - the same requestId replayed (retry, double click) never writes a second movement', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(10)] });
  await stock(db, { quantity: 6, expectedQuantity: 10 });
  const replay = await stock(db, { quantity: 6, expectedQuantity: 10 }); // identical request after the first one committed
  assert.equal(replay.changed, false);
  assert.equal(db.st.ledger.length, 1);
  assert.equal(db.st.inventory[0].quantity, 6);
  // a replay must hold even if the client's retry carries a different figure: the id already belongs to a committed save
  const odd = await stock(db, { quantity: 99, expectedQuantity: 10 });
  assert.equal(odd.replayed, true);
  assert.equal(db.st.inventory[0].quantity, 6);
  assert.equal(db.st.ledger.length, 1);
});

test('stock: DUPLICATE SUBMISSION in flight - two simultaneous identical requests produce exactly ONE movement', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(10)] });
  const [a, b] = await Promise.all([stock(db, { quantity: 7, expectedQuantity: 10 }), stock(db, { quantity: 7, expectedQuantity: 10 })]);
  assert.equal(db.st.ledger.length, 1);
  assert.equal(db.st.inventory[0].quantity, 7);
  assert.equal([a, b].filter((r) => r.changed).length, 1);
  assert.equal([a, b].filter((r) => r.replayed).length, 1);
});

test('stock: a request id reused against a different inventory row is a conflict, not a silent success', async () => {
  const db = makeDb({ variations: [V(), V({ id: 'v2' })], inventory: [INV(10), INV(10, { id: 'inv2', productVariationId: 'v2' })] });
  await stock(db, { quantity: 5, expectedQuantity: 10 });
  await assert.rejects(
    db.transaction((tx) => T.applyInlineStock(tx, { productId: 'p1', variationId: 'v2', quantity: 5, expectedQuantity: 10, requestId: 'req-00000001', actorId: 'admin1' })),
    T.InlineRequestIdConflictError,
  );
  assert.equal(db.st.inventory[1].quantity, 10);
});

test('stock: CONCURRENT UPDATE - an order deducting stock between display and save makes the save stale; the sale is never overwritten', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(10)] });
  // the order deduction (relative decrement + ledger, as checkout does) commits first
  await db.transaction((tx) => applyManualStockAdjustment(tx, 'inv1', { type: 'OUT', quantity: 3, reason: 'order', refOrderId: 'o1' }));
  await assert.rejects(stock(db, { quantity: 50, expectedQuantity: 10 }), (e) => e instanceof T.InlineStaleError && e.field === 'stock' && e.current === 7);
  assert.equal(db.st.inventory[0].quantity, 7);
  assert.equal(db.st.ledger.length, 1, 'only the order movement exists');
});

test('stock: two admins from the same displayed value - exactly one succeeds, the other is stale; ledger matches quantity', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(10)] });
  db.st.ledger.push({ inventoryId: 'inv1', type: 'IN', quantity: 10 });
  const res = await Promise.allSettled([
    stock(db, { quantity: 20, expectedQuantity: 10, requestId: 'req-aaaaaaaa', actorId: 'a' }),
    stock(db, { quantity: 30, expectedQuantity: 10, requestId: 'req-bbbbbbbb', actorId: 'b' }),
  ]);
  assert.equal(res.filter((r) => r.status === 'fulfilled').length, 1);
  assert.ok(res.find((r) => r.status === 'rejected').reason instanceof T.InlineStaleError);
  assert.equal(db.st.ledger.length, 2);
  assert.equal(ledgerSum(db), db.st.inventory[0].quantity);
});

test('stock: randomised interleaving with order deductions keeps quantity == sum(ledger) and >= 0', async () => {
  for (let round = 0; round < 25; round++) {
    const db = makeDb({ variations: [V()], inventory: [INV(50)] });
    db.st.ledger.push({ inventoryId: 'inv1', type: 'IN', quantity: 50 });
    const jobs = [];
    for (let i = 0; i < 6; i++) {
      jobs.push(stock(db, { quantity: 10 + i, expectedQuantity: 50, requestId: `req-round${round}-${i}` }).catch(() => null));
      jobs.push(db.transaction((tx) => applyManualStockAdjustment(tx, 'inv1', { type: 'OUT', quantity: 1 })).catch(() => null));
    }
    await Promise.all(jobs);
    assert.equal(ledgerSum(db), db.st.inventory[0].quantity, `round ${round}`);
    assert.ok(db.st.inventory[0].quantity >= 0);
  }
});

test('stock: ATOMIC - a failing ledger write rolls the quantity change back', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(10)], failLedger: true });
  await assert.rejects(stock(db, { quantity: 2, expectedQuantity: 10 }), /ledger write failed/);
  assert.equal(db.st.inventory[0].quantity, 10);
  assert.equal(db.st.ledger.length, 0);
});

test('stock: a variation with no stock row gets exactly one, and the figure is ledgered; a failure rolls the new row back', async () => {
  const db = makeDb({ variations: [V()], inventory: [] });
  const r = await stock(db, { quantity: 8, expectedQuantity: 0 });
  assert.equal(r.changed, true);
  assert.equal(db.st.inventory.length, 1);
  assert.equal(db.st.inventory[0].quantity, 8);
  assert.equal(db.st.ledger[0].quantity, 8);
  const failing = makeDb({ variations: [V()], inventory: [], failLedger: true });
  await assert.rejects(stock(failing, { quantity: 8, expectedQuantity: 0 }));
  assert.equal(failing.st.inventory.length, 0, 'the freshly created row is rolled back too');
});

test('stock: variation of another product / unknown variation -> 404, nothing created', async () => {
  const db = makeDb({ variations: [V({ productId: 'other' })], inventory: [] });
  await assert.rejects(stock(db, { quantity: 3, expectedQuantity: 0 }), T.InlineVariationNotFoundError);
  assert.equal(db.st.inventory.length, 0);
});

test('shared helper: without dedupeKey the ledger row is byte-for-byte what it was before MP10 (no extra key)', async () => {
  const db = makeDb({ variations: [V()], inventory: [INV(5)] });
  await db.transaction((tx) => applyManualStockAdjustment(tx, 'inv1', { type: 'IN', quantity: 3, reason: 'restock', createdById: 'u1' }));
  assert.deepEqual(db.st.ledger[0], { inventoryId: 'inv1', type: 'IN', quantity: 3, reason: 'restock', refOrderId: undefined, createdById: 'u1' });
  assert.ok(!('dedupeKey' in db.st.ledger[0]));
});

// ================================================================================================ WIRING (source-level)
test('[SOURCE-LEVEL] controller: both routes require ALL of their permissions on the server; staff-tier role gate kept', () => {
  const c = read('./products.controller.ts');
  const grab = (route) => {
    const at = c.indexOf(`@Patch('${route}')`);
    assert.ok(at > 0, route);
    return c.slice(Math.max(0, at - 330), at);
  };
  const price = grab(':id/variations/:variationId/price');
  assert.match(price, /@RequireAllPermissions\('products\.view', 'products\.manage_price'\)/);
  assert.match(price, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/);
  const st = grab(':id/variations/:variationId/stock');
  assert.match(st, /@RequireAllPermissions\('products\.view', 'products\.manage_stock', 'inventory\.adjust'\)/);
  assert.match(st, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/);
  assert.match(c, /@CurrentUser\('id'\) actorId: string/);
  assert.match(c, /^class|export class ProductsController/m);
});

test('[SOURCE-LEVEL] the real PermissionsGuard enforces ALL-of semantics for exactly this decorator', () => {
  const g = read('../../common/guards/permissions.guard.ts');
  assert.match(g, /ALL_PERMISSIONS_KEY/);
  assert.match(g, /missing \[\$\{key\}\]/);
  assert.match(read('../../common/decorators/require-permissions.decorator.ts'), /export const RequireAllPermissions/);
});

test('[SOURCE-LEVEL] stock never bypasses the ledger: inline files never write Inventory.quantity directly', () => {
  for (const f of ['./product-inline-edit.tx.ts', './product-inline-edit.service.ts']) {
    const s = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.ok(!/inventory\.(update|updateMany|create|upsert|delete)\(/.test(s), `${f} must not write inventory directly`);
    assert.ok(!/\.stock\b\s*[:=]/.test(s) || f.endsWith('.service.ts'), 'deprecated ProductVariation.stock column is not written');
  }
  const tx = read('./product-inline-edit.tx.ts');
  assert.match(tx, /applyManualStockAdjustment\(/);
  assert.match(tx, /ensureInventoryRow\(/);
  assert.match(tx, /type: 'ADJUSTMENT'/);
  assert.match(tx, /FOR UPDATE/);
});

test('[SOURCE-LEVEL] price path never touches orders / invoices / payments / accounting', () => {
  const s = read('./product-inline-edit.tx.ts').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  for (const t of ['order', 'invoice', 'payment', 'accounting', 'refund', 'purchase']) assert.ok(!new RegExp(`tx\\.${t}`, 'i').test(s), t);
});

test('[SOURCE-LEVEL] service: one interactive transaction per save, DTO values stay raw (no implicit number coercion), caches busted after commit', () => {
  const s = read('./product-inline-edit.service.ts');
  assert.equal((s.match(/this\.prisma\.\$transaction\(/g) || []).length, 2);
  assert.match(s, /delByPattern\('product:\*'\)/);
  assert.match(s, /productLive\.publish\(productId\)/);
  assert.match(s, /STALE_PRICE/); assert.match(s, /STALE_STOCK/);
  const d = read('./dto/inline-edit.dto.ts');
  assert.match(d, /price!: unknown/); assert.match(d, /quantity!: unknown/);
  assert.ok(!/@Type\(/.test(d), 'no @Type(() => Number): "" / true would become 0 / 1');
  assert.match(read('./products.module.ts'), /ProductInlineEditService/);
});

test('[SOURCE-LEVEL] no schema / migration change for MP10 (dedupeKey column already exists)', () => {
  const schema = read('../../../prisma/schema.prisma');
  assert.match(schema, /dedupeKey String\? @unique @db\.VarChar\(80\)/);
});
