import { BadRequestException, ConflictException, ForbiddenException, HttpException, Logger } from '@nestjs/common';
import type { BulkItemResult } from '../../../common/utils/bulk.util';

/**
 * Turns an error thrown by a single-order service into a per-order bulk outcome. Known business errors (400 / 403 / 404 /
 * 409 ...) become a precise, safe reason; anything unexpected is logged server-side (class name only: a Prisma message can
 * embed customer data) and reported generically, so a response never carries a stack trace or internals.
 */
export function describeBulkFailure(err: unknown, label: string, logger: Logger): Pick<BulkItemResult, 'outcome' | 'reason'> {
  if (err instanceof BadRequestException) return { outcome: 'skipped', reason: messageOf(err) };
  if (err instanceof ConflictException || err instanceof ForbiddenException) return { outcome: 'failed', reason: messageOf(err) };
  if (err instanceof HttpException && err.getStatus() < 500) return { outcome: 'failed', reason: messageOf(err) };
  logger.error(`bulk action failed for order ${label}: ${err instanceof Error ? err.name : 'error'}`);
  return { outcome: 'failed', reason: 'Unexpected error — this order was not changed. Try it individually.' };
}

function messageOf(err: HttpException): string {
  const body: any = err.getResponse();
  const m = typeof body === 'string' ? body : (body?.message ?? err.message);
  const text = Array.isArray(m) ? m.join('; ') : String(m);
  return text.slice(0, 300);
}
