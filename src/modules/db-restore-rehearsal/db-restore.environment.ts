/**
 * PHASE 09DBA — obtains a PROVEN disposable restore environment from the 09DA harness. Nothing here connects anywhere except through the
 * harness: the configuration comes from `loadRestoreEnvConfig` (RESTORE_TEST_* only — never DATABASE_URL), the tools from `requireRestoreTools`,
 * and the server is proven disposable (`RestoreHarness.open` / `assertServerIsDisposable`) before a scratch database can be created.
 * Throws RestoreEnvError (code + fixed text, no secrets) at the first failed rule, before any destructive statement exists.
 */
import { PsqlRunner, RestoreHarness, assertConfigStillSafe, assertServerIsDisposable, loadRestoreEnvConfig, requireRestoreTools } from '../../common/restore-env';
import { RestoreEnvError, isHarnessDatabaseName } from '../../common/restore-env';
import type { RestoreDatabase, RestoreEnvConfig, SpawnFn, SqlRunner } from '../../common/restore-env';

/** The only harness operations the restore engine uses. `RestoreHarness` satisfies it. */
export interface HarnessPort {
  readonly serverMajor: number;
  createDatabase(): Promise<RestoreDatabase>;
  dropDatabase(db: RestoreDatabase | string): Promise<'DROPPED' | 'ALREADY_GONE'>;
  libpqEnvFor(db: RestoreDatabase | string): Record<string, string>;
  prepareRoleSnapshot?(snapshot: unknown): Promise<void>;
}
/**
 * PHASE 09DBB — what validation may do with the proven environment, and nothing more: send one read-only statement to a harness-created scratch
 * database, and re-prove that the target is still a disposable database owned by this harness instance. It carries no password and no URL.
 * Optional: an environment without it (a test double, an older provider) makes validation NOT_AVAILABLE — never PASSED.
 */
export interface InspectionPort {
  query(database: string, sql: string): Promise<string[][]>;
  /**
   * PHASE 09DBC: like `query`, but the SERVER also enforces read-only (default_transaction_read_only=on) and a statement/lock timeout for this
   * statement. Absent (a test double) = guard-only; the validation then reports `GUARD_ONLY` instead of `GUARD_AND_SERVER`.
   */
  queryReadOnly?(database: string, sql: string, o: { statementTimeoutMs: number }): Promise<string[][]>;
  /**
   * PHASE 09DBD: sets / removes the DATABASE-LEVEL `default_transaction_read_only` of the scratch database (executed on the maintenance database, only for a
   * handle issued by this harness instance whose server-side ownership comment still matches). It makes every NEW connection of the application read-only
   * on the server. Absent (a test double / older provider) = the compatibility run is not started.
   */
  setScratchReadOnly?(db: RestoreDatabase, on: boolean): Promise<void>;
  /** the 09DA configuration object is still marked disposable, allowlisted and not a working/production-like target (throws RestoreEnvError) */
  assertConfigSafe(): void;
  /** the handle was issued by this harness instance AND the server-side ownership comment still matches (throws RestoreEnvError) */
  assertOwned(db: RestoreDatabase): Promise<void>;
}
export interface RestoreEnvironment { config: RestoreEnvConfig; harness: HarnessPort; pgRestoreMajor: number | null; psqlMajor: number | null; inspection?: InspectionPort }

export interface EnvironmentProviderOptions {
  /** the environment to read RESTORE_TEST_* from (default: process.env) */
  env?: () => NodeJS.ProcessEnv;
  /** spawn used for the tool probes (tests inject stubs) */
  spawnFn?: SpawnFn;
  /** how SQL reaches the disposable server (default: psql without a shell) */
  sqlRunner?: (config: RestoreEnvConfig) => SqlRunner;
  /** harness limits / determinism for tests */
  harnessOptions?: { rnd?: (n: number) => Buffer; maxDatabases?: number };
  /** tests with an injected SqlRunner may opt in to the 09DBD database-setting operation */
  allowDatabaseSettings?: boolean;
}

export class RestoreEnvironmentProvider {
  private harness: RestoreHarness | null = null;
  private key = '';
  private readonly o: EnvironmentProviderOptions;
  constructor(o: EnvironmentProviderOptions = {}) { this.o = o; }

  async open(): Promise<RestoreEnvironment> {
    const env = this.o.env ? this.o.env() : process.env;
    const config = loadRestoreEnvConfig(env); // marker, dedicated URL, allowlist, deny rules, "not the app's server"
    const tools = await requireRestoreTools(config, this.o.spawnFn, env);
    const sql = this.o.sqlRunner ? this.o.sqlRunner(config) : new PsqlRunner(config, this.o.spawnFn, env);
    const key = `${config.admin.host}|${config.admin.port}|${config.admin.user}|${config.admin.database}`;
    let h = this.harness;
    if (!h || this.key !== key) {
      h = await RestoreHarness.open({ config, runner: sql, ...(this.o.harnessOptions ?? {}) }); // proves the server disposable
      this.harness = h; this.key = key;
    } else {
      await assertServerIsDisposable(sql, config); // every run proves it again (read-only catalog queries)
    }
    const harness = h;
    const inspection: InspectionPort = {
      query: (database, statement) => sql.query(database, statement),
      ...(this.o.sqlRunner ? {} : {
        queryReadOnly: (database: string, statement: string, o: { statementTimeoutMs: number }) => {
          const ms = Math.min(Math.max(Math.floor(o.statementTimeoutMs), 100), 600_000);
          return new PsqlRunner(config, this.o.spawnFn, env, { pgOptions: `-c default_transaction_read_only=on -c statement_timeout=${ms} -c lock_timeout=2000 -c idle_in_transaction_session_timeout=${ms + 5000}` }).query(database, statement);
        },
      }),
      ...(this.o.sqlRunner && !this.o.allowDatabaseSettings ? {} : {
        setScratchReadOnly: async (db: RestoreDatabase, on: boolean) => {
          if (!isHarnessDatabaseName(db?.name)) throw new RestoreEnvError('DATABASE_NAME_INVALID', 'Not a harness database.');
          harness.libpqEnvFor(db); // throws unless THIS harness instance issued the handle
          const owned = await harness.listHarnessDatabases();
          if (!owned.some((x) => x.name === db.name && x.ownedByThisInstance)) throw new RestoreEnvError('CLEANUP_REFUSED', 'The scratch database is not owned by this restore environment instance.');
          // the name is a validated harness name (bikubuy_restore_<12 hex>): nothing else can be interpolated
          await sql.query(config.admin.database, on ? `ALTER DATABASE "${db.name}" SET default_transaction_read_only = on` : `ALTER DATABASE "${db.name}" RESET default_transaction_read_only`);
        },
      }),
      assertConfigSafe: () => assertConfigStillSafe(config),
      assertOwned: async (db) => {
        harness.libpqEnvFor(db); // throws unless THIS harness instance issued the handle
        const owned = await harness.listHarnessDatabases(); // read-only: the server-side ownership comment must still match this instance's token
        if (!owned.some((x) => x.name === db.name && x.ownedByThisInstance)) throw new RestoreEnvError('CLEANUP_REFUSED', 'The scratch database is not owned by this restore environment instance.');
      },
    };
    return { config, harness, pgRestoreMajor: tools.pg_restore.available ? tools.pg_restore.major : null, psqlMajor: tools.psql.available ? tools.psql.major : null, inspection };
  }
}
