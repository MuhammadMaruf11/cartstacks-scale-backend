/**
 * Shared helpers for the public-identity fields of Brands and Shops (Stores).
 * Both modules previously carried their own copy of `slugify`; this is the one
 * implementation they now share (Prompt 4.0).
 */

/** lowercase, a-z / 0-9 / single hyphens, no leading/trailing hyphen. */
export function toSlug(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

/** The exact shape `toSlug` produces — used to validate an admin-typed slug. */
export const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const SLUG_MAX_LENGTH = 140;

/**
 * Image fields hold either an https URL (Cloudinary / Media Center) or a
 * site-relative path. `next/image` on the storefront cannot render anything
 * else (plain http, data:, javascript: …), so it is rejected on write.
 */
export const IMAGE_URL_PATTERN = /^(https:\/\/[^\s]+|\/[^\s]*)$/;
export const IMAGE_URL_MESSAGE =
  'Image must be an https:// URL (or a site-relative path)';

/** Absolute http(s) URL — used for the optional canonical-URL override. */
export const HTTP_URL_PATTERN = /^https?:\/\/[^\s]+$/i;

/** Trim an optional text value; blank => null so the column is cleared. */
export function cleanText(v: string | undefined): string | null | undefined {
  if (v === undefined) return undefined;
  const t = v.trim();
  return t === '' ? null : t;
}

/** Trim, drop blanks, de-duplicate (case-insensitive), keep original casing. */
export function cleanKeywords(v: string[] | undefined): string[] | undefined {
  if (v === undefined) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of v) {
    const k = String(raw ?? '').trim();
    if (!k) continue;
    const key = k.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(k);
  }
  return out;
}
