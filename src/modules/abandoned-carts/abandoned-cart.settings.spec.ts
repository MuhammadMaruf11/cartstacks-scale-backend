import { DEFAULT_SETTINGS, normalizeSettings, SETTING_LIMITS, validateSettingsInput } from './abandoned-cart.settings';

describe('abandoned-cart settings', () => {
  it('defaults: 60 min inactivity, 60 min first delay, 2 e-mails, 7 day token, OFF', () => {
    expect(DEFAULT_SETTINGS).toMatchObject({ enabled: false, inactivityMinutes: 60, firstEmailDelayMinutes: 60, maxEmails: 2, tokenExpiryDays: 7 });
  });
  it('normalize: garbage -> defaults; out of range -> clamped; never throws', () => {
    expect(normalizeSettings(null)).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings('x')).toEqual(DEFAULT_SETTINGS);
    expect(normalizeSettings({ inactivityMinutes: 1, maxEmails: 999, tokenExpiryDays: 'a', enabled: 'yes' })).toMatchObject({
      inactivityMinutes: SETTING_LIMITS.inactivityMinutes.min, maxEmails: SETTING_LIMITS.maxEmails.max, tokenExpiryDays: 7, enabled: false,
    });
  });
  it('validate: accepts a valid change and keeps the rest', () => {
    const r = validateSettingsInput({ enabled: true, maxEmails: 3 });
    expect(r.ok).toBe(true);
    expect(r.value).toMatchObject({ enabled: true, maxEmails: 3, inactivityMinutes: 60 });
  });
  it('validate: REJECTS out-of-range, fractional, wrong-type and unknown values (no silent clamping)', () => {
    expect(validateSettingsInput({ maxEmails: 0 }).ok).toBe(false);
    expect(validateSettingsInput({ maxEmails: 6 }).ok).toBe(false);
    expect(validateSettingsInput({ inactivityMinutes: 5 }).ok).toBe(false);
    expect(validateSettingsInput({ tokenExpiryDays: 31 }).ok).toBe(false);
    expect(validateSettingsInput({ tokenExpiryDays: 1.5 }).ok).toBe(false);
    expect(validateSettingsInput({ enabled: 'true' }).ok).toBe(false);
    expect(validateSettingsInput({ hacked: 1 }).ok).toBe(false);
    expect(validateSettingsInput([]).ok).toBe(false);
  });
  it('a rejected update changes nothing', () => {
    const cur = { ...DEFAULT_SETTINGS, maxEmails: 4 };
    expect(validateSettingsInput({ maxEmails: 99 }, cur).value).toEqual(cur);
  });
});
