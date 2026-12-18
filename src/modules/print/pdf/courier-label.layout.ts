import { drawLines, fitBlock, fitImage, fitLine, lineHeight } from './canvas';
import type { Canvas } from './canvas';
import { encodeCode128 } from '../codes/code128.util';
import { encodeQr } from '../codes/qr.util';
import { formatDhakaDate, formatTk } from '../print-data.util';
import type { LabelData } from '../print-data.util';

// PHASE 12CB - template COURIER_LABEL. One label per page, any label size (4x6 in, 100x150 mm, A6, 58 / 80 mm thermal, custom):
// every measurement is a fraction of the page, text is fitted (shrunk, then visibly cut with an ellipsis) - nothing is clipped.
//
// Grid, following the reference courier label:
//   [ order no | channel ]
//   [            CODE 128 barcode            ]   caption "Tracking Number: ..." (or "Order Number: ..." when no tracking exists)
//   [        routing code, printed large      ]   only when the courier provided one
//   [ courier logo/name | QR | reference / weight / COD / service ]
//   [ Recipient + name, address, area, phone ]
//   [ Shipper name, phone, address | Item Qty / order date ]
//
// Real data only: the tracking number, routing code, service type, consignment id and logo come from the order row / the courier
// integration and are left out when absent. The barcode always encodes the tracking number when the order has one (otherwise the
// order number, labelled as such), the QR the tracking URL / the same value. No value is generated.

const INK = '#000000';
const MUTED = '#4b5563';

function drawBars(c: Canvas, text: string, x: number, y: number, w: number, h: number): boolean {
  let widths: number[];
  try {
    widths = encodeCode128(text);
  } catch {
    return false;
  }
  const modules = widths.reduce((a, b) => a + b, 0);
  const mod = Math.min(1.8, w / (modules + 20));
  const total = modules * mod;
  let cx = x + (w - total) / 2;
  let bar = true;
  for (const wd of widths) {
    if (bar) c.rect(cx, y, wd * mod, h, { fill: INK });
    cx += wd * mod;
    bar = !bar;
  }
  return true;
}

function drawQrCode(c: Canvas, text: string, x: number, y: number, size: number): boolean {
  let m: boolean[][];
  try {
    m = encodeQr(text);
  } catch {
    return false;
  }
  const n = m.length;
  const cell = size / (n + 8);
  for (let r = 0; r < n; r++) for (let q = 0; q < n; q++) if (m[r][q]) c.rect(x + (q + 4) * cell, y + (r + 4) * cell, cell, cell, { fill: INK });
  return true;
}

const kgText = (kg: number | null) => (kg === null ? '-' : `${Number(kg.toFixed(3))} KG`);

export function drawCourierLabels(c: Canvas, labels: LabelData[]): void {
  labels.forEach((l, i) => {
    if (i > 0) c.addPage();
    drawLabel(c, l);
  });
}

function drawLabel(c: Canvas, l: LabelData): void {
  const W = c.pageWidth();
  const H = c.pageHeight();
  const compact = W < 235;
  const s = Math.min(Math.max(W / 288, 0.62), 1.35);
  const m = Math.max(5, W * 0.035);
  const lw = 1.1;
  const x0 = m;
  const w = W - 2 * m;
  const Hi = H - 2 * m;
  const pad = Math.max(2.5, 4 * s);
  const base = Math.min(Math.max(9 * s, 6), 11);
  let y = m;
  const box = (x: number, yy: number, ww: number, hh: number, fill?: string) => c.rect(x, yy, ww, hh, { stroke: INK, lineWidth: lw, fill });

  const hasRouting = !!l.courier.routingCode;
  const hTop = 0.055 * Hi;
  const hBar = 0.2 * Hi;
  const hRoute = hasRouting ? 0.075 * Hi : 0;
  const hGrid = (compact ? 0.22 : 0.2) * Hi;
  const hBottom = 0.15 * Hi;
  const hRecipient = Hi - hTop - hBar - hRoute - hGrid - hBottom;

  // ---------------------------------------------------------------- top strip
  const courier = l.courierName;
  if (compact) {
    box(x0, y, w, hTop);
    fitLine(c, `Order ${l.orderNumber}${courier ? `  |  ${courier}` : ''}`, x0 + pad, y + (hTop - lineHeight(base * 0.95)) / 2, w - 2 * pad, base * 0.95, 4.5, { bold: true, color: INK });
  } else {
    const lwid = w * 0.5;
    box(x0, y, lwid, hTop);
    box(x0 + lwid, y, w - lwid, hTop);
    fitLine(c, `Order ${l.orderNumber}`, x0 + pad, y + (hTop - lineHeight(base)) / 2, lwid - 2 * pad, base, 5, { bold: true, color: INK, align: 'center' });
    fitLine(c, l.channel ?? 'Online order', x0 + lwid + pad, y + (hTop - lineHeight(base)) / 2, w - lwid - 2 * pad, base, 5, { color: INK, align: 'center' });
  }
  y += hTop;

  // ---------------------------------------------------------------- barcode + caption
  const capSize = Math.min(Math.max(10 * s, 6), 12);
  const capH = lineHeight(capSize);
  const barH = Math.max(8, hBar - capH - 2 * pad);
  const drawn = drawBars(c, l.barcodeValue, x0 + pad, y + pad, w - 2 * pad, barH);
  const caption = `${l.barcodeKind === 'TRACKING' ? 'Tracking Number' : 'Order Number'}: ${l.barcodeValue}`;
  fitLine(c, caption, x0, y + pad + (drawn ? barH : 0) + 2, w, capSize, 5, { bold: true, color: INK, align: 'center' });
  y += hBar;

  // ---------------------------------------------------------------- routing code (courier data only)
  if (hasRouting) {
    fitLine(c, l.courier.routingCode as string, x0, y + (hRoute - lineHeight(Math.min(hRoute * 0.8, 22 * s))) / 2, w, Math.min(hRoute * 0.8, 22 * s), 8, { bold: true, color: INK, align: 'center' });
    y += hRoute;
  }

  // ---------------------------------------------------------------- grid: courier | QR | facts
  const gridTop = y;
  const courierW = compact ? 0 : w * 0.3;
  const qrW = compact ? w * 0.5 : w * 0.3;
  const factsW = w - courierW - qrW;
  const qrX = x0 + courierW;
  const factsX = qrX + qrW;
  box(x0, gridTop, w, hGrid);
  if (!compact) {
    c.line(qrX, gridTop, qrX, gridTop + hGrid, { stroke: INK, lineWidth: lw });
    const logo = l.courier.logo;
    if (logo && logo.width > 0 && logo.height > 0) {
      const f = fitImage(logo.width, logo.height, courierW - 2 * pad, hGrid - 2 * pad);
      c.image(logo, x0 + (courierW - f.width) / 2, gridTop + (hGrid - f.height) / 2, f.width, f.height);
    } else if (courier) {
      const b = fitBlock(c, courier, courierW - 2 * pad, hGrid - 2 * pad, base * 1.6, 6, true);
      const bh = b.lines.length * lineHeight(b.size);
      drawLines(c, b.lines, x0 + pad, gridTop + (hGrid - bh) / 2, { size: b.size, bold: true, color: INK, width: courierW - 2 * pad, align: 'center' });
    } else {
      fitLine(c, 'Courier not assigned', x0 + pad, gridTop + (hGrid - lineHeight(base * 0.9)) / 2, courierW - 2 * pad, base * 0.9, 4.5, { color: MUTED, align: 'center' });
    }
  }
  c.line(factsX, gridTop, factsX, gridTop + hGrid, { stroke: INK, lineWidth: lw });
  const qrSide = Math.min(qrW - 2, hGrid - 2);
  drawQrCode(c, l.qrValue, qrX + (qrW - qrSide) / 2, gridTop + (hGrid - qrSide) / 2, qrSide);

  const cellH = hGrid / 4;
  const ref = l.courier.consignmentId ?? l.channelOrderId ?? l.orderNumber;
  const cod = l.collectAmount;
  const service = l.courier.serviceType ?? l.paymentMethod ?? '-';
  const cells: Array<() => void> = [
    () => fitLine(c, ref, factsX + pad, gridTop + 0 * cellH + (cellH - lineHeight(base)) / 2, factsW - 2 * pad, base, 4.5, { bold: true, color: INK, align: 'center' }),
    () => fitLine(c, kgText(l.weightKg), factsX + pad, gridTop + 1 * cellH + (cellH - lineHeight(base)) / 2, factsW - 2 * pad, base, 4.5, { color: INK, align: 'center' }),
    () => {
      const top = gridTop + 2 * cellH;
      if (cod === null) {
        fitLine(c, 'COD: not recorded', factsX + pad, top + (cellH - lineHeight(base * 0.9)) / 2, factsW - 2 * pad, base * 0.9, 4.5, { color: INK, align: 'center' });
      } else {
        const label = cod > 0 ? 'COD' : 'Non-COD';
        const half = (factsW - 2 * pad) * 0.4;
        fitLine(c, label, factsX + pad, top + (cellH - lineHeight(base * 0.85)) / 2, half, base * 0.85, 4.5, { color: INK });
        fitLine(c, formatTk(cod), factsX + pad + half, top + (cellH - lineHeight(base * 1.25)) / 2, factsW - 2 * pad - half, base * 1.25, 4.5, { bold: true, color: INK, align: 'right' });
      }
    },
    () => fitLine(c, service, factsX + pad, gridTop + 3 * cellH + (cellH - lineHeight(base * 0.95)) / 2, factsW - 2 * pad, base * 0.95, 4.5, { bold: true, color: INK, align: 'center' }),
  ];
  cells.forEach((draw, idx) => {
    if (idx > 0) c.line(factsX, gridTop + idx * cellH, x0 + w, gridTop + idx * cellH, { stroke: INK, lineWidth: lw });
    draw();
  });
  y = gridTop + hGrid;

  // ---------------------------------------------------------------- recipient
  box(x0, y, w, hRecipient);
  const nameSize = Math.min(Math.max(10 * s, 6), 12);
  const lblW = c.measure('Recipient', nameSize, true) + 5;
  c.text('Recipient', x0 + pad, y + pad - 1, { size: nameSize, bold: true, color: INK, width: lblW });
  fitLine(c, l.recipient.name, x0 + pad + lblW, y + pad - 1, w - 2 * pad - lblW, nameSize, 6, { color: INK });
  const phoneSize = Math.min(Math.max(10 * s, 6), 12);
  const phoneY = y + hRecipient - pad - lineHeight(phoneSize);
  fitLine(c, `Phone: ${l.recipient.phone}`, x0 + pad, phoneY, w - 2 * pad, phoneSize, 5, { bold: true, color: INK });
  let areaH = 0;
  if (l.recipient.zone) {
    areaH = lineHeight(base * 0.95);
    fitLine(c, `Area: ${l.recipient.zone}`, x0 + pad, phoneY - areaH, w - 2 * pad, base * 0.95, 5, { bold: true, color: INK });
  }
  const addrTop = y + pad - 1 + lineHeight(nameSize) + 2;
  const addrMax = Math.max(lineHeight(5), phoneY - areaH - addrTop - 2);
  const addr = fitBlock(c, l.recipient.address, w - 2 * pad, addrMax, Math.min(Math.max(10.5 * s, 6.5), 12), 5);
  drawLines(c, addr.lines, x0 + pad, addrTop, { size: addr.size, color: INK, width: w - 2 * pad });
  y += hRecipient;

  // ---------------------------------------------------------------- sender + qty / date
  const leftW = w * (compact ? 0.62 : 0.64);
  box(x0, y, leftW, hBottom);
  box(x0 + leftW, y, w - leftW, hBottom);
  const sSize = Math.min(Math.max(8.5 * s, 5.5), 10.5);
  let sy = y + pad - 1;
  fitLine(c, `Shipper Name: ${l.sender.name}`, x0 + pad, sy, leftW - 2 * pad, sSize, 4.5, { bold: true, color: INK });
  sy += lineHeight(sSize);
  if (l.sender.phone) {
    fitLine(c, `Phone: ${l.sender.phone}`, x0 + pad, sy, leftW - 2 * pad, sSize, 4.5, { color: INK });
    sy += lineHeight(sSize);
  }
  const sAddr = l.sender.addressLines.filter(Boolean).join(', ');
  if (sAddr) {
    const room = y + hBottom - pad - sy;
    if (room >= lineHeight(4.5)) {
      const b = fitBlock(c, sAddr, leftW - 2 * pad, room, sSize, 4.5);
      drawLines(c, b.lines, x0 + pad, sy, { size: b.size, color: INK, width: leftW - 2 * pad });
    }
  }
  const rx = x0 + leftW;
  const rw = w - leftW;
  c.line(rx, y + hBottom / 2, rx + rw, y + hBottom / 2, { stroke: INK, lineWidth: lw });
  fitLine(c, `Item Qty: ${l.totalQty}`, rx + pad, y + (hBottom / 2 - lineHeight(base * 1.1)) / 2, rw - 2 * pad, base * 1.1, 4.5, { bold: true, color: INK, align: 'center' });
  fitLine(c, `Date: ${formatDhakaDate(l.orderDate)}`, rx + pad, y + hBottom / 2 + (hBottom / 2 - lineHeight(base)) / 2, rw - 2 * pad, base, 4.5, { color: INK, align: 'center' });
}
