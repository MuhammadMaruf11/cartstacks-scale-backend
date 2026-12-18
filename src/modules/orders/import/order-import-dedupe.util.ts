/**
 * Duplicate external order ids INSIDE one uploaded file (11DF: extracted unchanged in meaning from the preview, so it
 * can run in the right place and be tested without a database).
 *
 * Rule: the FIRST row that is still importable (status = `validStatus`) keeps the id; every later row that is still
 * importable with the same id becomes `duplicateStatus`, with a message naming the original file row number.
 * A row that is already not importable (invalid, or a duplicate of an existing order) never claims an id, so it can
 * not make a later valid row look like a duplicate of something that will never be imported.
 *
 * Pure: no database, no framework. Statuses are passed in (the Prisma enum values) to keep it dependency-free.
 */
export interface InFileDedupeRow<S extends string> {
  rowNumber: number;
  externalOrderId: string | null;
  status: S;
  errors: string[] | null;
}

export function markInFileDuplicates<S extends string, T extends InFileDedupeRow<S>>(
  rows: T[],
  validStatus: S,
  duplicateStatus: S,
): void {
  const seen = new Map<string, number>();
  for (const r of rows) {
    if (r.status !== validStatus || !r.externalOrderId) continue;
    const first = seen.get(r.externalOrderId);
    if (first !== undefined) {
      r.status = duplicateStatus;
      r.errors = [`Same external order id as row ${first} in this file`];
    } else seen.set(r.externalOrderId, r.rowNumber);
  }
}
