/**
 * PHASE 09DBD — the isolated environment of the compatibility process. Pure.
 *
 * The child gets a COMPLETELY NEW environment built here from an allow-list; nothing is inherited from the server process (no DATABASE_URL, no
 * REDIS_URL, no SMTP_*, payment, courier or media variable, no `.env` file because the working directory is an empty scratch directory).
 * The only database it can name is the scratch database of the 09DA handle: the URL is assembled from the harness-issued libpq variables and
 * checked against the handle before anything starts. `assertChildEnv` re-checks the finished environment and is also run inside the child.
 */
import { randomBytes } from 'node:crypto';
import { HARNESS_DB_RE, isHarnessDatabaseName } from '../../../common/restore-env';

export class CompatConfigError extends Error { readonly code: string; constructor(code: string, message: string) { super(message); this.code = code; this.name = 'CompatConfigError'; } }

/** every start-up hook / scheduler / worker switch the application has, forced off (NODE_ENV=test is the application's own kill switch as well) */
export const BACKGROUND_OFF: Readonly<Record<string, string>> = {
  NODE_ENV: 'test', JOBS_WORKER: 'off', ORDER_OFFLOAD_SCHEDULER: 'off', ORDER_IMPORT_RETENTION: 'off', INCOMPLETE_CHECKOUT_SCHEDULER: 'off',
  ABANDONED_CART_SCHEDULER: 'off', NEWSLETTER_DISPATCHER: 'off', BACKUP_ENABLED: 'false', REDIS_ENABLED: 'false',
};
/** the complete set of variable NAMES a child environment may contain */
export const CHILD_ENV_ALLOW: readonly string[] = [
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'DATABASE_URL', 'JWT_ACCESS_SECRET', 'JWT_REFRESH_SECRET', 'JWT_ACCESS_EXPIRES_IN', 'JWT_REFRESH_EXPIRES_IN', 'CORS_ORIGINS', 'PORT', 'THROTTLE_LIMIT', 'THROTTLE_TTL',
  ...Object.keys(BACKGROUND_OFF), 'COMPAT_EXPECT_DB', 'COMPAT_EXPECT_HOST', 'COMPAT_EXPECT_PORT', 'COMPAT_DEADLINE_MS', 'COMPAT_REQUEST_TIMEOUT_MS', 'COMPAT_MAX_ROWS', 'COMPAT_HTTP_PORT',
];
/** names (or prefixes) that must NEVER appear: external services and any other database handle */
export const CHILD_ENV_DENY = /^(DATABASE_URL_|DIRECT_URL|SHADOW_DATABASE_URL|PG|REDIS_URL|REDIS_HOST|SMTP_|MAIL|WHATSAPP_|SMS_|TWILIO_|CLOUDINARY_|SSLCOMMERZ_|BKASH_|NAGAD_|STEADFAST_|PATHAO_|REDX_|COURIER|GOOGLE_|STRIPE_|SENDGRID_|AWS_|BACKUP_DATABASE_URL|PRODUCTION_DATABASE_URL|RESTORE_TEST_)/i;

export interface ChildEnvInput {
  libpq: Record<string, string>; scratchName: string; basePath: string; workDir: string;
  deadlineMs: number; requestTimeoutMs?: number; maxRows?: number; apiPort: number; rnd?: (n: number) => Buffer;
}
export interface ChildEnv { env: Record<string, string>; secrets: string[]; databaseHost: string; databasePort: string }

const enc = encodeURIComponent;
export function buildCompatChildEnv(i: ChildEnvInput): ChildEnv {
  const L = i.libpq;
  if (!isHarnessDatabaseName(i.scratchName) || !HARNESS_DB_RE.test(i.scratchName)) throw new CompatConfigError('TARGET_NOT_SCRATCH', 'The compatibility target is not a harness scratch database.');
  if (L.PGDATABASE !== i.scratchName) throw new CompatConfigError('TARGET_MISMATCH', 'The harness-issued connection does not name the scratch database of this run.');
  for (const k of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD'] as const) if (!L[k]) throw new CompatConfigError('TARGET_INCOMPLETE', 'The harness-issued connection is incomplete.');
  if (!/^\d{2,5}$/.test(L.PGPORT)) throw new CompatConfigError('TARGET_INCOMPLETE', 'The harness-issued port is not numeric.');
  const rnd = i.rnd ?? randomBytes;
  const access = rnd(32).toString('hex'); const refresh = rnd(32).toString('hex');
  const host = L.PGHOST.includes(':') && !L.PGHOST.startsWith('[') ? `[${L.PGHOST}]` : L.PGHOST;
  const params = ['connection_limit=4', 'pool_timeout=10', 'connect_timeout=10', 'application_name=bikubuy-compat-09dbd', 'options=' + enc('-c default_transaction_read_only=on')];
  if (L.PGSSLMODE) params.push(`sslmode=${enc(L.PGSSLMODE)}`);
  const url = `postgresql://${enc(L.PGUSER)}:${enc(L.PGPASSWORD)}@${host}:${L.PGPORT}/${i.scratchName}?${params.join('&')}`;
  const env: Record<string, string> = {
    PATH: i.basePath, HOME: i.workDir, TMPDIR: i.workDir, TEMP: i.workDir, TMP: i.workDir, LANG: 'C.UTF-8',
    ...BACKGROUND_OFF, DATABASE_URL: url, JWT_ACCESS_SECRET: access, JWT_REFRESH_SECRET: refresh, JWT_ACCESS_EXPIRES_IN: '15m', JWT_REFRESH_EXPIRES_IN: '7d',
    CORS_ORIGINS: 'http://127.0.0.1', PORT: String(i.apiPort), COMPAT_HTTP_PORT: String(i.apiPort), THROTTLE_LIMIT: '100000', THROTTLE_TTL: '60',
    COMPAT_EXPECT_DB: i.scratchName, COMPAT_EXPECT_HOST: L.PGHOST, COMPAT_EXPECT_PORT: L.PGPORT, COMPAT_DEADLINE_MS: String(Math.max(5000, Math.floor(i.deadlineMs))),
    COMPAT_REQUEST_TIMEOUT_MS: String(Math.min(60_000, Math.max(1000, Math.floor(i.requestTimeoutMs ?? 15_000)))), COMPAT_MAX_ROWS: String(Math.min(10, Math.max(1, Math.floor(i.maxRows ?? 1)))),
  };
  assertChildEnv(env);
  return { env, secrets: [url, L.PGPASSWORD, access, refresh, enc(L.PGPASSWORD)], databaseHost: L.PGHOST, databasePort: L.PGPORT };
}

/** Throws unless the environment is exactly an allow-listed one whose only database is the scratch database it declares. */
export function assertChildEnv(env: Record<string, string | undefined>): void {
  for (const k of Object.keys(env)) {
    if (!CHILD_ENV_ALLOW.includes(k)) throw new CompatConfigError('ENV_NOT_ALLOWED', `The compatibility environment contains a variable that is not allow-listed (${/^[A-Z0-9_]{1,40}$/.test(k) ? k : '?'}).`);
    if (CHILD_ENV_DENY.test(k)) throw new CompatConfigError('ENV_DENIED', 'The compatibility environment contains a denied variable.');
  }
  for (const [k, v] of Object.entries(BACKGROUND_OFF)) if (env[k] !== v) throw new CompatConfigError('BACKGROUND_NOT_OFF', `The background switch ${k} is not off.`);
  const url = env.DATABASE_URL; const db = env.COMPAT_EXPECT_DB;
  if (!url || !db || !HARNESS_DB_RE.test(db)) throw new CompatConfigError('TARGET_NOT_SCRATCH', 'The compatibility database is not a harness scratch database.');
  let u: URL; try { u = new URL(url); } catch { throw new CompatConfigError('TARGET_MISMATCH', 'The compatibility database URL is not valid.'); }
  if (u.protocol !== 'postgresql:' || u.pathname !== `/${db}`) throw new CompatConfigError('TARGET_MISMATCH', 'The compatibility database URL does not name the declared scratch database.');
  const host = (env.COMPAT_EXPECT_HOST ?? '').replace(/^\[|\]$/g, ''); const uh = u.hostname.replace(/^\[|\]$/g, '');
  if (!host || uh !== host || u.port !== (env.COMPAT_EXPECT_PORT ?? '')) throw new CompatConfigError('TARGET_MISMATCH', 'The compatibility database host does not match the harness-issued host.');
  if (env.REDIS_URL || env.SMTP_HOST) throw new CompatConfigError('ENV_DENIED', 'An external service is configured.');
  if (!/^\d{1,5}$/.test(env.COMPAT_HTTP_PORT ?? '') || Number(env.COMPAT_HTTP_PORT) < 1024 || Number(env.COMPAT_HTTP_PORT) > 65535 || env.PORT !== env.COMPAT_HTTP_PORT) throw new CompatConfigError('HTTP_PORT_INVALID', 'The compatibility API port is not valid.');
}
