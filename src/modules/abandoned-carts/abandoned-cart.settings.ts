// Abandoned-cart recovery settings: defaults, safe limits and validation. PURE (no framework, no database).
// Stored as ONE JSON value under the existing SiteSetting key below. Every reader goes through normalizeSettings(),
// so a hand-edited or stale row can never put an out-of-range value into the scheduler.

export const ABANDONED_CART_SETTINGS_KEY = 'abandoned_cart_settings';

export interface AbandonedCartSettings {
  /** master switch. OFF by default: turning it on is an explicit owner decision (it sends e-mail to customers). */
  enabled: boolean;
  /** minutes without any cart change before a cart counts as abandoned */
  inactivityMinutes: number;
  /** minutes after abandonment before the FIRST recovery e-mail */
  firstEmailDelayMinutes: number;
  /** maximum recovery e-mails per abandoned cart (automatic + manual together) */
  maxEmails: number;
  /** minutes between a sent e-mail and the next automatic one */
  followUpIntervalMinutes: number;
  /** days a recovery link stays valid */
  tokenExpiryDays: number;
}

export const DEFAULT_SETTINGS: AbandonedCartSettings = {
  enabled: false,
  inactivityMinutes: 60,
  firstEmailDelayMinutes: 60,
  maxEmails: 2,
  followUpIntervalMinutes: 24 * 60,
  tokenExpiryDays: 7,
};

type NumKey = Exclude<keyof AbandonedCartSettings, 'enabled'>;

export const SETTING_LIMITS: Record<NumKey, { min: number; max: number; label: string }> = {
  inactivityMinutes: { min: 15, max: 7 * 24 * 60, label: 'Inactivity threshold (minutes)' },
  firstEmailDelayMinutes: { min: 0, max: 7 * 24 * 60, label: 'First e-mail delay (minutes)' },
  maxEmails: { min: 1, max: 5, label: 'Maximum e-mails per cart' },
  followUpIntervalMinutes: { min: 60, max: 14 * 24 * 60, label: 'Follow-up interval (minutes)' },
  tokenExpiryDays: { min: 1, max: 30, label: 'Recovery link expiry (days)' },
};

const NUM_KEYS = Object.keys(SETTING_LIMITS) as NumKey[];

/** Lenient read: anything missing/invalid falls back to the default, anything out of range is clamped. Never throws. */
export function normalizeSettings(raw: unknown): AbandonedCartSettings {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: AbandonedCartSettings = { ...DEFAULT_SETTINGS };
  out.enabled = src.enabled === true;
  for (const k of NUM_KEYS) {
    const v = src[k];
    if (typeof v === 'number' && Number.isFinite(v)) {
      const { min, max } = SETTING_LIMITS[k];
      out[k] = Math.min(max, Math.max(min, Math.round(v)));
    }
  }
  return out;
}

export interface SettingsValidation {
  ok: boolean;
  errors: string[];
  value: AbandonedCartSettings;
}

/** Strict write validation: a request with an invalid value is REJECTED (not silently clamped). */
export function validateSettingsInput(raw: unknown, current: AbandonedCartSettings = DEFAULT_SETTINGS): SettingsValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Settings must be an object'], value: current };
  }
  const src = raw as Record<string, unknown>;
  const value: AbandonedCartSettings = { ...current };
  if ('enabled' in src) {
    if (typeof src.enabled !== 'boolean') errors.push('enabled must be true or false');
    else value.enabled = src.enabled;
  }
  for (const k of NUM_KEYS) {
    if (!(k in src)) continue;
    const v = src[k];
    const { min, max, label } = SETTING_LIMITS[k];
    if (typeof v !== 'number' || !Number.isInteger(v)) errors.push(`${label} must be a whole number`);
    else if (v < min || v > max) errors.push(`${label} must be between ${min} and ${max}`);
    else value[k] = v;
  }
  const unknown = Object.keys(src).filter((k) => k !== 'enabled' && !NUM_KEYS.includes(k as NumKey));
  if (unknown.length) errors.push(`Unknown setting(s): ${unknown.slice(0, 5).join(', ')}`);
  return { ok: errors.length === 0, errors, value: errors.length ? current : value };
}
