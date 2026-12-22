// Task 07 corrections: REAL PostgreSQL concurrency checks of the real SettingsService / IntegrationVaultService.
// Prisma Client is replaced by the small `pg` adapter below, so Prisma's own SQL generation is NOT verified here.
// Run: VAULT_PG_URL=postgres://... (a THROWAWAY database: it creates its own schema and drops it) - needs `pg` installed.
import assert from 'node:assert/strict';
import pg from 'pg';

export async function run({ IntegrationVaultService, SettingsService, env }) {
  const schema = `vault_t_${process.pid}`;
  const pool = new pg.Pool({ connectionString: process.env.VAULT_PG_URL, max: 10, options: `-c search_path=${schema}` });
  await pool.query(`CREATE SCHEMA ${schema}; CREATE TABLE ${schema}.site_settings (id serial PRIMARY KEY, key text UNIQUE NOT NULL, value jsonb NOT NULL)`);
  const flat = (strings, values) => [strings.reduce((a, s, i) => a + (i ? `$${i}` : '') + s, ''), values];
  const client = (q) => {
    const one = async (sql, p) => (await q.query(sql, p)).rows[0] ?? null;
    const J = (v) => JSON.stringify(v);
    const raw = async (first, ...rest) => {
      const [sql, p] = first.sql !== undefined ? flat(first.strings, first.values) : flat(first, rest);
      return (await q.query(sql, p)).rows;
    };
    return {
      $queryRaw: raw,
      $executeRaw: raw,
      siteSetting: {
        findUnique: ({ where }) => one('SELECT * FROM site_settings WHERE key=$1', [where.key]),
        findMany: async ({ where }) => (await q.query('SELECT * FROM site_settings WHERE starts_with(key,$1)', [where.key.startsWith])).rows,
        upsert: ({ where, update, create }) => one('INSERT INTO site_settings(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=$3 RETURNING *', [where.key, J(create.value), J(update.value)]),
        update: ({ where, data }) => one('UPDATE site_settings SET value=$2 WHERE key=$1 RETURNING *', [where.key, J(data.value)]),
        updateMany: async ({ where, data }) => ({ count: (await q.query('UPDATE site_settings SET value=$2 WHERE key=$1 AND value=$3::jsonb', [where.key, J(data.value), J(where.value.equals)])).rowCount }),
        deleteMany: async ({ where }) => ({ count: (await q.query('DELETE FROM site_settings WHERE key=$1', [where.key])).rowCount }),
      },
    };
  };
  const prisma = {
    ...client(pool),
    async $transaction(fn) {
      const c = await pool.connect();
      try { await c.query('BEGIN'); const r = await fn(client(c)); await c.query('COMMIT'); return r; }
      catch (e) { await c.query('ROLLBACK'); throw e; }
      finally { c.release(); }
    },
  };
  const redis = { del: async () => {}, getOrSet: async (_k, _t, load) => load() };
  const vault = new IntegrationVaultService(prisma, undefined, redis);
  vault.env = env; vault.onModuleInit();
  const settings = new SettingsService(prisma, redis, undefined, vault);
  const reset = () => pool.query('TRUNCATE site_settings');
  let passed = 0;
  const check = async (name, fn) => { await reset(); await fn(); passed++; console.log('ok -', name); };
  const ROUNDS = 20;
  try {
    await check('concurrent FIRST vault writes of one integration keep both fields', async () => {
      for (let i = 0; i < ROUNDS; i++) {
        await reset();
        await Promise.all([vault.mutate('ecommerce_tracking', { fbAccessToken: 'a' }, 'r'), vault.mutate('ecommerce_tracking', { ga4ApiSecret: 'b' }, 'r')]);
        assert.deepEqual(await vault.resolve('ecommerce_tracking'), { fbAccessToken: 'a', ga4ApiSecret: 'b' });
      }
    });
    await check('concurrent first write through the settings form and the vault API keep both', async () => {
      for (let i = 0; i < ROUNDS; i++) {
        await reset();
        await Promise.all([settings.upsert({ key: 'ecommerce_tracking', value: { fbAccessToken: 'a' } }, 'SUPER_ADMIN', 'r'), vault.mutate('ecommerce_tracking', { ga4ApiSecret: 'b' }, 'r')]);
        assert.deepEqual(await vault.resolve('ecommerce_tracking'), { fbAccessToken: 'a', ga4ApiSecret: 'b' });
      }
    });
    await check('concurrent UPDATES of an existing blob keep both', async () => {
      await vault.mutate('ecommerce_tracking', { fbAccessToken: '0', ga4ApiSecret: '0' }, 'r');
      for (let i = 1; i <= ROUNDS; i++) {
        await Promise.all([vault.mutate('ecommerce_tracking', { fbAccessToken: `a${i}` }, 'r'), vault.mutate('ecommerce_tracking', { ga4ApiSecret: `b${i}` }, 'r')]);
        assert.deepEqual(await vault.resolve('ecommerce_tracking'), { fbAccessToken: `a${i}`, ga4ApiSecret: `b${i}` });
      }
    });
    await check('a lock on one integration does not block another', async () => {
      await prisma.$transaction(async (tx) => {
        await vault.lockIntegration(tx, 'payment_gateway');
        let timer;
        await Promise.race([vault.mutate('ecommerce_tracking', { fbAccessToken: 'x' }, 'r'), new Promise((_, no) => { timer = setTimeout(() => no(new Error('blocked')), 3000); })]);
        clearTimeout(timer);
      });
    });
    await check('rekey waits for an in-flight write and keeps the newer credential', async () => {
      await vault.mutate('ecommerce_tracking', { fbAccessToken: 'old' }, 'r');
      const next = new IntegrationVaultService(prisma, undefined, redis);
      next.env = env.rotated; next.onModuleInit();
      let release, locked;
      const held = new Promise((r) => (locked = r));
      const gate = new Promise((r) => (release = r));
      const writer = prisma.$transaction(async (tx) => {
        await vault.writeSettingValue(tx, 'ecommerce_tracking', { fbAccessToken: 'newer' }, undefined, 'SUPER_ADMIN', 'r');
        locked(); await gate;
      });
      await held;
      let done = false;
      const rekey = next.rekey('r').then((o) => { done = true; return o; });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(done, false, 'rekey must be waiting on the lock');
      release(); await writer;
      const out = await rekey;
      assert.equal(out.rekeyed, 1);
      assert.equal((await next.resolve('ecommerce_tracking')).fbAccessToken, 'newer');
    });
  } finally {
    await pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await pool.end();
  }
  console.log(`${passed} PostgreSQL checks passed`);
}
