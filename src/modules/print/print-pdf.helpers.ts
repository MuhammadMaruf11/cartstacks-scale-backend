import * as fs from 'fs';
import * as path from 'path';
import { encodeCode128 } from './codes/code128.util';
import { encodeQr } from './codes/qr.util';

// PHASE 12C-A - small drawing helpers shared by every printed document (invoice, picking checklist, shipping label).
// PDFKit's built-in fonts (Helvetica) cannot draw Bengali. If a Bengali font file is deployed, text that contains Bengali
// characters is drawn with it; if not, the text is drawn as before (the app never fails because a font is missing).
//
//   <working dir>/assets/fonts/NotoSansBengali-Regular.ttf   (and optionally NotoSansBengali-Bold.ttf), else the bundled FreeSans.ttf
//   or set PRINT_FONT_BENGALI_PATH / PRINT_FONT_BENGALI_BOLD_PATH to explicit files.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = any; // PDFKit.PDFDocument (kept loose: the helpers only use long-standing PDFKit calls)

const BENGALI = /[ঀ-৿]/;
const REG = 'BikubuyBengali';
const BOLD = 'BikubuyBengaliBold';

// 12C-A-F2: a Bengali-capable font IS shipped now (assets/fonts/FreeSans*.ttf, GNU FreeFont, GPL + font exception - see
// assets/fonts/README.md). Order: explicit env path, Noto Sans Bengali if the owner deploys it, then the bundled FreeSans.
// Both the working directory and the compiled-file location are searched so it is found under `nest start`, `node dist/...` and Docker.
function fontPath(envKey: string, file: string, bundled: string): string | null {
  const dirs = [path.join(process.cwd(), 'assets', 'fonts'), path.join(__dirname, '..', '..', '..', 'assets', 'fonts'), path.join(__dirname, '..', '..', '..', '..', 'assets', 'fonts')];
  const candidates = [process.env[envKey], ...dirs.map((d) => path.join(d, file)), ...dirs.map((d) => path.join(d, bundled))];
  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** Registers the optional Bengali font(s) on this document. Safe to call once per document; never throws. */
export function registerPrintFonts(doc: Doc): void {
  try {
    const reg = fontPath('PRINT_FONT_BENGALI_PATH', 'NotoSansBengali-Regular.ttf', 'FreeSans.ttf');
    if (!reg) return;
    doc.registerFont(REG, reg);
    doc.__bengali = true;
    const bold = fontPath('PRINT_FONT_BENGALI_BOLD_PATH', 'NotoSansBengali-Bold.ttf', 'FreeSansBold.ttf');
    if (bold) doc.registerFont(BOLD, bold);
    doc.__bengaliBold = !!bold;
  } catch {
    doc.__bengali = false;
  }
}

/** Selects the font for `text`: Helvetica / Helvetica-Bold, or the Bengali font when the text needs it and it is deployed. */
export function useFont(doc: Doc, text: string, bold = false): void {
  if (doc.__bengali && BENGALI.test(text)) doc.font(bold && doc.__bengaliBold ? BOLD : REG);
  else doc.font(bold ? 'Helvetica-Bold' : 'Helvetica');
}

/** Collects a PDFKit document into a Buffer. Call before drawing; resolves after doc.end(). */
export function collectPdf(doc: Doc): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });
}

/**
 * Draws a Code 128 barcode (bars only) with its left edge at x, top at y. `width` is the total available width in points:
 * the module width is chosen so the symbol plus a 10-module quiet zone each side fits, never wider than `maxModule`.
 * Returns the module width used (0 and nothing drawn if the text cannot be encoded).
 */
export function drawCode128(doc: Doc, text: string, x: number, y: number, width: number, height: number, maxModule = 1.8): number {
  let widths: number[];
  try {
    widths = encodeCode128(text);
  } catch {
    return 0;
  }
  const modules = widths.reduce((a, b) => a + b, 0);
  const module = Math.min(maxModule, width / (modules + 20));
  const total = modules * module;
  let cx = x + (width - total) / 2;
  let bar = true;
  doc.fillColor('#000000');
  for (const w of widths) {
    if (bar) doc.rect(cx, y, w * module, height).fill();
    cx += w * module;
    bar = !bar;
  }
  return module;
}

/** Draws a QR code in a size x size square at (x, y) with a 4-module quiet zone inside the square. Returns false if it does not fit. */
export function drawQr(doc: Doc, text: string, x: number, y: number, size: number): boolean {
  let matrix: boolean[][];
  try {
    matrix = encodeQr(text);
  } catch {
    return false;
  }
  const n = matrix.length;
  const cell = size / (n + 8);
  doc.fillColor('#000000');
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (matrix[r][c]) doc.rect(x + (c + 4) * cell, y + (r + 4) * cell, cell, cell).fill();
    }
  }
  return true;
}
