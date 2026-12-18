// Run with: npm run test:invoices-pure
// (plain Node: node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/invoices/invoice-f1.test.mjs)
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  buildInvoiceView, buildInvoiceListRow, computeInvoiceTotals, buildSummaryRows, amountInWords, formatCents, paymentStatusLabel,
} from "./invoice-view.util.ts";
import { buildInvoiceSnapshot } from "./invoice-snapshot.core.ts";
import {
  normalizeInvoiceListQuery, normalizeEligibleListQuery, buildInvoiceWhere, buildInvoiceOrderBy, buildEligibleOrdersWhere,
  buildEligibleOrderBy, ELIGIBLE_ORDER_STATUSES, INVOICE_LIST_MAX_LIMIT, dhakaDayStart, platformClause, orderSearchClauses,
} from "./invoice-query.util.ts";
import { planGeneration, classifyGeneration, GENERATE_MAX_ORDERS } from "./invoice-generate.util.ts";
import { drawInvoice, fitLogo, LOGO_BOX } from "./invoice-pdf.draw.ts";
import { resolveInvoiceBusiness, validateInvoiceBusinessInput, cleanAddressLines, isAllowedLogoUrl } from "./invoice-business.util.ts";
import { imageSize, logoFetchUrl } from "./invoice-logo.util.ts";
import { INVOICE_PRINT_STATUSES } from "../print/print-rules.util.ts";

// ------------------------------------------------------------------------------------------------ fixtures
const item = (over = {}) => ({
  productNameSnapshot: "Rider Helmet", skuSnapshot: "HLM-001", variationLabelSnapshot: "Black / M",
  unitPrice: "1000.00", quantity: 2, lineTotal: "2000.00", ...over,
});
const orderRow = (over = {}) => ({
  id: "o1", orderNumber: "BK-1001", status: "CONFIRMED", paymentStatus: "UNPAID",
  customerName: "Rahim Uddin", customerPhone: "01712345678", customerEmail: "rahim@example.com",
  shippingAddress: "House 4, Road 2, Dhanmondi, Dhaka",
  subtotal: "2000.00", discountAmount: "200.00", deliveryCharge: "60.00", platformFee: "5.00", total: "1865.00",
  paymentMethodSnapshot: "cod", deliveryZoneNameSnapshot: "Inside Dhaka",
  coupon: { code: "SAVE10" }, items: [item()],
  payments: [{ amount: "1865.00", status: "UNPAID", gateway: "cod" }],
  store: { name: "Bikubuy Gear" }, platform: null, importSource: null, creationChannel: "WEBSITE",
  ...over,
});
const record = (orderOver = {}, extra = {}) => {
  const order = orderRow(orderOver);
  return { id: "inv1", orderId: order.id, invoiceNumber: "INV-202611-AB12C", createdAt: new Date("2026-11-24T10:30:00Z"), snapshot: buildInvoiceSnapshot(order), order, ...extra };
};

// ------------------------------------------------------------------------------------------------ view / totals
test("view: one calculation - subtotal - discount + delivery + fee = total, in cents, no adjustment", () => {
  const v = buildInvoiceView(record());
  assert.deepEqual(
    [v.totals.subtotalCents, v.totals.discountCents, v.totals.deliveryCents, v.totals.platformFeeCents, v.totals.totalCents, v.totals.adjustmentCents],
    [200000, 20000, 6000, 500, 186500, 0],
  );
  assert.equal(v.totals.couponCode, "SAVE10");
  assert.deepEqual(v.summary.map((r) => r.key), ["subtotal", "discount", "delivery", "platformFee", "total", "paid", "due"]);
  assert.equal(v.summary.find((r) => r.key === "discount").label, "Discount (SAVE10)");
  assert.equal(v.summary.find((r) => r.key === "discount").value, "- TK 200.00");
  assert.equal(v.summary.find((r) => r.key === "total").value, "TK 1865.00");
});

test("view: carries order number, SKU, variation, payment method/status and the single real address", () => {
  const v = buildInvoiceView(record());
  assert.equal(v.orderNumber, "BK-1001");
  assert.equal(v.items[0].sku, "HLM-001");
  assert.equal(v.items[0].variation, "Black / M");
  assert.equal(v.payment.method, "Cash on delivery");
  assert.equal(v.payment.status, "UNPAID");
  assert.equal(v.payment.statusLabel, "Unpaid");
  assert.equal(v.deliveryAddress, "House 4, Road 2, Dhanmondi, Dhaka");
  assert.equal(v.deliveryZone, "Inside Dhaka");
  assert.equal(v.customer.email, "rahim@example.com");
  assert.equal(v.totalQty, 2);
  assert.equal("billingAddress" in v, false); // the schema has none: never invented
});

test("view: payment method falls back to the method chosen at order time when there is no payment row", () => {
  const v = buildInvoiceView(record({ payments: [] }));
  assert.equal(v.payment.method, "Cash on delivery");
  assert.equal(buildInvoiceView(record({ payments: [], paymentMethodSnapshot: null })).payment.method, null);
});

const paidDue = (orderOver) => {
  const t = buildInvoiceView(record(orderOver)).totals;
  return [t.paidCents, t.dueCents, t.amountKnown];
};
test("paid / due follow the live payment ledger (the preview used to print 'paid = total if PAID else 0')", () => {
  assert.deepEqual(paidDue({ paymentStatus: "PAID", payments: [{ amount: "1865.00", status: "PAID", gateway: "cod" }] }), [186500, 0, true]);
  assert.deepEqual(paidDue({ paymentStatus: "UNPAID" }), [0, 186500, true]);
  // quantified partial payment: 500 received, 1365 due
  assert.deepEqual(paidDue({ paymentStatus: "PARTIALLY_PAID", payments: [{ amount: "500.00", status: "PARTIALLY_PAID", gateway: "bkash" }] }), [50000, 136500, true]);
  // legacy order-level partial with no recorded amount: not recorded, never a made-up Paid 0 / Due total
  assert.deepEqual(paidDue({ paymentStatus: "PARTIALLY_PAID", payments: [{ amount: "1865.00", status: "PARTIALLY_PAID", gateway: "cod" }] }), [0, 186500, false]);
  assert.deepEqual(paidDue({ paymentStatus: "REFUNDED" }), [0, 0, true]);
});

test("summary rows: partial-unknown prints 'Not recorded'; paid/due are rows of the same block as the total", () => {
  const v = buildInvoiceView(record({ paymentStatus: "PARTIALLY_PAID", payments: [{ amount: "1865.00", status: "PARTIALLY_PAID", gateway: "cod" }] }));
  assert.equal(v.summary.find((r) => r.key === "paid").value, "Partial (amount not recorded)");
  assert.equal(v.summary.find((r) => r.key === "due").value, "Not recorded");
});

test("issued figures are frozen: editing the live order afterwards does not change the invoice, payment state stays live", () => {
  const rec = record();
  rec.order.total = "9999.00";
  rec.order.customerName = "Someone Else";
  rec.order.paymentStatus = "PAID";
  rec.order.payments = [{ amount: "1865.00", status: "PAID", gateway: "cod" }];
  const v = buildInvoiceView(rec);
  assert.equal(v.totals.totalCents, 186500);
  assert.equal(v.customer.name, "Rahim Uddin");
  assert.equal(v.payment.status, "PAID");
  assert.equal(v.totals.paidCents, 186500);
});

test("a total that does not follow the formula (third-party figures) prints an explicit Adjustment so the invoice adds up", () => {
  const v = buildInvoiceView(record({ subtotal: "1000.00", discountAmount: "0.00", deliveryCharge: "50.00", platformFee: "0.00", total: "1100.00" }));
  assert.equal(v.totals.adjustmentCents, 5000);
  const adj = v.summary.find((r) => r.key === "adjustment");
  assert.equal(adj.value, "TK 50.00");
  const neg = buildInvoiceView(record({ subtotal: "1000.00", discountAmount: "0.00", deliveryCharge: "50.00", platformFee: "0.00", total: "1000.00" }));
  assert.equal(neg.summary.find((r) => r.key === "adjustment").value, "- TK 50.00");
  // never an adjustment line for a consistent order
  assert.equal(buildInvoiceView(record()).summary.some((r) => r.key === "adjustment"), false);
});

test("amountInWords spells paisa so the words never understate the total", () => {
  assert.equal(amountInWords(186500), "One Thousand Eight Hundred Sixty Five TK Only");
  assert.equal(amountInWords(186550), "One Thousand Eight Hundred Sixty Five TK and Fifty Paisa Only");
  assert.equal(amountInWords(0), "Zero TK Only");
  assert.equal(formatCents(186550), "1865.50");
  assert.equal(paymentStatusLabel("PARTIALLY_PAID"), "Partially paid");
});

// ------------------------------------------------------------------------------------------------ platform
test("platform: Bikubuy storefront order -> platform Bikubuy, reference = its order number", () => {
  const v = buildInvoiceView(record());
  assert.deepEqual(v.platform, { name: "CartStacks Scale", orderId: "BK-1001" });
});

test("platform: third-party order prints the platform and the platform's OWN order id", () => {
  const rec = record({ importSource: "Daraz", externalOrderId: "DZ-55-X", platformOrderId: "DZ-55-X", platformId: "p1", platform: { name: "Daraz" }, creationChannel: "CSV_IMPORT", externalOrderNumber: "DZ-55-X" });
  const v = buildInvoiceView(rec);
  assert.deepEqual(v.platform, { name: "Daraz", orderId: "DZ-55-X" });
  assert.equal(v.orderNumber, "BK-1001");
  assert.equal(v.externalOrderNumber, null); // same as the platform id: not printed twice
  assert.equal(buildInvoiceView(record({ importSource: "Daraz", externalOrderId: "DZ-1", platformOrderId: "DZ-1", externalOrderNumber: "REF-9", creationChannel: "CSV_IMPORT" })).externalOrderNumber, "REF-9");
});

test("snapshot freezes order number + platform; an older snapshot without them falls back to the live row", () => {
  const rec = record({ importSource: "Daraz", externalOrderId: "DZ-7", platformOrderId: "DZ-7", creationChannel: "CSV_IMPORT" });
  assert.equal(rec.snapshot.orderNumber, "BK-1001");
  assert.equal(rec.snapshot.platformName, "Daraz");
  assert.equal(rec.snapshot.platformOrderId, "DZ-7");
  assert.equal(rec.snapshot.paymentMethodSnapshot, "cod");
  const { orderNumber, platformName, platformOrderId, externalOrderNumber, paymentMethodSnapshot, ...old } = rec.snapshot;
  const v = buildInvoiceView({ ...rec, snapshot: old });
  assert.equal(v.orderNumber, "BK-1001");
  assert.deepEqual(v.platform, { name: "Daraz", orderId: "DZ-7" });
  assert.equal(v.totals.totalCents, 186500);
});

test("an invoice with no snapshot (issued before snapshots) renders from the live order and says so", () => {
  const v = buildInvoiceView(record({}, { snapshot: null }));
  assert.equal(v.source, "LIVE");
  assert.equal(v.totals.totalCents, 186500);
  assert.equal(buildInvoiceView(record()).source, "SNAPSHOT");
});

test("list row = the same view cut down (same total / paid / due / payment status as the preview)", () => {
  const rec = record({ paymentStatus: "PARTIALLY_PAID", payments: [{ amount: "500.00", status: "PARTIALLY_PAID", gateway: "bkash" }] });
  const row = buildInvoiceListRow(rec);
  const v = buildInvoiceView(rec);
  assert.deepEqual(row.totals, { totalCents: v.totals.totalCents, paidCents: v.totals.paidCents, dueCents: v.totals.dueCents, amountKnown: v.totals.amountKnown });
  assert.equal(row.payment.statusLabel, "Partially paid");
  assert.equal(row.orderNumber, "BK-1001");
  assert.equal(row.platform.name, "CartStacks Scale");
  assert.equal("items" in row, false);
});

// ------------------------------------------------------------------------------------------------ query
test("query: page / limit are clamped, bad enums and sort keys fall back, dates validated", () => {
  const q = normalizeInvoiceListQuery({ page: "-3", limit: "100000", sortBy: "passwordHash", sortOrder: "sideways", paymentStatus: "NOPE", orderStatus: "DROP", dateFrom: "2026-02-31", dateTo: "2026-11-24" });
  assert.equal(q.page, 1);
  assert.equal(q.limit, INVOICE_LIST_MAX_LIMIT);
  assert.equal(q.sortBy, "createdAt");
  assert.equal(q.sortOrder, "desc");
  assert.equal(q.paymentStatus, null);
  assert.equal(q.orderStatus, null);
  assert.equal(q.dateFrom, null);
  assert.equal(q.dateTo, "2026-11-24");
  assert.equal(normalizeInvoiceListQuery({ limit: "0" }).limit, 20);
  assert.equal(normalizeInvoiceListQuery({ sortBy: "total", sortOrder: "asc" }).sortBy, "total");
  assert.equal(normalizeEligibleListQuery({ sortBy: "paymentStatus" }).sortBy, "createdAt"); // not an eligible-list sort key
});

test("query: inverted ranges are swapped, search is trimmed / collapsed / capped", () => {
  const q = normalizeInvoiceListQuery({ dateFrom: "2026-11-30", dateTo: "2026-11-01", minTotal: "500", maxTotal: "100", search: "   a   b   " + "x".repeat(300) });
  assert.deepEqual([q.dateFrom, q.dateTo, q.minTotal, q.maxTotal], ["2026-11-01", "2026-11-30", 100, 500]);
  assert.equal(q.search.length, 100);
  assert.ok(q.search.startsWith("a b "));
  assert.equal(normalizeInvoiceListQuery({ search: "   " }).search, null);
});

test("invoice where: always excludes deleted orders and ANDs every filter (platform's own OR cannot swallow the search OR)", () => {
  const q = normalizeInvoiceListQuery({ search: "BK-10", paymentStatus: "PAID", platform: "bikubuy", dateFrom: "2026-11-01", dateTo: "2026-11-24" });
  const w = buildInvoiceWhere(q);
  assert.ok(Array.isArray(w.AND));
  const orderPart = w.AND[0].order.is.AND;
  assert.deepEqual(orderPart[0], { deletedAt: null });
  assert.ok(orderPart.some((c) => c.paymentStatus === "PAID"));
  assert.ok(orderPart.some((c) => c.importSource === null)); // Bikubuy = website orders
  const range = w.AND.find((c) => c.createdAt).createdAt;
  assert.equal(range.gte.toISOString(), "2026-10-31T18:00:00.000Z"); // 00:00 Dhaka
  assert.equal(range.lt.toISOString(), "2026-11-24T18:00:00.000Z"); // dateTo is inclusive
  const search = w.AND.find((c) => c.OR && c.OR[0].invoiceNumber);
  assert.ok(search);
  const fields = search.OR[1].order.is.OR.flatMap((c) => Object.keys(c));
  for (const f of ["orderNumber", "externalOrderNumber", "platformOrderId", "externalOrderId", "customerName", "customerPhone", "customerEmail", "trackingNumber"]) assert.ok(fields.includes(f), f);
});

test("query: platform filter, phone-digit search, unusable platform matches nothing", () => {
  assert.deepEqual(platformClause("Daraz").OR[0], { platform: { is: { key: "daraz" } } });
  assert.equal(platformClause(null), null);
  assert.deepEqual(platformClause("bad\nname"), { id: { in: [] } }); // control characters: unusable -> matches nothing, never everything
  const phone = orderSearchClauses("017-1234 5678");
  assert.ok(phone.some((c) => c.customerPhone?.contains === "01712345678"));
  assert.equal(orderSearchClauses("BK-10").some((c) => c.customerPhone?.contains === "10"), false);
  assert.equal(dhakaDayStart("2026-11-24").toISOString(), "2026-11-23T18:00:00.000Z");
});

test("orderBy: whitelisted keys only, `id` tie-breaker always last so pages never overlap", () => {
  assert.deepEqual(buildInvoiceOrderBy(normalizeInvoiceListQuery({ sortBy: "total", sortOrder: "asc" })), [{ order: { total: "asc" } }, { id: "asc" }]);
  assert.deepEqual(buildInvoiceOrderBy(normalizeInvoiceListQuery({})), [{ createdAt: "desc" }, { id: "desc" }]);
  assert.deepEqual(buildInvoiceOrderBy(normalizeInvoiceListQuery({ sortBy: "customerName" })), [{ order: { customerName: "desc" } }, { id: "desc" }]);
  assert.deepEqual(buildEligibleOrderBy(normalizeEligibleListQuery({ sortBy: "orderNumber", sortOrder: "asc" })), [{ orderNumber: "asc" }, { id: "asc" }]);
});

test("eligible where: invoice-issuing statuses, live, not offloaded, no invoice yet", () => {
  const w = buildEligibleOrdersWhere(normalizeEligibleListQuery({ search: "Rahim", paymentStatus: "UNPAID" }));
  assert.deepEqual(w.AND.slice(0, 4), [{ deletedAt: null }, { offloadedAt: null }, { status: { in: [...ELIGIBLE_ORDER_STATUSES] } }, { invoice: { is: null } }]);
  assert.ok(w.AND.some((c) => c.paymentStatus === "UNPAID"));
  assert.ok(w.AND.some((c) => c.OR && c.OR.some((x) => x.customerName)));
  assert.equal(ELIGIBLE_ORDER_STATUSES.includes("PENDING"), false);
  assert.equal(ELIGIBLE_ORDER_STATUSES.includes("CANCELLED"), false);
});

test("eligible statuses are identical to the print rule list and to INVOICE_ISSUE_STATUSES", () => {
  assert.deepEqual([...ELIGIBLE_ORDER_STATUSES].sort(), [...INVOICE_PRINT_STATUSES].sort());
  const src = readFileSync(new URL("./invoice-snapshot.util.ts", import.meta.url), "utf8");
  const block = src.slice(src.indexOf("INVOICE_ISSUE_STATUSES: OrderStatus[] = ["), src.indexOf("];", src.indexOf("INVOICE_ISSUE_STATUSES: OrderStatus[] = [")));
  const issued = [...block.matchAll(/OrderStatus\.([A-Z_]+)/g)].map((m) => m[1]).sort();
  assert.deepEqual([...ELIGIBLE_ORDER_STATUSES].sort(), issued);
});

// ------------------------------------------------------------------------------------------------ generate
const cand = (over = {}) => ({ id: "a", orderNumber: "BK-1", status: "CONFIRMED", deletedAt: null, offloadedAt: null, hasInvoice: false, ...over });
test("generate: per-order verdicts with reasons (nothing silently dropped)", () => {
  assert.equal(classifyGeneration(cand()).outcome, "CREATE");
  assert.equal(classifyGeneration(cand({ hasInvoice: true })).outcome, "EXISTS");
  assert.equal(classifyGeneration(cand({ status: "PENDING" })).outcome, "SKIP");
  assert.match(classifyGeneration(cand({ status: "PENDING" })).reason, /confirmed/i);
  assert.equal(classifyGeneration(cand({ status: "CANCELLED" })).outcome, "SKIP");
  assert.match(classifyGeneration(cand({ deletedAt: new Date() })).reason, /deleted/i);
  assert.match(classifyGeneration(cand({ offloadedAt: new Date() })).reason, /offloaded/i);
  assert.equal(classifyGeneration(cand({ deletedAt: new Date(), hasInvoice: true })).outcome, "SKIP");
});

test("generate plan: de-duplicates, keeps request order, reports unknown ids", () => {
  const plan = planGeneration(["b", "a", "a", " ", "zz"], [cand({ id: "a" }), cand({ id: "b", orderNumber: "BK-2", hasInvoice: true })]);
  assert.deepEqual(plan.map((p) => [p.orderId, p.outcome]), [["b", "EXISTS"], ["a", "CREATE"], ["zz", "SKIP"]]);
  assert.equal(plan[2].reason, "Order not found");
  assert.deepEqual(planGeneration("nope", []), []);
  assert.equal(GENERATE_MAX_ORDERS, 50);
});

// ------------------------------------------------------------------------------------------------ PDF (recording stand-in)
function recorder() {
  const texts = [];
  const images = [];
  const pageOf = [];
  const doc = {
    __texts: texts, __images: images, __pageOf: pageOf, pages: 1,
    font() { return doc; }, fontSize() { return doc; }, fillColor() { return doc; }, strokeColor() { return doc; }, lineWidth() { return doc; },
    rect() { return doc; }, fillAndStroke() { return doc; }, stroke() { return doc; }, moveTo() { return doc; }, lineTo() { return doc; },
    moveDown() { return doc; }, addPage() { doc.pages += 1; return doc; },
    image(_b, x, y, o) { images.push({ x, y, ...o }); return doc; },
    // ~4.2pt per character, wrapped at `width` (a stand-in: real metrics are checked by the visual harness)
    heightOfString(s, o = {}) {
      const per = Math.max(1, Math.floor((o.width ?? 500) / 4.2));
      return String(s).split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / per)), 0) * 10;
    },
    text(s) { texts.push(String(s)); pageOf.push(doc.pages); return doc; },
  };
  return doc;
}
const draw = (rec, seller, opts) => { const d = recorder(); drawInvoice(d, buildInvoiceView(rec, seller), opts); return d.__texts; };

test("PDF: prints platform + platform order ref, order no, SKU, variation, payment method/status, discount", () => {
  const t = draw(record(), { name: "Bikubuy", addressLines: ["Dhaka"], phone: "017", email: null }).join("\n");
  for (const s of [
    "Order No: BK-1001", "Platform: Bikubuy", "Platform Order Ref: BK-1001", "Payment Method: Cash on delivery", "Payment Status: Unpaid",
    "SKU: HLM-001", "Variation: Black / M", "Discount (SAVE10) :", "- TK 200.00", "Invoice No: INV-202611-AB12C",
  ]) assert.ok(t.includes(s), `missing: ${s}`);
});

test("PDF: a third-party order shows its platform and the platform's own order id", () => {
  const t = draw(record({ importSource: "Daraz", externalOrderId: "DZ-55-X", platformOrderId: "DZ-55-X", platform: { name: "Daraz" }, creationChannel: "CSV_IMPORT" })).join("\n");
  assert.ok(t.includes("Platform: Daraz"));
  assert.ok(t.includes("Platform Order Ref: DZ-55-X"));
});

test("PDF: no 'Billing' box (the schema has no billing address) - Customer + Delivery Address, the real address once", () => {
  const t = draw(record());
  assert.equal(t.some((s) => /billing/i.test(s)), false);
  assert.ok(t.includes("Customer"));
  assert.ok(t.includes("Delivery Address"));
  assert.equal(t.filter((s) => s === "House 4, Road 2, Dhanmondi, Dhaka").length, 1);
  assert.ok(t.includes("Name: Rahim Uddin"));
  assert.ok(t.includes("Email: rahim@example.com"));
});

test("PDF totals == preview totals: the PDF prints view.summary verbatim (label + value), nothing recomputed", () => {
  for (const orderOver of [
    {},
    { paymentStatus: "PAID", payments: [{ amount: "1865.00", status: "PAID", gateway: "cod" }] },
    { paymentStatus: "PARTIALLY_PAID", payments: [{ amount: "500.00", status: "PARTIALLY_PAID", gateway: "bkash" }] },
    { paymentStatus: "PARTIALLY_PAID", payments: [{ amount: "1865.00", status: "PARTIALLY_PAID", gateway: "cod" }] },
    { discountAmount: "0.00", platformFee: "0.00", total: "2060.00", coupon: null },
    { subtotal: "1000.00", discountAmount: "0.00", deliveryCharge: "50.00", platformFee: "0.00", total: "1100.00" },
  ]) {
    const rec = record(orderOver);
    const view = buildInvoiceView(rec);
    const texts = draw(rec);
    for (const row of view.summary) {
      assert.ok(texts.includes(`${row.label} :`), `label ${row.label}`);
      assert.ok(texts.includes(row.value), `value ${row.value}`);
    }
    // the printed total is the stored total, and it is the same string the list / preview formats from the same cents
    assert.ok(texts.includes(`TK ${formatCents(view.totals.totalCents)}`));
    assert.ok(texts.includes(`In Words: ${view.inWords}`));
  }
});

test("PDF: optional lines are omitted when the data is absent (no invented values)", () => {
  const t = draw(record({ payments: [], paymentMethodSnapshot: null, coupon: null, discountAmount: "0.00", platformFee: "0.00", total: "2060.00", customerEmail: null, deliveryZoneNameSnapshot: null })).join("\n");
  assert.equal(/Payment Method:/.test(t), false);
  assert.equal(/Discount/.test(t), false);
  assert.equal(/Platform Fee/.test(t), false);
  assert.equal(/Email:/.test(t), false);
  assert.equal(/Zone:/.test(t), false);
  assert.equal(/Courier:|Tracking:/.test(t), false);
});

test("PDF: same view drawn twice gives identical output (byte-stable resume relies on it)", () => {
  assert.deepEqual(draw(record()), draw(record()));
});

// ------------------------------------------------------------------------------------------------ 12C-A-F2: business identity
const ENV = { name: "Env Shop", nameIsSet: true, addressLines: ["Env Road"], phone: "0100", email: "env@x.com" };

test("identity: stored setting > env > basic information > default (field by field, nothing invented)", () => {
  const stored = { businessName: "Bikubuy Ltd", address: "Line A\nLine B", bin: "123 456", showLogo: true };
  const basic = { siteName: "Basic", phone: "0200", supportEmail: "b@x.com", address: "Basic Rd", tradeLicenseNo: "TRAD-1", websiteLink: "https://bikubuy.com/", headerLogo: "https://res.cloudinary.com/x/image/upload/v1/logo.png" };
  const b = resolveInvoiceBusiness({ stored, basic, env: ENV });
  assert.equal(b.name, "Bikubuy Ltd");
  assert.deepEqual(b.addressLines, ["Line A", "Line B"]);
  assert.equal(b.phone, "0100");           // env beats basic
  assert.equal(b.email, "env@x.com");
  assert.equal(b.website, "bikubuy.com");  // scheme / trailing slash dropped for printing
  assert.deepEqual(b.registrations.map((r) => [r.key, r.value]), [["bin", "123 456"], ["tradeLicense", "TRAD-1"]]);
  assert.equal(b.logoUrl, basic.headerLogo);
  const none = resolveInvoiceBusiness({ env: { name: "Bikubuy", nameIsSet: false, addressLines: [], phone: null, email: null } });
  assert.deepEqual([none.name, none.addressLines, none.phone, none.email, none.website, none.logoUrl, none.registrations], ["Bikubuy", [], null, null, null, null, []]);
});

test("identity: logo can be switched off, and only an https allow-listed host is ever used", () => {
  const url = "https://res.cloudinary.com/x/image/upload/v1/logo.png";
  assert.equal(resolveInvoiceBusiness({ stored: { logoUrl: url, showLogo: false } }).logoUrl, null);
  assert.equal(resolveInvoiceBusiness({ stored: { logoUrl: url } }).logoUrl, url);
  for (const bad of ["http://res.cloudinary.com/a.png", "https://evil.example/a.png", "https://169.254.169.254/latest", "javascript:alert(1)", "https://user:pw@res.cloudinary.com/a.png"]) {
    assert.equal(isAllowedLogoUrl(bad, {}), false, bad);
    assert.equal(resolveInvoiceBusiness({ stored: { logoUrl: bad } }).logoUrl, null, bad);
  }
  assert.equal(isAllowedLogoUrl("https://cdn.shop.com/l.png", { INVOICE_LOGO_ALLOWED_HOSTS: "cdn.shop.com" }), true);
});

test("identity: control / bidi characters are stripped, Bengali (incl. ZWJ) is kept, long address stays whole up to 8 lines", () => {
  const long = Array.from({ length: 12 }, (_, i) => `ঠিকানা ${i + 1}, মিরপুর\u200D ঢাকা`).join("\n");
  const lines = cleanAddressLines(long);
  assert.equal(lines.length, 8);
  assert.ok(lines[0].includes("\u200D"));
  assert.equal(resolveInvoiceBusiness({ stored: { businessName: "A\u202EB\u0007C" } }).name, "ABC");
});

test("identity save: valid input is normalised, bad input is reported", () => {
  const ok = validateInvoiceBusinessInput({ businessName: " Bikubuy ", email: "a@b.co", website: "bikubuy.com", bin: "0012345678901", phone: "+880 1712-345678", logoUrl: "https://res.cloudinary.com/x/image/upload/a.png", junk: "x" }, {});
  assert.equal(ok.ok, true);
  assert.equal(ok.value.businessName, "Bikubuy");
  assert.equal("junk" in ok.value, false);
  const bad = validateInvoiceBusinessInput({ email: "nope", website: "ftp://x", bin: "<script>", logoUrl: "https://evil.example/a.png", phone: "abc" }, {});
  assert.equal(bad.ok, false);
  assert.equal(bad.errors.length, 5);
  assert.equal(validateInvoiceBusinessInput({ address: "x".repeat(601) }, {}).ok, false);
});

test("logo: Cloudinary URLs are asked for a bounded PNG; PNG / JPEG sizes are read from the bytes; other bytes are rejected", () => {
  assert.equal(logoFetchUrl("https://res.cloudinary.com/x/image/upload/v1/a.webp"), "https://res.cloudinary.com/x/image/upload/f_png,w_600,c_limit/v1/a.webp");
  assert.equal(logoFetchUrl("https://res.cloudinary.com/x/image/upload/w_100/v1/a.png"), "https://res.cloudinary.com/x/image/upload/w_100/v1/a.png");
  const png = Buffer.alloc(33); Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png); png.writeUInt32BE(400, 16); png.writeUInt32BE(100, 20);
  assert.deepEqual(imageSize(png), { width: 400, height: 100, type: "png" });
  const jpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x64, 0x01, 0x90, 0x03, 0x01, 0x11, 0x00]);
  assert.deepEqual(imageSize(jpg), { width: 400, height: 100, type: "jpeg" });
  assert.equal(imageSize(Buffer.from("<svg></svg>")), null);
});

test("logo scaling: fits the box, keeps the aspect ratio, never distorts (wide, tall, tiny)", () => {
  for (const [w, h] of [[1200, 300], [100, 400], [20, 20], [600, 600]]) {
    const f = fitLogo(w, h);
    assert.ok(f.width <= LOGO_BOX.width + 1e-9 && f.height <= LOGO_BOX.height + 1e-9);
    assert.ok(Math.abs(f.width / f.height - w / h) < 1e-9);
  }
  assert.deepEqual(fitLogo(0, 10), { width: 0, height: 0 });
});

test("PDF header: business name, address lines, Mobile / Email / Web, registrations, footer note, logo", () => {
  const seller = { name: "Bikubuy Ltd", legalName: "Bikubuy Trading Limited", addressLines: ["House 1, Road 2", "Dhaka 1207"], phone: "017", email: "a@b.co", website: "bikubuy.com",
    registrations: [{ key: "bin", label: "BIN", value: "0012" }, { key: "tin", label: "TIN", value: "99" }], footerNote: "Thank you", logoUrl: "https://res.cloudinary.com/x/a.png" };
  const d = recorder();
  drawInvoice(d, buildInvoiceView(record(), seller), { logo: { buffer: Buffer.alloc(1), width: 600, height: 200 } });
  for (const s of ["Bikubuy Ltd", "Bikubuy Trading Limited", "House 1, Road 2", "Dhaka 1207", "Mobile: 017", "Email: a@b.co", "Web: bikubuy.com", "BIN: 0012", "TIN: 99", "Thank you", "Sold By: Bikubuy Gear"]) {
    assert.ok(d.__texts.includes(s), `missing: ${s}`);
  }
  assert.equal(d.__images.length, 1);
  assert.ok(d.__images[0].width <= LOGO_BOX.width && d.__images[0].height <= LOGO_BOX.height);
});

test("PDF: no logo / no optional identity data -> those lines are simply absent; an image error never fails the invoice", () => {
  const t = draw(record(), { name: "Bikubuy", addressLines: [], phone: null, email: null }).join("\n");
  for (const re of [/Web:/, /BIN:/, /TIN:/]) assert.equal(re.test(t), false);
  const d = recorder();
  d.image = () => { throw new Error("bad image"); };
  assert.doesNotThrow(() => drawInvoice(d, buildInvoiceView(record(), { name: "B", addressLines: [], phone: null, email: null }), { logo: { buffer: Buffer.alloc(1), width: 10, height: 10 } }));
});

test("PDF paging: 60 items -> several pages, the table header row is repeated on every page, totals are not orphaned", () => {
  const items = Array.from({ length: 60 }, (_, i) => item({ productNameSnapshot: `Item ${i + 1}`, unitPrice: "10.00", quantity: 1, lineTotal: "10.00" }));
  const d = recorder();
  drawInvoice(d, buildInvoiceView(record({ items, subtotal: "600.00", discountAmount: "0.00", deliveryCharge: "0.00", platformFee: "0.00", total: "600.00", coupon: null })));
  assert.ok(d.pages >= 2);
  for (let p = 1; p <= d.pages; p++) {
    const onPage = d.__texts.filter((_, i) => d.__pageOf[i] === p);
    // every page that carries item rows carries the table header (a final totals-only page has no rows, so none)
    if (onPage.some((t) => /^Item \d+$/.test(t))) assert.ok(onPage.includes("Item Description"), `header missing on page ${p}`);
  }
  const lastPage = d.__texts.filter((_, i) => d.__pageOf[i] === d.pages);
  assert.ok(lastPage.includes("Total Qty:"));
});

test("PDF: a very long customer address grows the box instead of being cut", () => {
  const long = Array.from({ length: 40 }, () => "Flat 5B, Green Tower, Road 12, Block C, Bashundhara R/A").join(", ");
  const t = draw(record({ shippingAddress: long }));
  assert.ok(t.includes(long));
});
