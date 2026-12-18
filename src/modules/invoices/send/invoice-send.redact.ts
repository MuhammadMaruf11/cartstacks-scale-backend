/**
 * 12CF-Final - redaction of anything that can identify a customer or unlock a system out of an error text that is STORED
 * (invoice_deliveries.errorMessage), RETURNED (send results, delivery status, batch history) or EXPORTED (CSV reports).
 * Dependency free. SMTP servers and nodemailer routinely echo the recipient ("Recipient address rejected: <jane@example.com>"), the
 * envelope, the login and sometimes tokens, so the text is cleaned BEFORE it reaches the database and again whenever a row is read
 * (rows written by an earlier version may still hold an address).
 *
 * Kept for administrators: the error class, SMTP status codes (550, 5.1.1), host names, ports, the provider's wording.
 * Removed: e-mail addresses (also inside <...> and quotes), phone-number-like digit runs, credentials in URLs, Bearer / Basic tokens,
 * `password=...` style assignments, long token-like strings and the configured SMTP user / password.
 * The function is idempotent: redact(redact(x)) === redact(x).
 */
export const REDACTED_EMAIL = '[redacted-email]';
export const REDACTED_NUMBER = '[redacted-number]';
export const REDACTED_SECRET = '[redacted-secret]';
export const REDACTED_TOKEN = '[redacted-token]';

const EMAIL = /[^\s<>()[\]{}"',;:=\\/]+@[^\s<>()[\]{}"',;\\/]+/g;
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]*@/gi;
const BEARER = /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const ASSIGNMENT = /\b(pass(?:word|wd)?|pwd|secret|token|api[_-]?key|apikey|authorization|auth|credentials?|session|cookie)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi;
const LONG_TOKEN = /(?<![A-Za-z0-9])[A-Za-z0-9+/_-]{32,}={0,2}(?![A-Za-z0-9])/g;
const NUMBER_RUN = /\+?\d[\d\s().-]{7,}\d/g;
const DOTTED_QUAD = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const AUTH_BASE64 = /\b(AUTH\s+(?:LOGIN|PLAIN|CRAM-MD5|XOAUTH2)\s+)\S+/gi;

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Cleans one error text. `secrets` are literal values (SMTP user / password) removed wherever they appear. Max 300 characters. */
export function redactErrorText(input: unknown, secrets: Array<string | null | undefined> = [], max = 300): string {
  let s = String(input ?? '').replace(/[\u0000-\u001F\u007F]+/g, ' ');
  for (const secret of secrets) {
    const v = (secret ?? '').trim();
    if (v.length >= 3) s = s.replace(new RegExp(escapeRe(v), 'gi'), REDACTED_SECRET);
  }
  s = s
    .replace(URL_CREDENTIALS, '$1[redacted]@')
    .replace(AUTH_BASE64, `$1${REDACTED_SECRET}`)
    .replace(BEARER, `$1 ${REDACTED_SECRET}`)
    .replace(ASSIGNMENT, `$1$2${REDACTED_SECRET}`)
    .replace(EMAIL, REDACTED_EMAIL)
    .replace(NUMBER_RUN, (m) => {
      const digits = m.replace(/\D/g, '').length;
      return digits >= 9 && !DOTTED_QUAD.test(m.trim()) ? REDACTED_NUMBER : m;
    })
    .replace(LONG_TOKEN, (m) => (m.includes(REDACTED_EMAIL) ? m : REDACTED_TOKEN));
  return s.replace(/\s+/g, ' ').trim().slice(0, max);
}

/** A provider / system code is a short upper-case identifier (ECONNREFUSED, SMTP_550, REJECTED); anything else is not stored as a code. */
export function sanitizeErrorCode(code: unknown): string | null {
  if (code === null || code === undefined || code === '') return null;
  const c = String(code).trim();
  return /^[A-Za-z][A-Za-z0-9_]{0,59}$/.test(c) ? c : 'ERROR';
}
