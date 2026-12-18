import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { HANDOFF, artifactPaths, backupRootFromEnv, validateMountPlan, verifyArtifactDirectory } from './restore-artifact-handoff.mjs';

const archive = Buffer.from('synthetic custom-format fixture');
const sha256 = createHash('sha256').update(archive).digest('hex');
const expected = { id: HANDOFF.id, bytes: archive.length, sha256 };
const checksum = { status: 'GENERATED', algorithm: 'SHA-256', bytes: archive.length, value: sha256 };
const job = { id: HANDOFF.id, status: 'COMPLETED', complete: true, sizeBytes: archive.length, integrity: { checksum } };
const manifest = { id: HANDOFF.id, status: 'COMPLETED', complete: true, sizeBytes: archive.length, integrity: { checksum } };

function topology() {
  const network = 'bikubuy-backup-verification_restore-net';
  const source = { Name: '/cartstacks_backend', Config: { Env: ['BACKUP_DIR=/var/backups/bikubuy'] }, Mounts: [{ Type: 'volume', Name: 'backend-codex_backups', Destination: '/var/backups/bikubuy' }] };
  const target = { Name: '/bikubuy_backup_verify_api', State: { Running: true }, Config: { Labels: { 'com.docker.compose.project': HANDOFF.targetProject }, Env: ['DB_BACKUP_DIR=/backup-artifacts', 'RESTORE_TEST_MARKER=bikubuy-disposable-restore-env-v1', 'RESTORE_TEST_ADMIN_URL=postgresql://restore_admin:secret@verification-restore-pg:5432/postgres', 'RESTORE_TEST_ALLOWED_TARGETS=verification-restore-pg:5432', 'DATABASE_URL=postgresql://source:secret@verification-source-pg:5432/bikubuy_verification_source'] }, Mounts: [{ Type: 'volume', Name: 'verification_backup_artifacts', Destination: '/backup-artifacts', RW: true }], NetworkSettings: { Networks: { [network]: { Aliases: ['api'] } } } };
  const restore = { Name: '/bikubuy_backup_verify_restore_pg', State: { Running: true, Health: { Status: 'healthy' } }, Config: { Image: 'postgres:16-alpine', Labels: { 'com.docker.compose.project': HANDOFF.targetProject, 'com.docker.compose.service': 'verification-restore-pg', 'com.bikubuy.disposable': 'true', 'com.bikubuy.purpose': 'phase-09-harness-owned-restore-target', 'com.bikubuy.restore-marker': 'bikubuy-disposable-restore-env-v1' } }, HostConfig: { Tmpfs: { '/var/lib/postgresql/data': '' } }, Mounts: [{ Type: 'bind', Source: '/repo/docker/restore-test/10-disposable-marker.sql', Destination: '/docker-entrypoint-initdb.d/10-disposable-marker.sql', Mode: 'ro', RW: false }], NetworkSettings: { Networks: { [network]: { Aliases: ['verification-restore-pg'] } }, Ports: { '5432/tcp': [{ HostIp: '127.0.0.1', HostPort: '45432' }] } } };
  const sourcePg = { Name: '/bikubuy_backup_verify_source_pg', State: { Running: true }, Config: { Image: 'postgres:16-alpine', Labels: { 'com.docker.compose.project': HANDOFF.targetProject, 'com.bikubuy.disposable': 'true', 'com.bikubuy.purpose': 'phase-09-backup-verification-source' } }, NetworkSettings: { Networks: { 'bikubuy-backup-verification_source-net': { Aliases: ['verification-source-pg'] } } } };
  const protectedPg = { Name: '/cartstacks_postgres', NetworkSettings: { Networks: { cartstacks_default: {} } } };
  return { source, target, restore, sourcePg, protectedPg };
}

test('artifact resolution derives only the approved id path and rejects arbitrary ids/roots', () => {
  const paths = artifactPaths('/var/backups/bikubuy/db-backup');
  assert.equal(paths.dump, '/var/backups/bikubuy/db-backup/2026/12/DBB-20261210-AC52C5/database.dump');
  assert.equal(paths.job, '/var/backups/bikubuy/db-backup/.jobs/DBB-20261210-AC52C5.json');
  assert.throws(() => artifactPaths('/tmp', '../cartstacks.dump'));
  assert.throws(() => artifactPaths('/tmp/../protected'));
  assert.equal(backupRootFromEnv({ BACKUP_DIR: '/var/backups/bikubuy' }), '/var/backups/bikubuy/db-backup');
});

test('verified handoff reads a regular archive and matches job, manifest, exact size and SHA-256', async () => {
  const root = await mkdtemp(join(tmpdir(), 'phase09-handoff-'));
  try {
    const p = artifactPaths(root); await mkdir(join(root, '2026/12', HANDOFF.id), { recursive: true }); await mkdir(join(root, '.jobs'));
    await writeFile(p.dump, archive); await writeFile(p.job, JSON.stringify(job)); await writeFile(p.manifest, JSON.stringify(manifest));
    assert.deepEqual(await verifyArtifactDirectory(root, HANDOFF.id, expected), { id: HANDOFF.id, bytes: archive.length, sha256 });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('integrity mismatch and a missing archive fail closed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'phase09-handoff-bad-'));
  try {
    const p = artifactPaths(root); await mkdir(join(root, '2026/12', HANDOFF.id), { recursive: true }); await mkdir(join(root, '.jobs'));
    await writeFile(p.dump, Buffer.concat([archive, Buffer.from('tamper')])); await writeFile(p.job, JSON.stringify(job)); await writeFile(p.manifest, JSON.stringify(manifest));
    await assert.rejects(verifyArtifactDirectory(root, HANDOFF.id, expected), /size or SHA-256/);
    await rm(p.dump);
    await assert.rejects(verifyArtifactDirectory(root, HANDOFF.id, expected));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('handoff preflight requires the exact disposable target, a separate destination volume and isolated network', () => {
  const t = topology();
  const p = validateMountPlan(t.source, t.target, t.restore, t.sourcePg, t.protectedPg);
  assert.equal(p.targetAuthority, 'verification-restore-pg:5432');
  assert.notEqual(p.sourceVolume, p.targetVolume);
  assert.equal(t.restore.HostConfig.Tmpfs['/var/lib/postgresql/data'], '');
  assert.ok(t.restore.Mounts.some((m) => m.Destination === '/docker-entrypoint-initdb.d/10-disposable-marker.sql' && m.Type === 'bind' && m.RW === false));
  const unsafe = topology(); unsafe.target.Config.Env = unsafe.target.Config.Env.map((x) => x.startsWith('RESTORE_TEST_ADMIN_URL=') ? 'RESTORE_TEST_ADMIN_URL=postgresql://x@localhost:5433/ecommerce' : x).map((x) => x.startsWith('RESTORE_TEST_ALLOWED_TARGETS=') ? 'RESTORE_TEST_ALLOWED_TARGETS=localhost:5433' : x);
  assert.throws(() => validateMountPlan(unsafe.source, unsafe.target, unsafe.restore, unsafe.sourcePg, unsafe.protectedPg), /not safe/);
  const shared = topology(); shared.target.Mounts[0].Name = shared.source.Mounts[0].Name;
  assert.throws(() => validateMountPlan(shared.source, shared.target, shared.restore, shared.sourcePg, shared.protectedPg), /write access to the original|distinct writable/);
  const originalWritable = topology(); originalWritable.target.Mounts.push({ Type: 'volume', Name: originalWritable.source.Mounts[0].Name, Destination: '/mnt/original-backups', RW: true });
  assert.throws(() => validateMountPlan(originalWritable.source, originalWritable.target, originalWritable.restore, originalWritable.sourcePg, originalWritable.protectedPg), /write access to the original/);
  const connected = topology(); connected.restore.NetworkSettings.Networks.ecommerce_default = {};
  assert.throws(() => validateMountPlan(connected.source, connected.target, connected.restore, connected.sourcePg, connected.protectedPg), /protected ecommerce/);
  const badMarker = topology(); badMarker.restore.Config.Labels['com.bikubuy.restore-marker'] = 'wrong';
  assert.throws(() => validateMountPlan(badMarker.source, badMarker.target, badMarker.restore, badMarker.sourcePg, badMarker.protectedPg), /marker-labeled/);
});

test('restore target rejects missing tmpfs, persistent data mounts, wrong identity, or unhealthy state', () => {
  const invalid = (change) => { const t = topology(); change(t.restore); assert.throws(() => validateMountPlan(t.source, t.target, t.restore, t.sourcePg, t.protectedPg), /healthy, marker-labeled, tmpfs/); };
  invalid((r) => { r.HostConfig.Tmpfs = {}; });
  invalid((r) => { r.Mounts.push({ Type: 'volume', Name: 'persistent-pgdata', Destination: '/var/lib/postgresql/data', RW: true }); });
  invalid((r) => { r.Config.Labels['com.bikubuy.restore-marker'] = 'wrong'; });
  invalid((r) => { r.State.Health.Status = 'unhealthy'; });
  invalid((r) => { r.Name = '/some-other-postgres'; });
  invalid((r) => { r.Config.Labels['com.docker.compose.service'] = 'postgres'; });
});
