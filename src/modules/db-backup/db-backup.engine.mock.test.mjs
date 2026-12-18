import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DbBackupEngine } from './db-backup.engine.ts';
import { DbBackupStorage } from './db-backup.storage.ts';
import { configFromEnv } from './db-backup.util.ts';

test('manual backup job completes with checksum metadata using isolated dump and database mocks', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dbb-engine-mock-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new DbBackupStorage(root);
  const engine = new DbBackupEngine({
    storage,
    cfg: configFromEnv({ DB_BACKUP_DIR: root, DB_BACKUP_MIN_FREE_MB: '0' }),
    now: () => new Date('2026-12-10T00:00:00.000Z'),
    sourceUrl: () => 'postgresql://mock-user:mock-password@mock.invalid:5432/mockdb',
    environment: 'test',
    probeTool: async () => ({ major: 16, text: '16.4' }),
    serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 100 }),
    captureRoleSnapshot: async () => null,
    runDump: async ({ args }) => {
      const output = args.find((arg) => arg.startsWith('--file='))?.slice('--file='.length);
      assert.ok(output);
      await writeFile(output, Buffer.from('PGDMP mock archive'));
      return { code: 0, signal: null, stdout: '', stderr: '' };
    },
  });

  const queued = await engine.enqueue('authorized-admin');
  assert.equal(queued.status, 'QUEUED');
  await engine.idle();
  const completed = await storage.readJob(queued.id);
  assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.complete, true);
  assert.equal(completed.integrity.checksum.status, 'GENERATED');
  assert.equal(completed.integrity.checksum.bytes, completed.sizeBytes);
  assert.equal((await storage.openDownload(queued.id)).bytes, completed.sizeBytes);
});

test('manual backup failure is recorded and never offered for download', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dbb-engine-failure-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new DbBackupStorage(root);
  const engine = new DbBackupEngine({
    storage,
    cfg: configFromEnv({ DB_BACKUP_DIR: root, DB_BACKUP_MIN_FREE_MB: '0' }),
    now: () => new Date('2026-12-10T00:00:00.000Z'),
    sourceUrl: () => 'postgresql://mock-user:mock-password@mock.invalid:5432/mockdb',
    environment: 'test',
    probeTool: async () => ({ major: 16, text: '16.4' }),
    serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 100 }),
    captureRoleSnapshot: async () => null,
    runDump: async () => { throw new Error('mock dump failure'); },
  });
  const queued = await engine.enqueue('authorized-admin');
  await engine.idle();
  const failed = await storage.readJob(queued.id);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.complete, false);
  assert.equal(failed.integrity.checksum.status, 'NOT_AVAILABLE');
  await assert.rejects(() => storage.openDownload(queued.id), (e) => e.kind === 'NOT_FOUND');
});

test('scheduled backup records verified R2 evidence and its real schedule kind before it reaches COMPLETED', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dbb-engine-r2-')); t.after(() => rm(root, { recursive: true, force: true })); let uploadedKind = '';
  const storage = new DbBackupStorage(root); let uploadedName = '';
  const engine = new DbBackupEngine({
    storage, cfg: configFromEnv({ DB_BACKUP_DIR: root, DB_BACKUP_MIN_FREE_MB: '0' }), now: () => new Date('2026-12-13T00:00:00.000Z'),
    sourceUrl: () => 'postgresql://mock-user:mock-password@mock.invalid:5432/mockdb', environment: 'test', probeTool: async () => ({ major: 16, text: '16.4' }),
    serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 100 }), captureRoleSnapshot: async () => null,
    runDump: async ({ args }) => { const output = args.find((arg) => arg.startsWith('--file='))?.slice('--file='.length); await writeFile(output, Buffer.from('PGDMP mock archive')); return { code: 0, signal: null, stdout: '', stderr: '' }; },
    remoteEnabled: true,
    remoteStore: {
      uploadBackup: async ({ file, fileName, kind }) => { uploadedName = fileName; uploadedKind = kind; const bytes = await import('node:fs/promises').then(({ readFile }) => readFile(file)); const checksum = createHash('sha256').update(bytes).digest('hex'); return { localPlainSha256: checksum, localPlainBytes: bytes.length, manifest: { objectKey: 'private/object.enc', manifestKey: 'private/object.manifest.json', encryptedSha256: 'a'.repeat(64), encryptedBytes: bytes.length + 36, keyVersion: 'v1' } }; },
      downloadVerified: async (_name, workDir) => { const { mkdir, writeFile } = await import('node:fs/promises'); await mkdir(workDir, { recursive: true }); const file = join(workDir, 'verified.dump'); const bytes = Buffer.from('PGDMP mock archive'); await writeFile(file, bytes); return { file, manifest: { originalSha256: createHash('sha256').update(bytes).digest('hex'), originalBytes: bytes.length } }; },
      deleteBackup: async () => undefined, listBackups: async () => [],
    },
  });
  const queued = await engine.enqueue(null, 'WEEKLY'); await engine.idle(); const completed = await storage.readJob(queued.id);
  assert.equal(uploadedName, `${queued.id}.dump`); assert.equal(uploadedKind, 'WEEKLY'); assert.equal(completed.scheduleType, 'WEEKLY'); assert.equal(completed.status, 'COMPLETED');
  assert.equal(completed.remoteBackup.status, 'VERIFIED'); assert.equal(completed.remoteBackup.keyVersion, 'v1');
});

test('R2 upload or downloaded verification failure makes the job FAILED and prevents a completed local artifact', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dbb-engine-r2-failed-')); t.after(() => rm(root, { recursive: true, force: true }));
  const storage = new DbBackupStorage(root); const engine = new DbBackupEngine({
    storage, cfg: configFromEnv({ DB_BACKUP_DIR: root, DB_BACKUP_MIN_FREE_MB: '0' }), now: () => new Date('2026-12-13T00:00:00.000Z'),
    sourceUrl: () => 'postgresql://mock-user:mock-password@mock.invalid:5432/mockdb', environment: 'test', probeTool: async () => ({ major: 16, text: '16.4' }),
    serverInfo: async () => ({ versionNum: '160004', databaseSizeBytes: 100 }), captureRoleSnapshot: async () => null,
    runDump: async ({ args }) => { const output = args.find((arg) => arg.startsWith('--file='))?.slice('--file='.length); await writeFile(output, Buffer.from('PGDMP mock archive')); return { code: 0, signal: null, stdout: '', stderr: '' }; },
    remoteEnabled: true, remoteStore: { uploadBackup: async () => { throw new Error('R2 unavailable'); }, downloadVerified: async () => { throw new Error('must not download'); }, deleteBackup: async () => undefined, listBackups: async () => [] },
  });
  const queued = await engine.enqueue('authorized-admin'); await engine.idle(); const failed = await storage.readJob(queued.id);
  assert.equal(failed.status, 'FAILED'); assert.equal(failed.complete, false); assert.equal(failed.remoteBackup, null);
  await assert.rejects(() => storage.openDownload(queued.id), (e) => e.kind === 'NOT_FOUND');
});
