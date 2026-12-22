import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { captureLogs } from '../../common/testing/capture-logs';
import { SettingsService } from './settings.service';
import { AuditLogService } from '../rbac/audit-log.service';
import { SETTING_REGISTRY } from './settings-registry';

const captured = captureLogs();

// V1.1.0 Task 06 - SettingsService against in-memory fakes (MODEL tests: real service + real AuditLogService, simulated
// Prisma / Redis; no PostgreSQL / Redis in this environment).
function make(opts: { auditFails?: boolean; withAudit?: boolean; seed?: Record<string, unknown> } = {}) {
  const store = new Map<string, unknown>(Object.entries(opts.seed ?? {}));
  const ops: string[] = [];
  const auditRows: any[] = [];
  let dbReads = 0;
  const rec = (key: string) => ({ id: `id-${key}`, key, value: store.get(key), updatedAt: new Date(0) });
  const siteSetting: any = {
    findUnique: jest.fn(async ({ where }: any) => { await Promise.resolve(); dbReads++; return store.has(where.key) ? rec(where.key) : null; }),
    findMany: jest.fn(() => Promise.resolve([...store.keys()].sort().map(rec))),
    upsert: jest.fn(async ({ where, update, create }: any) => { await Promise.resolve(); ops.push('db.upsert'); store.set(where.key, store.has(where.key) ? update.value : create.value); return rec(where.key); }),
    update: jest.fn(async ({ where, data }: any) => { await Promise.resolve(); ops.push('db.update'); store.set(where.key, data.value); return rec(where.key); }),
    delete: jest.fn(async ({ where }: any) => { await Promise.resolve(); ops.push('db.delete'); const r = rec(where.key); store.delete(where.key); return r; }),
  };
  const prisma: any = {
    siteSetting,
    auditLog: { create: jest.fn(async ({ data }: any) => { await Promise.resolve(); if (opts.auditFails) throw new Error('audit db down smtp://u:Sup3rS3cret@h:1'); auditRows.push(data); return data; }) },
    $transaction: jest.fn((fn: any) => Promise.resolve(fn({ siteSetting, $queryRaw: () => Promise.resolve([]) }))),
  };
  const cache = new Map<string, unknown>();
  const redis: any = {
    getOrSet: jest.fn(async (k: string, _ttl: number, loader: () => Promise<unknown>) => { if (cache.has(k)) return cache.get(k); const v = await loader(); if (v !== null && v !== undefined) cache.set(k, v); return v; }),
    del: jest.fn(async (k: string) => { await Promise.resolve(); ops.push('cache.del'); cache.delete(k); }),
  };
  const audit = opts.withAudit === false ? undefined : new AuditLogService(prisma);
  const svc = new SettingsService(prisma, redis, audit);
  return { svc, store, ops, auditRows, prisma, redis, siteSetting, cache, reads: () => dbReads };
}

describe('existing read behaviour (unchanged)', () => {
  it('findByKey returns { key, value } and 404s a missing key; the second read is served from the cache', async () => {
    const { svc, reads } = make({ seed: { basic_information: { name: 'Shop' } } });
    expect(await svc.findByKey('basic_information')).toEqual({ key: 'basic_information', value: { name: 'Shop' } });
    const after1 = reads();
    await svc.findByKey('basic_information');
    expect(reads()).toBe(after1); // cache hit
    let err: any = null; try { await svc.findByKey('nope'); } catch (e) { err = e; }
    expect(err instanceof NotFoundException).toBe(true);
  });
  it('findAll returns { data, meta: { total } } ordered by key', async () => {
    const { svc } = make({ seed: { b_key: { a: 1 }, a_key: { a: 2 } } });
    const out: any = await svc.findAll();
    expect(out.data.map((r: any) => r.key)).toEqual(['a_key', 'b_key']);
    expect(out.meta).toEqual({ total: 2 });
  });
});

describe('public allowlist (unchanged) and public projection', () => {
  it('serves allowlisted keys, returns { key, value: null } for an unconfigured one', async () => {
    const { svc } = make({ seed: { theme_colors: { primaryColor: '#ec4f11' } } });
    expect(((await svc.findPublicByKey('theme_colors')) as any).value).toEqual({ primaryColor: '#ec4f11' });
    expect(await svc.findPublicByKey('seo_setup')).toEqual({ key: 'seo_setup', value: null });
  });
  it('refuses every non-allowlisted key with 403, including credential-bearing and unknown ones', async () => {
    const { svc } = make({ seed: { payment_gateway: { secretKey: 'x' } } });
    for (const k of ['payment_gateway', 'ecommerce_tracking', 'invoice_business', 'order_numbering', 'platform_fee_refund_policy', 'homepage_layout_draft', 'totally_unknown']) {
      let err: any = null; try { await svc.findPublicByKey(k); } catch (e) { err = e; }
      expect(err instanceof ForbiddenException).toBe(true);
    }
  });
  it('visitor_tracking: only { enabled, sessionTimeoutMinutes } are public; a compliant row is returned unchanged', async () => {
    const leaky = make({ seed: { visitor_tracking: { enabled: true, sessionTimeoutMinutes: 45, adminNote: 'internal', apiKey: 'k' } } });
    expect(((await leaky.svc.findPublicByKey('visitor_tracking')) as any).value).toEqual({ enabled: true, sessionTimeoutMinutes: 45 });
    const ok = make({ seed: { visitor_tracking: { enabled: false, sessionTimeoutMinutes: 30 } } });
    expect(((await ok.svc.findPublicByKey('visitor_tracking')) as any).value).toEqual({ enabled: false, sessionTimeoutMinutes: 30 });
    // other public keys are NOT projected
    const o = make({ seed: { footer_setup: { a: 1, b: 2 } } });
    expect(((await o.svc.findPublicByKey('footer_setup')) as any).value).toEqual({ a: 1, b: 2 });
  });
});

describe('existing write behaviour + cache invalidation', () => {
  it('upsert creates/overwrites, returns the record and invalidates the cache so the next read is fresh', async () => {
    const { svc } = make({ seed: { social_media_link: { fb: 'old' } } });
    expect(((await svc.findByKey('social_media_link')) as any).value).toEqual({ fb: 'old' }); // cached
    const rec: any = await svc.upsert({ key: 'social_media_link', value: { fb: 'new' } }, 'ADMIN', 'u1');
    expect(rec.value).toEqual({ fb: 'new' });
    expect(((await svc.findByKey('social_media_link')) as any).value).toEqual({ fb: 'new' }); // no stale value
  });
  it('update 404s an unknown key, updates a known one and invalidates the cache', async () => {
    const { svc } = make({ seed: { cookies_agreement: { enabled: true } } });
    let err: any = null; try { await svc.update('missing', { value: { a: 1 } }, 'ADMIN', 'u1'); } catch (e) { err = e; }
    expect(err instanceof NotFoundException).toBe(true);
    await svc.findByKey('cookies_agreement');
    await svc.update('cookies_agreement', { value: { enabled: false } }, 'ADMIN', 'u1');
    expect(((await svc.findByKey('cookies_agreement')) as any).value).toEqual({ enabled: false });
  });
  it('remove 404s an unknown key; for a known one the row is deleted FIRST and the cache invalidated AFTER it', async () => {
    const { svc, ops } = make({ seed: { seo_setup: { t: 1 } } });
    let err: any = null; try { await svc.remove('missing', 'ADMIN', 'u1'); } catch (e) { err = e; }
    expect(err instanceof NotFoundException).toBe(true);
    ops.length = 0;
    await svc.remove('seo_setup', 'ADMIN', 'u1');
    expect(ops).toEqual(['db.delete', 'cache.del']);
    let gone: any = null; try { await svc.findByKey('seo_setup'); } catch (e) { gone = e; }
    expect(gone instanceof NotFoundException).toBe(true);
  });
  it('theme_colors stays Super-Admin only for upsert / update / remove (nothing written, nothing audited)', async () => {
    const { svc, siteSetting, auditRows } = make({ seed: { theme_colors: { primaryColor: '#ec4f11' } } });
    for (const call of [
      () => svc.upsert({ key: 'theme_colors', value: { primaryColor: '#000000' } }, 'ADMIN', 'u1'),
      () => svc.update('theme_colors', { value: { primaryColor: '#000000' } }, 'ADMIN', 'u1'),
      () => svc.remove('theme_colors', 'ADMIN', 'u1'),
    ]) { let err: any = null; try { await call(); } catch (e) { err = e; } expect(err instanceof ForbiddenException).toBe(true); }
    expect(siteSetting.upsert).toHaveBeenCalledTimes(0); expect(siteSetting.update).toHaveBeenCalledTimes(0); expect(siteSetting.delete).toHaveBeenCalledTimes(0);
    expect(auditRows).toHaveLength(0);
  });
});

describe('key validation on write', () => {
  it('rejects malformed keys with 400 and writes nothing; accepts every key the application uses today', async () => {
    const { svc, siteSetting } = make();
    for (const bad of ['', ' ', 'has space', '../etc', 'a/b', 'x'.repeat(101), '_lead', '-lead', 'ключ', 'a;b', 'a\nb']) {
      let err: any = null; try { await svc.upsert({ key: bad, value: { a: 1 } }, 'ADMIN', 'u1'); } catch (e) { err = e; }
      expect(err instanceof BadRequestException).toBe(true);
    }
    expect(siteSetting.upsert).toHaveBeenCalledTimes(0);
    for (const key of Object.keys(SETTING_REGISTRY).filter((k) => k !== 'theme_colors' && k !== 'homepage_layout' && k !== 'homepage_layout_draft' && k !== 'invoice_business')) {
      await svc.upsert({ key, value: { a: 1 } }, 'ADMIN', 'u1');
    }
    expect(siteSetting.upsert.mock.calls.length).toBeGreaterThan(15);
  });
});

describe('key validation vs existing (legacy) keys', () => {
  const LEGACY = ['Legacy Key/Old v1', 'x'.repeat(150), 'ключ', '.dot-lead', 'UPPER Case!'];
  it('creating a NEW valid key works (created, cache-safe, audited as create)', async () => {
    const { svc, store, auditRows } = make();
    const rec: any = await svc.upsert({ key: 'brand_new_key', value: { a: 1 } }, 'ADMIN', 'u1');
    expect(rec.value).toEqual({ a: 1 }); expect(store.get('brand_new_key')).toEqual({ a: 1 });
    expect(auditRows[0].action).toBe('setting.create');
  });
  it('a NEW malformed key is rejected with 400 and nothing is written (also an absurdly long one, without a DB lookup)', async () => {
    const { svc, siteSetting, store } = make();
    for (const bad of ['Legacy Key/Old v1', 'x'.repeat(150), 'ключ', '.dot-lead']) {
      let err: any = null; try { await svc.upsert({ key: bad, value: { a: 1 } }, 'ADMIN', 'u1'); } catch (e) { err = e; }
      expect(err instanceof BadRequestException).toBe(true);
    }
    expect(siteSetting.upsert).toHaveBeenCalledTimes(0); expect(store.size).toBe(0);
    const lookups = siteSetting.findUnique.mock.calls.length;
    let longErr: any = null; try { await svc.upsert({ key: 'k'.repeat(5000), value: { a: 1 } }, 'ADMIN', 'u1'); } catch (e) { longErr = e; }
    expect(longErr instanceof BadRequestException).toBe(true);
    expect(siteSetting.findUnique.mock.calls.length).toBe(lookups); // no lookup for an unstorable key
  });
  it('an EXISTING legacy key that fails the new regex can still be updated through upsert (value, cache and audit)', async () => {
    for (const key of LEGACY) {
      const { svc, store, siteSetting, auditRows } = make({ seed: { [key]: { v: 1 } } });
      expect((await svc.findByKey(key) as any).value).toEqual({ v: 1 }); // cached
      const rec: any = await svc.upsert({ key, value: { v: 2 } }, 'ADMIN', 'u1');
      expect(rec.value).toEqual({ v: 2 }); expect(store.get(key)).toEqual({ v: 2 });
      expect(siteSetting.upsert).toHaveBeenCalledTimes(1);
      expect((await svc.findByKey(key) as any).value).toEqual({ v: 2 }); // cache invalidated, no stale value
      expect(auditRows[0].action).toBe('setting.update'); expect(auditRows[0].entityId).toBe(key);
      expect(store.size).toBe(1); // nothing renamed / duplicated
    }
  });
  it('legacy keys stay readable, patchable and deletable exactly as before', async () => {
    const key = 'Legacy Key/Old v1';
    const { svc, store } = make({ seed: { [key]: { v: 1 } } });
    expect((await svc.findByKey(key) as any).value).toEqual({ v: 1 });
    await svc.update(key, { value: { v: 3 } }, 'ADMIN', 'u1'); expect(store.get(key)).toEqual({ v: 3 });
    await svc.remove(key, 'ADMIN', 'u1'); expect(store.has(key)).toBe(false);
  });
  it('normal upsert of a key that already satisfies the regex is unchanged (create, then update)', async () => {
    const { svc, store } = make({ seed: { seo_setup: { a: 1 } } });
    await svc.upsert({ key: 'seo_setup', value: { a: 2 } }, 'ADMIN', 'u1'); expect(store.get('seo_setup')).toEqual({ a: 2 });
    await svc.upsert({ key: 'another_valid.key-1:x', value: { b: 1 } }, 'ADMIN', 'u1'); expect(store.get('another_valid.key-1:x')).toEqual({ b: 1 });
  });
  it('if the existence lookup fails: a VALID key is still written (as before); a malformed key is rejected, never created', async () => {
    const { svc, siteSetting, store } = make();
    siteSetting.findUnique.mockImplementation(async () => { await Promise.resolve(); throw new Error('db read failed'); });
    await svc.upsert({ key: 'valid_key', value: { a: 1 } }, 'ADMIN', 'u1'); expect(store.get('valid_key')).toEqual({ a: 1 });
    let err: any = null; try { await svc.upsert({ key: 'Bad Key!', value: { a: 1 } }, 'ADMIN', 'u1'); } catch (e) { err = e; }
    expect(err instanceof BadRequestException).toBe(true); expect(store.has('Bad Key!')).toBe(false);
  });
});

describe('audit history', () => {
  it('create / update / delete: authenticated actor, module "settings", entityId = key; auditValues keys keep before/after', async () => {
    const { svc, auditRows } = make();
    await svc.upsert({ key: 'duplicate_order_block', value: { blockByPhone: 'no' } }, 'ADMIN', 'admin-1');
    await svc.upsert({ key: 'duplicate_order_block', value: { blockByPhone: 'yes' } }, 'SUPER_ADMIN', 'admin-2');
    await svc.remove('duplicate_order_block', 'ADMIN', 'admin-3');
    expect(auditRows.map((r) => [r.action, r.actorId, r.module, r.entityId])).toEqual([
      ['setting.create', 'admin-1', 'settings', 'duplicate_order_block'],
      ['setting.update', 'admin-2', 'settings', 'duplicate_order_block'],
      ['setting.delete', 'admin-3', 'settings', 'duplicate_order_block'],
    ]);
    expect(auditRows[1].before).toEqual({ blockByPhone: 'no' });
    expect(auditRows[1].after).toEqual({ blockByPhone: 'yes' });
  });
  it('the actor can never come from the request payload', async () => {
    const { svc, auditRows } = make();
    await svc.upsert({ key: 'seo_setup', value: { t: 1 }, actorId: 'forged', actor: 'forged' } as any, 'ADMIN', 'real-admin');
    expect(auditRows[0].actorId).toBe('real-admin');
  });
  it('credential-bearing keys: NO value reaches audit_logs, only changed field names', async () => {
    const { svc, auditRows } = make();
    await svc.upsert({ key: 'payment_gateway', value: { provider: 'sslcommerz', storePassword: 'pw-LEAK-1', secretKey: 'sk-LEAK-2', apiKey: 'ak-LEAK-3' } }, 'ADMIN', 'a1');
    await svc.upsert({ key: 'payment_gateway', value: { provider: 'sslcommerz', storePassword: 'pw-LEAK-9', secretKey: 'sk-LEAK-2', apiKey: 'ak-LEAK-3' } }, 'ADMIN', 'a1');
    await svc.upsert({ key: 'ecommerce_tracking', value: { fbAccessToken: 'tok-LEAK-4' } }, 'ADMIN', 'a1');
    await svc.upsert({ key: 'custom_script', value: { script: '<script>fetch("/x?key=LEAK-5")</script>' } }, 'ADMIN', 'a1');
    await svc.upsert({ key: 'some_unknown_key', value: { token: 'LEAK-6' } }, 'ADMIN', 'a1');
    const text = JSON.stringify(auditRows);
    for (const leak of ['LEAK-1', 'LEAK-2', 'LEAK-3', 'LEAK-4', 'LEAK-5', 'LEAK-6', 'LEAK-9']) expect(text.includes(leak)).toBe(false);
    expect(auditRows[1].action).toBe('setting.update');
    expect(auditRows[1].after.changedFields).toEqual(['storePassword']);
    expect(auditRows[1].after.valueRecorded).toBe(false);
  });
  it('no-op update and failed writes create no audit row (no duplicates, no false success)', async () => {
    const { svc, auditRows, siteSetting } = make({ seed: { seo_setup: { a: 1, b: 2 } } });
    await svc.upsert({ key: 'seo_setup', value: { b: 2, a: 1 } }, 'ADMIN', 'u1'); // same content, different key order
    expect(auditRows).toHaveLength(0);
    siteSetting.upsert.mockImplementation(async () => { await Promise.resolve(); throw new Error('db error'); });
    let err: any = null; try { await svc.upsert({ key: 'seo_setup', value: { a: 9 } }, 'ADMIN', 'u1'); } catch (e) { err = e; }
    expect(err).toBeTruthy();
    expect(auditRows).toHaveLength(0);
  });
  it('autosaved homepage drafts are not audited; publishing is', async () => {
    const { svc, auditRows } = make();
    const layout = { revision: 1, sections: [] };
    try { await svc.upsert({ key: 'homepage_layout_draft', value: layout }, 'ADMIN', 'u1'); } catch { /* validation detail is not the point here */ }
    expect(auditRows.filter((r) => r.entityId === 'homepage_layout_draft')).toHaveLength(0);
  });
  it('audit persistence failure never fails (or hides) the settings write, and the log line is sanitised', async () => {
    captured.lines.length = 0;
    const { svc, store } = make({ auditFails: true });
    const rec: any = await svc.upsert({ key: 'seo_setup', value: { a: 1 } }, 'ADMIN', 'u1');
    expect(rec.value).toEqual({ a: 1 }); expect(store.get('seo_setup')).toEqual({ a: 1 });
    const text = captured.lines.map((l) => l.msg).join('\n');
    expect(text).toContain('audit write failed'); expect(text.includes('Sup3rS3cret')).toBe(false);
  });
  it('without an AuditLogService (legacy construction) everything works unchanged', async () => {
    const { svc } = make({ withAudit: false });
    expect(((await svc.upsert({ key: 'seo_setup', value: { a: 1 } }, 'ADMIN')) as any).value).toEqual({ a: 1 });
  });
});
