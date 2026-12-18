// MINI PHASE 00E4: Google -> customer profile sync rules (pure; unit-tested with no Nest/Prisma).
// Uses ONLY the existing columns users.name / users.image (00E1). Google image URLs stay external: nothing is downloaded or
// re-uploaded. A customer-uploaded image (Cloudinary, 00E1/00E2) is never replaced.

export interface GoogleProfileExtras {
  /** Google's `name` claim when present and usable, else null (the e-mail-derived fallback is NOT a Google name). */
  name: string | null;
  /** Google's `picture` claim when it is a safe external image URL, else null. */
  picture: string | null;
}

const MAX_URL = 2048;
const GOOGLE_IMAGE_HOST = /(^|\.)googleusercontent\.com$/i;

/** https URL on Google's image CDN only (Google serves ID-token pictures from *.googleusercontent.com); anything else -> null. */
export function sanitizeGooglePicture(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s.length > MAX_URL) return null;
  try {
    const u = new URL(s);
    if (u.protocol !== 'https:' || u.username || u.password || !GOOGLE_IMAGE_HOST.test(u.hostname)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/** True when a stored image URL is itself a Google-hosted picture (i.e. NOT something the customer uploaded). */
export function isGoogleHostedImage(url: string | null | undefined): boolean {
  return sanitizeGooglePicture(url) !== null;
}

export function extractGoogleProfileExtras(claims: Record<string, unknown> | null | undefined): GoogleProfileExtras {
  const rawName = typeof claims?.name === 'string' ? claims.name.replace(/\s+/g, ' ').trim().slice(0, 100) : '';
  return { name: rawName.length >= 2 ? rawName : null, picture: sanitizeGooglePicture(claims?.picture) };
}

export interface GoogleSyncPlan {
  /** New value for users.name, only when the stored name is blank and Google has one. */
  name?: string;
  /** New value for users.image; only when there is none yet, or the stored one is itself a Google picture that changed. */
  image?: string;
}

/**
 * What to write for an EXISTING customer. Never overwrites: a non-blank name (the customer's own), or an image that is not a
 * Google-hosted URL (an uploaded one). Missing Google values change nothing.
 */
export function planGoogleProfileSync(
  user: { name?: string | null; image?: string | null },
  google: GoogleProfileExtras,
): GoogleSyncPlan {
  const plan: GoogleSyncPlan = {};
  if (google.name && !(user.name ?? '').trim()) plan.name = google.name;
  if (google.picture) {
    const current = (user.image ?? '').trim();
    if ((!current || isGoogleHostedImage(current)) && current !== google.picture) plan.image = google.picture;
  }
  return plan;
}
