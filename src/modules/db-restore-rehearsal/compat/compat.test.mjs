// PHASE 09DBD — application-compatibility validation + recovery-readiness tests. Pure Node: no Nest, no Prisma, no PostgreSQL.
// Run: npm run test:restore-compat
// Labels: [pure] pure functions · [fake host] the real in-process check orchestration over a fake CompatHost · [child] the real engine with a REAL child
//         process (`spawn`, shell:false, fd-3 channel) running a replay script over a fake inspection port · [source] source-text assertions ·
//         [real postgres] needs the explicit RESTORE_TEST_* environment AND a built application (skipped otherwise).
// NOT covered here (and said so in the report): booting the real AppModule against a real restored PostgreSQL database.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

import { tryLoadRestoreEnvConfig } from '../../../common/restore-env/index.ts';
import { CompatStore, CompatStoreError } from './compat.store.ts';
import { ValidationStore } from '../validation/db-validate.store.ts';
import { DataValidationStore } from '../validation/data/db-data.store.ts';
import { DbBackupStorage } from '../../db-backup/db-backup.storage.ts';
import { DbRestoreRunner } from '../db-restore.runner.ts';
import { RestoreEnvironmentProvider } from '../db-restore.environment.ts';
import { RestoreRunStore } from '../db-restore.store.ts';
import { dbVerifyConfigFromEnv } from '../../db-backup/db-backup.verify.ts';
import {
  compatIsolationPrerequisiteReason,
  createCompatNetworkBoundary,
} from './compat.network.ts';
import { RestoreCompatEngine, FINGERPRINT_SQL } from './compat.engine.ts';
import {
  buildCompatChildEnv,
  assertChildEnv,
  CHILD_ENV_ALLOW,
  BACKGROUND_OFF,
} from './compat.config.ts';
import {
  LineSplitter,
  PROTOCOL_PREFIX,
  parseChildLine,
  STATIC_TESTS,
} from './compat.protocol.ts';
import {
  ROUTES,
  RAW_QUERIES,
  CRITICAL_MODELS,
  assertAllowedRoute,
  runCompat,
} from './compat.checks.ts';
import {
  COMPAT_SECTION_NAMES,
  MAX_COMPAT_ATTEMPTS,
  assertConsistentCompat,
  makeSection,
  makeTest,
  notAvailableSection,
  overallOfCompat,
  rollUpTests,
  compatSummary,
  publicCompatView,
} from './compat.types.ts';
import {
  computeRecoveryReadiness,
  readinessSummary,
} from './compat.readiness.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..', '..', '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const strip = (s) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"\\])\/\/.*$/gm, '$1');
const made = [];
const tmp = (p = 'r09dbd-') => {
  const d = mkdtempSync(join(tmpdir(), p));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});
const RUN = 'RST-20261205-0A1B2C3D';
const BACKUP = 'DBB-20261205-ABCDEF';
const SCRATCH = 'bikubuy_restore_0a1b2c3d4e5f';
const PW = 'S3cretPw!x';
const PROD_URL =
  'postgresql://bikubuy_user:Sup3rS3cret@db.internal.example:5432/ecommerce';
const HANDLE = {
  name: SCRATCH,
  runId: '0a1b2c3d4e5f',
  createdAt: '2026-12-05T10:00:00.000Z',
};
const LIBPQ = {
  PGHOST: '127.0.0.1',
  PGPORT: '55432',
  PGUSER: 'restore_admin',
  PGPASSWORD: PW,
  PGDATABASE: SCRATCH,
  PATH: '/usr/bin',
};
const T0 = '2026-12-05T10:00:00.000Z';
const mk = (id, status, code = 'OK', extra = {}) =>
  makeTest({
    id,
    code,
    status,
    expected: 'e',
    actual: 'a',
    startedAt: T0,
    endedAt: T0,
    message: 'm',
    ...extra,
  });
const goodProc = () => ({
  spawned: true,
  exitCode: 0,
  signal: null,
  exitedNormally: true,
  timedOut: false,
  killed: false,
  aborted: false,
  durationMs: 5,
  protocolErrors: 0,
  stderrBytes: 0,
});
const goodDb = () => ({
  networkIsolation: 'ENFORCED',
  networkEvidence: 'fake boundary for unit test only',
  networkCleanup: 'CLEANED',
  workDirectoryCleanup: 'CLEANED',
  readOnlyEnforcement: 'SERVER_VERIFIED',
  unchanged: 'UNCHANGED',
  fingerprintTables: 3,
  changedTables: [],
  readOnlyReset: 'RESET',
});
const sum = { PASSED: 'p', FAILED: 'f', INCONCLUSIVE: 'i', NOT_AVAILABLE: 'n' };
const passedSections = () =>
  Object.fromEntries(
    COMPAT_SECTION_NAMES.map((n) => [
      n,
      makeSection([mk(`T_${n.toUpperCase()}`, 'PASSED')], sum),
    ]),
  );
const rec = (o = {}) => {
  const sections = o.sections ?? passedSections();
  const process = o.process ?? goodProc();
  const database = o.database ?? goodDb();
  const overall = overallOfCompat(sections, process, database);
  return {
    contractVersion: 1,
    phase: '09DBD',
    compatId: `${RUN}-A1`,
    attempt: 1,
    runId: RUN,
    backupId: BACKUP,
    structuralValidationId: `${RUN}-V1`,
    structuralOverall: 'INCONCLUSIVE',
    dataValidationId: `${RUN}-D1`,
    dataOverall: 'PASSED',
    trigger: 'AUTO',
    requestedBy: 'admin-1',
    startedAt: T0,
    finishedAt: T0,
    durationMs: 0,
    overall,
    fullyValidated: overall === 'PASSED',
    bootstrapMethod: 'NESTJS_APP_MODULE_CHILD_PROCESS',
    process,
    database,
    sections,
    isolation: [],
    limitations: [],
    productionCompatibilityClaimed: false,
    failureCode: null,
    failureMessage: null,
    note: 'n',
    ...o.over,
  };
};

// ================================================================================================ [pure] model
test('[pure] roll-up: a skipped / inconclusive / missing test is never a pass; INFO is ignored; empty is NOT_AVAILABLE', () => {
  assert.equal(
    rollUpTests([mk('A_B_C', 'PASSED'), mk('A_B_D', 'PASSED')]),
    'PASSED',
  );
  assert.equal(
    rollUpTests([
      mk('A_B_C', 'PASSED'),
      mk('A_B_D', 'SKIPPED', 'NO_ROW_FOR_LOOKUP'),
    ]),
    'INCONCLUSIVE',
  );
  assert.equal(
    rollUpTests([mk('A_B_C', 'PASSED'), mk('A_B_D', 'INCONCLUSIVE')]),
    'INCONCLUSIVE',
  );
  assert.equal(
    rollUpTests([
      mk('A_B_C', 'PASSED'),
      mk('A_B_D', 'FAILED'),
      mk('A_B_E', 'SKIPPED'),
    ]),
    'FAILED',
  );
  assert.equal(
    rollUpTests([mk('A_B_C', 'PASSED'), mk('A_B_D', 'INFO')]),
    'PASSED',
  );
  assert.equal(rollUpTests([mk('A_B_C', 'INFO')]), 'NOT_AVAILABLE');
  assert.equal(rollUpTests([]), 'NOT_AVAILABLE');
  assert.equal(rollUpTests([mk('A_B_C', 'NOT_AVAILABLE')]), 'NOT_AVAILABLE');
  const s = makeSection(
    [mk('A_B_C', 'PASSED'), mk('A_B_D', 'SKIPPED'), mk('A_B_E', 'FAILED')],
    sum,
  );
  assert.deepEqual(s.counts, {
    passed: 1,
    failed: 1,
    skipped: 1,
    inconclusive: 0,
    notAvailable: 0,
  });
  assert.ok(notAvailableSection('X', 'y', T0).status === 'NOT_AVAILABLE');
});
test('[pure] overall verdict: CHANGED database fails; a not-normal exit, an unverified read-only or an unproven unchanged database can never give PASSED', () => {
  const s = passedSections();
  assert.equal(overallOfCompat(s, goodProc(), goodDb()), 'PASSED');
  assert.equal(
    overallOfCompat(s, goodProc(), { ...goodDb(), unchanged: 'CHANGED' }),
    'FAILED',
  );
  assert.equal(
    overallOfCompat(s, goodProc(), { ...goodDb(), unchanged: 'INCONCLUSIVE' }),
    'INCONCLUSIVE',
  );
  assert.equal(
    overallOfCompat(s, { ...goodProc(), exitedNormally: false }, goodDb()),
    'INCONCLUSIVE',
  );
  assert.equal(
    overallOfCompat(s, goodProc(), {
      ...goodDb(),
      readOnlyEnforcement: 'NOT_ENFORCED',
    }),
    'INCONCLUSIVE',
  );
  assert.equal(
    overallOfCompat(
      { ...s, prismaClient: makeSection([mk('A_B_C', 'FAILED')], sum) },
      goodProc(),
      goodDb(),
    ),
    'FAILED',
  );
  assert.equal(
    overallOfCompat(
      Object.fromEntries(
        COMPAT_SECTION_NAMES.map((n) => [n, notAvailableSection('X', 'y', T0)]),
      ),
      { ...goodProc(), spawned: false, exitedNormally: false },
      goodDb(),
    ),
    'NOT_AVAILABLE',
  );
});
test('[pure] consistency guard: a record that overstates is rejected on write and read', () => {
  assertConsistentCompat(rec());
  const c = (f) => {
    const r = rec();
    f(r);
    return r;
  };
  assert.throws(() =>
    assertConsistentCompat(
      c((r) => {
        r.productionCompatibilityClaimed = true;
      }),
    ),
  );
  assert.throws(
    () =>
      assertConsistentCompat(
        c((r) => {
          r.sections.apiCompatibility = makeSection(
            [mk('A_B_C', 'PASSED'), mk('A_B_D', 'SKIPPED')],
            sum,
          );
          r.sections.apiCompatibility.status = 'PASSED';
        }),
      ),
    /disagrees|PASSED/,
  );
  assert.throws(() =>
    assertConsistentCompat(
      c((r) => {
        r.overall = 'PASSED';
        r.fullyValidated = true;
        r.database.unchanged = 'INCONCLUSIVE';
      }),
    ),
  );
  assert.throws(() =>
    assertConsistentCompat(
      c((r) => {
        r.process.exitedNormally = true;
        r.process.exitCode = 1;
      }),
    ),
  );
  assert.throws(() =>
    assertConsistentCompat(
      c((r) => {
        r.database.networkEvidence = '';
      }),
    ),
  );
  assert.throws(() =>
    assertConsistentCompat(
      c((r) => {
        r.fullyValidated = false;
      }),
    ),
  );
  assert.throws(() =>
    assertConsistentCompat(
      c((r) => {
        r.sections.prismaClient.counts.passed = 9;
      }),
    ),
  );
  assert.throws(() =>
    assertConsistentCompat(
      c((r) => {
        r.compatId = `${RUN}-A2`;
      }),
    ),
  );
  assert.throws(() =>
    assertConsistentCompat(
      c((r) => {
        r.attempt = MAX_COMPAT_ATTEMPTS + 1;
        r.compatId = `${RUN}-A9`;
      }),
    ),
  );
  const v = publicCompatView(rec());
  assert.equal(v.productionCompatibilityClaimed, false);
  assert.equal(compatSummary(null).status, 'NOT_RUN');
  assert.equal(compatSummary(rec(), 1).fullyValidated, true);
});

// ================================================================================================ [pure] isolated environment
test('[pure] child env: built from an allow-list; no ambient variable; DATABASE_URL names the scratch database of the handle only', () => {
  let n = 0;
  const rnd = (k) => Buffer.alloc(k, ++n);
  const c = buildCompatChildEnv({
    libpq: LIBPQ,
    scratchName: SCRATCH,
    basePath: '/usr/bin',
    workDir: '/tmp/w',
    apiPort: 41000,
    deadlineMs: 60000,
    rnd,
  });
  for (const k of Object.keys(c.env)) assert.ok(CHILD_ENV_ALLOW.includes(k), k);
  for (const [k, v] of Object.entries(BACKGROUND_OFF))
    assert.equal(c.env[k], v);
  const u = new URL(c.env.DATABASE_URL);
  assert.equal(u.pathname, `/${SCRATCH}`);
  assert.equal(u.hostname, '127.0.0.1');
  assert.equal(u.port, '55432');
  assert.ok(
    !('REDIS_URL' in c.env) &&
      !('SMTP_HOST' in c.env) &&
      !('PGPASSWORD' in c.env),
  );
  assert.notEqual(c.env.JWT_ACCESS_SECRET, c.env.JWT_REFRESH_SECRET);
  assert.ok(c.env.JWT_ACCESS_SECRET.length >= 32);
  assert.ok(c.secrets.includes(c.env.DATABASE_URL) && c.secrets.includes(PW));
  assertChildEnv(c.env);
});
test('[pure] child env: refuses a non-scratch / mismatching / incomplete target and every tampered environment', () => {
  const b = (o = {}) =>
    buildCompatChildEnv({
      libpq: LIBPQ,
      scratchName: SCRATCH,
      basePath: '/usr/bin',
      workDir: '/tmp/w',
      apiPort: 41000,
      deadlineMs: 60000,
      ...o,
    });
  assert.throws(
    () =>
      b({
        scratchName: 'ecommerce',
        libpq: { ...LIBPQ, PGDATABASE: 'ecommerce' },
      }),
    (e) => e.code === 'TARGET_NOT_SCRATCH',
  );
  assert.throws(
    () =>
      b({ libpq: { ...LIBPQ, PGDATABASE: 'bikubuy_restore_ffffffffffff' } }),
    (e) => e.code === 'TARGET_MISMATCH',
  );
  assert.throws(
    () => b({ libpq: { ...LIBPQ, PGPASSWORD: '' } }),
    (e) => e.code === 'TARGET_INCOMPLETE',
  );
  const env = b().env;
  const t = (patch, code) =>
    assert.throws(
      () => assertChildEnv({ ...env, ...patch }),
      (e) => e.code === code,
      JSON.stringify(Object.keys(patch)),
    );
  t({ DATABASE_URL: PROD_URL }, 'TARGET_MISMATCH');
  t(
    { DATABASE_URL: env.DATABASE_URL.replace(SCRATCH, 'ecommerce') },
    'TARGET_MISMATCH',
  );
  t(
    {
      DATABASE_URL: env.DATABASE_URL.replace(
        '127.0.0.1',
        'db.internal.example',
      ),
    },
    'TARGET_MISMATCH',
  );
  t({ REDIS_URL: 'redis://x' }, 'ENV_NOT_ALLOWED');
  t({ SMTP_HOST: 'smtp.x' }, 'ENV_NOT_ALLOWED');
  t({ DIRECT_URL: PROD_URL }, 'ENV_NOT_ALLOWED');
  t({ JOBS_WORKER: 'on' }, 'BACKGROUND_NOT_OFF');
  t({ NODE_ENV: 'production' }, 'BACKGROUND_NOT_OFF');
  t({ NEWSLETTER_DISPATCHER: 'on' }, 'BACKGROUND_NOT_OFF');
  t({ COMPAT_EXPECT_DB: 'ecommerce' }, 'TARGET_NOT_SCRATCH');
});

// ================================================================================================ [pure] protocol
test('[pure] protocol: strict parsing, bounded, redacted; garbage is rejected', () => {
  const L = (o) => PROTOCOL_PREFIX + JSON.stringify(o);
  const good = {
    id: 'API_ORDERS_LIST',
    code: 'OK',
    status: 'PASSED',
    expected: 'HTTP 200',
    actual: 'HTTP 200',
    startedAt: T0,
    endedAt: T0,
    message: 'OK',
  };
  assert.equal(
    parseChildLine(L({ t: 'test', section: 'apiCompatibility', test: good }))
      ?.t,
    'test',
  );
  const bad = (o) =>
    assert.equal(parseChildLine(L(o)), null, JSON.stringify(o).slice(0, 80));
  bad({ t: 'test', section: 'nope', test: good });
  bad({
    t: 'test',
    section: 'apiCompatibility',
    test: { ...good, id: 'bad id' },
  });
  bad({
    t: 'test',
    section: 'apiCompatibility',
    test: { ...good, status: 'OK' },
  });
  bad({
    t: 'test',
    section: 'apiCompatibility',
    test: { ...good, startedAt: 'x' },
  });
  bad({ t: 'plan', section: 'apiCompatibility', ids: ['lower'] });
  bad({
    t: 'isolation',
    entries: [{ name: 'x', handling: 'MAGIC', evidence: '' }],
  });
  bad({ t: 'other' });
  assert.equal(parseChildLine('hello'), null);
  assert.equal(parseChildLine(PROTOCOL_PREFIX + '{'), null);
  assert.equal(parseChildLine(PROTOCOL_PREFIX + 'x'.repeat(9000)), null);
  const m = parseChildLine(
    L({
      t: 'test',
      section: 'apiCompatibility',
      test: { ...good, message: `leak ${PROD_URL} and ${PW}` },
    }),
    [PW],
  );
  assert.ok(
    !m.test.message.includes(PW) && !m.test.message.includes('Sup3rS3cret'),
  );
  const sp = new LineSplitter();
  const got = [];
  sp.push('a\nb', (l) => got.push(l));
  sp.push('c\n', (l) => got.push(l));
  assert.deepEqual(got, ['a', 'bc']);
});
test('[network boundary] refuses unresolved DNS endpoints and reports unavailable host enforcement without pretending it is isolated', async () => {
  await assert.rejects(
    createCompatNetworkBoundary({
      host: 'postgres.internal',
      port: '5432',
      apiPort: 41000,
    }),
  );
  if (
    process.platform !== 'linux' ||
    typeof process.getuid !== 'function' ||
    process.getuid() !== 0
  )
    assert.ok(compatIsolationPrerequisiteReason());
  const boundarySource = read(
    'src/modules/db-restore-rehearsal/compat/compat.network.ts',
  );
  assert.match(boundarySource, /counter packets/);
  assert.match(boundarySource, /net\.connect\(9,'127\.0\.0\.1'\)/);
  assert.match(boundarySource, /afterProbeDrops <= beforeProbe/);
});

// ================================================================================================ [fake host] check orchestration
function fakeHost(o = {}) {
  const calls = { init: 0, listen: 0, http: [], raw: [], close: 0 };
  const models =
    o.models ??
    CRITICAL_MODELS.map((n) => ({
      name: n,
      dbName: n.toLowerCase(),
      delegate: n.charAt(0).toLowerCase() + n.slice(1),
      idFields: ['id'],
      relations: [
        { name: 'items', isList: true, type: 'X' },
        { name: 'payments', isList: true, type: 'X' },
      ],
    }));
  const h = {
    calls,
    async build() {
      if (o.buildThrows) throw new Error(`boom ${PROD_URL}`);
    },
    async raw(name) {
      calls.raw.push(name);
      if (o.rawOverride?.[name]) return o.rawOverride[name];
      if (name === 'READ_ONLY') return [o.readOnly ?? 'on'];
      if (name === 'ROUND_TRIP') return ['1'];
      if (name === 'TABLES')
        return models
          .map((m) => m.dbName)
          .filter((x) => !(o.missingTables ?? []).includes(x));
      if (name === 'ENUMS') return ['Role.SUPER_ADMIN', 'Role.CUSTOMER'];
      return ['plpgsql'];
    },
    async init() {
      calls.init++;
    },
    async listen() {
      calls.listen++;
    },
    models: () => models,
    enums: () => [
      { name: 'Role', dbName: 'Role', values: ['SUPER_ADMIN', 'CUSTOMER'] },
    ],
    async probeModel() {
      return { count: 2, firstId: { id: 'abcdefgh1' } };
    },
    async probeRelations() {},
    async firstUser(role) {
      if (o.noAdmin && role === 'SUPER_ADMIN') return null;
      if (o.noCustomer && role === 'CUSTOMER') return null;
      return { id: `user-${role.toLowerCase()}-1`, email: 'a@b.c', role };
    },
    async firstId(model) {
      return o.noRows ? null : `${model}-row-0001`;
    },
    mintToken: (u) => `tok-${u.role}`,
    async http(path, token) {
      calls.http.push({ path, token });
      if (o.http) return o.http(path, token);
      const exp = path.startsWith('/v1/orders?')
        ? !token || token === 'invalid.token.value'
          ? 401
          : token === 'tok-CUSTOMER'
            ? 403
            : 200
        : 200;
      return {
        status: exp,
        json: true,
        statusField: path.startsWith('/health/ready') ? 'ok' : null,
      };
    },
    runtime: () => ({
      redisEnabled: false,
      queueMode: 'postgres',
      smtpConfigured: false,
      paymentConfigured: false,
      mediaConfigured: false,
      rateLimitStorage: 'MEMORY',
      throttlerStubbed: true,
      ...(o.runtime ?? {}),
    }),
    envNames: () => [
      'PATH',
      'DATABASE_URL',
      'NODE_ENV',
      'JOBS_WORKER',
      ...(o.extraEnv ?? []),
    ],
    async close() {
      calls.close++;
      if (o.closeThrows) throw new Error('x');
    },
  };
  return h;
}
const ENVV = { ...Object.fromEntries(Object.entries(BACKGROUND_OFF)) };
async function exec(host, env = ENVV) {
  const msgs = [];
  const ok = await runCompat(host, { env, emit: (m) => msgs.push(m) });
  return { ok, msgs, tests: msgs.filter((m) => m.t === 'test') };
}
const by = (r, id) => r.tests.find((t) => t.test.id === id)?.test;

test('[fake host] a clean run: every planned test reports PASSED, hooks run only after read-only is proven, http calls are GET allow-list only', async () => {
  const h = fakeHost();
  const r = await exec(h);
  assert.ok(r.ok);
  assert.equal(r.msgs.at(-1).t, 'done');
  assert.equal(r.msgs.at(-1).ok, true);
  const bad = r.tests.filter((t) => t.test.status !== 'PASSED');
  assert.deepEqual(
    bad.map((t) => `${t.test.id}:${t.test.status}`),
    [],
  );
  const order = r.tests.map((t) => t.test.id);
  assert.ok(
    order.indexOf('BOOT_READ_ONLY_VERIFIED') <
      order.indexOf('BOOT_APPLICATION_INIT'),
  );
  assert.equal(h.calls.init, 1);
  assert.equal(h.calls.close, 1);
  for (const c of h.calls.http)
    assert.doesNotThrow(() => assertAllowedRoute('GET', c.path));
  assert.ok(h.calls.raw.every((n) => n in RAW_QUERIES));
  for (const id of STATIC_TESTS.prismaClient) assert.ok(by(r, id), id);
  assert.ok(
    by(r, 'QUERY_MODEL_ORDER_ITEM')?.status === 'PASSED' &&
      by(r, 'QUERY_MODEL_ORDER')?.status === 'PASSED',
  );
  assert.ok(
    r.msgs.some(
      (m) =>
        m.t === 'isolation' &&
        m.entries.some(
          (e) => e.name === 'rate_limit_storage' && e.handling === 'STUBBED',
        ),
    ),
  );
});
test('[fake host] read-only not enforced => the application is NOT initialised and no route is called', async () => {
  const h = fakeHost({ readOnly: 'off' });
  const r = await exec(h);
  assert.equal(by(r, 'BOOT_READ_ONLY_VERIFIED').status, 'FAILED');
  assert.equal(by(r, 'BOOT_READ_ONLY_VERIFIED').code, 'READ_ONLY_NOT_ENFORCED');
  assert.equal(h.calls.init, 0);
  assert.equal(h.calls.listen, 0);
  assert.equal(h.calls.http.length, 0);
  assert.equal(r.ok, false);
  assert.equal(h.calls.close, 1);
});
test('[fake host] a failed module build stops everything; the exception text is never recorded', async () => {
  const h = fakeHost({ buildThrows: true });
  const r = await exec(h);
  const t = by(r, 'BOOT_MODULE_BUILT');
  assert.equal(t.status, 'FAILED');
  assert.equal(t.code, 'EXCEPTION');
  assert.ok(
    !JSON.stringify(r.msgs).includes('Sup3rS3cret') &&
      !JSON.stringify(r.msgs).includes('boom'),
  );
  assert.equal(h.calls.init, 0);
  assert.equal(r.ok, false);
});
test('[fake host] models come from the schema: a missing model is SKIPPED (never passed); no rows / no admin / no customer => lookups and authenticated routes SKIPPED', async () => {
  let r = await exec(
    fakeHost({
      models: [
        {
          name: 'User',
          dbName: 'user',
          delegate: 'user',
          idFields: ['id'],
          relations: [],
        },
      ],
    }),
  );
  assert.equal(by(r, 'QUERY_MODEL_USER').status, 'PASSED');
  assert.equal(by(r, 'QUERY_MODEL_ORDER').status, 'SKIPPED');
  assert.equal(by(r, 'QUERY_MODEL_ORDER').code, 'MODEL_NOT_IN_SCHEMA');
  assert.equal(by(r, 'QUERY_RELATIONS').status, 'SKIPPED');
  r = await exec(fakeHost({ noRows: true }));
  for (const id of [
    'API_ORDER_DETAIL',
    'API_PRODUCT_DETAIL',
    'API_INVOICE_DETAIL',
  ])
    assert.deepEqual(
      [by(r, id).status, by(r, id).code],
      ['SKIPPED', 'NO_ROW_FOR_LOOKUP'],
    );
  r = await exec(fakeHost({ noAdmin: true }));
  for (const id of [
    'API_ORDERS_LIST',
    'API_CUSTOMERS_LIST',
    'API_ORDER_DETAIL',
  ])
    assert.deepEqual(
      [by(r, id).status, by(r, id).code],
      ['SKIPPED', 'NO_SUPER_ADMIN_USER'],
    );
  assert.equal(by(r, 'API_AUTH_REQUIRED').status, 'PASSED');
  assert.equal(by(r, 'API_HEALTH_LIVE').status, 'PASSED');
  r = await exec(fakeHost({ noCustomer: true }));
  assert.deepEqual(
    [
      by(r, 'API_RBAC_CUSTOMER_FORBIDDEN').status,
      by(r, 'API_CUSTOMER_DETAIL').status,
    ],
    ['SKIPPED', 'SKIPPED'],
  );
});
test('[fake host] route failures: 5xx and wrong status are FAILED; the RBAC / auth routes are really called with the right credentials', async () => {
  const h = fakeHost({
    http: async (path, token) =>
      path.startsWith('/v1/invoices')
        ? { status: 500, json: false, statusField: null }
        : path.startsWith('/v1/payments')
          ? { status: 403, json: true, statusField: null }
          : path.startsWith('/v1/orders') && token === 'tok-CUSTOMER'
            ? { status: 403, json: true, statusField: null }
            : path.startsWith('/v1/orders') && !token
              ? { status: 401, json: true, statusField: null }
              : path.startsWith('/v1/orders') && token === 'invalid.token.value'
                ? { status: 401, json: true, statusField: null }
                : {
                    status: 200,
                    json: true,
                    statusField: path.startsWith('/health/ready')
                      ? 'degraded'
                      : null,
                  },
  });
  const r = await exec(h);
  assert.deepEqual(
    [by(r, 'API_INVOICES_LIST').status, by(r, 'API_INVOICES_LIST').code],
    ['FAILED', 'HTTP_5XX'],
  );
  assert.equal(by(r, 'API_PAYMENTS_LIST').code, 'HTTP_STATUS_MISMATCH');
  for (const id of [
    'API_AUTH_REQUIRED',
    'API_AUTH_INVALID_TOKEN',
    'API_RBAC_CUSTOMER_FORBIDDEN',
    'API_ORDERS_LIST',
    'API_HEALTH_READY',
  ])
    assert.equal(by(r, id).status, 'PASSED', id);
  assert.ok(
    h.calls.http.some((c) => c.token === 'tok-CUSTOMER') &&
      h.calls.http.some((c) => c.token === 'invalid.token.value') &&
      h.calls.http.some((c) => c.token === null),
  );
  assert.equal(
    by(
      makeR(
        await exec(
          fakeHost({
            http: async () => ({
              status: 200,
              json: true,
              statusField: 'down',
            }),
          }),
        ),
      ),
      'API_HEALTH_READY',
    ).code,
    'STATUS_FIELD_UNEXPECTED',
  );
});
const makeR = (r) => r;
test('[fake host] tables / enum values missing from the restored database are FAILED with fixed codes', async () => {
  let r = await exec(fakeHost({ missingTables: ['order'] }));
  assert.deepEqual(
    [
      by(r, 'PRISMA_TABLES_VISIBLE').status,
      by(r, 'PRISMA_TABLES_VISIBLE').code,
    ],
    ['FAILED', 'TABLES_MISSING'],
  );
  r = await exec(fakeHost({ rawOverride: { ENUMS: ['Role.SUPER_ADMIN'] } }));
  assert.deepEqual(
    [
      by(r, 'PRISMA_ENUMS_COMPATIBLE').status,
      by(r, 'PRISMA_ENUMS_COMPATIBLE').code,
    ],
    ['FAILED', 'ENUM_VALUES_MISSING'],
  );
});
test('[fake host] external dependencies: isolation is verified, never assumed; an enabled / unobservable dependency is not a pass', async () => {
  let r = await exec(fakeHost({ runtime: { redisEnabled: true } }));
  assert.equal(by(r, 'EXT_REDIS_DISABLED').status, 'FAILED');
  r = await exec(fakeHost({ runtime: { smtpConfigured: true } }));
  assert.equal(by(r, 'EXT_SMTP_NOT_CONFIGURED').status, 'FAILED');
  r = await exec(fakeHost({ runtime: { queueMode: 'bullmq' } }));
  assert.equal(by(r, 'EXT_QUEUE_PROVIDER').status, 'FAILED');
  r = await exec(
    fakeHost({
      runtime: {
        paymentConfigured: null,
        rateLimitStorage: 'UNKNOWN',
        throttlerStubbed: false,
      },
    }),
  );
  assert.equal(by(r, 'EXT_PAYMENT_NOT_CONFIGURED').status, 'INCONCLUSIVE');
  assert.equal(by(r, 'EXT_RATE_LIMIT_STORAGE').status, 'INCONCLUSIVE');
  r = await exec(fakeHost({ extraEnv: ['REDIS_URL'] }));
  assert.equal(by(r, 'BOOT_ISOLATED_CONFIG').status, 'FAILED');
  r = await exec(fakeHost(), { ...ENVV, JOBS_WORKER: 'on' });
  assert.equal(by(r, 'EXT_BACKGROUND_WORK_OFF').status, 'FAILED');
});
test('[fake host] allow-list: GET only, fixed paths, validated ids; no write route can be called; raw SQL is a fixed read-only set', () => {
  assert.ok(ROUTES.every((r) => r.method === 'GET'));
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE'])
    assert.throws(() => assertAllowedRoute(m, '/health'), /ROUTE_NOT_ALLOWED/);
  for (const p of [
    '/v1/orders/x/cancel',
    '/v1/orders',
    '/v1/auth/login',
    '/v1/orders/../../admin',
    '/v1/orders/a b c d e f g h',
    '/v1/orders/abcdefgh/extra',
  ])
    assert.throws(() => assertAllowedRoute('GET', p), /ROUTE_NOT_ALLOWED/, p);
  assert.doesNotThrow(() => assertAllowedRoute('GET', '/v1/orders/abcdefgh1'));
  assert.doesNotThrow(() => assertAllowedRoute('GET', '/health/ready'));
  for (const sql of Object.values(RAW_QUERIES))
    assert.ok(
      /^SELECT /.test(sql) &&
        !/;|\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE|GRANT|SET)\b/i.test(
          sql,
        ),
      sql,
    );
  for (const n of [
    'User',
    'Product',
    'ProductVariation',
    'Order',
    'OrderItem',
    'Payment',
    'Invoice',
    'StockLedger',
    'Subscriber',
  ])
    assert.ok(CRITICAL_MODELS.includes(n), n);
});

// ================================================================================================ [child] real engine, real child process
const SCRIPT_DIR = tmp('r09dbd-scripts-');
async function messagesFor(host) {
  const { msgs } = await exec(host);
  return msgs;
}
function replayScript(
  name,
  msgs,
  { exit = 0, tail = '', hang = false, ignoreTerm = false, noise = true } = {},
) {
  const p = join(SCRIPT_DIR, name);
  const lines = msgs.map((m) => PROTOCOL_PREFIX + JSON.stringify(m));
  writeFileSync(
    p,
    `import { writeSync } from 'node:fs';\n${ignoreTerm ? "process.on('SIGTERM', () => {});\n" : ''}const lines = ${JSON.stringify(lines)};\n${noise ? "console.log('prisma:query SELECT secret-parameter-row');\nconsole.error('stderr noise');\nwriteSync(3, 'not a protocol line\\n');\n" : ''}for (const l of lines) writeSync(3, l + '\\n');\n${tail}\n${hang ? 'setInterval(() => {}, 1000);' : `process.exit(${exit});`}\n`,
  );
  return p;
}
function fakeInspection(world = {}) {
  const w = {
    tables: { 'public.users': [1, 0, 0], 'public.orders': [4, 1, 0] },
    truncated: false,
    failAfter: false,
    noSet: false,
    setThrows: false,
    mutateDuringRun: null,
    ...world,
  };
  const log = { queries: [], setCalls: [], owned: 0, cfg: 0 };
  const port = {
    async query(db, sql) {
      log.queries.push({ db, sql });
      if (db !== SCRATCH) throw new Error('wrong database');
      if (sql === FINGERPRINT_SQL) {
        if (
          w.failAfter &&
          log.queries.filter((q) => q.sql === FINGERPRINT_SQL).length > 1
        )
          throw new Error('unreachable');
        if (w.failBefore && !log.setCalls.length) throw new Error('x');
        return Object.entries(w.tables).map(([k, v]) => [
          `${k}:${v.join(':')}`,
        ]);
      }
      return [];
    },
    assertConfigSafe() {
      log.cfg++;
      if (w.cfgThrows) throw new Error('unsafe');
    },
    async assertOwned() {
      log.owned++;
      if (w.notOwned) throw new Error('not owned');
    },
  };
  if (!w.noSet)
    port.setScratchReadOnly = async (db, on) => {
      log.setCalls.push(on);
      if (db.name !== SCRATCH) throw new Error('bad');
      if (w.setThrows && on) throw new Error('cannot');
      if (w.resetThrows && !on) throw new Error('cannot reset');
      if (on && w.mutateDuringRun) w.tables = w.mutateDuringRun;
    };
  return { port, log, w };
}
async function rig(o = {}) {
  const root = tmp('r09dbd-root-');
  const wd = tmp('r09dbd-wd-');
  const stores = {
    store: new CompatStore(root),
    structuralStore: new ValidationStore(root),
    dataStore: new DataValidationStore(root),
  };
  const msgs = o.msgs ?? (await messagesFor(fakeHost()));
  const entry =
    o.entry === null
      ? null
      : replayScript(o.scriptName ?? 'child.mjs', msgs, o.script);
  const ins = fakeInspection(o.world);
  const spawnLog = [];
  const baseEnv = {
    PATH: process.env.PATH,
    DATABASE_URL: PROD_URL,
    REDIS_URL: 'redis://prod:6379',
    SMTP_HOST: 'smtp.prod',
    PGPASSWORD: 'prod-pw',
  };
  let boundaryCleaned = false;
  const engine = new RestoreCompatEngine({
    ...stores,
    childEntry: () => entry,
    baseEnv,
    now: () => new Date(),
    statsSettleMs: 0,
    timeoutMs: o.timeoutMs ?? 20000,
    timeoutFloorMs: o.timeoutFloorMs ?? 1000,
    killGraceMs: 200,
    makeWorkDir: async () => wd,
    removeWorkDir: async () =>
      o.workCleanupFails ? Promise.reject(new Error('cleanup')) : undefined,
    reserveApiPort: async () => 41000,
    createNetworkBoundary: async () => {
      if (o.networkFails) throw new Error('no isolation');
      return {
        uid: 12345,
        table: 'test',
        evidence: 'fake boundary for unit test only',
        command: 'fake-boundary',
        args: [],
        cleanup: async () => {
          if (o.networkCleanupFails) return false;
          boundaryCleaned = true;
          return true;
        },
      };
    },
    spawnFn: (f, a, opts) => {
      spawnLog.push({ f, a, opts });
      return spawn(process.execPath, [a.at(-1)], opts);
    },
  });
  const env = {
    config: {
      timeoutMs: 600000,
      secrets: [PW, 'prod-pw'],
      pgRestorePath: '/x',
      psqlPath: '/y',
    },
    harness: {
      libpqEnvFor: (h) => {
        if (h.name !== SCRATCH) throw new Error('not ours');
        return LIBPQ;
      },
    },
    pgRestoreMajor: 16,
    psqlMajor: 16,
    ...(o.noPort ? {} : { inspection: ins.port }),
  };
  const input = (x = {}) => ({
    runId: RUN,
    backupId: BACKUP,
    trigger: 'AUTO',
    requestedBy: 'admin-1',
    env,
    handle: HANDLE,
    ...x,
  });
  return {
    engine,
    ...stores,
    ins,
    spawnLog,
    input,
    wd,
    root,
    entry,
    msgs,
    get boundaryCleaned() {
      return boundaryCleaned;
    },
  };
}
const secs = (r) =>
  Object.fromEntries(Object.entries(r.sections).map(([k, v]) => [k, v.status]));

test('[child] a real child process: spawn shell:false, fresh allow-listed environment, empty working directory, fd-3 channel; PASSED only with a normal exit, proven read-only and an unchanged database', async () => {
  const r = await rig();
  const out = await r.engine.validate(r.input());
  assert.equal(
    out.overall,
    'PASSED',
    JSON.stringify([out.failureCode, secs(out)]),
  );
  assert.equal(out.fullyValidated, true);
  assert.equal(out.productionCompatibilityClaimed, false);
  assert.ok(
    out.process.exitedNormally &&
      out.process.spawned &&
      out.process.exitCode === 0 &&
      !out.process.timedOut &&
      !out.process.killed,
  );
  assert.equal(out.database.readOnlyEnforcement, 'SERVER_VERIFIED');
  assert.equal(out.database.unchanged, 'UNCHANGED');
  assert.equal(out.database.readOnlyReset, 'RESET');
  assert.deepEqual(r.ins.log.setCalls, [true, false]);
  assert.equal(out.bootstrapMethod, 'NESTJS_APP_MODULE_CHILD_PROCESS');
  assert.ok(
    out.process.protocolErrors >= 1,
    'the non-protocol line was counted, not stored',
  );
  assert.ok(out.process.stderrBytes > 0);
  const sp = r.spawnLog[0];
  assert.equal(sp.opts.shell, false);
  assert.equal(sp.opts.cwd, r.wd);
  assert.equal(sp.opts.stdio.length, 4);
  assert.equal(sp.opts.stdio[1], 'ignore');
  assert.equal(sp.f, 'fake-boundary');
  assert.deepEqual(sp.a, [process.execPath, r.entry]);
  assert.equal(sp.opts.env.DATABASE_URL.includes(SCRATCH), true);
  assert.ok(
    !('REDIS_URL' in sp.opts.env) &&
      !('SMTP_HOST' in sp.opts.env) &&
      !('PGPASSWORD' in sp.opts.env),
  );
  for (const k of Object.keys(sp.opts.env))
    assert.ok(CHILD_ENV_ALLOW.includes(k), k);
  assert.notEqual(sp.opts.env.DATABASE_URL, PROD_URL);
  assertChildEnv(sp.opts.env);
  assert.ok(
    out.isolation.length > 5 &&
      out.isolation.some((e) => e.handling === 'STUBBED') &&
      out.limitations.length >= 2,
  );
  const text = JSON.stringify(out);
  for (const s of [
    PW,
    'prod-pw',
    'Sup3rS3cret',
    'secret-parameter-row',
    r.wd,
    r.entry,
    sp.opts.env.JWT_ACCESS_SECRET,
    'redis://',
  ])
    assert.ok(!text.includes(s), `leak: ${s}`);
  assert.equal(out.structuralValidationId, null);
  assert.equal(out.dataValidationId, null);
});
test('[child] every statement sent to PostgreSQL by the parent is the fixed read-only fingerprint; the target is re-proven before each one', async () => {
  const r = await rig();
  await r.engine.validate(r.input());
  assert.ok(
    r.ins.log.queries.length >= 2 &&
      r.ins.log.queries.every(
        (q) => q.sql === FINGERPRINT_SQL && q.db === SCRATCH,
      ),
  );
  assert.ok(
    r.ins.log.owned >= r.ins.log.queries.length + 2,
    'ownership re-proven before each query and each setting change',
  );
});
test('[child] a database that changed while the application ran is FAILED, whatever the tests said', async () => {
  const r = await rig({
    world: {
      mutateDuringRun: {
        'public.users': [1, 0, 0],
        'public.orders': [4, 2, 0],
      },
    },
  });
  const out = await r.engine.validate(r.input());
  assert.equal(out.database.unchanged, 'CHANGED');
  assert.equal(out.overall, 'FAILED');
  assert.equal(out.fullyValidated, false);
  assert.equal(out.failureCode, 'DATABASE_CHANGED');
  assert.deepEqual(out.database.changedTables, ['public.orders']);
  const r2 = await rig({
    world: { mutateDuringRun: { 'public.users': [1, 0, 0] } },
  });
  assert.equal(
    (await r2.engine.validate(r2.input())).database.unchanged,
    'CHANGED',
  );
});
test('[child] an unreadable fingerprint, or a truncated one, leaves "unchanged" unproven => INCONCLUSIVE, never PASSED', async () => {
  let r = await rig({ world: { failBefore: true } });
  let out = await r.engine.validate(r.input());
  assert.equal(out.database.unchanged, 'INCONCLUSIVE');
  assert.equal(out.overall, 'INCONCLUSIVE');
  assert.ok(out.limitations.some((l) => /fingerprint/.test(l)));
  r = await rig({ world: { failAfter: true } });
  out = await r.engine.validate(r.input());
  assert.equal(out.overall, 'INCONCLUSIVE');
});
test('[child] read-only cannot be enforced on the server => the application is NOT started', async () => {
  for (const world of [{ noSet: true }, { setThrows: true }]) {
    const r = await rig({ world });
    const out = await r.engine.validate(r.input());
    assert.equal(r.spawnLog.length, 0);
    assert.equal(out.process.spawned, false);
    assert.equal(out.bootstrapMethod, 'NONE');
    assert.equal(out.overall, world.noSet ? 'INCONCLUSIVE' : 'NOT_AVAILABLE');
    assert.equal(
      out.failureCode,
      world.noSet ? 'INSPECTION_UNAVAILABLE' : 'READ_ONLY_NOT_ENFORCEABLE',
    );
    assert.equal(out.fullyValidated, false);
  }
});
test('[child] no proven OS network boundary means no database configuration and no child spawn', async () => {
  const r = await rig({ networkFails: true });
  const out = await r.engine.validate(r.input());
  assert.equal(out.failureCode, 'NETWORK_ISOLATION_UNAVAILABLE');
  assert.equal(out.database.networkIsolation, 'NOT_ENFORCED');
  assert.equal(out.overall, 'INCONCLUSIVE');
  assert.equal(r.spawnLog.length, 0);
  assert.deepEqual(r.ins.log.setCalls, []);
});
test('[child] reset, firewall cleanup, and work-directory cleanup failures are persisted and block a pass', async () => {
  let r = await rig({ world: { resetThrows: true } });
  let out = await r.engine.validate(r.input());
  assert.equal(out.database.readOnlyReset, 'FAILED');
  assert.equal(out.failureCode, 'READ_ONLY_RESET_FAILED');
  assert.equal(out.overall, 'FAILED');
  r = await rig({ networkCleanupFails: true });
  out = await r.engine.validate(r.input());
  assert.equal(out.database.networkCleanup, 'FAILED');
  assert.equal(out.failureCode, 'NETWORK_CLEANUP_FAILED');
  assert.equal(out.overall, 'FAILED');
  r = await rig({ workCleanupFails: true });
  out = await r.engine.validate(r.input());
  assert.equal(out.database.workDirectoryCleanup, 'FAILED');
  assert.equal(out.failureCode, 'WORK_DIRECTORY_CLEANUP_FAILED');
  assert.equal(out.overall, 'FAILED');
});
test('[child] a refused / non-owned / unsafe target: nothing is spawned and nothing is changed', async () => {
  for (const world of [{ notOwned: true }, { cfgThrows: true }]) {
    const r = await rig({ world });
    const out = await r.engine.validate(r.input());
    assert.equal(r.spawnLog.length, 0);
    assert.deepEqual(r.ins.log.setCalls, []);
    assert.equal(out.overall, 'INCONCLUSIVE');
    assert.equal(out.failureCode, 'TARGET_REFUSED');
  }
  const r = await rig();
  const out = await r.engine.validate(
    r.input({ handle: { ...HANDLE, name: 'ecommerce' } }),
  );
  assert.equal(r.spawnLog.length, 0);
  assert.equal(out.overall, 'INCONCLUSIVE');
  const r3 = await rig({ noPort: true });
  assert.equal(
    (await r3.engine.validate(r3.input())).failureCode,
    'INSPECTION_UNAVAILABLE',
  );
  const r4 = await rig({ entry: null });
  const o4 = await r4.engine.validate(r4.input());
  assert.equal(o4.failureCode, 'CHILD_ENTRY_UNAVAILABLE');
  assert.equal(r4.spawnLog.length, 0);
  assert.deepEqual(r4.ins.log.setCalls, [true, false].slice(0, 0));
});
test('[child] a child that exits non-zero / dies: planned tests that never reported are INCONCLUSIVE, never passed; exitedNormally false', async () => {
  const all = await messagesFor(fakeHost());
  const partial = all.slice(0, 8);
  const r = await rig({ msgs: partial, script: { exit: 7 } });
  const out = await r.engine.validate(r.input());
  assert.equal(out.process.exitCode, 7);
  assert.equal(out.process.exitedNormally, false);
  assert.notEqual(out.overall, 'PASSED');
  assert.equal(out.failureCode, 'CHILD_EXIT_NONZERO');
  const missing = out.sections.apiCompatibility.tests;
  assert.ok(
    missing.length > 0 && missing.every((t) => t.status === 'INCONCLUSIVE'),
  );
  assert.ok(Object.values(secs(out)).some((s) => s === 'INCONCLUSIVE'));
  assert.deepEqual(r.ins.log.setCalls, [true, false]);
  const refused = await rig({
    msgs: [
      { t: 'hello', v: 1 },
      { t: 'done', ok: false },
    ],
    script: { exit: 3 },
  });
  const o2 = await refused.engine.validate(refused.input());
  assert.equal(o2.failureCode, 'CHILD_REFUSED_ENVIRONMENT');
  assert.notEqual(o2.overall, 'PASSED');
});
test('[child] exit 0 without the final `done` message is not a normal exit', async () => {
  const all = await messagesFor(fakeHost());
  const r = await rig({ msgs: all.filter((m) => m.t !== 'done') });
  const out = await r.engine.validate(r.input());
  assert.equal(out.process.exitedNormally, false);
  assert.notEqual(out.overall, 'PASSED');
});
test('[child] timeout terminates the process; a child that ignores SIGTERM is killed; abort terminates too', async () => {
  const all = (await messagesFor(fakeHost())).filter((m) => m.t !== 'done');
  let r = await rig({
    msgs: all,
    script: { hang: true },
    timeoutMs: 1200,
    timeoutFloorMs: 500,
  });
  let out = await r.engine.validate(r.input());
  assert.equal(out.process.timedOut, true);
  assert.equal(out.process.exitedNormally, false);
  assert.equal(out.failureCode, 'CHILD_TIMEOUT');
  assert.notEqual(out.overall, 'PASSED');
  assert.deepEqual(r.ins.log.setCalls, [true, false]);
  r = await rig({
    msgs: all,
    script: { hang: true, ignoreTerm: true },
    timeoutMs: 1200,
    timeoutFloorMs: 500,
    scriptName: 'stubborn.mjs',
  });
  out = await r.engine.validate(r.input());
  assert.equal(out.process.timedOut, true);
  assert.equal(out.process.exitedNormally, false);
  const ac = new AbortController();
  r = await rig({ msgs: all, script: { hang: true }, scriptName: 'abort.mjs' });
  setTimeout(() => ac.abort(), 700);
  out = await r.engine.validate(r.input({ signal: ac.signal }));
  assert.equal(out.process.aborted, true);
  assert.notEqual(out.overall, 'PASSED');
});
test('[child] a hostile child: secrets in its messages are redacted, unknown ids / oversize / garbage never enter the record', async () => {
  const all = await messagesFor(fakeHost());
  const evil = all.map((m) =>
    m.t === 'test' && m.test.id === 'API_ORDERS_LIST'
      ? { ...m, test: { ...m.test, message: `leak ${PROD_URL} ${PW}` } }
      : m,
  );
  evil.push({
    t: 'test',
    section: 'apiCompatibility',
    test: {
      id: 'lowercase',
      code: 'OK',
      status: 'PASSED',
      expected: '',
      actual: '',
      startedAt: T0,
      endedAt: T0,
      message: '',
    },
  });
  const r = await rig({ msgs: evil, scriptName: 'evil.mjs' });
  const out = await r.engine.validate(r.input());
  const text = JSON.stringify(out);
  assert.ok(
    !text.includes('Sup3rS3cret') &&
      !text.includes(PW) &&
      !text.includes('lowercase'),
  );
  assert.ok(out.process.protocolErrors >= 2);
});
test('[child] the child that refuses its own environment (exit 3) never touches the database', async () => {
  const r = await rig({
    msgs: [
      { t: 'hello', v: 1 },
      { t: 'done', ok: false },
    ],
    script: { exit: 3 },
    scriptName: 'refuse.mjs',
  });
  const out = await r.engine.validate(r.input());
  assert.equal(out.sections.applicationBootstrap.status !== 'PASSED', true);
  assert.equal(out.fullyValidated, false);
});

// ================================================================================================ [child] persistence, repeated attempts, earlier results
test('[child] records are immutable, attempts are numbered, the limit holds, and 09DBB / 09DBC records are never touched', async () => {
  const r = await rig();
  const files = (d) => {
    try {
      return readdirSync(d);
    } catch {
      return [];
    }
  };
  const a = await r.engine.validate(r.input());
  const b = await r.engine.validate(r.input());
  assert.deepEqual(
    [a.attempt, b.attempt, a.compatId, b.compatId],
    [1, 2, `${RUN}-A1`, `${RUN}-A2`],
  );
  const dir = join(r.root, 'app-compat');
  assert.deepEqual(files(dir).sort(), [`${RUN}.a1.json`, `${RUN}.a2.json`]);
  const before = createHash('sha256')
    .update(readFileSync(join(dir, `${RUN}.a1.json`)))
    .digest('hex');
  await r.engine.validate(r.input());
  assert.equal(
    createHash('sha256')
      .update(readFileSync(join(dir, `${RUN}.a1.json`)))
      .digest('hex'),
    before,
  );
  assert.deepEqual((await r.store.latest(RUN)).attempts, 3);
  assert.equal((await r.store.list(RUN)).length, 3);
  await assert.rejects(r.store.write(a), (e) => e instanceof CompatStoreError); // exclusive create: an existing attempt cannot be overwritten
  assert.deepEqual(files(join(r.root, 'validations')), []);
  assert.deepEqual(files(join(r.root, 'data-validations')), []);
  await r.engine.validate(r.input());
  await r.engine.validate(r.input());
  await assert.rejects(
    r.engine.validate(r.input()),
    (e) => e instanceof CompatStoreError && e.kind === 'LIMIT',
  );
  const tampered = JSON.parse(
    readFileSync(join(dir, `${RUN}.a2.json`), 'utf8'),
  );
  tampered.overall = 'PASSED';
  tampered.productionCompatibilityClaimed = true;
  writeFileSync(join(dir, `${RUN}.a2.json`), JSON.stringify(tampered));
  await assert.rejects(
    r.store.read(RUN, 2),
    (e) => e instanceof CompatStoreError && e.kind === 'UNREADABLE',
  );
});
test('[child] the record references the 09DBB and 09DBC validations it followed', async () => {
  const r = await rig();
  const { makeCheck } = await import('../validation/db-validate.types.ts');
  const secsV = Object.fromEntries(
    ['schema', 'roles', 'ownership', 'acl', 'extensions'].map((n) => [
      n,
      {
        status: 'INCONCLUSIVE',
        summary: 'x',
        checks: [
          makeCheck({ code: 'X', status: 'INCONCLUSIVE', message: 'x' }),
        ],
      },
    ]),
  );
  const v = {
    contractVersion: 1,
    phase: '09DBB',
    validationId: `${RUN}-V1`,
    attempt: 1,
    runId: RUN,
    backupId: BACKUP,
    trigger: 'AUTO',
    requestedBy: 'admin-1',
    startedAt: T0,
    finishedAt: T0,
    durationMs: 0,
    databaseInspected: true,
    overall: 'INCONCLUSIVE',
    fullyValidated: false,
    recoveryReady: false,
    strategy: { ownershipSkipped: true, aclSkipped: true, optionsKnown: true },
    source: null,
    sections: secsV,
    failureCode: null,
    failureMessage: null,
    note: 'n',
  };
  await r.structuralStore.write(v);
  const out = await r.engine.validate(r.input());
  assert.deepEqual(
    [out.structuralValidationId, out.structuralOverall, out.dataValidationId],
    [`${RUN}-V1`, 'INCONCLUSIVE', null],
  );
});

// ================================================================================================ [pure] recovery readiness
const checks = (st) => [{ code: 'X', status: st, message: 'm' }];
const vSec = (names, st) =>
  Object.fromEntries(
    names.map((n) => [
      n,
      { status: st, summary: `${n} ${st}`, checks: checks(st) },
    ]),
  );
const runRec = (o = {}) => ({
  runId: RUN,
  backupId: BACKUP,
  status: 'COMPLETED',
  executionOutcome: 'COMPLETED',
  stage: 'COMPLETED',
  failureCode: null,
  restoreOptions: { args: ['--no-owner', '--no-acl'] },
  execution: { exitCode: 0, durationMs: 10 },
  verification: { checksumSha256: 'a'.repeat(64), archiveBytes: 5 },
  ...o,
});
const structural = (st = 'PASSED', over = {}) => {
  const sections = vSec(
    ['schema', 'roles', 'ownership', 'acl', 'extensions'],
    st,
  );
  sections.roles.checks = [
    { code: 'ROLE_ATTRIBUTES', status: st, message: 'x' },
    { code: 'ROLE_MEMBERSHIPS', status: st, message: 'x' },
  ];
  sections.ownership.checks = [
    { code: 'OWNERSHIP_MATCH', status: st, message: 'x' },
  ];
  sections.acl.checks = [
    { code: 'ACL_MATCH', status: st, message: 'x' },
    { code: 'ACL_DEFAULT_PRIVILEGES', status: st, message: 'x' },
  ];
  return {
    validationId: `${RUN}-V1`,
    overall: st,
    sections: { ...sections, ...over },
  };
};
const dataRec = (st = 'PASSED', over = {}) => ({
  dataValidationId: `${RUN}-D1`,
  overall: st,
  skipped: [],
  sections: {
    ...vSec(['rowCounts', 'dataIntegrity', 'prismaMigrations'], st),
    ...over,
  },
});
const NOW = T0;
test('[pure] readiness: ready only when EVERY essential item passed; the --no-owner/--no-acl restore can never be ready', () => {
  const good = computeRecoveryReadiness(
    {
      run: runRec({ restoreOptions: { args: [] } }),
      structural: structural(),
      data: dataRec(),
      compat: rec(),
    },
    NOW,
  );
  assert.equal(good.classification, 'RECOVERY_READY');
  assert.equal(good.recoveryReady, true);
  assert.equal(good.productionCompatibilityClaimed, false);
  assert.ok(
    good.essentialChecks.every((i) => i.essential && i.status === 'PASSED'),
  );
  assert.ok(
    good.limitations.some((l) =>
      /external integrations were disabled/i.test(l),
    ),
  );
  const noOwner = computeRecoveryReadiness(
    {
      run: runRec(),
      structural: structural('INCONCLUSIVE'),
      data: dataRec(),
      compat: rec(),
    },
    NOW,
  );
  assert.equal(noOwner.classification, 'RECOVERY_INCONCLUSIVE');
  assert.equal(noOwner.recoveryReady, false);
  assert.ok(
    noOwner.reasons.some((x) =>
      x.startsWith('STRUCTURAL.ownership: INCONCLUSIVE'),
    ),
  );
  assert.ok(noOwner.limitations.some((l) => /--no-owner --no-acl/.test(l)));
  const flat = noOwner.essentialChecks.find((i) => i.id === 'STRUCTURAL.acl');
  assert.equal(flat.status, 'INCONCLUSIVE');
  assert.equal(readinessSummary(noOwner).recoveryReady, false);
  const overOptimistic = computeRecoveryReadiness(
    {
      run: runRec(),
      structural: structural('PASSED'),
      data: dataRec(),
      compat: rec(),
    },
    NOW,
  );
  assert.equal(
    overOptimistic.classification,
    'RECOVERY_INCONCLUSIVE',
    'the actual --no-owner/--no-acl restore strategy cannot produce RECOVERY_READY even if a stored section claims PASSED',
  );
  for (const id of [
    'STRUCTURAL.roles',
    'STRUCTURAL.ownership',
    'STRUCTURAL.acl',
  ])
    assert.equal(
      overOptimistic.essentialChecks.find((i) => i.id === id).status,
      'INCONCLUSIVE',
    );
  const defaultAclUnknown = computeRecoveryReadiness(
    {
      run: runRec({ restoreOptions: { args: [] } }),
      structural: structural('PASSED', {
        acl: {
          status: 'PASSED',
          summary: 'overstated',
          checks: [
            { code: 'ACL_MATCH', status: 'PASSED', message: 'ok' },
            {
              code: 'ACL_DEFAULT_PRIVILEGES',
              status: 'INCONCLUSIVE',
              message: 'missing catalog evidence',
            },
          ],
        },
      }),
      data: dataRec(),
      compat: rec(),
    },
    NOW,
  );
  assert.equal(defaultAclUnknown.classification, 'RECOVERY_INCONCLUSIVE');
  assert.equal(defaultAclUnknown.recoveryReady, false);
  const defaultAclMissing = computeRecoveryReadiness(
    {
      run: runRec({ restoreOptions: { args: [] } }),
      structural: structural('PASSED', {
        acl: {
          status: 'PASSED',
          summary: 'overstated',
          checks: [{ code: 'ACL_MATCH', status: 'PASSED', message: 'ok' }],
        },
      }),
      data: dataRec(),
      compat: rec(),
    },
    NOW,
  );
  assert.equal(defaultAclMissing.classification, 'RECOVERY_INCONCLUSIVE');
  assert.equal(defaultAclMissing.recoveryReady, false);
});
test('[pure] readiness: FAILED anywhere is NOT_READY, and a successful boot never overrides data / migration / structural / restore problems', () => {
  const R = (x) =>
    computeRecoveryReadiness(
      {
        run: runRec({ restoreOptions: { args: [] } }),
        structural: structural(),
        data: dataRec(),
        compat: rec(),
        ...x,
      },
      NOW,
    );
  assert.equal(
    R({
      data: dataRec('PASSED', {
        dataIntegrity: {
          status: 'FAILED',
          summary: 'f',
          checks: checks('FAILED'),
        },
      }),
    }).classification,
    'RECOVERY_NOT_READY',
  );
  assert.equal(
    R({
      data: dataRec('PASSED', {
        prismaMigrations: {
          status: 'FAILED',
          summary: 'f',
          checks: checks('FAILED'),
        },
      }),
    }).classification,
    'RECOVERY_NOT_READY',
  );
  assert.equal(
    R({
      structural: structural('PASSED', {
        schema: { status: 'FAILED', summary: 'f', checks: checks('FAILED') },
      }),
    }).classification,
    'RECOVERY_NOT_READY',
  );
  assert.equal(
    R({
      run: runRec({
        executionOutcome: 'FAILED',
        status: 'FAILED',
        failureCode: 'RESTORE_FAILED',
        restoreOptions: { args: [] },
      }),
    }).classification,
    'RECOVERY_NOT_READY',
  );
  assert.equal(
    R({ compat: rec({ database: { ...goodDb(), unchanged: 'CHANGED' } }) })
      .classification,
    'RECOVERY_NOT_READY',
  );
  const failedWithBoot = R({
    data: dataRec('FAILED', {
      rowCounts: { status: 'FAILED', summary: 'f', checks: checks('FAILED') },
    }),
  });
  assert.equal(
    failedWithBoot.essentialChecks.find(
      (i) => i.id === 'APPLICATION.applicationBootstrap',
    ).status,
    'PASSED',
  );
  assert.equal(failedWithBoot.recoveryReady, false);
});
test('[pure] readiness: skipped / inconclusive / not-available / missing never count as success', () => {
  const R = (x) =>
    computeRecoveryReadiness(
      {
        run: runRec({ restoreOptions: { args: [] } }),
        structural: structural(),
        data: dataRec(),
        compat: rec(),
        ...x,
      },
      NOW,
    );
  const skippedApi = {
    ...passedSections(),
    apiCompatibility: makeSection(
      [mk('API_X_Y', 'PASSED'), mk('API_X_Z', 'SKIPPED', 'NO_ROW_FOR_LOOKUP')],
      sum,
    ),
  };
  assert.equal(
    R({ compat: rec({ sections: skippedApi }) }).classification,
    'RECOVERY_INCONCLUSIVE',
  );
  assert.equal(R({ compat: null }).classification, 'RECOVERY_INCONCLUSIVE');
  assert.ok(
    R({ compat: null }).essentialChecks.some((i) => i.status === 'MISSING'),
  );
  assert.equal(R({ data: null }).classification, 'RECOVERY_INCONCLUSIVE');
  assert.equal(R({ structural: null }).classification, 'RECOVERY_INCONCLUSIVE');
  assert.equal(
    R({ compat: rec({ process: { ...goodProc(), exitedNormally: false } }) })
      .classification,
    'RECOVERY_INCONCLUSIVE',
  );
  assert.equal(
    R({
      compat: rec({
        database: { ...goodDb(), readOnlyEnforcement: 'NOT_ENFORCED' },
      }),
    }).classification,
    'RECOVERY_INCONCLUSIVE',
  );
  assert.equal(
    R({
      run: runRec({
        executionOutcome: 'INTERRUPTED',
        status: 'INTERRUPTED',
        restoreOptions: { args: [] },
      }),
    }).classification,
    'RECOVERY_INCONCLUSIVE',
  );
  assert.equal(
    R({ structural: structural('NOT_AVAILABLE') }).classification,
    'RECOVERY_INCONCLUSIVE',
  );
  const na = Object.fromEntries(
    COMPAT_SECTION_NAMES.map((n) => [n, notAvailableSection('X', 'y', T0)]),
  );
  assert.notEqual(
    R({
      compat: rec({
        sections: na,
        process: { ...goodProc(), spawned: false, exitedNormally: false },
        over: { bootstrapMethod: 'NONE' },
      }),
    }).classification,
    'RECOVERY_READY',
  );
});

// ================================================================================================ [source] guarantees
const SRC = [
  'compat.types.ts',
  'compat.protocol.ts',
  'compat.config.ts',
  'compat.checks.ts',
  'compat.host.ts',
  'compat.child.ts',
  'compat.engine.ts',
  'compat.store.ts',
  'compat.readiness.ts',
  'compat.network.ts',
].map((f) => [f, strip(read(`src/modules/db-restore-rehearsal/compat/${f}`))]);
test('[source] no migration, seed, push, reset or write statement exists anywhere in the compatibility code; no ambient DATABASE_URL is read', () => {
  for (const [f, s] of SRC) {
    assert.ok(
      !/\b(migrate|db push|db seed|migrate reset|prisma db|\$executeRaw|executeRawUnsafe|createMany|updateMany|deleteMany|upsert)\b/.test(
        s,
      ),
      `${f}: forbidden operation`,
    );
    assert.ok(
      !/\.\s*(create|update|delete)\s*\(/.test(
        s
          .replace(/fs\.|Object\.|NestFactory\./g, '')
          .replace(/create(Hmac|Hash)\([^)]*\)\.update/g, 'hash'),
      ) || f === 'compat.store.ts',
      `${f}: write call`,
    );
    assert.ok(
      !/process\.env\.DATABASE_URL|process\.env\['DATABASE_URL'\]/.test(
        s.replace(/^.*COMPAT_.*$/gm, ''),
      ) || f === 'compat.child.ts',
      `${f}: reads DATABASE_URL`,
    );
    assert.ok(
      !/\b(INSERT\s+INTO|UPDATE\s+"|DELETE\s+FROM|TRUNCATE\s+TABLE|DROP\s+(TABLE|DATABASE))/i.test(
        s,
      ),
      `${f}: write SQL`,
    );
  }
  const child = SRC.find(([f]) => f === 'compat.child.ts')[1];
  assert.ok(
    !/process\.env\.DATABASE_URL\s*(\?\?|\|\|)/.test(child),
    'no fallback to DATABASE_URL',
  );
});
test('[source] the engine spawns with shell:false and a fresh environment, never captures stdout, never inherits; the host binds loopback only and sends GET only', () => {
  const e = SRC.find(([f]) => f === 'compat.engine.ts')[1];
  const h = SRC.find(([f]) => f === 'compat.host.ts')[1];
  assert.ok(
    /shell:\s*false/.test(e) &&
      !/shell:\s*true/.test(e) &&
      !/exec(Sync)?\(/.test(e) &&
      !/env:\s*process\.env/.test(e) &&
      !/\.\.\.process\.env/.test(e),
  );
  assert.ok(/stdio:\s*\['ignore',\s*'ignore',\s*'pipe',\s*'pipe'\]/.test(e));
  assert.ok(/buildCompatChildEnv\(/.test(e));
  assert.ok(
    /listen\(Number\(this\.env\.COMPAT_HTTP_PORT\),\s*'127\.0\.0\.1'\)/.test(
      h,
    ) &&
      /method:\s*'GET'/.test(h) &&
      !/method:\s*'(POST|PUT|PATCH|DELETE)'/.test(h),
  );
  assert.ok(/ThrottlerModule\.forRoot\(/.test(h), 'rate-limit storage stub');
  assert.ok(!/@nestjs\/testing/.test(h), 'no dev dependency');
  for (const [f, s] of SRC)
    if (f !== 'compat.host.ts' && f !== 'compat.child.ts')
      assert.ok(
        !/app\.module|@prisma\/client/.test(s),
        `${f} must not import the application / Prisma`,
      );
  const svc = strip(
    read('src/modules/db-restore-rehearsal/db-restore.service.ts'),
  );
  assert.ok(
    !/compat\.(host|child)['"]/.test(svc),
    'the service never imports the host / child',
  );
});
test('[source] routes, permission and audit: four new routes, Super Admin tier + system.db_restore_rehearsal only, no new grants; audit payloads are ids, statuses, codes, counts and durations', () => {
  const c = read('src/modules/db-restore-rehearsal/db-restore.controller.ts');
  const cc = strip(c);
  const seg = cc.slice(
    cc.indexOf("@Get(':runId/app-compat')"),
    cc.indexOf("@Post(':runId/cleanup')"),
  );
  assert.equal([...seg.matchAll(/@(Get|Post)\(/g)].length, 4);
  assert.equal(
    [...seg.matchAll(/@RequirePermissions\('system\.db_restore_rehearsal'\)/g)]
      .length,
    4,
  );
  assert.ok(
    /@Roles\(.*SUPER_ADMIN.*\)/.test(cc) &&
      !/@Roles\([^)]*ADMIN[^)]*STAFF/i.test(cc),
  );
  const svc = read('src/modules/db-restore-rehearsal/db-restore.service.ts');
  const audit = svc.slice(
    svc.indexOf('private async auditCompat'),
    svc.indexOf('private async auditDataValidation'),
  );
  assert.ok(audit.length > 300);
  for (const a of ['app_compat_${e.type}']) assert.ok(audit.includes(a));
  assert.ok(
    !/\.(tests|isolation|limitations|failureMessage|message)\b/.test(
      audit.replace(/failureCode/g, ''),
    ),
    'no free text in the audit payload',
  );
  const run = read('src/modules/db-restore-rehearsal/db-restore.runner.ts');
  for (const t of [
    "type: 'started'",
    "'completed'",
    "'failed'",
    "type: 'rejected'",
  ])
    assert.ok(run.includes(t), t);
  const auto = run.indexOf(
    "await this.runDataValidation(finalRec, env, handle, 'AUTO'",
  );
  const comp = run.indexOf(
    "await this.runCompat(finalRec, env, handle, 'AUTO'",
  );
  assert.ok(auto > 0 && comp > auto);
  assert.ok(
    run.indexOf("handle && env && (t.outcome !== 'COMPLETED'") > comp,
    'the scratch database is dropped only after the compatibility validation',
  );
  assert.ok(
    !/this\.store\.(write|update)\w*\([^)]*compat/i.test(run),
    'the run record is never written from a compatibility result',
  );
  const types = read('src/modules/db-restore-rehearsal/db-restore.types.ts');
  assert.ok(
    /recoveryReady: false as const/.test(types),
    '09DBA view keeps recoveryReady:false',
  );
});
test('[source] no permission seed, role grant or migration was added by 09DBD', () => {
  const seed = read('prisma/seed.ts');
  assert.ok(
    !/db_restore_rehearsal[^\n]*(ADMIN'|STAFF)/.test(
      seed.replace(/SUPER_ADMIN/g, ''),
    ),
  );
  const migs = readdirSync(join(ROOT, 'prisma', 'migrations'));
  assert.ok(!migs.some((m) => /09dbd|compat/i.test(m)));
});
test('[source] legacy restore rehearsal entry points refuse before destructive PostgreSQL or Docker commands', () => {
  for (const f of [
    'scripts/backup/restore-rehearsal.sh',
    'scripts/backup/docker-restore-rehearsal.sh',
  ]) {
    const s = read(f);
    assert.match(s, /QUARANTINED/);
    assert.match(s, /exit 78/);
    assert.ok(
      !/^(?!\s*#)\s*(?:pg_restore|docker exec|DROP DATABASE|CREATE DATABASE)/im.test(
        s,
      ),
      `${f} still contains executable restore/destructive commands`,
    );
  }
  const docs = read('docs/09DBD-application-compatibility.md');
  assert.match(
    docs,
    /Use\s+only\s+(?:the\s+)?supported 09DA harness\s+workflow/i,
  );
});

// ================================================================================================ [real postgres]
const realEnv = Object.fromEntries(
  [
    'RESTORE_TEST_MARKER',
    'RESTORE_TEST_ADMIN_URL',
    'RESTORE_TEST_ALLOWED_TARGETS',
    'RESTORE_TEST_TIMEOUT_MS',
    'RESTORE_TEST_PSQL_PATH',
    'RESTORE_TEST_PG_RESTORE_PATH',
  ].map((k) => [k, process.env[k]]),
);
const realCfg = tryLoadRestoreEnvConfig(realEnv);
const childBuilt = (() => {
  try {
    readFileSync(
      join(
        ROOT,
        'dist',
        'src',
        'modules',
        'db-restore-rehearsal',
        'compat',
        'compat.child.js',
      ),
    );
    return true;
  } catch {
    return false;
  }
})();
const realBackupId = process.env.RESTORE_TEST_COMPAT_BACKUP_ID ?? '';
const realBackupRoot = process.env.RESTORE_TEST_COMPAT_BACKUP_ROOT ?? '';
const realPrerequisite = !realCfg.ok
  ? `explicit RESTORE_TEST_* restore harness unavailable (${realCfg.code})`
  : !realBackupId || !realBackupRoot
    ? 'set RESTORE_TEST_COMPAT_BACKUP_ID and RESTORE_TEST_COMPAT_BACKUP_ROOT to a completed test-environment 09B backup'
    : !childBuilt
      ? 'compiled AppModule compatibility child missing; build the backend first'
      : compatIsolationPrerequisiteReason();
test(
  '[real postgres] real 09DA restore harness, compiled AppModule child, generated Prisma Client, guards/serializers, read-only and cleanup',
  { skip: realPrerequisite ?? false },
  async () => {
    const storage = new DbBackupStorage(realBackupRoot);
    const source = await storage.readJob(realBackupId);
    assert.equal(source.status, 'COMPLETED');
    assert.equal(source.complete, true);
    assert.equal(source.environment, 'test');
    assert.ok(
      source.database &&
        !/ecommerce|prod|production|live/i.test(source.database),
      'source backup must identify a non-working test database',
    );
    const root = tmp('r09dbd-real-');
    const store = new RestoreRunStore(join(root, '.restore-rehearsal'));
    const provider = new RestoreEnvironmentProvider({ env: () => realEnv });
    const compatStore = new CompatStore(store.root);
    const compat = new RestoreCompatEngine({
      store: compatStore,
      structuralStore: new ValidationStore(store.root),
      dataStore: new DataValidationStore(store.root),
      childEntry: () =>
        join(
          ROOT,
          'dist',
          'src',
          'modules',
          'db-restore-rehearsal',
          'compat',
          'compat.child.js',
        ),
    });
    const runner = new DbRestoreRunner({
      store,
      storage,
      openEnvironment: () => provider.open(),
      verifyCfg: dbVerifyConfigFromEnv(realEnv),
      compatValidator: compat,
    });
    let runId = null;
    try {
      const started = await runner.start(
        realBackupId,
        'restore-compat-integration',
        { retainDatabase: true },
      );
      runId = started.runId;
      await runner.idle();
      const completed = await store.readRun(runId);
      assert.equal(completed.status, 'COMPLETED');
      const result = await compatStore.latest(runId);
      assert.ok(
        result.record,
        'the harness must persist the AppModule compatibility result',
      );
      assert.equal(result.record.database.networkIsolation, 'ENFORCED');
      assert.equal(
        result.record.database.readOnlyEnforcement,
        'SERVER_VERIFIED',
      );
      assert.equal(result.record.database.readOnlyReset, 'RESET');
      assert.equal(result.record.database.unchanged, 'UNCHANGED');
      assert.match(
        result.record.database.networkEvidence,
        /all other egress is dropped/i,
      );
      assert.equal(result.record.database.networkCleanup, 'CLEANED');
      assert.equal(result.record.database.workDirectoryCleanup, 'CLEANED');
      const api = result.record.sections.apiCompatibility.tests;
      assert.ok(
        api.some((t) => /^API_/.test(t.id)),
        'real HTTP routes and guard outcomes must have been exercised',
      );
      const byId = new Map(api.map((t) => [t.id, t]));
      for (const id of [
        'API_AUTH_REQUIRED',
        'API_AUTH_INVALID_TOKEN',
        'API_RBAC_CUSTOMER_FORBIDDEN',
        'API_ORDERS_LIST',
      ]) {
        const check = byId.get(id);
        assert.ok(check, `real API check ${id} must be present`);
        assert.equal(
          check.status,
          'PASSED',
          `${id} must exercise the actual guards and serializer: ${check.code}`,
        );
      }
    } finally {
      if (runId) {
        const cleaned = await runner.cleanup(runId);
        assert.equal(cleaned.status, 'CLEANED');
      }
    }
  },
);
