import { spawn } from 'child_process';
import { createReadStream, createWriteStream } from 'fs';
import { redact } from './backup.util';

export interface ExecOptions {
  env?: NodeJS.ProcessEnv;
  stdinFile?: string; // piped into the child's stdin
  stdinText?: string; // written to the child's stdin (used for secrets: never put them in args)
  stdoutFile?: string; // child's stdout is written to this file
  capture?: boolean; // collect stdout (bounded) and return it
  timeoutMs: number;
  secrets?: string[];
}

/** Runs a command without a shell. Rejects on non-zero exit, spawn failure (e.g. ENOENT) or timeout. */
export function exec(cmd: string, args: string[], o: ExecOptions): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      env: o.env,
      stdio: [o.stdinFile || o.stdinText !== undefined ? 'pipe' : 'ignore', o.stdoutFile || o.capture ? 'pipe' : 'ignore', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    let settled = false;
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref?.();
      fail(new Error(`${cmd} timed out after ${Math.round(o.timeoutMs / 1000)}s`));
    }, o.timeoutMs);
    timer.unref?.();

    child.stderr?.on('data', (d) => (stderr = (stderr + String(d)).slice(-2000)));
    if (o.capture) {
      child.stdout?.on('data', (d) => {
        if (stdout.length < 20 * 1024 * 1024) stdout += String(d);
      });
    }
    let fileDone: Promise<void> = Promise.resolve();
    if (o.stdoutFile && child.stdout) {
      const out = createWriteStream(o.stdoutFile, { mode: 0o600 });
      fileDone = new Promise((res, rej) => {
        out.on('finish', res);
        out.on('error', rej);
      });
      child.stdout.pipe(out);
    }
    if (o.stdinFile && child.stdin) {
      const input = createReadStream(o.stdinFile);
      input.on('error', (e) => fail(e));
      child.stdin.on('error', () => undefined); // child may exit before reading everything (EPIPE)
      input.pipe(child.stdin);
    }
    if (o.stdinText !== undefined && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(o.stdinText);
    }
    child.on('error', (e) => fail(new Error(`${cmd} could not start: ${e.message}`)));
    child.on('close', (code) => {
      void fileDone.then(
        () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (code === 0) resolve({ stdout });
          else reject(new Error(redact(`${cmd} exited with code ${code}: ${stderr.trim().slice(-600)}`, o.secrets ?? [])));
        },
        (e) => fail(e as Error),
      );
    });
  });
}

