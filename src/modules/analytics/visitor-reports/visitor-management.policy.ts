import { createHash } from 'node:crypto';

export interface VisitorDeleteCounts { visitors: number; sessions: number; pageViews: number; events: number }

export function canonicalVisitorIds(ids: string[]): string[] {
  if (ids.length < 1 || ids.length > 50 || new Set(ids).size !== ids.length) throw new Error('invalid_visitor_selection');
  return [...ids].sort();
}

export function bulkVisitorDeleteConfirmation(visitorIds: string[], counts: VisitorDeleteCounts): string {
  const ids = canonicalVisitorIds(visitorIds);
  return createHash('sha256').update(JSON.stringify({ visitorIds: ids, counts, operation: 'visitor-bulk-delete-v1' })).digest('hex');
}
