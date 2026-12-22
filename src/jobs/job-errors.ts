/**
 * V1.1.0 Task 05 - small, dependency-free helpers shared by JobsService, the BullMQ workers and the job handlers.
 * (No Nest / Prisma / bullmq imports: unit-testable under plain node.)
 */

/** Defaults of the PostgreSQL queue (background_jobs column defaults). BullMQ now uses the same when a producer gives none. */
export const DEFAULT_JOB_MAX_ATTEMPTS = 3;
export const DEFAULT_JOB_BACKOFF_MS = 5000;
/** Upper bound for one retry delay, so an unusual maxAttempts can never schedule a retry days away. */
export const MAX_JOB_BACKOFF_MS = 60 * 60_000;

/**
 * Throw from a job handler when retrying can never succeed (malformed payload, validation / authorization failure).
 * PostgreSQL queue: the job goes straight to DEAD (reason kept). BullMQ: the worker converts it to `UnrecoverableError`
 * (no further attempts). Any OTHER error keeps the existing behaviour: bounded retry with exponential backoff.
 */
export class PermanentJobError extends Error {
  readonly permanent = true as const;
  constructor(message: string) {
    super(message);
    this.name = 'PermanentJobError';
  }
}

export const isPermanentJobError = (e: unknown): e is PermanentJobError =>
  e instanceof PermanentJobError || (e as { permanent?: unknown; name?: unknown } | null)?.name === 'PermanentJobError';

/** Same formula the PostgreSQL queue always used (base * 2^(attempt-1)), now bounded. */
export const jobBackoffMs = (attempt: number, baseMs: number) =>
  Math.min(MAX_JOB_BACKOFF_MS, Math.max(0, baseMs) * 2 ** Math.max(0, attempt - 1));

const MAX_ERROR_LEN = 500;
/** Cost bound: only the first part of a message is ever processed (the result is cut to 500 chars anyway). */
const MAX_INPUT_LEN = 4000;
const MASK = '***';

// ---- credential KEY classification (snake_case, camelCase, kebab-case, concatenated, with prefixes / suffixes) ----
const words = (key: string): string[] =>
  key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2') // secretKey -> secret Key
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2') // APIKey -> API Key
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());

// A key containing one of these stems is a credential: client_secret, smtpPassword, accesstoken, set-cookie, ...
const CREDENTIAL_STEMS = ['password', 'passwd', 'passphrase', 'passcode', 'secret', 'token', 'authorization', 'cookie', 'credential'];
// Whole words that are too short to be used as a stem.
const CREDENTIAL_WORDS = new Set(['pwd', 'cvv', 'cvc', 'otp', 'jwt', 'bearer']);
// Two-word credential names, matched on the joined words so apiKey == api_key == api-key == apikey.
const CREDENTIAL_PHRASES = ['apikey', 'signingkey', 'privatekey', 'accesskey', 'secretkey', 'encryptionkey', 'masterkey', 'authkey', 'sessionkey', 'sharedkey', 'hmackey', 'clientkey'];
// A trailing word that says the value is metadata about a credential, not the credential (tokenCount, token_expires_at, passwordChanged).
const BENIGN_LAST_WORD = new Set([
  'count', 'counts', 'expires', 'expiry', 'expiration', 'expired', 'at', 'ttl', 'length', 'len', 'type', 'status', 'changed',
  'required', 'endpoint', 'url', 'uri', 'version', 'ms', 'seconds', 'id', 'ids', 'name', 'enabled', 'present', 'missing',
]);
// Plain English words that are also credential names: with a ":" separator only mask when the value looks like a credential.
const AMBIGUOUS_BARE = new Set(['token', 'secret', 'session', 'credential', 'credentials', 'cookie', 'jwt']);

export function isSensitiveKeyName(key: string): boolean {
  const w = words(key);
  if (w.length === 0) return false;
  const joined = w.join('');
  const credential =
    w.some((x) => CREDENTIAL_WORDS.has(x)) ||
    CREDENTIAL_STEMS.some((s) => joined.includes(s)) ||
    CREDENTIAL_PHRASES.some((p) => joined.includes(p));
  return credential && !BENIGN_LAST_WORD.has(w[w.length - 1]);
}

/** Heuristic for a bare `Bearer x` / `Basic x` / `token: x`: opaque material, not an English word ("Basic authentication failed"). */
function looksLikeSecret(v: string): boolean {
  if (v.length < 6) return false;
  if (/\d/.test(v) || /[._~+/=-]/.test(v)) return true;
  return /[a-z]/.test(v) && /[A-Z]/.test(v) && !/^[A-Z][a-z]+$/.test(v);
}

const SCHEMES = '(?:bearer|basic|digest|negotiate|token)';

export function sanitizeJobError(err: unknown, max = MAX_ERROR_LEN): string {
  const raw = (err instanceof Error ? err.message : typeof err === 'string' ? err : 'unknown error').slice(0, MAX_INPUT_LEN);
  return raw
    // PEM private keys
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[private key redacted]')
    // connection strings: scheme://user:pass@host and scheme://token@host -> scheme://***@host (host/provider kept)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]*@/gi, `$1${MASK}@`)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+@/gi, `$1${MASK}@`)
    .replace(/\b(rediss?:\/\/)\S+/gi, `$1${MASK}`)
    // self-describing tokens
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, MASK) // JWT
    .replace(/\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/g, MASK) // Stripe-style
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, MASK) // GitHub
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, MASK) // AWS access key id
    // Authorization header / field, with an optional scheme: keep the key and scheme, drop the credential
    .replace(
      new RegExp(`\\b((?:proxy-)?authorization["']?\\s*[:=]\\s*["']?)(?:(${SCHEMES})\\s+)?[^\\s,;"'&)}\\]]+`, 'gi'),
      (_m, head: string, scheme?: string) => `${head}${scheme ? `${scheme} ` : ''}${MASK}`,
    )
    // bare "Bearer <credential>" / "Basic <credential>"
    .replace(/\b(bearer|basic)\s+([A-Za-z0-9._~+/=-]{6,})/gi, (m, scheme: string, v: string) =>
      looksLikeSecret(v) ? `${scheme} ${MASK}` : m,
    )
    // Cookie / Set-Cookie header lines
    .replace(/\b((?:set-)?cookie\s*[:=]\s*)[^\r\n]+/gi, `$1${MASK}`)
    // key=value / key: value / "key": "value" with ANY credential-like key name
    .replace(
      /(["']?)([A-Za-z][A-Za-z0-9_.-]*)\1(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&)}\]"']+)/g,
      (m, q: string, key: string, sep: string, value: string) => {
        if (!isSensitiveKeyName(key) || /authorization/i.test(key) || value === MASK) return m; // authorization: dedicated rule above
        const quotedValue = value.startsWith('"') || value.startsWith("'");
        const bare = words(key).length === 1 && AMBIGUOUS_BARE.has(words(key)[0]);
        if (bare && sep.includes(':') && !q && !quotedValue && !looksLikeSecret(value)) return m; // "Invalid token: expired"
        const masked = quotedValue ? `${value[0]}${MASK}${value[0]}` : MASK;
        return `${q}${key}${q}${sep}${masked}`;
      },
    )
    .slice(0, max);
}
