// Code 128 encoder (pure, dependency free). Returns the bar/space WIDTHS (in modules) of a symbol, starting
// with a bar, so a renderer can draw it with plain rectangles. Only real data is ever encoded by callers:
// this file never invents a value.
//
// Code set B covers printable ASCII (32-126). An all-digit value of even length >= 4 uses code set C (two
// digits per symbol -> a shorter, denser barcode). Anything outside printable ASCII (e.g. Bengali text) is
// refused with a thrown Error so the caller can print the human-readable text without a barcode instead of
// printing a barcode that scans as something else.

// Index = symbol value 0..105, then the STOP pattern (106). Each string is bar,space,bar,space,bar,space widths.
export const CODE128_PATTERNS: string[] = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312', '132212', '221213',
  '221312', '231212', '112232', '122132', '122231', '113222', '123122', '123221', '223211', '221132',
  '221231', '213212', '223112', '312131', '311222', '321122', '321221', '312212', '322112', '322211',
  '212123', '212321', '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121', '313121', '211331',
  '231131', '213113', '213311', '213131', '311123', '311321', '331121', '312113', '312311', '332111',
  '314111', '221411', '431111', '111224', '111422', '121124', '121421', '141122', '141221', '112214',
  '112412', '122114', '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112', '421211', '212141',
  '214121', '412121', '111143', '111341', '131141', '114113', '114311', '411113', '411311', '113141',
  '114131', '311141', '411131', '211412', '211214', '211232',
  '2331112', // STOP (7 widths: ends with a closing bar)
];

const START_B = 104;
const START_C = 105;
const STOP = 106;

/** True when `text` can be encoded (non-empty printable ASCII). */
export function isCode128Encodable(text: string): boolean {
  if (typeof text !== 'string' || text.length === 0) return false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c > 126) return false;
  }
  return true;
}

/** Symbol values (start, data..., checksum, stop) for `text`. Throws when the text is not encodable. */
export function code128Symbols(text: string): number[] {
  if (!isCode128Encodable(text)) throw new Error('Code 128: text must be non-empty printable ASCII');
  const useC = /^\d+$/.test(text) && text.length >= 4 && text.length % 2 === 0;
  const values: number[] = [useC ? START_C : START_B];
  if (useC) {
    for (let i = 0; i < text.length; i += 2) values.push(Number(text.slice(i, i + 2)));
  } else {
    for (let i = 0; i < text.length; i++) values.push(text.charCodeAt(i) - 32);
  }
  let sum = values[0];
  for (let i = 1; i < values.length; i++) sum += values[i] * i;
  values.push(sum % 103);
  values.push(STOP);
  return values;
}

/** Bar/space widths in modules, first element is a bar. Does NOT include the quiet zones. */
export function encodeCode128(text: string): number[] {
  const widths: number[] = [];
  for (const v of code128Symbols(text)) {
    for (const ch of CODE128_PATTERNS[v]) widths.push(Number(ch));
  }
  return widths;
}

/** Total width in modules of the encoded symbol (quiet zones excluded). */
export function code128ModuleCount(text: string): number {
  return encodeCode128(text).reduce((a, b) => a + b, 0);
}
