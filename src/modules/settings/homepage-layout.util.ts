import { BadRequestException } from '@nestjs/common';

// Server-side shape check for the Homepage layout JSON stored under the two
// generic setting keys. The admin UI already sanitizes what it loads, but the
// settings API is generic, so without this any admin client could persist
// (and publish to the public storefront) arbitrary JSON.
export const HOME_LAYOUT_KEY = 'homepage_layout';
export const HOME_LAYOUT_DRAFT_KEY = 'homepage_layout_draft';
export const isHomeLayoutKey = (key: string) =>
  key === HOME_LAYOUT_KEY || key === HOME_LAYOUT_DRAFT_KEY;

// Keep in sync with HomeSectionType in the storefront (components/Home/layout/types.ts).
export const HOME_SECTION_TYPES = new Set([
  'hero', 'categories', 'flash-sale', 'campaign', 'best-selling', 'accessories',
  'product-section', 'top-rated', 'category-tabs', 'trust-strip', 'shop-showcase',
  'clearance', 'catalog-gateway', 'reviews', 'newsletter',
  'offers-coupons', 'daily-deals', 'seasonal-collection', 'trending', 'community',
]);

const MAX_SECTIONS = 60;
const MAX_SECTION_SETTINGS_BYTES = 32_000;
const MAX_LAYOUT_BYTES = 400_000;
const MAX_DEPTH = 8;
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const bad = (msg: string): never => {
  throw new BadRequestException(`Invalid Homepage layout: ${msg}`);
};
const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);

function checkDepth(v: unknown, depth = 0): void {
  if (depth > MAX_DEPTH) bad('settings are nested too deeply');
  if (Array.isArray(v)) v.forEach((x) => checkDepth(x, depth + 1));
  else if (isPlainObject(v)) Object.values(v).forEach((x) => checkDepth(x, depth + 1));
}

const PRODUCT_SOURCES = new Set(['new-collection', 'featured', 'best-selling', 'accessories', 'category', 'selected', 'auto', 'flash-sale']);
const PRODUCT_SORTS = new Set(['default', 'newest', 'price_asc', 'price_desc', 'name_asc']);
const MAX_ITEM_LIMIT = 60; // matches the storefront's per-section fetch ceiling
const MAX_PICKS = 100;

// Field-level rules for the settings that choose products / banners / shops / counts.
function checkSectionSettings(at: string, settings: Record<string, unknown>): void {
  for (const k of ['limit', 'maxBanners', 'maxTabs', 'chipCount'] as const) {
    const v = settings[k];
    if (v === undefined || v === null) continue;
    const min = k === 'chipCount' ? 0 : 1;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > MAX_ITEM_LIMIT) {
      bad(`${at}: ${k} must be a whole number from ${min} to ${MAX_ITEM_LIMIT}`);
    }
  }
  if (settings.source !== undefined && (typeof settings.source !== 'string' || !PRODUCT_SOURCES.has(settings.source))) {
    bad(`${at}: unknown product source`);
  }
  if (settings.sort !== undefined && (typeof settings.sort !== 'string' || !PRODUCT_SORTS.has(settings.sort))) {
    bad(`${at}: unknown sort order`);
  }
  for (const k of ['categoryId', 'parentCategoryId'] as const) {
    const v = settings[k];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > 64)) bad(`${at}: ${k} must be an id or empty`);
  }
  for (const k of ['products', 'shops', 'banners', 'coupons'] as const) {
    const v = settings[k];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length > MAX_PICKS) bad(`${at}: ${k} must be a list of at most ${MAX_PICKS}`);
    const ids = new Set<string>();
    for (const ref of v as unknown[]) {
      if (!isPlainObject(ref) || typeof ref.id !== 'string' || !ref.id || ref.id.length > 64) bad(`${at}: ${k} has an invalid entry`);
      const id = (ref as { id: string }).id;
      if (ids.has(id)) bad(`${at}: ${k} lists the same item twice`);
      ids.add(id);
    }
  }
}

const LINK_RE = /^(\/(?!\/)\S*|https?:\/\/\S+)$/i;
const IMAGE_RE = /^(https?:\/\/\S+|\/\S*)$/i;
const MAX_CARDS = 12;

// Optional schedule window, banner / link / card fields. Links and images are rendered by the
// storefront, so only http(s) and site-relative values are ever accepted.
function checkContentSettings(at: string, settings: Record<string, unknown>): void {
  const when: Record<string, number | null> = { startAt: null, endAt: null };
  for (const k of ['startAt', 'endAt'] as const) {
    const v = settings[k];
    if (v === undefined || v === null || v === '') continue;
    const t = typeof v === 'string' && v.length <= 40 ? Date.parse(v) : NaN;
    if (Number.isNaN(t)) bad(`${at}: ${k} must be a valid date and time`);
    when[k] = t;
  }
  if (when.startAt !== null && when.endAt !== null && when.endAt <= when.startAt) {
    bad(`${at}: endAt must be later than startAt`);
  }
  for (const k of ['title', 'subtitle', 'text', 'buttonLabel'] as const) {
    const v = settings[k];
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > 600)) bad(`${at}: ${k} must be text up to 600 characters`);
  }
  for (const k of ['bannerLink'] as const) {
    const v = settings[k];
    if (v === undefined || v === null || v === '') continue;
    if (typeof v !== 'string' || v.length > 500 || !LINK_RE.test(v.trim())) bad(`${at}: ${k} must be a site path or an http(s) link`);
  }
  const img = settings.bannerImage;
  if (img !== undefined && img !== null && img !== '' && (typeof img !== 'string' || img.length > 1000 || !IMAGE_RE.test(img))) {
    bad(`${at}: bannerImage must be an http(s) or site image URL`);
  }
  const cards = settings.cards;
  if (cards !== undefined) {
    if (!Array.isArray(cards) || cards.length > MAX_CARDS) bad(`${at}: cards must be a list of at most ${MAX_CARDS}`);
    for (const c of cards as unknown[]) {
      if (!isPlainObject(c) || typeof c.title !== 'string' || !c.title.trim() || c.title.length > 120) bad(`${at}: every card needs a title`);
      const card = c as Record<string, unknown>;
      for (const k of ['text', 'buttonLabel'] as const) {
        const v = card[k];
        if (v !== undefined && v !== null && (typeof v !== 'string' || v.length > 400)) bad(`${at}: card ${k} is too long`);
      }
      const link = card.link;
      if (link !== undefined && link !== null && link !== '' && (typeof link !== 'string' || link.length > 500 || !LINK_RE.test(link.trim()))) {
        bad(`${at}: a card link must be a site path or an http(s) link`);
      }
      const image = card.image;
      if (image !== undefined && image !== null && image !== '' && (typeof image !== 'string' || image.length > 1000 || !IMAGE_RE.test(image))) {
        bad(`${at}: a card image must be an http(s) or site image URL`);
      }
    }
  }
}

/** Throws 400 unless `raw` is a well-formed layout; returns it typed. */
export function validateHomepageLayout(raw: unknown): {
  revision: number;
  sections: { id: string; type: string; enabled: boolean; settings: Record<string, unknown> }[];
} {
  if (!isPlainObject(raw)) return bad('expected an object');
  if (raw.version !== 1) bad('version must be 1');
  const revision = raw.revision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0 || revision > 1_000_000_000) {
    return bad('revision must be a non-negative integer');
  }
  for (const k of ['updatedAt', 'publishedAt'] as const) {
    if (raw[k] !== undefined && (typeof raw[k] !== 'string' || (raw[k] as string).length > 40)) bad(`${k} must be a short string`);
  }
  if (!Array.isArray(raw.sections)) return bad('sections must be an array');
  if (raw.sections.length > MAX_SECTIONS) bad(`at most ${MAX_SECTIONS} sections are allowed`);
  if (JSON.stringify(raw).length > MAX_LAYOUT_BYTES) bad('layout is too large');

  const seen = new Set<string>();
  raw.sections.forEach((s: unknown, i: number) => {
    const at = `section ${i + 1}`;
    if (!isPlainObject(s)) return bad(`${at} must be an object`);
    if (typeof s.id !== 'string' || !ID_RE.test(s.id)) bad(`${at} has an invalid id`);
    if (seen.has(s.id as string)) bad(`${at} repeats id "${String(s.id)}"`);
    seen.add(s.id as string);
    if (typeof s.type !== 'string' || !HOME_SECTION_TYPES.has(s.type)) bad(`${at} has an unknown type`);
    if (typeof s.enabled !== 'boolean') bad(`${at}: enabled must be true or false`);
    if (!isPlainObject(s.settings)) return bad(`${at}: settings must be an object`);
    if (JSON.stringify(s.settings).length > MAX_SECTION_SETTINGS_BYTES) bad(`${at}: settings are too large`);
    checkDepth(s.settings);
    checkSectionSettings(at, s.settings as Record<string, unknown>);
    checkContentSettings(at, s.settings as Record<string, unknown>);
  });
  return raw as ReturnType<typeof validateHomepageLayout>;
}
