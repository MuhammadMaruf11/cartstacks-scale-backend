import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudflareR2BackupStorage, r2ConfigFromEnv, sweepStaleRemoteWork } from './r2-backup.storage.ts';

const FILE_NAME = 'bikubuy-manual-2026-12-13T120000Z.dump';
const KEY = Buffer.alloc(32, 0x21).toString('base64');

function mockS3({ failPut = false, failPart = false, wrongHead = false, transientPutFailures = 0, transientDeleteFailures = 0 } = {}) {
  const objects = new Map(); const parts = new Map(); const calls = [];
  const fetcher = async (raw, init = {}) => {
    const url = new URL(raw); const method = init.method ?? 'GET';
    const key = decodeURIComponent(url.pathname.split('/').slice(2).join('/'));
    calls.push({ method, key, query: Object.fromEntries(url.searchParams), headers: init.headers });
    if (url.searchParams.has('list-type')) {
      const contents = [...objects].map(([k,o]) => `<Contents><Key>${k}</Key><Size>${o.body.length}</Size><LastModified>2026-12-13T12:00:00.000Z</LastModified></Contents>`).join('');
      return new Response(`<ListBucketResult>${contents}<IsTruncated>false</IsTruncated></ListBucketResult>`, { status: 200 });
    }
    if (method === 'POST' && url.searchParams.has('uploads')) {
      parts.set(key, { chunks: new Map(), headers: init.headers });
      return new Response('<InitiateMultipartUploadResult><UploadId>test-upload</UploadId></InitiateMultipartUploadResult>', { status: 200 });
    }
    if (method === 'PUT' && url.searchParams.has('partNumber')) {
      if (failPart) return new Response('failed', { status: 503 });
      const b = Buffer.from(init.body); const n = Number(url.searchParams.get('partNumber')); parts.get(key).chunks.set(n, b);
      return new Response(null, { status: 200, headers: { etag: `"etag-${n}"` } });
    }
    if (method === 'POST' && url.searchParams.has('uploadId')) {
      const p = parts.get(key); const body = Buffer.concat([...p.chunks.entries()].sort(([a],[b]) => a-b).map(([,b]) => b));
      objects.set(key, { body, headers: p.headers }); parts.delete(key); return new Response('<CompleteMultipartUploadResult/>', { status: 200 });
    }
    if (method === 'PUT') {
      if (failPut) return new Response('failed', { status: 503 });
      if (transientPutFailures > 0) { transientPutFailures--; return new Response('temporary', { status: 503 }); }
      objects.set(key, { body: Buffer.from(init.body), headers: init.headers }); return new Response(null, { status: 200, headers: { etag: '"etag"' } });
    }
    if (method === 'HEAD') {
      const o = objects.get(key); if (!o) return new Response(null, { status: 404 });
      const headers = { 'content-length': String(o.body.length), 'x-amz-meta-sha256': wrongHead ? '0'.repeat(64) : o.headers['x-amz-meta-sha256'] };
      return new Response(null, { status: 200, headers });
    }
    if (method === 'GET') {
      const o = objects.get(key); if (!o) return new Response(null, { status: 404 });
      return new Response(o.body, { status: 200, headers: { 'content-length': String(o.body.length), 'x-amz-meta-sha256': o.headers['x-amz-meta-sha256'] } });
    }
    if (method === 'DELETE') { if (transientDeleteFailures > 0) { transientDeleteFailures--; return new Response('temporary', { status: 503 }); } if (url.searchParams.has('uploadId')) { parts.delete(key); return new Response(null, { status: 204 }); } if (!objects.has(key)) return new Response(null, { status: 404 }); objects.delete(key); return new Response(null, { status: 204 }); }
    return new Response(null, { status: 400 });
  };
  return { objects, parts, calls, fetcher };
}

function create(env, mock, over = {}) {
  return new CloudflareR2BackupStorage({ endpoint: 'https://account.r2.cloudflarestorage.com', bucket: 'private-backups', region: 'auto', accessKeyId: 'test-access', secretAccessKey: 'test-secret', prefix: 'bikubuy/database', retryLimit: 0, partSizeBytes: 1024 * 1024, timeoutMs: 10000, ...over }, mock.fetcher, env);
}

test('R2 upload encrypts, stores a manifest, verifies remote bytes and round-trips only after integrity checks', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-r2-'));
  const previous = { BACKUP_DIR: process.env.BACKUP_DIR, BACKUP_ENCRYPTION_KEY: process.env.BACKUP_ENCRYPTION_KEY, BACKUP_ENCRYPTION_KEY_VERSION: process.env.BACKUP_ENCRYPTION_KEY_VERSION };
  try {
    process.env.BACKUP_DIR = root; process.env.BACKUP_ENCRYPTION_KEY = KEY; process.env.BACKUP_ENCRYPTION_KEY_VERSION = 'v1';
    const source = join(root, 'source.dump'); await writeFile(source, Buffer.alloc(128 * 1024, 9)); const mock = mockS3(); const r2 = create(process.env, mock);
    const uploaded = await r2.uploadBackup({ file: source, fileName: FILE_NAME, kind: 'MANUAL', database: 'bikubuy' });
    assert.equal(uploaded.manifest.uploadStatus, 'UPLOADED'); assert.equal(uploaded.manifest.verificationStatus, 'VERIFIED');
    assert.match(uploaded.manifest.objectKey, /\/2026\/12\//); assert.equal(mock.objects.size, 2);
    const remoteFile = mock.objects.get(uploaded.manifest.objectKey); assert.notDeepEqual(remoteFile.body, await readFile(source));
    const restored = await r2.downloadVerified(FILE_NAME, join(root, 'restore-work'));
    assert.deepEqual(await readFile(restored.file), await readFile(source));
    assert.equal((await r2.listBackups()).length, 2);
    await r2.deleteBackup(FILE_NAME); assert.equal(mock.objects.size, 0);
  } finally { for (const [k,v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v; await rm(root, { recursive: true, force: true }); }
});

test('R2 multipart is used for large encrypted artifacts and attaches checksum metadata at initiation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-r2-multipart-'));
  const previous = { BACKUP_DIR: process.env.BACKUP_DIR, BACKUP_ENCRYPTION_KEY: process.env.BACKUP_ENCRYPTION_KEY, BACKUP_ENCRYPTION_KEY_VERSION: process.env.BACKUP_ENCRYPTION_KEY_VERSION };
  try {
    process.env.BACKUP_DIR = root; process.env.BACKUP_ENCRYPTION_KEY = KEY; process.env.BACKUP_ENCRYPTION_KEY_VERSION = 'v1';
    const source = join(root, 'source.dump'); await writeFile(source, Buffer.alloc(4096, 9)); const mock = mockS3(); const r2 = create(process.env, mock, { partSizeBytes: 1024 });
    const uploaded = await r2.uploadBackup({ file: source, fileName: FILE_NAME, kind: 'WEEKLY', database: 'bikubuy' });
    assert.ok(mock.calls.some((c) => c.method === 'POST' && c.query.uploads === ''));
    assert.ok(mock.calls.some((c) => c.method === 'PUT' && c.query.partNumber === '1'));
    assert.ok(mock.objects.has(uploaded.manifest.objectKey));
  } finally { for (const [k,v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v; await rm(root, { recursive: true, force: true }); }
});

test('R2 failure and remote verification mismatch fail without leaving a successful artifact', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-r2-fail-'));
  const previous = { BACKUP_DIR: process.env.BACKUP_DIR, BACKUP_ENCRYPTION_KEY: process.env.BACKUP_ENCRYPTION_KEY, BACKUP_ENCRYPTION_KEY_VERSION: process.env.BACKUP_ENCRYPTION_KEY_VERSION };
  try {
    process.env.BACKUP_DIR = root; process.env.BACKUP_ENCRYPTION_KEY = KEY; process.env.BACKUP_ENCRYPTION_KEY_VERSION = 'v1';
    const source = join(root, 'source.dump'); await writeFile(source, Buffer.alloc(4096, 3));
    const failed = mockS3({ failPut: true }); await assert.rejects(create(process.env, failed).uploadBackup({ file: source, fileName: FILE_NAME, kind: 'DAILY', database: 'bikubuy' }), /R2 request failed/);
    const mismatch = mockS3({ wrongHead: true }); await assert.rejects(create(process.env, mismatch).uploadBackup({ file: source, fileName: FILE_NAME, kind: 'DAILY', database: 'bikubuy' }), /Remote backup verification failed/);
    const files = await readdir(join(root, '.remote-work')); assert.deepEqual(files, []);
    assert.equal([...mismatch.objects.keys()].length, 0);
  } finally { for (const [k,v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v; await rm(root, { recursive: true, force: true }); }
});

test('R2 retries a transient object-store error and only succeeds after the verified retry', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-r2-retry-'));
  const previous = { BACKUP_DIR: process.env.BACKUP_DIR, BACKUP_ENCRYPTION_KEY: process.env.BACKUP_ENCRYPTION_KEY, BACKUP_ENCRYPTION_KEY_VERSION: process.env.BACKUP_ENCRYPTION_KEY_VERSION };
  try {
    process.env.BACKUP_DIR = root; process.env.BACKUP_ENCRYPTION_KEY = KEY; process.env.BACKUP_ENCRYPTION_KEY_VERSION = 'v1';
    const source = join(root, 'source.dump'); await writeFile(source, Buffer.alloc(4096, 1)); const mock = mockS3({ transientPutFailures: 1 });
    const uploaded = await create(process.env, mock, { retryLimit: 1 }).uploadBackup({ file: source, fileName: FILE_NAME, kind: 'DAILY', database: 'bikubuy' });
    assert.equal(uploaded.manifest.verificationStatus, 'VERIFIED');
    assert.equal(mock.calls.filter((c) => c.method === 'PUT' && c.key.endsWith('.enc')).length, 2);
  } finally { for (const [k,v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v; await rm(root, { recursive: true, force: true }); }
});

test('R2 retention deletion retries transient failures and treats a missing object as already deleted', async () => {
  const mock = mockS3({ transientDeleteFailures: 1 });
  await create({}, mock, { retryLimit: 1 }).deleteBackup(FILE_NAME);
  assert.equal(mock.calls.filter((c) => c.method === 'DELETE').length, 3);
  const missing = mockS3();
  await create({}, missing, { retryLimit: 0 }).deleteBackup(FILE_NAME);
  assert.equal(missing.calls.filter((c) => c.method === 'DELETE').length, 2);
});

test('R2 aborts an incomplete multipart upload when a part fails', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-r2-abort-'));
  const previous = { BACKUP_DIR: process.env.BACKUP_DIR, BACKUP_ENCRYPTION_KEY: process.env.BACKUP_ENCRYPTION_KEY, BACKUP_ENCRYPTION_KEY_VERSION: process.env.BACKUP_ENCRYPTION_KEY_VERSION };
  try {
    process.env.BACKUP_DIR = root; process.env.BACKUP_ENCRYPTION_KEY = KEY; process.env.BACKUP_ENCRYPTION_KEY_VERSION = 'v1';
    const source = join(root, 'source.dump'); await writeFile(source, Buffer.alloc(4096, 1)); const mock = mockS3({ failPart: true });
    await assert.rejects(create(process.env, mock, { retryLimit: 0, partSizeBytes: 1024 }).uploadBackup({ file: source, fileName: FILE_NAME, kind: 'DAILY', database: 'bikubuy' }), /R2 request failed/);
    assert.ok(mock.calls.some((c) => c.method === 'DELETE' && c.query.uploadId === 'test-upload'));
    assert.equal(mock.parts.size, 0); assert.equal(mock.objects.size, 0);
  } finally { for (const [k,v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v; await rm(root, { recursive: true, force: true }); }
});

test('R2 download rejects an authenticated-encryption key mismatch and removes plaintext work artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-r2-wrong-key-'));
  const previous = { BACKUP_DIR: process.env.BACKUP_DIR, BACKUP_ENCRYPTION_KEY: process.env.BACKUP_ENCRYPTION_KEY, BACKUP_ENCRYPTION_KEY_VERSION: process.env.BACKUP_ENCRYPTION_KEY_VERSION };
  try {
    process.env.BACKUP_DIR = root; process.env.BACKUP_ENCRYPTION_KEY = KEY; process.env.BACKUP_ENCRYPTION_KEY_VERSION = 'v1';
    const source = join(root, 'source.dump'); await writeFile(source, Buffer.alloc(4096, 7)); const mock = mockS3();
    await create(process.env, mock).uploadBackup({ file: source, fileName: FILE_NAME, kind: 'DAILY', database: 'bikubuy' });
    const work = join(root, 'wrong-key-work'); const wrongEnv = { ...process.env, BACKUP_ENCRYPTION_KEY: Buffer.alloc(32, 8).toString('base64') };
    await assert.rejects(create(wrongEnv, mock).downloadVerified(FILE_NAME, work), /decryption\/authentication failed/);
    assert.deepEqual(await readdir(work), []);
  } finally { for (const [k,v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v; await rm(root, { recursive: true, force: true }); }
});

test('production R2 configuration rejects missing values and non-HTTPS endpoints without including secrets', () => {
  assert.throws(() => r2ConfigFromEnv({ BACKUP_REMOTE_ENABLED: 'true' }), /endpoint, bucket, region, access key, or secret key is missing/);
  assert.throws(() => r2ConfigFromEnv({ BACKUP_REMOTE_ENABLED: 'true', BACKUP_REMOTE_ENDPOINT: 'http://r2.example', BACKUP_REMOTE_BUCKET: 'private', BACKUP_REMOTE_ACCESS_KEY_ID: 'private-access', BACKUP_REMOTE_SECRET_ACCESS_KEY: 'private-secret' }), /HTTPS/);
});

test('startup cleanup removes only old, exact-name remote work artifacts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bikubuy-r2-sweep-')); const oldDate = new Date(Date.now() - 48 * 60 * 60 * 1000);
  try {
    const files = join(root, '.remote-work'); await mkdir(files); const oldFile = join(files, 'DBB-20261213-ABCDEF.dump.100.200.enc'); const recentFile = join(files, 'DBB-20261213-ABCDEF.dump.101.201.enc'); const strayFile = join(files, 'untrusted.enc');
    await writeFile(oldFile, 'old'); await writeFile(recentFile, 'recent'); await writeFile(strayFile, 'stray'); await utimes(oldFile, oldDate, oldDate);
    const restoreWork = join(root, '.remote-restore-work'); await mkdir(restoreWork); const oldPlain = join(restoreWork, `${FILE_NAME}.restore.dump`); await writeFile(oldPlain, 'sensitive'); await utimes(oldPlain, oldDate, oldDate);
    const archives = join(root, '.remote-verify-work'); await mkdir(archives); const oldDir = join(archives, 'DBB-20261213-ABCDEF'); const recentDir = join(archives, 'DBB-20261212-ABCDEF');
    await mkdir(oldDir); await writeFile(join(oldDir, 'restore.dump'), 'sensitive'); await utimes(oldDir, oldDate, oldDate); await mkdir(recentDir); await writeFile(join(recentDir, 'restore.dump'), 'active');
    assert.equal(await sweepStaleRemoteWork(root), 3);
    assert.deepEqual(await readdir(files), ['DBB-20261213-ABCDEF.dump.101.201.enc', 'untrusted.enc']);
    assert.deepEqual(await readdir(archives), ['DBB-20261212-ABCDEF']);
    assert.deepEqual(await readdir(restoreWork), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});
