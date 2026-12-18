import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { exec } from './exec.util';

describe('exec', () => {
  it('captures stdout of a successful command', async () => {
    const r = await exec(
      process.execPath,
      ['-e', 'process.stdout.write("hello")'],
      { capture: true, timeoutMs: 5000 },
    );
    expect(r.stdout.trim()).toBe('hello');
  });

  it('rejects with the exit code and redacted stderr on failure', async () => {
    let msg = '';
    try {
      await exec(
        process.execPath,
        [
          '-e',
          'process.stderr.write("fail postgres://u:hunter22@h/db"); process.exit(3)',
        ],
        { timeoutMs: 5000, secrets: ['hunter22'] },
      );
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('exited with code 3');
    expect(msg.includes('hunter22')).toBe(false);
  });

  it('reports a missing executable clearly (the classic "pg_dump not on PATH" case)', async () => {
    let msg = '';
    try {
      await exec('definitely-not-pg_dump', [], { timeoutMs: 5000 });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('could not start');
    expect(msg).toContain('ENOENT');
  });

  it('kills a hung command on timeout', async () => {
    let msg = '';
    const t = Date.now();
    try {
      await exec(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        timeoutMs: 300,
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain('timed out');
    expect(Date.now() - t < 5000).toBe(true);
  });

  it('writes stdout to a file and can pipe a file to stdin', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'exec-'));
    const out = path.join(dir, 'out.bin');
    await exec(process.execPath, ['-e', 'process.stdout.write("abc")'], {
      stdoutFile: out,
      timeoutMs: 5000,
    });
    expect((await fs.readFile(out, 'utf8'))).toBe('abc');
    const r = await exec(
      process.execPath,
      ['-e', 'process.stdin.pipe(process.stdout)'],
      { stdinFile: out, capture: true, timeoutMs: 5000 },
    );
    expect(r.stdout).toBe('abc');
    await fs.rm(dir, { recursive: true, force: true });
  });
});
