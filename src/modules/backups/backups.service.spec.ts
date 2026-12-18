// SIMULATED tests: the runner and the database are mocks. They verify how runBackup() reports outcomes (409 vs 500,
// and that a successful backup stays successful when only the read-back fails). They do NOT prove that real
// PostgreSQL / Docker / pg_dump work - see docs/BACKUP_AND_RESTORE.md for the real verification.
import {
  ConflictException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { BackupsService } from './backups.service';

const RUN_RESULT = {
  id: 'rec-1',
  fileName: 'bikubuy-manual-test.dump',
  sizeBytes: 4096,
  sha256: 'abc123',
};

function make(opts: {
  run: () => Promise<any>;
  findUnique?: () => Promise<any>;
}) {
  const findUnique = jest.fn(opts.findUnique ?? (() => Promise.resolve(null)));
  const prisma: any = { backupRecord: { findUnique } };
  const config: any = { get: () => undefined };
  const notifications: any = {};
  const svc = new BackupsService(prisma, config, notifications);
  const run = jest.fn(opts.run);
  jest.spyOn(svc as any, 'runner').mockReturnValue({ run });
  return { svc, run, findUnique };
}

describe('BackupsService.runBackup', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('returns the stored record (sizeBytes as a number) on success', async () => {
    const { svc } = make({
      run: () => Promise.resolve(RUN_RESULT),
      findUnique: () =>
        Promise.resolve({ id: 'rec-1', status: 'SUCCESS', sizeBytes: BigInt(4096) }),
    });
    await expect(svc.runBackup('MANUAL' as any)).resolves.toMatchObject({
      id: 'rec-1',
      status: 'SUCCESS',
      sizeBytes: 4096,
    });
  });

  it('a read-back FAILURE after a successful run still reports SUCCESS using the runner result', async () => {
    const { svc, run, findUnique } = make({
      run: () => Promise.resolve(RUN_RESULT),
      findUnique: () => Promise.reject(new Error('connection reset')),
    });
    const out: any = await svc.runBackup('MANUAL' as any);
    expect(out).toMatchObject({
      id: 'rec-1',
      status: 'SUCCESS',
      fileName: RUN_RESULT.fileName,
      sizeBytes: 4096,
      sha256: 'abc123',
      verified: true,
    });
    expect(run).toHaveBeenCalledTimes(1); // no retry / duplicate backup
    expect(findUnique).toHaveBeenCalledTimes(1);
  });

  it('a missing record after a successful run falls back to the runner result', async () => {
    const { svc } = make({
      run: () => Promise.resolve(RUN_RESULT),
      findUnique: () => Promise.resolve(null),
    });
    await expect(svc.runBackup('MANUAL' as any)).resolves.toMatchObject({
      status: 'SUCCESS',
      sha256: 'abc123',
    });
  });

  it('a genuine execution failure is a 500 with the real reason, and the record is never read', async () => {
    const { svc, findUnique } = make({
      run: () => Promise.reject(new Error('[stage: dump] connection refused')),
    });
    const p = svc.runBackup('MANUAL' as any);
    await expect(p).rejects.toBeInstanceOf(InternalServerErrorException);
    await expect(p).rejects.toThrow(/\[stage: dump\] connection refused/);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('a slot conflict from the runner stays a 409 (not wrapped in a 500)', async () => {
    const conflict = new ConflictException('A backup is already running');
    const { svc } = make({ run: () => Promise.reject(conflict) });
    await expect(svc.runBackup('MANUAL' as any)).rejects.toBe(conflict);
  });

  it('a second call while one is running is a 409, and the guard is released afterwards', async () => {
    let release: (v: any) => void = () => undefined;
    const { svc, run } = make({
      run: () => new Promise((resolve) => (release = resolve)),
    });
    const first = svc.runBackup('MANUAL' as any);
    await expect(svc.runBackup('MANUAL' as any)).rejects.toBeInstanceOf(
      ConflictException,
    );
    release(RUN_RESULT);
    await first;
    run.mockImplementation(() => Promise.resolve(RUN_RESULT));
    await expect(svc.runBackup('MANUAL' as any)).resolves.toBeDefined();
  });

  it('the guard is released after a failed run so the next attempt can start', async () => {
    const { svc, run } = make({ run: () => Promise.reject(new Error('boom')) });
    await expect(svc.runBackup('MANUAL' as any)).rejects.toBeInstanceOf(
      InternalServerErrorException,
    );
    run.mockImplementation(() => Promise.resolve(RUN_RESULT));
    await expect(svc.runBackup('MANUAL' as any)).resolves.toBeDefined();
  });
});

describe('BackupsService.runBackup — restore rehearsal reporting', () => {
  it("passes the runner's rehearsal outcome through ('skipped' is never upgraded to verified-by-restore)", async () => {
    const { svc } = make({
      run: () => Promise.resolve({ ...RUN_RESULT, restoreRehearsal: 'skipped' }),
      findUnique: () => Promise.resolve({ id: 'rec-1', status: 'SUCCESS', sizeBytes: BigInt(4096), verified: true }),
    });
    await expect(svc.runBackup('MANUAL' as any)).resolves.toMatchObject({ verified: true, restoreRehearsal: 'skipped' });
  });
  it("reports 'passed' only when the runner says so (also on the read-back fallback path)", async () => {
    const { svc } = make({
      run: () => Promise.resolve({ ...RUN_RESULT, restoreRehearsal: 'passed' }),
      findUnique: () => Promise.reject(new Error('reset')),
    });
    await expect(svc.runBackup('MANUAL' as any)).resolves.toMatchObject({ restoreRehearsal: 'passed' });
  });
});

describe('BackupsService.scheduled — expired RUNNING lease must not block retries', () => {
  const NOW = new Date('2026-03-04T22:00:00Z'); // after RUN_HOUR_UTC (21), a Wednesday: DAILY only

  function build(env: Record<string, string> = {}) {
    const findFirst = jest.fn().mockResolvedValue(null);
    const prisma: any = { backupRecord: { findFirst } };
    const config: any = { get: (k: string) => env[k] };
    const svc = new BackupsService(prisma, config, {} as any);
    const runBackup = jest.fn().mockResolvedValue({});
    (svc as any).runBackup = runBackup;
    return { svc, findFirst, runBackup };
  }
  const run = async (svc: any) => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
    try { await svc.scheduled(); } finally { jest.useRealTimers(); }
  };

  it('only a RUNNING row newer than the lease (default 120 min) suppresses the schedule', async () => {
    const { svc, findFirst } = build();
    await run(svc);
    const where = findFirst.mock.calls[0][0].where;
    const running = where.OR.find((c: any) => c.status === 'RUNNING');
    expect(running).toBeDefined();
    expect(running.startedAt.gte.getTime()).toBe(NOW.getTime() - 120 * 60_000);
    // SUCCESS keeps suppressing for the day; RUNNING is no longer in the unconditional status list
    expect(where.OR.find((c: any) => c.status === 'SUCCESS')).toBeDefined();
    expect(where.OR.some((c: any) => c.status?.in)).toBe(false);
  });

  it('with no valid blocker (a stale RUNNING row no longer matches) the DAILY backup is started', async () => {
    const { svc, runBackup } = build();
    await run(svc);
    expect(runBackup).toHaveBeenCalledWith('DAILY');
  });

  it('a valid (unexpired) blocker still prevents a duplicate run', async () => {
    const { svc, findFirst, runBackup } = build();
    findFirst.mockResolvedValue({ id: 'live-running' });
    await run(svc);
    expect(runBackup).not.toHaveBeenCalled();
  });

  it('the lease window follows BACKUP_LEASE_MINUTES / twice the timeout (same value claimSlot uses)', async () => {
    const { svc, findFirst } = build({ BACKUP_LEASE_MINUTES: '300' });
    await run(svc);
    const running = findFirst.mock.calls[0][0].where.OR.find((c: any) => c.status === 'RUNNING');
    expect(running.startedAt.gte.getTime()).toBe(NOW.getTime() - 300 * 60_000);
  });
});

describe('BackupsService.selfCheck — rehearsal diagnostics', () => {
  function build(env: Record<string, string>) {
    const prisma: any = { backupRecord: { findFirst: jest.fn().mockResolvedValue(null) } };
    const svc = new BackupsService(prisma, { get: (k: string) => env[k] } as any, {} as any);
    jest.spyOn(svc as any, 'runner').mockReturnValue({ probe: async () => ({ problems: [], info: {} }) });
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    return svc;
  }
  const base = { BACKUP_DIR: '/tmp', DATABASE_URL: 'postgresql://u:p@localhost:5432/db' };

  it('local mode without BACKUP_REHEARSAL_URL: rehearsalConfigured=false and a warning says backups are NOT proven restorable', async () => {
    const r: any = await build({ ...base, BACKUP_PG_MODE: 'local' }).selfCheck();
    expect(r.rehearsal).toBe('not configured');
    expect(r.rehearsalConfigured).toBe(false);
    expect(r.warnings.some((w: string) => /NOT proven restorable/.test(w))).toBe(true);
  });
  it('BACKUP_REHEARSAL=off: rehearsalConfigured=false with an explicit OFF warning', async () => {
    const r: any = await build({ ...base, BACKUP_REHEARSAL: 'off' }).selfCheck();
    expect(r.rehearsal).toBe('off');
    expect(r.rehearsalConfigured).toBe(false);
    expect(r.warnings.some((w: string) => /OFF/.test(w))).toBe(true);
  });
  it('BACKUP_REHEARSAL_URL set: rehearsalConfigured=true and no rehearsal warning', async () => {
    const r: any = await build({ ...base, BACKUP_REHEARSAL_URL: 'postgresql://u:p@localhost:5432/rehearsal_scratch' }).selfCheck();
    expect(r.rehearsalConfigured).toBe(true);
    expect(r.warnings.some((w: string) => /rehearsal/i.test(w))).toBe(false);
  });
  it('docker-exec mode: scratch database rehearsal counts as configured', async () => {
    const r: any = await build({ ...base, BACKUP_PG_MODE: 'docker-exec' }).selfCheck();
    expect(r.rehearsalConfigured).toBe(true);
  });
});
