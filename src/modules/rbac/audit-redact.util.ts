/**
 * V1.1.0 Task 04 - pure redaction applied by AuditLogService.record() to EVERY audit payload (before / after).
 * No Nest / Prisma imports (runs under plain node tests).
 *
 * A safety net, not a rewrite: clean payloads come out structurally identical, so existing producers and the
 * consumers that read audit_logs.before/after (order history, offloading, newsletter) see the same shape.
 * Only values under credential-like KEYS are replaced with a marker; the key itself stays, so a reader can still
 * see that the field was involved without learning its value.
 */
export const AUDIT_REDACTED = '[REDACTED]';
const MAX_DEPTH = 12;

// Exact (normalised) key names.
const EXACT = new Set([
  'password', 'passwd', 'pwd', 'passwordhash', 'currentpassword', 'newpassword', 'confirmpassword',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'sessiontoken', 'csrftoken', 'bearer',
  'authorization', 'cookie', 'setcookie', 'session', 'sessionid',
  'secret', 'clientsecret', 'apikey', 'apisecret', 'privatekey', 'credentials',
  'cvv', 'cvc', 'cardnumber', 'pan', 'pin', 'otp',
]);
// Suffixes: unsubscribeToken, stripeSecret, smtpPassword, webhookSecret, ...
const SUFFIXES = ['password', 'passwordhash', 'token', 'secret', 'apikey', 'privatekey'];

const norm = (k: string) => k.replace(/[^a-z0-9]/gi, '').toLowerCase();

export function isSensitiveAuditKey(key: string): boolean {
  const n = norm(key);
  if (!n) return false;
  if (EXACT.has(n)) return true;
  return SUFFIXES.some((s) => n.endsWith(s));
}

const isPlain = (v: unknown): v is Record<string, unknown> => {
  if (v === null || typeof v !== 'object') return false;
  const p = Object.getPrototypeOf(v) as object | null;
  return p === Object.prototype || p === null;
};

/** Deep copy with credential-like keys masked. Dates / Decimals / other class instances pass through untouched. Never mutates the input. */
export function redactAuditPayload<T>(value: T, depth = 0): T {
  if (Array.isArray(value)) {
    return (depth >= MAX_DEPTH ? value : value.map((v: unknown) => redactAuditPayload(v, depth + 1))) as unknown as T;
  }
  if (!isPlain(value)) return value;
  if (depth >= MAX_DEPTH) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = isSensitiveAuditKey(k) && v !== null && v !== undefined ? AUDIT_REDACTED : redactAuditPayload(v, depth + 1);
  }
  return out as T;
}

/**
 * Same redaction for code that writes `audit_logs` directly (`tx.auditLog.create({ data })`) instead of through
 * AuditLogService.record(): wrap the `data` object. Only `before` / `after` are touched; every other key, and a
 * missing / undefined `before` / `after`, is passed through exactly as given. Pure - it never receives the client, so
 * transaction clients and boundaries of the callers are unchanged.
 */
export function redactAuditData<T extends { before?: unknown; after?: unknown }>(data: T): T {
  const out = { ...data };
  if (out.before !== undefined) out.before = redactAuditPayload(out.before);
  if (out.after !== undefined) out.after = redactAuditPayload(out.after);
  return out;
}
