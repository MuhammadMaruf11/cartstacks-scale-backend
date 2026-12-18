export type ByteRange =
  | { kind: 'none' } // no (usable) Range header: serve the whole body with 200
  | { kind: 'partial'; start: number; end: number } // inclusive, serve 206
  | { kind: 'unsatisfiable' }; // valid syntax but outside the body: 416

/**
 * RFC 9110 single byte-range parsing for a body of `size` bytes.
 *  bytes=a-b | bytes=a- | bytes=-n   -> partial (end clamped to size-1)
 *  malformed header, other units, or several ranges -> none (ignored, full 200; allowed by the RFC)
 *  start >= size, or "-0"                           -> unsatisfiable (416)
 */
export function parseByteRange(
  header: string | undefined,
  size: number,
): ByteRange {
  if (!header) return { kind: 'none' };
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return { kind: 'none' }; // wrong unit, multi-range ("a-b,c-d") or garbage
  const [, a, b] = m;
  if (a === '' && b === '') return { kind: 'none' };
  if (size === 0) return { kind: 'unsatisfiable' };
  if (a === '') {
    const suffix = Number(b); // last n bytes
    if (suffix === 0) return { kind: 'unsatisfiable' };
    return {
      kind: 'partial',
      start: Math.max(0, size - suffix),
      end: size - 1,
    };
  }
  const start = Number(a);
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  if (
    !Number.isSafeInteger(start) ||
    (b !== '' && !Number.isSafeInteger(Number(b)))
  )
    return { kind: 'none' };
  if (b !== '' && Number(b) < start) return { kind: 'none' }; // syntactically invalid (last < first): ignore
  if (start >= size) return { kind: 'unsatisfiable' };
  return { kind: 'partial', start, end };
}
