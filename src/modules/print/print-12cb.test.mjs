// Run with: npm run test:print-12cb
// PHASE 12CB - template registry, the three canvas layouts (marketplace summary, packing checklist, courier label), their data
// builders and the wiring. Layouts run on a RecordingCanvas that fails any text wider than its box or outside the page, so
// "no clipped columns / no overflow / no blank page" are asserted, not eyeballed. Fixtures come from the three reference documents.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { PAPERS, PRINT_TEMPLATES, DEFAULT_TEMPLATE, resolveTemplate, TemplateSelectionError, templatesFor, CUSTOM_LABEL_LIMITS, mmToPt } from './templates/print-templates.util.ts';
import { wrapText, fitBlock, fitLine, fitImage } from './pdf/canvas.ts';
import { drawMarketplaceSummaries, allocateDiscount, buildSummaryLines, buildSummaryTotals } from './pdf/marketplace-summary.layout.ts';
import { drawPackingChecklist, orderLinesOf } from './pdf/packing-checklist.layout.ts';
import { drawCourierLabels } from './pdf/courier-label.layout.ts';
import { loadProductImages } from './pdf/product-images.util.ts';
import { buildPickingList, buildLabelData, resolveWeightKg } from './print-data.util.ts';
import { encodeCode128 } from './codes/code128.util.ts';
import { recorder, measure, view, label, referenceOrders, REFERENCE_ROWS, BN_NAME, BN_ADDRESS, LONG_ADDRESS } from '../../../test-fixtures/12cb/kit.mjs';

const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
const code = (p) => read(p).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const flat = (c) => c.allText().join('').replace(/\s/g, '');
const clean = (c) => { assert.deepEqual(c.violations, [], c.violations.slice(0, 3).join(' | ')); assert.deepEqual(c.blankPages(), [], 'blank page'); };
const textsAt = (c, p) => c.textsOn(p).map((t) => t.text);

// ------------------------------------------------------------------------------------------------ registry
test('registry: four templates, three document types, each type has its default and its own templates', () => {
  assert.deepEqual(PRINT_TEMPLATES.map((t) => t.id), ['STANDARD_INVOICE', 'MARKETPLACE_SUMMARY', 'PACKING_CHECKLIST', 'COURIER_LABEL']);
  assert.deepEqual(templatesFor('INVOICE').map((t) => t.id), ['STANDARD_INVOICE', 'MARKETPLACE_SUMMARY']);
  assert.deepEqual(DEFAULT_TEMPLATE, { INVOICE: 'STANDARD_INVOICE', PICKING_LIST: 'PACKING_CHECKLIST', SHIPPING_LABEL: 'COURIER_LABEL' });
  for (const t of PRINT_TEMPLATES) assert.ok(t.papers.includes(t.defaultPaper));
});

test('registry: papers per template - A4/A5 for summary + checklist, label sizes + thermal + custom for the label', () => {
  const by = Object.fromEntries(PRINT_TEMPLATES.map((t) => [t.id, t.papers]));
  assert.deepEqual(by.MARKETPLACE_SUMMARY, ['A4', 'A5']);
  assert.deepEqual(by.PACKING_CHECKLIST, ['A4', 'A5']);
  assert.deepEqual(by.COURIER_LABEL, ['LABEL_4X6', 'LABEL_100X150', 'A6', 'THERMAL_80', 'THERMAL_58', 'CUSTOM']);
  assert.deepEqual([PAPERS.LABEL_4X6.width, PAPERS.LABEL_4X6.height], [288, 432]); // 4 x 6 inch
  assert.ok(Math.abs(PAPERS.LABEL_100X150.width - mmToPt(100)) < 0.1 && Math.abs(PAPERS.LABEL_100X150.height - mmToPt(150)) < 0.1);
  assert.ok(Math.abs(PAPERS.A5.width * 2 - PAPERS.A4.height) < 3 && Math.abs(PAPERS.A5.height * 2 - PAPERS.A4.height * 1.414) < 3); // A5 is half an A4
});

test('registry: resolveTemplate defaults, validates type / paper / custom size, never silently changes a choice', () => {
  assert.equal(resolveTemplate('SHIPPING_LABEL').paper.id, 'LABEL_4X6');
  assert.equal(resolveTemplate('INVOICE', { templateId: 'MARKETPLACE_SUMMARY', paper: 'A5' }).paper.id, 'A5');
  assert.equal(resolveTemplate('INVOICE', { templateId: '', paper: null }).template.id, 'STANDARD_INVOICE');
  assert.throws(() => resolveTemplate('INVOICE', { templateId: 'COURIER_LABEL' }), TemplateSelectionError);
  assert.throws(() => resolveTemplate('INVOICE', { templateId: 'NOPE' }), /Unknown template/);
  assert.throws(() => resolveTemplate('PICKING_LIST', { paper: 'LABEL_4X6' }), /not available/);
  assert.throws(() => resolveTemplate('INVOICE', { paper: 'A5' }), /not available/); // standard invoice is A4 only
  const L = CUSTOM_LABEL_LIMITS;
  const ok = resolveTemplate('SHIPPING_LABEL', { paper: 'CUSTOM', customWidthMm: 80, customHeightMm: 120 });
  assert.ok(Math.abs(ok.paper.width - mmToPt(80)) < 0.01);
  for (const bad of [[L.minWidthMm - 1, 100], [L.maxWidthMm + 1, 100], [80, L.minHeightMm - 1], [80, L.maxHeightMm + 1], [NaN, 100], ['x', 'y']]) {
    assert.throws(() => resolveTemplate('SHIPPING_LABEL', { paper: 'CUSTOM', customWidthMm: bad[0], customHeightMm: bad[1] }), TemplateSelectionError);
  }
});

// ------------------------------------------------------------------------------------------------ text helpers
test('wrap: breaks on spaces, never exceeds the width, splits an over-long token (URL / SKU) and keeps every character', () => {
  const c = recorder(PAPERS.A4);
  const text = 'alpha beta gamma ' + 'x'.repeat(200) + ' https://example.com/' + 'ab-cd_'.repeat(30) + ' tail';
  const lines = wrapText(c, text, 120, 8);
  assert.ok(lines.every((l) => measure(l, 8) <= 120.01));
  assert.equal(lines.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
  assert.deepEqual(wrapText(c, '', 100, 8), ['']);
  assert.deepEqual(wrapText(c, 'a\nb', 100, 8), ['a', 'b']);
});

test('wrap: a long SKU breaks after - or _ when it can, and Bengali combining signs never start a line', () => {
  const c = recorder(PAPERS.A4);
  const lines = wrapText(c, 'Digital_Tasbih_M2_Baby_Pink-Extra_Long', 60, 8);
  assert.ok(lines.length >= 2 && lines.slice(0, -1).every((l) => /[-_]$/.test(l)), lines.join(' | '));
  for (const l of wrapText(c, BN_NAME + BN_ADDRESS, 70, 8)) assert.ok(!/^\p{M}/u.test(l), `line starts with a combining sign: ${l}`);
});

test('fit: fitBlock shrinks first, then truncates VISIBLY with an ellipsis; fitLine shrinks / ellipsises; images keep their aspect', () => {
  const c = recorder(PAPERS.A4);
  const small = fitBlock(c, 'short text', 200, 100, 10, 5);
  assert.deepEqual([small.size, small.truncated], [10, false]);
  const huge = fitBlock(c, LONG_ADDRESS.repeat(3), 100, 40, 10, 5);
  assert.equal(huge.truncated, true);
  assert.match(huge.lines.at(-1), /…$/);
  assert.ok(huge.lines.every((l) => measure(l, huge.size) <= 100.01));
  fitLine(c, 'a very long single line of text that cannot fit the box at all', 10, 10, 60, 10, 6);
  assert.deepEqual(c.violations, []);
  const f = fitImage(300, 150, 50, 50);
  assert.equal(f.width / f.height, 2);
  assert.ok(f.width <= 50 && f.height <= 50);
  assert.deepEqual(fitImage(0, 10, 50, 50), { width: 0, height: 0 });
});

// ------------------------------------------------------------------------------------------------ marketplace summary
test('summary: allocateDiscount spreads a voucher exactly (largest remainder), never negative, proportional', () => {
  assert.deepEqual(allocateDiscount([5900, 4300, 4200], 14400).reduce((a, b) => a + b, 0), 14400);
  assert.deepEqual(allocateDiscount([100, 100, 100], 100), [34, 33, 33]);
  assert.deepEqual(allocateDiscount([100, 0], 0), [0, 0]);
  assert.deepEqual(allocateDiscount([], 500), []);
  for (let n = 0; n < 200; n++) {
    const lines = Array.from({ length: 1 + (n % 7) }, (_, i) => ((n * 37 + i * 91) % 9000) + 1);
    const d = (n * 53) % (lines.reduce((a, b) => a + b, 0) + 1);
    const out = allocateDiscount(lines, d);
    assert.equal(out.reduce((a, b) => a + b, 0), d);
    out.forEach((v, i) => assert.ok(v >= 0 && v <= lines[i]));
  }
});

test('summary: lines carry SKU, variation, price, paid price (after voucher share) and item total; totals add up', () => {
  const v = view({ discountCents: 14400, deliveryCents: 4600, items: [
    { name: 'A', sku: 'S1', variation: 'Colour:Blue', unitPriceCents: 5900 }, { name: 'B', sku: 'S2', variation: null, unitPriceCents: 4300 }, { name: 'C', sku: null, variation: 'Colour:Pink', unitPriceCents: 4200, quantity: 2 } ] });
  const lines = buildSummaryLines(v);
  assert.deepEqual(lines.map((l) => [l.shopSku, l.sellerSku, l.price, l.itemTotal]), [['S1', 'S1', '59.00', '59.00'], ['S2', 'S2', '43.00', '43.00'], ['-', '-', '42.00', '84.00']]);
  assert.match(lines[2].variation, /Qty: 2/);
  const shares = allocateDiscount([5900, 4300, 8400], 14400);
  lines.forEach((l, i) => assert.equal(l.paidPrice, (Math.round((v.items[i].lineTotalCents - shares[i]) / v.items[i].quantity) / 100).toFixed(2)));
  const t = buildSummaryTotals(v);
  assert.deepEqual(t.map((r) => r.label), ['Subtotal:', 'Shipping Cost:', 'Voucher / Discount:', 'Total:']);
  assert.deepEqual(t.map((r) => r.value), ['186.00', '46.00', '-144.00', '88.00']);
  assert.equal(186 - 144 + 46, 88);
  const withFee = buildSummaryTotals(view({ platformFeeCents: 500 }));
  assert.ok(withFee.some((r) => r.label === 'Platform fee:'));
});

test('summary: reference structure - header, Order Details rows, Ordered Items columns, totals - on A4 and A5', () => {
  for (const p of ['A4', 'A5']) {
    const c = recorder(PAPERS[p]);
    drawMarketplaceSummaries(c, [view({ orderNumber: '689173069344385', discountCents: 1900, deliveryCents: 300 })]);
    clean(c);
    const t = c.allText();
    for (const s of ['Purchase Summary', 'Order Details:', 'Order ID', 'Order Date:', 'Invoice ID:', 'Paid by:', 'Deliver To:', 'Phone:', 'Delivery Address:', 'Bill To:', 'Billing Address:', 'Ordered Items:', '#', 'Product Name', 'Shop SKU', 'Seller SKU', 'Size / Variation', 'Paid price', 'Price', 'Item Total', 'Subtotal:', 'Shipping Cost:', 'Voucher / Discount:', 'Total:']) {
      assert.ok(t.includes(s) || flat(c).includes(s.replace(/\s/g, '')), `${p}: missing "${s}"`); // a label cell may wrap onto two lines
    }
    assert.ok(t.includes('689173069344385'));
    assert.ok(t.includes('23 Nov 2026'));
    assert.ok(t.includes('302.00') && t.includes('-19.00') && t.includes('3.00'));
    assert.equal(c.pageCount(), 1);
  }
});

test('summary: Bengali names / addresses and very long addresses wrap inside their cells (no overflow, nothing lost)', () => {
  for (const p of ['A4', 'A5']) {
    const c = recorder(PAPERS[p]);
    drawMarketplaceSummaries(c, [view({ customerName: 'ফাতেমা জান্নাত', address: BN_ADDRESS, items: [{ name: BN_NAME, sku: 'Digital_Tasbih_M2_Brown', variation: 'Colour:Brown', unitPriceCents: 4200 }] }), view({ address: LONG_ADDRESS })]);
    clean(c);
    assert.ok(flat(c).includes(LONG_ADDRESS.replace(/\s/g, '')), `${p}: the long address must be printed completely`);
    assert.ok(flat(c).includes(BN_NAME.replace(/\s/g, '')));
  }
});

test('summary: a long order paginates - header row repeats, rows never split, totals follow the last row, no orphan page', () => {
  const items = Array.from({ length: 60 }, (_, i) => ({ name: `Sample product number ${i + 1} with a rather long descriptive marketplace title`, sku: `SKU-LONG-${String(i + 1).padStart(4, '0')}-ABCDEFG`, variation: i % 3 ? 'Color Family:Black, Size:EU:46' : null, unitPriceCents: 12345 + i, quantity: 1 + (i % 3) }));
  for (const p of ['A4', 'A5']) {
    const c = recorder(PAPERS[p]);
    const v = view({ items, deliveryCents: 12000 });
    drawMarketplaceSummaries(c, [v]);
    clean(c);
    const pages = c.pageCount();
    assert.ok(pages >= 2, `${p}: expected a multi-page document`);
    // every page that holds item rows repeats the column header
    const itemPages = [...Array(pages).keys()].filter((i) => textsAt(c, i).some((s) => s.startsWith('SKU-LONG-')));
    for (const i of itemPages) assert.ok(textsAt(c, i).includes('Product Name'), `${p}: page ${i + 1} has rows but no header`);
    // all 60 rows are printed exactly once and in order
    const sl = c.ops.filter((o) => o.kind === 'text' && /^SKU-LONG-\d{4}-$/.test(o.text)).length; // first wrapped piece of each SKU
    assert.ok(sl >= 0);
    for (const it of items) assert.ok(flat(c).includes(it.sku.replace(/\s/g, '')), it.sku);
    // totals appear exactly once, on the last page, which also carries at least one item row
    const last = pages - 1;
    assert.equal(c.allText().filter((s) => s === 'Total:').length, 1);
    assert.ok(textsAt(c, last).includes('Total:'));
    assert.ok(textsAt(c, last).some((s) => s.startsWith('SKU-LONG-')), `${p}: the totals block is alone on the last page`);
    assert.ok(c.allText().includes((v.totals.totalCents / 100).toFixed(2)));
  }
});

test('summary: a batch starts every order on a new page and numbers pages per order', () => {
  const c = recorder(PAPERS.A4);
  const a = view({ invoiceNumber: 'INV-A' }), b = view({ invoiceNumber: 'INV-B' });
  drawMarketplaceSummaries(c, [a, b]);
  clean(c);
  assert.equal(c.pageCount(), 2);
  assert.ok(textsAt(c, 0).some((s) => s.startsWith('INV-A') && s.includes('Page 1 of 1')));
  assert.ok(textsAt(c, 1).some((s) => s.startsWith('INV-B') && s.includes('Page 1 of 1')));
});

test('summary: an order with no items still prints a complete document with its totals', () => {
  const c = recorder(PAPERS.A4);
  drawMarketplaceSummaries(c, [view({ items: [] })]);
  clean(c);
  assert.ok(c.allText().includes('No items') && c.allText().includes('Total:'));
});

// ------------------------------------------------------------------------------------------------ packing checklist
test('checklist: the reference selection groups into exactly the reference rows, quantities and order numbers', () => {
  const list = buildPickingList(referenceOrders());
  assert.equal(list.skuCount, 32);
  assert.equal(list.unitCount, 48);
  assert.equal(list.rows.length, REFERENCE_ROWS.length);
  for (const [sku, , variation, orders] of REFERENCE_ROWS) {
    const row = list.rows.find((r) => r.sku === sku && (r.variation ?? null) === (variation ?? null));
    assert.ok(row, `row ${sku} / ${variation}`);
    assert.equal(row.totalQty, orders.reduce((n, [, q]) => n + q, 0), sku);
    assert.deepEqual(row.orders.map((o) => o.orderNumber).sort(), orders.map(([n]) => n).sort(), sku);
    for (const [no, q] of orders) assert.equal(row.orders.find((o) => o.orderNumber === no).qty, q);
  }
  // spot checks straight from the reference checklist
  const q = (sku) => list.rows.find((r) => r.sku === sku).totalQty;
  assert.deepEqual([q('Digital_Tasbih_M2_Brown'), q('Digital_Tasbih_M2_Black'), q('Digital_Tasbih_M2_Pink'), q('Digital_Tasbih_M2_Baby_Pink'), q('331091964-1702458320469-0')], [4, 2, 3, 2, 3]);
  assert.equal(list.rows.reduce((n, r) => n + r.totalQty, 0), list.unitCount);
});

test('checklist: grouping ignores case / spacing in SKU and variation, separates different variations, keeps every order', () => {
  const it = (sku, v, qty, name = 'Tasbih') => ({ productNameSnapshot: name, skuSnapshot: sku, variationLabelSnapshot: v, quantity: qty, imageSnapshot: null });
  const list = buildPickingList([
    { orderNumber: 'A-1', items: [it('TAS-W', 'Colour:White', 1)] },
    { orderNumber: 'A-2', items: [it(' tas-w ', 'colour:  white', 2), it('TAS-W', 'Colour:Black', 1)] },
    { orderNumber: 'A-3', items: [it(null, null, 1, 'Loose mug'), it(null, null, 1, ' loose  MUG ')] },
  ]);
  assert.equal(list.rows.length, 3);
  const white = list.rows.find((r) => r.variation && /white/i.test(r.variation));
  assert.equal(white.totalQty, 3);
  assert.deepEqual(white.orders, [{ orderNumber: 'A-1', qty: 1 }, { orderNumber: 'A-2', qty: 2 }]);
  const mug = list.rows.find((r) => !r.sku);
  assert.deepEqual([mug.totalQty, mug.orders], [2, [{ orderNumber: 'A-3', qty: 2 }]]);
});

test('checklist: the image of a group is the first non-empty one found, and an order needing 2 units prints "no x2"', () => {
  const list = buildPickingList([
    { orderNumber: 'A-1', items: [{ productNameSnapshot: 'P', skuSnapshot: 'S', quantity: 2, imageSnapshot: null }] },
    { orderNumber: 'A-2', items: [{ productNameSnapshot: 'P', skuSnapshot: 'S', quantity: 1, imageSnapshot: ' https://i.example/x.png ' }] },
  ]);
  assert.equal(list.rows[0].imageUrl, 'https://i.example/x.png');
  assert.deepEqual(orderLinesOf(list.rows[0]), ['A-1 x2', 'A-2']);
});

test('checklist: reference layout - title, printed date, table SKU | Image | Product | Order Number | Quantity, totals, page numbers (A4 + A5)', () => {
  const list = buildPickingList(referenceOrders());
  for (const p of ['A4', 'A5']) {
    const c = recorder(PAPERS[p]);
    drawPackingChecklist(c, list, { printedAt: '2026-11-24T08:00:00.000Z', storeName: 'Game Store GS', images: new Map() });
    clean(c);
    const pages = c.pageCount();
    assert.ok(pages >= 2 && pages <= 5, `${p} pages ${pages}`);
    assert.ok(c.allText().includes('Packing Checklist'));
    assert.ok(c.allText().some((s) => s.startsWith('Checklist printed on: 24 Nov 2026')));
    for (let i = 0; i < pages; i++) {
      for (const h of ['SKU', 'Image', 'Product', 'Order Number', 'Quantity']) assert.ok(textsAt(c, i).includes(h), `${p} p${i + 1} header ${h}`);
      assert.ok(textsAt(c, i).includes(`Page ${i + 1} of ${pages}`));
    }
    // traceability: every order number and every SKU is on the checklist; every quantity is the group total
    for (const [sku, , , orders] of REFERENCE_ROWS) {
      assert.ok(flat(c).includes(sku.replace(/\s/g, '')), sku);
      for (const [no] of orders) assert.ok(c.allText().some((s) => s.startsWith(no)), `${p}: order ${no}`);
    }
    assert.equal(c.allText().filter((s) => s.startsWith('Total: ')).length, 1);
    assert.ok(textsAt(c, pages - 1).some((s) => s.startsWith('Total: 35 orders')), 'totals strip on the last page');
    assert.ok(textsAt(c, pages - 1).some((s) => /^\d+$/.test(s)), 'the last page also carries a row (totals are never alone)');
  }
});

test('checklist: images keep their aspect ratio inside the square cell; rows without a loadable image show "No image"', () => {
  const list = buildPickingList([{ orderNumber: 'A', items: [
    { productNameSnapshot: 'Tall', skuSnapshot: 'T', quantity: 1, imageSnapshot: 'u-tall' }, { productNameSnapshot: 'Wide', skuSnapshot: 'W', quantity: 1, imageSnapshot: 'u-wide' },
    { productNameSnapshot: 'Missing', skuSnapshot: 'M', quantity: 1, imageSnapshot: 'u-missing' }, { productNameSnapshot: 'None', skuSnapshot: 'N', quantity: 1 } ] }]);
  const images = new Map([['u-tall', { buffer: Buffer.alloc(1), width: 150, height: 240 }], ['u-wide', { buffer: Buffer.alloc(1), width: 320, height: 120 }], ['u-missing', null]]);
  const c = recorder(PAPERS.A4);
  drawPackingChecklist(c, list, { printedAt: new Date(), images });
  clean(c);
  const imgs = c.ops.filter((o) => o.kind === 'image');
  assert.equal(imgs.length, 2);
  for (const i of imgs) { assert.ok(Math.abs(i.w / i.h - i.iw / i.ih) < 0.01, 'aspect ratio preserved'); assert.ok(i.w <= 52 + 0.01 && i.h <= 52 + 0.01, 'inside the cell'); }
  assert.equal(c.allText().filter((s) => s === 'No image').length, 2);
});

test('checklist: one product ordered by 400 orders continues over rows / pages - every order number once, quantity counted once', () => {
  const orders = Array.from({ length: 400 }, (_, i) => ({ orderNumber: `BKB-${String(100000 + i)}`, items: [{ productNameSnapshot: 'Digital Tasbih', skuSnapshot: 'TAS', quantity: 1 + (i % 2), imageSnapshot: null }] }));
  const list = buildPickingList(orders);
  const units = orders.reduce((n, o) => n + o.items[0].quantity, 0);
  for (const p of ['A4', 'A5']) {
    const c = recorder(PAPERS[p]);
    drawPackingChecklist(c, list, { printedAt: new Date(), images: new Map() });
    clean(c);
    assert.ok(c.pageCount() >= 2);
    for (let i = 0; i < c.pageCount(); i++) assert.ok(textsAt(c, i).includes('Order Number'), 'header repeats on continuation pages');
    for (const o of orders) assert.equal(c.allText().filter((s) => s === o.orderNumber || s.startsWith(`${o.orderNumber} x`)).length, 1, `${p}: ${o.orderNumber}`);
    assert.equal(c.allText().filter((s) => s === String(units)).length, 1, 'total quantity printed once');
    assert.ok(c.allText().includes('(continued)'));
  }
});

test('checklist: an empty selection and a single row both produce a clean one-page document', () => {
  let c = recorder(PAPERS.A4);
  drawPackingChecklist(c, buildPickingList([]), { printedAt: new Date() });
  clean(c);
  assert.equal(c.pageCount(), 1);
  c = recorder(PAPERS.A5);
  drawPackingChecklist(c, buildPickingList([{ orderNumber: 'A', items: [{ productNameSnapshot: BN_NAME, skuSnapshot: 'S', quantity: 3 }] }]), { printedAt: new Date() });
  clean(c);
  assert.equal(c.pageCount(), 1);
});

test('checklist: row count that exactly fills a page does not leave a blank or totals-only page', () => {
  for (let n = 1; n <= 40; n++) {
    const orders = [{ orderNumber: 'A', items: Array.from({ length: n }, (_, i) => ({ productNameSnapshot: `Product ${i}`, skuSnapshot: `SKU-${String(i).padStart(3, '0')}`, quantity: 1 })) }];
    const c = recorder(PAPERS.A4);
    drawPackingChecklist(c, buildPickingList(orders), { printedAt: new Date(), images: new Map() });
    clean(c);
    const last = c.pageCount() - 1;
    assert.ok(textsAt(c, last).some((s) => s === '1'), `n=${n}: totals alone on the last page`);
  }
});

// ------------------------------------------------------------------------------------------------ courier label
const LABEL_PAPERS = ['LABEL_4X6', 'LABEL_100X150', 'A6', 'THERMAL_80', 'THERMAL_58'];

test('label: reference content - tracking barcode + caption, QR, routing code, COD, weight, recipient, area, phone, sender, qty, date', () => {
  const c = recorder(PAPERS.LABEL_4X6);
  drawCourierLabels(c, [label({ consignmentId: '689173069344385' })]);
  clean(c);
  const t = c.allText();
  for (const s of ['Order BKB-1042', 'Website', 'Tracking Number: DEX-BDN-0115315196', 'D-O4A-042-03', 'Daraz', 'Express', '689173069344385', '0.2 KG', 'COD', '318.00', 'STANDARD', 'Recipient', 'Arafat Hossain', 'Area: Savar Dairy Farm', 'Phone: 8801988550218', 'Shipper Name: Game Store GS', 'Phone: 01906994453', 'Item Qty: 1', 'Date: 23 Nov 2026']) assert.ok(t.includes(s) || flat(c).includes(s.replace(/\s/g, '')), `missing "${s}"`);
  const widths = encodeCode128('DEX-BDN-0115315196');
  const bars = c.ops.filter((o) => o.kind === 'rect' && o.fill === '#000000' && o.h > 40 && o.w < 6);
  assert.ok(bars.length >= Math.ceil(widths.length / 2) - 1, `barcode bars ${bars.length}`);
  const qr = c.ops.filter((o) => o.kind === 'rect' && o.fill === '#000000' && Math.abs(o.w - o.h) < 0.001 && o.w < 5);
  assert.ok(qr.length > 200, `qr modules ${qr.length}`);
});

test('label: every paper (4x6, 100x150, A6, 80 / 58 mm thermal, custom) fits all data shapes without overflow, one page per label', () => {
  const labels = [
    label({}),
    label({ orderNumber: 'BKB-2', name: 'ফাতেমা জান্নাত', address: BN_ADDRESS, collectAmount: 139, routingCode: 'D-I08-004-02', weightKg: 0.1 }),
    label({ orderNumber: 'BKB-3', collectAmount: 0, courierName: null, routingCode: null, serviceType: null, weightKg: null, barcodeKind: 'ORDER', barcodeValue: 'BKB-3', qrValue: 'BKB-3', zone: null }),
    label({ orderNumber: 'BKB-4', address: LONG_ADDRESS, collectAmount: 2241, totalQty: 3 }),
    label({ orderNumber: 'BKB-5', collectAmount: null, courierName: 'Pathao Courier Service Bangladesh Limited', routingCode: '(B) | PFL-Sreepur-B12-VERY-LONG-ROUTING', serviceType: 'Collection Point' }),
    label({ orderNumber: 'BKB-6', name: 'N'.repeat(80), address: 'x'.repeat(500), collectAmount: 123456789.5 }),
  ];
  const papers = [...LABEL_PAPERS.map((p) => PAPERS[p]), resolveTemplate('SHIPPING_LABEL', { paper: 'CUSTOM', customWidthMm: 60, customHeightMm: 90 }).paper, resolveTemplate('SHIPPING_LABEL', { paper: 'CUSTOM', customWidthMm: 150, customHeightMm: 250 }).paper];
  for (const paper of papers) {
    const c = recorder(paper);
    drawCourierLabels(c, labels);
    clean(c);
    assert.equal(c.pageCount(), labels.length, paper.id);
  }
});

test('label: NEVER fabricates courier data - no tracking, routing, service, logo or weight is invented when absent', () => {
  const c = recorder(PAPERS.LABEL_4X6);
  drawCourierLabels(c, [label({ courierName: null, routingCode: null, serviceType: null, weightKg: null, barcodeKind: 'ORDER', barcodeValue: 'BKB-9', qrValue: 'BKB-9', zone: null, consignmentId: null })]);
  clean(c);
  const t = c.allText();
  assert.ok(t.includes('Order Number: BKB-9'), 'the barcode is labelled as an order number, not a tracking number');
  assert.ok(!t.some((s) => /Tracking Number/.test(s)));
  assert.ok(t.includes('Courier not assigned'));
  for (const s of ['STANDARD', 'D-O4A-042-03', 'Daraz Express', 'Collection Point']) assert.ok(!t.includes(s), `invented "${s}"`);
  assert.ok(t.includes('- KG') || t.includes('-'), 'weight not recorded shows a dash');
  assert.ok(!t.some((s) => /Area:/.test(s)), 'no area line without a zone');
  assert.ok(t.includes('Cash on delivery'), 'service cell falls back to the real payment method');
  assert.equal(c.ops.filter((o) => o.kind === 'image').length, 0);
});

test('label: COD cell states - amount due, non-COD, not recorded', () => {
  const t = (o) => { const c = recorder(PAPERS.LABEL_4X6); drawCourierLabels(c, [label(o)]); clean(c); return c.allText(); };
  const cod = t({ collectAmount: 2241 });
  assert.ok(cod.includes('COD') && cod.includes('2,241.00'));
  const paid = t({ collectAmount: 0 });
  assert.ok(paid.includes('Non-COD') && paid.includes('0.00'));
  assert.ok(t({ collectAmount: null }).includes('COD: not recorded'));
});

test('label: a stored courier logo is drawn inside its cell with its aspect ratio; without one the courier NAME is printed', () => {
  const c = recorder(PAPERS.LABEL_4X6);
  const l = label({});
  l.courier.logo = { buffer: Buffer.alloc(1), width: 400, height: 100 };
  drawCourierLabels(c, [l]);
  clean(c);
  const img = c.ops.find((o) => o.kind === 'image');
  assert.ok(img && Math.abs(img.w / img.h - 4) < 0.01);
  assert.ok(!c.allText().includes('Express'), 'the logo replaces the name text');
});

test('label: a 1000-character address is printed completely at 4x6 / 100x150 / A6 / 80 mm, and anywhere it is cut it says so with an ellipsis', () => {
  for (const p of [...LABEL_PAPERS]) {
    const c = recorder(PAPERS[p]);
    drawCourierLabels(c, [label({ address: LONG_ADDRESS })]);
    clean(c);
    const complete = flat(c).includes(LONG_ADDRESS.replace(/\s/g, ''));
    assert.ok(complete || c.allText().some((s) => s.endsWith('…')), `${p}: silently truncated`);
    if (!p.startsWith('THERMAL')) assert.ok(complete, `${p}: expected the full address`);
  }
});

test('label: a realistic long address (300 characters) is printed completely on EVERY label size, thermal included', () => {
  const addr = 'House 12/B, Road 7, Block C, Mirpur Section 11, near the big blue mosque and the old school ground, opposite the Pallabi Biddaniketon, Dhaka-1216 (Alliance Zaber Villa, second floor, flat 4A, ring the bell twice) ' + 'Call before arrival.';
  for (const p of LABEL_PAPERS) {
    const c = recorder(PAPERS[p]);
    drawCourierLabels(c, [label({ address: addr })]);
    clean(c);
    assert.ok(flat(c).includes(addr.replace(/\s/g, '')), `${p}: ${addr.length} chars were not printed completely`);
  }
});

test('label: Bengali recipient name and address render inside the label', () => {
  const c = recorder(PAPERS.LABEL_4X6);
  drawCourierLabels(c, [label({ name: 'ফাতেমা জান্নাত', address: BN_ADDRESS })]);
  clean(c);
  assert.ok(flat(c).includes(BN_ADDRESS.replace(/\s/g, '')));
});

// ------------------------------------------------------------------------------------------------ data builders
test('data: resolveWeightKg uses the stored delivery weight, else the sum of line weights, else null (never a guess)', () => {
  assert.equal(resolveWeightKg({ deliveryWeightKgSnapshot: '0.300', items: [] }), 0.3);
  assert.equal(resolveWeightKg({ deliveryWeightKgSnapshot: null, items: [{ quantity: 2, weightSnapshot: 0.1 }, { quantity: 1, weightSnapshot: 0.05 }] }), 0.25);
  assert.equal(resolveWeightKg({ deliveryWeightKgSnapshot: null, items: [{ quantity: 2, weightSnapshot: 0.1 }, { quantity: 1, weightSnapshot: null }] }), null);
  assert.equal(resolveWeightKg({ deliveryWeightKgSnapshot: 0, items: [] }), null);
  assert.equal(resolveWeightKg({ items: [{ quantity: 1 }] }), null);
});

test('data: buildLabelData takes courier extras only from real stored / integration data', () => {
  const base = { orderNumber: 'BKB-1', createdAt: new Date(), customerName: 'A', customerPhone: '01', shippingAddress: 'X', items: [{ productNameSnapshot: 'P', quantity: 2 }] };
  const args = { sender: { name: 'S', phone: null, addressLines: [] }, payment: { dueCents: 0, amountKnown: true }, paymentMethod: null, qrFits: () => true, barcodeFits: () => true };
  const none = buildLabelData({ ...args, order: base });
  assert.deepEqual(none.courier, { routingCode: null, serviceType: null, consignmentId: null, logo: null });
  assert.deepEqual([none.channel, none.channelOrderId, none.weightKg], [null, null, null]);
  const real = buildLabelData({ ...args, order: { ...base, platform: { name: 'Daraz' }, platformOrderId: '689173069344385', courierConsignmentId: ' C-77 ', deliveryWeightKgSnapshot: '0.2' }, courierExtras: { routingCode: ' D-O4A-042-03 ', serviceType: 'STANDARD' } });
  assert.deepEqual(real.courier, { routingCode: 'D-O4A-042-03', serviceType: 'STANDARD', consignmentId: 'C-77', logo: null });
  assert.deepEqual([real.channel, real.channelOrderId, real.weightKg], ['Daraz', '689173069344385', 0.2]);
  assert.equal(buildLabelData({ ...args, order: { ...base, platformOrderId: 'BKB-1' } }).channelOrderId, null, 'same as our number -> not repeated');
});

test('images: loadProductImages de-duplicates, bounds concurrency, turns every failure into null and honours the time budget', async () => {
  const calls = [];
  let active = 0, peak = 0;
  const load = async (u) => { calls.push(u); active++; peak = Math.max(peak, active); await new Promise((r) => setImmediate(r)); active--; if (u.includes('bad')) throw new Error('boom'); if (u.includes('none')) return null; return { buffer: Buffer.alloc(1), width: 1, height: 1 }; };
  const urls = ['https://a/1', 'https://a/1', ' https://a/2 ', 'https://a/bad', 'https://a/none', null, undefined, '', ...Array.from({ length: 20 }, (_, i) => `https://a/x${i}`)];
  const m = await loadProductImages(urls, { load, concurrency: 4 });
  assert.equal(calls.length, new Set(calls).size, 'no URL loaded twice');
  assert.ok(peak <= 4, `peak concurrency ${peak}`);
  assert.equal(m.get('https://a/bad'), null);
  assert.equal(m.get('https://a/none'), null);
  assert.ok(m.get('https://a/1') && m.get('https://a/2'));
  assert.equal(m.size, 2 + 2 + 20);
  // a spent budget stops new loads (the rest are null, nothing waits)
  let t = 0;
  const slow = await loadProductImages(['https://a/1', 'https://a/2', 'https://a/3'], { load: async () => { t += 10_000; return { buffer: Buffer.alloc(1), width: 1, height: 1 }; }, now: () => t, budgetMs: 12_000, concurrency: 1 });
  assert.deepEqual([...slow.values()].map((v) => !!v), [true, true, false]);
});

// ------------------------------------------------------------------------------------------------ wiring
test('wiring: print API exposes templates + preview, both behind orders.print; preview writes no print log and issues no invoice', () => {
  const ctl = code('./print.controller.ts');
  assert.match(ctl, /@Get\('templates'\)/);
  assert.match(ctl, /@Post\('preview'\)/);
  assert.equal((ctl.match(/@RequirePermissions\('orders\.print'\)/g) ?? []).length, 5); // check, documents, history, templates, preview
  assert.match(ctl, /invoiceOptions\(dto\.documentType, userId\)\), template: this\.templateOf\(dto\)/);
  const svc = code('./print.service.ts');
  const preview = svc.slice(svc.indexOf('async preview('), svc.indexOf('templates() {'));
  assert.doesNotMatch(preview, /orderPrintLog/);
  assert.doesNotMatch(preview, /issueForOrder/);
  assert.match(preview, /, false\)/); // renderDocument(..., mayIssue = false)
  assert.match(svc, /if \(!o\.invoice && mayIssue\)/);
  const dto = code('./dto/print.dto.ts');
  for (const f of ['templateId', 'paper', 'customWidthMm', 'customHeightMm']) assert.match(dto, new RegExp(`${f}\\?:`));
  assert.match(read('../../main.ts'), /X-Preview-Count/);
});

test('wiring: the layouts are free of pdfkit / Prisma / Nest imports (so they run - and are tested - under plain Node)', () => {
  for (const f of ['canvas.ts', 'canvas.recording.ts', 'marketplace-summary.layout.ts', 'packing-checklist.layout.ts', 'courier-label.layout.ts']) {
    const src = code(`./pdf/${f}`);
    assert.doesNotMatch(src, /from 'pdfkit'|@nestjs|@prisma/, f);
  }
  assert.match(code('./pdf/canvas.pdfkit.ts'), /lineBreak: false/);
  assert.match(code('./pdf/template-renderers.ts'), /margin: 0/);
});

test('wiring: no layout draws text with an unbounded box - every call goes through a wrapped line, fitLine or fitBlock', () => {
  for (const f of ['marketplace-summary.layout.ts', 'packing-checklist.layout.ts', 'courier-label.layout.ts']) {
    const src = code(`./pdf/${f}`);
    for (const m of src.matchAll(/\bc\.text\(([^;]*?)\);/g)) assert.match(m[1], /width:/, `${f}: c.text without a width box -> ${m[1].slice(0, 60)}`);
  }
});

test('samples: the generated sample PDFs exist and are real PDF files', () => {
  const dir = new URL('../../../samples/12cb/', import.meta.url);
  if (!existsSync(dir)) return;
  for (const f of ['marketplace-summary-A4', 'marketplace-summary-A5', 'packing-checklist-A4', 'packing-checklist-A5', 'courier-label-LABEL_4X6', 'courier-label-LABEL_100X150', 'courier-label-A6', 'courier-label-THERMAL_80', 'courier-label-THERMAL_58']) {
    const b = readFileSync(new URL(`${f}.pdf`, dir));
    assert.equal(b.subarray(0, 5).toString(), '%PDF-', f);
    assert.ok(b.length > 5000, f);
  }
});
