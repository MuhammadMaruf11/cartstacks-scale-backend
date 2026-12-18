// MINI PHASE 05 - customer identity for the Order History link. PURE (no imports) so it runs under plain `node --test`.
//
// A customer is recognised by (a) the registered account on the order (customerId) or (b) the PHONE NUMBER, compared in a
// canonical form - never by name (two different people can share a name; one person can type their name two ways).
//
// orderPhoneKey() MUST stay byte-for-byte equivalent to the SQL function order_phone_key() created by migration
// 20270120010000_order_customer_phone_key (the database uses it, through an expression index, to find a customer's orders).
// The parity test (customer-history.test.mjs) and the PostgreSQL check (scripts/test-customer-order-history.sql) lock that.

/** A canonical phone key needs at least this many digits; anything shorter is not a usable identity (and never matches). */
export const PHONE_KEY_MIN_DIGITS = 8;

/**
 * Canonical key of a phone number as typed on an order:
 *   "01712-345678", "+880 1712 345678", "8801712345678", "008801712345678", "+880 01712345678"  ->  "8801712345678"
 * Only digits are kept; a local Bangladeshi mobile (01[3-9]xxxxxxxx) gets the 88 country prefix; a leading 00 (international
 * dialling prefix) and a stray trunk 0 after +880 are dropped. Other countries keep their digits unchanged.
 * Returns null when fewer than 8 digits remain (not a real number) - such an order is never matched by phone.
 */
export function orderPhoneKey(raw: unknown): string | null {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  let d = String(raw).replace(/[^0-9]/g, '');
  if (/^01[3-9][0-9]{8}$/.test(d)) d = '88' + d;
  else if (/^88001[3-9][0-9]{8}$/.test(d)) d = '880' + d.slice(4);
  else d = d.replace(/^00/, '');
  return d.length >= PHONE_KEY_MIN_DIGITS ? d : null;
}

/** Same person? Both numbers must be usable and canonically equal. */
export function samePhone(a: unknown, b: unknown): boolean {
  const ka = orderPhoneKey(a);
  return ka !== null && ka === orderPhoneKey(b);
}
