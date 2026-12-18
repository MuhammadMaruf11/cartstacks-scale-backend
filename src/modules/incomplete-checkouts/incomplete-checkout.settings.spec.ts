import { DEFAULT_SETTINGS, normalizeSettings, SETTING_LIMITS, validateSettingsInput } from './incomplete-checkout.settings';

describe('incomplete-checkout settings', () => {
  it('defaults are conservative: OFF, 60 minute inactivity, at most 2 e-mails', () => {
    expect(DEFAULT_SETTINGS.enabled).toBe(false);
    expect(DEFAULT_SETTINGS.inactivityMinutes).toBe(60);
    expect(DEFAULT_SETTINGS.maxEmails).toBe(2);
  });

  it('normalizeSettings never throws and falls back to defaults / clamps', () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings('x')).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings([1])).toEqual(DEFAULT_SETTINGS);
    const n = normalizeSettings({ enabled: 'yes', inactivityMinutes: 1, maxEmails: 99, tokenExpiryDays: 'x' });
    expect(n.enabled).toBe(false); // only a real boolean true enables
    expect(n.inactivityMinutes).toBe(SETTING_LIMITS.inactivityMinutes.min);
    expect(n.maxEmails).toBe(SETTING_LIMITS.maxEmails.max);
    expect(n.tokenExpiryDays).toBe(DEFAULT_SETTINGS.tokenExpiryDays);
  });

  it('a stale row whose lifetime is shorter than inactivity + delay is repaired, not left to silently stop sending', () => {
    const n = normalizeSettings({ inactivityMinutes: 600, firstEmailDelayMinutes: 600, attemptExpiryHours: 1 });
    expect(n.attemptExpiryHours * 60).toBeGreaterThan(n.inactivityMinutes + n.firstEmailDelayMinutes);
  });

  it('validateSettingsInput REJECTS bad values instead of clamping, and keeps the current value', () => {
    const r = validateSettingsInput({ maxEmails: 9, inactivityMinutes: 10.5, nope: 1 }, DEFAULT_SETTINGS);
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBe(3);
    expect(r.value).toEqual(DEFAULT_SETTINGS);
  });

  it('a valid partial update merges into the current value', () => {
    const r = validateSettingsInput({ enabled: true, maxEmails: 1 }, DEFAULT_SETTINGS);
    expect(r.ok).toBe(true);
    expect(r.value).toEqual({ ...DEFAULT_SETTINGS, enabled: true, maxEmails: 1 });
  });

  it('rejects a lifetime that is not longer than inactivity + first delay', () => {
    const r = validateSettingsInput({ attemptExpiryHours: 1, inactivityMinutes: 60 }, DEFAULT_SETTINGS);
    expect(r.ok).toBe(false);
  });

  it('rejects non-object input and a non-boolean enabled', () => {
    expect(validateSettingsInput(null).ok).toBe(false);
    expect(validateSettingsInput({ enabled: 'true' }).ok).toBe(false);
  });
});
