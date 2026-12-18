import { readSmtpEnv } from './smtp.config';

describe('readSmtpEnv profiles', () => {
  it('primary profile keeps its previous behaviour (defaults, aliases, TLS on 465)', () => {
    const e = readSmtpEnv({ SMTP_HOST: 'h', SMTP_PORT: '587', SMTP_USERNAME: 'u', SMTP_PASS: 'p', SMTP_FROM: 'f@x.com' });
    expect(e).toMatchObject({ host: 'h', port: 587, secure: false, user: 'u', password: 'p', fromAddress: 'f@x.com' });
    expect(e.aliases).toEqual(['SMTP_USERNAME', 'SMTP_PASS', 'SMTP_FROM']);
    expect(readSmtpEnv({ SMTP_HOST: 'h', SMTP_PORT: '465' }).secure).toBe(true);
    expect(readSmtpEnv({ SMTP_HOST: 'h' }).fromAddress).toBe('bikubuy@gmail.com');
    expect(Number.isNaN(readSmtpEnv({ SMTP_PORT: 'abc' }).port)).toBe(true);
  });

  it('a secondary profile is read only from its own prefix and never borrows the primary one', () => {
    const env = { SMTP_HOST: 'primary', SMTP_USER: 'pu', SMTP_PASSWORD: 'pp', SMTP_FROM_ADDRESS: 'p@x.com', SMTP2_HOST: 'second', SMTP2_PORT: '2525' };
    const e = readSmtpEnv(env, 'SMTP2');
    expect(e.host).toBe('second');
    expect(e.port).toBe(2525);
    expect(e.user).toBeUndefined();
    expect(e.password).toBeUndefined();
    expect(e.fromAddress).toBe('');
  });
});
