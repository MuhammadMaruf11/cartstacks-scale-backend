/**
 * Rounds a money amount to 2 decimals (BDT paisa), half away from zero, after
 * removing binary-float noise (e.g. 1.005 * 100 = 100.49999999999999).
 *
 * P6: order totals were computed with raw JS floats and only rounded
 * implicitly when Prisma wrote them to DECIMAL(12,2). Each stored component
 * (discount, delivery, total) was therefore rounded independently, so a
 * percentage coupon producing e.g. 33.333… could leave
 * `subtotal - discount + delivery` differing from the stored `total` by
 * 0.01. Rounding each component explicitly, once, before it is persisted
 * keeps every stored figure (and the invoice snapshot built from them)
 * arithmetically consistent.
 *
 * Kept dependency-free (no Prisma import) so it is trivially unit-testable.
 */
export function roundMoney(value: number): number {
  if (!Number.isFinite(value)) return 0;
  // toPrecision(15) drops the float noise (100.49999999999999 -> 100.5)
  // before rounding; Number.EPSILON alone is far too small for that.
  const scaled =
    Math.round(Number((Math.abs(value) * 100).toPrecision(15))) / 100;
  return value < 0 ? -scaled : scaled;
}
