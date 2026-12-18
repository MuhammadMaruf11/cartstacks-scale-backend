import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generated, notAvailable } from '../../common/integrity/archive-integrity.ts';
import { DbBackupStorage, StorageError } from './db-backup.storage.ts';
import { newJobRecord } from './db-backup.util.ts';

async function fixture(hasChecksum = true) {
  const root = await mkdtemp(join(tmpdir(), 'dbb-download-'));
  const storage = new DbBackupStorage(root);
  const id = 'DBB-20261210-A1B2C3';
  const bytes = Buffer.from('verified archive bytes');
  const checksum = createHash('sha256').update(bytes).digest('hex');
  const integrity = generated({ value: checksum, bytes: bytes.length, at: new Date(), scope: 'test archive' });
  const rec = newJobRecord({ id, now: new Date(), database: 'fixture', environment: 'test', requestedBy: 'test-admin' });
  await storage.createJob(rec);
  await storage.updateJob(id, { status: 'RUNNING' });
  await mkdir(storage.workDirOf(id), { recursive: true });
  const partial = storage.partialPathOf(id);
  await writeFile(partial, bytes);
  await storage.commit(id, partial, { id, status: 'COMPLETED', complete: true }, { bytes: bytes.length, sha256: checksum });
  await storage.updateJob(id, { status: 'COMPLETED', complete: true, integrity: hasChecksum ? integrity : notAvailable('legacy fixture'), sizeBytes: bytes.length, completedAt: new Date().toISOString() });
  return { root, storage, id, bytes };
}

test('download streams the recorded completed archive bytes and refuses checksum mismatch or missing files', async (t) => {
  const f = await fixture();
  t.after(() => rm(f.root, { recursive: true, force: true }));
  const d = await f.storage.openDownload(f.id);
  const chunks = [];
  for await (const chunk of d.stream) chunks.push(chunk);
  const downloaded = Buffer.concat(chunks);
  assert.deepEqual(downloaded, f.bytes);
  assert.equal(createHash('sha256').update(downloaded).digest('hex'), (await f.storage.readJob(f.id)).integrity.checksum.value);

  await chmod(f.storage.dumpPathOf(f.id), 0o600);
  await writeFile(f.storage.dumpPathOf(f.id), 'tampered bytes with the same general shape');
  await assert.rejects(() => f.storage.openDownload(f.id), (e) => e instanceof StorageError && e.kind === 'UNREADABLE');
  await rm(f.storage.dumpPathOf(f.id));
  await assert.rejects(() => f.storage.openDownload(f.id), (e) => e instanceof StorageError && e.kind === 'NOT_FOUND');

  const legacy = await fixture(false);
  t.after(() => rm(legacy.root, { recursive: true, force: true }));
  await assert.rejects(() => legacy.storage.openDownload(legacy.id), (e) => e instanceof StorageError && e.kind === 'UNREADABLE');
});
