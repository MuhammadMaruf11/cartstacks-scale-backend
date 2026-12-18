// EMAIL HTML SAFETY (FINAL V1 POLISH PASS, section 11) — order emails
// (order-email.processor.ts) interpolate customer/product/order values
// (customer name, product name snapshot, order number, address, variation
// labels) directly into small inline HTML strings. None of that is
// rendered through the product-description sanitizer (see
// description-sanitizer.util.ts, which is for rich admin-authored HTML, a
// different problem), so a customer name or address containing HTML/script
// characters would previously be interpolated as-is. This is a minimal,
// dependency-free escaper for that specific "plain text value inside an
// HTML template" case — it is not a substitute for
// sanitizeDescriptionHtml() where actual HTML content is allowed through.
export function escapeHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
