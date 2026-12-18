import { createHash } from 'crypto';
import { createReadStream, promises as fs } from 'fs';
import * as path from 'path';
import {
  backupFileName,
  expectedTables,
  explainPgError,
  missingRequiredTables,
  parseClientMajor,
  parseConnection,
  pgpassLine,
  redact,
  rehearsalTargetProblem,
  serverMajorFromNum,
  versionProblem,
  type PgConnection,
} from './backup.util';
import { exec as realExec } from './exec.util';
import type { BackupRemotePort } from './r2-backup.storage';

// The backup state machine, free of NestJS so it can be unit-tested with a fake command runner and store.
//
//   claim  ->  dump to <name>.dump.partial  ->  verify (size, pg_restore --list, key tables)
//          ->  restore rehearsal (when configured)  ->  sha256  ->  rename to <name>.dump  ->  mark SUCCESS
//
// Invariants:
//  * A file only ever gets its final name AFTER every verification step passed.
//  * SUCCESS is written only after the rename; if writing SUCCESS fails the renamed file is removed again, so a
//    file on disk and a SUCCESS row always agree.
//  * Anything after SUCCESS (retention) can never turn the backup into FAILED.
//  * Every failure removes the partial file, records the (redacted) reason and notifies the admins.
//  * Passwords never appear in command-line arguments, logs or stored errors.

export type BackupKindName = 'DAILY' | 'WEEKLY' | 'MANUAL';

export interface RunnerConfig {
  mode: 'local' | 'docker-exec';
  dir: string;
  timeoutMs: number;
  sourceUrl: string;
  dockerContainer: string;
  dockerPgPort: string; // PostgreSQL port INSIDE the container (not the host-mapped one)
  rehearsal: 'auto' | 'off';
  rehearsalUrl?: string; // local mode: a disposable database
  remoteEnabled?: boolean;
  production?: boolean;
  rehearsalApprovedHost?: string;
  rehearsalApprovedDatabase?: string;
  requiredTables?: string[];
}

export interface BackupStore {
  claim(kind: BackupKindName): Promise<{ id: string }>;
  markSuccess(
    id: string,
    d: { fileName: string; sizeBytes: number; sha256: string },
  ): Promise<void>;
  markFailed(id: string, error: string): Promise<void>;
  afterSuccess(): Promise<void>;
  notifyFailure(
    id: string,
    kind: BackupKindName,
    message: string,
  ): Promise<void>;
}

export interface RunnerDeps {
  exec?: typeof realExec;
  store: BackupStore;
  log: { log(m: string): void; warn(m: string): void; error(m: string): void };
  remoteStore?: BackupRemotePort;
}

const MIN_VALID_BYTES = 1024;

export type BackupStage =
  | 'prepare'
  | 'dump'
  | 'verify'
  | 'rehearse'
  | 'remote-upload'
  | 'finalize'
  | 'record';

export class BackupRunner {
  private readonly exec: typeof realExec;
  constructor(
    private readonly cfg: RunnerConfig,
    private readonly deps: RunnerDeps,
  ) {
    this.exec = deps.exec ?? realExec;
  }

  /**
   * docker-exec runs psql/pg_dump INSIDE the container, so the port must be PostgreSQL's port inside it (5432 for
   * the stock image), not the host-mapped one (e.g. compose "5433:5432"). When a connection error is seen with any
   * other port, say so - this is the most common Local misconfiguration. Never changes a message otherwise.
   */
  private withPortHint(msg: string): string {
    if (
      this.cfg.mode !== 'docker-exec' ||
      this.cfg.dockerPgPort === '5432' ||
      !/connection refused|could not connect|could not reach the database|timed out/i.test(
        msg,
      )
    )
      return msg;
    return `${msg} (hint: BACKUP_DOCKER_PG_PORT=${this.cfg.dockerPgPort} is used INSIDE container "${this.cfg.dockerContainer}"; the stock postgres image listens on 5432 there. 5433 is only the host-mapped port.)`;
  }

  // ---------------------------------------------------------------- docker helpers (no password in args)

  /**
   * Runs `fn` with PGPASSFILE pointing at a 0600 file INSIDE the container (created through stdin, so the password
   * never appears in a command line or process list), and always removes it afterwards - success, failure or timeout.
   */
  private async withContainerAuth<T>(
    conn: PgConnection,
    fn: (envArgs: string[]) => Promise<T>,
  ): Promise<T> {
    if (!conn.password) return fn([]); // passwordless (trust) local setup
    if (/[\r\n\0]/.test(conn.password))
      throw new Error(
        'The database password contains a line break, which cannot be used',
      );
    const c = this.cfg.dockerContainer;
    const ctx = {
      env: process.env,
      timeoutMs: 30_000,
      secrets: [conn.password],
    };
    const created = await this.exec(
      'docker',
      [
        'exec',
        '-i',
        c,
        'sh',
        '-c',
        'umask 077; f=$(mktemp /tmp/bikubuy-pgpass.XXXXXX) && cat > "$f" && printf %s "$f"',
      ],
      {
        ...ctx,
        capture: true,
        stdinText: pgpassLine(
          '127.0.0.1',
          this.cfg.dockerPgPort,
          '*',
          conn.user,
          conn.password,
        ),
      },
    );
    const file = created.stdout.trim();
    if (!/^\/tmp\/bikubuy-pgpass\.[A-Za-z0-9]+$/.test(file))
      throw new Error(
        'Could not create the temporary credentials file in the container',
      );
    try {
      return await fn(['-e', `PGPASSFILE=${file}`]);
    } finally {
      await this.exec('docker', ['exec', c, 'rm', '-f', file], ctx).catch((e) =>
        this.deps.log.warn(
          `Could not remove the temporary credentials file in the container: ${(e as Error).message}`,
        ),
      );
    }
  }

  private dk(
    envArgs: string[],
    args: string[],
    extra: Partial<Parameters<typeof realExec>[2]> = {},
    secrets: string[] = [],
  ) {
    return this.exec(
      'docker',
      ['exec', ...envArgs, this.cfg.dockerContainer, ...args],
      {
        env: process.env,
        timeoutMs: this.cfg.timeoutMs,
        secrets,
        ...extra,
      },
    );
  }

  private get pgArgs() {
    return (conn: PgConnection) => [
      '-h',
      '127.0.0.1',
      '-p',
      this.cfg.dockerPgPort,
      '-U',
      conn.user,
      '-w',
    ];
  }

  // ---------------------------------------------------------------- version / health

  /** Server major version of the EXACT endpoint that will be dumped (direct host, same TLS settings). */
  private async serverMajor(
    conn: PgConnection,
    envArgs: string[],
  ): Promise<number | null> {
    const sql = ['-X', '-A', '-t', '-c', 'show server_version_num'];
    try {
      const out =
        this.cfg.mode === 'docker-exec'
          ? await this.dk(
              envArgs,
              ['psql', ...this.pgArgs(conn), '-d', conn.database, ...sql],
              { capture: true, timeoutMs: 60_000 },
              [conn.password],
            )
          : await this.exec('psql', sql, {
              env: { ...process.env, ...conn.env },
              capture: true,
              timeoutMs: 60_000,
              secrets: [conn.password],
            });
      const n = out.stdout.trim();
      return /^\d{5,6}$/.test(n) ? serverMajorFromNum(n) : null;
    } catch (e) {
      const m = (e as Error).message;
      // psql missing: pg_dump itself still refuses a newer server, and that error is translated; report unknown.
      if (/psql could not start/i.test(m)) return null;
      throw new Error(explainPgError(redact(m, [conn.password])));
    }
  }

  async probe() {
    const problems: string[] = [];
    const info: Record<string, unknown> = { mode: this.cfg.mode };
    let conn: PgConnection;
    try {
      conn = parseConnection(this.cfg.sourceUrl);
    } catch {
      return {
        problems: ['The backup database URL is not a valid postgres:// URL'],
        info,
      };
    }
    info.provider = conn.isNeon ? 'neon' : 'postgres';
    info.databaseHost = conn.isNeon ? 'neon-direct-endpoint' : 'configured';
    if (conn.pooled)
      problems.push(
        'The database URL uses the Neon pooled host; backups use the direct host automatically (set BACKUP_DATABASE_URL to the direct URL to silence this)',
      );
    try {
      if (this.cfg.mode === 'docker-exec') {
        await this.exec(
          'docker',
          ['exec', this.cfg.dockerContainer, 'pg_dump', '--version'],
          { env: process.env, timeoutMs: 20_000, capture: true },
        );
        info.dockerContainer = this.cfg.dockerContainer;
        const major = await this.withContainerAuth(conn, (envArgs) =>
          this.serverMajor(conn, envArgs),
        );
        info.serverMajor = major; // the container's own pg_dump always matches its server
      } else {
        const v = await this.exec('pg_dump', ['--version'], {
          env: process.env,
          timeoutMs: 20_000,
          capture: true,
        });
        const client = parseClientMajor(v.stdout);
        info.pgDumpMajor = client;
        const server = await this.serverMajor(conn, []);
        info.serverMajor = server;
        if (server === null)
          problems.push(
            'psql was not found, so the server version could not be checked in advance (pg_dump will still refuse a newer server)',
          );
        else {
          const p = versionProblem(client, server);
          if (p) problems.push(p);
        }
      }
    } catch (e) {
      problems.push(
        this.withPortHint(
          explainPgError(redact((e as Error).message, [conn.password])),
        ),
      );
    }
    return { problems, info };
  }

  // ---------------------------------------------------------------- the run

  async run(kind: BackupKindName) {
    const rec = await this.deps.store.claim(kind); // throws when another backup holds the lease
    let partial: string | null = null;
    let finalFile: string | null = null;
    let renamed = false;
    let successRecorded = false;
    let conn: PgConnection | null = null;
    let remoteRestoreFile: string | null = null;
    // Which step was running when a failure happened (no secrets): lets an operator tell a port/auth problem
    // (dump) from a disk problem (prepare/finalize) from a restore problem (rehearse) at a glance.
    let stage: BackupStage = 'prepare';
    try {
      conn = parseConnection(this.cfg.sourceUrl);
      await fs.mkdir(this.cfg.dir, { recursive: true, mode: 0o700 });
      const fileName = backupFileName(kind);
      finalFile = path.join(this.cfg.dir, fileName);
      partial = `${finalFile}.partial`;

      stage = 'dump';
      const toc =
        this.cfg.mode === 'docker-exec'
          ? await this.withContainerAuth(conn, (envArgs) =>
              this.dumpDocker(conn!, envArgs, partial!),
            )
          : await this.dumpLocal(conn, partial);

      stage = 'verify';
      const missing = missingRequiredTables(toc, this.cfg.requiredTables);
      if (missing.length)
        throw new Error(
          `The archive has no data entries for: ${missing.join(', ')} - not a usable backup`,
        );
      let rehearsalFile = partial;
      if (this.cfg.remoteEnabled) {
        stage = 'remote-upload';
        if (!this.deps.remoteStore) throw new Error('Remote backups are enabled but Cloudflare R2 storage is not configured.');
        const uploaded = await this.deps.remoteStore.uploadBackup({ file: partial, fileName, kind, database: conn.database });
        // Rehearsal consumes the just-uploaded object, after the service has downloaded, checksummed and decrypted it.
        const downloaded = await this.deps.remoteStore.downloadVerified(fileName, path.join(this.cfg.dir, '.remote-restore-work'));
        remoteRestoreFile = downloaded.file;
        if (downloaded.manifest.originalSha256 !== uploaded.localPlainSha256 || downloaded.manifest.originalBytes !== uploaded.localPlainBytes) throw new Error('The verified remote object does not match the local backup.');
        rehearsalFile = downloaded.file;
      }

      stage = 'rehearse';
      const restoreRehearsal = await this.rehearse(rehearsalFile, toc, conn);

      stage = 'finalize';
      const { size } = await fs.stat(partial);
      await fs.chmod(partial, 0o600);
      const sha256 = await sha256File(partial);
      await fs.rename(partial, finalFile); // only a fully verified archive gets its final name
      renamed = true;
      partial = null;

      stage = 'record';
      await this.deps.store.markSuccess(rec.id, {
        fileName,
        sizeBytes: size,
        sha256,
      });
      successRecorded = true;
      // Retention is housekeeping: its failure must never change the outcome of a good backup.
      await this.deps.store
        .afterSuccess()
        .catch((e) =>
          this.deps.log.warn(
            `Backup retention failed (the backup itself is fine): ${(e as Error).message}`,
          ),
        );
      // `restoreRehearsal` is 'passed' ONLY when the archive was really restored into a disposable database and queried;
      // 'skipped' means it was off or not configured (the archive was then only validated as readable, not restored).
      return { id: rec.id, fileName, sizeBytes: size, sha256, restoreRehearsal };
    } catch (err) {
      const base = redact(
        err instanceof Error ? err.message : String(err),
        conn ? [conn.password] : [],
      );
      const rawMsg = `[stage: ${stage}] ${this.withPortHint(base)}`;
      this.deps.log.error(
        `Backup (${kind}) failed at stage "${stage}" (mode=${this.cfg.mode}, dir=${this.cfg.dir}): ${rawMsg.slice(0, 600)}`,
      );
      // The stored / returned message must not reveal the server's backup directory (the log above keeps it).
      const msg = this.cfg.dir
        ? rawMsg.split(this.cfg.dir).join('[backup dir]').slice(0, 600)
        : rawMsg.slice(0, 600);
      if (partial) await fs.unlink(partial).catch(() => undefined);
      if (renamed && !successRecorded && finalFile)
        await fs.unlink(finalFile).catch(() => undefined); // file and record must agree
      await this.deps.store
        .markFailed(rec.id, msg)
        .catch((e) =>
          this.deps.log.error(
            `Could not record the failure: ${(e as Error).message}`,
          ),
        );
      await this.deps.store
        .notifyFailure(rec.id, kind, msg)
        .catch(() => undefined);
      throw new Error(msg);
    } finally {
      if (remoteRestoreFile) await fs.unlink(remoteRestoreFile).catch(() => undefined);
    }
  }

  private async assertDumpFile(file: string) {
    const { size } = await fs.stat(file);
    if (size < MIN_VALID_BYTES)
      throw new Error(`The backup file is suspiciously small (${size} bytes)`);
  }

  private async dumpLocal(
    conn: PgConnection,
    partial: string,
  ): Promise<string> {
    const secrets = [conn.password];
    const env = { ...process.env, ...conn.env };
    // Preflight on the SAME direct endpoint the dump will use.
    const server = await this.serverMajor(conn, []);
    const clientOut = await this.exec('pg_dump', ['--version'], {
      env: process.env,
      timeoutMs: 20_000,
      capture: true,
    }).catch((e) => {
      throw new Error(explainPgError(redact((e as Error).message, secrets)));
    });
    if (server !== null) {
      const p = versionProblem(parseClientMajor(clientOut.stdout), server);
      if (p) throw new Error(p); // never silently fall back to an incompatible client
    }
    await this.exec(
      'pg_dump',
      ['--format=custom', '--no-owner', '--no-acl', '--file', partial],
      { env, timeoutMs: this.cfg.timeoutMs, secrets },
    ).catch((e) => {
      throw new Error(explainPgError(redact((e as Error).message, secrets)));
    });
    await this.assertDumpFile(partial);
    return (
      await this.exec('pg_restore', ['--list', partial], {
        env,
        capture: true,
        timeoutMs: this.cfg.timeoutMs,
        secrets,
      })
    ).stdout;
  }

  private async dumpDocker(
    conn: PgConnection,
    envArgs: string[],
    partial: string,
  ): Promise<string> {
    const secrets = [conn.password];
    try {
      await this.dk(
        envArgs,
        [
          'pg_dump',
          '--format=custom',
          '--no-owner',
          '--no-acl',
          ...this.pgArgs(conn),
          '-d',
          conn.database,
        ],
        { stdoutFile: partial },
        secrets,
      );
    } catch (e) {
      const m = (e as Error).message;
      // `docker exec` does not forward a kill to the process inside the container: stop an orphaned pg_dump.
      if (/timed out/i.test(m))
        await this.dk([], ['sh', '-c', 'pkill -x pg_dump || true'], {
          timeoutMs: 15_000,
        }).catch(() => undefined);
      throw new Error(explainPgError(redact(m, secrets)));
    }
    await this.assertDumpFile(partial);
    return (
      await this.dk(
        [],
        ['pg_restore', '--list'],
        { stdinFile: partial, capture: true },
        secrets,
      )
    ).stdout;
  }

  // ---------------------------------------------------------------- restore rehearsal

  /**
   * Restores the archive into a DISPOSABLE database and checks that every table in the archive exists and the
   * restored database can be queried. docker-exec: a uniquely named scratch database inside the same container,
   * dropped afterwards. local: BACKUP_REHEARSAL_URL (must look disposable and differ from the source).
   * A failure fails the backup: an archive that cannot be restored is not a backup.
   */
  private async rehearse(
    file: string,
    toc: string,
    source: PgConnection,
  ): Promise<'passed' | 'skipped'> {
    if (this.cfg.rehearsal === 'off') {
      this.deps.log.warn(
        'Restore rehearsal is OFF: this backup was validated as a readable archive only, NOT restored.',
      );
      return 'skipped';
    }
    const want = expectedTables(toc).filter((t) =>
      t.startsWith('public.'),
    ).length;
    if (this.cfg.mode === 'docker-exec') {
      const db = `bikubuy_rehearsal_${Date.now()}`;
      if (db === source.database)
        throw new Error('Refusing to rehearse into the source database');
      const secrets = [source.password];
      await this.withContainerAuth(source, async (envArgs) => {
        const base = this.pgArgs(source);
        let created = false;
        try {
          await this.dk(
            envArgs,
            [
              'psql',
              ...base,
              '-d',
              'postgres',
              '-X',
              '-v',
              'ON_ERROR_STOP=1',
              '-c',
              `CREATE DATABASE ${db}`,
            ],
            { timeoutMs: 120_000 },
            secrets,
          );
          created = true;
          await this.dk(
            envArgs,
            [
              'pg_restore',
              '--no-owner',
              '--no-acl',
              '--exit-on-error',
              '--single-transaction',
              ...base,
              '-d',
              db,
            ],
            { stdinFile: file },
            secrets,
          );
          const got = await this.dk(
            envArgs,
            [
              'psql',
              ...base,
              '-d',
              db,
              '-X',
              '-A',
              '-t',
              '-c',
              "select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'",
            ],
            { capture: true, timeoutMs: 120_000 },
            secrets,
          );
          this.checkRestored(got.stdout, want);
          const orders = await this.dk(
            envArgs,
            [
              'psql',
              ...base,
              '-d',
              db,
              '-X',
              '-A',
              '-t',
              '-c',
              'select count(*) from orders',
            ],
            { capture: true, timeoutMs: 120_000 },
            secrets,
          );
          if (!/^\d+$/.test(orders.stdout.trim()))
            throw new Error('the restored database could not be queried');
          this.deps.log.log(
            `Restore rehearsal OK (tables ${want}, orders ${orders.stdout.trim()})`,
          );
        } catch (e) {
          throw new Error(
            `Restore rehearsal failed: ${explainPgError(redact((e as Error).message, secrets))}`,
          );
        } finally {
          if (created) {
            await this.dk(
              envArgs,
              [
                'psql',
                ...base,
                '-d',
                'postgres',
                '-X',
                '-c',
                `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`,
              ],
              { timeoutMs: 120_000 },
              secrets,
            ).catch((e) =>
              this.deps.log.warn(
                `Could not drop the rehearsal database ${db}: ${(e as Error).message}`,
              ),
            );
          }
        }
      });
      return 'passed';
    }
    if (!this.cfg.rehearsalUrl) {
      // local mode without a disposable database configured
      this.deps.log.warn(
        'Restore rehearsal is not configured (set BACKUP_REHEARSAL_URL to a disposable database): this backup was validated as a readable archive only, NOT restored.',
      );
      return 'skipped';
    }
    const problem = rehearsalTargetProblem(
      this.cfg.sourceUrl,
      this.cfg.rehearsalUrl,
    );
    if (problem) throw new Error(problem);
    const t = parseConnection(this.cfg.rehearsalUrl);
    if (this.cfg.production) {
      const approvedHost = (this.cfg.rehearsalApprovedHost ?? '').trim().toLowerCase();
      const approvedDatabase = (this.cfg.rehearsalApprovedDatabase ?? '').trim();
      if (!approvedHost || !approvedDatabase || t.host.toLowerCase() !== approvedHost || t.database !== approvedDatabase || !t.host.toLowerCase().endsWith('.neon.tech')) {
        throw new Error('The configured restore target is not the explicitly approved isolated Neon rehearsal database. Refusing to restore.');
      }
    }
    const env = { ...process.env, ...t.env };
    const secrets = [source.password, t.password];
    try {
      await this.exec(
        'pg_restore',
        [
          '--no-owner',
          '--no-acl',
          '--clean',
          '--if-exists',
          '--exit-on-error',
          '--single-transaction',
          '--dbname',
          t.database,
          file,
        ],
        { env, timeoutMs: this.cfg.timeoutMs, secrets },
      );
      const got = await this.exec(
        'psql',
        [
          '-X',
          '-A',
          '-t',
          '-c',
          "select count(*) from information_schema.tables where table_schema='public' and table_type='BASE TABLE'",
        ],
        { env, capture: true, timeoutMs: 120_000, secrets },
      );
      this.checkRestored(got.stdout, want);
      const orders = await this.exec(
        'psql',
        ['-X', '-A', '-t', '-c', 'select count(*) from orders'],
        { env, capture: true, timeoutMs: 120_000, secrets },
      );
      if (!/^\d+$/.test(orders.stdout.trim()))
        throw new Error('the restored database could not be queried');
      this.deps.log.log(
        `Restore rehearsal OK (tables ${want}, orders ${orders.stdout.trim()})`,
      );
      return 'passed';
    } catch (e) {
      throw new Error(
        `Restore rehearsal failed: ${explainPgError(redact((e as Error).message, secrets))}`,
      );
    }
  }

  private checkRestored(stdout: string, want: number) {
    const got = Number(stdout.trim());
    if (!Number.isInteger(got) || got < want)
      throw new Error(
        `only ${stdout.trim() || '0'} of ${want} tables were restored`,
      );
  }
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(file)
      .on('data', (d) => h.update(d))
      .on('end', () => resolve(h.digest('hex')))
      .on('error', reject);
  });
}
