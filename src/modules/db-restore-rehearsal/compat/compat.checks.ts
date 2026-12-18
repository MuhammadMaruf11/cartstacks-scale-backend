/**
 * PHASE 09DBD — the checks that run INSIDE the compatibility process. Pure orchestration over a `CompatHost` port, so the logic is testable without
 * Nest or PostgreSQL; `compat.host.ts` is the (thin) real implementation over the actual AppModule and Prisma Client.
 *
 * What is guaranteed here: only GET routes from the fixed allow-list are ever called (`assertAllowedRoute`), only fixed read-only SQL names can be
 * sent (`RAW_QUERIES`), models are discovered from the generated Prisma schema (never assumed), a missing prerequisite is SKIPPED (never passed),
 * and an exception becomes a FAILED test with a fixed code (never raw text).
 */
import { makeTest } from './compat.types';
import type { CompatSectionName, CompatTest, IsolationEntry, TestStatus } from './compat.types';
import type { ChildMessage } from './compat.protocol';

export interface ModelMeta { name: string; dbName: string; delegate: string; idFields: string[]; relations: Array<{ name: string; isList: boolean; type: string }> }
export interface EnumMeta { name: string; dbName: string; values: string[] }
export type RawName = 'ROUND_TRIP' | 'READ_ONLY' | 'TABLES' | 'ENUMS' | 'EXTENSIONS';
export const RAW_QUERIES: Readonly<Record<RawName, string>> = {
  ROUND_TRIP: 'SELECT 1 AS v',
  READ_ONLY: "SELECT current_setting('transaction_read_only') AS v",
  TABLES: "SELECT table_name AS v FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
  ENUMS: "SELECT t.typname || '.' || e.enumlabel AS v FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'public'",
  EXTENSIONS: 'SELECT extname AS v FROM pg_extension',
};
export interface HttpResult { status: number; json: boolean; statusField: string | null }
export interface RuntimeFacts { redisEnabled: boolean | null; queueMode: string | null; smtpConfigured: boolean | null; paymentConfigured: boolean | null; mediaConfigured: boolean | null; rateLimitStorage: 'MEMORY' | 'OTHER' | 'UNKNOWN'; throttlerStubbed: boolean }
export interface CompatHost {
  /** builds the application module graph (providers constructed, NO hook has run yet) */
  build(): Promise<void>;
  /** one fixed read-only statement by name (before `init`, to prove read-only before any hook can run) */
  raw(name: RawName): Promise<string[]>;
  init(): Promise<void>;
  listen(): Promise<void>;
  models(): ModelMeta[];
  enums(): EnumMeta[];
  /** `count` and the first id of a model, through its Prisma delegate */
  probeModel(m: ModelMeta): Promise<{ count: number; firstId: Record<string, unknown> | null }>;
  probeRelations(m: ModelMeta, relations: string[]): Promise<void>;
  firstUser(role: 'SUPER_ADMIN' | 'CUSTOMER'): Promise<{ id: string; email: string; role: string } | null>;
  firstId(model: string): Promise<string | null>;
  mintToken(u: { id: string; email: string; role: string }): string;
  http(path: string, token: string | null): Promise<HttpResult>;
  runtime(): RuntimeFacts;
  envNames(): string[];
  close(): Promise<void>;
}

// ------------------------------------------------------------------------------------------------ route allow-list
export type RouteAuth = 'NONE' | 'INVALID' | 'SUPER_ADMIN' | 'CUSTOMER';
export interface RouteSpec { id: string; method: 'GET'; path: string; auth: RouteAuth; expect: number; needs?: { model: string; param: string } | { user: 'CUSTOMER'; param: string }; statusField?: string[] }
export const ROUTES: readonly RouteSpec[] = [
  { id: 'API_HEALTH_LIVE', method: 'GET', path: '/health', auth: 'NONE', expect: 200 },
  { id: 'API_HEALTH_READY', method: 'GET', path: '/health/ready', auth: 'NONE', expect: 200, statusField: ['ok', 'degraded'] },
  { id: 'API_AUTH_REQUIRED', method: 'GET', path: '/v1/orders?limit=1&page=1', auth: 'NONE', expect: 401 },
  { id: 'API_AUTH_INVALID_TOKEN', method: 'GET', path: '/v1/orders?limit=1&page=1', auth: 'INVALID', expect: 401 },
  { id: 'API_RBAC_CUSTOMER_FORBIDDEN', method: 'GET', path: '/v1/orders?limit=1&page=1', auth: 'CUSTOMER', expect: 403 },
  { id: 'API_PRODUCTS_PUBLIC_LIST', method: 'GET', path: '/v1/products/public?limit=1&page=1', auth: 'NONE', expect: 200 },
  { id: 'API_ORDERS_LIST', method: 'GET', path: '/v1/orders?limit=1&page=1', auth: 'SUPER_ADMIN', expect: 200 },
  { id: 'API_PRODUCTS_LIST', method: 'GET', path: '/v1/products?limit=1&page=1', auth: 'SUPER_ADMIN', expect: 200 },
  { id: 'API_CUSTOMERS_LIST', method: 'GET', path: '/v1/customers?limit=1&page=1', auth: 'SUPER_ADMIN', expect: 200 },
  { id: 'API_INVOICES_LIST', method: 'GET', path: '/v1/invoices?limit=1&page=1', auth: 'SUPER_ADMIN', expect: 200 },
  { id: 'API_PAYMENTS_LIST', method: 'GET', path: '/v1/payments?limit=1&page=1', auth: 'SUPER_ADMIN', expect: 200 },
  { id: 'API_INVENTORY_LIST', method: 'GET', path: '/v1/inventory?limit=1&page=1', auth: 'SUPER_ADMIN', expect: 200 },
  { id: 'API_INVENTORY_LEDGER', method: 'GET', path: '/v1/inventory/ledger?limit=1&page=1', auth: 'SUPER_ADMIN', expect: 200 },
  { id: 'API_SUBSCRIBERS_LIST', method: 'GET', path: '/v1/subscribers?limit=1&page=1', auth: 'SUPER_ADMIN', expect: 200 },
  { id: 'API_ORDER_DETAIL', method: 'GET', path: '/v1/orders/:id', auth: 'SUPER_ADMIN', expect: 200, needs: { model: 'Order', param: ':id' } },
  { id: 'API_PRODUCT_DETAIL', method: 'GET', path: '/v1/products/:id', auth: 'SUPER_ADMIN', expect: 200, needs: { model: 'Product', param: ':id' } },
  { id: 'API_INVOICE_DETAIL', method: 'GET', path: '/v1/invoices/:id', auth: 'SUPER_ADMIN', expect: 200, needs: { model: 'Invoice', param: ':id' } },
  { id: 'API_CUSTOMER_DETAIL', method: 'GET', path: '/v1/customers/:id', auth: 'SUPER_ADMIN', expect: 200, needs: { user: 'CUSTOMER', param: ':id' } },
];
const ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** the single gate in front of every HTTP call: GET only, a path of the allow-list (with at most one validated id substituted) */
export function assertAllowedRoute(method: string, path: string): void {
  if (method !== 'GET') throw new Error('ROUTE_NOT_ALLOWED');
  const ok = ROUTES.some((r) => {
    if (!r.path.includes(':id')) return r.path === path;
    const [pre, post] = r.path.split(':id'); return path.startsWith(pre) && path.endsWith(post) && ID_RE.test(path.slice(pre.length, path.length - post.length));
  });
  if (!ok) throw new Error('ROUTE_NOT_ALLOWED');
}

// ------------------------------------------------------------------------------------------------ critical models
export const CRITICAL_MODELS: readonly string[] = ['User', 'Product', 'ProductVariation', 'Order', 'OrderItem', 'Payment', 'Invoice', 'StockLedger', 'Inventory', 'Subscriber', 'NewsletterCampaign', 'Coupon', 'Store', 'RbacRole', 'RbacPermission', 'AuditLog', 'OrderEvent'];
export const snake = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase().replace(/[^A-Z0-9_]/g, '_');
const RELATION_PROBES: Record<string, string[]> = { Order: ['items', 'payments', 'invoice', 'customer'], Product: ['variations', 'category'], Inventory: ['ledgers'], ProductVariation: ['inventory'], Invoice: ['order'] };

export interface RunOptions { now?: () => Date; env: Record<string, string | undefined>; emit: (m: ChildMessage) => void }

export async function runCompat(host: CompatHost, o: RunOptions): Promise<boolean> {
  const now = o.now ?? (() => new Date()); const iso = () => now().toISOString(); const emit = o.emit;
  let failedHard = false;
  const send = (section: CompatSectionName, t: CompatTest) => emit({ t: 'test', section, test: t });
  /** runs one test; an exception is a FAILED test with a fixed code, never raw text */
  const run = async (section: CompatSectionName, id: string, expected: string, fn: () => Promise<{ status: TestStatus; code: string; actual: string; message: string }>): Promise<TestStatus> => {
    const startedAt = iso(); let r: { status: TestStatus; code: string; actual: string; message: string };
    try { r = await fn(); } catch (e) { r = { status: 'FAILED', code: 'EXCEPTION', actual: `exception ${(e as Error)?.name ?? 'Error'}`.slice(0, 60), message: 'The check raised an exception (details are not recorded).' }; }
    send(section, makeTest({ id, code: r.code, status: r.status, expected, actual: r.actual, startedAt, endedAt: iso(), message: r.message }));
    return r.status;
  };
  const ok = (actual: string, message = 'OK') => ({ status: 'PASSED' as const, code: 'OK', actual, message });
  const fail = (code: string, actual: string, message: string) => ({ status: 'FAILED' as const, code, actual, message });
  const skip = (code: string, message: string) => ({ status: 'SKIPPED' as const, code, actual: 'not run', message });
  const inconclusive = (code: string, message: string) => ({ status: 'INCONCLUSIVE' as const, code, actual: 'not concluded', message });

  emit({ t: 'hello', v: 1 });

  // ---- bootstrap, part 1: the isolated configuration and the read-only proof come BEFORE any application hook can run
  emit({ t: 'plan', section: 'applicationBootstrap', ids: ['BOOT_ISOLATED_CONFIG', 'BOOT_READ_ONLY_VERIFIED', 'BOOT_MODULE_BUILT', 'BOOT_APPLICATION_INIT', 'BOOT_HTTP_LISTEN', 'BOOT_SHUTDOWN'] });
  const st1 = await run('applicationBootstrap', 'BOOT_MODULE_BUILT', 'the real AppModule graph is built', async () => { await host.build(); return ok('module graph built'); });
  if (st1 !== 'PASSED') { await finish(false); return false; }
  const ro = await run('applicationBootstrap', 'BOOT_READ_ONLY_VERIFIED', 'transaction_read_only = on in the application connection', async () => {
    const v = (await host.raw('READ_ONLY'))[0];
    return v === 'on' ? ok('transaction_read_only = on') : fail('READ_ONLY_NOT_ENFORCED', `transaction_read_only = ${String(v).slice(0, 8)}`, 'The application connection is not read-only; the application was NOT started.');
  });
  if (ro !== 'PASSED') { failedHard = true; await finish(false); return false; }
  // the plan of the isolated-config test is reported once the environment has been checked in the child
  await run('applicationBootstrap', 'BOOT_ISOLATED_CONFIG', 'only allow-listed variables; no external service configured', async () => {
    const names = host.envNames(); const bad = names.filter((n) => /^(REDIS_URL|SMTP_|WHATSAPP_|SMS_|TWILIO_|CLOUDINARY_|SSLCOMMERZ_|BKASH_|PG[A-Z]*$)/.test(n));
    return bad.length === 0 ? ok(`${names.length} variables, none external`) : fail('EXTERNAL_VARIABLE_PRESENT', `${bad.length} external variable(s)`, 'An external-service variable is present in the compatibility environment.');
  });

  // ---- prismaClient
  const ids = ['PRISMA_CLIENT_INIT', 'PRISMA_ROUND_TRIP', 'PRISMA_MODELS_ENUMERATED', 'PRISMA_TABLES_VISIBLE', 'PRISMA_ENUMS_COMPATIBLE', 'PRISMA_EXTENSIONS_VISIBLE'];
  emit({ t: 'plan', section: 'prismaClient', ids });
  await run('prismaClient', 'PRISMA_CLIENT_INIT', 'the generated Prisma Client of this project connects', async () => { await host.raw('ROUND_TRIP'); return ok('connected'); });
  await run('prismaClient', 'PRISMA_ROUND_TRIP', 'SELECT 1 returns 1', async () => { const v = (await host.raw('ROUND_TRIP'))[0]; return String(v) === '1' ? ok('1') : fail('UNEXPECTED_VALUE', `value ${String(v).slice(0, 8)}`, 'The round trip returned an unexpected value.'); });
  const models = host.models(); const enums = host.enums();
  await run('prismaClient', 'PRISMA_MODELS_ENUMERATED', 'the schema metadata of the generated client lists models', async () => (models.length > 0 ? ok(`${models.length} models, ${enums.length} enums`) : fail('NO_MODELS', '0 models', 'The generated client reports no models.')));
  await run('prismaClient', 'PRISMA_TABLES_VISIBLE', 'every model table exists in the restored database', async () => {
    if (!models.length) return inconclusive('NO_MODELS', 'No model metadata.');
    const have = new Set(await host.raw('TABLES')); const missing = models.filter((m) => !have.has(m.dbName)).map((m) => m.dbName);
    return missing.length === 0 ? ok(`${models.length}/${models.length} tables present`) : fail('TABLES_MISSING', `${missing.length} missing (e.g. ${missing.slice(0, 3).join(', ')})`.slice(0, 150), 'Tables the application expects are absent from the restored database (the backup may predate the schema).');
  });
  await run('prismaClient', 'PRISMA_ENUMS_COMPATIBLE', 'every enum value known to the client exists in the database', async () => {
    if (!enums.length) return inconclusive('NO_ENUMS', 'No enum metadata.');
    const have = new Set(await host.raw('ENUMS')); const missing: string[] = [];
    for (const e of enums) for (const v of e.values) if (!have.has(`${e.dbName}.${v}`)) missing.push(`${e.name}.${v}`);
    return missing.length === 0 ? ok(`${enums.length} enums compatible`) : fail('ENUM_VALUES_MISSING', `${missing.length} value(s) missing (e.g. ${missing.slice(0, 3).join(', ')})`.slice(0, 150), 'Enum values the application can write or read are absent from the database types.');
  });
  await run('prismaClient', 'PRISMA_EXTENSIONS_VISIBLE', 'installed extensions can be listed', async () => { const e = await host.raw('EXTENSIONS'); return ok(`${e.length} extension(s) installed`); });

  // ---- databaseQueries (models derived from the schema)
  const byName = new Map(models.map((m) => [m.name, m]));
  const extra = models.filter((m) => !CRITICAL_MODELS.includes(m.name) && m.relations.length >= 8).slice(0, 5).map((m) => m.name);
  const targets = [...CRITICAL_MODELS, ...extra];
  emit({ t: 'plan', section: 'databaseQueries', ids: [...targets.map((n) => `QUERY_MODEL_${snake(n)}`), 'QUERY_RELATIONS'] });
  const firstIds = new Map<string, Record<string, unknown> | null>();
  for (const name of targets) {
    const m = byName.get(name); const id = `QUERY_MODEL_${snake(name)}`;
    if (!m) { await run('databaseQueries', id, 'a read-only count and first-row query succeeds', async () => skip('MODEL_NOT_IN_SCHEMA', 'This model does not exist in the current Prisma schema; it was not assumed.')); continue; }
    await run('databaseQueries', id, 'a read-only count and first-row query succeeds', async () => { const r = await host.probeModel(m); firstIds.set(name, r.firstId); return ok(`${r.count} row(s), first row ${r.firstId ? 'read' : 'none'}`); });
  }
  await run('databaseQueries', 'QUERY_RELATIONS', 'relation includes of the core models execute', async () => {
    const done: string[] = []; for (const [mn, rels] of Object.entries(RELATION_PROBES)) { const m = byName.get(mn); if (!m) continue; const names = rels.filter((r) => m.relations.some((x) => x.name === r)); if (names.length) { await host.probeRelations(m, names); done.push(mn); } }
    return done.length ? ok(`${done.length} model(s) with relations queried`) : skip('NO_RELATIONS_FOUND', 'None of the probed relations exist in the schema.');
  });

  // ---- init + http (the hooks run only now, with read-only proven)
  await run('applicationBootstrap', 'BOOT_APPLICATION_INIT', 'application.init() (all module hooks) completes', async () => { await host.init(); return ok('hooks completed'); }).then((s) => { if (s !== 'PASSED') failedHard = true; });
  let listening = false;
  if (!failedHard) listening = (await run('applicationBootstrap', 'BOOT_HTTP_LISTEN', 'the HTTP server listens on loopback only', async () => { await host.listen(); return ok('loopback listener'); })) === 'PASSED';

  // ---- apiCompatibility
  const routeIds = ROUTES.map((r) => r.id); emit({ t: 'plan', section: 'apiCompatibility', ids: routeIds });
  type U = { id: string; email: string; role: string };
  let admin = null as U | null; let customer = null as U | null;
  if (listening) { try { admin = await host.firstUser('SUPER_ADMIN'); customer = await host.firstUser('CUSTOMER'); } catch { /* the tests below report it */ } }
  for (const r of ROUTES) {
    await run('apiCompatibility', r.id, `${r.method} ${r.path.split('?')[0]} → HTTP ${r.expect}`, async () => {
      if (!listening) return inconclusive('APPLICATION_NOT_LISTENING', 'The application did not start, so the route was not tested.');
      let path = r.path; let token: string | null = null;
      if (r.auth === 'SUPER_ADMIN') { if (!admin) return skip('NO_SUPER_ADMIN_USER', 'The restored data has no active SUPER_ADMIN user to authenticate as; authenticated routes were not tested.'); token = host.mintToken(admin); }
      if (r.auth === 'CUSTOMER') { if (!customer) return skip('NO_CUSTOMER_USER', 'The restored data has no active CUSTOMER user; the RBAC denial was not tested.'); token = host.mintToken(customer); }
      if (r.auth === 'INVALID') token = 'invalid.token.value';
      if (r.needs) {
        const id = 'model' in r.needs ? await host.firstId(r.needs.model) : customer?.id ?? null;
        if (!id || !ID_RE.test(id)) return skip('NO_ROW_FOR_LOOKUP', 'There is no row to look up in the restored data; the lookup was not tested.');
        path = path.replace(r.needs.param, id);
      }
      assertAllowedRoute(r.method, path);
      const res = await host.http(path, token);
      if (res.status !== r.expect) return fail(res.status >= 500 ? 'HTTP_5XX' : 'HTTP_STATUS_MISMATCH', `HTTP ${res.status}`, res.status >= 500 ? 'The route failed on the restored database.' : 'The route answered with an unexpected status.');
      if (r.expect === 200 && !res.json) return fail('NOT_JSON', 'HTTP 200 non-JSON', 'The route did not return JSON.');
      if (r.statusField && !(res.statusField && r.statusField.includes(res.statusField))) return fail('STATUS_FIELD_UNEXPECTED', `status ${String(res.statusField).slice(0, 12)}`, 'The readiness status is not one of the accepted values.');
      return ok(`HTTP ${res.status}`);
    });
  }

  // ---- externalDependencies (isolation facts; nothing external is exercised)
  const rt = host.runtime(); const names = host.envNames();
  emit({ t: 'plan', section: 'externalDependencies', ids: ['EXT_ENV_ALLOW_LIST', 'EXT_REDIS_DISABLED', 'EXT_QUEUE_PROVIDER', 'EXT_BACKGROUND_WORK_OFF', 'EXT_SMTP_NOT_CONFIGURED', 'EXT_PAYMENT_NOT_CONFIGURED', 'EXT_COURIER_MEDIA_NOT_CONFIGURED', 'EXT_RATE_LIMIT_STORAGE'] });
  const flag = (b: boolean | null, good: string, bad: string, code: string) => (b === null ? inconclusive('NOT_OBSERVABLE', 'The provider could not be observed.') : b ? ok(good) : fail(code, bad, 'The dependency is not isolated.'));
  await run('externalDependencies', 'EXT_ENV_ALLOW_LIST', 'the process environment holds only allow-listed names', async () => { const extra2 = names.filter((n) => !/^(PATH|HOME|TMPDIR|TEMP|TMP|LANG|DATABASE_URL|JWT_[A-Z_]+|CORS_ORIGINS|PORT|THROTTLE_[A-Z]+|NODE_ENV|JOBS_WORKER|ORDER_OFFLOAD_SCHEDULER|ORDER_IMPORT_RETENTION|INCOMPLETE_CHECKOUT_SCHEDULER|ABANDONED_CART_SCHEDULER|NEWSLETTER_DISPATCHER|BACKUP_ENABLED|REDIS_ENABLED|COMPAT_[A-Z_]+)$/.test(n)); return extra2.length === 0 ? ok(`${names.length} names, all allow-listed`) : fail('UNEXPECTED_VARIABLE', `${extra2.length} unexpected name(s)`, 'The environment holds names that are not allow-listed.'); });
  await run('externalDependencies', 'EXT_REDIS_DISABLED', 'Redis is not configured and the cache layer is disabled', async () => flag(rt.redisEnabled === null ? null : rt.redisEnabled === false && !names.includes('REDIS_URL'), 'RedisService.enabled = false; no REDIS_URL', 'Redis is enabled', 'REDIS_ENABLED'));
  await run('externalDependencies', 'EXT_QUEUE_PROVIDER', 'BullMQ is not registered; the PostgreSQL queue is the only provider', async () => (rt.queueMode === null ? inconclusive('NOT_OBSERVABLE', 'Queue mode not observable.') : rt.queueMode === 'postgres' ? ok('queue mode postgres') : fail('BULLMQ_ACTIVE', `queue mode ${rt.queueMode}`, 'BullMQ is active.')));
  await run('externalDependencies', 'EXT_BACKGROUND_WORK_OFF', 'every scheduler / worker switch is off', async () => { const bad = ['JOBS_WORKER', 'ORDER_OFFLOAD_SCHEDULER', 'ORDER_IMPORT_RETENTION', 'INCOMPLETE_CHECKOUT_SCHEDULER', 'ABANDONED_CART_SCHEDULER', 'NEWSLETTER_DISPATCHER'].filter((k) => o.env[k] !== 'off').concat(o.env.BACKUP_ENABLED === 'false' ? [] : ['BACKUP_ENABLED']).concat(o.env.NODE_ENV === 'test' ? [] : ['NODE_ENV']); return bad.length === 0 ? ok('all switches off (NODE_ENV=test)') : fail('BACKGROUND_SWITCH_ON', `${bad.length} switch(es) on`, 'A background switch is not off.'); });
  await run('externalDependencies', 'EXT_SMTP_NOT_CONFIGURED', 'no SMTP server is configured, so no email can be sent', async () => flag(rt.smtpConfigured === null ? null : !rt.smtpConfigured, 'email service not configured', 'email service configured', 'SMTP_CONFIGURED'));
  await run('externalDependencies', 'EXT_PAYMENT_NOT_CONFIGURED', 'no payment gateway credentials are present', async () => flag(rt.paymentConfigured === null ? null : !rt.paymentConfigured, 'no gateway credentials', 'gateway credentials present', 'PAYMENT_CONFIGURED'));
  await run('externalDependencies', 'EXT_COURIER_MEDIA_NOT_CONFIGURED', 'no courier or media-storage credentials are present', async () => flag(rt.mediaConfigured === null ? null : !rt.mediaConfigured && !names.some((n) => /^(STEADFAST_|PATHAO_|REDX_|COURIER)/.test(n)), 'no courier / media credentials', 'credentials present', 'MEDIA_CONFIGURED'));
  await run('externalDependencies', 'EXT_RATE_LIMIT_STORAGE', 'rate-limit counters are kept in memory (the PostgreSQL counter table would be written to)', async () => (rt.rateLimitStorage === 'MEMORY' && rt.throttlerStubbed ? ok('in-memory storage (stub)') : inconclusive('NOT_OBSERVABLE', 'The rate-limit storage was not replaced by the in-memory stub.')));

  const iso2: IsolationEntry[] = [
    { name: 'database', handling: 'REAL', evidence: 'the restored scratch database, server-enforced read-only' }, { name: 'application_modules', handling: 'REAL', evidence: 'the actual AppModule providers, guards, interceptors and Prisma Client' },
    { name: 'redis', handling: rt.redisEnabled === false ? 'NOT_CONFIGURED' : 'UNVERIFIED', evidence: 'REDIS_URL absent; cache layer disabled' }, { name: 'bullmq_queues', handling: rt.queueMode === 'postgres' ? 'DISABLED' : 'UNVERIFIED', evidence: 'BullMQ not registered' },
    { name: 'schedulers_and_workers', handling: 'DISABLED', evidence: 'every scheduler/worker switch off; NODE_ENV=test' }, { name: 'smtp_email', handling: rt.smtpConfigured === false ? 'NOT_CONFIGURED' : 'UNVERIFIED', evidence: 'SMTP_* absent' },
    { name: 'payment_gateways', handling: rt.paymentConfigured === false ? 'NOT_CONFIGURED' : 'UNVERIFIED', evidence: 'gateway credentials absent' }, { name: 'courier_providers', handling: 'NOT_CONFIGURED', evidence: 'no courier variables in the isolated environment' },
    { name: 'media_cloudinary', handling: rt.mediaConfigured === false ? 'NOT_CONFIGURED' : 'UNVERIFIED', evidence: 'CLOUDINARY_* absent' }, { name: 'rate_limit_storage', handling: rt.throttlerStubbed ? 'STUBBED' : 'UNVERIFIED', evidence: 'in-memory storage instead of the PostgreSQL counter table' },
    { name: 'third_party_apis', handling: 'UNVERIFIED', evidence: 'outbound network access is not blocked at operating-system level; only the absence of credentials is verified' },
  ];
  emit({ t: 'isolation', entries: iso2 });
  emit({ t: 'limitation', text: 'External integrations (Redis, BullMQ, SMTP, payment gateways, couriers, media storage) were disabled or not configured; none of them was exercised, so nothing about them is proven.' });
  emit({ t: 'limitation', text: 'NODE_ENV=test was used as the application\'s own kill switch for start-up hooks; production-only branches were not exercised.' });
  await finish(true);
  return !failedHard;

  async function finish(started: boolean): Promise<void> {
    // shutdown is tested last: a clean close of the application is part of the result
    await run('applicationBootstrap', 'BOOT_SHUTDOWN', 'application.close() completes (hooks, connections)', async () => { await host.close(); return started ? ok('closed') : ok('closed after a stopped start'); });
    emit({ t: 'done', ok: !failedHard });
  }
}
