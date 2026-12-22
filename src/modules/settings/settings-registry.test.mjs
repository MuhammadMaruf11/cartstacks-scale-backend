// V1.1.0 Task 06 - pure tests: registry, public allowlist, key validation, audit builder, controller/guard source checks.
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/settings/settings-registry.test.mjs
// [EXECUTED] real src files; the guard checks are SOURCE-LEVEL (no Nest runtime).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SETTING_REGISTRY, PUBLIC_SETTING_KEYS, settingMeta, projectPublicValue, isValidSettingKey } from './settings-registry.ts';
import { settingAuditEntry, changedFieldNames, stableStringify, recordSettingAuditBestEffort } from './settings-audit.util.ts';

// The allowlist exactly as SettingsService held it inline BEFORE Task 06 (14 keys).
const LEGACY_PUBLIC = ['basic_information', 'seo_setup', 'social_media_link', 'header_setup', 'footer_setup', 'about_setup', 'product_sections', 'homepage_layout', 'theme_colors', 'cookies_agreement', 'visitor_tracking', 'tracking_public', 'payment_methods_public', 'custom_script'];
// Keys read by the frontend (fe1 zip): usePublicSiteSetting / getPublicSetting / getPublicByKey, and the generic admin hooks.
const FRONTEND_PUBLIC = ['about_setup', 'basic_information', 'cookies_agreement', 'custom_script', 'footer_setup', 'header_setup', 'homepage_layout', 'payment_methods_public', 'product_sections', 'seo_setup', 'social_media_link', 'theme_colors', 'tracking_public', 'visitor_tracking'];
const FRONTEND_ADMIN = ['ecommerce_tracking', 'homepage_layout', 'homepage_layout_draft', 'invoice_business', 'payment_gateway', 'payment_methods_public', 'platform_fee_refund_policy', 'tracking_public', 'duplicate_order_block'];
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');

test('public allowlist is EXACTLY the pre-Task-06 list and equals what the frontend reads publicly', () => {
  assert.deepEqual([...PUBLIC_SETTING_KEYS].sort(), [...LEGACY_PUBLIC].sort());
  assert.deepEqual([...PUBLIC_SETTING_KEYS].sort(), [...FRONTEND_PUBLIC].sort());
});
test('credential-bearing and business-private keys are never public; sensitive keys never audit values', () => {
  for (const k of ['payment_gateway', 'ecommerce_tracking', 'invoice_business', 'order_numbering', 'platform_fee', 'platform_fee_refund_policy', 'duplicate_order_block', 'order_offloading', 'incomplete_checkout_settings', 'abandoned_cart_settings', 'homepage_layout_draft']) assert.equal(PUBLIC_SETTING_KEYS.has(k), false, k);
  for (const [k, m] of Object.entries(SETTING_REGISTRY)) { if (m.sensitive) assert.notEqual(m.auditValues, true, `${k}: sensitive key must not record values`); }
  assert.equal(settingMeta('payment_gateway').sensitive, true);
  assert.equal(settingMeta('ecommerce_tracking').sensitive, true);
  assert.equal(settingMeta('custom_script').sensitive, true);
});
test('unknown keys: admin-only and sensitive (names-only audit)', () => {
  const m = settingMeta('something_new'); assert.equal(m.visibility, 'admin'); assert.equal(m.sensitive, true); assert.equal(PUBLIC_SETTING_KEYS.has('something_new'), false);
  assert.equal(settingMeta('__proto__').group, 'unclassified'); assert.equal(settingMeta('constructor').group, 'unclassified');
});
test('every key the frontend uses is classified', () => { for (const k of [...FRONTEND_PUBLIC, ...FRONTEND_ADMIN]) assert.notEqual(settingMeta(k).group, 'unclassified', k); });
test('key shape: all registry keys are valid; malformed ones are not', () => {
  for (const k of Object.keys(SETTING_REGISTRY)) assert.equal(isValidSettingKey(k), true, k);
  for (const k of ['', ' a', 'a b', '../x', 'a/b', 'x'.repeat(101), '_a', 'a;b', 'a\nb', 'ключ', null, 42, undefined]) assert.equal(isValidSettingKey(k), false, String(k));
  assert.equal(isValidSettingKey('x'.repeat(100)), true);
});
test('projectPublicValue: only declared public fields for visitor_tracking; everything else untouched', () => {
  assert.deepEqual(projectPublicValue('visitor_tracking', { enabled: true, sessionTimeoutMinutes: 30, note: 'x', apiKey: 'k' }), { enabled: true, sessionTimeoutMinutes: 30 });
  assert.deepEqual(projectPublicValue('visitor_tracking', { enabled: false }), { enabled: false });
  assert.equal(projectPublicValue('visitor_tracking', null), null);
  const v = { a: 1, b: { c: 2 } }; assert.equal(projectPublicValue('footer_setup', v), v);
});

test('audit builder: values only for auditValues keys; names only for others; sensitive never', () => {
  const a = settingAuditEntry({ actorId: 'u', key: 'platform_fee_refund_policy', before: { policy: 'MANUAL' }, after: { policy: 'REFUND_FEE' }, existed: true });
  assert.deepEqual([a.action, a.module, a.entityId, a.actorId], ['setting.update', 'settings', 'platform_fee_refund_policy', 'u']);
  assert.deepEqual(a.before, { policy: 'MANUAL' }); assert.deepEqual(a.after, { policy: 'REFUND_FEE' });
  const s = settingAuditEntry({ actorId: 'u', key: 'payment_gateway', before: { secretKey: 'S1', provider: 'a' }, after: { secretKey: 'S2', provider: 'a' }, existed: true });
  assert.equal(JSON.stringify(s).includes('S1') || JSON.stringify(s).includes('S2'), false); assert.deepEqual(s.after.changedFields, ['secretKey']);
  const u = settingAuditEntry({ actorId: 'u', key: 'unknown_key', before: undefined, after: { token: 'T' }, existed: false });
  assert.equal(u.action, 'setting.create'); assert.equal(JSON.stringify(u).includes('"T"'), false); assert.deepEqual(u.after.changedFields, ['token']);
  const d = settingAuditEntry({ actorId: 'u', key: 'custom_script', before: { script: 'S' }, after: undefined, existed: true });
  assert.equal(d.action, 'setting.delete'); assert.equal(JSON.stringify(d).includes('"S"'), false);
});
test('audit builder: no-op (even with reordered keys) and drafts build nothing; changed field names are deterministic', () => {
  assert.equal(settingAuditEntry({ actorId: 'u', key: 'seo_setup', before: { a: 1, b: { x: 1, y: 2 } }, after: { b: { y: 2, x: 1 }, a: 1 }, existed: true }), null);
  assert.equal(settingAuditEntry({ actorId: 'u', key: 'homepage_layout_draft', before: { revision: 1 }, after: { revision: 2 }, existed: true }), null);
  assert.deepEqual(changedFieldNames({ a: 1, b: 2, c: 3 }, { a: 1, b: 9, d: 4 }), ['b', 'c', 'd']);
  assert.equal(stableStringify({ b: 1, a: [2, { z: 1, y: 2 }] }), '{"a":[2,{"y":2,"z":1}],"b":1}');
});
test('best-effort recorder: swallows + reports a failure, ignores null entry / missing service', async () => {
  const errs = [];
  assert.equal(await recordSettingAuditBestEffort({ record: async () => { throw new Error('down'); } }, { actorId: 'u', action: 'x', module: 'settings', entityId: 'k' }, (m) => errs.push(m)), false);
  assert.equal(errs.length, 1);
  assert.equal(await recordSettingAuditBestEffort({ record: async () => { throw new Error('never'); } }, null, (m) => errs.push(m)), false);
  assert.equal(await recordSettingAuditBestEffort(undefined, { actorId: 'u', action: 'x', module: 'settings', entityId: 'k' }, (m) => errs.push(m)), false);
  assert.equal(errs.length, 1);
});

// ---- SOURCE-LEVEL guards: routes, authorization, actor attribution ----
const controller = read('./settings.controller.ts');
test('controller routes + roles unchanged: every non-public route is Admin/Super Admin; exactly the two public routes are @Public', () => {
  const routes = [...controller.matchAll(/((?:\s*@[A-Za-z]+\([^)]*\)\n)+)\s*(\w+)\(/g)].map((m) => ({ decorators: m[1], name: m[2] }));
  const byName = Object.fromEntries(routes.map((r) => [r.name, r.decorators]));
  for (const n of ['upsert', 'findAll', 'findByKey', 'update', 'remove']) { assert.match(byName[n], /@Roles\(Role\.SUPER_ADMIN, Role\.ADMIN\)/, n); assert.doesNotMatch(byName[n], /@Public\(\)/, n); }
  for (const n of ['getSeller', 'findPublicByKey']) assert.match(byName[n], /@Public\(\)/, n);
  assert.equal([...controller.matchAll(/@Public\(\)/g)].length, 2);
  for (const r of ["@Post()", "@Get('public/seller')", "@Get('public/:key')", "@Get()", "@Get(':key')", "@Patch(':key')", "@Delete(':key')"]) assert.ok(controller.includes(r), r);
  assert.ok(controller.indexOf("@Get('public/:key')") < controller.indexOf("@Get(':key')"), 'public/:key must be declared before :key');
});
test('actor attribution: the controller passes the AUTHENTICATED user id on every write', () => {
  for (const n of ['upsert', 'update', 'remove']) assert.match(controller, new RegExp(`${n}\\([\\s\\S]*?@CurrentUser\\('id'\\) actorId: string[\\s\\S]*?return this\\.service\\.${n}\\([^;]*actorId`), n);
});
test('service: theme guard on all three write paths; public route gated by the registry allowlist; audit module wired', () => {
  const svc = read('./settings.service.ts');
  for (const m of ['upsert', 'update', 'remove']) {
    // layout-independent: the Super-Admin theme guard must run BEFORE any write in each write method
    const start = svc.indexOf(`async ${m}(`); const end = svc.indexOf('\n  async ', start + 10); const body = svc.slice(start, end === -1 ? undefined : end);
    const guard = body.indexOf('this.assertThemeRole('); const firstWrite = body.search(/siteSetting\.(upsert|update|delete)|writeVaulted|writeHomepageLayout|\$transaction/);
    assert.ok(guard >= 0, `${m}: theme guard present`); assert.ok(firstWrite === -1 || guard < firstWrite, `${m}: guard before any write`);
  }
  assert.match(svc, /import \{[^}]*PUBLIC_SETTING_KEYS[^}]*\} from '\.\/settings-registry'/);
  assert.equal(/const PUBLIC_SETTING_KEYS = new Set/.test(svc), false, 'no second inline allowlist');
  assert.match(svc, /if \(!PUBLIC_SETTING_KEYS\.has\(key\)\)[\s\S]{0,80}ForbiddenException/);
  assert.match(read('./settings.module.ts'), /imports: \[RbacModule(, IntegrationVaultModule)?\]/); // Task 07 adds the vault module
});
test('global guards still protect the routes (JwtAuthGuard + RolesGuard registered app-wide)', () => {
  const app = read('../../app.module.ts');
  assert.match(app, /provide: APP_GUARD, useClass: JwtAuthGuard/); assert.match(app, /provide: APP_GUARD, useClass: RolesGuard/);
});
