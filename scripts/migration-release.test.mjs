import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const checker = join(root, 'scripts/check-migration-order.mjs');
const names = ['20261103095556_sync_database', '20261027180000_add_delivery_weight_bands'];
const sha = (data) => createHash('sha256').update(data).digest('hex');
const approval = {
  approvedBy: 'Project owner',
  approvedOn: '2026-12-13',
  scope: 'First V1 production deployment uses a newly provisioned empty VPS database.',
  ownerStatement: 'Local migration state and checksums were verified; no production database has existed.',
  existingDatabasePolicy: 'Existing database history still requires current diagnostics and evidence-based reconciliation.',
};

function fixture({ status = 'APPROVED_FRESH_DATABASE_ONLY', tamper = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bikubuy-migration-release-'));
  const migrationDir = join(dir, 'prisma/migrations');
  mkdirSync(migrationDir, { recursive: true });
  writeFileSync(join(migrationDir, 'migration_lock.toml'), 'provider = "postgresql"\n');
  const lock = { migrations: {}, knownEdits: [] };
  for (const name of names) {
    const source = readFileSync(join(root, 'prisma/migrations', name, 'migration.sql'));
    const body = tamper && name === names[0] ? Buffer.concat([source, Buffer.from('\n-- changed')]) : source;
    mkdirSync(join(migrationDir, name));
    writeFileSync(join(migrationDir, name, 'migration.sql'), body);
    const currentSha256 = sha(source);
    lock.migrations[name] = { sha256: currentSha256, sha256Lf: currentSha256 };
    lock.knownEdits.push({
      migration: name,
      status,
      currentSha256,
      ownerDisposition: status === 'APPROVED_FRESH_DATABASE_ONLY' ? approval : undefined,
      reported: [{ label: 'previously recorded historical version', sha256: 'a'.repeat(64) }],
    });
  }
  writeFileSync(join(dir, 'prisma/migration-checksums.json'), JSON.stringify(lock));
  return dir;
}

function check(dir) {
  return spawnSync(process.execPath, [checker, '--release'], { cwd: dir, encoding: 'utf8' });
}

test('both owner-approved historical entries pass release checks with their current SQL hashes', () => {
  const dir = fixture();
  try {
    const result = check(dir);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    for (const name of names) assert.match(result.stdout, new RegExp(`${name}: owner-approved fresh-database-only disposition`));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('an unapproved pending entry still fails release checks', () => {
  const dir = fixture({ status: 'PENDING_OWNER_EVIDENCE' });
  try {
    const result = check(dir);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /RECONCILIATION PENDING \(PENDING_OWNER_EVIDENCE\)/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fresh-database approval metadata cannot be used to exempt another migration', () => {
  const dir = fixture();
  try {
    const lockPath = join(dir, 'prisma/migration-checksums.json');
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'));
    lock.knownEdits[0].migration = '20270101010000_unapproved_scope';
    writeFileSync(lockPath, JSON.stringify(lock));
    const result = check(dir);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /fresh-database disposition is incomplete or not bound to the current migration checksum/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('a migration file checksum mismatch still fails even when its metadata has owner approval', () => {
  const dir = fixture({ tamper: true });
  try {
    const result = check(dir);
    assert.equal(result.status, 1);
    assert.match(result.stdout, /file changed since it was locked/);
    assert.match(result.stdout, /disposition is incomplete or not bound to the current migration checksum/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('fresh production startup continues to use Prisma migrate deploy', () => {
  const entrypoint = readFileSync(join(root, 'docker/entrypoint.sh'), 'utf8');
  const packageJson = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.match(entrypoint, /npx prisma migrate deploy/);
  assert.equal(packageJson.scripts['prisma:migrate:deploy'], 'prisma migrate deploy');
});
