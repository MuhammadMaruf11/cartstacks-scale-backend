import { LINE } from './canvas';
import type { Canvas, CanvasImage, TextOpts } from './canvas';

// PHASE 12CB - a Canvas that only records. Used by the layout tests (and by the sample generator, which replays the records
// on a pdf-lib page). It enforces the layout contract while recording: every text line fits the box it was given and the page.

export type Op =
  | { kind: 'text'; page: number; text: string; x: number; y: number; w: number; h: number; size: number; bold: boolean; color: string; align: string; box: number }
  | { kind: 'rect'; page: number; x: number; y: number; w: number; h: number; fill?: string; stroke?: string; lineWidth: number }
  | { kind: 'line'; page: number; x1: number; y1: number; x2: number; y2: number; stroke: string; lineWidth: number }
  | { kind: 'image'; page: number; x: number; y: number; w: number; h: number; iw: number; ih: number };

export class RecordingCanvas implements Canvas {
  ops: Op[] = [];
  pages: Array<{ width: number; height: number }> = [];
  private cur = 0;
  violations: string[] = [];

  private readonly size: { width: number; height: number };
  private readonly measureFn: (text: string, size: number, bold: boolean) => number;
  private readonly opts: { sizeOfPage?: (index: number) => { width: number; height: number } };

  // explicit fields (no constructor parameter properties) so the file runs under plain node type-stripping
  constructor(
    size: { width: number; height: number },
    measureFn: (text: string, size: number, bold: boolean) => number,
    opts: { sizeOfPage?: (index: number) => { width: number; height: number } } = {},
  ) {
    this.size = size;
    this.measureFn = measureFn;
    this.opts = opts;
    this.addPage();
  }

  pageWidth() { return this.pages[this.cur].width; }
  pageHeight() { return this.pages[this.cur].height; }
  pageCount() { return this.pages.length; }
  addPage() {
    this.pages.push(this.opts.sizeOfPage ? this.opts.sizeOfPage(this.pages.length) : { ...this.size });
    this.cur = this.pages.length - 1;
  }
  switchPage(i: number) { this.cur = i; }
  measure(text: string, size: number, bold = false) { return this.measureFn(text, size, bold); }

  text(text: string, x: number, y: number, o: TextOpts) {
    const w = this.measure(text, o.size, !!o.bold);
    const box = o.width ?? w;
    const h = o.size * LINE;
    if (/[\r\n]/.test(text)) this.violations.push(`p${this.cur + 1}: text contains a line break: ${JSON.stringify(text.slice(0, 30))}`);
    if (w > box + 0.5) this.violations.push(`p${this.cur + 1}: "${text.slice(0, 40)}" is ${w.toFixed(1)}pt wide in a ${box.toFixed(1)}pt box`);
    const align = o.align ?? 'left';
    const left = align === 'left' ? x : align === 'center' ? x + (box - w) / 2 : x + box - w;
    const pg = this.pages[this.cur];
    if (left < -0.01 || left + w > pg.width + 0.01 || y < -0.01 || y + h > pg.height + 0.01) {
      this.violations.push(`p${this.cur + 1}: "${text.slice(0, 40)}" is outside the page (${left.toFixed(1)},${y.toFixed(1)} ${w.toFixed(1)}x${h.toFixed(1)})`);
    }
    this.ops.push({ kind: 'text', page: this.cur, text, x: left, y, w, h, size: o.size, bold: !!o.bold, color: o.color ?? '#000000', align, box });
  }
  rect(x: number, y: number, w: number, h: number, o: { fill?: string; stroke?: string; lineWidth?: number } = {}) {
    const pg = this.pages[this.cur];
    if (x < -0.01 || y < -0.01 || x + w > pg.width + 0.01 || y + h > pg.height + 0.01) {
      this.violations.push(`p${this.cur + 1}: rect outside the page (${x.toFixed(1)},${y.toFixed(1)} ${w.toFixed(1)}x${h.toFixed(1)})`);
    }
    this.ops.push({ kind: 'rect', page: this.cur, x, y, w, h, fill: o.fill, stroke: o.stroke, lineWidth: o.lineWidth ?? 0.6 });
  }
  line(x1: number, y1: number, x2: number, y2: number, o: { stroke?: string; lineWidth?: number } = {}) {
    this.ops.push({ kind: 'line', page: this.cur, x1, y1, x2, y2, stroke: o.stroke ?? '#000000', lineWidth: o.lineWidth ?? 0.6 });
  }
  image(img: CanvasImage, x: number, y: number, w: number, h: number) {
    const pg = this.pages[this.cur];
    if (x < -0.01 || y < -0.01 || x + w > pg.width + 0.01 || y + h > pg.height + 0.01) this.violations.push(`p${this.cur + 1}: image outside the page`);
    this.ops.push({ kind: 'image', page: this.cur, x, y, w, h, iw: img.width, ih: img.height });
  }

  // ---- helpers for assertions
  textsOn(page: number) { return this.ops.filter((o): o is Extract<Op, { kind: 'text' }> => o.kind === 'text' && o.page === page); }
  allText() { return this.ops.filter((o): o is Extract<Op, { kind: 'text' }> => o.kind === 'text').map((o) => o.text); }
  /** pages with no drawn content at all (a blank page). */
  blankPages() { return this.pages.map((_, i) => i).filter((i) => !this.ops.some((o) => o.page === i)); }
}
