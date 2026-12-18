// MP15 final - one phone-comparison rule for coupon validation AND order creation.
// PURE (only imports the canonical key helper) so it runs under plain node/tsx tests.
import { orderPhoneKey } from '../orders/customer-history/customer-phone-key';

/**
 * Does the phone typed at checkout belong to the phone a customer-specific coupon is bound to?
 *
 * Both numbers are reduced to the canonical key used by Order History / the 15A unique index, so
 * "01712-345678", "+8801712345678", "8801712345678", "008801712345678" and "+880 01712345678" are the same phone.
 *
 * Fallback for values that do not normalise (fewer than 8 digits - legacy or mistyped data): the trimmed raw strings
 * must be identical, which is exactly the behaviour before canonical matching existed. A usable number is never
 * matched against an unusable one.
 */
export function couponPhoneMatches(couponPhone: unknown, typedPhone: unknown): boolean {
  const a = orderPhoneKey(couponPhone);
  const b = orderPhoneKey(typedPhone);
  if (a !== null && b !== null) return a === b;
  if (a !== null || b !== null) return false;
  return typeof couponPhone === 'string' && typeof typedPhone === 'string' && couponPhone.trim() !== '' && couponPhone.trim() === typedPhone.trim();
}
