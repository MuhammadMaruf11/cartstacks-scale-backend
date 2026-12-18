import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'crypto';
import { cleanEnv, type EnvSource } from '../../config/smtp.config';

/**
 * Unsubscribe tokens are AES-256-GCM sealed (authenticated encryption), not a readable/signed id:
 *  - non-guessable: 96-bit random IV + a secret key; there is nothing to enumerate;
 *  - tamper-proof: any change to any byte fails the GCM tag, and the token is useless without the server secret;
 *  - private: the address and campaign are INSIDE the ciphertext, so the URL (which ends up in mail-client logs,
 *    proxies and referrers) exposes no e-mail address, phone number or database id;
 *  - stateless: no lookup table and no per-recipient column, so it works for any audience (purchasers included).
 * Tokens carry no expiry on purpose: an unsubscribe link must keep working for as long as the mail exists.
 */
export type SuppressibleChannel = 'EMAIL' | 'WHATSAPP' | 'SMS';

export interface UnsubscribePayload {
  channel: SuppressibleChannel;
  /** normalised e-mail or international phone digits */
  target: string;
  campaignId?: string;
}

export interface UnsubscribeSecrets {
  current: string;
  /** accepted for verification only, so the secret can be rotated without breaking links already in inboxes */
  previous?: string;
}

const VERSION = 'v1';
const AAD = Buffer.from('bikubuy:unsubscribe:v1');
const MAX_TOKEN_LENGTH = 1200;
const CH: Record<SuppressibleChannel, string> = { EMAIL: 'E', WHATSAPP: 'W', SMS: 'S' };
const CH_REV: Record<string, SuppressibleChannel> = { E: 'EMAIL', W: 'WHATSAPP', S: 'SMS' };
export const MIN_SECRET_LENGTH = 32;

const keyOf = (secret: string) =>
  createHash('sha256').update(`bikubuy-unsubscribe-v1\0${secret}`).digest();
const b64u = (b: Buffer) => b.toString('base64url');

export function createUnsubscribeToken(
  p: UnsubscribePayload,
  secrets: UnsubscribeSecrets,
): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keyOf(secrets.current), iv);
  cipher.setAAD(AAD);
  const json = JSON.stringify({ c: CH[p.channel], t: p.target, ...(p.campaignId ? { g: p.campaignId } : {}) });
  const ct = Buffer.concat([cipher.update(json, 'utf8'), cipher.final()]);
  return `${VERSION}.${b64u(Buffer.concat([iv, ct, cipher.getAuthTag()]))}`;
}

function open(token: string, secret: string): UnsubscribePayload | null {
  const raw = Buffer.from(token.slice(VERSION.length + 1), 'base64url');
  if (raw.length < 12 + 16 + 2) return null;
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const decipher = createDecipheriv('aes-256-gcm', keyOf(secret), iv);
  decipher.setAAD(AAD);
  decipher.setAuthTag(tag);
  const json = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  const o = JSON.parse(json) as { c?: string; t?: string; g?: string };
  const channel = o.c ? CH_REV[o.c] : undefined;
  if (!channel || typeof o.t !== 'string' || o.t.length === 0 || o.t.length > 254) return null;
  return { channel, target: o.t, ...(typeof o.g === 'string' ? { campaignId: o.g } : {}) };
}

/** Returns the payload, or null for ANY problem (malformed, tampered, wrong key). Never throws. */
export function verifyUnsubscribeToken(
  token: unknown,
  secrets: UnsubscribeSecrets,
): UnsubscribePayload | null {
  if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH || !token.startsWith(`${VERSION}.`))
    return null;
  for (const secret of [secrets.current, secrets.previous]) {
    if (!secret) continue;
    try {
      const p = open(token, secret);
      if (p) return p;
    } catch {
      /* wrong key / tampered: try the next secret */
    }
  }
  return null;
}

/**
 * NEWSLETTER_UNSUBSCRIBE_SECRET (>= 32 chars, required for marketing email) and optionally
 * NEWSLETTER_UNSUBSCRIBE_SECRET_PREVIOUS (verification only, for rotation). Returns the problem by NAME, never a value.
 */
export function readUnsubscribeSecrets(src: EnvSource): {
  secrets: UnsubscribeSecrets | null;
  problem?: string;
} {
  const get = (k: string) => cleanEnv(typeof src === 'function' ? src(k) : src[k]);
  const current = get('NEWSLETTER_UNSUBSCRIBE_SECRET');
  if (!current)
    return { secrets: null, problem: 'NEWSLETTER_UNSUBSCRIBE_SECRET is not set' };
  if (current.length < MIN_SECRET_LENGTH)
    return {
      secrets: null,
      problem: `NEWSLETTER_UNSUBSCRIBE_SECRET must be at least ${MIN_SECRET_LENGTH} characters`,
    };
  const previous = get('NEWSLETTER_UNSUBSCRIBE_SECRET_PREVIOUS');
  return {
    secrets: {
      current,
      ...(previous && previous.length >= MIN_SECRET_LENGTH ? { previous } : {}),
    },
  };
}

/** a***@gmail.com / ********5678: enough for the owner to recognise it, not enough to harvest it. */
export function maskTarget(channel: SuppressibleChannel, target: string): string {
  if (channel === 'EMAIL') {
    const [local, domain] = target.split('@');
    return domain ? `${local.slice(0, 1)}***@${domain}` : '***';
  }
  return target.length > 4 ? `${'*'.repeat(target.length - 4)}${target.slice(-4)}` : '****';
}
