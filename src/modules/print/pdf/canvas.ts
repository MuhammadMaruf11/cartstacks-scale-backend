// PHASE 12CB - the drawing surface every new template draws on. Kept free of `pdfkit` so the layouts can be run (and checked
// for overflow / clipping / blank pages) under plain Node with a recording surface; production uses PdfKitCanvas
// (canvas.pdfkit.ts), the sample PDFs use a pdf-lib surface.
//
// Rules the layouts follow, which is what makes "no clipped columns" checkable:
//  - text is only ever drawn as ONE line at a time, already wrapped / fitted by the helpers below against canvas.measure(),
//  - y is the TOP of the line box, line pitch is size * LINE,
//  - nothing is drawn outside the page; the recording surface asserts it.

export const LINE = 1.25;

export interface TextOpts {
  size: number;
  bold?: boolean;
  color?: string;
  align?: 'left' | 'center' | 'right';
  /** the box the line is aligned in (and must fit). Defaults to the measured width. */
  width?: number;
}

export interface CanvasImage {
  buffer: Buffer;
  width: number;
  height: number;
  type?: 'png' | 'jpeg';
}

export interface Canvas {
  pageWidth(): number;
  pageHeight(): number;
  pageCount(): number;
  addPage(): void;
  /** re-open page i (0-based) to add something to it (page numbers). */
  switchPage(i: number): void;
  measure(text: string, size: number, bold?: boolean): number;
  text(text: string, x: number, y: number, o: TextOpts): void;
  rect(x: number, y: number, w: number, h: number, o?: { fill?: string; stroke?: string; lineWidth?: number }): void;
  line(x1: number, y1: number, x2: number, y2: number, o?: { stroke?: string; lineWidth?: number }): void;
  image(img: CanvasImage, x: number, y: number, w: number, h: number): void;
}

export const lineHeight = (size: number) => size * LINE;

/** Splits `text` into lines no wider than maxWidth. Honours \n, breaks on spaces, and hard-splits a token (URL, long SKU, a Bengali run without spaces) that alone is too wide. */
export function wrapText(c: Pick<Canvas, 'measure'>, text: string, maxWidth: number, size: number, bold = false): string[] {
  const out: string[] = [];
  const fits = (s: string) => c.measure(s, size, bold) <= maxWidth + 0.001;
  for (const para of String(text ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const words = para.split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push('');
      continue;
    }
    let cur = '';
    const push = () => {
      if (cur) out.push(cur);
      cur = '';
    };
    for (const w of words) {
      const trial = cur ? `${cur} ${w}` : w;
      if (fits(trial)) {
        cur = trial;
        continue;
      }
      push();
      if (fits(w)) {
        cur = w;
        continue;
      }
      // hard split by code point (never in the middle of a surrogate pair); combining signs stay with their base letter.
      // A long token (SKU, URL) prefers to break just after - _ / . so it stays readable.
      let chunk = '';
      for (const ch of Array.from(w)) {
        const isMark = /\p{M}/u.test(ch) || ch === '\u200c' || ch === '\u200d';
        if (chunk && !isMark && !fits(chunk + ch)) {
          const cut = Math.max(chunk.lastIndexOf('-'), chunk.lastIndexOf('_'), chunk.lastIndexOf('/'), chunk.lastIndexOf('.'));
          if (cut >= Math.floor(chunk.length * 0.4) && cut < chunk.length - 1) {
            out.push(chunk.slice(0, cut + 1));
            chunk = chunk.slice(cut + 1) + ch;
          } else {
            out.push(chunk);
            chunk = ch;
          }
        } else chunk += ch;
      }
      cur = chunk;
    }
    push();
  }
  return out;
}

/** Height of `lines` lines at `size`. */
export const textHeight = (lines: number, size: number) => lines * lineHeight(size);

/** Draws pre-wrapped lines downwards from y; returns the y below the last line. */
export function drawLines(c: Canvas, lines: string[], x: number, y: number, o: TextOpts & { width: number }): number {
  let cy = y;
  for (const l of lines) {
    if (l) c.text(l, x, cy, o);
    cy += lineHeight(o.size);
  }
  return cy;
}

/** One line shrunk (down to minSize) to fit maxWidth; if it still does not fit it is cut with an ellipsis. Returns the size used. */
export function fitLine(c: Canvas, text: string, x: number, y: number, maxWidth: number, size: number, minSize: number, o: Omit<TextOpts, 'size' | 'width'> = {}): number {
  let s = size;
  const t = String(text ?? '');
  while (s > minSize && c.measure(t, s, o.bold) > maxWidth) s = Math.max(minSize, s - 0.25);
  let out = t;
  if (c.measure(out, s, o.bold) > maxWidth) {
    const chars = Array.from(t);
    while (chars.length > 1 && c.measure(`${chars.join('')}…`, s, o.bold) > maxWidth) chars.pop();
    out = `${chars.join('')}…`;
  }
  c.text(out, x, y, { ...o, size: s, width: maxWidth });
  return s;
}

/**
 * Wraps `text` into a box. Starts at `size` and shrinks (0.25 pt steps) until every line fits `maxHeight`; at `minSize`, if it
 * still does not fit, the last visible line ends with an ellipsis (so truncation is visible, never silent).
 */
export function fitBlock(c: Canvas, text: string, maxWidth: number, maxHeight: number, size: number, minSize: number, bold = false): { lines: string[]; size: number; truncated: boolean } {
  let s = size;
  let lines = wrapText(c, text, maxWidth, s, bold);
  while (textHeight(lines.length, s) > maxHeight && s > minSize) {
    s = Math.max(minSize, s - 0.25);
    lines = wrapText(c, text, maxWidth, s, bold);
  }
  const max = Math.max(1, Math.floor(maxHeight / lineHeight(s)));
  if (lines.length <= max) return { lines, size: s, truncated: false };
  const kept = lines.slice(0, max);
  const chars = Array.from(kept[max - 1]);
  while (chars.length > 0 && c.measure(`${chars.join('')}…`, s, bold) > maxWidth) chars.pop();
  kept[max - 1] = `${chars.join('')}…`;
  return { lines: kept, size: s, truncated: true };
}

/** Largest box with the image's aspect ratio that fits (w, h); images are never distorted and never enlarged past the box. */
export function fitImage(iw: number, ih: number, w: number, h: number): { width: number; height: number } {
  if (!(iw > 0) || !(ih > 0) || !(w > 0) || !(h > 0)) return { width: 0, height: 0 };
  const k = Math.min(w / iw, h / ih);
  return { width: iw * k, height: ih * k };
}

/** "Page 2 of 5" strips: call after the last page was added. `draw(i, total)` runs on page i. */
export function forEachPage(c: Canvas, draw: (index: number, total: number) => void): void {
  const total = c.pageCount();
  for (let i = 0; i < total; i++) {
    c.switchPage(i);
    draw(i, total);
  }
}
