import { markInFileDuplicates } from './order-import-dedupe.util';

// PHASE 11DF - pure tests for the in-file duplicate rule used by the order import preview.
type S = 'VALID' | 'INVALID' | 'DUPLICATE';
const row = (rowNumber: number, externalOrderId: string | null, status: S = 'VALID') => ({
  rowNumber,
  externalOrderId,
  status,
  errors: null as string[] | null,
});
const run = (rows: ReturnType<typeof row>[]) => {
  markInFileDuplicates<S, ReturnType<typeof row>>(rows, 'VALID', 'DUPLICATE');
  return rows.map((r) => r.status);
};

describe('markInFileDuplicates (pure)', () => {
  it('the first valid row keeps the id; every later valid row with it becomes a duplicate naming the FIRST row number', () => {
    const rows = [row(2, 'A'), row(4, 'B'), row(7, 'A'), row(9, 'A')];
    expect(run(rows)).toEqual(['VALID', 'VALID', 'DUPLICATE', 'DUPLICATE']);
    expect(rows[2].errors).toEqual(['Same external order id as row 2 in this file']);
    expect(rows[3].errors).toEqual(['Same external order id as row 2 in this file']);
    expect(rows[0].errors).toBeNull();
  });

  it('an INVALID first row does not claim the id (11DF: a later valid row with the same id stays VALID)', () => {
    const rows = [row(2, 'A', 'INVALID'), row(3, 'A')];
    expect(run(rows)).toEqual(['INVALID', 'VALID']);
    expect(rows[1].errors).toBeNull();
  });

  it('a row that is already a DUPLICATE (e.g. of an existing order) does not claim the id either', () => {
    expect(run([row(2, 'A', 'DUPLICATE'), row(3, 'A')])).toEqual(['DUPLICATE', 'VALID']);
  });

  it('rows without an external id are never treated as duplicates of each other', () => {
    expect(run([row(2, null), row(3, null)])).toEqual(['VALID', 'VALID']);
  });

  it('ids are compared exactly (case-sensitive), like the database unique index', () => {
    expect(run([row(2, 'abc'), row(3, 'ABC')])).toEqual(['VALID', 'VALID']);
  });

  it('does not touch rows that are not importable and keeps their errors', () => {
    const bad = row(2, 'A', 'INVALID');
    bad.errors = ['x'];
    run([bad, row(3, 'A'), row(4, 'A')]);
    expect(bad.status).toBe('INVALID');
    expect(bad.errors).toEqual(['x']);
  });
});
