export type PrismaLogLevel = 'query' | 'error' | 'warn';

/** SQL text can contain sensitive values, so query logging is disabled unless explicitly enabled. */
export function prismaLogLevels(env: Readonly<Record<string, string | undefined>>): PrismaLogLevel[] {
  const levels: PrismaLogLevel[] = ['error', 'warn'];
  return env.PRISMA_LOG_QUERIES?.trim().toLowerCase() === 'true'
    ? ['query', ...levels]
    : levels;
}
