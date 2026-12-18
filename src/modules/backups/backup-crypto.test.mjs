import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decryptBackupFile, encryptBackupFile, loadBackupKey, sha256File, validateBackupKeyConfiguration } from './backup-crypto.ts';

test('AES-256-GCM encrypts and decrypts a backup and rejects a wrong key or damaged tag', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-backup-crypto-'));
  try {
    const source = join(root, 'plain.dump'); const encrypted = join(root, 'backup.enc'); const restored = join(root, 'restored.dump');
    const content = Buffer.alloc(512 * 1024, 0x42); await writeFile(source, content);
    const key = Buffer.alloc(32, 7); await encryptBackupFile(source, encrypted, key);
    if (process.platform !== 'win32') assert.equal((await stat(encrypted)).mode & 0o777, 0o600);
    assert.notDeepEqual(await readFile(encrypted), content);
    await decryptBackupFile(encrypted, restored, key);
    assert.deepEqual(await readFile(restored), content);
    const wrong = join(root, 'wrong.dump'); await assert.rejects(decryptBackupFile(encrypted, wrong, Buffer.alloc(32, 8)), /authentication failed/);
    const damaged = await readFile(encrypted); damaged[damaged.length - 1] ^= 1; await writeFile(encrypted, damaged);
    await assert.rejects(decryptBackupFile(encrypted, join(root, 'damaged.dump'), key), /authentication failed/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('key loading requires a stable configured 32-byte key and version, and resolves retired versions only from keyring', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-keyring-'));
  try {
    const current = Buffer.alloc(32, 1).toString('base64'); const old = Buffer.alloc(32, 2).toString('base64'); const file = join(root, 'ring.json');
    await writeFile(file, JSON.stringify({ v0: old }));
    await assert.rejects(loadBackupKey({ BACKUP_ENCRYPTION_KEY_VERSION: 'v1' }), /missing/);
    await assert.rejects(loadBackupKey({ BACKUP_ENCRYPTION_KEY: 'not-base64', BACKUP_ENCRYPTION_KEY_VERSION: 'v1' }), /32-byte/);
    const active = await loadBackupKey({ BACKUP_ENCRYPTION_KEY: current, BACKUP_ENCRYPTION_KEY_VERSION: 'v1' }); assert.equal(active.key.toString('base64'), current);
    const retired = await loadBackupKey({ BACKUP_ENCRYPTION_KEY: current, BACKUP_ENCRYPTION_KEY_VERSION: 'v1', BACKUP_ENCRYPTION_KEYRING_FILE: file }, 'v0');
    assert.equal(retired.key.toString('base64'), old); assert.equal(retired.version, 'v0');
    await assert.rejects(loadBackupKey({ BACKUP_ENCRYPTION_KEY: current, BACKUP_ENCRYPTION_KEY_VERSION: 'v1' }, 'v0'), /not available/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('SHA-256 helper streams and returns exact size', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-backup-hash-'));
  try { const file = join(root, 'dump'); await writeFile(file, 'backup-data'); const result = await sha256File(file); assert.equal(result.bytes, 11); assert.equal(result.sha256, '185b0198441f4e8cdb882a49cb5a5d34108aada752d520d41b39bacdfa613e2c'); }
  finally { await rm(root, { recursive: true, force: true }); }
});

test('production keyring validation checks every retained version and rejects active-key ambiguity', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-keyring-validate-'));
  try {
    const active = Buffer.alloc(32, 3).toString('base64'); const retired = Buffer.alloc(32, 4).toString('base64'); const file = join(root, 'ring.json');
    const env = { BACKUP_ENCRYPTION_KEY: active, BACKUP_ENCRYPTION_KEY_VERSION: 'v1', BACKUP_ENCRYPTION_KEYRING_FILE: file };
    await writeFile(file, JSON.stringify({ v0: retired })); await validateBackupKeyConfiguration(env);
    await writeFile(file, JSON.stringify({ v1: active })); await assert.rejects(validateBackupKeyConfiguration(env), /invalid or active key version/);
    await writeFile(file, JSON.stringify({ v0: 'bad' })); await assert.rejects(validateBackupKeyConfiguration(env), /32-byte key material/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
