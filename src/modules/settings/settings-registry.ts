/**
 * V1.1.0 Task 06 - classification of the setting keys that exist TODAY (no key is renamed, moved or removed).
 * Pure module (no Nest / Prisma imports).
 *
 *  - visibility 'public'  : readable WITHOUT authentication through GET /settings/public/:key. This is the single source of the
 *                           public allowlist (SettingsService used to hold the same 14 keys inline); a regression test pins the list.
 *  - visibility 'admin'   : Admin / Super Admin only (everything not listed here is admin-only too).
 *  - sensitive            : the value may hold credentials. Its value is NEVER written to audit rows (field names only).
 *  - auditValues          : small, non-secret, business-impacting value: before/after are stored in the audit row
 *                           (the Task 04 redaction still runs on top).
 *  - audit:false          : not audited (autosaved drafts would flood the history).
 *  - publicFields         : the public route serves ONLY these top-level fields (enforces a documented "holds nothing else" contract).
 *  - owner                : a dedicated module normalises / validates the value on read; the generic API does not (documented risk).
 */
export type SettingGroup = 'storefront' | 'business' | 'operational' | 'integration' | 'unclassified';

export interface SettingMeta {
  group: SettingGroup;
  visibility: 'public' | 'admin';
  sensitive: boolean;
  auditValues?: boolean;
  audit?: boolean;
  publicFields?: readonly string[];
  owner?: string;
}

export const SETTING_REGISTRY: Readonly<Record<string, SettingMeta>> = {
  // ---- public storefront settings ----
  basic_information: { group: 'storefront', visibility: 'public', sensitive: false },
  seo_setup: { group: 'storefront', visibility: 'public', sensitive: false },
  social_media_link: { group: 'storefront', visibility: 'public', sensitive: false },
  header_setup: { group: 'storefront', visibility: 'public', sensitive: false },
  footer_setup: { group: 'storefront', visibility: 'public', sensitive: false },
  about_setup: { group: 'storefront', visibility: 'public', sensitive: false },
  product_sections: { group: 'storefront', visibility: 'public', sensitive: false },
  homepage_layout: { group: 'storefront', visibility: 'public', sensitive: false, owner: 'settings (homepage-layout.util)' },
  theme_colors: { group: 'storefront', visibility: 'public', sensitive: false, auditValues: true, owner: 'settings (validateThemeColors)' },
  cookies_agreement: { group: 'storefront', visibility: 'public', sensitive: false },
  // admin-supplied script/markup rendered on the storefront by design: names only in the audit row
  custom_script: { group: 'storefront', visibility: 'public', sensitive: true },
  // public halves of settings whose private half is admin-only
  tracking_public: { group: 'integration', visibility: 'public', sensitive: false },
  payment_methods_public: { group: 'integration', visibility: 'public', sensitive: false },
  // read by the storefront tracker; documented as exactly { enabled, sessionTimeoutMinutes }
  visitor_tracking: {
    group: 'operational', visibility: 'public', sensitive: false, auditValues: true,
    publicFields: ['enabled', 'sessionTimeoutMinutes'], owner: 'analytics/visitor-tracking (normalizeTrackingSettings)',
  },

  // ---- admin-only keys ----
  homepage_layout_draft: { group: 'storefront', visibility: 'admin', sensitive: false, audit: false, owner: 'settings (homepage-layout.util)' },
  invoice_business: { group: 'business', visibility: 'admin', sensitive: false, owner: 'invoices (validateInvoiceBusinessInput)' },
  duplicate_order_block: { group: 'business', visibility: 'admin', sensitive: false, auditValues: true, owner: 'orders.service (enforceDuplicateOrderBlock)' },
  platform_fee: { group: 'business', visibility: 'admin', sensitive: false, auditValues: true, owner: 'orders (platform-fee.util defines the key; no reader found in this codebase)' },
  platform_fee_refund_policy: { group: 'business', visibility: 'admin', sensitive: false, auditValues: true, owner: 'payments (resolveRefundPolicy)' },
  order_numbering: { group: 'business', visibility: 'admin', sensitive: false, auditValues: true, owner: 'orders/numbering (globalPrefix)' },
  order_offloading: { group: 'operational', visibility: 'admin', sensitive: false, owner: 'order-offloading' },
  incomplete_checkout_settings: { group: 'operational', visibility: 'admin', sensitive: false, owner: 'incomplete-checkouts' },
  abandoned_cart_settings: { group: 'operational', visibility: 'admin', sensitive: false, owner: 'abandoned-carts' },
  // credentials live here: never audited by value, never public
  payment_gateway: { group: 'integration', visibility: 'admin', sensitive: true },
  ecommerce_tracking: { group: 'integration', visibility: 'admin', sensitive: true },
};

/** Unknown keys: admin-only, treated as sensitive (conservative: audit records field names only). */
export const UNCLASSIFIED: SettingMeta = { group: 'unclassified', visibility: 'admin', sensitive: true };

export const settingMeta = (key: string): SettingMeta =>
  Object.prototype.hasOwnProperty.call(SETTING_REGISTRY, key) ? SETTING_REGISTRY[key] : UNCLASSIFIED;

/** The unauthenticated allowlist - derived from the registry (same 14 keys as before Task 06). */
export const PUBLIC_SETTING_KEYS: ReadonlySet<string> = new Set(
  Object.entries(SETTING_REGISTRY).filter(([, m]) => m.visibility === 'public').map(([k]) => k),
);

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Public view of a value: only `publicFields` when the key declares them; otherwise untouched. */
export function projectPublicValue(key: string, value: unknown): unknown {
  const fields = settingMeta(key).publicFields;
  if (!fields || !isPlain(value)) return value;
  const out: Record<string, unknown> = {};
  for (const f of fields) if (Object.prototype.hasOwnProperty.call(value, f)) out[f] = value[f];
  return out;
}

/**
 * Key shape accepted by POST /settings (writes). Every key the application uses today matches. Letters, digits and _ . : -
 * only; 1-100 chars; no leading separator. (Reads / updates / deletes of an already-stored key are not restricted.)
 */
export const SETTING_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;
export const isValidSettingKey = (key: unknown): key is string => typeof key === 'string' && SETTING_KEY_PATTERN.test(key);
