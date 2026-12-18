// 12CF: renders the STANDARD INVOICE (12CA layout) into sample PDFs by running the REAL drawInvoice()/drawInvoiceFooter() against a
// PDFKit-shaped adapter on pdf-lib. DEV TOOL, same approach as print-samples.mjs / order-pdf-samples.mjs:
//   * what is real: invoice-snapshot.core, invoice-view.util (every figure), invoice-pdf.draw (the layout, its pagination decisions)
//   * what is a stand-in: the page writer (pdf-lib, Helvetica) instead of PDFKit, and an approximate Helvetica line-height. So these are
//     LAYOUT REPLAYS: they show what the layout code decides, they are NOT PDFKit output and say nothing about PDFKit font embedding.
// Run: node --import ./scripts/lib/register-ts-resolver.mjs scripts/invoice-samples.mjs [outDir]   (PDF_LIB points at a pdf-lib install)
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { buildInvoiceSnapshot } from "../src/modules/invoices/invoice-snapshot.core.ts";
import { buildInvoiceView } from "../src/modules/invoices/invoice-view.util.ts";
import { drawInvoice, drawInvoiceFooter, PAGE } from "../src/modules/invoices/invoice-pdf.draw.ts";

const require = createRequire(import.meta.url);
const { PDFDocument, StandardFonts, rgb } = require(process.env.PDF_LIB ?? "/opt/npm-tools/node_modules/pdf-lib");
const OUT = process.argv[2] ?? "samples/12cf";
mkdirSync(OUT, { recursive: true });
const hex = (h) => { const n = parseInt(String(h).replace("#", ""), 16); return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };

async function makeDoc() {
  const pdf = await PDFDocument.create();
  const fonts = { reg: await pdf.embedFont(StandardFonts.Helvetica), bold: await pdf.embedFont(StandardFonts.HelveticaBold) };
  const pages = [pdf.addPage([PAGE.width, PAGE.height])];
  let cur = 0, font = fonts.reg, size = 9, fill = "#000000", stroke = "#000000", lw = 1, path = [];
  const H = PAGE.height;
  const lines = (s, width) => {
    const out = [];
    for (const para of String(s).split("\n")) {
      let line = "";
      for (const w of para.split(/(\s+)/)) {
        const t = line + w;
        if (line && width && font.widthOfTextAtSize(t.trimEnd(), size) > width) { out.push(line.trimEnd()); line = w.trimStart(); } else line = t;
      }
      out.push(line.trimEnd());
    }
    return out;
  };
  const LH = () => size * 1.156;
  const doc = {
    __bengali: false,
    get page() { return { margins: { top: 40, bottom: 40, left: 40, right: 40 } }; },
    font(n) { font = /Bold/.test(n) ? fonts.bold : fonts.reg; return doc; },
    fontSize(s) { size = s; return doc; },
    fillColor(c) { fill = c; return doc; }, strokeColor(c) { stroke = c; return doc; }, lineWidth(w) { lw = w; return doc; },
    moveTo(x, y) { path.push(["M", x, y]); return doc; }, lineTo(x, y) { path.push(["L", x, y]); return doc; },
    rect(x, y, w, h) { path.push(["R", x, y, w, h]); return doc; },
    _paint(doFill, doStroke) {
      const page = pages[cur]; let last = null;
      for (const p of path) {
        if (p[0] === "M") last = p;
        else if (p[0] === "L" && last) { if (doStroke) page.drawLine({ start: { x: last[1], y: H - last[2] }, end: { x: p[1], y: H - p[2] }, thickness: lw, color: hex(stroke) }); last = p; }
        else if (p[0] === "R") page.drawRectangle({ x: p[1], y: H - p[2] - p[4], width: p[3], height: p[4], borderWidth: doStroke ? lw : 0, borderColor: hex(stroke), color: doFill ? hex(fill) : undefined });
      }
      path = []; return doc;
    },
    stroke() { return doc._paint(false, true); },
    fillAndStroke(f, s) { fill = f; stroke = s; return doc._paint(true, true); },
    heightOfString(s, o = {}) { return lines(s, o.width).length * LH(); },
    text(s, x, y, o = {}) {
      const ls = lines(s, o.width);
      ls.forEach((l, i) => {
        const w = font.widthOfTextAtSize(l, size);
        const dx = o.align === "right" && o.width ? o.width - w : o.align === "center" && o.width ? (o.width - w) / 2 : 0;
        pages[cur].drawText(l, { x: x + dx, y: H - y - (i + 1) * LH() + size * 0.22, size, font, color: hex(fill) });
      });
      return doc;
    },
    image() { throw new Error("sample renderer draws no logo"); }, // drawInvoice swallows an undecodable logo by design
    addPage() { pages.push(pdf.addPage([PAGE.width, PAGE.height])); cur = pages.length - 1; return doc; },
    bufferedPageRange() { return { start: 0, count: pages.length }; },
    switchToPage(p) { cur = p; return doc; },
  };
  return { pdf, doc };
}

// ---- fixtures (same shape the production code reads: order row + snapshot)
const item = (n, over = {}) => ({ productNameSnapshot: `Rider Helmet ${n}`, skuSnapshot: `HLM-${String(n).padStart(3, "0")}`, variationLabelSnapshot: "Black / M", unitPrice: "1000.00", quantity: 2, lineTotal: "2000.00", ...over });
const orderRow = (over = {}) => ({
  id: "o1", orderNumber: "BK-1001", status: "CONFIRMED", paymentStatus: "UNPAID", customerName: "Rahim Uddin", customerPhone: "01712345678",
  customerEmail: "rahim@example.com", shippingAddress: "House 4, Road 2, Dhanmondi, Dhaka", subtotal: "2000.00", discountAmount: "200.00", deliveryCharge: "60.00",
  platformFee: "5.00", total: "1865.00", paymentMethodSnapshot: "cod", deliveryZoneNameSnapshot: "Inside Dhaka", coupon: { code: "SAVE10" }, items: [item(1)],
  payments: [{ amount: "1865.00", status: "UNPAID", gateway: "cod" }], store: { name: "Bikubuy Gear" }, platform: null, importSource: null, creationChannel: "WEBSITE", ...over,
});
const record = (n, orderOver = {}, extra = {}) => {
  const order = orderRow({ id: `o${n}`, ...orderOver });
  return { id: `inv${n}`, orderId: order.id, invoiceNumber: `INV-202611-${String(n).padStart(5, "0")}`, createdAt: new Date("2026-11-24T10:30:00Z"), snapshot: buildInvoiceSnapshot(order), order, ...extra };
};
const seller = { name: "Bikubuy Ltd", legalName: "Bikubuy Trading Limited", addressLines: ["House 1, Road 2, Gulshan", "Dhaka 1212, Bangladesh"], phone: "01700000000", email: "accounts@bikubuy.example", website: "bikubuy.example",
  registrations: [{ key: "bin", label: "BIN", value: "000123456-0101" }, { key: "tin", label: "TIN", value: "123456789012" }], footerNote: "Thank you for shopping with us." };

async function render(name, records) {
  const { pdf, doc } = await makeDoc();
  const views = records.map((r) => buildInvoiceView(r, seller));
  const ranges = [];
  views.forEach((v, i) => {
    if (i > 0) doc.addPage();
    const first = doc.bufferedPageRange().count - 1;
    drawInvoice(doc, v, {});
    ranges.push({ first, last: doc.bufferedPageRange().count - 1, no: v.invoiceNumber });
  });
  for (const r of ranges) for (let p = r.first; p <= r.last; p++) { doc.switchToPage(p); drawInvoiceFooter(doc, r.no, p - r.first + 1, r.last - r.first + 1); }
  pdf.setTitle(views.length === 1 ? views[0].invoiceNumber : `Invoices (${views.length})`);
  pdf.setProducer("pdf-lib layout replay (NOT PDFKit)"); pdf.setCreator("12CF invoice-samples.mjs");
  writeFileSync(`${OUT}/${name}.pdf`, await pdf.save());
  console.log(name, "pages:", doc.bufferedPageRange().count, "invoices:", views.length);
}

await render("invoice-standard-cod", [record(1)]);
await render("invoice-thirdparty-paid", [record(2, { importSource: "Daraz", externalOrderId: "DZ-55-X", platformOrderId: "DZ-55-X", platform: { name: "Daraz" }, creationChannel: "CSV_IMPORT", paymentStatus: "PAID", payments: [{ amount: "1865.00", status: "PAID", gateway: "bkash" }], paymentMethodSnapshot: "bkash", coupon: null, discountAmount: "0.00", total: "2065.00" })]);
const many = Array.from({ length: 45 }, (_, i) => item(i + 1, { productNameSnapshot: i % 9 === 0 ? "Full Face Rider Helmet With Anti-Fog Double Visor And Bluetooth Intercom Mount" : `Rider Helmet ${i + 1}` }));
await render("invoice-long-multipage", [record(3, { items: many, subtotal: "90000.00", discountAmount: "0.00", total: "90065.00", coupon: null, payments: [{ amount: "90065.00", status: "UNPAID", gateway: "cod" }] })]);
await render("invoices-combined-3", [record(1), record(4, { orderNumber: "BK-1004", customerName: "Nusrat Jahan" }), record(5, { orderNumber: "BK-1005", customerName: "Tanvir Hasan", items: [item(1), item(2), item(3)] })]);
