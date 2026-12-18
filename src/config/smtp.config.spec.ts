import { cleanEnv, readSmtpEnv } from './smtp.config';

describe('readSmtpEnv (existing SMTP variable names)', () => {
  it('reads the existing SMTP_* variables exactly as before', () => {
    const e = readSmtpEnv({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: '587', SMTP_SECURE: 'false', SMTP_USER: 'me@gmail.com', SMTP_PASSWORD: 'app-pass', SMTP_FROM_ADDRESS: 'shop@x.com', SMTP_FROM_NAME: 'Shop' });
    expect(e.host).toBe('smtp.gmail.com');
    expect(e.port).toBe(587);
    expect(e.secure).toBe(false);
    expect(e.user).toBe('me@gmail.com');
    expect(e.password).toBe('app-pass');
    expect(e.fromAddress).toBe('shop@x.com');
    expect(e.fromName).toBe('Shop');
    expect(e.aliases.length).toBe(0);
  });
  it('keeps the existing defaults (port 587, from bikubuy@gmail.com / Bikubuy)', () => {
    const e = readSmtpEnv({ SMTP_HOST: 'h' });
    expect(e.port).toBe(587);
    expect(e.fromAddress).toBe('bikubuy@gmail.com');
    expect(e.fromName).toBe('Bikubuy');
  });
  it('infers implicit TLS for port 465 only when SMTP_SECURE is not set', () => {
    expect(readSmtpEnv({ SMTP_HOST: 'h', SMTP_PORT: '465' }).secure).toBe(true);
    expect(readSmtpEnv({ SMTP_HOST: 'h', SMTP_PORT: '465', SMTP_SECURE: 'false' }).secure).toBe(false);
    expect(readSmtpEnv({ SMTP_HOST: 'h', SMTP_PORT: '587' }).secure).toBe(false);
  });
  it('accepts alias names only when the primary is unset', () => {
    const e = readSmtpEnv({ SMTP_HOST: 'h', SMTP_USERNAME: 'a', SMTP_PASS: 'b', SMTP_FROM: 'f@x.com' });
    expect(e.user).toBe('a');
    expect(e.password).toBe('b');
    expect(e.fromAddress).toBe('f@x.com');
    const p = readSmtpEnv({ SMTP_HOST: 'h', SMTP_USER: 'primary', SMTP_USERNAME: 'alias', SMTP_PASSWORD: 'pw', SMTP_PASS: 'other' });
    expect(p.user).toBe('primary');
    expect(p.password).toBe('pw');
  });
  it('strips quotes/whitespace that some env_file loaders keep, and treats blank as unset', () => {
    expect(cleanEnv('"smtp.gmail.com"')).toBe('smtp.gmail.com');
    expect(cleanEnv("  'x y'  ")).toBe('x y');
    expect(cleanEnv('   ')).toBeUndefined();
    expect(readSmtpEnv({ SMTP_HOST: '"smtp.gmail.com"' }).host).toBe('smtp.gmail.com');
    expect(readSmtpEnv({ SMTP_HOST: '' }).host).toBeUndefined();
  });
  it('flags a non-numeric port as NaN (reported as invalid by the diagnostics)', () => {
    expect(Number.isNaN(readSmtpEnv({ SMTP_HOST: 'h', SMTP_PORT: 'abc' }).port)).toBe(true);
  });
});
