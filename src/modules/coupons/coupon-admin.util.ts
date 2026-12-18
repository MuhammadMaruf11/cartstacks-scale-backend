// MP15B - pure helpers for the Admin Coupon list/detail (only a pure sibling import, so they run under plain node/tsx tests).
// `generatedPhoneKey` is internal and is NEVER part of an admin view; the raw phone number is replaced by a masked display value.

import { orderPhoneKey } from '../orders/customer-history/customer-phone-key';

/** Code prefix of system-generated post-order coupons (see CustomerCouponService). Reserved: admins cannot use it. */
export const GENERATED_CODE_PREFIX = 'THANKYOU-';

export type CouponStatus = 'ACTIVE' | 'USED' | 'EXPIRED' | 'UPCOMING' | 'INACTIVE';
export const COUPON_STATUSES: readonly CouponStatus[] = ['ACTIVE', 'USED', 'EXPIRED', 'UPCOMING', 'INACTIVE'];
export type CouponSource = 'generated' | 'manual';
export const COUPON_SOURCES: readonly CouponSource[] = ['generated', 'manual'];

/**
 * Same definition the 15A migration back-fill uses: a coupon is system-generated when it has a phone number AND
 * (a source order OR a THANKYOU- code), or when it holds the protected phone key. (A key / source order alone is enough
 * because only the generator can set them - the admin DTO cannot.)
 */
export function isGeneratedCoupon(c: {
  generatedPhoneKey?: string | null;
  sourceOrderId?: string | null;
  phoneNumber?: string | null;
  code?: string | null;
}): boolean {
  if (c.generatedPhoneKey) return true;
  if (c.sourceOrderId) return true;
  return !!c.phoneNumber && String(c.code ?? '').toUpperCase().startsWith(GENERATED_CODE_PREFIX);
}

/**
 * Masked display of the owner's phone, built from the CANONICAL key (orderPhoneKey), so every equivalent Bangladesh
 * format - "01712-345678", "+8801712345678", "8801712345678", "008801712345678", "+880 01712345678" - shows the same
 * local number: "017******78" (first 3 + last 2 digits). Other countries mask their canonical digits the same way.
 * Not a usable number (fewer than 8 digits) -> "***"; nothing numeric at all -> null.
 */
export function maskPhone(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  if (!/[0-9]/.test(String(raw))) return null;
  const key = orderPhoneKey(raw);
  if (!key) return '***';
  const shown = /^8801[3-9][0-9]{8}$/.test(key) ? '0' + key.slice(3) : key;
  return shown.slice(0, 3) + '*'.repeat(shown.length - 5) + shown.slice(-2);
}

/** Same precedence as CustomerCouponService.findMine: USED > EXPIRED > INACTIVE > UPCOMING > ACTIVE. */
export function couponStatus(
  c: { isActive: boolean; startsAt?: Date | null; expiresAt?: Date | null; maxUses?: number | null; usedCount: number },
  now: Date = new Date(),
): CouponStatus {
  if (c.maxUses != null && c.usedCount >= c.maxUses) return 'USED';
  if (c.expiresAt && now > c.expiresAt) return 'EXPIRED';
  if (!c.isActive) return 'INACTIVE';
  if (c.startsAt && now < c.startsAt) return 'UPCOMING';
  return 'ACTIVE';
}

/**
 * The one shape admin endpoints return. Drops generatedPhoneKey, the raw phoneNumber, sourceOrderId and the sourceOrder relation; adds
 * isGenerated / source / status and the safe owner display fields (masked phone, customer name + order number of the order
 * that generated it).
 */
export function toAdminCouponView(row: any, now: Date = new Date()) {
  const { generatedPhoneKey, phoneNumber, sourceOrder, sourceOrderId, ...rest } = row;
  void generatedPhoneKey; void sourceOrderId;
  const generated = isGeneratedCoupon(row);
  return {
    ...rest,
    isGenerated: generated,
    source: generated ? 'GENERATED' : 'MANUAL',
    status: couponStatus(row, now),
    ownerPhoneMasked: generated ? maskPhone(phoneNumber) : null,
    ownerName: generated ? (sourceOrder?.customerName ?? null) : null,
    sourceOrderNumber: sourceOrder?.orderNumber ?? null,
  };
}
