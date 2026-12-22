import { randomBytes } from 'crypto';
import * as fs from 'fs';
import { tmpdir } from 'os';
import { BadRequestException, ConflictException, ForbiddenException, NotFoundException, InternalServerErrorException, ServiceUnavailableException } from '@nestjs/common';
import { captureLogs } from '../../common/testing/capture-logs';
import { IntegrationVaultService } from './integration-vault.service';
import { SettingsService } from '../settings/settings.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { CREDENTIAL_MASK, vaultRowKey } from './integration-credentials';

const captured = captureLogs();

// V1.1.0 Task 07 - the REAL SettingsService + IntegrationVaultService + AuditLogService against in-memory fakes (MODEL tests:
// simulated Prisma / Redis, transactions modelled as snapshot-restore; no PostgreSQL / Redis / HTTP in this environment).
const keyB64 = () => randomBytes(32).toString('base64');
const SECRETS = ['NEW-SECRET-1', 'NEW-SECRET-2', 'ROTATED-SECRET', 'LEGACY-K2', 'LEGACY-S2', 'LEGACY-K3', 'tok-FB-LEAK', 'ga4-LEAK'];
const LEGACY = { gateways: [{ id: '1', name: 'COD', provider: 'COD', status: true }, { id: '2', name: 'bKash', provider: 'bKash', status: true, mode: 'Live', apiKey: 'LEGACY-K2', apiSecret: 'LEGACY-S2' }, { id: '3', name: 'SSL', provider: 'SSLCommerz', status: false, apiKey: 'LEGACY-K3' }] };

function world(opts: { vault?: boolean; key?: string; seed?: Record<string, unknown>; failVaultUpsert?: boolean; ring?: any } = {}) {
  const store = new Map<string, unknown>(Object.entries(opts.seed ?? {}));
  const auditRows: any[] = []; const cache = new Map<string, unknown>(); let failVault = !!opts.failVaultUpsert;
  const rec = (k: string) => ({ id: `id-${k}`, key: k, value: store.get(k), updatedAt: new Date(1) });
  const siteSetting: any = {
    findUnique: jest.fn(({ where }: any) => Promise.resolve((store.has(where.key) ? rec(where.key) : null))),
    findMany: jest.fn(({ where }: any = {}) => Promise.resolve([...store.keys()].filter((k) => where?.NOT?.key?.startsWith ? !k.startsWith(where.NOT.key.startsWith) : where?.key?.startsWith ? k.startsWith(where.key.startsWith) : true).sort().map(rec))),
    upsert: jest.fn(async ({ where, update, create }: any) => { await Promise.resolve(); if (failVault && where.key.startsWith('__vault__:')) throw new Error('vault write failed'); store.set(where.key, store.has(where.key) ? update.value : create.value); return rec(where.key); }),
    update: jest.fn(async ({ where, data }: any) => { await Promise.resolve(); if (!store.has(where.key)) throw new Error('P2025'); store.set(where.key, data.value); return rec(where.key); }),
    delete: jest.fn(async ({ where }: any) => { await Promise.resolve(); const r = rec(where.key); store.delete(where.key); return r; }),
    deleteMany: jest.fn(async ({ where }: any) => { await Promise.resolve(); store.delete(where.key); return { count: 1 }; }),
    updateMany: jest.fn(async ({ where, data }: any) => { await Promise.resolve(); if (!store.has(where.key) || JSON.stringify(store.get(where.key)) !== JSON.stringify(where.value.equals)) return { count: 0 }; store.set(where.key, data.value); return { count: 1 }; }),
  };
  const prisma: any = {
    siteSetting, $queryRaw: jest.fn(() => Promise.resolve([])),
    auditLog: { create: jest.fn(async ({ data }: any) => { await Promise.resolve(); auditRows.push(data); return data; }) },
    $transaction: jest.fn(async (fn: any) => { const snap = new Map(store); try { return await fn({ siteSetting, $queryRaw: prisma.$queryRaw }); } catch (e) { store.clear(); snap.forEach((v, k) => store.set(k, v)); throw e; } }),
  };
  const redis: any = {
    getOrSet: jest.fn(async (k: string, _t: number, loader: () => Promise<unknown>) => { if (cache.has(k)) return cache.get(k); const v = await loader(); if (v !== null && v !== undefined) cache.set(k, v); return v; }),
    del: jest.fn(async (k: string) => { await Promise.resolve(); cache.delete(k); }),
  };
  const audit = new AuditLogService(prisma);
  const vault = new IntegrationVaultService(prisma, audit, redis);
  const k = opts.key ?? keyB64();
  vault.env = opts.vault === false ? {} : { VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY: k, VAULT_ENCRYPTION_KEY_VERSION: 'v1', ...(opts.ring ?? {}) };
  vault.onModuleInit();
  const settings = new SettingsService(prisma, redis, audit, vault);
  const blob = () => store.get(vaultRowKey('payment_gateway'));
  const everything = () => JSON.stringify([...store.entries()]) + JSON.stringify(auditRows) + JSON.stringify([...cache.entries()]) + captured.lines.map((l) => l.msg).join('\n') + captured.errors.map((e) => String(e[0])).join('\n');
  return { store, auditRows, cache, prisma, redis, vault, settings, k, blob, everything, siteSetting, setFailVault: (v: boolean) => { failVault = v; } };
}
const clean = (text: string) => { for (const s of SECRETS) expect(text.includes(s)).toBe(false); };
const submit = (gateways: any[]) => ({ gateways });

describe('startup / key configuration', () => {
  it('vault disabled: inactive, no error, vault API answers 503 (existing deployments are unaffected)', async () => {
    const w = world({ vault: false });
    expect(w.vault.isActive()).toBe(false);
    let err: any = null; try { await w.vault.statusAll(); } catch (e) { err = e; }
    expect(err instanceof ServiceUnavailableException).toBe(true);
  });
  it('vault enabled with a missing / invalid key (also NODE_ENV=production) refuses to start, without echoing key material', () => {
    for (const env of [{ VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY_VERSION: 'v1' }, { NODE_ENV: 'production', VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY: 'BAD-KEY-MATERIAL-xyz', VAULT_ENCRYPTION_KEY_VERSION: 'v1' }, { VAULT_ENABLED: 'true', VAULT_ENCRYPTION_KEY: keyB64() }]) {
      const v = new IntegrationVaultService({} as any); v.env = env;
      let err: any = null; try { v.onModuleInit(); } catch (e) { err = e; }
      expect(err).toBeTruthy(); expect(String(err.message).includes('BAD-KEY-MATERIAL')).toBe(false); expect(v.isActive()).toBe(false);
    }
  });
  it('a restarted service with the same persistent key can still read existing encrypted credentials', async () => {
    const first = world();
    await first.vault.mutate('ecommerce_tracking', { fbAccessToken: 'tok-FB-LEAK' }, 'root', 'set');
    const restarted = world({ key: first.k, seed: Object.fromEntries(first.store) });
    expect((await restarted.vault.resolve('ecommerce_tracking')).fbAccessToken).toBe('tok-FB-LEAK');
    clean(restarted.everything());
  });
});

describe('compatibility adapter: the existing admin payment-gateway form flow (vault enabled)', () => {
  it('reads never return plaintext: GET /settings/:key and GET /settings are masked; legacy storage is untouched', async () => {
    const w = world({ seed: { payment_gateway: LEGACY } });
    const one: any = await w.settings.findByKey('payment_gateway');
    clean(JSON.stringify(one));
    expect(one.value.gateways[1].apiKey).toBe(CREDENTIAL_MASK); expect(one.value.gateways[1].name).toBe('bKash'); expect(one.value.gateways[0].apiKey).toBeUndefined();
    const all: any = await w.settings.findAll(); clean(JSON.stringify(all)); expect(all.meta.total).toBe(1);
    expect((w.store.get('payment_gateway') as any).gateways[1].apiKey).toBe('LEGACY-K2'); // NOT migrated
  });
  it('re-saving the unchanged (masked) form as an ADMIN keeps every stored credential and writes nothing to the vault', async () => {
    const w = world({ seed: { payment_gateway: LEGACY } });
    const masked: any = await w.settings.findByKey('payment_gateway');
    const edited = masked.value.gateways.map((g: any) => (g.id === '3' ? { ...g, name: 'SSLCommerz Pay' } : g)); // the page edits one field, re-sends all
    const rec: any = await w.settings.upsert({ key: 'payment_gateway', value: submit(edited) }, 'ADMIN', 'admin-1');
    clean(JSON.stringify(rec));
    const stored: any = w.store.get('payment_gateway');
    expect(stored.gateways[2].name).toBe('SSLCommerz Pay');
    expect(stored.gateways[1].apiKey).toBe('LEGACY-K2'); expect(stored.gateways[1].apiSecret).toBe('LEGACY-S2'); expect(stored.gateways[2].apiKey).toBe('LEGACY-K3'); // never overwritten by the mask
    expect(w.blob()).toBeUndefined();
    expect(w.auditRows.filter((r) => r.module === 'integrations')).toHaveLength(0);
  });
  it('a Super Admin submitting a NEW secret: encrypted into the vault, the row keeps only the mask, nothing leaks anywhere', async () => {
    const w = world({ seed: { payment_gateway: LEGACY } });
    const form = LEGACY.gateways.map((g) => (g.id === '2' ? { ...g, apiSecret: 'NEW-SECRET-1', apiKey: CREDENTIAL_MASK } : { ...g, apiKey: g.apiKey ? CREDENTIAL_MASK : undefined }));
    const rec: any = await w.settings.upsert({ key: 'payment_gateway', value: submit(form) }, 'SUPER_ADMIN', 'root-1');
    clean(JSON.stringify(rec)); expect(rec.value.gateways[1].apiSecret).toBe(CREDENTIAL_MASK);
    const row: any = w.store.get('payment_gateway');
    expect(row.gateways[1].apiSecret).toBe(CREDENTIAL_MASK);
    expect(row.gateways[1].apiKey).toBe('LEGACY-K2');   // untouched field keeps its legacy value until the approved migration
    const blob: any = w.blob(); expect(blob.v).toBe(1); expect(blob.alg).toBe('aes-256-gcm'); expect(JSON.stringify(blob).includes('NEW-SECRET-1')).toBe(false); // no plaintext persisted
    expect((await w.vault.resolve('payment_gateway'))['gateways.2.apiSecret']).toBe('NEW-SECRET-1');
    expect((await w.vault.resolve('payment_gateway'))['gateways.2.apiKey']).toBe('LEGACY-K2'); // compatibility resolver: legacy fills the gaps
    clean(w.everything().replace('LEGACY-K2', '').replace('LEGACY-S2', '').replace('LEGACY-K3', '')); // only legacy plaintext (not migrated) may remain in the row
    const a = w.auditRows.find((r) => r.module === 'integrations');
    expect(a.action).toBe('integration_credential.update'); expect(a.actorId).toBe('root-1'); // replaces an existing (legacy) credential expect(a.entityId).toBe('payment_gateway');
    expect(a.after.changedFields).toEqual(['gateways.2.apiSecret']); expect(a.after.valuesRecorded).toBe(false); expect(a.after.keyVersion).toBe('v1');
  });
  it('an ADMIN (not Super Admin) cannot change a credential: 403, nothing written, no secret in the response', async () => {
    const w = world({ seed: { payment_gateway: LEGACY } });
    const form = LEGACY.gateways.map((g) => (g.id === '2' ? { ...g, apiSecret: 'NEW-SECRET-2' } : g));
    let err: any = null; try { await w.settings.upsert({ key: 'payment_gateway', value: submit(form) }, 'ADMIN', 'admin-1'); } catch (e) { err = e; }
    expect(err instanceof ForbiddenException).toBe(true); clean(String(err.message) + JSON.stringify(err.response ?? ''));
    expect(w.blob()).toBeUndefined(); expect((w.store.get('payment_gateway') as any).gateways[1].apiSecret).toBe('LEGACY-S2');
  });
  it('partial update preserves, empty string deletes, replacement replaces (flat ecommerce_tracking)', async () => {
    const w = world();
    await w.settings.upsert({ key: 'ecommerce_tracking', value: { gtmId: 'GTM-1', fbAccessToken: 'tok-FB-LEAK', ga4ApiSecret: 'ga4-LEAK' } }, 'SUPER_ADMIN', 'root');
    const read = async () => (await w.vault.resolve('ecommerce_tracking'));
    expect(await read()).toEqual({ fbAccessToken: 'tok-FB-LEAK', ga4ApiSecret: 'ga4-LEAK' });
    await w.settings.upsert({ key: 'ecommerce_tracking', value: { gtmId: 'GTM-2' } }, 'ADMIN', 'a1');            // absent -> preserved
    expect(await read()).toEqual({ fbAccessToken: 'tok-FB-LEAK', ga4ApiSecret: 'ga4-LEAK' });
    await w.settings.upsert({ key: 'ecommerce_tracking', value: { gtmId: 'GTM-2', fbAccessToken: CREDENTIAL_MASK, ga4ApiSecret: CREDENTIAL_MASK } }, 'ADMIN', 'a1'); // mask -> preserved
    expect(await read()).toEqual({ fbAccessToken: 'tok-FB-LEAK', ga4ApiSecret: 'ga4-LEAK' });
    await w.settings.upsert({ key: 'ecommerce_tracking', value: { gtmId: 'GTM-2', fbAccessToken: 'ROTATED-SECRET', ga4ApiSecret: CREDENTIAL_MASK } }, 'SUPER_ADMIN', 'root'); // replaced
    expect(await read()).toEqual({ fbAccessToken: 'ROTATED-SECRET', ga4ApiSecret: 'ga4-LEAK' });
    await w.settings.upsert({ key: 'ecommerce_tracking', value: { gtmId: 'GTM-2', fbAccessToken: CREDENTIAL_MASK, ga4ApiSecret: '' } }, 'SUPER_ADMIN', 'root'); // deleted
    expect(await read()).toEqual({ fbAccessToken: 'ROTATED-SECRET' });
    expect(((await w.settings.findByKey('ecommerce_tracking')) as any).value).toEqual({ gtmId: 'GTM-2', fbAccessToken: CREDENTIAL_MASK });
    clean(w.everything());
  });
  it('deleting the whole setting also deletes its encrypted credentials (Super Admin only)', async () => {
    const w = world();
    await w.settings.upsert({ key: 'ecommerce_tracking', value: { fbAccessToken: 'tok-FB-LEAK' } }, 'SUPER_ADMIN', 'root');
    let err: any = null; try { await w.settings.remove('ecommerce_tracking', 'ADMIN', 'a1'); } catch (e) { err = e; }
    expect(err instanceof ForbiddenException).toBe(true); expect(w.store.has(vaultRowKey('ecommerce_tracking'))).toBe(true);
    await w.settings.remove('ecommerce_tracking', 'SUPER_ADMIN', 'root');
    expect(w.store.has(vaultRowKey('ecommerce_tracking'))).toBe(false); expect(w.store.has('ecommerce_tracking')).toBe(false);
    expect(w.auditRows.some((r) => r.action === 'integration_credential.delete')).toBe(true); clean(w.everything());
  });
  it('the vault namespace is invisible and unreachable through the generic API and the public route', async () => {
    const w = world();
    await w.settings.upsert({ key: 'ecommerce_tracking', value: { fbAccessToken: 'tok-FB-LEAK' } }, 'SUPER_ADMIN', 'root');
    expect(w.store.has(vaultRowKey('ecommerce_tracking'))).toBe(true);
    expect(((await w.settings.findAll()) as any).data.map((r: any) => r.key)).toEqual(['ecommerce_tracking']);
    const rk = vaultRowKey('ecommerce_tracking');
    for (const call of [() => w.settings.findByKey(rk), () => w.settings.update(rk, { value: { a: 1 } }, 'SUPER_ADMIN', 'r'), () => w.settings.remove(rk, 'SUPER_ADMIN', 'r')]) { let e: any = null; try { await call(); } catch (x) { e = x; } expect(e instanceof NotFoundException).toBe(true); }
    for (const call of [() => w.settings.upsert({ key: rk, value: { a: 1 } }, 'SUPER_ADMIN', 'r'), () => w.settings.findPublicByKey(rk), () => w.settings.findPublicByKey('ecommerce_tracking'), () => w.settings.findPublicByKey('payment_gateway')]) { let e: any = null; try { await call(); } catch (x) { e = x; } expect(e instanceof ForbiddenException).toBe(true); }
  });
  it('the Redis cache never holds new plaintext credentials; reads stay masked', async () => {
    const w = world({ seed: { ecommerce_tracking: { fbAccessToken: CREDENTIAL_MASK } } });
    await w.settings.upsert({ key: 'ecommerce_tracking', value: { fbAccessToken: 'tok-FB-LEAK' } }, 'SUPER_ADMIN', 'root');
    await w.settings.findByKey('ecommerce_tracking');
    expect(JSON.stringify([...w.cache.entries()]).includes('tok-FB-LEAK')).toBe(false);
  });
  it('WITHOUT the vault enabled the generic API behaves exactly as before (plaintext in, plaintext out)', async () => {
    const w = world({ vault: false, seed: { payment_gateway: LEGACY } });
    expect(((await w.settings.findByKey('payment_gateway')) as any).value.gateways[1].apiSecret).toBe('LEGACY-S2');
    const rec: any = await w.settings.upsert({ key: 'ecommerce_tracking', value: { fbAccessToken: 'tok-FB-LEAK' } }, 'ADMIN', 'a1');
    expect(rec.value.fbAccessToken).toBe('tok-FB-LEAK'); expect(w.store.get('ecommerce_tracking')).toEqual({ fbAccessToken: 'tok-FB-LEAK' });
  });
  it('non-credential settings are untouched by the adapter (same value in, same value out)', async () => {
    const w = world();
    const rec: any = await w.settings.upsert({ key: 'seo_setup', value: { title: 'x', token: 'not-a-vault-field' } }, 'ADMIN', 'a1');
    expect(rec.value).toEqual({ title: 'x', token: 'not-a-vault-field' });
    expect(((await w.settings.findPublicByKey('seo_setup')) as any).value).toEqual({ title: 'x', token: 'not-a-vault-field' });
  });
});

describe('vault API: set / rotate / delete / status / rekey / resolve', () => {
  it('set + status: names only; the settings row marker follows; audit has field names only', async () => {
    const w = world({ seed: { payment_gateway: LEGACY } });
    const out = await w.vault.mutate('payment_gateway', { 'gateways.2.apiSecret': 'NEW-SECRET-1', 'gateways.3.apiKey': 'NEW-SECRET-2' }, 'root-1', 'set');
    expect(out.changedFields).toEqual(['gateways.2.apiSecret', 'gateways.3.apiKey']);
    const st: any = await w.vault.status('payment_gateway');
    expect(st.configured).toEqual(['gateways.2.apiSecret', 'gateways.3.apiKey']); expect(st.keyVersion).toBe('v1'); expect(st.legacyPlaintext).toEqual(['gateways.2.apiKey']); // fields written through the vault no longer keep legacy plaintext in the row
    expect(JSON.stringify(st).includes('NEW-SECRET')).toBe(false);
    expect((w.store.get('payment_gateway') as any).gateways[1].apiSecret).toBe(CREDENTIAL_MASK);
    const a = w.auditRows.filter((r) => r.module === 'integrations'); expect(a).toHaveLength(1); expect(a[0].actorId).toBe('root-1');
    clean(JSON.stringify(a)); clean(JSON.stringify(out));
  });
  it('validation: unknown integration 404, unknown field 400, invalid value 400 (value not echoed), empty body 400', async () => {
    const w = world();
    const attempt = async (i: string, c: any) => { try { await w.vault.mutate(i, c, 'r'); return null; } catch (e) { return e; } };
    expect((await attempt('nope', { a: 'b' })) instanceof NotFoundException).toBe(true);
    expect((await attempt('ecommerce_tracking', { gtmId: 'x' })) instanceof BadRequestException).toBe(true);
    const bad: any = await attempt('ecommerce_tracking', { fbAccessToken: 'bad\nvalue-LEAK' }); expect(bad instanceof BadRequestException).toBe(true); expect(String(bad.message).includes('LEAK')).toBe(false);
    expect((await attempt('ecommerce_tracking', {})) instanceof BadRequestException).toBe(true);
  });
  it('ROTATION: replaces the value; the previous credential survives a failed write; rotating an unconfigured credential is refused', async () => {
    const w = world();
    await w.vault.mutate('ecommerce_tracking', { fbAccessToken: 'tok-FB-LEAK' }, 'r', 'set');
    const before = JSON.stringify(w.store.get(vaultRowKey('ecommerce_tracking')));
    w.setFailVault(true);
    let err: any = null; try { await w.vault.mutate('ecommerce_tracking', { fbAccessToken: 'ROTATED-SECRET' }, 'r', 'rotate'); } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(JSON.stringify(w.store.get(vaultRowKey('ecommerce_tracking')))).toBe(before);          // old encrypted credential untouched
    expect((await w.vault.resolve('ecommerce_tracking')).fbAccessToken).toBe('tok-FB-LEAK');       // ...and still works
    w.setFailVault(false);
    await w.vault.mutate('ecommerce_tracking', { fbAccessToken: 'ROTATED-SECRET' }, 'root', 'rotate');
    expect((await w.vault.resolve('ecommerce_tracking')).fbAccessToken).toBe('ROTATED-SECRET');
    expect(w.auditRows.some((r) => r.action === 'integration_credential.rotate' && r.actorId === 'root')).toBe(true);
    let c: any = null; try { await w.vault.mutate('ecommerce_tracking', { ga4ApiSecret: 'ga4-LEAK' }, 'root', 'rotate'); } catch (e) { c = e; }
    expect(c instanceof ConflictException).toBe(true);
    clean(w.everything());
  });
  it('delete removes only the named credential; the empty vault blob is removed', async () => {
    const w = world();
    await w.vault.mutate('ecommerce_tracking', { fbAccessToken: 'tok-FB-LEAK', ga4ApiSecret: 'ga4-LEAK' }, 'r', 'set');
    await w.vault.mutate('ecommerce_tracking', { fbAccessToken: null }, 'r', 'delete');
    expect(await w.vault.resolve('ecommerce_tracking')).toEqual({ ga4ApiSecret: 'ga4-LEAK' });
    await w.vault.mutate('ecommerce_tracking', { ga4ApiSecret: '' }, 'r', 'delete');
    expect(w.store.has(vaultRowKey('ecommerce_tracking'))).toBe(false);
  });
  it('KEY ROTATION: rekey re-encrypts under the new active key (old key kept in the keyring); without the old key the old blob is left untouched', async () => {
    const oldKey = keyB64(), newKey = keyB64();
    const w1 = world({ key: oldKey });
    await w1.vault.mutate('ecommerce_tracking', { fbAccessToken: 'tok-FB-LEAK' }, 'r', 'set');
    const blobV1 = w1.store.get(vaultRowKey('ecommerce_tracking'));
    // new process: active key v2, v1 retired (the file is read through the real loader's fs hook -> use the env-free path via a fresh service)
    const path = tmpdir() + `/ring-${Date.now()}.json`; fs.writeFileSync(path, JSON.stringify({ v1: oldKey }));
    const w2 = world({ key: newKey, ring: { VAULT_ENCRYPTION_KEY_VERSION: 'v2', VAULT_ENCRYPTION_KEYRING_FILE: path } });
    w2.store.set(vaultRowKey('ecommerce_tracking'), blobV1);
    expect((await w2.vault.resolve('ecommerce_tracking')).fbAccessToken).toBe('tok-FB-LEAK'); // retired key still decrypts
    const out = await w2.vault.rekey('root'); expect(out.rekeyed).toBe(1); expect(out.failed).toEqual([]);
    expect((w2.store.get(vaultRowKey('ecommerce_tracking')) as any).kid).toBe('v2');
    expect((await w2.vault.resolve('ecommerce_tracking')).fbAccessToken).toBe('tok-FB-LEAK');
    expect((await w2.vault.rekey('root')).skipped).toBe(1); // idempotent
    const w3 = world({ key: newKey, ring: { VAULT_ENCRYPTION_KEY_VERSION: 'v2' } }); // old key NOT available
    w3.store.set(vaultRowKey('ecommerce_tracking'), blobV1);
    const bad = await w3.vault.rekey('root'); expect(bad.failed).toEqual(['ecommerce_tracking']); expect(w3.store.get(vaultRowKey('ecommerce_tracking'))).toBe(blobV1);
    fs.unlinkSync(path); clean(w2.everything());
  });
  it('a wrong key / corrupted blob gives a generic error and logs no secret or key material', async () => {
    captured.errors.length = 0; captured.lines.length = 0;
    const w = world();
    await w.vault.mutate('ecommerce_tracking', { fbAccessToken: 'tok-FB-LEAK' }, 'r', 'set');
    const other = world(); other.store.set(vaultRowKey('ecommerce_tracking'), w.store.get(vaultRowKey('ecommerce_tracking')));
    let err: any = null; try { await other.vault.resolve('ecommerce_tracking'); } catch (e) { err = e; }
    expect(err instanceof InternalServerErrorException).toBe(true); expect(String(err.message)).toContain('could not be decrypted');
    const logged = captured.lines.map((l) => l.msg).join('\n') + JSON.stringify(captured.errors);
    expect(logged.includes('tok-FB-LEAK')).toBe(false); expect(logged.includes(w.k)).toBe(false); expect(logged.includes(other.k)).toBe(false);
  });
  it('resolve(): vault wins over legacy plaintext; if a vault blob exists but the vault is disabled it THROWS instead of returning a partial view', async () => {
    const w = world({ seed: { payment_gateway: LEGACY } });
    await w.vault.mutate('payment_gateway', { 'gateways.2.apiSecret': 'NEW-SECRET-1' }, 'r', 'set');
    expect(await w.vault.resolve('payment_gateway')).toEqual({ 'gateways.2.apiKey': 'LEGACY-K2', 'gateways.2.apiSecret': 'NEW-SECRET-1', 'gateways.3.apiKey': 'LEGACY-K3' });
    const off = new IntegrationVaultService(w.prisma, undefined, undefined); off.env = {}; off.onModuleInit();
    let err: any = null; try { await off.resolve('payment_gateway'); } catch (e) { err = e; }
    expect(err instanceof ServiceUnavailableException).toBe(true);
  });
  it('no plaintext credential is ever persisted: scanning every stored row, audit row, cache entry and log line', async () => {
    const w = world({ seed: { payment_gateway: { gateways: [{ id: '2', apiKey: CREDENTIAL_MASK }] } } });
    await w.settings.upsert({ key: 'payment_gateway', value: submit([{ id: '2', apiKey: 'NEW-SECRET-1', apiSecret: 'NEW-SECRET-2' }]) }, 'SUPER_ADMIN', 'root');
    await w.vault.mutate('payment_gateway', { 'gateways.2.apiSecret': 'ROTATED-SECRET' }, 'root', 'rotate');
    await w.settings.findAll(); await w.settings.findByKey('payment_gateway');
    clean(w.everything());
  });
});

// ---------------- Task 07 corrections (A1-A4). MODEL tests; real locking is covered by test-fixtures/task07 (PostgreSQL). ----------------
const caught = async (fn: () => Promise<unknown>) => { try { await fn(); return null; } catch (e) { return e; } };
const vaultedWorld = async () => {
  const w = world({ seed: { payment_gateway: LEGACY } });
  await w.vault.mutate('payment_gateway', { 'gateways.2.apiSecret': 'NEW-SECRET-1', 'gateways.3.apiSecret': 'NEW-SECRET-2' }, 'root', 'set');
  return w;
};
const masked = async (w: any) => ((await w.settings.findByKey('payment_gateway'))).value.gateways as any[];

describe('A1: deleting a LEGACY plaintext credential is a credential change', () => {
  for (const empty of ['', null]) {
    it(`ADMIN gets 403 and nothing changes (value ${JSON.stringify(empty)})`, async () => {
      const w = world({ seed: { payment_gateway: LEGACY, ecommerce_tracking: { fbAccessToken: 'tok-FB-LEAK' } } });
      const form = (await masked(w)).map((g) => (g.id === '3' ? { ...g, apiKey: empty } : g));
      const e = await caught(() => w.settings.upsert({ key: 'payment_gateway', value: submit(form) }, 'ADMIN', 'a1'));
      const f = await caught(() => w.settings.update('ecommerce_tracking', { value: { fbAccessToken: empty } }, 'ADMIN', 'a1'));
      expect(e instanceof ForbiddenException).toBe(true); expect(f instanceof ForbiddenException).toBe(true);
      clean(e.message + f.message); expect(w.auditRows).toHaveLength(0);
      expect(w.store.get('payment_gateway')).toEqual(LEGACY); expect(w.store.get('ecommerce_tracking')).toEqual({ fbAccessToken: 'tok-FB-LEAK' });
    });
  }
  it('SUPER_ADMIN deletes it, audited by field name only', async () => {
    const w = world({ seed: { payment_gateway: LEGACY } });
    const form = (await masked(w)).map((g) => (g.id === '3' ? { ...g, apiKey: '' } : g));
    await w.settings.upsert({ key: 'payment_gateway', value: submit(form) }, 'SUPER_ADMIN', 'root');
    expect('apiKey' in (w.store.get('payment_gateway') as any).gateways[2]).toBe(false);
    const a = w.auditRows.find((r) => r.action === 'integration_credential.delete');
    expect(a.after.changedFields).toEqual(['gateways.3.apiKey']); clean(JSON.stringify(w.auditRows));
  });
  it('replacing the whole value (non-object, or no list) cannot be used by an ADMIN to wipe credentials', async () => {
    const w = world({ seed: { payment_gateway: LEGACY } });
    for (const value of [{}, { gateways: null }, [], 'x']) {
      expect((await caught(() => w.settings.upsert({ key: 'payment_gateway', value } as any, 'ADMIN', 'a1'))) instanceof ForbiddenException).toBe(true);
    }
    expect(w.store.get('payment_gateway')).toEqual(LEGACY);
  });
  it('an older entry with an unusable id keeps its legacy value on a masked re-save, and only SUPER_ADMIN can drop it', async () => {
    const seed = { gateways: [{ id: 'bkash.old', name: 'Old', apiKey: 'LEGACY-K2' }] };
    const w = world({ seed: { payment_gateway: seed } });
    await w.settings.upsert({ key: 'payment_gateway', value: submit([{ id: 'bkash.old', name: 'Renamed', apiKey: CREDENTIAL_MASK }]) }, 'ADMIN', 'a1');
    expect((w.store.get('payment_gateway') as any).gateways[0].apiKey).toBe('LEGACY-K2');
    expect((await caught(() => w.settings.upsert({ key: 'payment_gateway', value: submit([]) } as any, 'ADMIN', 'a1'))) instanceof ForbiddenException).toBe(true);
  });
});

describe('A2: removing a gateway entry removes its credentials', () => {
  it('cleans up only the removed gateway; retained gateways keep vault and legacy values', async () => {
    const w = await vaultedWorld();
    const form = (await masked(w)).filter((g) => g.id !== '3').map((g) => (g.id === '2' ? { ...g, name: 'bKash 2' } : g));
    await w.settings.upsert({ key: 'payment_gateway', value: submit(form) }, 'SUPER_ADMIN', 'root');
    expect(await w.vault.resolve('payment_gateway')).toEqual({ 'gateways.2.apiKey': 'LEGACY-K2', 'gateways.2.apiSecret': 'NEW-SECRET-1' });
    expect(((await w.vault.status('payment_gateway')) as any).configured).toEqual(['gateways.2.apiSecret']);
  });
  it('ADMIN cannot remove a gateway that has credentials, but can remove one that has none', async () => {
    const w = await vaultedWorld();
    const all = await masked(w);
    expect((await caught(() => w.settings.upsert({ key: 'payment_gateway', value: submit(all.filter((g) => g.id !== '3')) } as any, 'ADMIN', 'a1'))) instanceof ForbiddenException).toBe(true);
    await w.settings.upsert({ key: 'payment_gateway', value: submit(all.filter((g) => g.id !== '1')) }, 'ADMIN', 'a1');
    expect(Object.keys(await w.vault.resolve('payment_gateway'))).toHaveLength(4);
  });
  it('a vault value provisioned for a gateway that was never in the row is not deleted', async () => {
    const w = await vaultedWorld();
    await w.vault.mutate('payment_gateway', { 'gateways.9.apiKey': 'ROTATED-SECRET' }, 'root', 'set');
    await w.settings.upsert({ key: 'payment_gateway', value: submit(await masked(w)) }, 'ADMIN', 'a1');
    expect((await w.vault.resolve('payment_gateway'))['gateways.9.apiKey']).toBe('ROTATED-SECRET');
  });
  it('failed transaction (vault write or row write) rolls back both', async () => {
    for (const failing of ['__vault__:payment_gateway', 'payment_gateway']) {
      const w = await vaultedWorld();
      const before = JSON.stringify([...w.store.entries()].sort());
      const form = (await masked(w)).filter((g) => g.id !== '3');
      const real = w.siteSetting.upsert.getMockImplementation();
      w.siteSetting.upsert.mockImplementation(async (args: any) => { await Promise.resolve(); if (args.where.key === failing) throw new Error('write failed'); return real(args); });
      expect(await caught(() => w.settings.upsert({ key: 'payment_gateway', value: submit(form) } as any, 'SUPER_ADMIN', 'root'))).toBeTruthy();
      expect(JSON.stringify([...w.store.entries()].sort())).toBe(before);
    }
  });
});

describe('A4: rekey never replaces a newer blob', () => {
  const setup = async () => {
    const oldKey = keyB64(), newKey = keyB64(); const path = tmpdir() + `/ring-a4-${Date.now()}-${Math.random()}.json`;
    fs.writeFileSync(path, JSON.stringify({ v1: oldKey }));
    const old = world({ key: oldKey }); await old.vault.mutate('ecommerce_tracking', { fbAccessToken: 'tok-FB-LEAK' }, 'r', 'set');
    const ring = { VAULT_ENCRYPTION_KEY_VERSION: 'v2', VAULT_ENCRYPTION_KEYRING_FILE: path };
    const w = world({ key: newKey, ring }); w.store.set(vaultRowKey('ecommerce_tracking'), old.store.get(vaultRowKey('ecommerce_tracking')));
    return { w, done: () => fs.unlinkSync(path) };
  };
  it('a credential updated after the rows were listed survives', async () => {
    const { w, done } = await setup();
    const tx = w.prisma.$transaction.getMockImplementation();
    w.prisma.$transaction.mockImplementationOnce(async (fn: any) => { await w.vault.mutate('ecommerce_tracking', { fbAccessToken: 'ROTATED-SECRET' }, 'r', 'set'); return tx(fn); });
    const out = await w.vault.rekey('root');
    expect(out.failed).toEqual([]); expect((await w.vault.resolve('ecommerce_tracking')).fbAccessToken).toBe('ROTATED-SECRET'); done();
  });
  it('if the compare-and-swap matches nothing the row is reported as failed, with no value or ciphertext', async () => {
    const { w, done } = await setup();
    w.siteSetting.updateMany.mockImplementationOnce(() => Promise.resolve(({ count: 0 })));
    const out = await w.vault.rekey('root'); expect(out.failed).toEqual(['ecommerce_tracking']); expect(out.rekeyed).toBe(0);
    clean(JSON.stringify(out) + JSON.stringify(w.auditRows)); done();
  });
});
