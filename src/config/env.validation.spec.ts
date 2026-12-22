import { validateEnv } from './env.validation';

const base = { DATABASE_URL: 'postgresql://x', REDIS_URL: 'redis://x', JWT_ACCESS_SECRET: 'a'.repeat(32), JWT_REFRESH_SECRET: 'b'.repeat(32) };

describe('validateEnv', () => {
  it('REGRESSION: keeps variables that are not in the schema (SMTP_*, WHATSAPP_*, SMS_*) so they reach process.env', () => {
    const out = validateEnv({ ...base, SMTP_HOST: 'smtp.gmail.com', WHATSAPP_ACCESS_TOKEN: 't', SMS_PROVIDER: 'twilio' }) as Record<string, unknown>;
    expect(out.SMTP_HOST).toBe('smtp.gmail.com');
    expect(out.WHATSAPP_ACCESS_TOKEN).toBe('t');
    expect(out.SMS_PROVIDER).toBe('twilio');
  });
  it('still applies schema defaults and rejects invalid required settings', () => {
    const out = validateEnv({ ...base }) as Record<string, unknown>;
    expect(out.PORT).toBe('4000');
    expect(out.JWT_ACCESS_EXPIRES_IN).toBe('15m');
    let failed = false; try { validateEnv({ ...base, JWT_ACCESS_SECRET: 'short' }); } catch { failed = true; }
    expect(failed).toBe(true);
  });

  it('accepts only an explicit boolean value for optional Prisma query logging', () => {
    expect((validateEnv({ ...base }) as Record<string, unknown>).PRISMA_LOG_QUERIES).toBeUndefined();
    expect((validateEnv({ ...base, PRISMA_LOG_QUERIES: 'false' }) as Record<string, unknown>).PRISMA_LOG_QUERIES).toBe('false');
    expect((validateEnv({ ...base, PRISMA_LOG_QUERIES: 'true' }) as Record<string, unknown>).PRISMA_LOG_QUERIES).toBe('true');
    expect(() => validateEnv({ ...base, PRISMA_LOG_QUERIES: 'yes' })).toThrow();
  });

  it('preserves the opt-in vault configuration so .env values reach IntegrationVaultService', () => {
    const config = {
      ...base,
      VAULT_ENABLED: 'true',
      VAULT_ENCRYPTION_KEY_VERSION: '1',
      VAULT_ENCRYPTION_KEY_FILE: '/protected/vault-key',
      VAULT_ENCRYPTION_KEYRING_FILE: '/protected/vault-keyring.json',
    };
    expect(validateEnv(config)).toMatchObject(config);
    expect(validateEnv({ ...base, VAULT_ENABLED: 'false' })).toMatchObject({ VAULT_ENABLED: 'false' });
    expect(() => validateEnv({ ...base, VAULT_ENABLED: 'yes' })).toThrow();
  });

  it('Redis is OPTIONAL: a config without REDIS_URL (or with an empty one) is valid', () => {
    const { REDIS_URL, ...noRedis } = base as Record<string, string>;
    void REDIS_URL;
    expect(() => validateEnv(noRedis)).not.toThrow();
    expect(() => validateEnv({ ...noRedis, REDIS_URL: '' })).not.toThrow();
  });
});
