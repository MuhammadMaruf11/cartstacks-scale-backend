import { z } from 'zod';

// Duration strings accepted by `ms` / jsonwebtoken (e.g. "15m", "7d", "3600s").
const duration = z
  .string()
  .regex(/^\d+\s?(s|m|h|d)$/, 'must look like "15m", "12h" or "7d"');

export const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.string().default('4000'),
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
    // OPTIONAL: Redis is only a cache accelerator. Empty / unset => database-only operation.
    REDIS_URL: z.string().optional(),
    JWT_ACCESS_SECRET: z.string().min(16, 'JWT_ACCESS_SECRET must be at least 16 chars'),
    JWT_REFRESH_SECRET: z.string().min(16, 'JWT_REFRESH_SECRET must be at least 16 chars'),
    // P6: AuthModule reads this with getOrThrow(); it was never validated or
    // defaulted, so omitting it crashed boot with a generic Nest error.
    JWT_ACCESS_EXPIRES_IN: duration.default('15m'),
    JWT_REFRESH_EXPIRES_IN: duration.default('7d'),
    CORS_ORIGINS: z.string().optional(),
    // A1 bridge: legacy preserves the existing JSON-token frontend contract;
    // cookie mode is strict and accepts no Authorization/body-token fallback.
    AUTH_COOKIE_MODE: z.enum(['legacy', 'cookie']).optional(),
    AUTH_COOKIE_SAME_SITE: z.enum(['strict', 'lax', 'none']).default('lax'),
    AUTH_COOKIE_SECURE: z.enum(['true', 'false']).optional(),
    // SQL query logging may expose parameterized statements; it is opt-in only.
    PRISMA_LOG_QUERIES: z.enum(['true', 'false']).optional(),
    // Omit for host-only cookies. Never infer a production domain from WEB_APP_URL.
    AUTH_COOKIE_DOMAIN: z.string().trim().min(1).optional(),
    // Backup secrets are mounted from protected files in production; raw key material is not required in env.
    BACKUP_ENABLED: z.enum(['true', 'false']).optional(),
    BACKUP_REMOTE_ENABLED: z.enum(['true', 'false']).optional(),
    BACKUP_REMOTE_ENDPOINT: z.string().optional(),
    BACKUP_REMOTE_BUCKET: z.string().optional(),
    BACKUP_REMOTE_REGION: z.string().optional(),
    BACKUP_REMOTE_ACCESS_KEY_ID_FILE: z.string().optional(),
    BACKUP_REMOTE_SECRET_ACCESS_KEY_FILE: z.string().optional(),
    BACKUP_ENCRYPTION_KEY_FILE: z.string().optional(),
    BACKUP_ENCRYPTION_KEY_VERSION: z.string().optional(),
    BACKUP_ENCRYPTION_KEYRING_FILE: z.string().optional(),
    BACKUP_REMOTE_RETRY_LIMIT: z.string().optional(),
    BACKUP_REMOTE_TIMEOUT_MS: z.string().optional(),
    BACKUP_REMOTE_PART_SIZE_MB: z.string().optional(),
    BACKUP_SCHEDULE_UTC_HOUR: z.string().optional(),
    BACKUP_WEEKLY_UTC_DAY: z.string().optional(),
    BACKUP_DAILY_KEEP: z.string().optional(),
    BACKUP_WEEKLY_KEEP: z.string().optional(),
    BACKUP_MANUAL_KEEP: z.string().optional(),
    BACKUP_TIMEOUT_MS: z.string().optional(),
    DB_BACKUP_SCHEDULE_ENABLED: z.enum(['true', 'false']).optional(),
    BACKUP_RESTORE_REHEARSAL_ENABLED: z.enum(['true', 'false']).optional(),
    BACKUP_RESTORE_REHEARSAL_UTC_HOUR: z.string().optional(),
    BACKUP_RESTORE_REHEARSAL_UTC_DAY: z.string().optional(),
    BACKUP_RESTORE_REHEARSAL_RETRY_LIMIT: z.string().optional(),
    BACKUP_RESTORE_REHEARSAL_RETRY_MINUTES: z.string().optional(),
    RESTORE_TEST_MARKER: z.string().optional(),
    RESTORE_TEST_ADMIN_URL_FILE: z.string().optional(),
    RESTORE_TEST_ALLOWED_TARGETS: z.string().optional(),
    RESTORE_TEST_NEON_APPROVED_HOST: z.string().optional(),
    RESTORE_TEST_TIMEOUT_MS: z.string().optional(),
    BACKUP_REHEARSAL: z.enum(['auto', 'off']).optional(),
    BACKUP_REHEARSAL_URL: z.string().optional(),
    BACKUP_REHEARSAL_APPROVED_HOST: z.string().optional(),
    BACKUP_REHEARSAL_APPROVED_DATABASE: z.string().optional(),
    // Integration credential vault configuration is consumed directly by
    // IntegrationVaultService during module initialization. Keep these keys
    // in the parsed result so ConfigModule can copy values from .env into
    // process.env; the service performs key material and version validation.
    VAULT_ENABLED: z.enum(['true', 'false', '1', '0']).optional(),
    VAULT_ENCRYPTION_KEY_VERSION: z.string().optional(),
    VAULT_ENCRYPTION_KEY: z.string().optional(),
    VAULT_ENCRYPTION_KEY_FILE: z.string().optional(),
    VAULT_ENCRYPTION_KEYRING_FILE: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.CORS_ORIGINS?.trim()) {
      const entries = env.CORS_ORIGINS.split(',').map((x) => x.trim()).filter(Boolean);
      if (entries.length === 0) {
        ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'CORS_ORIGINS must contain at least one exact http(s) origin' });
      }
      for (const origin of entries) {
        try {
          const parsed = new URL(origin);
          if (!['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin.replace(/\/+$/, '') || origin === '*') {
            throw new Error('not an origin');
          }
        } catch {
          ctx.addIssue({ code: 'custom', path: ['CORS_ORIGINS'], message: 'CORS_ORIGINS entries must be exact http(s) origins; wildcard origins are forbidden with credentials' });
          break;
        }
      }
    }
    if (env.AUTH_COOKIE_SAME_SITE === 'none' && env.AUTH_COOKIE_SECURE !== 'true' && env.NODE_ENV !== 'production') {
      ctx.addIssue({ code: 'custom', path: ['AUTH_COOKIE_SECURE'], message: 'SameSite=None requires AUTH_COOKIE_SECURE=true (HTTPS)' });
    }
    if (env.AUTH_COOKIE_DOMAIN && !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/i.test(env.AUTH_COOKIE_DOMAIN)) {
      ctx.addIssue({ code: 'custom', path: ['AUTH_COOKIE_DOMAIN'], message: 'AUTH_COOKIE_DOMAIN must be a bare DNS domain with no scheme, port or path' });
    }
    // P6: production-only hardening. Development keeps the old, permissive
    // rules so local setups and tests are unaffected.
    if (env.NODE_ENV !== 'production') return;

    if (env.BACKUP_ENABLED !== 'true') ctx.addIssue({ code: 'custom', path: ['BACKUP_ENABLED'], message: 'Production requires BACKUP_ENABLED=true for daily and weekly backups.' });
    if (env.BACKUP_REMOTE_ENABLED !== 'true') ctx.addIssue({ code: 'custom', path: ['BACKUP_REMOTE_ENABLED'], message: 'Production requires encrypted remote backups to be enabled.' });
    for (const key of ['BACKUP_REMOTE_ENDPOINT', 'BACKUP_REMOTE_BUCKET', 'BACKUP_REMOTE_REGION', 'BACKUP_REMOTE_ACCESS_KEY_ID_FILE', 'BACKUP_REMOTE_SECRET_ACCESS_KEY_FILE', 'BACKUP_ENCRYPTION_KEY_FILE', 'BACKUP_ENCRYPTION_KEYRING_FILE', 'BACKUP_ENCRYPTION_KEY_VERSION', 'RESTORE_TEST_MARKER', 'RESTORE_TEST_ADMIN_URL_FILE', 'RESTORE_TEST_ALLOWED_TARGETS', 'RESTORE_TEST_NEON_APPROVED_HOST'] as const) {
      if (!env[key]?.trim()) ctx.addIssue({ code: 'custom', path: [key], message: `${key} is required for the production backup and isolated restore-rehearsal configuration.` });
    }
    if (env.DB_BACKUP_SCHEDULE_ENABLED !== 'true') ctx.addIssue({ code: 'custom', path: ['DB_BACKUP_SCHEDULE_ENABLED'], message: 'Production requires the encrypted daily and weekly backup scheduler.' });
    if (env.BACKUP_RESTORE_REHEARSAL_ENABLED !== 'true') ctx.addIssue({ code: 'custom', path: ['BACKUP_RESTORE_REHEARSAL_ENABLED'], message: 'Production requires the isolated weekly restore-rehearsal scheduler.' });
    if (env.BACKUP_ENCRYPTION_KEY_VERSION && !/^[A-Za-z0-9._-]{1,64}$/.test(env.BACKUP_ENCRYPTION_KEY_VERSION)) ctx.addIssue({ code: 'custom', path: ['BACKUP_ENCRYPTION_KEY_VERSION'], message: 'BACKUP_ENCRYPTION_KEY_VERSION must be a non-secret identifier of 1-64 safe characters.' });
    const bounded = (key: string, min: number, max: number) => {
      const raw = (env as Record<string, unknown>)[key]; if (raw === undefined || raw === '') return;
      const n = Number(raw); if (!Number.isInteger(n) || n < min || n > max) ctx.addIssue({ code: 'custom', path: [key], message: `${key} must be an integer from ${min} through ${max}.` });
    };
    bounded('BACKUP_SCHEDULE_UTC_HOUR', 0, 23); bounded('BACKUP_WEEKLY_UTC_DAY', 0, 6);
    bounded('BACKUP_DAILY_KEEP', 1, 3650); bounded('BACKUP_WEEKLY_KEEP', 1, 3650); bounded('BACKUP_MANUAL_KEEP', 1, 3650);
    bounded('BACKUP_REMOTE_RETRY_LIMIT', 0, 10); bounded('BACKUP_REMOTE_PART_SIZE_MB', 8, 512); bounded('BACKUP_REMOTE_TIMEOUT_MS', 10000, 7200000); bounded('BACKUP_TIMEOUT_MS', 60000, 43200000);
    bounded('BACKUP_RESTORE_REHEARSAL_UTC_HOUR', 0, 23); bounded('BACKUP_RESTORE_REHEARSAL_UTC_DAY', 0, 6); bounded('BACKUP_RESTORE_REHEARSAL_RETRY_LIMIT', 0, 5); bounded('BACKUP_RESTORE_REHEARSAL_RETRY_MINUTES', 10, 10080); bounded('RESTORE_TEST_TIMEOUT_MS', 10000, 7200000);

    const looksLikePlaceholder = (v: string) => /change-?me|your-super-secret|example|secret-key/i.test(v);

    for (const key of ['JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET'] as const) {
      const value = env[key];
      if (value.length < 32) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} must be at least 32 characters in production`,
        });
      }
      if (looksLikePlaceholder(value)) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `${key} still looks like a placeholder from .env.example — set a real random secret`,
        });
      }
    }
    if (env.JWT_ACCESS_SECRET === env.JWT_REFRESH_SECRET) {
      ctx.addIssue({
        code: 'custom',
        path: ['JWT_REFRESH_SECRET'],
        message: 'JWT_REFRESH_SECRET must differ from JWT_ACCESS_SECRET',
      });
    }
    if (!env.CORS_ORIGINS?.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['CORS_ORIGINS'],
        message:
          'CORS_ORIGINS is required in production (comma-separated storefront/admin origins); the localhost default would reject real browsers',
      });
    }
    if (!env.AUTH_COOKIE_MODE) {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_COOKIE_MODE'],
        message: 'Set AUTH_COOKIE_MODE explicitly in production (legacy during A1 migration or cookie after frontend migration)',
      });
    }
    if (env.AUTH_COOKIE_SECURE === 'false') {
      ctx.addIssue({ code: 'custom', path: ['AUTH_COOKIE_SECURE'], message: 'Authentication cookies cannot disable Secure in production' });
    }
  });

export function validateEnv(config: Record<string, unknown>) {
  const parsed = envSchema.safeParse(config);
  if (!parsed.success) {
    // Fail fast on boot rather than deep into a request handler.
    throw new Error(
      `Invalid environment configuration:\n${parsed.error.issues
        .map((i) => `- ${i.path.join('.')}: ${i.message}`)
        .join('\n')}`,
    );
  }
  // IMPORTANT: Nest's ConfigModule only copies the keys RETURNED here into process.env. zod strips keys that are
  // not in the schema, so every variable that exists only in the `.env` FILE (SMTP_*, WHATSAPP_*, SMS_*, TWILIO_*,
  // CLOUDINARY_* ...) silently never reached process.env and the providers looked "not configured". Keep them.
  return { ...config, ...parsed.data };
}
