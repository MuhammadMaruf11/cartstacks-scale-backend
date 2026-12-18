// PHASE 02 — static wiring checks for the Media controller's RBAC (the Nest decorators cannot be loaded offline, so
// this reads the source, like the other *.wiring.test.mjs files). It proves every route is gated by a media.* /
// products.* permission and that the force-delete path needs its own permission.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.join(here, 'media.controller.ts'), 'utf8');
const catalog = readFileSync(path.join(here, '../rbac/permission-catalog.ts'), 'utf8');
const appModule = readFileSync(path.join(here, '../../app.module.ts'), 'utf8');

// split into route blocks: from each "@Get(" / "@Post(" / "@Delete(" up to the next one
const routes = [];
const re = /^  @(Get|Post|Delete|Patch|Put)\(([^)]*)\)/gm;
let m;
const starts = [];
while ((m = re.exec(src))) starts.push({ verb: m[1], arg: m[2].replace(/['"]/g, ''), index: m.index });
starts.forEach((s, i) => {
  const block = src.slice(s.index, i + 1 < starts.length ? starts[i + 1].index : src.length);
  const perm = /@RequirePermissions\(([^)]*)\)/.exec(block);
  routes.push({
    ...s,
    block,
    perms: perm ? perm[1].split(',').map((p) => p.trim().replace(/['"]/g, '')) : [],
  });
});
const find = (verb, arg) => routes.find((r) => r.verb === verb && r.arg === arg);

test('controller is behind JWT + role guards for admin/staff only', () => {
  assert.match(src, /@UseGuards\(JwtAuthGuard, RolesGuard\)/);
  assert.match(src, /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN, Role\.STAFF\)/);
  assert.ok(!/@Public\(/.test(src), 'no route may be public');
  assert.ok(!/Role\.CUSTOMER/.test(src));
});

test('the global PermissionsGuard is registered (it is what enforces @RequirePermissions)', () => {
  assert.match(appModule, /PermissionsGuard/);
  assert.match(appModule, /APP_GUARD/);
});

test('every route declares at least one permission', () => {
  assert.ok(routes.length >= 12, `expected the full route set, found ${routes.length}`);
  for (const r of routes) {
    assert.ok(r.perms.length > 0, `${r.verb} ${r.arg || '/'} has no @RequirePermissions`);
    for (const p of r.perms) assert.match(p, /^(media|products)\.[a-z_]+$/, `${r.verb} ${r.arg}: unexpected permission ${p}`);
  }
});

test('route → permission mapping', () => {
  assert.deepEqual(find('Post', 'upload').perms, ['media.upload']);
  assert.deepEqual(find('Post', 'upload-multiple').perms, ['media.upload']);
  assert.deepEqual(find('Get', 'cloudinary/assets').perms, ['media.view']);
  assert.deepEqual(find('Get', 'cloudinary/folders').perms, ['media.view']);
  assert.deepEqual(find('Get', 'cloudinary/asset').perms, ['media.view']);
  assert.deepEqual(find('Post', 'cloudinary/register').perms, ['media.update']);
  assert.deepEqual(find('Post', 'cloudinary/replace').perms, ['media.update']);
  assert.deepEqual(find('Delete', 'cloudinary/asset').perms, ['media.delete']);
  assert.deepEqual(find('Get', '').perms, ['media.view']);
  assert.deepEqual(find('Get', ':id').perms, ['media.view']);
  assert.deepEqual(find('Delete', ':id').perms, ['media.delete']);
});

test('YouTube preview: any-of media.view / products.create / products.update, declared BEFORE ":id"', () => {
  const yt = find('Get', 'youtube/preview');
  assert.ok(yt, 'youtube/preview route exists');
  assert.deepEqual(yt.perms, ['media.view', 'products.create', 'products.update']);
  assert.ok(yt.index < find('Get', ':id').index, 'must be declared before @Get(":id") or it is shadowed');
});

test('both delete routes require media.force_delete before honouring ?force=true', () => {
  for (const r of [find('Delete', 'cloudinary/asset'), find('Delete', ':id')]) {
    assert.match(r.block, /assertForceAllowed\(wantsForce, userId\)/, `${r.arg} must check force permission`);
    assert.match(r.block, /wantsForce/);
  }
  assert.match(src, /userHasPermission\(userId, 'media\.force_delete'\)/);
  assert.match(src, /throw new ForbiddenException/);
});

test('upload/replace routes are size-limited at the Multer layer; two-segment paths precede :id', () => {
  for (const r of [find('Post', 'upload'), find('Post', 'upload-multiple'), find('Post', 'cloudinary/replace')]) {
    assert.match(r.block, /limits: \{ fileSize: MAX_UPLOAD_BYTES \}/, `${r.arg} needs a Multer size limit`);
  }
  const idIdx = find('Get', ':id').index;
  for (const r of routes.filter((x) => x.arg.startsWith('cloudinary/') && x.verb === 'Get')) {
    assert.ok(r.index < idIdx, `${r.arg} must precede :id`);
  }
});

test('destructive / sensitive media permissions are NOT in the default staff role', () => {
  const staff = catalog.slice(catalog.indexOf('staff: ['));
  for (const p of ['media.delete', 'media.force_delete', 'media.update']) {
    assert.ok(!staff.includes(`'${p}'`), `staff must not get ${p} by default`);
  }
  assert.ok(staff.includes("'media.view'") && staff.includes("'media.upload'"));
  // admin default explicitly excludes force_delete
  assert.match(catalog, /p\.key !== 'media\.force_delete'/);
});
