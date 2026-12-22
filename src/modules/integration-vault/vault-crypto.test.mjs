// V1.1.0 Task 07 - pure tests: encryption, key configuration, credential transforms, source-level guards.
//   node --import ./scripts/lib/register-ts-resolver.mjs --test src/modules/integration-vault/vault-crypto.test.mjs
// [EXECUTED] real src files; the guard tests are SOURCE-LEVEL (no Nest runtime).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadVaultKeyring, encryptEnvelope, decryptEnvelope, parseKeyMaterial, isVaultEnvelope, envelopeKeyVersion, VaultCryptoError, inspectVaultRuntimeConfiguration } from './vault-crypto.ts';
import {
  CREDENTIAL_MASK, CREDENTIAL_SCHEMAS, credentialSchemaFor, isCredentialFieldName, validateCredentialValue, planCredentialWrite,
  maskCredentialValue, legacyPlaintextNames, resolveCredentialMap, markRowValue, isReservedVaultKey, vaultRowKey, CredentialInputError,
} from './integration-credentials.ts';

const key = () => randomBytes(32).toString('base64');
const ringOf = (k = key(), v = 'v1', extra = {}) => loadVaultKeyring({ VAULT_ENCRYPTION_KEY: k, VAULT_ENCRYPTION_KEY_VERSION: v, ...extra });
const code = (fn) => { try { fn(); } catch (e) { return e.code ?? e.name; } return null; };
const SECRET = 'sk_live_TOP-SECRET-value-123';

test('safe runtime diagnostics report disabled, valid and invalid states without key material', () => {
  const k = key();
  const disabled = inspectVaultRuntimeConfiguration({ VAULT_ENABLED: 'false', VAULT_ENCRYPTION_KEY: k, VAULT_ENCRYPTION_KEY_VERSION: '1' });
  assert.equal(disabled.enabled, false); assert.equal(disabled.reason, 'opt-in-disabled');
  assert.equal(disabled.keySource, 'environment variable'); assert.equal(disabled.keyFormatValid, true);
  const enabled = inspectVaultRuntimeConfiguration({ VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY: k, VAULT_ENCRYPTION_KEY_VERSION: '1' });
  assert.equal(enabled.enabled, true); assert.equal(enabled.vaultConfigurationValid, true); assert.equal(enabled.reason, 'enabled');
  assert.equal(enabled.activeKeyVersionConfigured, true); assert.equal(enabled.keyringConfigured, false);
  const missing = inspectVaultRuntimeConfiguration({ VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY_VERSION: '1' });
  assert.equal(missing.reason, 'key-source-missing-or-unreadable'); assert.equal(missing.keyFormatValid, false);
  const invalid = inspectVaultRuntimeConfiguration({ VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY: 'not-a-key', VAULT_ENCRYPTION_KEY_VERSION: '1' });
  assert.equal(invalid.reason, 'key-format-invalid'); assert.equal(invalid.keyFormatValid, false);
  assert.equal(JSON.stringify([disabled, enabled, missing, invalid]).includes(k), false);
});

test('runtime diagnostics and vault initialization use the validated process environment path', () => {
  const app = readFileSync(new URL('../../app.module.ts', import.meta.url), 'utf8');
  const service = readFileSync(new URL('./integration-vault.service.ts', import.meta.url), 'utf8');
  const validation = readFileSync(new URL('../../config/env.validation.ts', import.meta.url), 'utf8');
  assert.match(app, /ConfigModule\.forRoot\(\{[\s\S]*?validate: validateEnv/);
  assert.match(validation, /VAULT_ENABLED: z\.enum/);
  assert.match(service, /inspectVaultRuntimeConfiguration\(this\.env\)/);
  assert.match(service, /if \(!diagnostics\.enabled\) return/);
});

test('encrypt/decrypt round trip; the envelope is versioned and holds NO plaintext', () => {
  const ring = ringOf();
  const env = encryptEnvelope({ apiKey: SECRET, n: 1 }, 'payment_gateway', ring);
  assert.deepEqual(Object.keys(env).sort(), ['alg', 'ct', 'iv', 'kid', 'tag', 'v']);
  assert.equal(env.v, 1); assert.equal(env.alg, 'aes-256-gcm'); assert.equal(env.kid, 'v1');
  assert.equal(JSON.stringify(env).includes(SECRET), false); assert.equal(JSON.stringify(env).includes('apiKey'), false);
  assert.deepEqual(decryptEnvelope(env, 'payment_gateway', ring), { apiKey: SECRET, n: 1 });
  assert.equal(isVaultEnvelope(env), true); assert.equal(envelopeKeyVersion(env), 'v1');
});
test('a fresh random IV per encryption (same input -> different ciphertext)', () => {
  const ring = ringOf(); const a = encryptEnvelope({ x: 1 }, 'i', ring); const b = encryptEnvelope({ x: 1 }, 'i', ring);
  assert.notEqual(a.iv, b.iv); assert.notEqual(a.ct, b.ct);
});
test('WRONG KEY is rejected', () => {
  const env = encryptEnvelope({ a: SECRET }, 'i', ringOf(key(), 'v1'));
  assert.equal(code(() => decryptEnvelope(env, 'i', ringOf(key(), 'v1'))), 'DECRYPT_FAILED');
});
test('TAMPERED ciphertext / tag / iv are rejected; so is a blob moved to another integration (AAD)', () => {
  const ring = ringOf(); const env = encryptEnvelope({ a: SECRET }, 'payment_gateway', ring);
  const flip = (b64) => { const buf = Buffer.from(b64, 'base64'); buf[0] ^= 1; return buf.toString('base64'); };
  for (const field of ['ct', 'tag', 'iv']) assert.equal(code(() => decryptEnvelope({ ...env, [field]: flip(env[field]) }, 'payment_gateway', ring)), 'DECRYPT_FAILED', field);
  assert.equal(code(() => decryptEnvelope(env, 'ecommerce_tracking', ring)), 'DECRYPT_FAILED');
  assert.equal(code(() => decryptEnvelope({ ...env, iv: 'AAAA' }, 'payment_gateway', ring)), 'MALFORMED_ENVELOPE');
  assert.equal(code(() => decryptEnvelope({ ...env, ct: '%%%' }, 'payment_gateway', ring)), 'MALFORMED_ENVELOPE');
  assert.equal(code(() => decryptEnvelope(null, 'x', ring)), 'MALFORMED_ENVELOPE');
});
test('UNSUPPORTED envelope version / algorithm / unknown key version are rejected', () => {
  const ring = ringOf(); const env = encryptEnvelope({ a: 1 }, 'i', ring);
  assert.equal(code(() => decryptEnvelope({ ...env, v: 2 }, 'i', ring)), 'UNSUPPORTED_VERSION');
  assert.equal(code(() => decryptEnvelope({ ...env, v: 0 }, 'i', ring)), 'UNSUPPORTED_VERSION');
  assert.equal(code(() => decryptEnvelope({ ...env, alg: 'aes-128-cbc' }, 'i', ring)), 'MALFORMED_ENVELOPE');
  assert.equal(code(() => decryptEnvelope({ ...env, kid: 'v9' }, 'i', ring)), 'UNKNOWN_KEY_VERSION');
});
test('KEY CONFIGURATION: missing / invalid key and version are errors (no default, no generated key, no plaintext fallback)', () => {
  assert.equal(code(() => loadVaultKeyring({ VAULT_ENCRYPTION_KEY_VERSION: 'v1' })), 'KEY_MISSING');
  assert.equal(code(() => loadVaultKeyring({ VAULT_ENCRYPTION_KEY: key() })), 'KEY_VERSION_INVALID');
  assert.equal(code(() => loadVaultKeyring({ VAULT_ENCRYPTION_KEY: key(), VAULT_ENCRYPTION_KEY_VERSION: 'bad version!' })), 'KEY_VERSION_INVALID');
  for (const bad of ['short', randomBytes(16).toString('base64'), randomBytes(33).toString('base64'), '!!!not-base64!!!', 'A'.repeat(43) + '$'])
    assert.equal(code(() => loadVaultKeyring({ VAULT_ENCRYPTION_KEY: bad, VAULT_ENCRYPTION_KEY_VERSION: 'v1' })), 'KEY_INVALID', bad);
  assert.equal(code(() => loadVaultKeyring({ NODE_ENV: 'production', VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY_VERSION: 'v1' })), 'KEY_MISSING');
  assert.equal(code(() => loadVaultKeyring({ VAULT_ENCRYPTION_KEY_FILE: '/nope', VAULT_ENCRYPTION_KEY_VERSION: 'v1' }, () => { throw new Error('ENOENT'); })), 'KEY_MISSING');
  const k = key(); const viaFile = loadVaultKeyring({ VAULT_ENCRYPTION_KEY_FILE: '/run/secrets/vault', VAULT_ENCRYPTION_KEY_VERSION: 'v7' }, () => `${k}\n`);
  assert.equal(viaFile.active.kid, 'v7'); assert.equal(viaFile.active.key.toString('base64'), k);
  assert.equal(parseKeyMaterial(k).length, 32);
});
test('error messages never contain key material', () => {
  const bad = 'SUPER-SECRET-KEY-MATERIAL-' + 'A'.repeat(20);
  try { loadVaultKeyring({ VAULT_ENCRYPTION_KEY: bad, VAULT_ENCRYPTION_KEY_VERSION: 'v1' }); assert.fail('should throw'); } catch (e) { assert.equal(String(e.message).includes('SUPER-SECRET'), false); }
  const k = key(); const ring = ringOf(k); const env = encryptEnvelope({ a: SECRET }, 'i', ring);
  try { decryptEnvelope(env, 'other', ring); } catch (e) { for (const leak of [SECRET, k, env.ct, env.tag, env.iv]) assert.equal(e.message.includes(leak), false); }
});
test('KEY ROTATION: retired key versions decrypt old blobs; the keyring is validated', () => {
  const oldKey = key(); const newKey = key();
  const oldRing = ringOf(oldKey, 'v1'); const blob = encryptEnvelope({ a: SECRET }, 'i', oldRing);
  const ring2 = loadVaultKeyring({ VAULT_ENCRYPTION_KEY: newKey, VAULT_ENCRYPTION_KEY_VERSION: 'v2', VAULT_ENCRYPTION_KEYRING_FILE: '/r.json' }, (p) => p === '/r.json' ? JSON.stringify({ v1: oldKey }) : '');
  assert.deepEqual(decryptEnvelope(blob, 'i', ring2), { a: SECRET });
  assert.equal(encryptEnvelope({ a: 1 }, 'i', ring2).kid, 'v2');
  const mk = (ring) => () => loadVaultKeyring({ VAULT_ENCRYPTION_KEY: newKey, VAULT_ENCRYPTION_KEY_VERSION: 'v2', VAULT_ENCRYPTION_KEYRING_FILE: '/r.json' }, () => ring);
  assert.equal(code(mk('not json')), 'KEYRING_INVALID'); assert.equal(code(mk('[]')), 'KEYRING_INVALID');
  assert.equal(code(mk(JSON.stringify({ v2: oldKey }))), 'KEYRING_INVALID'); // active version listed as retired
  assert.equal(code(mk(JSON.stringify({ v1: 'short' }))), 'KEYRING_INVALID');
});
test('NEGATIVE CONTROL: a naive base64 "encryption" would be caught by the no-plaintext check', () => {
  const naive = { v: 1, alg: 'aes-256-gcm', kid: 'v1', iv: 'x', tag: 'y', ct: Buffer.from(JSON.stringify({ a: SECRET })).toString('base64') };
  assert.equal(code(() => decryptEnvelope(naive, 'i', ringOf())), 'MALFORMED_ENVELOPE'); // not a valid GCM envelope
  assert.equal(Buffer.from(naive.ct, 'base64').toString().includes(SECRET), true);       // ...and it WOULD leak: the real one does not
  assert.equal(Buffer.from(encryptEnvelope({ a: SECRET }, 'i', ringOf()).ct, 'base64').toString('latin1').includes(SECRET), false);
});

// ---------------- credential transforms (the existing admin-form contract) ----------------
const PG = CREDENTIAL_SCHEMAS.payment_gateway; const ET = CREDENTIAL_SCHEMAS.ecommerce_tracking;
const legacyRow = { gateways: [{ id: '1', name: 'COD', status: true }, { id: '2', name: 'bKash', apiKey: 'LEGACY-K2', apiSecret: 'LEGACY-S2' }, { id: '3', name: 'SSL', apiKey: 'LEGACY-K3' }] };

test('only the two real credential settings are vault-managed; field names are validated per schema', () => {
  assert.deepEqual(Object.keys(CREDENTIAL_SCHEMAS).sort(), ['ecommerce_tracking', 'payment_gateway']);
  assert.equal(credentialSchemaFor('basic_information'), undefined); assert.equal(credentialSchemaFor('__proto__'), undefined);
  assert.equal(isCredentialFieldName(PG, 'gateways.2.apiSecret'), true); assert.equal(isCredentialFieldName(PG, 'gateways.2.name'), false);
  assert.equal(isCredentialFieldName(PG, 'apiKey'), false); assert.equal(isCredentialFieldName(ET, 'fbAccessToken'), true); assert.equal(isCredentialFieldName(ET, 'gtmId'), false);
  assert.equal(isReservedVaultKey(vaultRowKey('payment_gateway')), true); assert.equal(isReservedVaultKey('payment_gateway'), false);
});
test('credential value validation (never echoes the value)', () => {
  assert.equal(validateCredentialValue('  abc  '), 'abc');
  for (const bad of ['', '   ', 'x'.repeat(2049), 'a\u0000b', 'a\nb', 42, null, {}]) { try { validateCredentialValue(bad); assert.fail('should throw'); } catch (e) { assert.equal(e instanceof CredentialInputError, true); assert.equal(String(e.message).includes('x'.repeat(10)), false); } }
});
test('READ view: every credential becomes the mask, everything else untouched, input not mutated', () => {
  const view = maskCredentialValue(PG, legacyRow);
  assert.equal(JSON.stringify(view).includes('LEGACY'), false);
  assert.equal(view.gateways[1].apiSecret, CREDENTIAL_MASK); assert.equal(view.gateways[0].apiKey, undefined); assert.equal(view.gateways[1].name, 'bKash');
  assert.equal(legacyRow.gateways[1].apiKey, 'LEGACY-K2');
  assert.deepEqual(maskCredentialValue(ET, { gtmId: 'GTM-1', fbAccessToken: 'tok', ga4ApiSecret: '' }), { gtmId: 'GTM-1', fbAccessToken: CREDENTIAL_MASK, ga4ApiSecret: '' });
});
test('WRITE plan: the unchanged masked form never overwrites stored credentials (legacy kept, vault kept)', () => {
  const submitted = maskCredentialValue(PG, legacyRow); // exactly what the admin page re-submits
  const plan = planCredentialWrite(PG, submitted, legacyRow, new Set());
  assert.deepEqual(plan.set, {}); assert.deepEqual(plan.remove, []);
  assert.equal(plan.storedValue.gateways[1].apiKey, 'LEGACY-K2'); // not migrated, not overwritten with the mask
  assert.equal(plan.storedValue.gateways[1].apiSecret, 'LEGACY-S2');
  const vaulted = planCredentialWrite(PG, submitted, { gateways: [{ id: '2', apiKey: CREDENTIAL_MASK }] }, new Set(['gateways.2.apiKey']));
  assert.equal(vaulted.storedValue.gateways[1].apiKey, CREDENTIAL_MASK); assert.deepEqual(vaulted.set, {});
});
test('WRITE plan: new value -> vault (row keeps only the mask); absent keeps; empty deletes; other gateways untouched', () => {
  const incoming = { gateways: [{ id: '1', name: 'COD' }, { id: '2', name: 'bKash', apiKey: CREDENTIAL_MASK, apiSecret: ' NEW-SECRET ' }, { id: '3', name: 'SSL', apiKey: '' }] };
  const plan = planCredentialWrite(PG, incoming, legacyRow, new Set(['gateways.3.apiKey']));
  assert.deepEqual(plan.set, { 'gateways.2.apiSecret': 'NEW-SECRET' });
  assert.deepEqual(plan.remove, ['gateways.3.apiKey']);
  assert.equal(JSON.stringify(plan.storedValue).includes('NEW-SECRET'), false);
  assert.equal(plan.storedValue.gateways[1].apiSecret, CREDENTIAL_MASK); assert.equal(plan.storedValue.gateways[1].apiKey, 'LEGACY-K2');
  assert.equal('apiKey' in plan.storedValue.gateways[2], false);
  const flat = planCredentialWrite(ET, { gtmId: 'G', fbAccessToken: 'new-tok' }, { fbAccessToken: 'old', ga4ApiSecret: 'old2' }, new Set());
  assert.deepEqual(flat.set, { fbAccessToken: 'new-tok' }); assert.equal(flat.storedValue.ga4ApiSecret, 'old2'); assert.equal(flat.storedValue.fbAccessToken, CREDENTIAL_MASK);
});
test('WRITE plan: invalid input is rejected (bad value; a credential on a gateway without an id)', () => {
  assert.throws(() => planCredentialWrite(ET, { fbAccessToken: 'a\nb' }, {}, new Set()), CredentialInputError);
  assert.throws(() => planCredentialWrite(ET, { fbAccessToken: 123 }, {}, new Set()), CredentialInputError);
  assert.throws(() => planCredentialWrite(PG, { gateways: [{ name: 'x', apiKey: 'k' }] }, {}, new Set()), CredentialInputError);
  assert.deepEqual(planCredentialWrite(PG, 'not-an-object', {}, new Set()).set, {});
});
test('legacy plaintext inventory + resolver overlay (vault wins, legacy fills the gaps) + row markers', () => {
  assert.deepEqual(legacyPlaintextNames(PG, legacyRow).sort(), ['gateways.2.apiKey', 'gateways.2.apiSecret', 'gateways.3.apiKey']);
  assert.deepEqual(legacyPlaintextNames(PG, maskCredentialValue(PG, legacyRow)), []);
  assert.deepEqual(resolveCredentialMap(PG, legacyRow, { 'gateways.2.apiSecret': 'VAULT' }), { 'gateways.2.apiKey': 'LEGACY-K2', 'gateways.2.apiSecret': 'VAULT', 'gateways.3.apiKey': 'LEGACY-K3' });
  const m = markRowValue(PG, legacyRow, { 'gateways.1.apiKey': 'x', 'gateways.2.apiKey': null });
  assert.equal(m.changed, true); assert.equal(m.value.gateways[0].apiKey, CREDENTIAL_MASK); assert.equal('apiKey' in m.value.gateways[1], false); assert.equal(legacyRow.gateways[1].apiKey, 'LEGACY-K2');
  assert.equal(markRowValue(PG, 'x', { a: 'b' }).changed, false);
});

// ---------------- SOURCE-LEVEL guards ----------------
const read = (p) => readFileSync(new URL(p, import.meta.url), 'utf8');
test('GUARD: the key is never generated; no console logging in the vault module; keys come only from env/file', () => {
  const crypto = read('./vault-crypto.ts');
  assert.equal(/randomBytes\(\s*(32|KEY_BYTES)\s*\)/.test(crypto), false, 'no key generation');
  assert.equal((crypto.match(/randomBytes\(/g) ?? []).length, 1, 'randomBytes only for the IV');
  for (const f of ['./vault-crypto.ts', './integration-credentials.ts', './integration-vault.service.ts', './integration-vault.controller.ts']) assert.equal(/console\./.test(read(f)), false, f);
  assert.match(crypto, /VAULT_ENCRYPTION_KEY_FILE/); assert.match(crypto, /VAULT_ENCRYPTION_KEYRING_FILE/);
});
test('GUARD: every vault route is Super Admin only; no route returns plaintext; the actor is the authenticated user', () => {
  const c = read('./integration-vault.controller.ts');
  const routes = [...c.matchAll(/((?:\s*@[A-Za-z]+\([^)]*\)\n)+)\s*(\w+)\(/g)].map((m) => ({ d: m[1], n: m[2] }));
  assert.deepEqual(routes.map((r) => r.n).sort(), ['list', 'remove', 'rekey', 'rotate', 'set', 'status'].sort());
  for (const r of routes) { assert.match(r.d, /@Roles\(Role\.SUPER_ADMIN\)/, r.n); assert.doesNotMatch(r.d, /@Public\(\)/, r.n); }
  assert.equal(/@Roles\(Role\.ADMIN/.test(c), false);
  for (const n of ['rekey', 'set', 'rotate', 'remove']) assert.match(c, new RegExp(`${n}\\([\\s\\S]*?@CurrentUser\\('id'\\) actorId[\\s\\S]*?actorId \\?\\? null`), n);
  assert.equal(/resolve\(/.test(c), false, 'the plaintext resolver is not exposed over HTTP');
  assert.ok(c.indexOf("@Post('rekey')") < c.indexOf("@Get(':integration')"));
});
test('GUARD: only the settings adapter and the vault module touch the vault (no queue / job / payment / order code)', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url)); const hits = [];
  const walk = (d) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (/\.ts$/.test(n) && !/\.(spec|test)\./.test(n)) { if (/integration-vault|integration-credentials|IntegrationVault/.test(readFileSync(p, 'utf8'))) hits.push(relative(root, p)); } } };
  walk(root);
  for (const h of hits) assert.match(h, /^(?:modules[\\/](?:integration-vault|settings)[\\/]|config[\\/]env\.validation\.ts$)/, h);
  for (const h of hits) assert.doesNotMatch(h, /jobs|queue|payments|orders/, h);
});
test('GUARD: the settings adapter masks, hides the reserved namespace and routes writes through ONE transaction', () => {
  const s = read('../settings/settings.service.ts');
  assert.match(s, /where: \{ NOT: \{ key: \{ startsWith: VAULT_KEY_PREFIX \} \} \}/);
  assert.match(s, /isReservedVaultKey\(dto\.key\)\) throw new ForbiddenException/);
  assert.match(s, /this\.prisma\.\$transaction\(async \(tx: Prisma\.TransactionClient\) => \{[\s\S]*?writeSettingValue/);
  assert.match(s, /return this\.masked\(record\)/);
  assert.match(read('../settings/settings.module.ts'), /IntegrationVaultModule/);
});
