// Incomplete-checkout recovery settings: defaults, safe limits and validation. PURE (no framework, no database).
// Stored as ONE JSON value under the existing SiteSetting key below (own key: it never touches the Phase 10A settings).
// Every reader goes through normalizeSettings(), so a hand-edited or stale row can never put an out-of-range value into
// the scheduler.

export const INCOMPLETE_CHECKOUT_SETTINGS_KEY = 'incomplete_checkout_settings';

export interface IncompleteCheckoutSettings {
  /** master switch. OFF by default: nothing is tracked, scheduled or e-mailed until the owner turns it on. */
  enabled: boolean;
  /** minutes without any checkout activity before an attempt counts as incomplete (conservative default: 60) */
  inactivityMinutes: number;
  /** minutes after it became eligible before the FIRST recovery e-mail */
  firstEmailDelayMinutes: number;
  /** maximum recovery e-mails per attempt (automatic + manual together) */
  maxEmails: number;
  /**
   * cooldown in minutes: the minimum gap between two recovery e-mails of one attempt AND between two recovery e-mails to
   * the same recipient across different attempts (a customer who restarts checkout is not mailed again straight away)
   */
  cooldownMinutes: number;
  /** hours after the attempt started when it stops being recoverable (becomes EXPIRED) */
  attemptExpiryHours: number;
  /** days a recovery link stays valid */
  tokenExpiryDays: number;
}

export const DEFAULT_SETTINGS: IncompleteCheckoutSettings = {
  enabled: false,
  inactivityMinutes: 60,
  firstEmailDelayMinutes: 15,
  maxEmails: 2,
  cooldownMinutes: 24 * 60,
  attemptExpiryHours: 72,
  tokenExpiryDays: 3,
};

type NumKey = Exclude<keyof IncompleteCheckoutSettings, 'enabled'>;

export const SETTING_LIMITS: Record<NumKey, { min: number; max: number; label: string }> = {
  inactivityMinutes: { min: 15, max: 24 * 60, label: 'Inactivity threshold (minutes)' },
  firstEmailDelayMinutes: { min: 0, max: 24 * 60, label: 'First e-mail delay (minutes)' },
  maxEmails: { min: 1, max: 3, label: 'Maximum e-mails per attempt' },
  cooldownMinutes: { min: 60, max: 14 * 24 * 60, label: 'Cooldown between e-mails (minutes)' },
  attemptExpiryHours: { min: 1, max: 30 * 24, label: 'Attempt lifetime (hours)' },
  tokenExpiryDays: { min: 1, max: 14, label: 'Recovery link expiry (days)' },
};

const NUM_KEYS = Object.keys(SETTING_LIMITS) as NumKey[];

/** An attempt must stay recoverable long enough for the first e-mail to be due at all. */
function lifetimeProblem(v: IncompleteCheckoutSettings): string | null {
  return v.attemptExpiryHours * 60 <= v.inactivityMinutes + v.firstEmailDelayMinutes
    ? 'Attempt lifetime must be longer than the inactivity threshold plus the first e-mail delay'
    : null;
}

/** Lenient read: anything missing/invalid falls back to the default, anything out of range is clamped. Never throws. */
export function normalizeSettings(raw: unknown): IncompleteCheckoutSettings {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: IncompleteCheckoutSettings = { ...DEFAULT_SETTINGS };
  out.enabled = src.enabled === true;
  for (const k of NUM_KEYS) {
    const v = src[k];
    if (typeof v === 'number' && Number.isFinite(v)) {
      const { min, max } = SETTING_LIMITS[k];
      out[k] = Math.min(max, Math.max(min, Math.round(v)));
    }
  }
  // a stale/hand-edited row whose lifetime is too short would silently disable sending: fall back to the default lifetime
  if (lifetimeProblem(out)) out.attemptExpiryHours = Math.max(DEFAULT_SETTINGS.attemptExpiryHours, Math.ceil((out.inactivityMinutes + out.firstEmailDelayMinutes) / 60) + 1);
  return out;
}

export interface SettingsValidation {
  ok: boolean;
  errors: string[];
  value: IncompleteCheckoutSettings;
}

/** Strict write validation: a request with an invalid value is REJECTED (not silently clamped). */
export function validateSettingsInput(raw: unknown, current: IncompleteCheckoutSettings = DEFAULT_SETTINGS): SettingsValidation {
  const errors: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Settings must be an object'], value: current };
  }
  const src = raw as Record<string, unknown>;
  const value: IncompleteCheckoutSettings = { ...current };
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
  if (errors.length === 0) {
    const p = lifetimeProblem(value);
    if (p) errors.push(p);
  }
  return { ok: errors.length === 0, errors, value: errors.length ? current : value };
}
