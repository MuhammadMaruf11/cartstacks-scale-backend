import { Logger } from '@nestjs/common';

/**
 * Test-only: records what goes through Nest's Logger. Patches the prototype (not jest.spyOn), so it behaves the same under
 * real Jest and under the offline harness. Jest isolates modules per spec file, so the patch does not leak between files.
 */
export function captureLogs() {
  const lines: { level: string; msg: string }[] = [];
  const errors: unknown[][] = [];
  for (const level of ['log', 'warn', 'debug', 'error'] as const) {
    (Logger.prototype as unknown as Record<string, (...args: unknown[]) => void>)[level] = (...args: unknown[]) => {
      lines.push({ level, msg: String(args[0]) });
      if (level === 'error') errors.push(args);
    };
  }
  return { lines, errors };
}
