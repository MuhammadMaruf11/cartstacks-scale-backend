// 12CD: renders the four All Orders PDF layouts into sample PDFs by replaying the layout's draw operations on pdf-lib pages.
// DEV TOOL (pdf-lib is not a backend dependency; PDF_LIB points at an install). Run:
//   node --import ./scripts/lib/register-ts-resolver.mjs scripts/order-pdf-samples.mjs [outDir]
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { RecordingCanvas } from '../src/modules/print/pdf/canvas.recording.ts';
import { LAYOUTS, fitColumns, pageSize, resolveColumns, usableWidth } from '../src/modules/orders/pdf-export/order-pdf-export.columns.ts';
import { computeTotals } from '../src/modules/orders/pdf-export/order-pdf-export.core.ts';
import { renderReport } from '../src/modules/orders/pdf-export/order-pdf-export.layout.ts';

const require = createRequire(import.meta.url);
const { PDFDocument, StandardFonts, rgb } = require(process.env.PDF_LIB ?? '/opt/npm-tools/node_modules/pdf-lib');
const OUT = process.argv[2] ?? 'samples/12cd';
mkdirSync(OUT, { recursive: true });
const hex = (h) => { const n = parseInt(h.slice(1), 16); return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };

const NAMES = ['Rafi Ahmed', 'Nusrat Jahan', 'Tanvir Hasan', 'Mehzabin Chowdhury', 'Sajid Rahman'];
const PRODUCTS = [['Cotton Panjabi', 'PNJ-01', 'White / L', 189000], ['Leather Wallet', 'WLT-07', null, 95000], ['Perfume Oud 50ml', 'PRF-22', null, 320000], ['Running Shoes', 'SHO-14', 'Black / 42', 450000]];
function order(i) {
  const items = [0, 1, 2].slice(0, 1 + (i % 3)).map((k) => { const [n, sku, v, p] = PRODUCTS[(i + k) % 4]; const q = 1 + ((i + k) % 3); return { productName: n, sku, variation: v, quantity: q, unitPriceMinor: p, lineTotalMinor: p * q, costMinor: Math.round(p * 0.6) }; });
  const sub = items.reduce((s, x) => s + x.lineTotalMinor, 0);
  return {
    id: `o${i}`, orderNumber: `BK-${String(2000 + i).padStart(5, '0')}`, createdAt: new Date(Date.UTC(2026, 10, 1 + (i % 26), 5 + (i % 12), 10)),
    platform: i % 3 ? 'Bikubuy' : 'Daraz', platformOrderId: i % 3 ? `BK-${2000 + i}` : `DZ-77${i}`, status: ['PENDING', 'CONFIRMED', 'SHIPPED', 'CANCELLED', 'COMPLETED'][i % 5],
    paymentStatus: i % 2 ? 'PAID' : 'UNPAID', paymentMethod: i % 2 ? 'bKash' : 'Cash on delivery', customerName: NAMES[i % 5], customerPhone: `0171${String(1000000 + i * 7919).slice(0, 7)}`, customerEmail: null,
    address: i % 7 === 0 ? 'Flat 7B, House 12, Road 5, Block C, Bashundhara Residential Area, Near the central mosque and Apollo hospital gate, Dhaka 1229' : `House ${i}, Road ${1 + (i % 9)}, Dhanmondi, Dhaka`,
    deliveryZone: i % 4 ? 'Inside Dhaka' : 'Outside Dhaka', courier: null, trackingNumber: null,
    subtotalMinor: sub, discountMinor: 5000 * (i % 2), deliveryChargeMinor: i % 4 ? 6000 : 12000, platformFeeMinor: i % 3 ? 0 : 4200, totalMinor: sub - 5000 * (i % 2) + (i % 4 ? 6000 : 12000) + (i % 3 ? 0 : 4200),
    createdBy: null, creationChannel: null, originLocation: null, sourceUrl: null, items,
  };
}
const orders = Array.from({ length: 60 }, (_, i) => order(i + 1));
const measure = (t, size, bold) => Array.from(t).length * size * (bold ? 0.55 : 0.5);

for (const layout of Object.keys(LAYOUTS)) {
  const orientation = LAYOUTS[layout].defaultOrientation;
  const columns = resolveColumns(layout, undefined, { internal: false }).columns;
  const tableCols = layout === 'DETAILED' ? columns.filter((c) => c.scope === 'item') : columns;
  const model = { title: LAYOUTS[layout].label, layout, orientation, paper: 'A4', columns, widths: fitColumns(tableCols, usableWidth('A4', orientation)), orders, totals: computeTotals(orders), filterLines: ['Filters: Status: Confirmed  |  Platform: Daraz  |  Date: 01 Nov 2026 to 27 Nov 2026', 'Matching orders: 60', 'Sorted by: Date (newest first)'], generatedAt: new Date('2026-11-27T08:00:00Z'), generatedBy: 'Rafi Admin', groupItems: true, includeTotals: true, containsInternal: false, previewNote: null, matchingTotal: 60 };
  const rec = new RecordingCanvas(pageSize('A4', orientation), measure);
  await renderReport(rec, model);
  const doc = await PDFDocument.create();
  const reg = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = rec.pages.map((p) => doc.addPage([p.width, p.height]));
  for (const o of rec.ops) {
    const pg = pages[o.page]; const H = rec.pages[o.page].height;
    if (o.kind === 'rect') { const opt = { x: o.x, y: H - o.y - o.h, width: o.w, height: o.h }; if (o.fill) opt.color = hex(o.fill); if (o.stroke) { opt.borderColor = hex(o.stroke); opt.borderWidth = o.lineWidth; } pg.drawRectangle(opt); }
    else if (o.kind === 'line') pg.drawLine({ start: { x: o.x1, y: H - o.y1 }, end: { x: o.x2, y: H - o.y2 }, thickness: o.lineWidth, color: hex(o.stroke) });
    else if (o.kind === 'text') {
      const t = o.text.replace(/[^\x20-\x7E\xA0-\xFF\u2026]/g, '?').replace('\u2026', '...');
      const font = o.bold ? bold : reg;
      const left = o.x; // the recorded x is already the aligned text position
      pg.drawText(t, { x: left, y: H - o.y - o.size * 0.76, size: o.size, font, color: hex(o.color) });
    }
  }
  writeFileSync(`${OUT}/${layout.toLowerCase()}.pdf`, await doc.save());
  console.log(`${layout.toLowerCase()}.pdf pages=${rec.pages.length} violations=${rec.violations.length}`);
}
