import { prismaLogLevels } from './prisma-logging';

describe('Prisma logging configuration', () => {
  it('keeps query SQL disabled by default while preserving warnings and errors', () => {
    expect(prismaLogLevels({})).toEqual(['error', 'warn']);
    expect(prismaLogLevels({ PRISMA_LOG_QUERIES: 'false' })).toEqual(['error', 'warn']);
  });

  it('enables query SQL only through the explicit opt-in flag', () => {
    expect(prismaLogLevels({ PRISMA_LOG_QUERIES: 'true' })).toEqual(['query', 'error', 'warn']);
    expect(prismaLogLevels({ PRISMA_LOG_QUERIES: ' TRUE ' })).toEqual(['query', 'error', 'warn']);
  });
});
