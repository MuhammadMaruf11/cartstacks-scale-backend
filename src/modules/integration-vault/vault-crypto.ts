/**
 * V1.1.0 Task 07 - authenticated encryption for the Integration Credential Vault. Pure (node:crypto + node:fs only).
 *
 *  - AES-256-GCM, random 96-bit IV per encryption, 128-bit tag, versioned envelope:
 *      { v: 1, alg: 'aes-256-gcm', kid: <key version id>, iv, tag, ct }   (base64 fields; ciphertext only - never plaintext)
 *  - AAD binds a blob to its integration (a blob copied to another integration fails authentication).
 *  - The MASTER KEY never lives in the database: VAULT_ENCRYPTION_KEY (base64, 32 bytes) or VAULT_ENCRYPTION_KEY_FILE, with an
 *    explicit VAULT_ENCRYPTION_KEY_VERSION. Retired versions (needed to decrypt older blobs after a rotation) come from
 *    VAULT_ENCRYPTION_KEYRING_FILE (JSON { "<version>": "<base64 32-byte key>" }). Same conventions as modules/backups/backup-crypto.
 *  - A missing / malformed key is an ERROR. There is no default, no generated key and no plaintext fallback.
 *  - Error messages are fixed strings: they never contain key material, plaintext or ciphertext.
 */
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const VAULT_ENVELOPE_VERSION = 1;
export const VAULT_ALG = 'aes-256-gcm';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const AAD_PREFIX = 'cartstacks-vault:v1:';
const KID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export type VaultErrorCode =
  | 'KEY_MISSING' | 'KEY_INVALID' | 'KEY_VERSION_INVALID' | 'KEYRING_INVALID'
  | 'UNSUPPORTED_VERSION' | 'UNKNOWN_KEY_VERSION' | 'MALFORMED_ENVELOPE' | 'DECRYPT_FAILED';

export class VaultCryptoError extends Error {
  readonly code: VaultErrorCode;
  constructor(code: VaultErrorCode, message: string) {
    super(message);
    this.name = 'VaultCryptoError';
    this.code = code;
  }
}

export interface VaultEnvelope { v: 1; alg: 'aes-256-gcm'; kid: string; iv: string; tag: string; ct: string }
export interface VaultKeyring { active: { kid: string; key: Buffer }; retired: Map<string, Buffer> }

const b64 = (buf: Buffer) => buf.toString('base64');

/** base64 text -> exactly 32 bytes, with a strict round-trip so truncated / padded / non-base64 input is refused. */
export function parseKeyMaterial(text: string, errorCode: VaultErrorCode = 'KEY_INVALID'): Buffer {
  const trimmed = (text ?? '').trim();
  const key = Buffer.from(trimmed, 'base64');
  const normalised = (s: string) => s.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  if (key.length !== KEY_BYTES || normalised(key.toString('base64')) !== normalised(trimmed)) {
    throw new VaultCryptoError(errorCode, 'The vault encryption key must be base64-encoded 32-byte key material.');
  }
  return key;
}

export function loadVaultKeyring(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): VaultKeyring {
  const kid = (env.VAULT_ENCRYPTION_KEY_VERSION ?? '').trim();
  if (!KID_PATTERN.test(kid)) {
    throw new VaultCryptoError('KEY_VERSION_INVALID', 'VAULT_ENCRYPTION_KEY_VERSION is required: a non-secret identifier of 1-64 characters [A-Za-z0-9._-].');
  }
  const file = (env.VAULT_ENCRYPTION_KEY_FILE ?? '').trim();
  let raw = '';
  if (file) {
    try { raw = readFile(file).trim(); } catch { throw new VaultCryptoError('KEY_MISSING', 'VAULT_ENCRYPTION_KEY_FILE could not be read.'); }
  } else {
    raw = (env.VAULT_ENCRYPTION_KEY ?? '').trim();
  }
  if (!raw) throw new VaultCryptoError('KEY_MISSING', 'The vault is enabled but VAULT_ENCRYPTION_KEY or VAULT_ENCRYPTION_KEY_FILE is missing.');
  const active = { kid, key: parseKeyMaterial(raw) };

  const retired = new Map<string, Buffer>();
  const ringFile = (env.VAULT_ENCRYPTION_KEYRING_FILE ?? '').trim();
  if (ringFile) {
    let ring: unknown;
    try { ring = JSON.parse(readFile(ringFile)); } catch { throw new VaultCryptoError('KEYRING_INVALID', 'VAULT_ENCRYPTION_KEYRING_FILE is not readable JSON.'); }
    if (!ring || typeof ring !== 'object' || Array.isArray(ring)) throw new VaultCryptoError('KEYRING_INVALID', 'VAULT_ENCRYPTION_KEYRING_FILE must be a JSON object of retired key versions.');
    for (const [version, encoded] of Object.entries(ring as Record<string, unknown>)) {
      if (!KID_PATTERN.test(version) || version === kid || typeof encoded !== 'string') {
        throw new VaultCryptoError('KEYRING_INVALID', 'VAULT_ENCRYPTION_KEYRING_FILE contains an invalid or active key version.');
      }
      retired.set(version, parseKeyMaterial(encoded, 'KEYRING_INVALID'));
    }
  }
  return { active, retired };
}

export type VaultRuntimeDiagnostics = {
  enabled: boolean;
  activeKeyVersionConfigured: boolean;
  keySource: 'environment variable' | 'protected file' | 'missing';
  keyFormatValid: boolean;
  keyringConfigured: boolean;
  configurationValidation: 'passed';
  vaultConfigurationValid: boolean;
  reason: 'enabled' | 'opt-in-disabled' | 'key-version-missing-or-invalid' | 'key-source-missing-or-unreadable' | 'key-format-invalid' | 'keyring-invalid';
};

/** Safe startup diagnostics. This validates the same env object used by the vault and never returns key material. */
export function inspectVaultRuntimeConfiguration(
  env: NodeJS.ProcessEnv = process.env,
  readFile: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): VaultRuntimeDiagnostics {
  const enabled = ['true', '1'].includes((env.VAULT_ENABLED ?? '').trim().toLowerCase());
  const keyFile = (env.VAULT_ENCRYPTION_KEY_FILE ?? '').trim();
  const envKey = (env.VAULT_ENCRYPTION_KEY ?? '').trim();
  const keySource: VaultRuntimeDiagnostics['keySource'] = keyFile
    ? 'protected file'
    : envKey ? 'environment variable' : 'missing';
  const keyringConfigured = !!env.VAULT_ENCRYPTION_KEYRING_FILE?.trim();
  const keyVersion = (env.VAULT_ENCRYPTION_KEY_VERSION ?? '').trim();

  let keyFormatValid = false;
  if (keySource !== 'missing') {
    try {
      const raw = keyFile ? readFile(keyFile).trim() : envKey;
      parseKeyMaterial(raw);
      keyFormatValid = true;
    } catch { /* only the boolean is reported */ }
  }

  if (!enabled) return {
    enabled, activeKeyVersionConfigured: !!keyVersion, keySource, keyFormatValid, keyringConfigured,
    configurationValidation: 'passed', vaultConfigurationValid: false, reason: 'opt-in-disabled',
  };

  try {
    loadVaultKeyring(env, readFile);
    return {
      enabled, activeKeyVersionConfigured: !!keyVersion, keySource, keyFormatValid, keyringConfigured,
      configurationValidation: 'passed', vaultConfigurationValid: true, reason: 'enabled',
    };
  } catch (err) {
    const code = err instanceof VaultCryptoError ? err.code : undefined;
    const reason: VaultRuntimeDiagnostics['reason'] = code === 'KEY_VERSION_INVALID'
      ? 'key-version-missing-or-invalid'
      : code === 'KEY_MISSING'
        ? 'key-source-missing-or-unreadable'
        : code === 'KEY_INVALID'
          ? 'key-format-invalid'
          : 'keyring-invalid';
    return {
      enabled, activeKeyVersionConfigured: !!keyVersion, keySource, keyFormatValid, keyringConfigured,
      configurationValidation: 'passed', vaultConfigurationValid: false, reason,
    };
  }
}

export function isVaultEnvelope(x: unknown): x is VaultEnvelope {
  const e = x as Partial<VaultEnvelope> | null;
  return !!e && typeof e === 'object' && !Array.isArray(e) && typeof e.v === 'number' && typeof e.ct === 'string';
}

const aadFor = (aad: string) => Buffer.from(`${AAD_PREFIX}${aad}`, 'utf8');

/** Encrypts a JSON-serialisable value with the ACTIVE key. `aad` = the integration id the blob belongs to. */
export function encryptEnvelope(value: unknown, aad: string, ring: VaultKeyring): VaultEnvelope {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(VAULT_ALG, ring.active.key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadFor(aad));
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { v: VAULT_ENVELOPE_VERSION, alg: VAULT_ALG, kid: ring.active.kid, iv: b64(iv), tag: b64(cipher.getAuthTag()), ct: b64(ct) };
}

const decodeStrict = (s: unknown, bytes?: number): Buffer => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(s)) throw new VaultCryptoError('MALFORMED_ENVELOPE', 'The stored credential envelope is malformed.');
  const buf = Buffer.from(s, 'base64');
  if (bytes !== undefined && buf.length !== bytes) throw new VaultCryptoError('MALFORMED_ENVELOPE', 'The stored credential envelope is malformed.');
  return buf;
};

export function decryptEnvelope<T = unknown>(envelope: unknown, aad: string, ring: VaultKeyring): T {
  if (!isVaultEnvelope(envelope)) throw new VaultCryptoError('MALFORMED_ENVELOPE', 'The stored credential envelope is malformed.');
  if (envelope.v !== VAULT_ENVELOPE_VERSION) throw new VaultCryptoError('UNSUPPORTED_VERSION', 'The credential envelope version is not supported.');
  if (envelope.alg !== VAULT_ALG || typeof envelope.kid !== 'string') throw new VaultCryptoError('MALFORMED_ENVELOPE', 'The stored credential envelope is malformed.');
  const key = envelope.kid === ring.active.kid ? ring.active.key : ring.retired.get(envelope.kid);
  if (!key) throw new VaultCryptoError('UNKNOWN_KEY_VERSION', 'The key version that encrypted this credential is not available.');
  const iv = decodeStrict(envelope.iv, IV_BYTES);
  const tag = decodeStrict(envelope.tag, TAG_BYTES);
  const ct = decodeStrict(envelope.ct);
  try {
    const decipher = createDecipheriv(VAULT_ALG, key, iv, { authTagLength: TAG_BYTES });
    decipher.setAAD(aadFor(aad));
    decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')) as T;
  } catch {
    // wrong key, tampered iv/tag/ciphertext, or a blob moved to another integration: indistinguishable on purpose
    throw new VaultCryptoError('DECRYPT_FAILED', 'The stored credentials could not be decrypted (wrong key or modified data).');
  }
}

/** Version id of the key that encrypted an envelope (no secret), or undefined. */
export const envelopeKeyVersion = (e: unknown): string | undefined => (isVaultEnvelope(e) && typeof e.kid === 'string' ? e.kid : undefined);
