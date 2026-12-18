import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const node = process.execPath;
const run = (args) => spawnSync(node, args, { cwd: root, encoding: 'utf8' });

test('migration CLI help and invalid arguments return explicit results', () => {
  for (const script of ['scripts/migration-checksums.mjs', 'scripts/migration-diagnostics.mjs']) {
    const help = run([script, '--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /Usage:/);

    const invalid = run([script, '--not-a-real-option']);
    assert.equal(invalid.status, 2, invalid.stdout + invalid.stderr);
    assert.match(invalid.stderr, /Unknown or repeated argument/);
  }
});

test('importing migration CLI modules does not run their command handlers', () => {
  const imported = run([
    '--input-type=module',
    '-e',
    "await import('./scripts/migration-checksums.mjs'); await import('./scripts/migration-diagnostics.mjs');",
  ]);
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, '');
  assert.equal(imported.stderr, '');
});

test('diagnostic check executes and reports the current SQL freshness', () => {
  const result = run(['scripts/migration-diagnostics.mjs', '--check']);
  assert.ok(result.status === 0 || result.status === 1, result.stderr);
  assert.match(result.stdout, /diagnostic SQL is (up to date|STALE)/);
});

test('checksum check executes and reports the manifest state', () => {
  const result = run(['scripts/migration-checksums.mjs']);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /All locked migrations match/);
});
