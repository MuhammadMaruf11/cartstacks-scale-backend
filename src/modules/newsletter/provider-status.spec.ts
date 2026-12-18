import { describeAll, describeEmail, describeSms, describeWhatsApp } from './provider-status';

const SMTP = { SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_USER: 'me@gmail.com', SMTP_PASSWORD: 'real-app-password' };
const WA = { WHATSAPP_PHONE_NUMBER_ID: '109876543210987', WHATSAPP_ACCESS_TOKEN: 'EAAG-real-token' };
const TW = { SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32), TWILIO_AUTH_TOKEN: 'tok-real', SMS_SENDER: '+15550001111' };

describe('provider status (pure)', () => {
  it('1+2. existing SMTP variables are detected and a valid configuration enables Email', () => {
    const s = describeEmail(SMTP);
    expect(s.state).toBe('CONFIGURED');
    expect(s.missing.length).toBe(0);
  });
  it('3. missing SMTP credentials disable only Email', () => {
    const r = describeAll({ ...WA, ...TW });
    expect(r.EMAIL.state).toBe('NOT_CONFIGURED');
    expect(r.EMAIL.missing).toEqual(['SMTP_HOST']);
    expect(r.WHATSAPP.state).toBe('CONFIGURED');
    expect(r.SMS.state).toBe('CONFIGURED');
  });
  it('4. missing WhatsApp credentials do not disable Email', () => {
    const r = describeAll({ ...SMTP, ...TW });
    expect(r.EMAIL.state).toBe('CONFIGURED');
    expect(r.WHATSAPP.state).toBe('NOT_CONFIGURED');
    expect(r.WHATSAPP.missing).toEqual(['WHATSAPP_PHONE_NUMBER_ID', 'WHATSAPP_ACCESS_TOKEN']);
  });
  it('5. missing SMS credentials do not disable Email', () => {
    const r = describeAll({ ...SMTP, ...WA });
    expect(r.EMAIL.state).toBe('CONFIGURED');
    expect(r.SMS.state).toBe('NOT_CONFIGURED');
    expect(r.WHATSAPP.state).toBe('CONFIGURED');
  });
  it('6. missing Email credentials do not disable WhatsApp or SMS', () => {
    const r = describeAll({ ...WA, ...TW });
    expect(r.WHATSAPP.state).toBe('CONFIGURED');
    expect(r.SMS.state).toBe('CONFIGURED');
  });
  it('7. an invalid provider never changes another provider, even when its check throws', () => {
    const bad = { ...SMTP, SMTP_PORT: 'abc', ...WA, WHATSAPP_PHONE_NUMBER_ID: 'not-a-number', ...TW, SMS_PROVIDER: 'carrier-pigeon' };
    const r = describeAll(bad);
    expect(r.EMAIL.state).toBe('INVALID');
    expect(r.WHATSAPP.state).toBe('INVALID');
    expect(r.SMS.state).toBe('INVALID');
    let calls = 0;
    const exploding = (k: string) => { if (k.startsWith('WHATSAPP')) throw new Error('boom'); calls++; return (SMTP as Record<string, string>)[k]; };
    const r2 = describeAll(exploding);
    expect(r2.WHATSAPP.state).toBe('INVALID');
    expect(r2.EMAIL.state).toBe('CONFIGURED');
    expect(calls > 0).toBe(true);
  });
  it('flags placeholders from .env.example and half-set credentials as INVALID, not configured', () => {
    expect(describeEmail({ SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'your-smtp-user@example.com', SMTP_PASSWORD: 'your-smtp-app-password' }).state).toBe('INVALID');
    expect(describeEmail({ SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'me@gmail.com' }).state).toBe('INVALID');
    expect(describeEmail({ SMTP_HOST: 'h', SMTP_PORT: '70000' }).state).toBe('INVALID');
    expect(describeSms({ ...TW, TWILIO_ACCOUNT_SID: 'nope' }).state).toBe('INVALID');
    expect(describeSms({ SMS_PROVIDER: 'http', SMS_API_URL: 'https://gw.test/send?to=1', SMS_SENDER: 'S' }).state).toBe('INVALID');
    expect(describeSms({ SMS_PROVIDER: 'http', SMS_API_URL: 'https://gw.test/send?to={to}&m={message}', SMS_SENDER: 'S' }).state).toBe('CONFIGURED');
  });
  it('explains where the variables are likely lost when only part of the SMTP set is visible', () => {
    const s = describeEmail({ SMTP_USER: 'a@b.com', SMTP_PASSWORD: 'pw' });
    expect(s.state).toBe('NOT_CONFIGURED');
    expect(s.warnings.join(' ')).toContain('SMTP_HOST');
  });
  it('SMS credentials without SMS_PROVIDER are reported as missing SMS_PROVIDER', () => {
    const s = describeSms({ TWILIO_ACCOUNT_SID: 'AC' + 'a'.repeat(32) });
    expect(s.missing).toEqual(['SMS_PROVIDER']);
  });
  it('8. status output never contains secret values', () => {
    const secret = 'S3cr3t-VALUE-9999';
    const all = describeAll({ SMTP_HOST: 'smtp.gmail.com', SMTP_USER: 'me@gmail.com', SMTP_PASSWORD: secret, WHATSAPP_PHONE_NUMBER_ID: '123', WHATSAPP_ACCESS_TOKEN: secret, SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: secret, TWILIO_AUTH_TOKEN: secret, SMS_SENDER: secret });
    expect(JSON.stringify(all).includes(secret)).toBe(false);
    expect(JSON.stringify(all).includes('me@gmail.com')).toBe(false);
    expect(describeWhatsApp({ WHATSAPP_PHONE_NUMBER_ID: '12', WHATSAPP_ACCESS_TOKEN: secret }).state).toBe('INVALID');
  });
});
