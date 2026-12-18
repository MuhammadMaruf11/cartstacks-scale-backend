import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream, promises as fs } from 'node:fs';
import { pipeline } from 'node:stream/promises';

const MAGIC = Buffer.from('BKUBAK01', 'ascii');
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface BackupKey { key: Buffer; version: string }

/** Fail fast in production for a malformed/mis-keyed rotation file without exposing key material. */
export async function validateBackupKeyConfiguration(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const active = await loadBackupKey(env);
  const path = env.BACKUP_ENCRYPTION_KEYRING_FILE?.trim();
  if (!path) throw new Error('BACKUP_ENCRYPTION_KEYRING_FILE is required so retained backups remain decryptable after key rotation.');
  let ring: unknown;
  try { ring = JSON.parse(await fs.readFile(path, 'utf8')); } catch { throw new Error('BACKUP_ENCRYPTION_KEYRING_FILE is not valid JSON.'); }
  if (!ring || typeof ring !== 'object' || Array.isArray(ring)) throw new Error('BACKUP_ENCRYPTION_KEYRING_FILE must contain a JSON object of retired key versions.');
  for (const [version, encoded] of Object.entries(ring as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(version) || version === active.version) throw new Error('BACKUP_ENCRYPTION_KEYRING_FILE contains an invalid or active key version.');
    if (typeof encoded !== 'string') throw new Error(`Retired backup encryption key version ${version} is invalid.`);
    const key = Buffer.from(encoded.trim(), 'base64');
    if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== encoded.trim().replace(/=+$/, '')) throw new Error(`Retired backup encryption key version ${version} must be base64-encoded 32-byte key material.`);
  }
}

/** The key is stable across restarts and is never generated or persisted by this module. */
export async function loadBackupKey(env: NodeJS.ProcessEnv = process.env, requestedVersion?: string): Promise<BackupKey> {
  let version = requestedVersion ?? (env.BACKUP_ENCRYPTION_KEY_VERSION ?? '').trim();
  let raw = '';
  const ringFile = env.BACKUP_ENCRYPTION_KEYRING_FILE?.trim();
  if (requestedVersion && ringFile) {
    let ring: unknown;
    try { ring = JSON.parse(await fs.readFile(ringFile, 'utf8')); } catch { throw new Error('BACKUP_ENCRYPTION_KEYRING_FILE is not valid JSON.'); }
    const oldKey = ring && typeof ring === 'object' && !Array.isArray(ring) ? (ring as Record<string, unknown>)[requestedVersion] : undefined;
    if (typeof oldKey === 'string') { raw = oldKey.trim(); version = requestedVersion; }
    else if (requestedVersion !== (env.BACKUP_ENCRYPTION_KEY_VERSION ?? '').trim()) throw new Error(`Backup encryption key version ${requestedVersion} is not available in BACKUP_ENCRYPTION_KEYRING_FILE.`);
  } else {
    const currentVersion = (env.BACKUP_ENCRYPTION_KEY_VERSION ?? '').trim();
    if (requestedVersion && requestedVersion !== currentVersion) throw new Error(`Backup encryption key version ${requestedVersion} is not available; configure it in BACKUP_ENCRYPTION_KEYRING_FILE.`);
    version = currentVersion;
    const file = env.BACKUP_ENCRYPTION_KEY_FILE?.trim();
    raw = file ? (await fs.readFile(file, 'utf8')).trim() : (env.BACKUP_ENCRYPTION_KEY ?? '').trim();
  }
  if (!raw) {
    const file = env.BACKUP_ENCRYPTION_KEY_FILE?.trim();
    raw = file ? (await fs.readFile(file, 'utf8')).trim() : (env.BACKUP_ENCRYPTION_KEY ?? '').trim();
  }
  if (!raw) throw new Error('Backup encryption is enabled but BACKUP_ENCRYPTION_KEY or BACKUP_ENCRYPTION_KEY_FILE is missing.');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64').replace(/=+$/, '') !== raw.replace(/=+$/, '')) throw new Error('BACKUP_ENCRYPTION_KEY must be a base64-encoded 32-byte AES-256 key.');
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(version)) throw new Error('BACKUP_ENCRYPTION_KEY_VERSION must be a non-secret identifier of 1-64 safe characters.');
  return { key, version };
}

export async function sha256File(file: string): Promise<{ sha256: string; bytes: number }> {
  const hash = createHash('sha256'); let bytes = 0;
  for await (const chunk of createReadStream(file)) { const b = chunk as Buffer; bytes += b.length; hash.update(b); }
  return { sha256: hash.digest('hex'), bytes };
}

/** Format: magic(8) || IV(12) || AES-256-GCM ciphertext || tag(16). Output is exclusive and mode 0600. */
export async function encryptBackupFile(source: string, target: string, key: Buffer): Promise<void> {
  if (key.length !== 32) throw new Error('Invalid backup encryption key.');
  const iv = randomBytes(IV_BYTES); const cipher = createCipheriv('aes-256-gcm', key, iv);
  const out = createWriteStream(target, { flags: 'wx', mode: 0o600 });
  try {
    await new Promise<void>((resolve, reject) => out.write(Buffer.concat([MAGIC, iv]), (e) => e ? reject(e) : resolve()));
    await pipeline(createReadStream(source), cipher, out);
    await fs.appendFile(target, cipher.getAuthTag());
    const handle = await fs.open(target, 'r+'); try { await handle.sync(); } finally { await handle.close(); }
  } catch (e) { await fs.unlink(target).catch(() => undefined); throw e; }
}

export async function decryptBackupFile(source: string, target: string, key: Buffer): Promise<void> {
  if (key.length !== 32) throw new Error('Invalid backup encryption key.');
  const st = await fs.lstat(source);
  if (!st.isFile() || st.isSymbolicLink() || st.size < MAGIC.length + IV_BYTES + TAG_BYTES + 1) throw new Error('Encrypted backup file is invalid.');
  const fh = await fs.open(source, 'r'); const header = Buffer.alloc(MAGIC.length + IV_BYTES); const tag = Buffer.alloc(TAG_BYTES);
  try {
    if ((await fh.read(header, 0, header.length, 0)).bytesRead !== header.length || !header.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('Encrypted backup header is invalid.');
    if ((await fh.read(tag, 0, TAG_BYTES, st.size - TAG_BYTES)).bytesRead !== TAG_BYTES) throw new Error('Encrypted backup authentication tag is missing.');
  } finally { await fh.close(); }
  const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(MAGIC.length)); decipher.setAuthTag(tag);
  try {
    const input = createReadStream(source, { start: header.length, end: st.size - TAG_BYTES - 1 });
    const out = createWriteStream(target, { flags: 'wx', mode: 0o600 });
    await pipeline(input, decipher, out);
    const handle = await fs.open(target, 'r+'); try { await handle.sync(); } finally { await handle.close(); }
  } catch { await fs.unlink(target).catch(() => undefined); throw new Error('Backup decryption/authentication failed.'); }
}
