import { createHash, randomBytes } from 'crypto';

// Recovery-link token: 256 bits from the OS CSPRNG, base64url (43 chars). Only the SHA-256 of it is stored, so a
// database read (or a backup) can never be turned into a working link. A random 256-bit value needs no salt/slow hash.
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export function generateRecoveryToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashRecoveryToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Cheap shape check before touching the database (rejects junk, oversized and non-string input). */
export function isPlausibleToken(token: unknown): token is string {
  return typeof token === 'string' && TOKEN_RE.test(token);
}
