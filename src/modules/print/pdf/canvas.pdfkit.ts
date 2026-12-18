import type { Canvas, CanvasImage, TextOpts } from './canvas';
import { useFont } from '../print-pdf.helpers';

// PHASE 12CB - the production Canvas: a thin adapter over a PDFKit document. All wrapping / fitting / pagination decisions are
// made in the layouts through measure(); this class only measures with the SAME font the text will be drawn with (Helvetica or the
// bundled Bengali font, chosen by useFont) and draws single lines with lineBreak:false, so PDFKit never re-wraps or adds a page.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = any; // PDFKit.PDFDocument

export class PdfKitCanvas implements Canvas {
  constructor(private readonly doc: Doc, private readonly onNewPage?: (doc: Doc) => void) {}

  pageWidth() { return this.doc.page.width; }
  pageHeight() { return this.doc.page.height; }
  pageCount() { return this.doc.bufferedPageRange().count; }
  addPage() {
    this.doc.addPage();
    this.onNewPage?.(this.doc);
  }
  switchPage(i: number) { this.doc.switchToPage(i); }
  measure(text: string, size: number, bold = false) {
    useFont(this.doc, text, bold);
    return this.doc.fontSize(size).widthOfString(text);
  }
  text(text: string, x: number, y: number, o: TextOpts) {
    useFont(this.doc, text, !!o.bold);
    const w = this.doc.fontSize(o.size).widthOfString(text);
    // The bottom margin is lifted while drawing so PDFKit can never decide a line "overflows" and start a new page itself.
    const m = this.doc.page.margins;
    const bottom = m.bottom;
    m.bottom = 0;
    this.doc.fillColor(o.color ?? '#000000').text(text, x, y, { width: Math.max(o.width ?? w, w) + 0.5, align: o.align ?? 'left', lineBreak: false });
    m.bottom = bottom;
  }
  rect(x: number, y: number, w: number, h: number, o: { fill?: string; stroke?: string; lineWidth?: number } = {}) {
    const d = this.doc;
    d.save();
    d.lineWidth(o.lineWidth ?? 0.6);
    d.rect(x, y, w, h);
    if (o.fill && o.stroke) d.fillAndStroke(o.fill, o.stroke);
    else if (o.fill) d.fill(o.fill);
    else d.stroke(o.stroke ?? '#000000');
    d.restore();
  }
  line(x1: number, y1: number, x2: number, y2: number, o: { stroke?: string; lineWidth?: number } = {}) {
    const d = this.doc;
    d.save();
    d.moveTo(x1, y1).lineTo(x2, y2).lineWidth(o.lineWidth ?? 0.6).strokeColor(o.stroke ?? '#000000').stroke();
    d.restore();
  }
  image(img: CanvasImage, x: number, y: number, w: number, h: number) {
    this.doc.image(img.buffer, x, y, { width: w, height: h });
  }
}
