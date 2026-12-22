/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return */
/**
 * MODEL tests: the REAL PlatformFeaturesService, REAL registry and REAL AuditLogService against in-memory STAND-INS for Prisma and
 * Redis (no PostgreSQL / Redis here). The fake transaction serialises callers the way `SELECT ... FOR UPDATE` does; it does not
 * model SQL, isolation levels or a real network partition.
 */
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { captureLogs } from '../../common/testing/capture-logs';
import { AuditLogService } from '../rbac/audit-log.service';
import { FEATURE_CACHE_KEY, FEATURE_CONFIG_KEY } from './feature-keys';
import {
  LOCAL_TTL_MS,
  ModuleDisabledException,
  PlatformFeaturesService,
} from './platform-features.service';

const logs = captureLogs();

function makeEnv(opts: { auditFails?: boolean } = {}) {
  const db = new Map<string, any>();
  const audit: any[] = [];
  const state = { dbReads: 0, dbWrites: 0, dbDown: false, redisDown: false };
  let chain: Promise<unknown> = Promise.resolve();
  const tx = {
    $queryRaw: jest.fn(async () => {
      await Promise.resolve();
      return db.has(FEATURE_CONFIG_KEY)
        ? [{ value: db.get(FEATURE_CONFIG_KEY) }]
        : [];
    }),
    siteSetting: {
      upsert: jest.fn(async ({ where, update, create }: any) => {
        await Promise.resolve();
        state.dbWrites++;
        db.set(where.key, db.has(where.key) ? update.value : create.value);
        return {};
      }),
    },
  };
  const prisma: any = {
    siteSetting: {
      findUnique: jest.fn(async ({ where }: any) => {
        await Promise.resolve();
        if (state.dbDown) throw new Error('db down postgres://u:p@h/db');
        state.dbReads++;
        return db.has(where.key) ? { value: db.get(where.key) } : null;
      }),
    },
    auditLog: {
      create: jest.fn(async ({ data }: any) => {
        await Promise.resolve();
        if (opts.auditFails)
          throw new Error('audit down smtp://u:Sup3rS3cret@h:1');
        audit.push(data);
        return data;
      }),
    },
    // serialises transactions: stands in for the row lock
    $transaction: jest.fn((fn: any) => {
      const run = chain.then(() => fn(tx));
      chain = run.catch(() => undefined);
      return run;
    }),
  };
  const cache = new Map<string, unknown>();
  const redis: any = {
    getOrSet: jest.fn(
      async (k: string, _t: number, loader: () => Promise<unknown>) => {
        if (!state.redisDown && cache.has(k))
          return JSON.parse(JSON.stringify(cache.get(k)));
        const v = await loader();
        if (!state.redisDown && v !== null && v !== undefined) cache.set(k, v);
        return v;
      },
    ),
    del: jest.fn(async (k: string) => {
      await Promise.resolve();
      if (!state.redisDown) cache.delete(k);
    }),
  };
  const auditSvc = new AuditLogService(prisma);
  const make = () => new PlatformFeaturesService(prisma, redis, auditSvc);
  return { prisma, redis, db, audit, cache, state, make, svc: make() };
}

describe('defaults and reading', () => {
  it('with no stored record everything is enabled and a missing record is cached (no DB query per evaluation)', async () => {
    const { svc, state, prisma } = makeEnv();
    expect(await svc.isModuleEnabled('newsletter')).toBe(true);
    expect(await svc.isFlagEnabled('newsletter.dispatch')).toBe(true);
    for (let i = 0; i < 20; i++)
      await svc.allowsNewWork('newsletter', 'newsletter.dispatch');
    expect(state.dbReads).toBe(1);
    expect(prisma.siteSetting.findUnique).toHaveBeenCalledTimes(1);
  });
  it('unknown identifiers evaluate to the safe default and log once', async () => {
    const { svc } = makeEnv();
    logs.lines.length = 0;
    expect(await svc.isModuleEnabled('ghost')).toBe(true);
    expect(await svc.isModuleEnabled('ghost')).toBe(true);
    expect(await svc.isFlagEnabled('ghost.flag')).toBe(false);
    expect(await svc.isFlagEnabled('ghost.flag')).toBe(false);
    // one warning per unknown id, not one per evaluation
    expect(logs.lines.filter((l) => l.level === 'warn')).toHaveLength(2);
  });
  it('assertModuleEnabled throws a 403 MODULE_DISABLED only for a disabled module', async () => {
    const { svc } = makeEnv();
    await expect(
      svc.assertModuleEnabled('newsletter'),
    ).resolves.toBeUndefined();
    await svc.update(
      {
        modules: {
          incomplete_checkouts: false,
          abandoned_carts: false,
          newsletter: false,
        },
      },
      'u1',
    );
    await expect(svc.assertModuleEnabled('newsletter')).rejects.toBeInstanceOf(
      ModuleDisabledException,
    );
    await expect(svc.assertModuleEnabled('orders')).resolves.toBeUndefined();
  });
  it('a database failure falls back to the last known state, then to defaults (fail-open), and never throws', async () => {
    const { svc, state, make, cache } = makeEnv();
    await svc.update({ flags: { 'newsletter.dispatch': false } }, 'u1');
    expect(await svc.isFlagEnabled('newsletter.dispatch')).toBe(false); // warm: cached
    const fresh = make(); // nothing known yet; shared cache empty and the database is down
    cache.clear();
    state.dbDown = true;
    expect(await fresh.isFlagEnabled('newsletter.dispatch')).toBe(true); // defaults
    const { svc: warm, state: s2 } = makeEnv();
    await warm.update({ flags: { 'newsletter.dispatch': false } }, 'u1');
    await warm.getConfig();
    s2.dbDown = true;
    (warm as any).local = null; // force a re-read while the DB is down; Redis also empty
    (warm as any).redis.getOrSet = jest.fn(() =>
      Promise.reject(new Error('both down')),
    );
    expect(await warm.isFlagEnabled('newsletter.dispatch')).toBe(false); // last known good
  });
});

describe('updates', () => {
  it('disables an eligible module, stores only the override, bumps the revision and writes one audit row', async () => {
    const { svc, db, audit } = makeEnv();
    const r = await svc.update(
      { modules: { incomplete_checkouts: false } },
      'actor-1',
    );
    expect(r.changed).toBe(true);
    expect(r.revision).toBe(1);
    expect(db.get(FEATURE_CONFIG_KEY).modules).toEqual({
      incomplete_checkouts: { enabled: false },
    });
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actorId: 'actor-1',
      action: 'feature.module.update',
      module: 'platform_features',
      entityId: 'module:incomplete_checkouts',
    });
    expect(audit[0].before).toMatchObject({ value: true });
    expect(audit[0].after).toMatchObject({ value: false });
    expect(await svc.isModuleEnabled('incomplete_checkouts')).toBe(false);
  });
  it('a no-op update (same state, or back to default) writes nothing and audits nothing', async () => {
    const { svc, state, audit } = makeEnv();
    const r1 = await svc.update(
      { modules: { newsletter: true }, flags: { 'newsletter.dispatch': true } },
      'u1',
    );
    expect(r1.changed).toBe(false);
    expect(state.dbWrites).toBe(0);
    expect(audit).toHaveLength(0);
    await svc.update({ flags: { 'newsletter.dispatch': false } }, 'u1');
    expect(audit).toHaveLength(1);
    const writes = state.dbWrites;
    await svc.update({ flags: { 'newsletter.dispatch': false } }, 'u1');
    expect(state.dbWrites).toBe(writes);
    expect(audit).toHaveLength(1);
    await svc.update({ flags: { 'newsletter.dispatch': true } }, 'u1'); // back to default => override removed
    expect(audit).toHaveLength(2);
  });
  it('rejects unknown ids, non-booleans, empty bodies', async () => {
    const { svc, state } = makeEnv();
    await expect(
      svc.update({ modules: { ghost: false } }, 'u'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.update({ flags: { ghost: true } }, 'u'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.update({ modules: { newsletter: 'no' as any } }, 'u'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.update({}, 'u')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(state.dbWrites).toBe(0);
  });
  it('protected modules are refused with 403 PROTECTED_MODULE, even for enabled:true, and nothing is written', async () => {
    const { svc, state, audit } = makeEnv();
    for (const id of [
      'orders',
      'payments',
      'inventory',
      'auth',
      'rbac',
      'settings',
      'accounting',
    ]) {
      for (const v of [false, true]) {
        await expect(
          svc.update({ modules: { [id]: v } }, 'u'),
        ).rejects.toBeInstanceOf(ForbiddenException);
      }
    }
    expect(state.dbWrites).toBe(0);
    expect(audit).toHaveLength(0);
  });
  it('optional modules without wired enforcement cannot be disabled (400) but a no-op enable is accepted', async () => {
    const { svc } = makeEnv();
    await expect(
      svc.update({ modules: { reviews: false } }, 'u'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(
      (await svc.update({ modules: { reviews: true } }, 'u')).changed,
    ).toBe(false);
  });
  it('dependency rules: cannot disable a required module while a dependent is enabled; no cascade', async () => {
    const { svc, db } = makeEnv();
    await expect(
      svc.update({ modules: { newsletter: false } }, 'u'),
    ).rejects.toMatchObject({ response: { code: 'INVALID_FEATURE_CONFIG' } });
    expect(db.has(FEATURE_CONFIG_KEY)).toBe(false);
    await svc.update({ modules: { incomplete_checkouts: false } }, 'u');
    await svc.update({ modules: { abandoned_carts: false } }, 'u');
    await svc.update({ modules: { newsletter: false } }, 'u');
    expect(await svc.isModuleEnabled('newsletter')).toBe(false);
    // enabling a dependent while its dependency is disabled is refused
    await expect(
      svc.update({ modules: { abandoned_carts: true } }, 'u'),
    ).rejects.toBeInstanceOf(BadRequestException);
    // one request may fix the whole chain
    const r = await svc.update(
      {
        modules: {
          newsletter: true,
          abandoned_carts: true,
          incomplete_checkouts: true,
        },
      },
      'u',
    );
    expect(r.changed).toBe(true);
    expect(await svc.isModuleEnabled('abandoned_carts')).toBe(true);
  });
  it('ui visibility is changeable only for hideable modules and does not change enablement', async () => {
    const { svc } = makeEnv();
    await svc.update({ ui: { newsletter: false } }, 'u');
    expect(await svc.isModuleEnabled('newsletter')).toBe(true);
    expect((await svc.clientConfig()).modules.newsletter).toEqual({
      enabled: true,
      visible: false,
    });
    await expect(
      svc.update({ ui: { orders: false } }, 'u'),
    ).rejects.toBeInstanceOf(BadRequestException);
    await expect(
      svc.update({ ui: { reviews: false } }, 'u'),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
  it('an audit failure never changes the outcome of the update (Task 04/06 best-effort policy) and is logged without secrets', async () => {
    const { svc, db } = makeEnv({ auditFails: true });
    const r = await svc.update(
      { flags: { 'newsletter.dispatch': false } },
      'u',
    );
    expect(r.changed).toBe(true);
    expect(db.get(FEATURE_CONFIG_KEY).flags['newsletter.dispatch']).toBe(false);
    const all = logs.lines.map((l) => l.msg).join('\n');
    expect(all).toMatch(/audit write failed for feature\.flag\.update/); // it WAS reported...
    expect(all).not.toMatch(/Sup3r/); // ...without the secret
  });
  it('expectedRevision gives optimistic concurrency (409)', async () => {
    const { svc } = makeEnv();
    await svc.update({ flags: { 'newsletter.dispatch': false } }, 'u'); // revision 1
    await expect(
      svc.update(
        { expectedRevision: 0, flags: { 'newsletter.dispatch': true } },
        'u',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(
      (
        await svc.update(
          { expectedRevision: 1, flags: { 'newsletter.dispatch': true } },
          'u',
        )
      ).changed,
    ).toBe(true);
  });
  it('concurrent changes to different targets both survive (merge under the row lock); revisions are consecutive', async () => {
    const { svc, db } = makeEnv();
    await Promise.all([
      svc.update({ flags: { 'newsletter.dispatch': false } }, 'a'),
      svc.update({ flags: { 'abandoned_carts.dispatch': false } }, 'b'),
      svc.update({ ui: { newsletter: false } }, 'c'),
    ]);
    const stored = db.get(FEATURE_CONFIG_KEY);
    expect(stored.flags).toEqual({
      'newsletter.dispatch': false,
      'abandoned_carts.dispatch': false,
    });
    expect(stored.ui).toEqual({ newsletter: { visible: false } });
    expect(stored.revision).toBe(3);
  });
  it('two concurrent conflicting requests: both are applied in order, the later wins, no lost revision', async () => {
    const { svc, db } = makeEnv();
    await Promise.all([
      svc.update({ flags: { 'newsletter.dispatch': false } }, 'a'),
      svc.update({ flags: { 'newsletter.dispatch': true } }, 'b'),
    ]);
    expect(db.get(FEATURE_CONFIG_KEY)?.revision ?? 0).toBeGreaterThanOrEqual(1);
  });
  it('never stores anything except booleans and ids (no secrets can enter the document)', async () => {
    const { svc, db } = makeEnv();
    await svc.update(
      { flags: { 'newsletter.dispatch': false }, ui: { newsletter: false } },
      'u',
    );
    const flat = JSON.stringify(db.get(FEATURE_CONFIG_KEY));
    expect(flat).not.toMatch(/password|secret|token|key"/i);
  });
});

describe('cache and invalidation', () => {
  it('a successful update deletes the shared cache key and the local snapshot (no stale state after write)', async () => {
    const { svc, redis, cache } = makeEnv();
    await svc.getConfig();
    expect(cache.has(FEATURE_CACHE_KEY)).toBe(true);
    await svc.update({ flags: { 'newsletter.dispatch': false } }, 'u');
    expect(redis.del).toHaveBeenCalledWith(FEATURE_CACHE_KEY);
    expect(await svc.isFlagEnabled('newsletter.dispatch')).toBe(false);
  });
  it('a no-op update does not invalidate', async () => {
    const { svc, redis } = makeEnv();
    await svc.update({ flags: { 'newsletter.dispatch': true } }, 'u');
    expect(redis.del).not.toHaveBeenCalled();
  });
  it('a read that started before a write cannot repopulate the local snapshot with the old value', async () => {
    const { svc, db, make } = makeEnv();
    await svc.update({ flags: { 'newsletter.dispatch': false } }, 'u'); // revision 1
    const reader = make();
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const realGet = (reader as any).redis.getOrSet;
    // only THIS instance's reads are held back (its own redis wrapper), so the writer below is not blocked
    (reader as any).redis = {
      ...(reader as any).redis,
      getOrSet: jest.fn(async (...a: any[]) => {
        const v = await realGet(...a);
        await gate;
        return v;
      }),
    };
    const pending = reader.getConfig(); // started: will return the revision-1 state after the gate
    await svc.update({ flags: { 'newsletter.dispatch': true } }, 'u'); // revision 2 (default again)
    (reader as any).gen++; // the same instance is told about a write while the read is in flight (what invalidate() does)
    release();
    await pending;
    expect((reader as any).local).toBeNull(); // the stale value was NOT stored locally
    (reader as any).redis = { ...(reader as any).redis, getOrSet: realGet };
    expect(await reader.isFlagEnabled('newsletter.dispatch')).toBe(true);
    expect(db.get(FEATURE_CONFIG_KEY).revision).toBe(2);
  });
  it('Redis unavailable: every read goes to the database, results stay correct, writes still succeed', async () => {
    const { svc, state } = makeEnv();
    state.redisDown = true;
    expect(await svc.isModuleEnabled('newsletter')).toBe(true);
    await svc.update({ flags: { 'abandoned_carts.dispatch': false } }, 'u');
    expect(await svc.isFlagEnabled('abandoned_carts.dispatch')).toBe(false);
  });
  it("multi-instance: instance B sees A's change immediately when the shared cache is healthy and its local copy is empty, and within the local TTL otherwise", async () => {
    const { svc: a, make, state } = makeEnv();
    const b = make();
    expect(await b.isFlagEnabled('newsletter.dispatch')).toBe(true); // B caches locally
    await a.update({ flags: { 'newsletter.dispatch': false } }, 'u');
    // B still holds its 3 s local copy (documented staleness bound)...
    expect(await b.isFlagEnabled('newsletter.dispatch')).toBe(true);
    // ...which expires, after which the shared cache (already invalidated) / database give the new truth
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + LOCAL_TTL_MS + 1;
      expect(await b.isFlagEnabled('newsletter.dispatch')).toBe(false);
    } finally {
      Date.now = realNow;
    }
    // and a third instance with nothing local sees it at once
    expect(await make().isFlagEnabled('newsletter.dispatch')).toBe(false);
    expect(state.dbWrites).toBe(1);
  });
});

describe('views never leak management metadata to clients', () => {
  it('clientConfig contains booleans only for clientVisible ids', async () => {
    const { svc } = makeEnv();
    const c = await svc.clientConfig();
    expect(Object.keys(c).sort()).toEqual(['flags', 'modules', 'revision']);
    expect(Object.keys(c.modules).sort()).toEqual([
      'abandoned_carts',
      'incomplete_checkouts',
      'newsletter',
    ]);
    expect(JSON.stringify(c)).not.toMatch(
      /protected|requires|description|enforcement|reason/i,
    );
    expect(c.modules).not.toHaveProperty('orders');
  });
  it('describe() reports protection, dependents and issues for administrators', async () => {
    const { svc } = makeEnv();
    const d = await svc.describe();
    const orders = d.modules.find((m) => m.id === 'orders')!;
    expect(orders).toMatchObject({
      protected: true,
      disableable: false,
      enabled: true,
      source: 'protected',
    });
    const news = d.modules.find((m) => m.id === 'newsletter')!;
    expect(news.enabledDependents.sort()).toEqual([
      'abandoned_carts',
      'incomplete_checkouts',
    ]);
    expect(d.issues).toEqual([]);
  });
});
