// 12CB: renders the three canvas templates from the test fixtures into sample PDFs, by replaying the layout's draw operations on
// pdf-lib pages. DEV TOOL: pdf-lib is not a backend dependency; point PDF_LIB at a pdf-lib install (default: /opt/npm-tools).
// Bengali lines are rasterised with HarfBuzz shaping (see print-samples-bn.py) because pdf-lib has no complex-script shaping;
// the production PDFKit canvas shapes Bengali natively. Run:  node --import ./scripts/lib/register-ts-resolver.mjs scripts/print-samples.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { PAPERS } from '../src/modules/print/templates/print-templates.util.ts';
import { recorder, view, label, referenceOrders, BN_NAME, BN_ADDRESS, LONG_ADDRESS } from '../test-fixtures/12cb/kit.mjs';
import { drawMarketplaceSummaries } from '../src/modules/print/pdf/marketplace-summary.layout.ts';
import { drawPackingChecklist } from '../src/modules/print/pdf/packing-checklist.layout.ts';
import { drawCourierLabels } from '../src/modules/print/pdf/courier-label.layout.ts';
import { buildPickingList } from '../src/modules/print/print-data.util.ts';

const require = createRequire(import.meta.url);
const { PDFDocument, StandardFonts, rgb } = require(process.env.PDF_LIB ?? '/opt/npm-tools/node_modules/pdf-lib');
const OUT = process.argv[2] ?? 'samples/12cb';
mkdirSync(OUT, { recursive: true });
mkdirSync('/tmp/12cb', { recursive: true });

const hex = (h) => { const n = parseInt(h.slice(1), 16); return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255); };
const BN = /[\u0980-\u09FF]/;

async function toPdf(rec, name) {
  const doc = await PDFDocument.create();
  const reg = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const pages = rec.pages.map((p) => doc.addPage([p.width, p.height]));
  // Bengali lines -> PNG via python
  const jobs = [];
  rec.ops.forEach((o, i) => { if (o.kind === 'text' && BN.test(o.text)) jobs.push({ i, text: o.text, size: o.size, bold: o.bold, color: o.color, path: `/tmp/12cb/${name}-${i}.png` }); });
  const shaped = new Map();
  if (jobs.length) {
    writeFileSync('/tmp/12cb/jobs.json', JSON.stringify(jobs));
    execFileSync('python3', ['scripts/print-samples-bn.py', '/tmp/12cb/jobs.json', '/tmp/12cb/out.json']);
    JSON.parse(readFileSync('/tmp/12cb/out.json', 'utf8')).forEach((r, k) => shaped.set(jobs[k].i, r));
  }
  const imgCache = new Map();
  for (let i = 0; i < rec.ops.length; i++) {
    const o = rec.ops[i];
    const pg = pages[o.page];
    const H = rec.pages[o.page].height;
    if (o.kind === 'rect') {
      const opt = { x: o.x, y: H - o.y - o.h, width: o.w, height: o.h };
      if (o.fill) opt.color = hex(o.fill);
      if (o.stroke) { opt.borderColor = hex(o.stroke); opt.borderWidth = o.lineWidth; }
      pg.drawRectangle(opt);
    } else if (o.kind === 'line') {
      pg.drawLine({ start: { x: o.x1, y: H - o.y1 }, end: { x: o.x2, y: H - o.y2 }, thickness: o.lineWidth, color: hex(o.stroke) });
    } else if (o.kind === 'text') {
      if (shaped.has(i)) {
        const s = shaped.get(i);
        const png = await doc.embedPng(readFileSync(s.path));
        const left = o.align === 'center' ? o.x + (o.w - Math.min(s.w, o.w)) / 2 : o.x;
        const scale = s.w > o.box + 0.5 ? o.box / s.w : 1;
        pg.drawImage(png, { x: left, y: H - o.y - s.h * scale + o.size * 0.12 * scale, width: s.w * scale, height: s.h * scale });
      } else {
        const t = o.text.replace(/[^\x20-\x7E\xA0-\xFF\u2026]/g, '?').replace('\u2026', '...');
        pg.drawText(t, { x: o.x, y: H - o.y - o.size * 0.76, size: o.size, font: o.bold ? bold : reg, color: hex(o.color) });
      }
    } else if (o.kind === 'image') {
      const img = o.__img;
      if (img) pg.drawImage(await (imgCache.get(img) ?? (imgCache.set(img, doc.embedPng(img)), imgCache.get(img))), { x: o.x, y: H - o.y - o.h, width: o.w, height: o.h });
    }
  }
  writeFileSync(`${OUT}/${name}.pdf`, await doc.save());
  console.log(`${name}.pdf  pages=${rec.pages.length}  violations=${rec.violations.length}`);
}

// synthetic product thumbnails (PNG) with different aspect ratios - generated once by python
execFileSync('python3', ['-c', `
from PIL import Image, ImageDraw
import json
specs=[('sq',200,200,(220,80,80)),('tall',150,240,(60,120,200)),('wide',300,170,(60,160,90)),('sq2',200,200,(200,160,40)),('wide2',320,120,(140,90,180))]
for n,w,h,c in specs:
    im=Image.new('RGB',(w,h),c); d=ImageDraw.Draw(im); d.rectangle([6,6,w-7,h-7],outline=(255,255,255),width=4); d.text((14,14),n+' '+str(w)+'x'+str(h),fill=(255,255,255)); im.save('/tmp/12cb/img-'+n+'.png')
`]);
const pngInfo = (n, w, h) => ({ buffer: readFileSync(`/tmp/12cb/img-${n}.png`), width: w, height: h, type: 'png' });
const THUMBS = [pngInfo('sq', 200, 200), pngInfo('tall', 150, 240), pngInfo('wide', 300, 170), pngInfo('sq2', 200, 200), pngInfo('wide2', 320, 120)];

// ---- marketplace summary
{
  const views = [
    view({ orderNumber: '689173069344385', platformOrderId: '689173069344385', discountCents: 1900, deliveryCents: 300, items: [{ name: 'Oem Standard Sport Braided Tennis Badminton Nylon Net - Durable And Reliable Net For Intense Gameplay', sku: '457789383_BD-2196862187', variation: 'Color Family:Random', unitPriceCents: 31800 }] }),
    view({ orderNumber: '690083962228679', customerName: 'ফাতেমা জান্নাত', phone: '01780319541', address: BN_ADDRESS, zone: 'Khilgaon Dokkhingao', method: 'COD', deliveryCents: 9000, items: [{ name: BN_NAME, sku: 'Digital_Tasbih_M2_Brown', variation: 'Colour:Brown', unitPriceCents: 4200 }] }),
    view({ orderNumber: '689151014438714', discountCents: 14400, deliveryCents: 4600, items: [{ name: 'Digital Electronic LCD Tasbih Finger Tally Counter Islamic Zikr Islam Muslim- Choose your Favourite Colour', sku: 'Digital_Tasbih_M2_Blue', variation: 'Colour:Blue', unitPriceCents: 5900 }, { name: 'Digital Electronic LCD Tasbih Finger Tally Counter', sku: 'Digital_Tasbih_M2_Yellow', variation: 'Colour:Yellow', unitPriceCents: 4300 }, { name: 'Digital Electronic LCD Tasbih Finger Tally Counter', sku: 'Digital_Tasbih_M2_Baby_Pink', variation: 'Colour:Baby Pink', unitPriceCents: 4200, quantity: 2 }] }),
    view({ orderNumber: 'BKB-2001', address: LONG_ADDRESS, items: Array.from({ length: 34 }, (_, i) => ({ name: `Sample product number ${i + 1} with a rather long descriptive marketplace title that wraps`, sku: `SKU-LONG-${String(i + 1).padStart(4, '0')}-ABCDEFG`, variation: i % 3 ? 'Color Family:Black, Size:EU:46' : null, unitPriceCents: 12345 + i * 1000, quantity: 1 + (i % 4) })), deliveryCents: 12000 }),
  ];
  for (const p of ['A4', 'A5']) { const c = recorder(PAPERS[p]); drawMarketplaceSummaries(c, views, {}); await toPdf(c, `marketplace-summary-${p}`); }
}
// ---- checklist (the reference selection: 37 orders, 32 rows) + images
{
  const list = buildPickingList(referenceOrders());
  const images = new Map();
  list.rows.forEach((r, i) => { if (i % 7 !== 3) images.set(r.imageUrl, THUMBS[i % THUMBS.length]); }); // some rows deliberately have no image
  for (const p of ['A4', 'A5']) {
    const c = recorder(PAPERS[p]); drawPackingChecklist(c, list, { printedAt: '2026-11-24T08:00:00.000Z', storeName: 'Game Store GS', images });
    c.ops.forEach((o) => { if (o.kind === 'image') { const m = THUMBS.find((t) => t.width === o.iw && t.height === o.ih); o.__img = m?.buffer; } });
    await toPdf(c, `packing-checklist-${p}`);
  }
}
// ---- labels (several data shapes on each size)
{
  const labels = [
    label({}),
    label({ orderNumber: 'BKB-1043', name: 'ফাতেমা জান্নাত', address: BN_ADDRESS, collectAmount: 139, routingCode: 'D-I08-004-02', weightKg: 0.1, totalQty: 1 }),
    label({ orderNumber: 'BKB-1044', collectAmount: 0, courierName: null, routingCode: null, serviceType: null, weightKg: null, barcodeKind: 'ORDER', barcodeValue: 'BKB-1044', qrValue: 'BKB-1044', zone: null }),
    label({ orderNumber: 'BKB-1045', address: LONG_ADDRESS, collectAmount: 2241, totalQty: 3, weightKg: 0.21 }),
    label({ orderNumber: 'BKB-1046', collectAmount: null, courierName: 'Pathao Courier Service Bangladesh', routingCode: '(B) | PFL-Sreepur-B12', serviceType: 'Collection Point' }),
  ];
  for (const p of ['LABEL_4X6', 'LABEL_100X150', 'A6', 'THERMAL_80', 'THERMAL_58']) { const c = recorder(PAPERS[p]); drawCourierLabels(c, labels); await toPdf(c, `courier-label-${p}`); }
}
