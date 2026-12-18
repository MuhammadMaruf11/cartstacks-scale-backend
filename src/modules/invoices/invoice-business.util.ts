// PHASE 12C-A-F2 - the business identity printed on every invoice (name, logo, address, contact, registration numbers).
//
// ONE pure resolver (no Nest / Prisma / PDFKit / fs), used by the PDF, the admin preview and the browser print, so they print
// the same data. Source order, field by field (first non-empty wins):
//   1. the admin's "Invoice Business Identity" setting      (site_settings key `invoice_business`)
//   2. the existing INVOICE_SELLER_* environment variables  (what invoices printed before this phase)
//   3. the existing Basic Information setting                (site_settings key `basic_information`)
//   4. a neutral "Store" label (address / phone / email / registrations are never invented)
// Settings are text only. The logo is an https URL on an allow-listed image host; the PDF fetches it server-side
// (see invoice-logo.util.ts), the browser loads the very same URL.

import type { InvoiceSeller } from '../../config/seller.config';

export const INVOICE_BUSINESS_SETTING_KEY = 'invoice_business';
export const BASIC_INFORMATION_SETTING_KEY = 'basic_information';
export const DEFAULT_BUSINESS_NAME = 'Store';
export const MAX_ADDRESS_LINES = 8;

export interface InvoiceRegistration {
  key: 'bin' | 'tin' | 'tradeLicense';
  label: string;
  value: string;
}

/** The resolved identity. `name`, `addressLines`, `phone`, `email` keep the shape the invoice always had. */
export interface InvoiceBusiness {
  name: string;
  legalName: string | null;
  addressLines: string[];
  phone: string | null;
  email: string | null;
  website: string | null;
  logoUrl: string | null;
  registrations: InvoiceRegistration[];
  footerNote: string | null;
}

/** What the admin saves (every field optional). */
export interface InvoiceBusinessInput {
  businessName?: unknown;
  legalName?: unknown;
  logoUrl?: unknown;
  showLogo?: unknown;
  address?: unknown;
  phone?: unknown;
  email?: unknown;
  website?: unknown;
  bin?: unknown;
  tin?: unknown;
  tradeLicenseNo?: unknown;
  footerNote?: unknown;
}

const LIMITS = { name: 120, legalName: 160, address: 600, addressLine: 200, phone: 40, email: 120, website: 200, reg: 40, footer: 240, url: 500 };

// control characters (keeps \n only where a caller opts in), bidi overrides (invoice spoofing); ZWJ / ZWNJ are kept - Bengali needs them
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069]/g;

export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const t = v.replace(CONTROL, '').replace(/[\t\u00A0 ]+/g, ' ').replace(/\n+/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

/** Splits a multi-line / "|"-separated address into at most MAX_ADDRESS_LINES clean lines. */
export function cleanAddressLines(v: unknown): string[] {
  if (typeof v !== 'string') return [];
  return v
    .replace(/\r\n?/g, '\n')
    .slice(0, LIMITS.address * 2)
    .split(/\n|\|/)
    .map((l) => cleanText(l, LIMITS.addressLine))
    .filter((l): l is string => !!l)
    .slice(0, MAX_ADDRESS_LINES);
}

const EMAIL_RE = /^[^\s@<>()]{1,64}@[^\s@<>()]+\.[^\s@<>()]{2,}$/;
const PHONE_RE = /^[+()\d][\d\s().+/,-]{3,38}$/;
const REG_RE = /^[A-Za-z0-9][A-Za-z0-9 ./_-]{0,39}$/;

/** http(s) URL without credentials; null otherwise. */
export function cleanHttpUrl(v: unknown, httpsOnly = false): string | null {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || t.length > LIMITS.url || /[\s<>"'`]/.test(t)) return null;
  try {
    const u = new URL(t);
    if (u.protocol !== 'https:' && (httpsOnly || u.protocol !== 'http:')) return null;
    if (u.username || u.password || !u.hostname) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** "bikubuy.com" / "https://bikubuy.com/x" -> a valid http(s) URL string, else null (other schemes are never accepted). */
export function websiteToUrl(v: string): string | null {
  const t = v.trim();
  if (/^[a-z][a-z0-9+.-]*:/i.test(t) && !/^https?:\/\//i.test(t)) return null;
  return cleanHttpUrl(/^https?:\/\//i.test(t) ? t : `https://${t}`);
}

/** Hosts the server may fetch the logo from (SSRF guard). Default: Cloudinary, where the admin upload puts it. */
export function allowedLogoHosts(env: Record<string, string | undefined> = process.env): string[] {
  const extra = (env.INVOICE_LOGO_ALLOWED_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  return ['res.cloudinary.com', ...extra];
}

export function isAllowedLogoUrl(url: string, env: Record<string, string | undefined> = process.env): boolean {
  const clean = cleanHttpUrl(url, true);
  if (!clean) return false;
  const host = new URL(clean).hostname.toLowerCase();
  return allowedLogoHosts(env).some((h) => (h.startsWith('*.') ? host.endsWith(h.slice(1)) : host === h));
}

/** Validates an admin save. Returns the normalised value to store, or the list of problems. Unknown keys are dropped. */
export function validateInvoiceBusinessInput(
  raw: unknown,
  env: Record<string, string | undefined> = process.env,
): { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  const text = (k: keyof InvoiceBusinessInput, max: number, label: string) => {
    const v = src[k];
    if (v === undefined || v === null || v === '') return;
    const c = cleanText(v, max + 1);
    if (!c) return;
    if (c.length > max) errors.push(`${label} must be at most ${max} characters`);
    else out[k] = c;
  };
  text('businessName', LIMITS.name, 'Business name');
  text('legalName', LIMITS.legalName, 'Legal name');
  text('footerNote', LIMITS.footer, 'Footer note');

  if (typeof src.address === 'string' && src.address.trim()) {
    if (src.address.length > LIMITS.address) errors.push(`Address must be at most ${LIMITS.address} characters`);
    else {
      const lines = cleanAddressLines(src.address);
      if (lines.length) out.address = lines.join('\n');
    }
  }
  const phone = cleanText(src.phone, LIMITS.phone);
  if (phone) PHONE_RE.test(phone) ? (out.phone = phone) : errors.push('Phone number is not valid');
  const email = cleanText(src.email, LIMITS.email);
  if (email) EMAIL_RE.test(email) ? (out.email = email) : errors.push('Email is not valid');
  if (typeof src.website === 'string' && src.website.trim()) {
    const w = src.website.trim();
    const url = websiteToUrl(w);
    url && w.length <= LIMITS.website ? (out.website = w) : errors.push('Website is not a valid http(s) address');
  }
  for (const [k, label] of [['bin', 'BIN'], ['tin', 'TIN'], ['tradeLicenseNo', 'Trade license no']] as const) {
    const v = cleanText(src[k], LIMITS.reg + 1);
    if (!v) continue;
    REG_RE.test(v) ? (out[k] = v) : errors.push(`${label} may only contain letters, digits, space and . / _ - (max ${LIMITS.reg})`);
  }
  if (typeof src.logoUrl === 'string' && src.logoUrl.trim()) {
    const u = cleanHttpUrl(src.logoUrl, true);
    if (!u) errors.push('Logo must be an https image address');
    else if (!isAllowedLogoUrl(u, env)) errors.push(`Logo host is not allowed (allowed: ${allowedLogoHosts(env).join(', ')})`);
    else out.logoUrl = u;
  }
  out.showLogo = src.showLogo === false ? false : true;
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const first = <T>(...c: Array<T | null | undefined>): T | null => c.find((x) => x !== null && x !== undefined) ?? null;

/**
 * Resolves the identity. `env` is the explicit INVOICE_SELLER_* block (undefined name = not set); `stored` and `basic` are the
 * raw site_settings values (or null). Never throws: a malformed stored value simply falls through to the next source.
 */
export function resolveInvoiceBusiness(args: {
  stored?: unknown;
  basic?: unknown;
  env?: Partial<InvoiceSeller> & { nameIsSet?: boolean };
  allowLogoHosts?: Record<string, string | undefined>;
}): InvoiceBusiness {
  const s = obj(args.stored);
  const b = obj(args.basic);
  const e = args.env ?? {};

  const storedLines = cleanAddressLines(s.address);
  const envLines = (e.addressLines ?? []).map((l) => cleanText(l, LIMITS.addressLine)).filter((l): l is string => !!l);
  const basicLines = cleanAddressLines(b.address);
  const addressLines = storedLines.length ? storedLines : envLines.length ? envLines : basicLines;

  const name = first(cleanText(s.businessName, LIMITS.name), e.nameIsSet ? cleanText(e.name, LIMITS.name) : null, cleanText(b.siteName, LIMITS.name)) ?? DEFAULT_BUSINESS_NAME;
  const phone = first(cleanText(s.phone, LIMITS.phone), cleanText(e.phone, LIMITS.phone), cleanText(b.phone, LIMITS.phone));
  const email = first(cleanText(s.email, LIMITS.email), cleanText(e.email, LIMITS.email), cleanText(b.supportEmail, LIMITS.email));
  const webRaw = first(cleanText(s.website, LIMITS.website), cleanText(b.websiteLink, LIMITS.website));
  const website = webRaw && websiteToUrl(webRaw) ? webRaw.replace(/^https?:\/\//i, '').replace(/\/$/, '') : null;

  const showLogo = s.showLogo !== false;
  const logoCandidate = first(cleanHttpUrl(s.logoUrl, true), cleanHttpUrl(b.headerLogo, true));
  const logoUrl = showLogo && logoCandidate && isAllowedLogoUrl(logoCandidate, args.allowLogoHosts ?? process.env) ? logoCandidate : null;

  const reg = (v: unknown) => {
    const c = cleanText(v, LIMITS.reg);
    return c && REG_RE.test(c) ? c : null;
  };
  const registrations: InvoiceRegistration[] = [];
  const bin = reg(s.bin);
  const tin = reg(s.tin);
  const tl = first(reg(s.tradeLicenseNo), reg(b.tradeLicenseNo));
  if (bin) registrations.push({ key: 'bin', label: 'BIN', value: bin });
  if (tin) registrations.push({ key: 'tin', label: 'TIN', value: tin });
  if (tl) registrations.push({ key: 'tradeLicense', label: 'Trade License No', value: tl });

  return {
    name,
    legalName: cleanText(s.legalName, LIMITS.legalName),
    addressLines,
    phone,
    email,
    website,
    logoUrl,
    registrations,
    footerNote: cleanText(s.footerNote, LIMITS.footer),
  };
}
