import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const migration = readFileSync(
  new URL('../../../prisma/migrations/20270130010000_platform_feature_permissions/migration.sql', import.meta.url),
  'utf8',
);

test('platform feature permission migration inserts the existing catalog definitions idempotently', () => {
  assert.match(migration, /'platform\.features\.view'/);
  assert.match(migration, /'platform\.features\.manage'/);
  assert.match(migration, /ON CONFLICT \("key"\) DO NOTHING/);
});

test('permission repair does not change role grants, role assignments, or existing permission state', () => {
  assert.doesNotMatch(migration, /INSERT\s+INTO\s+"rbac_role_permissions"/i);
  assert.doesNotMatch(migration, /UPDATE\s+"rbac_permissions"/i);
  assert.doesNotMatch(migration, /UPDATE\s+"rbac_roles"|UPDATE\s+"rbac_user_roles"/i);
  assert.doesNotMatch(migration, /DELETE\s+FROM/i);
});
